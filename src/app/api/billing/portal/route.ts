import { withErrorReporting } from "@/lib/monitoring/withErrorReporting";
import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createBillingPortalSession } from "@/lib/stripe/checkout";
import { publicAppOrigin } from "@/lib/billing/publicAppOrigin";
import {
  partnerManagedBillingMessage,
  resolveAssignedPartnerName,
} from "@/lib/billing/partnerManagedBilling.server";
import { requireWorkspaceRouteAccess } from "@/lib/customer/workspaceRouteResponse.server";
import type { BillingMode } from "@/types/database";

type PortalBusinessRow = {
  id: string;
  partner_id: string | null;
  billing_mode: BillingMode;
};

async function handlePost(request: NextRequest) {
  const workspace = await requireWorkspaceRouteAccess();
  if (!workspace.ok) return workspace.response;

  try {
    const supabase = await createClient();

    const { data: business, error: businessError } = await supabase
      .from("businesses")
      .select("id, partner_id, billing_mode")
      .eq("id", workspace.access.business.id)
      .eq("owner_id", workspace.access.user.id)
      .maybeSingle<PortalBusinessRow>();

    // A failed lookup is not the same as "no such business". Say so, so the
    // customer is asked to try again instead of being told they have no account.
    if (businessError) {
      console.error("[billing:portal] Business lookup failed", {
        code: businessError.code ?? null,
      });
      return billingUnavailableResponse();
    }

    if (!business) {
      return NextResponse.json(
        { error: "Business not found" },
        { status: 404 }
      );
    }

    if (business.billing_mode !== "stripe") {
      const partnerName = await resolveAssignedPartnerName(business.partner_id);
      return NextResponse.json(
        {
          error: "billing_managed_by_partner",
          message: partnerManagedBillingMessage(partnerName),
        },
        { status: 409 }
      );
    }

    const { data: subscription, error: subscriptionError } = await supabase
      .from("subscriptions")
      .select("stripe_customer_id")
      .eq("business_id", business.id)
      .maybeSingle<{ stripe_customer_id: string | null }>();

    // Same here: a database problem must not be reported as "you have no
    // subscription" to a paying customer.
    if (subscriptionError) {
      console.error("[billing:portal] Subscription lookup failed", {
        code: subscriptionError.code ?? null,
      });
      return billingUnavailableResponse();
    }

    if (!subscription?.stripe_customer_id) {
      return NextResponse.json(
        { error: "No active subscription found" },
        { status: 400 }
      );
    }

    const origin = publicAppOrigin(request.nextUrl.origin);
    const portalUrl = await createBillingPortalSession(
      subscription.stripe_customer_id,
      `${origin}/billing`
    );

    return NextResponse.json({ url: portalUrl });
  } catch (error) {
    console.error("Portal error:", error);
    return NextResponse.json(
      { error: "Failed to create portal session" },
      { status: 500 }
    );
  }
}

function billingUnavailableResponse() {
  return NextResponse.json(
    {
      error: "billing_unavailable",
      message: "We couldn't open billing right now. Please try again in a moment.",
      retryable: true,
    },
    { status: 503, headers: { "Retry-After": "5" } },
  );
}

// Staff are emailed when this route crashes or keeps answering with a server
// error (rate-limited; see src/lib/monitoring).
export const POST = withErrorReporting("billing/portal", handlePost);
