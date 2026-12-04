import "server-only";
import { linkServiceAgreementReference } from "@/lib/agreements/service.server";

import { createHash, randomUUID } from "node:crypto";
import type Stripe from "stripe";
import { stripe } from "./client";
import { claimCheckoutPlanFamily } from "@/lib/billing/planFamilyLock.server";
import { createSmsCheckout } from "./smsBilling.server";
import type { SubscriptionPlan } from "@/types/database";
import {
  assertApprovedChatOnlyStripePrice,
  ChatOnlyStripePriceConfigurationError,
} from "./chatOnlyPrice";
import {
  acquireChatOnlyCheckoutAttempt,
  ChatOnlyCheckoutAttemptUnavailableError,
  expireChatOnlyCheckoutAttempt,
  readChatOnlyReacquisitionDecision,
  recordChatOnlyCheckoutSession,
  releaseChatOnlyCheckoutAttemptClaim,
  retireChatOnlyCheckoutAttempt,
} from "./chatOnlyCheckoutAttempt.server";
import {
  syncCheckoutSession,
  syncStripeSubscription,
  type SyncedCheckout,
} from "./subscriptionSync";
import {
  isRejectedDiscountRequest,
  promotionCodeIdOrNull,
} from "./giftDiscount";

export { ChatOnlyStripePriceConfigurationError } from "./chatOnlyPrice";
export {
  canStartChatOnlyReacquisition,
  ChatOnlyCheckoutAttemptConflictError,
  ChatOnlyCheckoutAttemptRecoveryRequiredError,
  ChatOnlyCheckoutAttemptUnavailableError,
} from "./chatOnlyCheckoutAttempt.server";

export class ChatOnlyCheckoutInProgressError extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super("chat_only_checkout_in_progress");
    this.name = "ChatOnlyCheckoutInProgressError";
  }
}

export class ChatOnlyCheckoutSessionExpiredError extends Error {
  constructor() {
    super("chat_only_checkout_session_expired");
    this.name = "ChatOnlyCheckoutSessionExpiredError";
  }
}

export class ChatOnlyCheckoutRecoveredCompletionError extends Error {
  constructor(readonly synced: SyncedCheckout) {
    super("chat_only_checkout_recovered_completion");
    this.name = "ChatOnlyCheckoutRecoveredCompletionError";
  }
}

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

/**
 * The earlier payment attempt never succeeded and its Checkout has expired,
 * but Stripe has not closed the never-paid subscription yet (it does so on
 * its own about a day after the attempt). Nothing new may start until then.
 */
export class ChatOnlyCheckoutPendingExpiryError extends Error {
  constructor() {
    super("chat_only_checkout_pending_expiry");
    this.name = "ChatOnlyCheckoutPendingExpiryError";
  }
}

/**
 * Stripe still reports the earlier subscription as live, so the local
 * "ended" record was stale. It has been refreshed; no second subscription is
 * created.
 */
export class ChatOnlySubscriptionStillActiveError extends Error {
  constructor() {
    super("chat_only_subscription_still_active");
    this.name = "ChatOnlySubscriptionStillActiveError";
  }
}

const BILLING_PORTAL_CONFIGURATION_ENV =
  "STRIPE_BILLING_PORTAL_CONFIGURATION_ID";
const BILLING_PORTAL_CONFIGURATION_ID_PATTERN = /^bpc_[A-Za-z0-9]+$/;

function billingPortalConfigurationId(): string {
  const configurationId = process.env.STRIPE_BILLING_PORTAL_CONFIGURATION_ID;

  if (!configurationId) {
    throw new Error(`${BILLING_PORTAL_CONFIGURATION_ENV} is required`);
  }

  if (!BILLING_PORTAL_CONFIGURATION_ID_PATTERN.test(configurationId)) {
    throw new Error(
      `${BILLING_PORTAL_CONFIGURATION_ENV} must be a Stripe Billing Portal configuration ID (bpc_...)`,
    );
  }

  return configurationId;
}

export async function createCheckoutSession(
  businessId: string,
  plan: SubscriptionPlan,
  planPriceId: string,
  setupFeePriceId: string | null,
  successUrl: string,
  cancelUrl: string,
  mode: "onboarding" | "billing" = "billing",
  requireOnboardingIntent = false,
  agreementId?: string,
  /**
   * A carried gift code that Stripe has just confirmed is usable. When given,
   * a newly created Session has it applied already; otherwise the Session
   * keeps Stripe's own "Add promotion code" field, as before.
   */
  giftPromotionCodeId?: string | null,
): Promise<string | null> {
  const promotionCodeId = promotionCodeIdOrNull(giftPromotionCodeId);

  if (plan === "chat_only") {
    if (setupFeePriceId !== null) {
      throw new ChatOnlyStripePriceConfigurationError();
    }
    await assertChatOnlyStripePrice(planPriceId);
  }

  if (plan === "chat_only") {
    // Migration 064 atomically validates direct authority, claims the Chat
    // family, and creates/recovers the durable attempt under one business-row
    // lock. A separate 059 claim would leave a race that could strand a family
    // lock without any attempt when authority changes between transactions.
    return createSingleFlightChatOnlyCheckout({
      businessId,
      planPriceId,
      successUrl,
      cancelUrl,
      mode,
      agreementId,
      promotionCodeId,
    });
  }

  // Keep onboarding/family authorization; payable SMS work uses durable identity.
  await claimCheckoutPlanFamily(businessId, plan, requireOnboardingIntent);
  return createSmsCheckout({
    businessId, plan, priceId: planPriceId, setupFeePriceId, successUrl, cancelUrl, mode, agreementId,
    ...(promotionCodeId ? { promotionCodeId } : {}),
  });
}

/**
 * Starts (or resumes) a Chat Only Checkout for a customer whose earlier Chat
 * Only subscription has ended, or whose first payment attempt never
 * succeeded. Kept apart from createCheckoutSession so a first purchase runs
 * exactly the code it ran before.
 *
 * Nothing here trusts the local "canceled" label: the earlier subscription is
 * re-read from Stripe, and a new attempt can exist only after Stripe itself
 * reported that subscription as finished for good. Stripe is only read for
 * the earlier subscription, never changed.
 */
export async function createChatOnlyReacquisitionCheckoutSession(args: {
  businessId: string;
  planPriceId: string;
  successUrl: string;
  cancelUrl: string;
  agreementId?: string;
}): Promise<string> {
  await assertChatOnlyStripePrice(args.planPriceId);
  return createSingleFlightChatOnlyCheckout({
    businessId: args.businessId,
    planPriceId: args.planPriceId,
    successUrl: args.successUrl,
    cancelUrl: args.cancelUrl,
    mode: "onboarding",
    agreementId: args.agreementId,
    reacquisition: true,
  });
}

/** The never-paid subscription a live attempt still carries. */
type UnpaidAttemptSubscription = {
  attemptId: string;
  subscriptionId: string;
  customerId: string;
};

async function createSingleFlightChatOnlyCheckout(args: {
  agreementId?: string;
  businessId: string;
  planPriceId: string;
  successUrl: string;
  cancelUrl: string;
  mode: "onboarding" | "billing";
  promotionCodeId?: string | null;
  reacquisition?: boolean;
}): Promise<string> {
  if (args.mode !== "onboarding") {
    throw new ChatOnlyCheckoutAttemptUnavailableError();
  }

  const requestFingerprint = chatOnlyCheckoutRequestFingerprint(args);
  const unpaidSubscription = args.reacquisition
    ? await prepareChatOnlyReacquisition(args.businessId)
    : null;
  const decision = await acquireChatOnlyCheckoutAttempt({
    businessId: args.businessId,
    stripePriceId: args.planPriceId,
    requestFingerprint,
    claimToken: randomUUID(),
  }).catch((error: unknown) => {
    // The database is the authority. If it still refuses after the checks
    // above, the customer gets the contact-support answer, not a retry loop.
    if (
      args.reacquisition &&
      error instanceof ChatOnlyCheckoutAttemptUnavailableError
    ) {
      throw new ChatOnlyReacquisitionUnavailableError();
    }
    throw error;
  });

  if (decision.outcome === "in_progress") {
    throw new ChatOnlyCheckoutInProgressError(decision.retryAfterSeconds);
  }

  if (decision.outcome === "open") {
    const session = await stripe.checkout.sessions.retrieve(decision.sessionId);
    assertAttemptSessionBinding(session, {
      businessId: args.businessId,
      attemptId: decision.attemptId,
      requestFingerprint,
      expectedSessionId: decision.sessionId,
      expectedCustomerId: decision.customerId,
      sessionExpiresAt: decision.sessionExpiresAt,
    });
    await linkServiceAgreementReference(args.agreementId, "stripe_checkout", session.id);
    return resolveKnownChatOnlySession(session, {
      businessId: args.businessId,
      attemptId: decision.attemptId,
      requestFingerprint,
      sessionExpiresAt: decision.sessionExpiresAt,
      unpaidSubscription,
    });
  }

  const expiresAtSeconds = timestampSeconds(decision.sessionExpiresAt);
  const metadata = {
    business_id: args.businessId,
    plan: "chat_only",
    mode: "onboarding",
    checkout_attempt_id: decision.attemptId,
    checkout_request_fingerprint: requestFingerprint,
    checkout_session_expires_at: decision.sessionExpiresAt,
  };

  const sessionParams = {
    client_reference_id: args.businessId,
    mode: "subscription",
    payment_method_types: ["card"],
    line_items: [{ price: args.planPriceId, quantity: 1 }],
    success_url: args.successUrl,
    cancel_url: args.cancelUrl,
    expires_at: expiresAtSeconds,
    subscription_data: { metadata },
    metadata,
  } satisfies Stripe.Checkout.SessionCreateParams;

  let session: Stripe.Checkout.Session | null = null;
  try {
    if (args.promotionCodeId) {
      // The gift variant has its own idempotency key, so the unchanged request
      // below stays byte-for-byte what a customer without a code gets. If the
      // code's standing changes between two tries of one attempt, the earlier
      // variant's Session is left unrecorded: its URL was never returned, so
      // nobody can pay it, and it expires with the attempt.
      try {
        session = await stripe.checkout.sessions.create(
          {
            ...sessionParams,
            discounts: [{ promotion_code: args.promotionCodeId }],
          },
          {
            idempotencyKey: `chat-checkout-session-v1:${decision.attemptId}:gift:${args.promotionCodeId}`,
          },
        );
      } catch (error) {
        // Stripe turned the code down: carry on without it.
        if (!isRejectedDiscountRequest(error)) throw error;
      }
    }
    session ??= await stripe.checkout.sessions.create(
      { ...sessionParams, allow_promotion_codes: true },
      {
        idempotencyKey: `chat-checkout-session-v1:${decision.attemptId}`,
      },
    );
  } catch (error) {
    if (isStripeIdempotencyInUseError(error)) {
      throw new ChatOnlyCheckoutInProgressError(5);
    }
    await releaseAttemptClaimBestEffort(
      decision.attemptId,
      decision.claimToken,
    );
    throw error;
  }

  // Once Stripe returned an object, malformed or contradictory evidence is an
  // ambiguous provider outcome. Keep the durable attempt claimed; never open
  // another generation merely because validation or persistence failed.
  assertAttemptSessionBinding(session, {
    businessId: args.businessId,
    attemptId: decision.attemptId,
    requestFingerprint,
    expectedSessionId: null,
    expectedCustomerId: decision.customerId,
    sessionExpiresAt: decision.sessionExpiresAt,
  });

  if (session.status !== "open") {
    await linkServiceAgreementReference(args.agreementId, "stripe_checkout", session.id);
    return resolveKnownChatOnlySession(session, {
      businessId: args.businessId,
      attemptId: decision.attemptId,
      requestFingerprint,
      sessionExpiresAt: decision.sessionExpiresAt,
      unpaidSubscription,
    });
  }
  if (!session.url) {
    throw new Error("chat_only_checkout_session_url_missing");
  }

  await recordChatOnlyCheckoutSession({
    attemptId: decision.attemptId,
    claimToken: decision.claimToken,
    sessionId: session.id,
    customerId: stripeObjectId(session.customer),
    checkoutUrl: session.url,
    sessionExpiresAt: decision.sessionExpiresAt,
  });

  await linkServiceAgreementReference(args.agreementId, "stripe_checkout", session.id);
  return session.url;
}

async function resolveKnownChatOnlySession(
  session: Stripe.Checkout.Session,
  attempt: {
    businessId: string;
    attemptId: string;
    requestFingerprint: string;
    sessionExpiresAt: string;
    unpaidSubscription?: UnpaidAttemptSubscription | null;
  },
): Promise<string> {
  // Only set on the re-subscribe path, and only for this exact attempt: the
  // attempt carries a subscription whose first payment never succeeded.
  const unpaid =
    attempt.unpaidSubscription?.attemptId === attempt.attemptId
      ? attempt.unpaidSubscription
      : null;

  if (session.status === "expired") {
    if (unpaid) {
      // An attempt that holds a subscription cannot simply expire: that
      // subscription must first be proven finished at Stripe. Throws while
      // Stripe has not closed it yet.
      const stripeStatus = await requireEndedChatOnlySubscription({
        businessId: attempt.businessId,
        ...unpaid,
      });
      await retireEndedChatOnlySubscription({
        businessId: attempt.businessId,
        ...unpaid,
        subscriptionStatus: stripeStatus,
        sessionId: session.id,
        sessionStatus: "expired",
      });
    } else {
      await expireChatOnlyCheckoutAttempt({
        businessId: attempt.businessId,
        attemptId: attempt.attemptId,
        sessionId: session.id,
        requestFingerprint: attempt.requestFingerprint,
        sessionExpiresAt: attempt.sessionExpiresAt,
      });
    }
    // A second HTTP request may now create the reviewed next generation. Keep
    // this request to one recovery/create call and never loop provider calls.
    throw new ChatOnlyCheckoutSessionExpiredError();
  }

  if (session.status === "complete") {
    if (unpaid) {
      // The Checkout finished, yet the local record says the subscription is
      // not active. If Stripe agrees it is finished for good, close the
      // attempt so the next request can start a new one. Otherwise fall
      // through: the ordinary completion sync below repairs a stale record.
      const ended = await readEndedChatOnlySubscription({
        businessId: attempt.businessId,
        ...unpaid,
      });
      if (ended.outcome === "terminal") {
        await retireEndedChatOnlySubscription({
          businessId: attempt.businessId,
          ...unpaid,
          subscriptionStatus: ended.status,
          sessionId: session.id,
          sessionStatus: "complete",
        });
        throw new ChatOnlyCheckoutSessionExpiredError();
      }
    }
    const synced = await syncCheckoutSession(session);
    if (!synced || synced.plan !== "chat_only") {
      throw new Error("chat_only_checkout_completion_sync_unavailable");
    }
    throw new ChatOnlyCheckoutRecoveredCompletionError(synced);
  }

  if (session.status !== "open" || !session.url) {
    throw new Error("chat_only_checkout_session_state_invalid");
  }
  return session.url;
}

/**
 * Decides, before acquisition, whether a new Chat Only Checkout may start for
 * a business whose subscription row says "ended". Returns the never-paid
 * subscription of a live attempt when there is one (it is dealt with once
 * that attempt's Checkout Session is known to be over), otherwise null.
 */
async function prepareChatOnlyReacquisition(
  businessId: string,
): Promise<UnpaidAttemptSubscription | null> {
  const decision = await readChatOnlyReacquisitionDecision(businessId);

  // "first_time" is deliberately not accepted here: this path is entered only
  // for a business whose subscription row says "ended", so that answer would
  // mean the picture changed underneath the request.
  if (decision.decision === "new_generation") {
    return null;
  }

  if (decision.decision === "resume_live") {
    return decision.subscriptionId && decision.customerId
      ? {
          attemptId: decision.attemptId,
          subscriptionId: decision.subscriptionId,
          customerId: decision.customerId,
        }
      : null;
  }

  if (decision.decision === "retirement_required") {
    const ended = {
      businessId,
      attemptId: decision.attemptId,
      subscriptionId: decision.subscriptionId,
      customerId: decision.customerId,
    };
    const stripeStatus = await requireEndedChatOnlySubscription(ended);
    await retireEndedChatOnlySubscription({
      ...ended,
      subscriptionStatus: stripeStatus,
      // A completed attempt needs no Checkout Session proof.
      sessionId: null,
      sessionStatus: null,
    });
    return null;
  }

  throw new ChatOnlyReacquisitionUnavailableError();
}

type EndedChatOnlySubscription =
  | { outcome: "terminal"; status: "canceled" | "incomplete_expired" }
  | { outcome: "pending_expiry" }
  | { outcome: "live"; subscription: Stripe.Subscription }
  | { outcome: "unsupported" };

/**
 * Re-reads the earlier subscription from Stripe and classifies what Stripe
 * says now. Only `canceled` and `incomplete_expired` are terminal: Stripe
 * never bills or reactivates either. Every other status can still change.
 */
async function readEndedChatOnlySubscription(expected: {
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

function isMissingStripeObject(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { code, statusCode } = error as { code?: unknown; statusCode?: unknown };
  return code === "resource_missing" && statusCode === 404;
}

/** As above, but anything short of terminal stops the request. */
async function requireEndedChatOnlySubscription(expected: {
  businessId: string;
  attemptId: string;
  subscriptionId: string;
  customerId: string;
}): Promise<"canceled" | "incomplete_expired"> {
  const ended = await readEndedChatOnlySubscription(expected);

  if (ended.outcome === "terminal") return ended.status;
  if (ended.outcome === "pending_expiry") {
    throw new ChatOnlyCheckoutPendingExpiryError();
  }
  if (ended.outcome === "live") {
    // The customer is still subscribed at Stripe, so the local record missed
    // an update. Refresh it from this fresh read; never sell a second one.
    await syncStripeSubscription(ended.subscription, {
      businessId: expected.businessId,
    });
    throw new ChatOnlySubscriptionStillActiveError();
  }
  throw new ChatOnlyReacquisitionUnavailableError();
}

async function retireEndedChatOnlySubscription(args: {
  businessId: string;
  attemptId: string;
  subscriptionId: string;
  customerId: string;
  subscriptionStatus: "canceled" | "incomplete_expired";
  sessionId: string | null;
  sessionStatus: "expired" | "complete" | null;
}): Promise<void> {
  const retired = await retireChatOnlyCheckoutAttempt(args);
  if (!retired) {
    // The database no longer sees the state this request verified.
    throw new ChatOnlyReacquisitionUnavailableError();
  }
}

function assertAttemptSessionBinding(
  session: Stripe.Checkout.Session,
  expected: {
    businessId: string;
    attemptId: string;
    requestFingerprint: string;
    expectedSessionId: string | null;
    expectedCustomerId: string | null;
    sessionExpiresAt: string;
  },
): void {
  const customerId = stripeObjectId(session.customer);
  if (
    !/^cs_[A-Za-z0-9_]+$/.test(session.id) ||
    (expected.expectedSessionId !== null &&
      session.id !== expected.expectedSessionId) ||
    session.mode !== "subscription" ||
    session.client_reference_id !== expected.businessId ||
    session.metadata?.business_id !== expected.businessId ||
    session.metadata?.plan !== "chat_only" ||
    session.metadata?.mode !== "onboarding" ||
    session.metadata?.checkout_attempt_id !== expected.attemptId ||
    session.metadata?.checkout_request_fingerprint !==
      expected.requestFingerprint ||
    session.metadata?.checkout_session_expires_at !==
      expected.sessionExpiresAt ||
    !Number.isInteger(session.expires_at) ||
    session.expires_at !== timestampSeconds(expected.sessionExpiresAt) ||
    (expected.expectedCustomerId !== null &&
      customerId !== expected.expectedCustomerId)
  ) {
    throw new Error("chat_only_checkout_session_binding_invalid");
  }
}

function chatOnlyCheckoutRequestFingerprint(args: {
  businessId: string;
  planPriceId: string;
  successUrl: string;
  cancelUrl: string;
  mode: "onboarding" | "billing";
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        version: 1,
        businessId: args.businessId,
        plan: "chat_only",
        mode: args.mode,
        planPriceId: args.planPriceId,
        successUrl: args.successUrl,
        cancelUrl: args.cancelUrl,
      }),
      "utf8",
    )
    .digest("hex");
}

function timestampSeconds(value: string): number {
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds) || milliseconds % 1_000 !== 0) {
    throw new Error("chat_only_checkout_session_expiry_invalid");
  }
  return milliseconds / 1_000;
}

function stripeObjectId(
  value: string | { id: string } | null,
): string | null {
  return typeof value === "string" ? value : (value?.id ?? null);
}

function isStripeIdempotencyInUseError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "idempotency_key_in_use"
  );
}

async function releaseAttemptClaimBestEffort(
  attemptId: string,
  claimToken: string,
): Promise<void> {
  const release = releaseChatOnlyCheckoutAttemptClaim({
    attemptId,
    claimToken,
  }).catch(() => undefined);
  let timeout: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    release,
    new Promise<void>((resolve) => {
      timeout = setTimeout(resolve, 500);
    }),
  ]);
  if (timeout) clearTimeout(timeout);
}

async function assertChatOnlyStripePrice(priceId: string): Promise<void> {
  const price = await stripe.prices.retrieve(priceId);
  assertApprovedChatOnlyStripePrice(price, {
    expectedPriceId: priceId,
    requireActive: true,
  });
}

export async function createBillingPortalSession(
  stripeCustomerId: string,
  returnUrl: string,
): Promise<string> {
  const configurationId = billingPortalConfigurationId();
  const session = await stripe.billingPortal.sessions.create({
    customer: stripeCustomerId,
    return_url: returnUrl,
    configuration: configurationId,
  });

  return session.url;
}
