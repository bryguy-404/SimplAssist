import "server-only";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { telnyx } from "@/lib/messaging/client";
import { AIProcessingBlockedError } from "@/lib/ai/engine";
import { addMessage } from "@/lib/ai/conversations";
import { recordOutboundSmsUsage } from "@/lib/billing/usage";
import { isReviewTextingHandoffPaused } from "@/lib/billing/reviewTextingHandoff.server";
import { reportServerError } from "@/lib/monitoring/serverErrors.server";
import {
  TenantSmsSendError,
  tenantSmsFingerprint,
} from "@/lib/messaging/tenantSmsSend.server";
import type { Contact, Conversation } from "@/types/database";
import {
  claimDueAiReplyJobs,
  finishAiReplyJob,
  heartbeatAiReplyJob,
  noteAiReplyJobSendKey,
  releaseAiReplyJob,
  safeAiReplyJobCode,
  startAiReplyJob,
  takeUnreportedAiReplyJobFailures,
  type AiReplyJob,
  type AiReplyJobClaim,
} from "./aiReplyJobs.server";
import {
  AutomatedReplyHalted,
  automatedReplySendKey,
  canStillSendAutomatedReply,
  parseBookingSummarySendKey,
  processAndReply,
  sendFallbackReply,
  settleBookingSummaryForSendKey,
  shouldAppendAiOptOut,
  type AutomatedReplyPurpose,
  type PersistedInboundContext,
} from "./aiReplyJobsReply.server";

/**
 * Runs the automated reply to an inbound text and keeps its job record
 * (public.ai_reply_jobs) truthful, so a reply cut off by a restart, a crash
 * or an error is finished later by the sweeper instead of being lost.
 *
 * Two entry points:
 *   - dispatchAutomatedReply: the inbound webhook starts the reply right away.
 *   - sweepAiReplyJobs: finishes replies nobody completed.
 *
 * Why a retry can never text the customer twice: every send goes through
 * sendTenantSms with the key `ai-reply:<inbound message id>`. That key allows
 * exactly one request to the phone provider, ever. On top of that, a late
 * attempt first looks at what already happened (see reasonNotToReply) and
 * does not ask the AI again when an earlier attempt for the same text may
 * have reached the provider, and looks once more just before it sends.
 *
 * Two texts close together: a late reply is written only for the newest text
 * of a conversation. The AI reads the whole conversation, so that one reply
 * covers the earlier text, which is closed as "superseded". A text counts as
 * answered only by a reply to that text or to a newer one, never by the reply
 * to an older text (that reply was written before this text existed).
 */

/** How often a working reply reports in. Must stay well under 2 minutes. */
export const AI_REPLY_JOB_HEARTBEAT_MS = 30_000;
/** Wait before another try after a failed one. */
const RETRY_AFTER_SECONDS = 120;
/** Wait before looking again at a send whose result is not known yet. */
const RECHECK_AFTER_SECONDS = 60;
/** Most late replies one sweep will work through. */
const MAX_JOBS_PER_SWEEP = 10;
/** A sweep stops picking up new jobs after this long. */
const SWEEP_BUDGET_MS = 60_000;
/** The inbound webhook asks for a sweep at most this often. */
const OPPORTUNISTIC_SWEEP_INTERVAL_MS = 30_000;
/** Most unanswered texts named in one staff report. */
const FAILURES_PER_REPORT = 20;
/**
 * Opening of the staff report. Kept longer than 120 characters and always the
 * same: the alert system tells problems apart by the first 120 characters, so
 * every report of this kind counts as one problem (one email an hour).
 */
const UNANSWERED_TEXTS_REPORT =
  "Customers texted a business and got no automated reply. The jobs named here ended as failed or expired in the ai_reply_jobs table.";

type Disposition =
  /** Settled, including deliberately not replying. */
  | { kind: "done"; code: string }
  /** A reply was wanted and cannot be made. */
  | { kind: "failed"; code: string }
  /** Try again later; uses one of the three tries. */
  | { kind: "retry"; code: string }
  /** Nothing was attempted; look again shortly without using up a try. */
  | { kind: "defer"; code: string }
  /** Another worker has taken the job over; this one records nothing. */
  | { kind: "abandoned"; code: string };

/**
 * sendTenantSms refusals that mean "the reply is not allowed", as opposed to
 * "the reply could not be made". Both are final for this job.
 */
const POLICY_NO_SEND_REASONS = new Set([
  "sms_recipient_opted_out",
  "sms_human_handling",
  "sms_review_human_hold",
  "sms_plan_not_entitled",
  "sms_ai_paused",
  "sms_operations_paused",
  "sms_business_unavailable",
  "usage_limit_reached",
  "telnyx_submission_disabled",
  "billing_paused",
  "account_suspended",
  "texting_paused",
  "ai_replies_paused",
]);
/** Refusals raised before anything was reserved: trying again is safe. */
const TRANSIENT_NO_SEND_REASONS = new Set([
  "sms_preflight_unavailable",
  "sms_reservation_unavailable",
]);

/**
 * Decide what a thrown error means for the job. Exported for tests.
 *
 * Nothing here can cause a second text: a retry goes through the same send
 * key, and planRecovery stops a retry before the AI when an earlier attempt
 * reserved or reached the provider.
 */
export function classifyAutomatedReplyFailure(error: unknown): Disposition {
  if (error instanceof AutomatedReplyHalted) {
    return { kind: error.kind, code: safeAiReplyJobCode(error.code, "halted") };
  }
  if (error instanceof AIProcessingBlockedError) {
    return {
      kind: "done",
      code: safeAiReplyJobCode(`blocked_${error.reason}`, "blocked"),
    };
  }
  if (error instanceof TenantSmsSendError) {
    if (error.outcome === "uncertain") {
      // The provider may have accepted the text. Never send again; the next
      // look reads the send's recorded result instead.
      return { kind: "retry", code: "send_unconfirmed" };
    }
    if (TRANSIENT_NO_SEND_REASONS.has(error.reason)) {
      return {
        kind: "retry",
        code: safeAiReplyJobCode(error.reason, "send_unavailable"),
      };
    }
    if (POLICY_NO_SEND_REASONS.has(error.reason)) {
      return {
        kind: "done",
        code: safeAiReplyJobCode(`blocked_${error.reason}`, "blocked"),
      };
    }
    return {
      kind: "failed",
      code: safeAiReplyJobCode(error.reason, "send_not_possible"),
    };
  }
  // The error's type name only; its message can hold a phone number.
  const name = error instanceof Error && error.name ? error.name : "unexpected";
  return {
    kind: "retry",
    code: safeAiReplyJobCode(`error_${name}`, "error_unexpected"),
  };
}

function replyLabel(purpose: AutomatedReplyPurpose): string {
  return purpose === "mms_fallback"
    ? "MMS fallback processing"
    : "AI reply processing";
}

function sendReply(
  purpose: AutomatedReplyPurpose,
  context: PersistedInboundContext,
): Promise<string> {
  return purpose === "mms_fallback"
    ? sendFallbackReply(context)
    : processAndReply(context);
}

/** Whether this worker still owns the job it is working on. */
interface Ownership {
  lost: boolean;
}

function startHeartbeat(
  claim: AiReplyJobClaim,
  ownership: Ownership,
): () => void {
  const timer = setInterval(() => {
    heartbeatAiReplyJob(claim).then(
      (stillOwned) => {
        if (stillOwned) return;
        // Another worker took the job over, or it was closed. This run must
        // not send; sendGate stops it at the next opportunity.
        ownership.lost = true;
        clearInterval(timer);
      },
      () => {
        // A missed sign of life is harmless on its own. Several in a row let
        // the sweeper take the job over; sendGate then stops this run.
      },
    );
  }, AI_REPLY_JOB_HEARTBEAT_MS);
  // Reporting in must never keep a stopping server alive.
  (timer as { unref?: () => void }).unref?.();
  return () => clearInterval(timer);
}

/**
 * The last look before a tracked reply is handed to the phone provider.
 *
 * Stops the reply when this worker no longer owns the job, records the send
 * key about to be used (so a later attempt knows which send belongs to this
 * text), and, for a late attempt, checks once more that the reply is still
 * owed.
 */
function sendGate(
  claim: AiReplyJobClaim,
  ownership: Ownership,
  recheck?: () => Promise<void>,
): (sendKey: string) => Promise<void> {
  return async (sendKey) => {
    if (ownership.lost) throw new AutomatedReplyHalted("abandoned", "claim_lost");
    let stillOwned = true;
    try {
      stillOwned = await noteAiReplyJobSendKey(claim, sendKey);
    } catch {
      // The database could not be asked. A normal reply must not be held up
      // by that: the send key still allows one text only, and a send whose
      // key was not written down is treated as possibly this text's own.
      console.warn(
        "[messaging:ai-reply-jobs] Could not confirm a job before sending; continuing",
        { jobId: claim.jobId },
      );
    }
    if (!stillOwned) {
      ownership.lost = true;
      throw new AutomatedReplyHalted("abandoned", "claim_lost");
    }
    if (recheck) await recheck();
  };
}

async function recordDisposition(
  claim: AiReplyJobClaim,
  disposition: Disposition,
): Promise<void> {
  // The job belongs to another worker now; its result is that worker's.
  if (disposition.kind === "abandoned") return;
  try {
    if (disposition.kind === "done" || disposition.kind === "failed") {
      await finishAiReplyJob(claim, disposition.kind, disposition.code);
    } else if (disposition.kind === "retry") {
      await releaseAiReplyJob(claim, disposition.code, {
        retryAfterSeconds: RETRY_AFTER_SECONDS,
      });
    } else {
      await releaseAiReplyJob(claim, disposition.code, {
        retryAfterSeconds: RECHECK_AFTER_SECONDS,
        refundAttempt: true,
      });
    }
  } catch {
    // The job stays "running" with no sign of life, so the sweeper takes it
    // over in two minutes and settles it from what was actually sent.
    console.error("[messaging:ai-reply-jobs] Could not record a job result", {
      jobId: claim.jobId,
      result: disposition.kind,
      code: disposition.code,
    });
  }
}

/**
 * Run `work` as the owner of a job: report in while it runs and always leave
 * the job in a state the sweeper understands. Never throws.
 */
async function runOwnedJob(
  claim: AiReplyJobClaim,
  work: (ownership: Ownership) => Promise<Disposition>,
  onError: (error: unknown) => void,
): Promise<Disposition> {
  const ownership: Ownership = { lost: false };
  const stopHeartbeat = startHeartbeat(claim, ownership);
  let disposition: Disposition;
  try {
    disposition = await work(ownership);
  } catch (error) {
    // A deliberate stop is not a failure and is not logged as one.
    if (!(error instanceof AutomatedReplyHalted)) onError(error);
    disposition = classifyAutomatedReplyFailure(error);
  } finally {
    stopHeartbeat();
  }
  await recordDisposition(claim, disposition);
  return disposition;
}

/**
 * Start the automated reply for a text the webhook has just saved. Returns at
 * once; the reply runs in the background.
 *
 * `jobId` is null only when the job could not be recorded. The reply is then
 * still attempted, as it always was, but cannot be recovered if interrupted.
 */
export function dispatchAutomatedReply(
  context: PersistedInboundContext,
  purpose: AutomatedReplyPurpose,
  jobId: string | null,
): void {
  void runLiveReply(context, purpose, jobId).catch((error) => {
    console.error(
      `[messaging:webhook] ${replyLabel(purpose)} failed:`,
      error,
    );
  });
}

async function runLiveReply(
  context: PersistedInboundContext,
  purpose: AutomatedReplyPurpose,
  jobId: string | null,
): Promise<void> {
  const label = replyLabel(purpose);
  const logFailure = (error: unknown) => {
    console.error(`[messaging:webhook] ${label} failed:`, error);
  };

  /** Reply without a job to report to. Never throws. */
  const replyUntracked = async (): Promise<Disposition> => {
    try {
      return { kind: "done", code: await sendReply(purpose, context) };
    } catch (error) {
      logFailure(error);
      return classifyAutomatedReplyFailure(error);
    }
  };

  if (!jobId) {
    await replyUntracked();
    return;
  }

  let claim: AiReplyJobClaim | null;
  try {
    claim = await startAiReplyJob(jobId);
  } catch {
    // A database hiccup must not delay a normal reply. Reply now, exactly as
    // when the job could not be recorded at all.
    console.error(
      "[messaging:ai-reply-jobs] Could not start tracking a reply; replying now without it",
      { jobId },
    );
    const disposition = await replyUntracked();
    // The job is still on record as never started. Close it with what just
    // happened if the database answers again; otherwise the sweeper settles
    // it later from what was actually sent, without texting twice.
    try {
      const late = await startAiReplyJob(jobId);
      if (late) await recordDisposition(late, disposition);
    } catch {
      // Left to the sweeper.
    }
    return;
  }
  // Another worker already has this text, or it is closed. Do nothing.
  if (!claim) return;
  const owned = claim;

  await runOwnedJob(
    owned,
    async (ownership) => ({
      kind: "done",
      code: await sendReply(purpose, {
        ...context,
        beforeSend: sendGate(owned, ownership),
      }),
    }),
    logFailure,
  );
}

const SEND_COLUMNS =
  "id,idempotency_key,status,provider_message_id,fingerprint,sender,destination,messaging_profile_id,purpose,failure_reason,created_at";

interface EarlierSend {
  id: string;
  idempotency_key: string;
  status: "submitting" | "accepted" | "uncertain" | "not_sent";
  provider_message_id: string | null;
  fingerprint: string;
  sender: string;
  destination: string;
  messaging_profile_id: string;
  purpose: AutomatedReplyPurpose;
  failure_reason: string | null;
  created_at: string;
}

/** A reason a late attempt must not write a reply. */
type Settled = Exclude<Disposition, { kind: "retry" | "abandoned" }>;

type RecoveryPlan =
  | Settled
  | { kind: "run"; context: PersistedInboundContext };

const REPLY_SEND_KEY =
  /^(?:ai-reply|mms-fallback):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

function isUnconfirmed(send: EarlierSend): boolean {
  return send.status === "submitting" || send.status === "uncertain";
}

/**
 * Sort the automated sends made in this conversation since the text arrived,
 * leaving out this text's own, by whose reply each one is:
 *
 *   fromNewer   - the reply to a newer text. That reply was written with this
 *                 text already in the conversation, so it answers this one.
 *   possiblyOwn - cannot be tied to any text. Treated like this text's own,
 *                 because wrongly sending a second text is the worse mistake.
 *
 * The reply to an OLDER text is in neither list: it was written before this
 * text existed and says nothing about it.
 */
async function attributeOtherSends(
  job: AiReplyJob,
  others: EarlierSend[],
): Promise<{ fromNewer: EarlierSend[]; possiblyOwn: EarlierSend[] }> {
  const fromNewer: EarlierSend[] = [];
  const possiblyOwn: EarlierSend[] = [];
  const bySourceText: Array<{ send: EarlierSend; sourceId: string }> = [];
  const readBacks: EarlierSend[] = [];

  for (const send of others) {
    const source = REPLY_SEND_KEY.exec(send.idempotency_key);
    if (source) {
      if (source[1].toLowerCase() !== job.source_message_id.toLowerCase()) {
        bySourceText.push({ send, sourceId: source[1].toLowerCase() });
      } else {
        // This text's own key under the other purpose; never expected.
        possiblyOwn.push(send);
      }
    } else if (parseBookingSummarySendKey(send.idempotency_key)) {
      readBacks.push(send);
    } else {
      possiblyOwn.push(send);
    }
  }

  if (bySourceText.length > 0) {
    // Which of those texts arrived after this one?
    const newer = await supabaseAdmin
      .from("messages")
      .select("id")
      .eq("conversation_id", job.conversation_id)
      .in("id", Array.from(new Set(bySourceText.map((entry) => entry.sourceId))))
      .gt("created_at", job.source_created_at)
      .returns<Array<{ id: string }>>();
    if (newer.error) throw new Error("ai_reply_job_send_source_lookup_failed");
    const newerIds = new Set(
      (newer.data ?? []).map((row) => row.id.toLowerCase()),
    );
    for (const entry of bySourceText) {
      if (newerIds.has(entry.sourceId)) fromNewer.push(entry.send);
    }
  }

  if (readBacks.length > 0) {
    // A booking read-back's key names the booking, not the text. The worker
    // that sent it wrote the key on its own job first, so look there.
    const keys = Array.from(
      new Set(readBacks.map((send) => send.idempotency_key)),
    );
    const noted = () =>
      supabaseAdmin
        .from("ai_reply_jobs")
        .select("send_keys")
        .eq("business_id", job.business_id)
        .eq("conversation_id", job.conversation_id)
        .neq("id", job.id)
        .overlaps("send_keys", keys);
    const [byAnyText, byNewerText] = await Promise.all([
      noted().returns<Array<{ send_keys: string[] }>>(),
      noted()
        .gt("source_created_at", job.source_created_at)
        .returns<Array<{ send_keys: string[] }>>(),
    ]);
    if (byAnyText.error || byNewerText.error) {
      throw new Error("ai_reply_job_send_owner_lookup_failed");
    }
    const keysOf = (rows: Array<{ send_keys: string[] }> | null) =>
      new Set((rows ?? []).flatMap((row) => row.send_keys ?? []));
    const notedByAny = keysOf(byAnyText.data);
    const notedByNewer = keysOf(byNewerText.data);
    for (const send of readBacks) {
      if (notedByNewer.has(send.idempotency_key)) fromNewer.push(send);
      else if (!notedByAny.has(send.idempotency_key)) possiblyOwn.push(send);
      // Otherwise it is an older text's read-back: says nothing about this one.
    }
  }

  return { fromNewer, possiblyOwn };
}

/**
 * Has this text been dealt with already, so that a late attempt must not
 * write a reply? Returns the reason, or null when a reply is still owed.
 *
 * Used twice by a late attempt: before asking the AI, and again just before
 * the text is handed to the phone provider. Thrown errors mean "could not
 * tell"; the job is then retried later rather than answered on a guess.
 */
async function reasonNotToReply(job: AiReplyJob): Promise<Settled | null> {
  const ownKey = automatedReplySendKey(job.purpose, job.source_message_id);
  const ownKeys = Array.from(new Set([ownKey, ...job.send_keys]));

  const [ownSends, sendsSince, newerJob, person] = await Promise.all([
    // This text's own sends: its reply key, and every key a worker of this
    // job wrote down before sending (a booking read-back has its own key).
    supabaseAdmin
      .from("tenant_sms_sends")
      .select(SEND_COLUMNS)
      .eq("business_id", job.business_id)
      .in("idempotency_key", ownKeys)
      .returns<EarlierSend[]>(),
    // Every automated send in the conversation since this text arrived.
    supabaseAdmin
      .from("tenant_sms_sends")
      .select(SEND_COLUMNS)
      .eq("business_id", job.business_id)
      .eq("conversation_id", job.conversation_id)
      .in("purpose", ["ai_reply", "mms_fallback"])
      .gte("created_at", job.source_created_at)
      .order("created_at", { ascending: false })
      .limit(50)
      .returns<EarlierSend[]>(),
    // A newer text from the same customer whose reply is on its way or
    // settled. That reply reads the whole conversation, this text included.
    supabaseAdmin
      .from("ai_reply_jobs")
      .select("id")
      .eq("business_id", job.business_id)
      .eq("conversation_id", job.conversation_id)
      .neq("id", job.id)
      .gt("source_created_at", job.source_created_at)
      .in("status", ["pending", "running", "done"])
      .limit(1)
      .returns<Array<{ id: string }>>(),
    // A person at the business has replied since.
    supabaseAdmin
      .from("messages")
      .select("id")
      .eq("conversation_id", job.conversation_id)
      .eq("role", "human_agent")
      .gt("created_at", job.source_created_at)
      .limit(1)
      .maybeSingle<{ id: string }>(),
  ]);
  if (ownSends.error || sendsSince.error) {
    throw new Error("ai_reply_job_send_lookup_failed");
  }
  if (newerJob.error) throw new Error("ai_reply_job_newer_text_lookup_failed");
  if (person.error) throw new Error("ai_reply_job_reply_lookup_failed");

  const own = ownSends.data ?? [];
  const ownIds = new Set(own.map((send) => send.id));
  const { fromNewer, possiblyOwn } = await attributeOtherSends(
    job,
    (sendsSince.data ?? []).filter((send) => !ownIds.has(send.id)),
  );

  // 1. This text's own reply reached the provider. Never send again; make
  //    sure the conversation shows what the customer was told.
  const ownAccepted = own.find((send) => send.status === "accepted");
  if (ownAccepted) {
    return { kind: "done", code: await recordSentReply(job, ownAccepted) };
  }
  const maybeOwnAccepted = possiblyOwn.find(
    (send) => send.status === "accepted",
  );
  if (maybeOwnAccepted) {
    // Finishing a read-back's bookkeeping is right whoever sent it.
    await settleBookingSummaryForSendKey(
      job.business_id,
      maybeOwnAccepted.idempotency_key,
    );
    return { kind: "done", code: "already_sent" };
  }

  // 2. Something newer covers this text: the reply to a newer text, or a
  //    person at the business.
  if ((newerJob.data ?? []).length > 0) {
    return { kind: "done", code: "superseded" };
  }
  if (fromNewer.some((send) => send.status === "accepted")) {
    return { kind: "done", code: "superseded" };
  }
  if (person.data) return { kind: "done", code: "superseded" };

  // 3. A send that would settle this text has no known result yet. The
  //    provider's delivery receipt decides; until then nothing new is sent.
  if ([...own, ...possiblyOwn, ...fromNewer].some(isUnconfirmed)) {
    return { kind: "defer", code: "send_unconfirmed" };
  }

  // 4. This text's own send was definitely refused. Its key is used up, and
  //    a second request to the provider for the same text is never made.
  //    (A refused send for ANOTHER text does not count against this one.)
  const ownRefused = own.find((send) => send.status === "not_sent");
  if (ownRefused) {
    return {
      kind: "failed",
      code: safeAiReplyJobCode(ownRefused.failure_reason, "send_not_possible"),
    };
  }

  return null;
}

/**
 * Work out what a late attempt should do, from what is on record. Everything
 * the webhook checked when the text arrived is checked again here against the
 * state right now, because minutes have passed.
 *
 * Thrown errors mean "could not tell"; the job is then retried later rather
 * than answered on a guess.
 */
async function planRecovery(job: AiReplyJob): Promise<RecoveryPlan> {
  const source = await supabaseAdmin
    .from("messages")
    .select("id,business_id,conversation_id,role,channel,content,created_at")
    .eq("id", job.source_message_id)
    .maybeSingle<{
      id: string;
      business_id: string;
      conversation_id: string;
      role: string;
      channel: string;
      content: string;
      created_at: string;
    }>();
  if (source.error) throw new Error("ai_reply_job_source_lookup_failed");
  const message = source.data;
  if (!message) return { kind: "done", code: "source_missing" };
  if (
    message.business_id !== job.business_id ||
    message.conversation_id !== job.conversation_id ||
    message.role !== "customer" ||
    message.channel !== "sms"
  ) {
    return { kind: "failed", code: "source_mismatch" };
  }

  // 1. Already sent, covered by something newer, or not sendable any more?
  const settled = await reasonNotToReply(job);
  if (settled) return settled;

  // 2. Nothing was sent. Re-check, as of now, everything that decides whether
  //    an automated reply is allowed.
  const conversationRow = await supabaseAdmin
    .from("conversations")
    .select("*")
    .eq("id", job.conversation_id)
    .maybeSingle<Conversation>();
  if (conversationRow.error)
    throw new Error("ai_reply_job_conversation_lookup_failed");
  const conversation = conversationRow.data;
  if (!conversation) return { kind: "done", code: "source_missing" };
  if (
    conversation.business_id !== job.business_id ||
    conversation.channel !== "sms"
  ) {
    return { kind: "failed", code: "source_mismatch" };
  }

  const contactRow = await supabaseAdmin
    .from("contacts")
    .select("*")
    .eq("id", conversation.contact_id)
    .maybeSingle<Contact>();
  if (contactRow.error) throw new Error("ai_reply_job_contact_lookup_failed");
  const contact = contactRow.data;
  if (
    !contact ||
    contact.business_id !== job.business_id ||
    !contact.phone_number ||
    !/^\+[1-9]\d{7,14}$/.test(contact.phone_number)
  ) {
    return { kind: "failed", code: "contact_unavailable" };
  }

  if (await isReviewTextingHandoffPaused(job.business_id)) {
    return { kind: "done", code: "handoff_paused" };
  }
  // Plan still includes AI texting, the conversation is still in AI mode, and
  // the account, texting and AI replies are not paused.
  if (
    !(await canStillSendAutomatedReply(
      { businessId: job.business_id, conversation },
      job.purpose,
    ))
  ) {
    return { kind: "done", code: "no_longer_allowed" };
  }
  // The customer may have replied STOP since. The send itself refuses an
  // opted-out number too; checking first avoids asking the AI for nothing.
  const optedOut = await supabaseAdmin
    .from("tenant_sms_suppressions")
    .select("destination")
    .eq("business_id", job.business_id)
    .eq("destination", contact.phone_number)
    .limit(1)
    .maybeSingle<{ destination: string }>();
  if (optedOut.error) throw new Error("ai_reply_job_opt_out_lookup_failed");
  if (optedOut.data) return { kind: "done", code: "recipient_opted_out" };

  return {
    kind: "run",
    context: {
      businessId: job.business_id,
      from: contact.phone_number,
      to: job.business_number,
      text: message.content,
      // Only decides between the AI answer and the photo note, which the job
      // already records as its purpose.
      mediaCount: job.purpose === "mms_fallback" ? 1 : 0,
      appendAiOptOut: await shouldAppendAiOptOut(conversation.id),
      sourceMessageId: job.source_message_id,
      contact,
      conversation,
      skipResponseDelay: true,
    },
  };
}

/**
 * This text's reply reached the provider. Make sure the conversation shows
 * it, and return the code the job is closed with.
 */
async function recordSentReply(
  job: AiReplyJob,
  send: EarlierSend,
): Promise<string> {
  if (parseBookingSummarySendKey(send.idempotency_key)) {
    // A booking read-back keeps its own record of the text. Finishing that
    // record writes the read-back into the conversation and lets the booking
    // be confirmed. A failure here is retried: without it the customer's
    // "yes" could never complete the booking.
    await settleBookingSummaryForSendKey(job.business_id, send.idempotency_key);
    return "already_sent";
  }
  const transcript = await restoreSentReplyToTranscript(job, send);
  if (transcript === "restored") return "already_sent_transcript_restored";
  if (transcript === "present") return "already_sent";
  return "already_sent_transcript_unknown";
}

/**
 * Make sure a reply that was sent is in the conversation. The server may have
 * stopped between the provider accepting the text and the text being written
 * down. The text is read back from the phone provider and used only when it
 * is provably the exact text of this send.
 *
 *   present  - the conversation already shows it
 *   restored - it was missing and has been written now
 *   unknown  - could not tell; nothing was changed
 */
async function restoreSentReplyToTranscript(
  job: AiReplyJob,
  send: EarlierSend,
): Promise<"present" | "restored" | "unknown"> {
  if (!send.provider_message_id) return "unknown";
  try {
    const response = await telnyx.messages.retrieve(send.provider_message_id, {
      maxRetries: 0,
      timeout: 5000,
    });
    const text = (response.data as { text?: unknown } | undefined)?.text;
    if (
      typeof text !== "string" ||
      !text.trim() ||
      tenantSmsFingerprint({
        from: send.sender,
        to: send.destination,
        text,
        messagingProfileId: send.messaging_profile_id,
        purpose: send.purpose,
        reviewEnrollmentId: null,
      }) !== send.fingerprint
    ) {
      return "unknown";
    }
    // Any assistant text written since the send was reserved could be this
    // one or the reply to another text; only the same words mean "this one".
    const written = await supabaseAdmin
      .from("messages")
      .select("content")
      .eq("conversation_id", job.conversation_id)
      .eq("role", "assistant")
      .eq("channel", "sms")
      .gte("created_at", send.created_at)
      .order("created_at", { ascending: true })
      .limit(50)
      .returns<Array<{ content: string }>>();
    if (written.error) return "unknown";
    if ((written.data ?? []).some((row) => row.content === text)) {
      return "present";
    }
    await addMessage(
      job.conversation_id,
      job.business_id,
      "assistant",
      text,
      "sms",
    );
    try {
      await recordOutboundSmsUsage({
        businessId: job.business_id,
        text,
        source: job.purpose,
        providerMessageId: send.provider_message_id,
        idempotencyKey: `outbound:${job.purpose}:${send.provider_message_id}`,
        metadata: { from: send.sender, to: send.destination },
      });
    } catch {
      console.warn(
        "[messaging:ai-reply-jobs] Usage for a restored reply was not recorded",
        { jobId: job.id },
      );
    }
    return "restored";
  } catch {
    return "unknown";
  }
}

/** Finish one job the sweeper has taken. Never throws. */
async function recoverAiReplyJob(job: AiReplyJob): Promise<Disposition> {
  const claim: AiReplyJobClaim = {
    jobId: job.id,
    claimToken: job.claim_token as string,
  };
  return runOwnedJob(
    claim,
    async (ownership) => {
      const plan = await planRecovery(job);
      if (plan.kind !== "run") return plan;
      // The AI can take minutes. Look once more, just before the text goes
      // out, for anything that settled this text in the meantime: a newer
      // text from the customer, a person replying, or another worker's send.
      const recheck = async () => {
        const settled = await reasonNotToReply(job);
        if (settled) throw new AutomatedReplyHalted(settled.kind, settled.code);
      };
      return {
        kind: "done",
        code: await sendReply(job.purpose, {
          ...plan.context,
          beforeSend: sendGate(claim, ownership, recheck),
        }),
      };
    },
    (error) => {
      console.error(
        "[messaging:ai-reply-jobs] Late reply attempt failed:",
        { jobId: job.id, businessId: job.business_id, attempt: job.attempts },
        error,
      );
    },
  );
}

export interface AiReplySweepSummary {
  /** Jobs this sweep took and worked on. */
  taken: number;
  done: number;
  failed: number;
  /** Handed back for a later try or a later look, or taken over by another worker. */
  waiting: number;
}

let sweepInFlight: Promise<AiReplySweepSummary> | null = null;

/**
 * Finish replies nobody completed: never started, interrupted, or failed and
 * due for another try. Safe to call as often as wanted and from several
 * places at once: within this server only one sweep runs at a time (a second
 * caller gets the running one), and the database hands each job to exactly
 * one worker.
 *
 * Jobs are taken one at a time and oldest first, so a job never sits claimed
 * while another is being worked on, and a second text in the same
 * conversation sees the reply the first one produced.
 */
export function sweepAiReplyJobs(): Promise<AiReplySweepSummary> {
  if (!sweepInFlight) {
    sweepInFlight = runSweep().finally(() => {
      sweepInFlight = null;
    });
  }
  return sweepInFlight;
}

async function runSweep(): Promise<AiReplySweepSummary> {
  const summary: AiReplySweepSummary = {
    taken: 0,
    done: 0,
    failed: 0,
    waiting: 0,
  };
  const startedAt = Date.now();
  while (
    summary.taken < MAX_JOBS_PER_SWEEP &&
    Date.now() - startedAt < SWEEP_BUDGET_MS
  ) {
    const [job] = await claimDueAiReplyJobs(1);
    if (!job) break;
    summary.taken++;
    const disposition = await recoverAiReplyJob(job);
    if (disposition.kind === "done") summary.done++;
    else if (disposition.kind === "failed") summary.failed++;
    else summary.waiting++;
  }
  if (summary.taken > 0) {
    console.log("[messaging:ai-reply-jobs] Sweep finished", summary);
  }
  await reportUnansweredTexts();
  return summary;
}

/**
 * Tell staff about texts that ended without an automated answer (jobs closed
 * as failed or expired), whoever closed them: this sweep, the reply that ran
 * when the text arrived, or the database when a job ran out of time or tries.
 * Each job is reported once. Never throws.
 *
 * The report carries job ids and short reason codes only. Its opening
 * sentence is always the same, so repeats within the hour are counted into
 * one email instead of sending one each.
 */
async function reportUnansweredTexts(): Promise<void> {
  try {
    const failures = await takeUnreportedAiReplyJobFailures(
      FAILURES_PER_REPORT,
    );
    if (failures.length === 0) return;

    const failed = failures.filter((job) => job.status === "failed").length;
    const expired = failures.length - failed;
    const counts = new Map<string, number>();
    for (const job of failures) {
      counts.set(job.reason, (counts.get(job.reason) ?? 0) + 1);
    }
    const reasons = Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([reason, count]) => `${reason} x${count}`)
      .join(", ");
    const jobIds = failures.map((job) => job.id);

    console.error(
      "[messaging:ai-reply-jobs] Texts were left without an automated reply",
      { failed, expired, reasons, jobIds },
    );
    const error = new Error(
      `${UNANSWERED_TEXTS_REPORT} failed=${failed} expired=${expired}. Reasons: ${reasons}. Jobs: ${jobIds.join(" ")}`,
    );
    error.name = "AiRepliesNotSent";
    reportServerError(error, { source: "ai-reply-jobs", kind: "unhandled" });
  } catch {
    console.warn(
      "[messaging:ai-reply-jobs] Could not check for texts left unanswered",
    );
  }
}

let lastOpportunisticSweepAt = 0;

/**
 * Ask for a sweep without waiting for it. Used by the inbound webhook as a
 * safety net for the scheduled sweep: any messaging traffic after a restart
 * gets interrupted replies moving again. At most one request every 30
 * seconds; failures are logged and never reach the caller.
 */
export function requestAiReplySweep(): void {
  const now = Date.now();
  if (now - lastOpportunisticSweepAt < OPPORTUNISTIC_SWEEP_INTERVAL_MS) return;
  lastOpportunisticSweepAt = now;
  void sweepAiReplyJobs().catch(() => {
    console.warn("[messaging:ai-reply-jobs] Sweep needs retry");
  });
}

/** Test helper: forget the in-memory sweep throttle. */
export function resetAiReplySweepThrottleForTests(): void {
  lastOpportunisticSweepAt = 0;
}
