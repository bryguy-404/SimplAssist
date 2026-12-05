import "server-only";

import { supabaseAdmin } from "@/lib/supabase/admin";
import { PlanFamilyTransitionNotSupportedError } from "@/lib/billing/planFamilyLock.server";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class ChatOnlyCheckoutAttemptConflictError extends Error {
  constructor() {
    super("chat_only_checkout_attempt_conflict");
    this.name = "ChatOnlyCheckoutAttemptConflictError";
  }
}

export class ChatOnlyCheckoutAttemptUnavailableError extends Error {
  constructor() {
    super("chat_only_checkout_attempt_unavailable");
    this.name = "ChatOnlyCheckoutAttemptUnavailableError";
  }
}

export class ChatOnlyCheckoutAttemptRecoveryRequiredError extends Error {
  constructor() {
    super("chat_only_checkout_attempt_recovery_required");
    this.name = "ChatOnlyCheckoutAttemptRecoveryRequiredError";
  }
}

export class ChatOnlyCheckoutAttemptStateError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ChatOnlyCheckoutAttemptStateError";
  }
}

export type ChatOnlyCheckoutAttemptDecision =
  | {
      outcome: "create";
      attemptId: string;
      claimToken: string;
      customerId: string | null;
      sessionExpiresAt: string;
    }
  | {
      outcome: "open";
      attemptId: string;
      sessionId: string;
      customerId: string | null;
      sessionExpiresAt: string;
    }
  | {
      outcome: "in_progress";
      attemptId: string;
      customerId: string | null;
      retryAfterSeconds: number;
    };

export async function acquireChatOnlyCheckoutAttempt(args: {
  businessId: string;
  stripePriceId: string;
  requestFingerprint: string;
  claimToken: string;
}): Promise<ChatOnlyCheckoutAttemptDecision> {
  const { data, error } = await supabaseAdmin.rpc(
    "acquire_chat_only_checkout_attempt",
    {
      p_business_id: args.businessId,
      p_stripe_price_id: args.stripePriceId,
      p_request_fingerprint: args.requestFingerprint,
      p_claim_token: args.claimToken,
    },
  );

  if (error) throwAttemptRpcError("acquire", error);
  if (!isRecord(data) || typeof data.status !== "string") {
    throw invalidResponse("acquire");
  }

  if (data.status === "unavailable") {
    throw new ChatOnlyCheckoutAttemptUnavailableError();
  }

  if (data.status === "recovery_required" && isUuid(data.attempt_id)) {
    throw new ChatOnlyCheckoutAttemptRecoveryRequiredError();
  }

  if (
    data.status === "create" &&
    isUuid(data.attempt_id) &&
    isUuid(data.claim_token) &&
    data.claim_token.toLowerCase() === args.claimToken.toLowerCase() &&
    isNullableStripeCustomerId(data.stripe_customer_id) &&
    isSecondAlignedTimestamp(data.checkout_session_expires_at)
  ) {
    return {
      outcome: "create",
      attemptId: data.attempt_id,
      claimToken: data.claim_token,
      customerId: data.stripe_customer_id,
      sessionExpiresAt: data.checkout_session_expires_at,
    };
  }

  if (
    data.status === "open" &&
    isUuid(data.attempt_id) &&
    isStripeSessionId(data.stripe_checkout_session_id) &&
    isNullableStripeCustomerId(data.stripe_customer_id) &&
    isSecondAlignedTimestamp(data.checkout_session_expires_at)
  ) {
    return {
      outcome: "open",
      attemptId: data.attempt_id,
      sessionId: data.stripe_checkout_session_id,
      customerId: data.stripe_customer_id,
      sessionExpiresAt: data.checkout_session_expires_at,
    };
  }

  if (
    data.status === "in_progress" &&
    isUuid(data.attempt_id) &&
    isNullableStripeCustomerId(data.stripe_customer_id) &&
    Number.isInteger(data.retry_after_seconds) &&
    (data.retry_after_seconds as number) >= 1 &&
    (data.retry_after_seconds as number) <= 300
  ) {
    return {
      outcome: "in_progress",
      attemptId: data.attempt_id,
      customerId: data.stripe_customer_id,
      retryAfterSeconds: data.retry_after_seconds as number,
    };
  }

  throw invalidResponse("acquire");
}

export async function recordChatOnlyCheckoutSession(args: {
  attemptId: string;
  claimToken: string;
  sessionId: string;
  customerId: string | null;
  checkoutUrl: string;
  sessionExpiresAt: string;
}): Promise<void> {
  const { data, error } = await supabaseAdmin.rpc(
    "record_chat_only_checkout_session",
    {
      p_attempt_id: args.attemptId,
      p_claim_token: args.claimToken,
      p_stripe_checkout_session_id: args.sessionId,
      p_stripe_customer_id: args.customerId,
      p_checkout_url: args.checkoutUrl,
      p_checkout_session_expires_at: args.sessionExpiresAt,
    },
  );

  requireTrue("record", data, error);
}

export async function releaseChatOnlyCheckoutAttemptClaim(args: {
  attemptId: string;
  claimToken: string;
}): Promise<void> {
  const { data, error } = await supabaseAdmin.rpc(
    "release_chat_only_checkout_attempt_claim",
    {
      p_attempt_id: args.attemptId,
      p_claim_token: args.claimToken,
    },
  );

  requireTrue("release", data, error);
}

export async function completeChatOnlyCheckoutAttempt(args: {
  businessId: string;
  attemptId: string;
  sessionId: string;
  customerId: string;
  subscriptionId: string;
  requestFingerprint: string;
  sessionExpiresAt: string;
}): Promise<void> {
  const { data, error } = await supabaseAdmin.rpc(
    "complete_chat_only_checkout_attempt",
    {
      p_business_id: args.businessId,
      p_attempt_id: args.attemptId,
      p_stripe_checkout_session_id: args.sessionId,
      p_stripe_customer_id: args.customerId,
      p_stripe_subscription_id: args.subscriptionId,
      p_request_fingerprint: args.requestFingerprint,
      p_checkout_session_expires_at: args.sessionExpiresAt,
    },
  );

  requireTrue("complete", data, error);
}

export async function expireChatOnlyCheckoutAttempt(args: {
  businessId: string;
  attemptId: string;
  sessionId: string;
  requestFingerprint: string;
  sessionExpiresAt: string;
}): Promise<void> {
  const { data, error } = await supabaseAdmin.rpc(
    "expire_chat_only_checkout_attempt",
    {
      p_business_id: args.businessId,
      p_attempt_id: args.attemptId,
      p_stripe_checkout_session_id: args.sessionId,
      p_request_fingerprint: args.requestFingerprint,
      p_checkout_session_expires_at: args.sessionExpiresAt,
    },
  );

  requireTrue("expire", data, error);
}

/**
 * For Stripe's own "Checkout expired" notice. Expires the exact attempt, as
 * `expireChatOnlyCheckoutAttempt` does. The one difference: an attempt that
 * holds a subscription cannot expire (the database refuses, because that
 * subscription has to be proven finished at Stripe first), and that refusal
 * is reported as "held_by_subscription", with that subscription's id,
 * instead of an error. Nothing is changed for such an attempt here; the
 * caller may then try the guarded close, which needs Stripe to report the
 * subscription itself as finished. Every other refusal throws exactly as
 * before.
 */
export async function expireChatOnlyCheckoutAttemptUnlessSubscribed(args: {
  businessId: string;
  attemptId: string;
  sessionId: string;
  requestFingerprint: string;
  sessionExpiresAt: string;
}): Promise<
  | { outcome: "expired" }
  | { outcome: "held_by_subscription"; subscriptionId: string }
> {
  const { data, error } = await supabaseAdmin.rpc(
    "expire_chat_only_checkout_attempt",
    {
      p_business_id: args.businessId,
      p_attempt_id: args.attemptId,
      p_stripe_checkout_session_id: args.sessionId,
      p_request_fingerprint: args.requestFingerprint,
      p_checkout_session_expires_at: args.sessionExpiresAt,
    },
  );

  if (error) throwAttemptRpcError("expire", error);
  if (data === true) return { outcome: "expired" };

  const subscriptionId =
    data === false ? await subscriptionHoldingAttempt(args) : null;
  if (subscriptionId !== null) {
    return { outcome: "held_by_subscription", subscriptionId };
  }
  // Same error, same wording, as the plain expiry above.
  throw new ChatOnlyCheckoutAttemptStateError(
    "[stripe:chat-checkout] expire did not confirm the exact attempt.",
  );
}

/**
 * Read-only. Answers the subscription id only when the exact attempt this
 * Checkout Session belongs to is still live and carries one, which is the
 * one reason the expiry above is refused for an otherwise matching request.
 * Any doubt (read failure, another session, another request) answers null,
 * so the caller fails the same way it did before this check existed.
 */
async function subscriptionHoldingAttempt(args: {
  businessId: string;
  attemptId: string;
  sessionId: string;
  requestFingerprint: string;
  sessionExpiresAt: string;
}): Promise<string | null> {
  let data: unknown;
  let error: unknown;
  try {
    ({ data, error } = await supabaseAdmin
      .from("chat_only_checkout_attempts")
      .select(
        "state,stripe_subscription_id,stripe_checkout_session_id,request_fingerprint,checkout_session_expires_at",
      )
      .eq("id", args.attemptId)
      .eq("business_id", args.businessId)
      .maybeSingle());
  } catch {
    return null;
  }

  if (error || !isRecord(data)) return null;

  const held =
    (data.state === "creating" || data.state === "open") &&
    isStripeSubscriptionId(data.stripe_subscription_id) &&
    (data.stripe_checkout_session_id === null ||
      data.stripe_checkout_session_id === args.sessionId) &&
    data.request_fingerprint === args.requestFingerprint &&
    typeof data.checkout_session_expires_at === "string" &&
    Date.parse(data.checkout_session_expires_at) ===
      Date.parse(args.sessionExpiresAt);

  return held ? (data.stripe_subscription_id as string) : null;
}

/** An open attempt that still holds a subscription id. */
export type StaleUnpaidChatOnlyAttempt = {
  businessId: string;
  attemptId: string;
  subscriptionId: string;
};

/**
 * Read-only. Open attempts that still hold a subscription id and were created
 * before the given moment, oldest first. This only finds candidates: whether
 * one may be closed is decided afterwards, by the database decision and by
 * Stripe. Throws when the read fails.
 */
export async function listStaleUnpaidChatOnlyAttempts(args: {
  createdBefore: string;
  limit: number;
}): Promise<StaleUnpaidChatOnlyAttempt[]> {
  const { data, error } = await supabaseAdmin
    .from("chat_only_checkout_attempts")
    .select("id,business_id,stripe_subscription_id")
    .eq("state", "open")
    .not("stripe_subscription_id", "is", null)
    .lt("created_at", args.createdBefore)
    .order("created_at", { ascending: true })
    .limit(args.limit);

  if (error) throwAttemptRpcError("list stale unpaid attempts", error);
  if (!Array.isArray(data)) {
    throw invalidResponse("list stale unpaid attempts");
  }

  const attempts: StaleUnpaidChatOnlyAttempt[] = [];
  for (const row of data as unknown[]) {
    if (
      isRecord(row) &&
      isUuid(row.id) &&
      isUuid(row.business_id) &&
      isStripeSubscriptionId(row.stripe_subscription_id)
    ) {
      attempts.push({
        businessId: row.business_id,
        attemptId: row.id,
        subscriptionId: row.stripe_subscription_id,
      });
    }
  }
  return attempts;
}

/**
 * What the database says about starting another Chat Only Checkout for a
 * business whose earlier subscription has ended (migration
 * 20261204200000_chat_only_resubscribe).
 *
 *   first_time           no subscription-bound history; the original flow.
 *   new_generation       every earlier subscription is retired; a new attempt
 *                        may be created.
 *   resume_live          the one live attempt may continue. When it carries a
 *                        subscription id, that subscription was never paid and
 *                        must be retired before a new attempt can exist.
 *   retirement_required  the ended subscription has to be re-read from Stripe
 *                        and retired first.
 *   unavailable          anything else, including "this database does not
 *                        have the migration yet". Callers keep the existing
 *                        contact-support behaviour.
 */
export type ChatOnlyReacquisitionDecision =
  | { decision: "first_time" }
  | { decision: "new_generation" }
  | {
      decision: "resume_live";
      attemptId: string;
      subscriptionId: string | null;
      customerId: string | null;
      /** The Checkout Session stored on the attempt, when one was recorded. */
      sessionId: string | null;
    }
  | {
      decision: "retirement_required";
      attemptId: string;
      subscriptionId: string;
      customerId: string;
      /** The Checkout Session stored on the attempt, when one was recorded. */
      sessionId: string | null;
    }
  | { decision: "unavailable"; reason: string };

/**
 * Read-only. Never throws: a missing function (migration not applied yet), a
 * database error, or an unexpected shape all mean "unavailable", which is
 * exactly the behaviour that existed before re-subscribe was supported.
 */
export async function readChatOnlyReacquisitionDecision(
  businessId: string,
): Promise<ChatOnlyReacquisitionDecision> {
  let data: unknown;
  let error: unknown;
  try {
    ({ data, error } = await supabaseAdmin.rpc(
      "chat_only_reacquisition_decision",
      { p_business_id: businessId },
    ));
  } catch {
    return { decision: "unavailable", reason: "decision_failed" };
  }

  if (error) {
    if (isMissingFunctionError(error)) {
      return { decision: "unavailable", reason: "not_installed" };
    }
    console.warn("[stripe:chat-checkout] reacquisition decision failed", {
      code: isRecord(error) && typeof error.code === "string"
        ? error.code
        : null,
    });
    return { decision: "unavailable", reason: "decision_failed" };
  }

  if (!isRecord(data) || typeof data.decision !== "string") {
    return { decision: "unavailable", reason: "invalid_response" };
  }

  if (data.decision === "first_time" || data.decision === "new_generation") {
    return { decision: data.decision };
  }

  if (data.decision === "unavailable") {
    return {
      decision: "unavailable",
      reason:
        typeof data.reason === "string" && /^[a-z_]{1,64}$/.test(data.reason)
          ? data.reason
          : "unspecified",
    };
  }

  const subscriptionId = data.stripe_subscription_id ?? null;
  const customerId = data.stripe_customer_id ?? null;
  const sessionId = data.stripe_checkout_session_id ?? null;

  // The stored Checkout Session id is evidence used to close an attempt, so a
  // value that is not a Checkout Session id is not accepted as an answer.
  if (sessionId !== null && !isStripeSessionId(sessionId)) {
    return { decision: "unavailable", reason: "invalid_response" };
  }

  if (
    data.decision === "resume_live" &&
    isUuid(data.attempt_id) &&
    (subscriptionId === null || isStripeSubscriptionId(subscriptionId)) &&
    isNullableStripeCustomerId(customerId) &&
    // A live attempt that carries a subscription always reports its customer.
    (subscriptionId === null || customerId !== null)
  ) {
    return {
      decision: "resume_live",
      attemptId: data.attempt_id,
      subscriptionId,
      customerId,
      sessionId,
    };
  }

  if (
    data.decision === "retirement_required" &&
    isUuid(data.attempt_id) &&
    isStripeSubscriptionId(subscriptionId) &&
    isNullableStripeCustomerId(customerId) &&
    customerId !== null
  ) {
    return {
      decision: "retirement_required",
      attemptId: data.attempt_id,
      subscriptionId,
      customerId,
      sessionId,
    };
  }

  return { decision: "unavailable", reason: "invalid_response" };
}

/**
 * Whether a customer whose Chat Only subscription row says "ended" may be
 * offered the pay button again. This is only a preview for the screen and an
 * early answer for the Checkout route; the real decision is made again, with
 * Stripe re-read, when Checkout is actually requested.
 */
export async function canStartChatOnlyReacquisition(
  businessId: string,
): Promise<boolean> {
  const decision = await readChatOnlyReacquisitionDecision(businessId);
  return (
    decision.decision === "resume_live" ||
    decision.decision === "retirement_required" ||
    decision.decision === "new_generation"
  );
}

/**
 * Records that Stripe itself reported an attempt's subscription as finished
 * for good. The database accepts only Stripe's two terminal statuses and
 * re-checks every local binding under the business lock. Returns false when
 * the database declines (the local state no longer matches); exact retries
 * return true.
 */
export async function retireChatOnlyCheckoutAttempt(args: {
  businessId: string;
  attemptId: string;
  subscriptionId: string;
  customerId: string;
  subscriptionStatus: "canceled" | "incomplete_expired";
  /** Required, with its status, for an attempt that never completed. */
  sessionId: string | null;
  sessionStatus: "expired" | "complete" | null;
}): Promise<boolean> {
  const { data, error } = await supabaseAdmin.rpc(
    "retire_chat_only_checkout_attempt",
    {
      p_business_id: args.businessId,
      p_attempt_id: args.attemptId,
      p_stripe_subscription_id: args.subscriptionId,
      p_stripe_customer_id: args.customerId,
      p_stripe_subscription_status: args.subscriptionStatus,
      p_stripe_checkout_session_id: args.sessionId,
      p_stripe_checkout_session_status: args.sessionStatus,
    },
  );

  if (error) throwAttemptRpcError("retire", error);
  if (typeof data !== "boolean") throw invalidResponse("retire");
  return data;
}

function requireTrue(
  operation: string,
  data: unknown,
  error: unknown,
): void {
  if (error) throwAttemptRpcError(operation, error);
  if (data !== true) {
    throw new ChatOnlyCheckoutAttemptStateError(
      `[stripe:chat-checkout] ${operation} did not confirm the exact attempt.`,
    );
  }
}

function throwAttemptRpcError(operation: string, error: unknown): never {
  const message = databaseErrorText(error);
  if (/\bchat_only_checkout_attempt_conflict\b/.test(message)) {
    throw new ChatOnlyCheckoutAttemptConflictError();
  }
  if (/\bplan_family_transition_not_supported\b/.test(message)) {
    throw new PlanFamilyTransitionNotSupportedError();
  }
  throw new ChatOnlyCheckoutAttemptStateError(
    `[stripe:chat-checkout] ${operation} failed: ${message}`,
    { cause: error },
  );
}

function invalidResponse(operation: string): ChatOnlyCheckoutAttemptStateError {
  return new ChatOnlyCheckoutAttemptStateError(
    `[stripe:chat-checkout] ${operation} returned an invalid response.`,
  );
}

function databaseErrorText(error: unknown): string {
  if (!isRecord(error)) return "database_error";
  return [error.message, error.details, error.hint]
    .filter((value): value is string => typeof value === "string")
    .join(" ") || "database_error";
}

/** PostgREST (PGRST202) or Postgres (42883): the function does not exist. */
function isMissingFunctionError(error: unknown): boolean {
  return (
    isRecord(error) &&
    (error.code === "PGRST202" || error.code === "42883")
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

function isSecondAlignedTimestamp(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 20 &&
    value.length <= 40 &&
    Number.isFinite(Date.parse(value)) &&
    Date.parse(value) % 1_000 === 0
  );
}

function isStripeSessionId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 4 &&
    value.length <= 255 &&
    /^cs_[A-Za-z0-9_]+$/.test(value)
  );
}

function isStripeSubscriptionId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 5 &&
    value.length <= 255 &&
    /^sub_[A-Za-z0-9]+$/.test(value)
  );
}

function isNullableStripeCustomerId(value: unknown): value is string | null {
  return (
    value === null ||
    (typeof value === "string" &&
      value.length >= 5 &&
      value.length <= 255 &&
      /^cus_[A-Za-z0-9]+$/.test(value))
  );
}
