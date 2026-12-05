import "server-only";

import type Stripe from "stripe";
import { sendChargeDisputeAlertEmail } from "@/lib/email/chargeDisputeAlert";
import { reportServerError } from "@/lib/monitoring/serverErrors.server";
import { stripe } from "@/lib/stripe/client";
import { supabaseAdmin } from "@/lib/supabase/admin";

/**
 * How long a staff alert that cannot be sent keeps Stripe redelivering the
 * event. Stripe retries with growing gaps, so this is about half a dozen
 * tries. After that the event is acknowledged and the failure is logged
 * loudly instead.
 *
 * The limit exists because an endpoint that keeps answering with errors for
 * days can be switched off by Stripe, which would stop every billing event,
 * not just this one. Losing one alert is the smaller harm: the dispute is
 * still in the Stripe dashboard and Stripe emails the account owner itself.
 *
 * It is measured from the event's own timestamp (part of the signed event)
 * rather than a stored attempt count, so the limit cannot itself fail.
 */
export const DISPUTE_ALERT_RETRY_WINDOW_MS = 12 * 60 * 60 * 1000;

/**
 * A customer's bank opened a dispute. Tell staff; change nothing.
 *
 * The alert is the whole job, so a failed send throws: the webhook then
 * answers 500, the event stays unfinished, and Stripe delivers it again. The
 * event claim makes this run once per dispute event, so a healthy send is
 * never repeated. Once the event is older than
 * DISPUTE_ALERT_RETRY_WINDOW_MS a failed send no longer throws.
 *
 * Working out which account the payment belongs to is best-effort. If Stripe
 * or the database cannot say, the alert still goes out with the dispute ID.
 */
export async function handleChargeDisputeCreated(
  dispute: Stripe.Dispute,
  /** The Stripe event that carried the dispute (`created` in unix seconds). */
  event: { created?: number | null } = {},
  now: Date = new Date(),
): Promise<void> {
  const account = await resolveDisputedAccount(dispute);
  const respondBy = dispute.evidence_details?.due_by;

  const sent = await sendChargeDisputeAlertEmail({
    disputeId: dispute.id,
    amountCents: dispute.amount,
    currency: dispute.currency,
    reason: typeof dispute.reason === "string" ? dispute.reason : null,
    respondBy:
      typeof respondBy === "number" && respondBy > 0
        ? new Date(respondBy * 1000)
        : null,
    livemode: dispute.livemode,
    businessId: account.businessId,
    businessName: account.businessName,
  });

  if (sent) return;

  const failure = new Error(
    `[stripe:webhook] Staff alert for dispute ${dispute.id} could not be sent`,
  );
  if (withinRetryWindow(event.created, dispute.created, now)) throw failure;

  const disputeId = /^[A-Za-z0-9_]{3,80}$/.test(dispute.id)
    ? dispute.id
    : "(unreadable id)";
  console.error(
    `[stripe:webhook] GIVING UP on the staff alert for dispute ${disputeId}: it could not be sent for ${DISPUTE_ALERT_RETRY_WINDOW_MS / 3_600_000} hours. The event is being acknowledged so Stripe stops redelivering it. NOBODY HAS BEEN EMAILED ABOUT THIS DISPUTE. Look it up in the Stripe dashboard.`,
  );
  // Best-effort second route to staff (rate-limited, never throws).
  reportServerError(failure, {
    source: "stripe/webhook",
    route: "/api/stripe/webhook",
    method: "POST",
  });
}

/**
 * True while it is still worth asking Stripe to deliver the event again. With
 * no usable timestamp at all the answer is false: an unbounded retry is the
 * one outcome this must never produce.
 */
function withinRetryWindow(
  eventCreated: number | null | undefined,
  disputeCreated: number | null | undefined,
  now: Date,
): boolean {
  const startedSeconds = [eventCreated, disputeCreated].find(
    (value): value is number =>
      typeof value === "number" && Number.isFinite(value) && value > 0,
  );
  if (startedSeconds === undefined) return false;
  return now.getTime() - startedSeconds * 1000 < DISPUTE_ALERT_RETRY_WINDOW_MS;
}

type DisputedAccount = {
  businessId: string | null;
  businessName: string | null;
};

const UNMATCHED: DisputedAccount = { businessId: null, businessName: null };

async function resolveDisputedAccount(
  dispute: Stripe.Dispute,
): Promise<DisputedAccount> {
  try {
    const customerId = await resolveDisputeCustomerId(dispute);
    if (!customerId) return UNMATCHED;

    const { data: subscription, error: subscriptionError } = await supabaseAdmin
      .from("subscriptions")
      .select("business_id")
      .eq("stripe_customer_id", customerId)
      .limit(1)
      .maybeSingle<{ business_id: string | null }>();
    if (subscriptionError || !subscription?.business_id) return UNMATCHED;

    const { data: business, error: businessError } = await supabaseAdmin
      .from("businesses")
      .select("name")
      .eq("id", subscription.business_id)
      .maybeSingle<{ name: string | null }>();
    return {
      businessId: subscription.business_id,
      businessName: businessError ? null : (business?.name?.trim() || null),
    };
  } catch (error) {
    console.error(
      "[stripe:webhook] Could not match a dispute to an account; alerting without it",
      error instanceof Error ? error.name : "unknown",
    );
    return UNMATCHED;
  }
}

async function resolveDisputeCustomerId(
  dispute: Stripe.Dispute,
): Promise<string | null> {
  // The event carries the charge as an id. One bounded Stripe read turns it
  // into the customer; an already expanded charge needs no read at all.
  const charge =
    typeof dispute.charge === "string"
      ? await stripe.charges.retrieve(dispute.charge)
      : dispute.charge;
  const customer = charge?.customer;
  if (typeof customer === "string") return customer;
  return customer && typeof customer.id === "string" ? customer.id : null;
}
