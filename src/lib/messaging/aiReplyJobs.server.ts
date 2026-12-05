import "server-only";
import { supabaseAdmin } from "@/lib/supabase/admin";

/**
 * Database access for the "replies we still owe" list (public.ai_reply_jobs).
 *
 * One row is written per inbound customer text before the phone provider is
 * acknowledged, and closed once the automated reply is settled. A sweeper
 * retries rows nobody finished. See the migration
 * 20261205100000_ai_reply_jobs.sql for the rules (2 minutes of silence before
 * a takeover, 3 tries, 15 minutes before a text is too old to answer).
 */

export type AiReplyJobPurpose = "ai_reply" | "mms_fallback";

export interface AiReplyJob {
  id: string;
  source_message_id: string;
  business_id: string;
  conversation_id: string;
  purpose: AiReplyJobPurpose;
  business_number: string;
  status: "pending" | "running" | "done" | "failed" | "expired";
  attempts: number;
  claim_token: string | null;
  /** When the inbound text arrived. */
  source_created_at: string;
  /** Every send key a worker of this job was about to use. */
  send_keys: string[];
  created_at: string;
}

/** A job that ended without the customer getting an automated answer. */
export interface AiReplyJobFailure {
  id: string;
  status: "failed" | "expired";
  /** Short reason code. */
  reason: string;
}

/** A running job together with the token that proves this worker owns it. */
export interface AiReplyJobClaim {
  jobId: string;
  claimToken: string;
}

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODE = /^[a-z0-9_]{1,64}$/;

/**
 * Codes are stored for staff to read later. They must never carry message
 * text or a phone number, so anything that is not a short plain code is
 * replaced rather than stored.
 */
export function safeAiReplyJobCode(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const code = value
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  // Real codes carry at most a digit or two. Five or more digits in total,
  // even split up as in "574_555_0100", could be part of a phone number.
  if (!CODE.test(code) || code.replace(/\D/g, "").length >= 5) return fallback;
  return code;
}

/** Record that an inbound text is owed a reply. Returns the job id. */
export async function enqueueAiReplyJob(args: {
  sourceMessageId: string;
  businessId: string;
  conversationId: string;
  purpose: AiReplyJobPurpose;
  businessNumber: string;
}): Promise<string> {
  const { data, error } = await supabaseAdmin.rpc("enqueue_ai_reply_job", {
    p_source_message_id: args.sourceMessageId,
    p_business_id: args.businessId,
    p_conversation_id: args.conversationId,
    p_purpose: args.purpose,
    p_business_number: args.businessNumber,
  });
  if (error) throw new Error("ai_reply_job_enqueue_failed");
  if (typeof data !== "string" || !UUID.test(data)) {
    throw new Error("ai_reply_job_enqueue_invalid");
  }
  return data;
}

/**
 * Take a job nobody has started yet. Returns null when another worker (the
 * sweeper) already has it or it is closed: the caller must then do nothing.
 */
export async function startAiReplyJob(
  jobId: string,
): Promise<AiReplyJobClaim | null> {
  const { data, error } = await supabaseAdmin.rpc("start_ai_reply_job", {
    p_job_id: jobId,
  });
  if (error) throw new Error("ai_reply_job_start_failed");
  if (data === null || data === undefined) return null;
  if (typeof data !== "string" || !UUID.test(data)) {
    throw new Error("ai_reply_job_start_invalid");
  }
  return { jobId, claimToken: data };
}

/** Sweeper: close unanswerable jobs and take up to `limit` that are due. */
export async function claimDueAiReplyJobs(limit: number): Promise<AiReplyJob[]> {
  const { data, error } = await supabaseAdmin.rpc("claim_due_ai_reply_jobs", {
    p_limit: limit,
  });
  if (error) throw new Error("ai_reply_job_claim_failed");
  const rows = Array.isArray(data) ? data : data ? [data] : [];
  return rows.filter(isClaimedJob);
}

function isClaimedJob(row: unknown): row is AiReplyJob {
  if (!row || typeof row !== "object") return false;
  const job = row as Record<string, unknown>;
  return (
    typeof job.id === "string" &&
    UUID.test(job.id) &&
    typeof job.source_message_id === "string" &&
    typeof job.business_id === "string" &&
    typeof job.conversation_id === "string" &&
    (job.purpose === "ai_reply" || job.purpose === "mms_fallback") &&
    typeof job.business_number === "string" &&
    job.status === "running" &&
    typeof job.claim_token === "string" &&
    UUID.test(job.claim_token) &&
    typeof job.attempts === "number" &&
    typeof job.source_created_at === "string" &&
    Array.isArray(job.send_keys) &&
    job.send_keys.every((key) => typeof key === "string") &&
    typeof job.created_at === "string"
  );
}

/** Sign of life from the worker that owns a running job. */
export async function heartbeatAiReplyJob(
  claim: AiReplyJobClaim,
): Promise<boolean> {
  const { data, error } = await supabaseAdmin.rpc("heartbeat_ai_reply_job", {
    p_job_id: claim.jobId,
    p_claim_token: claim.claimToken,
  });
  if (error) throw new Error("ai_reply_job_heartbeat_failed");
  return data === true;
}

/**
 * The owning worker's last step before it hands a text to the phone provider:
 * confirm it still owns the job and write down the send key it is about to
 * use. False means another worker has the job now and this one must not send.
 */
export async function noteAiReplyJobSendKey(
  claim: AiReplyJobClaim,
  sendKey: string,
): Promise<boolean> {
  const { data, error } = await supabaseAdmin.rpc(
    "note_ai_reply_job_send_key",
    {
      p_job_id: claim.jobId,
      p_claim_token: claim.claimToken,
      p_send_key: sendKey,
    },
  );
  if (error) throw new Error("ai_reply_job_note_failed");
  return data === true;
}

/**
 * Jobs that ended as failed or expired and that staff have not been told
 * about. Each job is returned once, ever.
 */
export async function takeUnreportedAiReplyJobFailures(
  limit: number,
): Promise<AiReplyJobFailure[]> {
  const { data, error } = await supabaseAdmin.rpc(
    "take_unreported_ai_reply_job_failures",
    { p_limit: limit },
  );
  if (error) throw new Error("ai_reply_job_failures_lookup_failed");
  const rows: unknown[] = Array.isArray(data) ? data : data ? [data] : [];
  const failures: AiReplyJobFailure[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const job = row as Record<string, unknown>;
    if (typeof job.id !== "string" || !UUID.test(job.id)) continue;
    if (job.status !== "failed" && job.status !== "expired") continue;
    failures.push({
      id: job.id,
      status: job.status,
      reason: safeAiReplyJobCode(job.last_error, job.status),
    });
  }
  return failures;
}

/**
 * Close a job. `done` covers every settled outcome, including deliberately
 * not replying; `failed` means a reply was wanted and could not be made.
 * Returns false when this worker no longer owns the job.
 */
export async function finishAiReplyJob(
  claim: AiReplyJobClaim,
  status: "done" | "failed",
  code: string,
): Promise<boolean> {
  const { data, error } = await supabaseAdmin.rpc("finish_ai_reply_job", {
    p_job_id: claim.jobId,
    p_claim_token: claim.claimToken,
    p_status: status,
    p_code: safeAiReplyJobCode(code, "unspecified"),
  });
  if (error) throw new Error("ai_reply_job_finish_failed");
  return data === true;
}

/**
 * Hand a job back for a later try. `refundAttempt` is for a wait that did no
 * work, so it does not use up one of the three tries. Returns the new status,
 * or null when this worker no longer owns the job.
 */
export async function releaseAiReplyJob(
  claim: AiReplyJobClaim,
  code: string,
  options: { retryAfterSeconds: number; refundAttempt?: boolean },
): Promise<"pending" | "failed" | null> {
  const { data, error } = await supabaseAdmin.rpc("release_ai_reply_job", {
    p_job_id: claim.jobId,
    p_claim_token: claim.claimToken,
    p_code: safeAiReplyJobCode(code, "unspecified"),
    p_retry_after_seconds: options.retryAfterSeconds,
    p_refund_attempt: options.refundAttempt === true,
  });
  if (error) throw new Error("ai_reply_job_release_failed");
  return data === "pending" || data === "failed" ? data : null;
}
