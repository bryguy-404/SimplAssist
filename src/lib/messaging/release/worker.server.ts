import "server-only";

import { supabaseAdmin } from "@/lib/supabase/admin";
import { sendTelnyxReleaseAlertEmail } from "@/lib/email/telnyxReleaseAlert";
import {
  ACTION_LEASE_SECONDS,
  DEFAULT_TICK_BUDGET_MS,
  MAX_ACTIONS_PER_TICK,
  MAX_CANDIDATES_PER_TICK,
  MAX_HANDBACKS,
  MAX_HOUSEKEEPING_RUNS_PER_TICK,
  MAX_PHONE_RELEASES_PER_DAY,
  MAX_PHONE_RELEASES_PER_TICK,
  RELEASE_WORKER_NAME,
  TICK_MIN_INTERVAL_SECONDS,
  releaseRuntimeGate,
} from "./config";
import { executeReleaseAction } from "./executeAction.server";
import {
  checkSubscriptionEnded,
  type SubscriptionEndCheck,
} from "./stripeCheck.server";
import { verifyBusinessResources } from "./telnyxRead.server";
import type {
  ClaimedReleaseAction,
  ReleaseActionResult,
  ReleaseActionType,
  ReleaseCandidate,
  ReleaseReasonType,
  ReleaseSkip,
  TelnyxReleaseTickResult,
} from "./types";

/**
 * The automatic Telnyx release worker.
 *
 * Rule: a business's phone number(s), then its campaign, messaging profile
 * and voice application, are released 30 days after its subscription ends
 * and 60 days after an account deletion. A customer who comes back inside
 * the window keeps everything, because nothing at all is changed for a
 * business until its wait is over.
 *
 * One run ("tick") does, in order:
 *   0. Housekeeping, whether the kill switch is on or off: one database
 *      call that moves releases this worker set up and left open to a final
 *      state (parked for staff, or undone because the customer came back).
 *      It never releases anything and never calls Stripe or Telnyx.
 *   1. Nothing more, when the kill switch is off (environment or database).
 *   2. Tidies up: closes finished subscription releases and undoes any that
 *      are set up but whose customer has come back.
 *   3. Looks at a few businesses whose wait may be over. For each one it
 *      asks Stripe (subscription really ended, when, no new subscription,
 *      no checkout in progress) and Telnyx (every resource carries this
 *      business's stamp), then asks the database to set the release up.
 *      The database re-checks everything and refuses when anything is
 *      unclear.
 *   4. Performs due release actions one at a time, number first. Before each
 *      one it reads Telnyx, asks Stripe again (never a remembered answer),
 *      and last of all asks the database, which re-checks the release under
 *      the business row lock; the authorization gate then repeats that check.
 *      It stops after a small number of phone numbers per run and per day.
 *   5. Emails staff about every release performed, every failure and every
 *      business that needs a person to decide.
 *
 * Uncertain always means "do not release".
 */

const DAY = 86_400;
const HOUR = 3600;

const ACTION_TYPES: ReadonlySet<string> = new Set<ReleaseActionType>([
  "phone_number_assignment",
  "phone_number",
  "campaign",
  "messaging_profile",
  "voice_application",
]);

/** Business-level reasons that fix themselves and need no email. */
const QUIET_BLOCKER_CODES = [
  "release_disabled",
  "outside_single_business_test",
  "release_run_exists",
  "account_deletion_pending",
  "reactivation_in_progress",
  "billing_change_in_flight",
  "account_not_deleted",
  "already_scrubbed",
];
const QUIET_BLOCKERS: ReadonlySet<string> = new Set(QUIET_BLOCKER_CODES);

/**
 * Reasons a step cannot go ahead right now that pass on their own. The step
 * is handed back untouched and looked at again later; nothing is undone or
 * parked unless it keeps happening (MAX_HANDBACKS).
 */
const WAIT_REASONS: ReadonlySet<string> = new Set([
  "check_unavailable",
  "provider_lookup_failed",
  "release_switched_off",
  "release_fence_declined",
  "release_disabled",
  "outside_single_business_test",
  "waiting_period_not_elapsed",
  "deletion_billing_not_closed",
  "daily_release_cap_reached",
]);

/**
 * The customer is doing something right now (paying, changing plan, coming
 * back). A release nothing has been sent for is undone at once so they are
 * not held up; one that is part-way through waits and is looked at again.
 */
const CUSTOMER_ACTIVITY_REASONS: ReadonlySet<string> = new Set([
  "checkout_in_progress",
  "billing_change_in_flight",
  "reactivation_in_progress",
  "review_texting_in_flight",
  "texting_upgrade_in_flight",
]);

/** Results of the database set-up step that need no email. */
const QUIET_PREPARE_OUTCOMES: ReadonlySet<string> = new Set([
  ...QUIET_BLOCKER_CODES,
  "subscription_not_ended",
  "ended_before_automation",
  "deleted_before_automation",
  "waiting_period_not_elapsed",
  "deletion_run_not_ready",
  "nothing_to_release",
]);

function isString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function parseCandidates(value: unknown): ReleaseCandidate[] {
  if (!Array.isArray(value)) return [];
  const candidates: ReleaseCandidate[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    if (
      !isString(row.business_id) ||
      (row.reason_type !== "subscription_ended" &&
        row.reason_type !== "account_deletion")
    ) {
      continue;
    }
    candidates.push({
      businessId: row.business_id,
      reasonType: row.reason_type,
      subjectRef: isString(row.subject_ref) ? row.subject_ref : null,
      stripeSubscriptionId: isString(row.stripe_subscription_id)
        ? row.stripe_subscription_id
        : null,
      stripeCustomerId: isString(row.stripe_customer_id)
        ? row.stripe_customer_id
        : null,
      runId: isString(row.run_id) ? row.run_id : null,
    });
  }
  return candidates;
}

function parseClaimedAction(value: unknown): ClaimedReleaseAction | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (
    !isString(row.id) ||
    !isString(row.run_id) ||
    !isString(row.business_id) ||
    !isString(row.resource_type) ||
    !ACTION_TYPES.has(row.resource_type) ||
    !isString(row.provider_id) ||
    !isString(row.lease_token) ||
    typeof row.attempt_count !== "number"
  ) {
    return null;
  }
  return {
    id: row.id,
    runId: row.run_id,
    businessId: row.business_id,
    resourceType: row.resource_type as ReleaseActionType,
    providerId: row.provider_id,
    canonicalE164: isString(row.canonical_e164) ? row.canonical_e164 : null,
    expectedParentCampaignId: isString(row.expected_parent_campaign_id)
      ? row.expected_parent_campaign_id
      : null,
    leaseToken: row.lease_token,
    attemptCount: row.attempt_count,
  };
}

interface TickContext {
  result: TelnyxReleaseTickResult;
  automationStartsAt: Date;
  protectedMessagingProfileId: string;
  protectedVoiceApplicationId: string;
  now: () => Date;
  deadline: number;
  /** What is left of the daily cap on executed phone-number releases. */
  phoneReleasesLeftToday: number;
}

function outOfTime(context: TickContext): boolean {
  return context.now().getTime() >= context.deadline;
}

function fail(
  context: TickContext,
  businessId: string | null,
  stage: string,
  code: string
): void {
  context.result.failures.push({ businessId, stage, code });
}

async function recordCheck(
  context: TickContext,
  candidate: {
    businessId: string;
    reasonType: ReleaseReasonType;
    subjectRef: string | null;
  },
  skip: ReleaseSkip
): Promise<boolean> {
  try {
    const { data, error } = await supabaseAdmin.rpc(
      "telnyx_release_automation_record_check",
      {
        p_business_id: candidate.businessId,
        p_reason_type: candidate.reasonType,
        p_subject_ref: candidate.subjectRef,
        p_outcome: skip.outcome,
        p_recheck_seconds: Math.min(
          Math.max(Math.round(skip.recheckSeconds), 60),
          365 * DAY
        ),
        p_notify: skip.notify,
      }
    );
    if (error) {
      fail(context, candidate.businessId, "record_check", "ledger_unavailable");
      return false;
    }
    if (data === true) {
      context.result.attention.push({
        businessId: candidate.businessId,
        reasonType: candidate.reasonType,
        outcome: skip.outcome,
      });
    }
    return true;
  } catch {
    fail(context, candidate.businessId, "record_check", "ledger_unavailable");
    return false;
  }
}

/**
 * A look at a business failed part-way (a database call did not answer).
 * It is written down like any other result, so the business goes to the back
 * of the queue for a few hours instead of being first again every hour, and
 * staff hear about it once rather than hourly.
 */
async function recordUnavailable(
  context: TickContext,
  candidate: ReleaseCandidate,
  outcome: string
): Promise<"continue" | "stop"> {
  const recorded = await recordCheck(context, candidate, {
    outcome,
    recheckSeconds: 6 * HOUR,
    notify: true,
  });
  // The ledger itself is not answering: stop looking at businesses this run
  // (one line in the staff email, not one per business).
  return recorded ? "continue" : "stop";
}

/**
 * Asks Stripe now. Never remembered between calls: the answer in front of an
 * irreversible step must be seconds old, not from earlier in the same run.
 */
async function liveSubscriptionCheck(
  context: TickContext,
  businessId: string,
  subscriptionId: string,
  customerId: string
): Promise<SubscriptionEndCheck> {
  return checkSubscriptionEnded({
    businessId,
    subscriptionId,
    customerId,
    automationStartsAt: context.automationStartsAt,
    now: context.now(),
  });
}

/** Local ids needed to ask Stripe about a subscription release run. */
async function subscriptionIdentityForRun(
  businessId: string,
  runId: string
): Promise<
  | { kind: "subscription"; subscriptionId: string; customerId: string }
  | { kind: "deletion_only" }
  | { kind: "unknown" }
> {
  const { data: reasons, error: reasonError } = await supabaseAdmin
    .from("telnyx_resource_release_reasons")
    .select("reason_type,source_subscription_id")
    .eq("run_id", runId)
    .eq("business_id", businessId)
    .eq("status", "active");
  if (reasonError || !Array.isArray(reasons)) return { kind: "unknown" };

  const subscriptionReason = reasons.find(
    (reason) => reason.reason_type === "subscription_ended"
  );
  if (!subscriptionReason) {
    return reasons.some((reason) => reason.reason_type === "account_deletion")
      ? { kind: "deletion_only" }
      : { kind: "unknown" };
  }
  if (!isString(subscriptionReason.source_subscription_id)) {
    return { kind: "unknown" };
  }

  const { data: subscription, error: subscriptionError } = await supabaseAdmin
    .from("subscriptions")
    .select("stripe_subscription_id,stripe_customer_id,status")
    .eq("business_id", businessId)
    .maybeSingle();
  if (
    subscriptionError ||
    !subscription ||
    subscription.stripe_subscription_id !==
      subscriptionReason.source_subscription_id ||
    !isString(subscription.stripe_customer_id)
  ) {
    return { kind: "unknown" };
  }
  return {
    kind: "subscription",
    subscriptionId: subscriptionReason.source_subscription_id,
    customerId: subscription.stripe_customer_id,
  };
}

type StopResult = "canceled" | "blocked" | "not_stoppable" | "unavailable";

/** Undo when nothing reached Telnyx, otherwise park the run for staff. */
async function stopRun(
  context: TickContext,
  businessId: string,
  runId: string,
  code: string,
  lease: { actionId: string; leaseToken: string } | null
): Promise<StopResult> {
  try {
    const { data, error } = await supabaseAdmin.rpc(
      "stop_telnyx_release_automation",
      {
        p_business_id: businessId,
        p_run_id: runId,
        p_action_id: lease?.actionId ?? null,
        p_lease_token: lease?.leaseToken ?? null,
        p_reason_code: code,
        p_actor: RELEASE_WORKER_NAME,
      }
    );
    if (error) return "unavailable";
    if (data === "canceled") {
      context.result.canceled++;
      return "canceled";
    }
    // Anything else: a deleted account's release, a run this worker did not
    // set up, or a run that is no longer open. Nothing was changed.
    return data === "blocked" ? "blocked" : "not_stoppable";
  } catch {
    return "unavailable";
  }
}

/** Undo when nothing reached Telnyx, otherwise change nothing. */
async function undoIfUntouched(
  context: TickContext,
  businessId: string,
  runId: string,
  code: string
): Promise<boolean> {
  try {
    const { data, error } = await supabaseAdmin.rpc(
      "undo_untouched_telnyx_release_automation",
      {
        p_business_id: businessId,
        p_run_id: runId,
        p_reason_code: code,
        p_actor: RELEASE_WORKER_NAME,
      }
    );
    if (error || data !== "canceled") return false;
    context.result.canceled++;
    return true;
  } catch {
    return false;
  }
}

async function completeRun(
  context: TickContext,
  businessId: string,
  runId: string
): Promise<void> {
  try {
    const { data, error } = await supabaseAdmin.rpc(
      "complete_telnyx_release_automation",
      {
        p_business_id: businessId,
        p_run_id: runId,
        p_actor: RELEASE_WORKER_NAME,
      }
    );
    if (error) {
      fail(context, businessId, "complete", "completion_unavailable");
      return;
    }
    if (data === "completed") context.result.completed++;
  } catch {
    fail(context, businessId, "complete", "completion_unavailable");
  }
}

/**
 * Step 2: close finished subscription releases, and undo releases that are
 * set up but not started when the customer has come back.
 */
async function sweepPreparedRuns(context: TickContext): Promise<void> {
  const { data: ledger, error: ledgerError } = await supabaseAdmin
    .from("telnyx_release_automation_checks")
    .select("business_id,reason_type,run_id")
    .eq("outcome", "prepared")
    .not("run_id", "is", null)
    .order("checked_at")
    .limit(50);
  if (ledgerError) {
    fail(context, null, "sweep", "ledger_unavailable");
    return;
  }
  const rows = (ledger ?? []).filter(
    (row) => isString(row.run_id) && isString(row.business_id)
  );
  if (rows.length === 0) return;

  const { data: runs, error: runError } = await supabaseAdmin
    .from("telnyx_resource_release_runs")
    .select("id,business_id,status")
    .in(
      "id",
      rows.map((row) => row.run_id as string)
    );
  if (runError) {
    fail(context, null, "sweep", "runs_unavailable");
    return;
  }
  const statusByRun = new Map<string, string>();
  for (const run of runs ?? []) {
    if (isString(run.id) && isString(run.status)) {
      statusByRun.set(run.id, run.status);
    }
  }

  for (const row of rows) {
    if (outOfTime(context)) return;
    const businessId = row.business_id as string;
    const runId = row.run_id as string;
    const status = statusByRun.get(runId);
    if (row.reason_type !== "subscription_ended") continue;

    if (status === "released") {
      await completeRun(context, businessId, runId);
      continue;
    }
    if (status !== "release_pending") continue;

    const reason =
      (await databaseRecheck(businessId, runId)) ??
      (await liveRecheck(context, businessId, runId));
    if (reason === null || WAIT_REASONS.has(reason)) continue;
    if (CUSTOMER_ACTIVITY_REASONS.has(reason)) {
      await undoIfUntouched(context, businessId, runId, reason);
      continue;
    }
    const stopped = await stopRun(context, businessId, runId, reason, null);
    if (stopped !== "canceled") {
      fail(context, businessId, "sweep", `stop_${stopped}_${reason}`);
    }
  }
}

/**
 * The database's view of a release that is set up. Returns null when it is
 * still right, "check_unavailable" when the lookup failed (so: do nothing
 * now), or the reason it must wait or stop.
 */
async function databaseRecheck(
  businessId: string,
  runId: string
): Promise<string | null> {
  try {
    const { data, error } = await supabaseAdmin.rpc(
      "recheck_telnyx_release_automation",
      { p_business_id: businessId, p_run_id: runId }
    );
    if (error) return "check_unavailable";
    if (data === null) return null;
    return isString(data) && /^[a-z0-9_]{1,96}$/.test(data)
      ? data
      : "check_unavailable";
  } catch {
    return "check_unavailable";
  }
}

/**
 * Stripe's view, asked now. Same return values as databaseRecheck. A
 * deleted account has nothing to ask Stripe about here: the database
 * re-check refuses its release until its billing is closed.
 */
async function liveRecheck(
  context: TickContext,
  businessId: string,
  runId: string
): Promise<string | null> {
  const identity = await subscriptionIdentityForRun(businessId, runId);
  if (identity.kind === "deletion_only") return null;
  if (identity.kind === "unknown") return "check_unavailable";

  const stripeCheck = await liveSubscriptionCheck(
    context,
    businessId,
    identity.subscriptionId,
    identity.customerId
  );
  if (stripeCheck.ok) return null;
  return stripeCheck.outcome === "stripe_unavailable"
    ? "check_unavailable"
    : stripeCheck.outcome;
}

async function loadPointers(context: TickContext, businessId: string) {
  const { data: business, error: businessError } = await supabaseAdmin
    .from("businesses")
    .select(
      "id,telnyx_brand_id,telnyx_campaign_id,telnyx_messaging_profile_id,telnyx_voice_application_id"
    )
    .eq("id", businessId)
    .maybeSingle();
  if (businessError || !business) return null;

  const { data: phones, error: phoneError } = await supabaseAdmin
    .from("phone_numbers")
    .select("id,phone_number,telnyx_phone_number_id,resource_status")
    .eq("business_id", businessId)
    .neq("resource_status", "released")
    .order("id")
    .limit(20);
  if (phoneError || !Array.isArray(phones)) return null;

  return {
    businessId,
    brandId: isString(business.telnyx_brand_id)
      ? business.telnyx_brand_id
      : null,
    campaignId: isString(business.telnyx_campaign_id)
      ? business.telnyx_campaign_id
      : null,
    messagingProfileId: isString(business.telnyx_messaging_profile_id)
      ? business.telnyx_messaging_profile_id
      : null,
    voiceApplicationId: isString(business.telnyx_voice_application_id)
      ? business.telnyx_voice_application_id
      : null,
    phoneNumbers: phones.map((phone) => ({
      id: phone.id as string,
      e164: phone.phone_number as string,
      providerId: isString(phone.telnyx_phone_number_id)
        ? phone.telnyx_phone_number_id
        : null,
    })),
    protectedMessagingProfileId: context.protectedMessagingProfileId,
    protectedVoiceApplicationId: context.protectedVoiceApplicationId,
  };
}

/**
 * Step 3 for one business. Returns "stop" when the hourly or daily cap is
 * reached, so no further business is looked at in this tick.
 */
async function considerCandidate(
  context: TickContext,
  candidate: ReleaseCandidate
): Promise<"continue" | "stop"> {
  const { businessId, reasonType } = candidate;

  // Cheap database check first, so Stripe and Telnyx are only asked about
  // businesses that could actually be released.
  let blocker: unknown;
  try {
    const { data, error } = await supabaseAdmin.rpc(
      "telnyx_release_automation_blocker",
      {
        p_business_id: businessId,
        p_reason_type: reasonType,
        p_in_run: false,
      }
    );
    if (error) {
      return recordUnavailable(context, candidate, "blocker_check_unavailable");
    }
    blocker = data;
  } catch {
    return recordUnavailable(context, candidate, "blocker_check_unavailable");
  }
  if (blocker !== null) {
    const outcome = isString(blocker) ? blocker : "check_unavailable";
    await recordCheck(context, candidate, {
      outcome,
      recheckSeconds: QUIET_BLOCKERS.has(outcome) ? DAY : 7 * DAY,
      notify: !QUIET_BLOCKERS.has(outcome),
    });
    return "continue";
  }

  let endedAt: Date | null = null;
  if (reasonType === "subscription_ended") {
    if (!candidate.stripeSubscriptionId || !candidate.stripeCustomerId) {
      await recordCheck(context, candidate, {
        outcome: "stripe_identity_unconfirmed",
        recheckSeconds: 7 * DAY,
        notify: true,
      });
      return "continue";
    }
    const stripeCheck = await liveSubscriptionCheck(
      context,
      businessId,
      candidate.stripeSubscriptionId,
      candidate.stripeCustomerId
    );
    if (!stripeCheck.ok) {
      await recordCheck(context, candidate, stripeCheck);
      return "continue";
    }
    endedAt = stripeCheck.endedAt;
  }

  const pointers = await loadPointers(context, businessId);
  if (!pointers) {
    return recordUnavailable(context, candidate, "business_unavailable");
  }
  const verification = await verifyBusinessResources(pointers);
  if (!verification.ok) {
    await recordCheck(context, candidate, verification);
    return "continue";
  }

  let prepared: unknown;
  try {
    const { data, error } = await supabaseAdmin.rpc(
      "prepare_telnyx_release_automation",
      {
        p_business_id: businessId,
        p_reason_type: reasonType,
        p_subscription_id:
          reasonType === "subscription_ended"
            ? candidate.stripeSubscriptionId
            : null,
        p_ended_at: endedAt ? endedAt.toISOString() : null,
        p_resources: verification.resources,
        p_actor: RELEASE_WORKER_NAME,
      }
    );
    if (error) {
      return recordUnavailable(context, candidate, "prepare_unavailable");
    }
    prepared = data;
  } catch {
    return recordUnavailable(context, candidate, "prepare_unavailable");
  }

  const response =
    prepared && typeof prepared === "object"
      ? (prepared as Record<string, unknown>)
      : {};
  if (response.prepared === true) {
    context.result.prepared++;
    return "continue";
  }
  const outcome = isString(response.outcome)
    ? response.outcome
    : "prepare_response_invalid";
  if (outcome === "cap_reached") return "stop";
  if (!/^[a-z0-9_]{1,96}$/.test(outcome)) {
    return recordUnavailable(context, candidate, "prepare_response_invalid");
  }
  await recordCheck(context, candidate, {
    outcome,
    recheckSeconds: QUIET_PREPARE_OUTCOMES.has(outcome) ? DAY : 7 * DAY,
    notify: !QUIET_PREPARE_OUTCOMES.has(outcome),
  });
  return "continue";
}

async function discover(context: TickContext): Promise<void> {
  let candidates: ReleaseCandidate[];
  try {
    const { data, error } = await supabaseAdmin.rpc(
      "telnyx_release_automation_candidates",
      { p_limit: MAX_CANDIDATES_PER_TICK }
    );
    if (error) {
      fail(context, null, "discover", "candidates_unavailable");
      return;
    }
    candidates = parseCandidates(data);
  } catch {
    fail(context, null, "discover", "candidates_unavailable");
    return;
  }

  for (const candidate of candidates) {
    if (outOfTime(context)) return;
    try {
      if ((await considerCandidate(context, candidate)) === "stop") return;
    } catch {
      // One business must never stop the others, and never causes a release.
      if (
        (await recordUnavailable(context, candidate, "unexpected_error")) ===
        "stop"
      ) {
        return;
      }
    }
  }
}

/** A switch staff set themselves is off. Waiting on it never parks a step. */
const STAFF_PAUSE_REASONS: ReadonlySet<string> = new Set([
  "release_switched_off",
  "release_disabled",
  "outside_single_business_test",
]);

/** Reasons that usually clear within the hour. */
const SHORT_WAIT_REASONS: ReadonlySet<string> = new Set([
  "check_unavailable",
  "provider_lookup_failed",
  "release_fence_declined",
]);

function waitSeconds(reason: string): number {
  if (STAFF_PAUSE_REASONS.has(reason)) return DAY;
  if (SHORT_WAIT_REASONS.has(reason) || CUSTOMER_ACTIVITY_REASONS.has(reason)) {
    return HOUR;
  }
  return 6 * HOUR;
}

/**
 * Hands a reserved step back untouched, to be looked at again later. Nothing
 * was sent to Telnyx for it in this look, so the release can still be undone
 * cleanly. A step that has been looked at MAX_HANDBACKS times without ever
 * going ahead is parked for staff instead, with an email.
 */
async function waitOrPark(
  context: TickContext,
  action: ClaimedReleaseAction,
  reason: string,
  alert = false
): Promise<void> {
  if (!STAFF_PAUSE_REASONS.has(reason) && action.attemptCount >= MAX_HANDBACKS) {
    const code = `gave_up_waiting_${reason}`.slice(0, 96);
    await blockAction(action, code);
    fail(context, action.businessId, "release", code);
    return;
  }
  await handBack(action, reason, context.now(), waitSeconds(reason));
  context.result.deferred++;
  if (alert) fail(context, action.businessId, "release", reason);
}

/**
 * A check said this reserved step must not go ahead now. Nothing has been
 * sent to Telnyx for it in this look. "halt" ends the release step of this
 * run of the worker.
 */
async function handleStop(
  context: TickContext,
  action: ClaimedReleaseAction,
  reason: string
): Promise<"continue" | "halt"> {
  // The reservation is gone (undone, expired or taken over): nothing to do.
  if (reason === "lease_lost") return "continue";

  if (WAIT_REASONS.has(reason)) {
    await waitOrPark(context, action, reason);
    return reason === "daily_release_cap_reached" ||
      STAFF_PAUSE_REASONS.has(reason)
      ? "halt"
      : "continue";
  }

  if (CUSTOMER_ACTIVITY_REASONS.has(reason)) {
    const undone = await undoIfUntouched(
      context,
      action.businessId,
      action.runId,
      reason
    );
    // Part-way through, or a deleted account's release: wait, do not park.
    if (!undone) await waitOrPark(context, action, reason);
    return "continue";
  }

  // The release is no longer right (the customer is back, a partner took the
  // account over, ...). Undo it when nothing reached Telnyx, otherwise park
  // what is left for staff.
  const stopped = await stopRun(context, action.businessId, action.runId, reason, {
    actionId: action.id,
    leaseToken: action.leaseToken,
  });
  if (stopped === "canceled") return "continue";
  if (stopped === "unavailable") {
    // The database did not answer. Decide again at the next look.
    await waitOrPark(context, action, "check_unavailable");
    return "continue";
  }
  if (stopped === "not_stoppable") {
    // A deleted account's release, or a run this worker did not set up: only
    // this step is parked.
    await blockAction(action, reason);
  }
  fail(context, action.businessId, "release", `release_stopped_${reason}`);
  return "continue";
}

/** Step 4: perform due actions, one at a time, within the caps. */
async function releaseDueActions(context: TickContext): Promise<void> {
  const seen = new Set<string>();
  const finishedRuns = new Map<string, string>();
  const phoneBudget = Math.min(
    MAX_PHONE_RELEASES_PER_TICK,
    context.phoneReleasesLeftToday
  );
  let phoneReleases = 0;

  for (let count = 0; count < MAX_ACTIONS_PER_TICK; count++) {
    if (outOfTime(context)) break;
    if (phoneReleases >= phoneBudget) break;
    if (!releaseRuntimeGate().enabled) break;

    let action: ClaimedReleaseAction | null;
    try {
      const { data, error } = await supabaseAdmin.rpc(
        "claim_telnyx_release_action",
        {
          p_worker: RELEASE_WORKER_NAME,
          p_lease_seconds: ACTION_LEASE_SECONDS,
        }
      );
      if (error) {
        fail(context, null, "claim", "claim_unavailable");
        break;
      }
      if (data === null || data === undefined) break;
      action = parseClaimedAction(data);
    } catch {
      fail(context, null, "claim", "claim_unavailable");
      break;
    }
    if (!action) {
      // Reserved but unreadable: the reservation simply expires. Stop here.
      fail(context, null, "claim", "claim_response_invalid");
      break;
    }
    // The same action coming straight back means it was handed back without
    // progress. Never spin on it.
    if (seen.has(action.id)) {
      fail(context, action.businessId, "claim", "action_repeated");
      break;
    }
    seen.add(action.id);
    const claimed = action;

    // A first look, so Telnyx and Stripe are not asked about a release the
    // database already knows must wait or stop. It is not the check that
    // counts: that one is made last, inside executeReleaseAction.
    const early = await databaseRecheck(claimed.businessId, claimed.runId);
    if (early !== null) {
      if ((await handleStop(context, claimed, early)) === "halt") break;
      continue;
    }

    let outcome: ReleaseActionResult;
    try {
      outcome = await executeReleaseAction(claimed, context.now(), {
        liveCheck: () =>
          liveRecheck(context, claimed.businessId, claimed.runId),
      });
    } catch {
      fail(context, claimed.businessId, claimed.resourceType, "unexpected_error");
      continue;
    }

    if (
      claimed.resourceType === "phone_number" &&
      outcome.status !== "stopped" &&
      outcome.status !== "refused"
    ) {
      // Counted whether or not it worked: the caps are on attempts.
      phoneReleases++;
    }

    if (outcome.status === "succeeded") {
      context.result.released.push({
        businessId: claimed.businessId,
        resourceType: claimed.resourceType,
        identifier:
          claimed.resourceType === "phone_number" ||
          claimed.resourceType === "phone_number_assignment"
            ? claimed.canonicalE164 ?? claimed.providerId
            : claimed.providerId,
        code: outcome.code,
      });
      finishedRuns.set(claimed.runId, claimed.businessId);
    } else if (outcome.status === "stopped") {
      if ((await handleStop(context, claimed, outcome.code)) === "halt") break;
    } else if (outcome.status === "refused") {
      // The authorization gate said no after every other check passed, so
      // something changed in the last moment. Ask the database what.
      const reason = await databaseRecheck(claimed.businessId, claimed.runId);
      if (reason !== null && reason !== "check_unavailable") {
        if ((await handleStop(context, claimed, reason)) === "halt") break;
      } else {
        // No reason this worker can act on: wait, and tell staff.
        await waitOrPark(context, claimed, outcome.code.slice(0, 96), true);
      }
    } else {
      fail(context, claimed.businessId, claimed.resourceType, outcome.code);
    }
  }

  for (const [runId, businessId] of Array.from(finishedRuns.entries())) {
    // Returns "not_released" (and changes nothing) unless every action of a
    // subscription run is done.
    await completeRun(context, businessId, runId);
  }
}

async function handBack(
  action: ClaimedReleaseAction,
  code: string,
  now: Date,
  delaySeconds: number = HOUR
): Promise<void> {
  try {
    await supabaseAdmin.rpc("finish_telnyx_release_action", {
      p_action_id: action.id,
      p_lease_token: action.leaseToken,
      p_outcome: "retryable",
      p_provider_confirmation_code: null,
      p_error_code: code,
      p_error_message: null,
      p_retry_at: new Date(now.getTime() + delaySeconds * 1000).toISOString(),
    });
  } catch {
    // The reservation expires on its own.
  }
}

async function blockAction(
  action: ClaimedReleaseAction,
  code: string
): Promise<void> {
  try {
    await supabaseAdmin.rpc("finish_telnyx_release_action", {
      p_action_id: action.id,
      p_lease_token: action.leaseToken,
      p_outcome: "blocked",
      p_provider_confirmation_code: null,
      p_error_code: code,
      p_error_message: null,
      p_retry_at: null,
    });
  } catch {
    // The reservation expires on its own; the next claim re-checks.
  }
}

function emptyResult(): TelnyxReleaseTickResult {
  return {
    ran: true,
    prepared: 0,
    completed: 0,
    canceled: 0,
    deferred: 0,
    released: [],
    failures: [],
    attention: [],
  };
}

/**
 * Housekeeping runs before the kill switch is looked at, so that a release
 * left open (one step parked, the customer back, or a deleted account still
 * waiting a week after its deadline) always reaches a final state, even
 * while release is switched off. The database function only ever parks or
 * undoes; it cannot release anything.
 *
 * Best-effort: when the call fails (for example before the migration is
 * applied) the tick simply carries on, and the next hour tries again.
 */
async function runHousekeeping(result: TelnyxReleaseTickResult): Promise<void> {
  try {
    const { data, error } = await supabaseAdmin.rpc(
      "telnyx_release_automation_housekeeping",
      {
        p_min_interval_seconds: TICK_MIN_INTERVAL_SECONDS,
        p_limit: MAX_HOUSEKEEPING_RUNS_PER_TICK,
        p_actor: RELEASE_WORKER_NAME,
      }
    );
    if (error || !data || typeof data !== "object") {
      console.warn("[telnyx-release] housekeeping unavailable");
      return;
    }
    const items = (data as { items?: unknown }).items;
    if (!Array.isArray(items)) return;
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const row = item as Record<string, unknown>;
      if (
        !isString(row.business_id) ||
        !isString(row.outcome) ||
        (row.reason_type !== "subscription_ended" &&
          row.reason_type !== "account_deletion")
      ) {
        continue;
      }
      if (row.outcome === "customer_returned_release_canceled") {
        // Undone cleanly: the customer keeps everything, nobody has to act.
        result.canceled += 1;
      } else {
        result.attention.push({
          businessId: row.business_id,
          reasonType: row.reason_type,
          outcome: row.outcome,
        });
      }
    }
  } catch {
    console.warn("[telnyx-release] housekeeping unavailable");
  }
}

async function report(
  result: TelnyxReleaseTickResult,
  observedAt: Date
): Promise<void> {
  const { released, failures, attention } = result;
  if (released.length > 0 || failures.length > 0 || attention.length > 0) {
    await sendTelnyxReleaseAlertEmail({
      released,
      failures,
      attention,
      observedAt,
    });
  }
}

/**
 * One run at a time in this server process. A run that its caller stopped
 * waiting for keeps going in the background until its time budget ends; a
 * second run must not start beside it. (Across processes the database's
 * once-an-hour throttle and the per-step reservations do the same job.)
 *
 * A run that has been going for ten minutes is stuck on a call that never
 * answered. It no longer blocks later runs; whatever it might still do is
 * fenced by the database like any other worker's.
 */
const STUCK_TICK_MS = 10 * 60_000;
let tickInFlight: { startedAt: number } | null = null;

export async function runTelnyxReleaseTick(
  options: { now?: () => Date; budgetMs?: number } = {}
): Promise<TelnyxReleaseTickResult> {
  const startedAt = Date.now();
  if (tickInFlight && startedAt - tickInFlight.startedAt < STUCK_TICK_MS) {
    return { ...emptyResult(), ran: false, skipped: "already_running" };
  }
  const mine = { startedAt };
  tickInFlight = mine;
  try {
    return await runTick(options);
  } finally {
    if (tickInFlight === mine) tickInFlight = null;
  }
}

async function runTick(options: {
  now?: () => Date;
  budgetMs?: number;
}): Promise<TelnyxReleaseTickResult> {
  const now = options.now ?? (() => new Date());
  const result = emptyResult();

  // Runs whether the kill switch is on or off. Database only; it can park
  // or undo a release, never perform one.
  await runHousekeeping(result);

  const skip = async (
    skipped: NonNullable<TelnyxReleaseTickResult["skipped"]>
  ): Promise<TelnyxReleaseTickResult> => {
    await report(result, now());
    return { ...result, ran: false, skipped };
  };

  // Kill switch, environment half. Off means nothing is looked at, claimed,
  // raised or released.
  const gate = releaseRuntimeGate();
  if (!gate.enabled) return skip("runtime_disabled");

  // Kill switch, database half, and the once-an-hour throttle.
  let tick: Record<string, unknown>;
  try {
    const { data, error } = await supabaseAdmin.rpc(
      "telnyx_release_automation_begin_tick",
      { p_min_interval_seconds: TICK_MIN_INTERVAL_SECONDS }
    );
    if (error || !data || typeof data !== "object") {
      return skip("state_unavailable");
    }
    tick = data as Record<string, unknown>;
  } catch {
    return skip("state_unavailable");
  }
  if (tick.claimed !== true) {
    return skip(tick.reason === "disabled" ? "database_disabled" : "throttled");
  }
  const automationStartsAt = new Date(String(tick.automation_starts_at));
  if (!Number.isFinite(automationStartsAt.getTime())) {
    return skip("state_unavailable");
  }
  // Unknown means none: the database enforces the same cap itself.
  const left = tick.phone_releases_left_today;
  const phoneReleasesLeftToday =
    typeof left === "number" && Number.isInteger(left) && left > 0
      ? Math.min(left, MAX_PHONE_RELEASES_PER_DAY)
      : 0;

  const context: TickContext = {
    result,
    automationStartsAt,
    protectedMessagingProfileId: gate.protectedMessagingProfileId,
    protectedVoiceApplicationId: gate.protectedVoiceApplicationId,
    now,
    deadline: now().getTime() + (options.budgetMs ?? DEFAULT_TICK_BUDGET_MS),
    phoneReleasesLeftToday,
  };

  for (const [stage, step] of [
    ["sweep", sweepPreparedRuns],
    ["discover", discover],
    ["release", releaseDueActions],
  ] as const) {
    try {
      await step(context);
    } catch {
      fail(context, null, stage, "unexpected_error");
    }
  }

  await report(result, now());

  return context.result;
}
