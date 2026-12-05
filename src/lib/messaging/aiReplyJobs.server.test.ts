vi.mock("server-only", () => ({}));
import { beforeEach, describe, expect, it, vi } from "vitest";

const rpc = vi.hoisted(() => vi.fn());
vi.mock("@/lib/supabase/admin", () => ({ supabaseAdmin: { rpc } }));

import {
  claimDueAiReplyJobs,
  enqueueAiReplyJob,
  finishAiReplyJob,
  heartbeatAiReplyJob,
  noteAiReplyJobSendKey,
  releaseAiReplyJob,
  safeAiReplyJobCode,
  startAiReplyJob,
  takeUnreportedAiReplyJobFailures,
} from "./aiReplyJobs.server";

const JOB_ID = "00000000-0000-4000-8000-0000000000aa";
const TOKEN = "00000000-0000-4000-8000-0000000000bb";
const CLAIM = { jobId: JOB_ID, claimToken: TOKEN };
const JOB_ROW = {
  id: JOB_ID,
  source_message_id: "00000000-0000-4000-8000-000000000011",
  business_id: "00000000-0000-4000-8000-000000000001",
  conversation_id: "00000000-0000-4000-8000-000000000003",
  purpose: "ai_reply",
  business_number: "+15745550200",
  status: "running",
  attempts: 2,
  claim_token: TOKEN,
  source_created_at: "2026-12-05T09:59:59.500Z",
  send_keys: [],
  created_at: "2026-12-05T10:00:00.000Z",
};

beforeEach(() => {
  rpc.mockReset();
});

describe("enqueueAiReplyJob", () => {
  it("records the owed reply and returns the job id", async () => {
    rpc.mockResolvedValue({ data: JOB_ID, error: null });

    await expect(
      enqueueAiReplyJob({
        sourceMessageId: JOB_ROW.source_message_id,
        businessId: JOB_ROW.business_id,
        conversationId: JOB_ROW.conversation_id,
        purpose: "mms_fallback",
        businessNumber: "+15745550200",
      }),
    ).resolves.toBe(JOB_ID);

    expect(rpc).toHaveBeenCalledExactlyOnceWith("enqueue_ai_reply_job", {
      p_source_message_id: JOB_ROW.source_message_id,
      p_business_id: JOB_ROW.business_id,
      p_conversation_id: JOB_ROW.conversation_id,
      p_purpose: "mms_fallback",
      p_business_number: "+15745550200",
    });
  });

  it.each([
    [{ data: null, error: { message: "relation does not exist" } }],
    [{ data: null, error: null }],
    [{ data: "not-a-uuid", error: null }],
  ])("throws when the database does not confirm the job: %j", async (result) => {
    rpc.mockResolvedValue(result);
    await expect(
      enqueueAiReplyJob({
        sourceMessageId: JOB_ROW.source_message_id,
        businessId: JOB_ROW.business_id,
        conversationId: JOB_ROW.conversation_id,
        purpose: "ai_reply",
        businessNumber: "+15745550200",
      }),
    ).rejects.toThrow(/^ai_reply_job_enqueue_/);
  });
});

describe("startAiReplyJob", () => {
  it("returns the owner token of a job taken for immediate work", async () => {
    rpc.mockResolvedValue({ data: TOKEN, error: null });
    await expect(startAiReplyJob(JOB_ID)).resolves.toEqual(CLAIM);
    expect(rpc).toHaveBeenCalledExactlyOnceWith("start_ai_reply_job", {
      p_job_id: JOB_ID,
    });
  });

  it("returns null when the job was already taken or closed", async () => {
    rpc.mockResolvedValue({ data: null, error: null });
    await expect(startAiReplyJob(JOB_ID)).resolves.toBeNull();
  });

  it("throws on a database error or a malformed token", async () => {
    rpc.mockResolvedValueOnce({ data: null, error: { message: "down" } });
    await expect(startAiReplyJob(JOB_ID)).rejects.toThrow(
      "ai_reply_job_start_failed",
    );
    rpc.mockResolvedValueOnce({ data: "yes", error: null });
    await expect(startAiReplyJob(JOB_ID)).rejects.toThrow(
      "ai_reply_job_start_invalid",
    );
  });
});

describe("claimDueAiReplyJobs", () => {
  it("returns the jobs the database handed to this sweeper", async () => {
    rpc.mockResolvedValue({ data: [JOB_ROW], error: null });
    await expect(claimDueAiReplyJobs(1)).resolves.toEqual([JOB_ROW]);
    expect(rpc).toHaveBeenCalledExactlyOnceWith("claim_due_ai_reply_jobs", {
      p_limit: 1,
    });
  });

  it("returns nothing when no job is due", async () => {
    rpc.mockResolvedValueOnce({ data: [], error: null });
    await expect(claimDueAiReplyJobs(1)).resolves.toEqual([]);
    rpc.mockResolvedValueOnce({ data: null, error: null });
    await expect(claimDueAiReplyJobs(1)).resolves.toEqual([]);
  });

  it("drops a row it could not safely work on", async () => {
    rpc.mockResolvedValue({
      data: [
        { ...JOB_ROW, claim_token: null },
        { ...JOB_ROW, status: "pending" },
        { ...JOB_ROW, purpose: "review_invitation" },
        { ...JOB_ROW, source_created_at: null },
        { ...JOB_ROW, send_keys: null },
        { ...JOB_ROW, send_keys: [7] },
        JOB_ROW,
      ],
      error: null,
    });
    await expect(claimDueAiReplyJobs(7)).resolves.toEqual([JOB_ROW]);
  });

  it("throws on a database error", async () => {
    rpc.mockResolvedValue({ data: null, error: { message: "down" } });
    await expect(claimDueAiReplyJobs(1)).rejects.toThrow(
      "ai_reply_job_claim_failed",
    );
  });
});

describe("heartbeatAiReplyJob", () => {
  it("reports whether this worker still owns the job", async () => {
    rpc.mockResolvedValueOnce({ data: true, error: null });
    await expect(heartbeatAiReplyJob(CLAIM)).resolves.toBe(true);
    expect(rpc).toHaveBeenCalledWith("heartbeat_ai_reply_job", {
      p_job_id: JOB_ID,
      p_claim_token: TOKEN,
    });
    rpc.mockResolvedValueOnce({ data: false, error: null });
    await expect(heartbeatAiReplyJob(CLAIM)).resolves.toBe(false);
    rpc.mockResolvedValueOnce({ data: null, error: { message: "down" } });
    await expect(heartbeatAiReplyJob(CLAIM)).rejects.toThrow(
      "ai_reply_job_heartbeat_failed",
    );
  });
});

describe("noteAiReplyJobSendKey", () => {
  it("writes down the send key and reports whether this worker still owns the job", async () => {
    rpc.mockResolvedValueOnce({ data: true, error: null });
    await expect(
      noteAiReplyJobSendKey(CLAIM, "booking-summary:draft:2"),
    ).resolves.toBe(true);
    expect(rpc).toHaveBeenCalledExactlyOnceWith("note_ai_reply_job_send_key", {
      p_job_id: JOB_ID,
      p_claim_token: TOKEN,
      p_send_key: "booking-summary:draft:2",
    });

    rpc.mockResolvedValueOnce({ data: false, error: null });
    await expect(noteAiReplyJobSendKey(CLAIM, "ai-reply:x")).resolves.toBe(
      false,
    );
    rpc.mockResolvedValueOnce({ data: null, error: null });
    await expect(noteAiReplyJobSendKey(CLAIM, "ai-reply:x")).resolves.toBe(
      false,
    );
  });

  it("throws on a database error, so the caller can tell 'no' from 'could not ask'", async () => {
    rpc.mockResolvedValue({ data: null, error: { message: "down" } });
    await expect(noteAiReplyJobSendKey(CLAIM, "ai-reply:x")).rejects.toThrow(
      "ai_reply_job_note_failed",
    );
  });
});

describe("takeUnreportedAiReplyJobFailures", () => {
  it("returns the unanswered jobs with a short reason each", async () => {
    rpc.mockResolvedValue({
      data: [
        { ...JOB_ROW, status: "failed", last_error: "sms_provider_rejected" },
        {
          ...JOB_ROW,
          id: "00000000-0000-4000-8000-0000000000ab",
          status: "expired",
          last_error: "expired",
        },
      ],
      error: null,
    });
    await expect(takeUnreportedAiReplyJobFailures(20)).resolves.toEqual([
      { id: JOB_ID, status: "failed", reason: "sms_provider_rejected" },
      {
        id: "00000000-0000-4000-8000-0000000000ab",
        status: "expired",
        reason: "expired",
      },
    ]);
    expect(rpc).toHaveBeenCalledExactlyOnceWith(
      "take_unreported_ai_reply_job_failures",
      { p_limit: 20 },
    );
  });

  it("never passes on free text, a phone number or a malformed row", async () => {
    rpc.mockResolvedValue({
      data: [
        { ...JOB_ROW, status: "failed", last_error: "Call +1 574 555 0100!" },
        { ...JOB_ROW, status: "expired", last_error: null },
        { ...JOB_ROW, status: "done", last_error: null },
        { ...JOB_ROW, id: "not-an-id", status: "failed" },
        null,
      ],
      error: null,
    });
    await expect(takeUnreportedAiReplyJobFailures(20)).resolves.toEqual([
      { id: JOB_ID, status: "failed", reason: "failed" },
      { id: JOB_ID, status: "expired", reason: "expired" },
    ]);
  });

  it("returns nothing when there is nothing to report, and throws on a database error", async () => {
    rpc.mockResolvedValueOnce({ data: [], error: null });
    await expect(takeUnreportedAiReplyJobFailures(20)).resolves.toEqual([]);
    rpc.mockResolvedValueOnce({ data: null, error: null });
    await expect(takeUnreportedAiReplyJobFailures(20)).resolves.toEqual([]);
    rpc.mockResolvedValueOnce({ data: null, error: { message: "down" } });
    await expect(takeUnreportedAiReplyJobFailures(20)).rejects.toThrow(
      "ai_reply_job_failures_lookup_failed",
    );
  });
});

describe("finishAiReplyJob", () => {
  it("closes the job with a short code", async () => {
    rpc.mockResolvedValue({ data: true, error: null });
    await expect(finishAiReplyJob(CLAIM, "done", "sent")).resolves.toBe(true);
    expect(rpc).toHaveBeenCalledExactlyOnceWith("finish_ai_reply_job", {
      p_job_id: JOB_ID,
      p_claim_token: TOKEN,
      p_status: "done",
      p_code: "sent",
    });
  });

  it("never stores free text as the code", async () => {
    rpc.mockResolvedValue({ data: true, error: null });
    await finishAiReplyJob(
      CLAIM,
      "failed",
      "Phone lookup failed for +15745550100: timeout",
    );
    expect(rpc.mock.calls[0][1].p_code).toBe("unspecified");
  });

  it("reports a lost claim and throws on a database error", async () => {
    rpc.mockResolvedValueOnce({ data: false, error: null });
    await expect(finishAiReplyJob(CLAIM, "done", "sent")).resolves.toBe(false);
    rpc.mockResolvedValueOnce({ data: null, error: { message: "down" } });
    await expect(finishAiReplyJob(CLAIM, "done", "sent")).rejects.toThrow(
      "ai_reply_job_finish_failed",
    );
  });
});

describe("releaseAiReplyJob", () => {
  it("hands the job back for a later try", async () => {
    rpc.mockResolvedValue({ data: "pending", error: null });
    await expect(
      releaseAiReplyJob(CLAIM, "error_typeerror", { retryAfterSeconds: 120 }),
    ).resolves.toBe("pending");
    expect(rpc).toHaveBeenCalledExactlyOnceWith("release_ai_reply_job", {
      p_job_id: JOB_ID,
      p_claim_token: TOKEN,
      p_code: "error_typeerror",
      p_retry_after_seconds: 120,
      p_refund_attempt: false,
    });
  });

  it("can wait without using up a try", async () => {
    rpc.mockResolvedValue({ data: "pending", error: null });
    await releaseAiReplyJob(CLAIM, "send_unconfirmed", {
      retryAfterSeconds: 60,
      refundAttempt: true,
    });
    expect(rpc.mock.calls[0][1]).toMatchObject({
      p_retry_after_seconds: 60,
      p_refund_attempt: true,
    });
  });

  it("reports the final failure, a lost claim, and database errors", async () => {
    rpc.mockResolvedValueOnce({ data: "failed", error: null });
    await expect(
      releaseAiReplyJob(CLAIM, "x", { retryAfterSeconds: 120 }),
    ).resolves.toBe("failed");
    rpc.mockResolvedValueOnce({ data: null, error: null });
    await expect(
      releaseAiReplyJob(CLAIM, "x", { retryAfterSeconds: 120 }),
    ).resolves.toBeNull();
    rpc.mockResolvedValueOnce({ data: null, error: { message: "down" } });
    await expect(
      releaseAiReplyJob(CLAIM, "x", { retryAfterSeconds: 120 }),
    ).rejects.toThrow("ai_reply_job_release_failed");
  });
});

describe("safeAiReplyJobCode", () => {
  it.each([
    ["sent", "sent"],
    ["blocked_ai_replies_paused", "blocked_ai_replies_paused"],
    ["error_TypeError", "error_typeerror"],
    ["sms-provider rejected", "sms_provider_rejected"],
  ])("keeps the plain code %s", (value, expected) => {
    expect(safeAiReplyJobCode(value, "fallback")).toBe(expected);
  });

  it.each([
    [undefined],
    [null],
    [42],
    [""],
    ["___"],
    ["x".repeat(65)],
    ["Phone lookup failed for +15745550100"],
    ["error_15745550100"],
    ["Call +1 574 555 0100!"],
    ["574-555-0100"],
  ])("replaces %j with the fallback", (value) => {
    expect(safeAiReplyJobCode(value, "fallback")).toBe("fallback");
  });
});
