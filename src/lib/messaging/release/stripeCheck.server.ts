import "server-only";

import { stripe } from "@/lib/stripe/client";
import { SUBSCRIPTION_WAIT_DAYS } from "./config";
import type { ReleaseSkip } from "./types";

/**
 * Live Stripe proof that a business's subscription really ended, when, and
 * that the customer has not come back.
 *
 * The local subscriptions row can be stale (a missed webhook must never make
 * a paying customer look gone), so nothing is released on the local row
 * alone. Every unclear answer is a "no": the business is looked at again
 * later or handed to staff.
 */

export type SubscriptionEndCheck =
  | { ok: true; endedAt: Date }
  | ({ ok: false } & ReleaseSkip);

const HOUR = 3600;
const DAY = 86_400;
// No retries and a short timeout: an unclear answer is simply a "no" until
// the next run, and the check sits in front of an irreversible call.
const STRIPE_OPTIONS = { maxNetworkRetries: 0, timeout: 8_000 };
/** Subscription states that can never bill or resume. */
const TERMINAL_STATUSES = new Set(["canceled", "incomplete_expired"]);

function skip(
  outcome: string,
  recheckSeconds: number,
  notify: boolean
): SubscriptionEndCheck {
  return { ok: false, outcome, recheckSeconds, notify };
}

function customerIdOf(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    const id = (value as { id?: unknown }).id;
    return typeof id === "string" ? id : null;
  }
  return null;
}

function isMissingResource(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { code?: unknown; statusCode?: unknown };
  return candidate.code === "resource_missing" || candidate.statusCode === 404;
}

export async function checkSubscriptionEnded(input: {
  businessId: string;
  subscriptionId: string;
  customerId: string;
  /** Subscription ends before this moment are never released automatically. */
  automationStartsAt: Date;
  now: Date;
}): Promise<SubscriptionEndCheck> {
  const { businessId, subscriptionId, customerId, automationStartsAt, now } =
    input;

  let subscription;
  try {
    subscription = await stripe.subscriptions.retrieve(
      subscriptionId,
      undefined,
      STRIPE_OPTIONS
    );
  } catch (error) {
    return isMissingResource(error)
      ? skip("stripe_subscription_missing", 7 * DAY, true)
      : skip("stripe_unavailable", HOUR, false);
  }

  if (
    subscription.id !== subscriptionId ||
    customerIdOf(subscription.customer) !== customerId ||
    subscription.metadata?.business_id !== businessId
  ) {
    return skip("stripe_identity_unconfirmed", 7 * DAY, true);
  }

  if (subscription.status !== "canceled") {
    return skip("subscription_not_ended", DAY, false);
  }
  if (
    typeof subscription.ended_at !== "number" ||
    !Number.isFinite(subscription.ended_at) ||
    subscription.ended_at <= 0
  ) {
    return skip("stripe_end_date_missing", 7 * DAY, true);
  }

  // The customer may have come back on a different subscription that the
  // local row does not know about yet.
  let others;
  try {
    others = await stripe.subscriptions.list(
      { customer: customerId, status: "all", limit: 100 },
      STRIPE_OPTIONS
    );
  } catch {
    return skip("stripe_unavailable", HOUR, false);
  }
  if (others.has_more) {
    return skip("customer_subscriptions_unclear", 7 * DAY, true);
  }
  for (const other of others.data) {
    if (other.id === subscriptionId) continue;
    if (!TERMINAL_STATUSES.has(other.status)) {
      return skip("customer_has_other_subscription", DAY, false);
    }
    // A later ending on another subscription means the local row is stale
    // and the 30 days should be counted from that later date.
    if (
      other.status === "canceled" &&
      typeof other.ended_at === "number" &&
      other.ended_at > subscription.ended_at
    ) {
      return skip("subscription_record_stale", 7 * DAY, true);
    }
  }
  if (!others.data.some((other) => other.id === subscriptionId)) {
    return skip("customer_subscriptions_unclear", 7 * DAY, true);
  }

  // Someone is in the middle of paying right now.
  let openCheckouts;
  try {
    openCheckouts = await stripe.checkout.sessions.list(
      { customer: customerId, status: "open", limit: 1 },
      STRIPE_OPTIONS
    );
  } catch {
    return skip("stripe_unavailable", HOUR, false);
  }
  if (openCheckouts.data.length > 0) {
    return skip("checkout_in_progress", HOUR, false);
  }

  const endedAt = new Date(subscription.ended_at * 1000);
  if (endedAt.getTime() > now.getTime()) {
    return skip("subscription_not_ended", DAY, false);
  }
  if (endedAt.getTime() < automationStartsAt.getTime()) {
    // Ended before automatic release existed: staff decide these by hand.
    return skip("ended_before_automation", 365 * DAY, false);
  }
  const releaseAt = endedAt.getTime() + SUBSCRIPTION_WAIT_DAYS * DAY * 1000;
  if (releaseAt > now.getTime()) {
    const seconds = Math.ceil((releaseAt - now.getTime()) / 1000);
    return skip(
      "waiting_period_not_elapsed",
      Math.min(Math.max(seconds, HOUR), 31 * DAY),
      false
    );
  }

  return { ok: true, endedAt };
}
