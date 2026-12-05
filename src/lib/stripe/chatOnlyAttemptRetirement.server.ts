import "server-only";

import type Stripe from "stripe";
import { stripe } from "./client";
import {
  listStaleUnpaidChatOnlyAttempts,
  readChatOnlyReacquisitionDecision,
  retireChatOnlyCheckoutAttempt,
} from "./chatOnlyCheckoutAttempt.server";

/**
 * Shared by the Checkout path (checkout.ts) and the Stripe event path
 * (subscriptionSync.ts): how an earlier Chat Only subscription is proven
 * finished at Stripe, and how an attempt whose first payment never succeeded
 * is closed. This module must not import either of those two files.
 *
 * Stripe is only ever READ here. Nothing in this file cancels, expires or
 * changes a subscription or a Checkout Session.
 */

/**
 * A new Chat Only Checkout cannot start on its own for this account: the
 * database does not support it yet, or its history needs a person to look.
 * The customer keeps the existing contact-support answer.
 */
export class ChatOnlyReacquisitionUnavailableError extends Error {
  constructor() {
    super("chat_only_reacquisition_unavailable");
    this.name = "ChatOnlyReacquisitionUnavailableError";
  }
}

export type EndedChatOnlySubscription =
  | { outcome: "terminal"; status: "canceled" | "incomplete_expired" }
  | { outcome: "pending_expiry" }
  | { outcome: "live"; subscription: Stripe.Subscription }
  | { outcome: "unsupported" };

/**
 * Re-reads the earlier subscription from Stripe and classifies what Stripe
 * says now. Only `canceled` and `incomplete_expired` are terminal: Stripe
 * never bills or reactivates either. Every other status can still change.
 */
export async function readEndedChatOnlySubscription(expected: {
  businessId: string;
  attemptId: string;
  subscriptionId: string;
  customerId: string;
}): Promise<EndedChatOnlySubscription> {
  let subscription: Stripe.Subscription;
  try {
    subscription = await stripe.subscriptions.retrieve(
      expected.subscriptionId,
    );
  } catch (error) {
    // Stripe has no such subscription, so nothing can be proven about it and
    // retrying will never help: a person has to look. Every other failure
    // (network, rate limit) passes through and can be retried.
    if (isMissingStripeObject(error)) {
      throw new ChatOnlyReacquisitionUnavailableError();
    }
    throw error;
  }

  // The object must be the exact subscription this attempt created for this
  // business. Anything else is not evidence about it.
  if (
    subscription.id !== expected.subscriptionId ||
    stripeObjectId(subscription.customer) !== expected.customerId ||
    subscription.metadata?.business_id !== expected.businessId ||
    subscription.metadata?.plan !== "chat_only" ||
    subscription.metadata?.checkout_attempt_id !== expected.attemptId
  ) {
    throw new ChatOnlyReacquisitionUnavailableError();
  }

  switch (subscription.status) {
    case "canceled":
    case "incomplete_expired":
      return { outcome: "terminal", status: subscription.status };
    case "incomplete":
      return { outcome: "pending_expiry" };
    case "active":
    case "trialing":
    case "past_due":
      return { outcome: "live", subscription };
    default:
      // unpaid, paused, or a status this code does not know: a person decides.
      return { outcome: "unsupported" };
  }
}

/** An attempt that carries a subscription whose first payment never succeeded. */
export type UnpaidChatOnlyAttempt = {
  businessId: string;
  attemptId: string;
  subscriptionId: string;
  customerId: string;
  /** The Checkout Session id stored on the attempt; null when none was. */
  sessionId: string | null;
};

export type UnpaidChatOnlyAttemptClosure =
  | {
      closed: true;
      subscriptionStatus: "canceled" | "incomplete_expired";
      sessionStatus: "expired" | "complete";
    }
  | {
      closed: false;
      reason:
        | "no_stored_session"
        | "subscription_unverified"
        | "subscription_not_terminal"
        | "session_unverified"
        | "session_not_finished"
        | "declined";
    };

/**
 * Closes a never-paid attempt when, and only when, Stripe itself says both
 * halves are over: the subscription is terminal AND the attempt's own
 * Checkout Session is expired or complete. Both are re-read from Stripe here;
 * no event copy and no request detail is trusted.
 *
 * The Checkout Session is identified by the id stored on the attempt and by
 * its own business/attempt metadata, never by the details of a new request
 * (a new request may carry a different price or return address).
 *
 * Every "not yet" or "not provable" answer returns `closed: false` and
 * changes nothing. Only unexpected failures (network, database) throw.
 */
export async function closeFinishedUnpaidChatOnlyAttempt(
  attempt: UnpaidChatOnlyAttempt,
): Promise<UnpaidChatOnlyAttemptClosure> {
  if (attempt.sessionId === null) {
    return { closed: false, reason: "no_stored_session" };
  }

  let ended: EndedChatOnlySubscription;
  try {
    ended = await readEndedChatOnlySubscription(attempt);
  } catch (error) {
    if (error instanceof ChatOnlyReacquisitionUnavailableError) {
      return { closed: false, reason: "subscription_unverified" };
    }
    throw error;
  }
  if (ended.outcome !== "terminal") {
    return { closed: false, reason: "subscription_not_terminal" };
  }

  let session: Stripe.Checkout.Session;
  try {
    session = await stripe.checkout.sessions.retrieve(attempt.sessionId);
  } catch (error) {
    if (isMissingStripeObject(error)) {
      return { closed: false, reason: "session_unverified" };
    }
    throw error;
  }
  if (!isAttemptCheckoutSession(session, attempt)) {
    return { closed: false, reason: "session_unverified" };
  }
  if (session.status !== "expired" && session.status !== "complete") {
    return { closed: false, reason: "session_not_finished" };
  }

  const retired = await retireChatOnlyCheckoutAttempt({
    businessId: attempt.businessId,
    attemptId: attempt.attemptId,
    subscriptionId: attempt.subscriptionId,
    customerId: attempt.customerId,
    subscriptionStatus: ended.status,
    sessionId: session.id,
    sessionStatus: session.status,
  });
  if (!retired) {
    // The database no longer sees the state that was just verified.
    return { closed: false, reason: "declined" };
  }

  return {
    closed: true,
    subscriptionStatus: ended.status,
    sessionStatus: session.status,
  };
}

/**
 * As above, for callers that must carry on whatever happens: any failure is
 * logged and answered as "not closed". Never throws.
 */
export async function tryCloseFinishedUnpaidChatOnlyAttempt(
  attempt: UnpaidChatOnlyAttempt,
): Promise<boolean> {
  try {
    return (await closeFinishedUnpaidChatOnlyAttempt(attempt)).closed;
  } catch (error) {
    logClosureFailure(error);
    return false;
  }
}

/**
 * Called after a Stripe subscription event has been recorded. When the event
 * shows a Chat Only subscription as finished for good and that subscription
 * belongs to an attempt whose first payment never succeeded, the attempt is
 * closed without waiting for the customer to come back.
 *
 * The first test below is the only work done for every other subscription
 * (healthy, first-time, another plan): no database or Stripe call is made.
 * Never throws, so it cannot fail the event that triggered it.
 */
export async function closeUnpaidChatOnlyAttemptAfterSubscriptionEnd(
  subscription: Stripe.Subscription,
): Promise<boolean> {
  try {
    if (
      subscription.status !== "incomplete_expired" &&
      subscription.status !== "canceled"
    ) {
      return false;
    }

    const businessId = subscription.metadata?.business_id;
    const attemptId = subscription.metadata?.checkout_attempt_id;
    if (
      subscription.metadata?.plan !== "chat_only" ||
      !isUuid(businessId) ||
      !isUuid(attemptId)
    ) {
      return false;
    }

    return await closeUnpaidChatOnlyAttemptIfFinished({
      businessId,
      attemptId,
      subscriptionId: subscription.id,
    });
  } catch (error) {
    logClosureFailure(error);
    return false;
  }
}

/**
 * The one guarded close every unattended path goes through (a Stripe
 * subscription notice, Stripe's "Checkout expired" notice, and the retry
 * sweep). The caller only names an attempt and the subscription it believes
 * the attempt holds; nothing the caller says is taken as proof.
 *
 *   1. The database must agree that this exact subscription sits on the one
 *      live attempt of the business. An attempt that once completed (a paid
 *      subscription that ended) answers "retirement_required" and is left
 *      for the re-subscribe request.
 *   2. Stripe is re-read for the subscription and for the attempt's stored
 *      Checkout Session, and both must be over
 *      (`closeFinishedUnpaidChatOnlyAttempt`).
 *
 * Never throws: a failure is logged and answered as "not closed".
 */
export async function closeUnpaidChatOnlyAttemptIfFinished(candidate: {
  businessId: string;
  attemptId: string;
  subscriptionId: string;
}): Promise<boolean> {
  try {
    const decision = await readChatOnlyReacquisitionDecision(
      candidate.businessId,
    );
    if (
      decision.decision !== "resume_live" ||
      decision.attemptId !== candidate.attemptId ||
      decision.subscriptionId !== candidate.subscriptionId ||
      decision.customerId === null ||
      decision.sessionId === null
    ) {
      return false;
    }

    const closure = await closeFinishedUnpaidChatOnlyAttempt({
      businessId: candidate.businessId,
      attemptId: decision.attemptId,
      subscriptionId: decision.subscriptionId,
      customerId: decision.customerId,
      sessionId: decision.sessionId,
    });
    return closure.closed;
  } catch (error) {
    logClosureFailure(error);
    return false;
  }
}

// Retry sweep. Stripe's notices are the normal trigger; this is only the
// safety net for a notice whose close failed (Stripe or the database briefly
// unavailable) or never arrived.
const SWEEP_INTERVAL_MS = 10 * 60_000;
// Stripe closes a never-paid subscription 23 hours after creating it, and the
// subscription is created within the Checkout's one-hour life. An attempt
// this old therefore has nothing left in flight.
const SWEEP_MINIMUM_ATTEMPT_AGE_MS = 24 * 60 * 60_000;
const SWEEP_CANDIDATES_READ = 50;
const SWEEP_ATTEMPTS_PER_PASS = 5;
// An attempt that could not be closed is left alone for this long, so one
// that can never close does not use up every pass.
const SWEEP_RETRY_AFTER_MS = 60 * 60_000;

let lastSweepStartedAt = 0;
let sweepRunning = false;
const sweepLastTriedAt = new Map<string, number>();

/**
 * For the maintenance heartbeat. At most once every ten minutes per server
 * process, looks for open attempts that still hold a subscription a day
 * after they were created, and puts at most five of them through the same
 * guarded close as above. Candidates come from the database only; whether
 * any is closed is decided by the database decision and by Stripe, exactly
 * as for a notice. Never throws.
 */
export async function sweepUnpaidChatOnlyAttempts(): Promise<void> {
  const now = Date.now();
  if (sweepRunning || now - lastSweepStartedAt < SWEEP_INTERVAL_MS) return;
  sweepRunning = true;
  lastSweepStartedAt = now;

  try {
    sweepLastTriedAt.forEach((triedAt, attemptId) => {
      if (now - triedAt >= SWEEP_RETRY_AFTER_MS) {
        sweepLastTriedAt.delete(attemptId);
      }
    });

    const candidates = await listStaleUnpaidChatOnlyAttempts({
      createdBefore: new Date(
        now - SWEEP_MINIMUM_ATTEMPT_AGE_MS,
      ).toISOString(),
      limit: SWEEP_CANDIDATES_READ,
    });

    let tried = 0;
    for (const candidate of candidates) {
      if (tried >= SWEEP_ATTEMPTS_PER_PASS) break;
      if (sweepLastTriedAt.has(candidate.attemptId)) continue;
      tried += 1;
      sweepLastTriedAt.set(candidate.attemptId, now);
      if (await closeUnpaidChatOnlyAttemptIfFinished(candidate)) {
        sweepLastTriedAt.delete(candidate.attemptId);
      }
    }
  } catch (error) {
    logClosureFailure(error);
  } finally {
    sweepRunning = false;
  }
}

/**
 * The Checkout Session must be the one stored on the attempt, created by this
 * application for this business and this attempt. Its request fingerprint is
 * deliberately not compared: that belongs to the request that created it.
 */
export function isAttemptCheckoutSession(
  session: Stripe.Checkout.Session,
  attempt: UnpaidChatOnlyAttempt,
): boolean {
  const sessionSubscriptionId = stripeObjectId(session.subscription);
  const sessionCustomerId = stripeObjectId(session.customer);

  return (
    session.id === attempt.sessionId &&
    session.mode === "subscription" &&
    session.client_reference_id === attempt.businessId &&
    session.metadata?.business_id === attempt.businessId &&
    session.metadata?.plan === "chat_only" &&
    session.metadata?.mode === "onboarding" &&
    session.metadata?.checkout_attempt_id === attempt.attemptId &&
    // A completed Session always names its subscription. One that never
    // completed may name neither; when it does, they must be this attempt's.
    (sessionSubscriptionId === attempt.subscriptionId ||
      (sessionSubscriptionId === null && session.status !== "complete")) &&
    (sessionCustomerId === null || sessionCustomerId === attempt.customerId)
  );
}

function logClosureFailure(error: unknown): void {
  console.warn("[stripe:chat-checkout] unpaid attempt closure failed", {
    error: error instanceof Error ? error.name : "unknown",
  });
}

export function isMissingStripeObject(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { code, statusCode } = error as { code?: unknown; statusCode?: unknown };
  return code === "resource_missing" && statusCode === 404;
}

export function stripeObjectId(
  value: string | { id: string } | null | undefined,
): string | null {
  return typeof value === "string" ? value : (value?.id ?? null);
}

function isUuid(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      value,
    )
  );
}
