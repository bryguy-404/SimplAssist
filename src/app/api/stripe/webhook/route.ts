import { withErrorReporting } from "@/lib/monitoring/withErrorReporting";
import { NextRequest, NextResponse } from "next/server";
import type Stripe from "stripe";
import { stripe } from "@/lib/stripe/client";
import { supabaseAdmin } from "@/lib/supabase/admin";
import {
  syncCheckoutSession,
  syncExpiredCheckoutSession,
  syncStripeSubscription,
} from "@/lib/stripe/subscriptionSync";
import {
  finalizePaidCheckout,
  type PaidCheckoutFinalizeResult,
} from "@/lib/billing/finalizePaidCheckout.server";
import { handleChargeDisputeCreated } from "./chargeDispute";

async function handlePost(request: NextRequest) {
  const body = await request.text();
  const signature = request.headers.get("stripe-signature");

  if (!signature) {
    return NextResponse.json(
      { error: "Missing stripe-signature header" },
      { status: 400 },
    );
  }

  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(
      body,
      signature,
      process.env.STRIPE_WEBHOOK_SECRET!,
    );
  } catch (err) {
    console.error("Webhook signature verification failed:", err);
    return NextResponse.json({ error: "Invalid signature" }, { status: 400 });
  }

  const provenanceFailure = stripeEventProvenanceFailure(event);
  if (provenanceFailure) {
    // This endpoint owns one direct Stripe account in one fixed mode. A
    // correctly signed event from a connected account, organization context,
    // or the opposite Stripe mode still has no authority here. Reject it
    // before writing an event claim or touching subscription state.
    console.error(
      `[stripe:webhook] Rejected event provenance (${provenanceFailure})`,
    );
    return NextResponse.json(
      { error: "Invalid event provenance" },
      { status: 400 },
    );
  }

  const claim = await claimStripeEvent(event);
  if (claim.outcome === "completed") {
    return NextResponse.json({ received: true, duplicate: true });
  }
  if (claim.outcome !== "claimed") {
    // Another attempt holds this event and has not finished. Acknowledging
    // now would end Stripe's retries, so if that attempt then died the event
    // would be lost. A non-2xx keeps the retry scheduled; by then the event
    // is either processed (acknowledged) or stale (taken over).
    console.warn(
      `[stripe:webhook] Event ${event.id} is still being processed; asking Stripe to retry`,
    );
    return NextResponse.json(
      { error: "Event is still being processed" },
      { status: 503 },
    );
  }
  const claimToken = claim.claimToken;

  try {
    const launch = await processStripeEvent(event, {
      reclaimed: claim.reclaimed,
    });
    await markStripeEventProcessed(event.id, claimToken);
    return NextResponse.json({
      received: true,
      ...(launch?.status === "services_faqs_required" ||
      launch?.status === "rejection_support_required"
        ? { code: launch.status }
        : {}),
    });
  } catch (error) {
    console.error("Webhook handler error:", error);
    await markStripeEventFailed(event.id, claimToken, errorMessage(error));
    return NextResponse.json(
      { error: "Webhook handler failed" },
      { status: 500 },
    );
  }
}

function stripeEventProvenanceFailure(event: Stripe.Event): string | null {
  if (event.account !== undefined || event.context !== undefined) {
    return "non-direct account context";
  }

  const secretKey = process.env.STRIPE_SECRET_KEY;
  const expectedLivemode = secretKey?.startsWith("sk_live_")
    ? true
    : secretKey?.startsWith("sk_test_")
      ? false
      : null;

  if (expectedLivemode === null) {
    return "unrecognized key mode";
  }
  if (event.livemode !== expectedLivemode) {
    return "livemode mismatch";
  }
  return null;
}

async function processStripeEvent(
  event: Stripe.Event,
  { reclaimed }: { reclaimed: boolean },
): Promise<PaidCheckoutFinalizeResult | null> {
  switch (event.type) {
    case "checkout.session.completed": {
      const session = event.data.object as Stripe.Checkout.Session;
      if (session.metadata?.review_sms_operation_id) {
        const { synchronizeReviewSmsCheckout } =
          await import("@/lib/stripe/reviewSms.server");
        await synchronizeReviewSmsCheckout(session);
        return null;
      }
      const synced = await syncCheckoutSession(session);
      if (synced) {
        return finalizePaidCheckout(synced, "stripe_webhook");
      }
      return null;
    }

    case "checkout.session.expired": {
      const session = event.data.object as Stripe.Checkout.Session;
      if (session.metadata?.review_sms_operation_id) {
        const { synchronizeReviewSmsCheckout } =
          await import("@/lib/stripe/reviewSms.server");
        await synchronizeReviewSmsCheckout(session);
        return null;
      }
      await syncExpiredCheckoutSession(
        event.data.object as Stripe.Checkout.Session,
      );
      return null;
    }

    case "customer.subscription.created":
    case "customer.subscription.pending_update_applied":
    case "customer.subscription.pending_update_expired":
    case "customer.subscription.updated": {
      const delivered = event.data.object as Stripe.Subscription;
      if (!reclaimed) {
        await syncStripeSubscription(delivered);
        return null;
      }
      // A retry or takeover can run minutes or days after the event was
      // made, and newer events for the same subscription may already have
      // been applied. Writing this event's copy would put old billing state
      // back, so read the subscription as it is now. A failed read throws
      // (500 → recorded → retried) rather than guessing.
      const live = await stripe.subscriptions.retrieve(delivered.id);
      await syncStripeSubscription(live);
      return null;
    }

    case "customer.subscription.deleted": {
      // Deletion is final in Stripe, so this event's copy cannot be overtaken
      // by a later state; it is applied as delivered even on a retry.
      await syncStripeSubscription(event.data.object as Stripe.Subscription);
      return null;
    }

    case "invoice.payment_succeeded": {
      const invoice = event.data.object as Stripe.Invoice;
      const subscriptionId = resolveInvoiceSubscriptionId(invoice);
      if (!subscriptionId) return null;
      // The invoice payload carries no subscription status, so recovery reads
      // the real status from Stripe and passes it through unchanged. The
      // fail-closed normalizer inside the sync throws on an absent or
      // unrecognized status — never a guessed write — and a failed event
      // stays retryable via the claimStripeEvent re-claim.
      const subscription = await stripe.subscriptions.retrieve(subscriptionId);
      await syncStripeSubscription(subscription);
      return null;
    }

    case "invoice.payment_failed": {
      const invoice = event.data.object as Stripe.Invoice;
      const customerId =
        typeof invoice.customer === "string" ? invoice.customer : null;
      if (!customerId) return null;

      // Freshness check: a redelivered (possibly re-claimed) failure event
      // can be days stale, and the past_due RPC has no status guard — a
      // blind mark would re-gate a payer who has since recovered. When the
      // invoice resolves to a subscription, read the live status and only
      // mark past_due while Stripe still reports exactly past_due; every
      // other live state (including unpaid) syncs through the normalizer so
      // status classification has a single source. A failed retrieve throws
      // (500 → recorded → retryable) — never guess either way.
      const failedSubscriptionId = resolveInvoiceSubscriptionId(invoice);
      if (failedSubscriptionId) {
        const liveSubscription =
          await stripe.subscriptions.retrieve(failedSubscriptionId);
        // The synchronizer also versions commercial voice billing. Always use
        // it for a linked subscription, including past_due, rather than an
        // unversioned status write racing a successful payment webhook.
        await syncStripeSubscription(liveSubscription);
        return null;
      }

      const { data: updated, error } = await supabaseAdmin.rpc(
        "mark_stripe_subscription_past_due_if_business_active",
        {
          p_stripe_customer_id: customerId,
          p_updated_at: new Date().toISOString(),
        },
      );

      if (error) {
        throw new Error(
          `[stripe:webhook] Failed to mark customer ${customerId} past_due: ${error.message}`,
        );
      }

      if (updated === false) {
        return null;
      }
      if (updated !== true) {
        throw new Error(
          `[stripe:webhook] Guarded past-due update returned an invalid response for customer ${customerId}`,
        );
      }

      return null;
    }

    case "charge.dispute.created": {
      // A chargeback. Staff are told; the account is left exactly as it is,
      // because what to do with a disputing customer is a person's decision.
      // A failed alert throws, so the event is retried rather than lost, but
      // only for a limited time (see DISPUTE_ALERT_RETRY_WINDOW_MS): after
      // that it is acknowledged so one unsendable email can never get this
      // endpoint switched off.
      await handleChargeDisputeCreated(event.data.object as Stripe.Dispute, {
        created: event.created,
      });
      return null;
    }

    default:
      return null;
  }
}

type StripeEventClaim =
  | { outcome: "claimed"; claimToken: string; reclaimed: boolean }
  | { outcome: "in_progress" | "completed"; claimToken: null };

/**
 * Atomically claim the event in the database (one statement, database clock).
 *
 * - `claimed`: a new event, a retry of an attempt that recorded a failure, or
 *   a takeover of an attempt that has shown no result for 10 minutes (its
 *   process was cut off). Every handler is idempotent, so a takeover that
 *   overlaps a merely slow attempt is safe. `reclaimed` is true for the
 *   retry and takeover cases, where the event's payload may be out of date.
 * - `completed`: already processed; acknowledge.
 * - `in_progress`: a live attempt holds it; do not acknowledge.
 *
 * Any other answer throws: an unknown claim state fails closed with a 500,
 * so Stripe retries later rather than us processing without the claim.
 */
async function claimStripeEvent(event: Stripe.Event): Promise<StripeEventClaim> {
  const { data, error } = await supabaseAdmin.rpc("claim_stripe_webhook_event", {
    p_event_id: event.id,
    p_event_type: event.type,
  });

  if (error) {
    throw new Error(
      `[stripe:webhook] Failed to claim event ${event.id}: ${error.message}`,
    );
  }

  const row: unknown = Array.isArray(data) ? data[0] : data;
  if (row && typeof row === "object") {
    const { outcome, token, reclaimed } = row as {
      outcome?: unknown;
      token?: unknown;
      reclaimed?: unknown;
    };
    if (
      outcome === "claimed" &&
      typeof token === "string" &&
      token !== "" &&
      typeof reclaimed === "boolean"
    ) {
      return { outcome, claimToken: token, reclaimed };
    }
    if (outcome === "in_progress" || outcome === "completed") {
      return { outcome, claimToken: null };
    }
  }
  throw new Error(
    `[stripe:webhook] Claim returned an invalid result for event ${event.id}`,
  );
}

async function markStripeEventProcessed(
  eventId: string,
  claimToken: string,
): Promise<void> {
  const { data, error } = await supabaseAdmin
    .from("stripe_webhook_events")
    .update({ processed_at: new Date().toISOString(), processing_error: null })
    .eq("id", eventId)
    // Only the attempt that holds the claim settles the row.
    .eq("claim_token", claimToken)
    .select("id");

  if (error) {
    // Throw so the catch records the failure and returns 500: a swallowed
    // marker failure would ack 200 with the row still in-flight-shaped.
    // Reprocessing after an already-successful run is safe: every handler is
    // idempotent (guarded upsert RPCs; claimRegistrationAttempt short-circuits
    // a completed launch before any Telnyx side effect).
    throw new Error(
      `[stripe:webhook] Failed to mark event ${eventId} processed: ${error.message}`,
    );
  }
  if ((data?.length ?? 0) === 0) {
    // This attempt ran past the takeover window and another attempt now owns
    // the row. The work here did finish, and the owner will settle the row
    // (or fail and be retried), so this delivery is acknowledged.
    console.warn(
      `[stripe:webhook] Event ${eventId}: this attempt finished its work, but a newer attempt now holds the claim and will settle the row`,
    );
  }
}

async function markStripeEventFailed(
  eventId: string,
  claimToken: string,
  message: string,
): Promise<void> {
  const { error } = await supabaseAdmin
    .from("stripe_webhook_events")
    .update({ processing_error: message })
    .eq("id", eventId)
    // Never stamp a failure onto a row another attempt has taken over: that
    // would let a third delivery claim it while the owner is still working.
    .eq("claim_token", claimToken)
    // Never stamp a failure onto a completed row either.
    .is("processed_at", null);

  if (error) {
    // Deliberately swallowed: the caller is already answering 500. The row
    // stays claimed by this attempt, so Stripe's next retries are told to
    // come back until the takeover window passes, then one takes it over.
    console.error(
      `[stripe:webhook] Failed to record failure for event ${eventId}; it becomes retryable once its claim goes stale:`,
      error,
    );
  }
}

function resolveInvoiceSubscriptionId(invoice: Stripe.Invoice): string | null {
  const legacySubscription = (
    invoice as Stripe.Invoice & { subscription?: unknown }
  ).subscription;
  const id =
    typeof legacySubscription === "string"
      ? legacySubscription
      : typeof invoice.parent?.subscription_details?.subscription === "string"
        ? invoice.parent.subscription_details.subscription
        : null;
  return id;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

// Staff are emailed when this route crashes or keeps answering with a server
// error (rate-limited; see src/lib/monitoring).
export const POST = withErrorReporting("stripe/webhook", handlePost);
