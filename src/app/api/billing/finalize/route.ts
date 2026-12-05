import { withErrorReporting } from "@/lib/monitoring/withErrorReporting";
import { reportServerError } from "@/lib/monitoring/serverErrors.server";
import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { stripe } from "@/lib/stripe/client";
import { syncCheckoutSession } from "@/lib/stripe/subscriptionSync";
import type Stripe from "stripe";
import {
  finalizePaidCheckout,
  type PaidCheckoutFinalizeResult,
} from "@/lib/billing/finalizePaidCheckout.server";
import { getOnboardingStateForBusinessId } from "@/lib/onboarding/state";
import {
  hasCarrierRejection,
  REJECTION_SUPPORT_MESSAGE,
} from "@/lib/onboarding/rejectionGuidance";
import {
  partnerManagedBillingMessage,
  resolveAssignedPartnerName,
} from "@/lib/billing/partnerManagedBilling.server";
import { requireWorkspaceRouteAccess } from "@/lib/customer/workspaceRouteResponse.server";
import { SmsBillingError } from "@/lib/stripe/smsBilling";
import { SUPPORT_EMAIL } from "@/lib/support/constants";
import type { BillingMode } from "@/types/database";

type FinalizeBusinessRow = {
  id: string;
  partner_id: string | null;
  billing_mode: BillingMode;
  brand_status: string | null;
  campaign_status: string | null;
};

async function handlePost(request: NextRequest) {
  const workspace = await requireWorkspaceRouteAccess();
  if (!workspace.ok) return workspace.response;

  try {
    return await finalizeCheckout(request, workspace.access);
  } catch (error) {
    // Last line of defence for anything not handled below (for example the
    // partner-name or onboarding-state lookups).
    return finalizeUnavailableResponse("unexpected", error);
  }
}

type ResolvedWorkspaceAccess = Extract<
  Awaited<ReturnType<typeof requireWorkspaceRouteAccess>>,
  { ok: true }
>["access"];

async function finalizeCheckout(
  request: NextRequest,
  access: ResolvedWorkspaceAccess,
) {
  const supabase = await createClient();

  // Resolve the signed-in owner's billing authority before touching Stripe.
  // Partner-managed accounts never retrieve or synchronize a stale Checkout
  // Session, even if one was created before the assignment changed.
  const { data: initialBusiness, error: initialBusinessError } = await supabase
    .from("businesses")
    .select("id, partner_id, billing_mode, brand_status, campaign_status")
    .eq("id", access.business.id)
    .eq("owner_id", access.user.id)
    .maybeSingle<FinalizeBusinessRow>();

  // A failed lookup is not "unauthorized". The customer has just paid, so ask
  // them to try again rather than telling them the account is not theirs.
  if (initialBusinessError) {
    return finalizeUnavailableResponse("business_lookup", initialBusinessError);
  }

  if (!initialBusiness) {
    return NextResponse.json(
      { error: "Business not found or unauthorized" },
      { status: 403 },
    );
  }

  if (initialBusiness.billing_mode !== "stripe") {
    return partnerBillingResponse(initialBusiness.partner_id);
  }

  const { sessionId } = (await request.json().catch(() => ({}))) as {
    sessionId?: string;
  };

  if (!sessionId || !sessionId.startsWith("cs_")) {
    return NextResponse.json(
      { error: "A valid checkout session is required" },
      { status: 400 },
    );
  }

  // Everything from here talks to Stripe, the database or the carrier. Any of
  // them can fail for a moment, so a failure must come back as a clean "try
  // again" and never as a raw crash. Nothing is lost meanwhile: Stripe's
  // checkout.session.completed webhook runs the same sync and launch (see
  // /api/stripe/webhook), and both are safe to repeat.
  let session: Stripe.Checkout.Session;
  try {
    session = await stripe.checkout.sessions.retrieve(sessionId);
  } catch (error) {
    if (isMissingStripeObject(error)) {
      // Stripe has no such session: retrying cannot help.
      return NextResponse.json(
        { error: "A valid checkout session is required" },
        { status: 400 },
      );
    }
    return finalizeUnavailableResponse("checkout_lookup", error);
  }
  const businessId = session.metadata?.business_id;

  if (!businessId) {
    return NextResponse.json(
      { error: "Checkout session is missing business metadata" },
      { status: 400 },
    );
  }

  if (businessId !== initialBusiness.id) {
    return NextResponse.json(
      { error: "Business not found or unauthorized" },
      { status: 403 },
    );
  }

  // Re-read after the remote Stripe call. An administrator can assign partner
  // billing while a Checkout Session is outstanding; this closes that stale
  // finalize window before subscription retrieval, local synchronization, or
  // launch. Migration 044's guarded sync RPC remains the final race defense.
  const { data: business, error: businessError } = await supabase
    .from("businesses")
    .select("id, partner_id, billing_mode, brand_status, campaign_status")
    .eq("id", businessId)
    .eq("owner_id", access.user.id)
    .maybeSingle<FinalizeBusinessRow>();

  if (businessError) {
    return finalizeUnavailableResponse("business_recheck", businessError, session);
  }

  if (!business) {
    return NextResponse.json(
      { error: "Business not found or unauthorized" },
      { status: 403 },
    );
  }

  if (business.billing_mode !== "stripe") {
    return partnerBillingResponse(business.partner_id);
  }

  let launch: PaidCheckoutFinalizeResult;
  let state: Awaited<ReturnType<typeof getOnboardingStateForBusinessId>>;
  try {
    const synced = await syncCheckoutSession(session);
    if (!synced) {
      return NextResponse.json(
        { error: "Checkout session could not be finalized" },
        { status: 400 },
      );
    }

    if (
      synced.plan !== "chat_only" &&
      hasCarrierRejection(business.brand_status, business.campaign_status)
    ) {
      return await rejectionSupportResponse(businessId);
    }

    launch = await finalizePaidCheckout(synced, "stripe_finalize");
    state = await getOnboardingStateForBusinessId(businessId);
  } catch (error) {
    if (isPermanentFinalizeFailure(error)) {
      return finalizeSupportResponse("sync_or_launch", error);
    }
    return finalizeUnavailableResponse("sync_or_launch", error, session);
  }

  if (
    launch.status === "completed" ||
    launch.status === "submitted" ||
    launch.status === "already_submitted"
  ) {
    return NextResponse.json({ success: true, state });
  }
  if (launch.status === "in_progress") {
    return NextResponse.json({ success: true, inProgress: true, state });
  }

  const status =
    launch.status === "billing_required"
      ? 402
      : launch.status === "rejection_support_required"
        ? 409
        : 400;
  return NextResponse.json(
    {
      error: launch.message,
      code: launch.status,
      state,
    },
    { status },
  );
}

/**
 * Shown to the customer on the onboarding page, which adds this text to its
 * own "we could not finish setup" line and offers Retry. 503 + retryable:
 * nothing was rejected.
 *
 * The page is reached from Stripe's success link, but that alone proves
 * nothing, so the wording only says the payment went through when the Checkout
 * Session this request read back from Stripe is complete and paid. Every
 * version ends with the support address so nobody is left retrying forever.
 */
const IF_IT_KEEPS_HAPPENING = ` If this keeps happening, contact ${SUPPORT_EMAIL}.`;
const PAYMENT_CONFIRMED_RETRY_MESSAGE =
  "Your payment went through. Please try again in a moment." +
  IF_IT_KEEPS_HAPPENING;
const NOTHING_TO_PAY_RETRY_MESSAGE =
  "Your checkout is complete. Please try again in a moment." +
  IF_IT_KEEPS_HAPPENING;
const PAYMENT_UNCONFIRMED_RETRY_MESSAGE =
  "We couldn't confirm your payment yet. Please try again in a moment." +
  IF_IT_KEEPS_HAPPENING;

/**
 * For failures that trying again can never fix. No claim about the payment
 * either way: these are exactly the cases where it could not be matched up.
 */
const FINALIZE_SUPPORT_MESSAGE = `We couldn't finish setting up your plan automatically. Please contact ${SUPPORT_EMAIL} so we can sort it out.`;

/**
 * Billing checks that fail the same way on every attempt: the paid invoice,
 * the setup fee or the Checkout itself does not match what this account
 * started. Everything else (including "payment not synced yet") stays
 * retryable.
 */
const PERMANENT_BILLING_FAILURE_CODES = new Set([
  "sms_billing_payment_unverified",
  "sms_billing_setup_fee_unverified",
  "sms_billing_invoice_source_mismatch",
  "sms_billing_source_changed",
]);

function isPermanentFinalizeFailure(error: unknown): error is SmsBillingError {
  return (
    error instanceof SmsBillingError &&
    PERMANENT_BILLING_FAILURE_CODES.has(error.code)
  );
}

function retryMessageFor(session: Stripe.Checkout.Session | null): string {
  if (session?.status !== "complete") return PAYMENT_UNCONFIRMED_RETRY_MESSAGE;
  if (session.payment_status === "paid") return PAYMENT_CONFIRMED_RETRY_MESSAGE;
  if (session.payment_status === "no_payment_required") {
    return NOTHING_TO_PAY_RETRY_MESSAGE;
  }
  return PAYMENT_UNCONFIRMED_RETRY_MESSAGE;
}

function logFinalizeFailure(step: string, outcome: string, error: unknown) {
  // Names and codes only: Stripe and database errors can carry customer data.
  console.error(`[billing:finalize] ${step} failed; ${outcome}`, {
    name: error instanceof Error ? error.name : null,
    code:
      error && typeof error === "object" && "code" in error
        ? ((error as { code?: unknown }).code ?? null)
        : null,
  });
}

/**
 * `session` is the Checkout Session read back from Stripe in this request, or
 * null when the failure happened before (or instead of) that read.
 */
function finalizeUnavailableResponse(
  step: string,
  error: unknown,
  session: Stripe.Checkout.Session | null = null,
) {
  logFinalizeFailure(step, "asking the customer to retry", error);
  return NextResponse.json(
    {
      error: retryMessageFor(session),
      code: "finalize_unavailable",
      retryable: true,
    },
    { status: 503, headers: { "Retry-After": "5" } },
  );
}

function finalizeSupportResponse(step: string, error: SmsBillingError) {
  logFinalizeFailure(step, "retrying cannot help; sending the customer to support", error);
  // A 409 is not a server error, so the route wrapper would stay quiet. Staff
  // need to hear about this one: a customer is stuck until someone looks.
  reportServerError(error, {
    source: "billing/finalize",
    route: "/api/billing/finalize",
    method: "POST",
    status: 409,
  });
  return NextResponse.json(
    {
      error: FINALIZE_SUPPORT_MESSAGE,
      code: "finalize_support_required",
      retryable: false,
    },
    { status: 409 },
  );
}

/** Stripe's own "no such object" answer, not any 404 from a proxy or SDK. */
function isMissingStripeObject(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { code, statusCode } = error as { code?: unknown; statusCode?: unknown };
  return code === "resource_missing" && statusCode === 404;
}

async function rejectionSupportResponse(businessId: string) {
  const state = await getOnboardingStateForBusinessId(businessId);
  return NextResponse.json(
    {
      error: REJECTION_SUPPORT_MESSAGE,
      code: "rejection_support_required",
      state,
    },
    { status: 409 },
  );
}

async function partnerBillingResponse(partnerId: string | null) {
  const partnerName = await resolveAssignedPartnerName(partnerId);
  return NextResponse.json(
    {
      error: "billing_managed_by_partner",
      message: partnerManagedBillingMessage(partnerName),
    },
    { status: 409 },
  );
}

// Staff are emailed when this route crashes or keeps answering with a server
// error (rate-limited; see src/lib/monitoring).
export const POST = withErrorReporting("billing/finalize", handlePost);
