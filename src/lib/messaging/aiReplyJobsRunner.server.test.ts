vi.mock("server-only", () => ({}));
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  from: vi.fn(),
  retrieve: vi.fn(),
  addMessage: vi.fn(),
  recordOutboundSmsUsage: vi.fn(),
  handoffPaused: vi.fn(),
  fingerprint: vi.fn(),
  startAiReplyJob: vi.fn(),
  claimDueAiReplyJobs: vi.fn(),
  heartbeatAiReplyJob: vi.fn(),
  finishAiReplyJob: vi.fn(),
  releaseAiReplyJob: vi.fn(),
  noteAiReplyJobSendKey: vi.fn(),
  takeUnreportedAiReplyJobFailures: vi.fn(),
  reportServerError: vi.fn(),
  settleBookingSummaryForSendKey: vi.fn(),
  processAndReply: vi.fn(),
  sendFallbackReply: vi.fn(),
  canStillSendAutomatedReply: vi.fn(),
  shouldAppendAiOptOut: vi.fn(),
}));

vi.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: { from: mocks.from },
}));
vi.mock("@/lib/messaging/client", () => ({
  telnyx: { messages: { retrieve: mocks.retrieve } },
}));
vi.mock("@/lib/ai/engine", () => {
  class AIProcessingBlockedError extends Error {
    constructor(readonly reason: string) {
      super(`AI processing blocked: ${reason}`);
      this.name = "AIProcessingBlockedError";
    }
  }
  return { AIProcessingBlockedError };
});
vi.mock("@/lib/ai/conversations", () => ({ addMessage: mocks.addMessage }));
vi.mock("@/lib/billing/usage", () => ({
  recordOutboundSmsUsage: mocks.recordOutboundSmsUsage,
}));
vi.mock("@/lib/billing/reviewTextingHandoff.server", () => ({
  isReviewTextingHandoffPaused: mocks.handoffPaused,
}));
vi.mock("@/lib/monitoring/serverErrors.server", () => ({
  reportServerError: mocks.reportServerError,
}));
vi.mock("@/lib/messaging/tenantSmsSend.server", () => {
  class TenantSmsSendError extends Error {
    constructor(
      readonly reason: string,
      readonly outcome: "not_sent" | "uncertain",
    ) {
      super(`SMS send ${outcome}: ${reason}`);
      this.name = "TenantSmsSendError";
    }
  }
  return { TenantSmsSendError, tenantSmsFingerprint: mocks.fingerprint };
});
vi.mock("./aiReplyJobs.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./aiReplyJobs.server")>();
  return {
    startAiReplyJob: mocks.startAiReplyJob,
    claimDueAiReplyJobs: mocks.claimDueAiReplyJobs,
    heartbeatAiReplyJob: mocks.heartbeatAiReplyJob,
    finishAiReplyJob: mocks.finishAiReplyJob,
    releaseAiReplyJob: mocks.releaseAiReplyJob,
    noteAiReplyJobSendKey: mocks.noteAiReplyJobSendKey,
    takeUnreportedAiReplyJobFailures: mocks.takeUnreportedAiReplyJobFailures,
    safeAiReplyJobCode: actual.safeAiReplyJobCode,
  };
});
vi.mock("./aiReplyJobsReply.server", () => {
  class AutomatedReplyHalted extends Error {
    constructor(
      readonly kind: string,
      readonly code: string,
    ) {
      super(`Automated reply stopped: ${code}`);
      this.name = "AutomatedReplyHalted";
    }
  }
  return {
    AutomatedReplyHalted,
    automatedReplySendKey: (purpose: string, id: string) =>
      purpose === "mms_fallback" ? `mms-fallback:${id}` : `ai-reply:${id}`,
    parseBookingSummarySendKey: (key: string) => {
      const match = /^booking-summary:([0-9a-f-]{36}):([1-9]\d*)$/.exec(key);
      return match ? { draftId: match[1], revision: Number(match[2]) } : null;
    },
    settleBookingSummaryForSendKey: mocks.settleBookingSummaryForSendKey,
    processAndReply: mocks.processAndReply,
    sendFallbackReply: mocks.sendFallbackReply,
    canStillSendAutomatedReply: mocks.canStillSendAutomatedReply,
    shouldAppendAiOptOut: mocks.shouldAppendAiOptOut,
  };
});

import { AIProcessingBlockedError } from "@/lib/ai/engine";
import { TenantSmsSendError } from "@/lib/messaging/tenantSmsSend.server";
import type { AiReplyJob } from "./aiReplyJobs.server";
import {
  AutomatedReplyHalted,
  type PersistedInboundContext,
} from "./aiReplyJobsReply.server";
import {
  AI_REPLY_JOB_HEARTBEAT_MS,
  classifyAutomatedReplyFailure,
  dispatchAutomatedReply,
  requestAiReplySweep,
  resetAiReplySweepThrottleForTests,
  sweepAiReplyJobs,
} from "./aiReplyJobsRunner.server";

const BUSINESS_ID = "00000000-0000-4000-8000-000000000001";
const CONTACT_ID = "00000000-0000-4000-8000-000000000002";
const CONVERSATION_ID = "00000000-0000-4000-8000-000000000003";
const MESSAGE_ID = "00000000-0000-4000-8000-000000000011";
const OLDER_MESSAGE_ID = "00000000-0000-4000-8000-000000000010";
const NEWER_MESSAGE_ID = "00000000-0000-4000-8000-000000000012";
const OWN_KEY = `ai-reply:${MESSAGE_ID}`;
const READBACK_KEY = "booking-summary:00000000-0000-4000-8000-0000000000d1:2";
const JOB_ID = "00000000-0000-4000-8000-0000000000aa";
const TOKEN = "00000000-0000-4000-8000-0000000000bb";
const CLAIM = { jobId: JOB_ID, claimToken: TOKEN };
const RECEIVED_AT = "2026-12-05T10:00:00.000Z";

function job(overrides: Partial<AiReplyJob> = {}): AiReplyJob {
  return {
    id: JOB_ID,
    source_message_id: MESSAGE_ID,
    business_id: BUSINESS_ID,
    conversation_id: CONVERSATION_ID,
    purpose: "ai_reply",
    business_number: "+15745550200",
    status: "running",
    attempts: 2,
    claim_token: TOKEN,
    source_created_at: RECEIVED_AT,
    send_keys: [],
    created_at: "2026-12-05T10:00:00.050Z",
    ...overrides,
  };
}

const CONVERSATION = {
  id: CONVERSATION_ID,
  business_id: BUSINESS_ID,
  contact_id: CONTACT_ID,
  channel: "sms",
  status: "active",
  is_ai_handling: true,
};
const CONTACT = {
  id: CONTACT_ID,
  business_id: BUSINESS_ID,
  phone_number: "+15745550100",
};

function send(overrides: Record<string, unknown> = {}) {
  return {
    id: "send-1",
    idempotency_key: `ai-reply:${MESSAGE_ID}`,
    status: "accepted",
    provider_message_id: "telnyx-message-1",
    fingerprint: "fingerprint-of-sent-text",
    sender: "+15745550200",
    destination: "+15745550100",
    messaging_profile_id: "profile-1",
    purpose: "ai_reply",
    failure_reason: null,
    created_at: "2026-12-05T10:00:07.000Z",
    ...overrides,
  };
}

type Result = { data: unknown; error: unknown };
interface Query {
  table: string;
  filters: Array<[string, ...unknown[]]>;
}

/** What the database holds for the job under test. */
let db: {
  /** The inbound text itself. */
  message: Result;
  /** Sends under this text's own keys. */
  ownSends: Result;
  /** Every automated send in the conversation since the text arrived. */
  sendsSince: Result;
  /** Open or settled jobs of newer texts in the conversation. */
  newerJobs: Result;
  /** A reply by a person at the business since the text. */
  person: Result;
  /** Which of the given source texts are newer than this one. */
  newerSources: Result;
  /** Jobs (any age / newer only) that wrote down a given read-back key. */
  readBackNotedByAny: Result;
  readBackNotedByNewer: Result;
  /** Assistant texts written to the conversation since a send. */
  written: Result;
  conversation: Result;
  contact: Result;
  suppression: Result;
};
let queries: Query[];

function resultFor(query: Query): Result {
  const has = (method: string, column: string, value?: unknown) =>
    query.filters.some(
      ([m, name, v]) =>
        m === method && name === column && (value === undefined || v === value),
    );
  if (query.table === "messages") {
    if (has("eq", "role", "human_agent")) return db.person;
    if (has("eq", "role", "assistant")) return db.written;
    if (has("in", "id")) return db.newerSources;
    return db.message;
  }
  if (query.table === "tenant_sms_sends") {
    return has("in", "idempotency_key") ? db.ownSends : db.sendsSince;
  }
  if (query.table === "ai_reply_jobs") {
    if (has("overlaps", "send_keys")) {
      return has("gt", "source_created_at")
        ? db.readBackNotedByNewer
        : db.readBackNotedByAny;
    }
    return db.newerJobs;
  }
  if (query.table === "conversations") return db.conversation;
  if (query.table === "contacts") return db.contact;
  if (query.table === "tenant_sms_suppressions") return db.suppression;
  return { data: null, error: { message: `Unexpected ${query.table} query` } };
}

function flush() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  vi.clearAllMocks();
  resetAiReplySweepThrottleForTests();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);

  queries = [];
  db = {
    message: {
      data: {
        id: MESSAGE_ID,
        business_id: BUSINESS_ID,
        conversation_id: CONVERSATION_ID,
        role: "customer",
        channel: "sms",
        content: "Can I get an estimate?",
        created_at: RECEIVED_AT,
      },
      error: null,
    },
    ownSends: { data: [], error: null },
    sendsSince: { data: [], error: null },
    newerJobs: { data: [], error: null },
    person: { data: null, error: null },
    newerSources: { data: [], error: null },
    readBackNotedByAny: { data: [], error: null },
    readBackNotedByNewer: { data: [], error: null },
    written: { data: [], error: null },
    conversation: { data: CONVERSATION, error: null },
    contact: { data: CONTACT, error: null },
    suppression: { data: null, error: null },
  };
  mocks.from.mockImplementation((table: string) => {
    const query: Query = { table, filters: [] };
    queries.push(query);
    const chain: Record<string, unknown> = {};
    for (const method of [
      "select",
      "eq",
      "neq",
      "in",
      "overlaps",
      "gt",
      "gte",
      "order",
      "limit",
      "returns",
    ]) {
      chain[method] = (...args: unknown[]) => {
        query.filters.push([method, ...args]);
        return chain;
      };
    }
    chain.maybeSingle = () => Promise.resolve(resultFor(query));
    chain.then = (
      resolve: (value: Result) => unknown,
      reject: (reason: unknown) => unknown,
    ) => Promise.resolve(resultFor(query)).then(resolve, reject);
    return chain;
  });

  mocks.claimDueAiReplyJobs.mockResolvedValue([]);
  mocks.startAiReplyJob.mockResolvedValue(CLAIM);
  mocks.heartbeatAiReplyJob.mockResolvedValue(true);
  mocks.finishAiReplyJob.mockResolvedValue(true);
  mocks.releaseAiReplyJob.mockResolvedValue("pending");
  mocks.noteAiReplyJobSendKey.mockResolvedValue(true);
  mocks.takeUnreportedAiReplyJobFailures.mockResolvedValue([]);
  mocks.settleBookingSummaryForSendKey.mockResolvedValue("sent");
  mocks.handoffPaused.mockResolvedValue(false);
  mocks.canStillSendAutomatedReply.mockResolvedValue(true);
  mocks.shouldAppendAiOptOut.mockResolvedValue(false);
  mocks.processAndReply.mockResolvedValue("sent");
  mocks.sendFallbackReply.mockResolvedValue("sent");
  mocks.fingerprint.mockReturnValue("fingerprint-of-sent-text");
  mocks.retrieve.mockResolvedValue({ data: { text: "Yes, we can help." } });
  mocks.addMessage.mockResolvedValue({ id: "assistant-message-1" });
  mocks.recordOutboundSmsUsage.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
});

/** Run one sweep over exactly the given jobs. */
async function sweep(...jobs: AiReplyJob[]) {
  for (const next of jobs) mocks.claimDueAiReplyJobs.mockResolvedValueOnce([next]);
  return sweepAiReplyJobs();
}

function expectNoReplyAttempt() {
  expect(mocks.processAndReply).not.toHaveBeenCalled();
  expect(mocks.sendFallbackReply).not.toHaveBeenCalled();
}

/** The reply reaches the point of sending and takes its last look first. */
function replyThatReachesTheSend(
  sendKey = OWN_KEY,
  beforeLastLook: () => void = () => undefined,
) {
  const sent = vi.fn();
  mocks.processAndReply.mockImplementation(
    async (context: PersistedInboundContext) => {
      beforeLastLook();
      await context.beforeSend?.(sendKey);
      sent();
      return "sent";
    },
  );
  return sent;
}

function filtersOf(table: string, predicate: (query: Query) => boolean) {
  return queries.find((q) => q.table === table && predicate(q))?.filters;
}

describe("classifyAutomatedReplyFailure", () => {
  it.each([
    [
      "an AI engine refusal",
      new AIProcessingBlockedError("conversation_in_manual_mode"),
      { kind: "done", code: "blocked_conversation_in_manual_mode" },
    ],
    [
      "a send the provider may have accepted",
      new TenantSmsSendError("sms_acceptance_unknown", "uncertain"),
      { kind: "retry", code: "send_unconfirmed" },
    ],
    [
      "a failure before anything was reserved",
      new TenantSmsSendError("sms_preflight_unavailable", "not_sent"),
      { kind: "retry", code: "sms_preflight_unavailable" },
    ],
    [
      "an opted-out recipient",
      new TenantSmsSendError("sms_recipient_opted_out", "not_sent"),
      { kind: "done", code: "blocked_sms_recipient_opted_out" },
    ],
    [
      "a usage limit",
      new TenantSmsSendError("usage_limit_reached", "not_sent"),
      { kind: "done", code: "blocked_usage_limit_reached" },
    ],
    [
      "a provider rejection",
      new TenantSmsSendError("sms_provider_rejected", "not_sent"),
      { kind: "failed", code: "sms_provider_rejected" },
    ],
    [
      "a send refusal it does not know",
      new TenantSmsSendError("sms_something_new", "not_sent"),
      { kind: "failed", code: "sms_something_new" },
    ],
    [
      "an unexpected error",
      new TypeError("cannot read +15745550100"),
      { kind: "retry", code: "error_typeerror" },
    ],
    ["a thrown non-error", "boom", { kind: "retry", code: "error_unexpected" }],
    [
      "a deliberate stop because something newer covers the text",
      new AutomatedReplyHalted("done", "superseded"),
      { kind: "done", code: "superseded" },
    ],
    [
      "a deliberate wait for an earlier send's result",
      new AutomatedReplyHalted("defer", "send_unconfirmed"),
      { kind: "defer", code: "send_unconfirmed" },
    ],
    [
      "a read-back that cannot be sent",
      new AutomatedReplyHalted("failed", "booking_summary_not_sent"),
      { kind: "failed", code: "booking_summary_not_sent" },
    ],
    [
      "a job another worker has taken over",
      new AutomatedReplyHalted("abandoned", "claim_lost"),
      { kind: "abandoned", code: "claim_lost" },
    ],
  ])("treats %s correctly", (_name, error, expected) => {
    expect(classifyAutomatedReplyFailure(error)).toEqual(expected);
  });
});

describe("sweepAiReplyJobs", () => {
  it("does nothing when no reply is due", async () => {
    await expect(sweepAiReplyJobs()).resolves.toEqual({
      taken: 0,
      done: 0,
      failed: 0,
      waiting: 0,
    });
    expect(mocks.claimDueAiReplyJobs).toHaveBeenCalledExactlyOnceWith(1);
    expect(mocks.from).not.toHaveBeenCalled();
  });

  it("finishes an interrupted reply from what is saved, with the same checks and send as the webhook", async () => {
    const summary = await sweep(job());

    expect(summary).toEqual({ taken: 1, done: 1, failed: 0, waiting: 0 });
    expect(mocks.canStillSendAutomatedReply).toHaveBeenCalledExactlyOnceWith(
      { businessId: BUSINESS_ID, conversation: CONVERSATION },
      "ai_reply",
    );
    expect(mocks.handoffPaused).toHaveBeenCalledExactlyOnceWith(BUSINESS_ID);
    expect(mocks.processAndReply).toHaveBeenCalledExactlyOnceWith({
      businessId: BUSINESS_ID,
      from: "+15745550100",
      to: "+15745550200",
      text: "Can I get an estimate?",
      mediaCount: 0,
      appendAiOptOut: false,
      sourceMessageId: MESSAGE_ID,
      contact: CONTACT,
      conversation: CONVERSATION,
      skipResponseDelay: true,
      beforeSend: expect.any(Function),
    });
    expect(mocks.sendFallbackReply).not.toHaveBeenCalled();
    expect(mocks.finishAiReplyJob).toHaveBeenCalledExactlyOnceWith(
      CLAIM,
      "done",
      "sent",
    );
    expect(mocks.releaseAiReplyJob).not.toHaveBeenCalled();
  });

  it("looks at this text's own sends, the conversation's sends since the text, newer texts and replies by a person", async () => {
    await sweep(job({ send_keys: [READBACK_KEY] }));

    expect(
      filtersOf("tenant_sms_sends", (q) =>
        q.filters.some(([m, c]) => m === "in" && c === "idempotency_key"),
      ),
    ).toEqual(
      expect.arrayContaining([
        ["eq", "business_id", BUSINESS_ID],
        // Its reply key, plus every key a worker of this job wrote down.
        ["in", "idempotency_key", [OWN_KEY, READBACK_KEY]],
      ]),
    );
    expect(
      filtersOf("tenant_sms_sends", (q) =>
        q.filters.some(([m, c]) => m === "eq" && c === "conversation_id"),
      ),
    ).toEqual(
      expect.arrayContaining([
        ["eq", "business_id", BUSINESS_ID],
        ["eq", "conversation_id", CONVERSATION_ID],
        ["in", "purpose", ["ai_reply", "mms_fallback"]],
        ["gte", "created_at", RECEIVED_AT],
      ]),
    );
    expect(filtersOf("ai_reply_jobs", () => true)).toEqual(
      expect.arrayContaining([
        ["eq", "business_id", BUSINESS_ID],
        ["eq", "conversation_id", CONVERSATION_ID],
        ["neq", "id", JOB_ID],
        // Strictly newer: two texts never close each other.
        ["gt", "source_created_at", RECEIVED_AT],
        // A newer text whose reply failed or expired covers nothing.
        ["in", "status", ["pending", "running", "done"]],
      ]),
    );
    expect(
      filtersOf("messages", (q) => q.filters.some(([, c]) => c === "role")),
    ).toEqual(
      expect.arrayContaining([
        ["eq", "conversation_id", CONVERSATION_ID],
        // Only a person. The AI's reply to an older text does not count.
        ["eq", "role", "human_agent"],
        ["gt", "created_at", RECEIVED_AT],
      ]),
    );
  });

  it("finishes an interrupted photo note with the fallback reply", async () => {
    db.message = {
      data: { ...(db.message.data as object), content: "[Photo or attachment]" },
      error: null,
    };
    mocks.shouldAppendAiOptOut.mockResolvedValue(true);

    await sweep(job({ purpose: "mms_fallback" }));

    expect(mocks.sendFallbackReply).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        mediaCount: 1,
        appendAiOptOut: true,
        sourceMessageId: MESSAGE_ID,
      }),
    );
    expect(mocks.processAndReply).not.toHaveBeenCalled();
    expect(
      filtersOf("tenant_sms_sends", (q) =>
        q.filters.some(([m, c]) => m === "in" && c === "idempotency_key"),
      ),
    ).toEqual(
      expect.arrayContaining([
        ["in", "idempotency_key", [`mms-fallback:${MESSAGE_ID}`]],
      ]),
    );
  });

  describe("when this text's own reply already reached the provider", () => {
    beforeEach(() => {
      db.ownSends = { data: [send()], error: null };
    });

    it("closes the job without asking the AI again when the reply is in the conversation", async () => {
      db.written = { data: [{ content: "Yes, we can help." }], error: null };

      await sweep(job());

      expectNoReplyAttempt();
      expect(mocks.addMessage).not.toHaveBeenCalled();
      expect(mocks.finishAiReplyJob).toHaveBeenCalledExactlyOnceWith(
        CLAIM,
        "done",
        "already_sent",
      );
      // Only what was written since the send was reserved can be this reply.
      expect(
        filtersOf("messages", (q) =>
          q.filters.some(([, c, v]) => c === "role" && v === "assistant"),
        ),
      ).toEqual(
        expect.arrayContaining([
          ["eq", "conversation_id", CONVERSATION_ID],
          ["eq", "channel", "sms"],
          ["gte", "created_at", "2026-12-05T10:00:07.000Z"],
        ]),
      );
    });

    it("writes a sent-but-unrecorded reply into the conversation, never sending again", async () => {
      await sweep(job());

      expectNoReplyAttempt();
      expect(mocks.retrieve).toHaveBeenCalledExactlyOnceWith(
        "telnyx-message-1",
        { maxRetries: 0, timeout: 5000 },
      );
      expect(mocks.fingerprint).toHaveBeenCalledExactlyOnceWith({
        from: "+15745550200",
        to: "+15745550100",
        text: "Yes, we can help.",
        messagingProfileId: "profile-1",
        purpose: "ai_reply",
        reviewEnrollmentId: null,
      });
      expect(mocks.addMessage).toHaveBeenCalledExactlyOnceWith(
        CONVERSATION_ID,
        BUSINESS_ID,
        "assistant",
        "Yes, we can help.",
        "sms",
      );
      expect(mocks.recordOutboundSmsUsage).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          businessId: BUSINESS_ID,
          source: "ai_reply",
          providerMessageId: "telnyx-message-1",
          idempotencyKey: "outbound:ai_reply:telnyx-message-1",
        }),
      );
      expect(mocks.finishAiReplyJob).toHaveBeenCalledExactlyOnceWith(
        CLAIM,
        "done",
        "already_sent_transcript_restored",
      );
    });

    it("still writes it down when the conversation only shows the reply to another text", async () => {
      // The AI's answer to an older text was written after this send was
      // reserved. Different words: it is not this reply.
      db.written = { data: [{ content: "Hi! How can I help?" }], error: null };

      await sweep(job());

      expect(mocks.addMessage).toHaveBeenCalledExactlyOnceWith(
        CONVERSATION_ID,
        BUSINESS_ID,
        "assistant",
        "Yes, we can help.",
        "sms",
      );
      expect(mocks.finishAiReplyJob).toHaveBeenCalledExactlyOnceWith(
        CLAIM,
        "done",
        "already_sent_transcript_restored",
      );
    });

    it.each([
      [
        "the provider returns different text",
        () => mocks.fingerprint.mockReturnValue("some-other-fingerprint"),
      ],
      [
        "the provider returns no text",
        () => mocks.retrieve.mockResolvedValue({ data: {} }),
      ],
      [
        "the provider cannot be reached",
        () => mocks.retrieve.mockRejectedValue(new Error("timeout")),
      ],
      [
        "the conversation cannot be read",
        () => (db.written = { data: null, error: { message: "x" } }),
      ],
      [
        "the send has no provider id",
        () =>
          (db.ownSends = {
            data: [send({ provider_message_id: null })],
            error: null,
          }),
      ],
    ])(
      "leaves the conversation alone when %s",
      async (_name, arrange) => {
        arrange();

        await sweep(job());

        expectNoReplyAttempt();
        expect(mocks.addMessage).not.toHaveBeenCalled();
        expect(mocks.recordOutboundSmsUsage).not.toHaveBeenCalled();
        expect(mocks.finishAiReplyJob).toHaveBeenCalledExactlyOnceWith(
          CLAIM,
          "done",
          "already_sent_transcript_unknown",
        );
      },
    );

    it("still counts a restored reply as done when its usage record fails", async () => {
      mocks.recordOutboundSmsUsage.mockRejectedValue(new Error("down"));

      await sweep(job());

      expect(mocks.addMessage).toHaveBeenCalledOnce();
      expect(mocks.finishAiReplyJob).toHaveBeenCalledExactlyOnceWith(
        CLAIM,
        "done",
        "already_sent_transcript_restored",
      );
    });

    it("wins over a newer text: the customer was told something and the conversation must show it", async () => {
      db.newerJobs = { data: [{ id: "newer-job" }], error: null };

      await sweep(job());

      expect(mocks.addMessage).toHaveBeenCalledOnce();
      expect(mocks.finishAiReplyJob).toHaveBeenCalledExactlyOnceWith(
        CLAIM,
        "done",
        "already_sent_transcript_restored",
      );
    });
  });

  describe("when this text's reply was a booking read-back", () => {
    const readBackJob = () => job({ send_keys: [READBACK_KEY] });

    it("finishes the read-back's own bookkeeping instead of asking the AI again", async () => {
      db.ownSends = {
        data: [send({ id: "send-rb", idempotency_key: READBACK_KEY })],
        error: null,
      };

      await sweep(readBackJob());

      expectNoReplyAttempt();
      expect(
        mocks.settleBookingSummaryForSendKey,
      ).toHaveBeenCalledExactlyOnceWith(BUSINESS_ID, READBACK_KEY);
      // The read-back keeps its own copy of the text.
      expect(mocks.retrieve).not.toHaveBeenCalled();
      expect(mocks.addMessage).not.toHaveBeenCalled();
      expect(mocks.finishAiReplyJob).toHaveBeenCalledExactlyOnceWith(
        CLAIM,
        "done",
        "already_sent",
      );
    });

    it("tries again later when that bookkeeping cannot be finished", async () => {
      db.ownSends = {
        data: [send({ id: "send-rb", idempotency_key: READBACK_KEY })],
        error: null,
      };
      mocks.settleBookingSummaryForSendKey.mockRejectedValue(
        new Error("booking_summary_bookkeeping_failed"),
      );

      const summary = await sweep(readBackJob());

      expect(summary).toEqual({ taken: 1, done: 0, failed: 0, waiting: 1 });
      expectNoReplyAttempt();
      expect(mocks.releaseAiReplyJob).toHaveBeenCalledExactlyOnceWith(
        CLAIM,
        "error_error",
        { retryAfterSeconds: 120 },
      );
    });

    it.each(["submitting", "uncertain"])(
      "waits while the read-back is %s at the provider",
      async (status) => {
        db.ownSends = {
          data: [
            send({
              id: "send-rb",
              idempotency_key: READBACK_KEY,
              status,
              provider_message_id: null,
            }),
          ],
          error: null,
        };

        await sweep(readBackJob());

        expectNoReplyAttempt();
        expect(mocks.releaseAiReplyJob).toHaveBeenCalledExactlyOnceWith(
          CLAIM,
          "send_unconfirmed",
          { retryAfterSeconds: 60, refundAttempt: true },
        );
      },
    );
  });

  it.each(["submitting", "uncertain"])(
    "waits, without sending or using up a try, while this text's own send is %s",
    async (status) => {
      db.ownSends = {
        data: [send({ status, provider_message_id: null })],
        error: null,
      };

      const summary = await sweep(job());

      expect(summary).toEqual({ taken: 1, done: 0, failed: 0, waiting: 1 });
      expectNoReplyAttempt();
      expect(mocks.finishAiReplyJob).not.toHaveBeenCalled();
      expect(mocks.releaseAiReplyJob).toHaveBeenCalledExactlyOnceWith(
        CLAIM,
        "send_unconfirmed",
        { retryAfterSeconds: 60, refundAttempt: true },
      );
    },
  );

  it("gives up, without a second request to the provider, when this text's own send was refused", async () => {
    db.ownSends = {
      data: [
        send({
          status: "not_sent",
          provider_message_id: null,
          failure_reason: "sms_provider_rejected",
        }),
      ],
      error: null,
    };

    const summary = await sweep(job());

    expect(summary).toEqual({ taken: 1, done: 0, failed: 1, waiting: 0 });
    expectNoReplyAttempt();
    expect(mocks.finishAiReplyJob).toHaveBeenCalledExactlyOnceWith(
      CLAIM,
      "failed",
      "sms_provider_rejected",
    );
  });

  describe("a quick second text (the reply to an OLDER text does not answer this one)", () => {
    // "Hi" at t0, the real question (this job) at t0+6s. The reply to "Hi"
    // went out at t0+7s, written before the question existed. A restart then
    // killed the question's reply.
    const replyToOlderText = (overrides: Record<string, unknown> = {}) =>
      send({
        id: "send-older",
        idempotency_key: `ai-reply:${OLDER_MESSAGE_ID}`,
        ...overrides,
      });

    it("still answers the question", async () => {
      db.sendsSince = { data: [replyToOlderText()], error: null };
      // The AI's "Hi" reply is in the conversation, newer than the question.
      db.written = { data: [{ content: "Hi! How can I help?" }], error: null };

      const summary = await sweep(job());

      expect(summary).toEqual({ taken: 1, done: 1, failed: 0, waiting: 0 });
      expect(mocks.processAndReply).toHaveBeenCalledOnce();
      expect(mocks.finishAiReplyJob).toHaveBeenCalledExactlyOnceWith(
        CLAIM,
        "done",
        "sent",
      );
      // Which text the other send answers is decided by when that text arrived.
      expect(filtersOf("messages", (q) => q.filters.some(([m]) => m === "in")))
        .toEqual(
          expect.arrayContaining([
            ["eq", "conversation_id", CONVERSATION_ID],
            ["in", "id", [OLDER_MESSAGE_ID]],
            ["gt", "created_at", RECEIVED_AT],
          ]),
        );
    });

    it.each(["submitting", "uncertain", "not_sent"])(
      "is not held up or failed by the older text's %s send",
      async (status) => {
        db.sendsSince = {
          data: [
            replyToOlderText({
              status,
              provider_message_id: null,
              failure_reason: "sms_provider_rejected",
            }),
          ],
          error: null,
        };

        await sweep(job());

        expect(mocks.processAndReply).toHaveBeenCalledOnce();
        expect(mocks.releaseAiReplyJob).not.toHaveBeenCalled();
        expect(mocks.finishAiReplyJob).toHaveBeenCalledExactlyOnceWith(
          CLAIM,
          "done",
          "sent",
        );
      },
    );

    it("still answers when the older text's reply was a booking read-back", async () => {
      db.sendsSince = {
        data: [send({ id: "send-rb", idempotency_key: READBACK_KEY })],
        error: null,
      };
      // The older text's worker wrote the read-back's key on its own job.
      db.readBackNotedByAny = {
        data: [{ send_keys: [READBACK_KEY] }],
        error: null,
      };

      await sweep(job());

      expect(mocks.processAndReply).toHaveBeenCalledOnce();
      expect(mocks.settleBookingSummaryForSendKey).not.toHaveBeenCalled();
      expect(
        filtersOf("ai_reply_jobs", (q) =>
          q.filters.some(([m]) => m === "overlaps"),
        ),
      ).toEqual(
        expect.arrayContaining([
          ["eq", "business_id", BUSINESS_ID],
          ["eq", "conversation_id", CONVERSATION_ID],
          ["neq", "id", JOB_ID],
          ["overlaps", "send_keys", [READBACK_KEY]],
        ]),
      );
    });
  });

  describe("when something newer covers this text", () => {
    it("closes an older text as superseded while a newer text's reply is on its way or settled, without asking the AI", async () => {
      db.newerJobs = { data: [{ id: "newer-job" }], error: null };

      const summary = await sweep(job());

      expect(summary).toEqual({ taken: 1, done: 1, failed: 0, waiting: 0 });
      expectNoReplyAttempt();
      expect(mocks.finishAiReplyJob).toHaveBeenCalledExactlyOnceWith(
        CLAIM,
        "done",
        "superseded",
      );
    });

    it("does not report a false failure when its own refused send is covered by a newer text", async () => {
      db.ownSends = {
        data: [send({ status: "not_sent", provider_message_id: null })],
        error: null,
      };
      db.newerJobs = { data: [{ id: "newer-job" }], error: null };

      await sweep(job());

      expect(mocks.finishAiReplyJob).toHaveBeenCalledExactlyOnceWith(
        CLAIM,
        "done",
        "superseded",
      );
    });

    it("closes the job when the reply to a newer text went out", async () => {
      db.sendsSince = {
        data: [
          send({
            id: "send-newer",
            idempotency_key: `ai-reply:${NEWER_MESSAGE_ID}`,
          }),
        ],
        error: null,
      };
      db.newerSources = { data: [{ id: NEWER_MESSAGE_ID }], error: null };

      await sweep(job());

      expectNoReplyAttempt();
      expect(mocks.finishAiReplyJob).toHaveBeenCalledExactlyOnceWith(
        CLAIM,
        "done",
        "superseded",
      );
    });

    it("waits while the reply to a newer text has no known result", async () => {
      db.sendsSince = {
        data: [
          send({
            id: "send-newer",
            idempotency_key: `mms-fallback:${NEWER_MESSAGE_ID}`,
            status: "uncertain",
            provider_message_id: null,
          }),
        ],
        error: null,
      };
      db.newerSources = { data: [{ id: NEWER_MESSAGE_ID }], error: null };

      await sweep(job());

      expectNoReplyAttempt();
      expect(mocks.releaseAiReplyJob).toHaveBeenCalledExactlyOnceWith(
        CLAIM,
        "send_unconfirmed",
        { retryAfterSeconds: 60, refundAttempt: true },
      );
    });

    it("answers when the reply to a newer text was refused (nobody was told anything)", async () => {
      db.sendsSince = {
        data: [
          send({
            id: "send-newer",
            idempotency_key: `ai-reply:${NEWER_MESSAGE_ID}`,
            status: "not_sent",
            provider_message_id: null,
            failure_reason: "sms_provider_rejected",
          }),
        ],
        error: null,
      };
      db.newerSources = { data: [{ id: NEWER_MESSAGE_ID }], error: null };

      await sweep(job());

      expect(mocks.processAndReply).toHaveBeenCalledOnce();
      expect(mocks.finishAiReplyJob).toHaveBeenCalledExactlyOnceWith(
        CLAIM,
        "done",
        "sent",
      );
    });

    it("closes the job when a newer text's booking read-back went out", async () => {
      db.sendsSince = {
        data: [send({ id: "send-rb", idempotency_key: READBACK_KEY })],
        error: null,
      };
      db.readBackNotedByAny = {
        data: [{ send_keys: [READBACK_KEY] }],
        error: null,
      };
      db.readBackNotedByNewer = {
        data: [{ send_keys: [READBACK_KEY] }],
        error: null,
      };

      await sweep(job());

      expectNoReplyAttempt();
      expect(mocks.finishAiReplyJob).toHaveBeenCalledExactlyOnceWith(
        CLAIM,
        "done",
        "superseded",
      );
      expect(
        filtersOf(
          "ai_reply_jobs",
          (q) =>
            q.filters.some(([m]) => m === "overlaps") &&
            q.filters.some(([m]) => m === "gt"),
        ),
      ).toEqual(
        expect.arrayContaining([["gt", "source_created_at", RECEIVED_AT]]),
      );
    });

    it("does not answer a text a person at the business has since replied to", async () => {
      db.person = { data: { id: "human-message-1" }, error: null };

      await sweep(job());

      expectNoReplyAttempt();
      expect(mocks.finishAiReplyJob).toHaveBeenCalledExactlyOnceWith(
        CLAIM,
        "done",
        "superseded",
      );
    });
  });

  describe("a send in the conversation that cannot be tied to any text", () => {
    // Treated like this text's own, because a second text for the same
    // inbound message is the worse mistake.
    it.each([
      ["a booking read-back no job wrote down", READBACK_KEY],
      ["a send with a key of an unknown shape", "something-else:1"],
      ["this text's key under the other purpose", `mms-fallback:${MESSAGE_ID}`],
    ])("never sends again after %s was accepted", async (_name, key) => {
      db.sendsSince = {
        data: [send({ id: "send-x", idempotency_key: key })],
        error: null,
      };

      await sweep(job());

      expectNoReplyAttempt();
      expect(mocks.finishAiReplyJob).toHaveBeenCalledExactlyOnceWith(
        CLAIM,
        "done",
        "already_sent",
      );
      // Finishing a read-back's bookkeeping is right whoever sent it.
      expect(
        mocks.settleBookingSummaryForSendKey,
      ).toHaveBeenCalledExactlyOnceWith(BUSINESS_ID, key);
    });

    it("waits while such a send has no known result", async () => {
      db.sendsSince = {
        data: [
          send({
            id: "send-rb",
            idempotency_key: READBACK_KEY,
            status: "uncertain",
            provider_message_id: null,
          }),
        ],
        error: null,
      };

      await sweep(job());

      expectNoReplyAttempt();
      expect(mocks.releaseAiReplyJob).toHaveBeenCalledExactlyOnceWith(
        CLAIM,
        "send_unconfirmed",
        { retryAfterSeconds: 60, refundAttempt: true },
      );
    });

    it("answers when such a send was refused: nothing reached the customer", async () => {
      db.sendsSince = {
        data: [
          send({
            id: "send-rb",
            idempotency_key: READBACK_KEY,
            status: "not_sent",
            provider_message_id: null,
          }),
        ],
        error: null,
      };

      await sweep(job());

      expect(mocks.processAndReply).toHaveBeenCalledOnce();
      expect(mocks.finishAiReplyJob).toHaveBeenCalledExactlyOnceWith(
        CLAIM,
        "done",
        "sent",
      );
    });

    it("does not count this text's own sends twice", async () => {
      const own = send({ status: "not_sent", provider_message_id: null });
      db.ownSends = { data: [own], error: null };
      db.sendsSince = { data: [own], error: null };

      await sweep(job());

      expect(mocks.finishAiReplyJob).toHaveBeenCalledExactlyOnceWith(
        CLAIM,
        "failed",
        "send_not_possible",
      );
      // Nothing else to attribute, so no further lookups.
      expect(
        queries.filter(
          (q) =>
            q.table === "messages" && q.filters.some(([m]) => m === "in"),
        ),
      ).toHaveLength(0);
    });
  });

  describe("the last look before a late reply is sent", () => {
    it("writes down the send key, then checks once more that the reply is still owed", async () => {
      const sent = replyThatReachesTheSend();

      await sweep(job());

      expect(mocks.noteAiReplyJobSendKey).toHaveBeenCalledExactlyOnceWith(
        CLAIM,
        OWN_KEY,
      );
      expect(sent).toHaveBeenCalledOnce();
      // Everything was looked up twice: before the AI and before the send.
      expect(queries.filter((q) => q.table === "ai_reply_jobs")).toHaveLength(2);
      expect(
        queries.filter((q) => q.table === "tenant_sms_sends"),
      ).toHaveLength(4);
      expect(mocks.finishAiReplyJob).toHaveBeenCalledExactlyOnceWith(
        CLAIM,
        "done",
        "sent",
      );
    });

    it("does not send when the customer texted again while the AI was writing", async () => {
      // Text A is being finished late. Text B arrives and its own reply is
      // under way; without this check A and B would each send a reply written
      // from the same conversation.
      const sent = replyThatReachesTheSend(OWN_KEY, () => {
        db.newerJobs = { data: [{ id: "newer-job" }], error: null };
      });

      const summary = await sweep(job());

      expect(sent).not.toHaveBeenCalled();
      expect(summary).toEqual({ taken: 1, done: 1, failed: 0, waiting: 0 });
      expect(mocks.finishAiReplyJob).toHaveBeenCalledExactlyOnceWith(
        CLAIM,
        "done",
        "superseded",
      );
      // A deliberate stop is not logged as a failure.
      expect(console.error).not.toHaveBeenCalledWith(
        "[messaging:ai-reply-jobs] Late reply attempt failed:",
        expect.anything(),
        expect.anything(),
      );
    });

    it("does not send when a person replied while the AI was writing", async () => {
      const sent = replyThatReachesTheSend(OWN_KEY, () => {
        db.person = { data: { id: "human-message-1" }, error: null };
      });

      await sweep(job());

      expect(sent).not.toHaveBeenCalled();
      expect(mocks.finishAiReplyJob).toHaveBeenCalledExactlyOnceWith(
        CLAIM,
        "done",
        "superseded",
      );
    });

    it("does not send when another worker's send for this text has appeared", async () => {
      const sent = replyThatReachesTheSend(OWN_KEY, () => {
        db.sendsSince = {
          data: [
            send({
              id: "send-rb",
              idempotency_key: READBACK_KEY,
              status: "submitting",
              provider_message_id: null,
            }),
          ],
          error: null,
        };
      });

      const summary = await sweep(job());

      expect(sent).not.toHaveBeenCalled();
      expect(summary).toEqual({ taken: 1, done: 0, failed: 0, waiting: 1 });
      expect(mocks.releaseAiReplyJob).toHaveBeenCalledExactlyOnceWith(
        CLAIM,
        "send_unconfirmed",
        { retryAfterSeconds: 60, refundAttempt: true },
      );
    });

    it("does not send on a guess when the last look fails", async () => {
      const sent = replyThatReachesTheSend(OWN_KEY, () => {
        db.newerJobs = { data: null, error: { message: "x" } };
      });

      await sweep(job());

      expect(sent).not.toHaveBeenCalled();
      expect(mocks.releaseAiReplyJob).toHaveBeenCalledExactlyOnceWith(
        CLAIM,
        "error_error",
        { retryAfterSeconds: 120 },
      );
    });
  });

  describe("when the worker no longer owns the job", () => {
    it("stops before sending when the database says the job was taken over, and records nothing", async () => {
      mocks.noteAiReplyJobSendKey.mockResolvedValue(false);
      const sent = replyThatReachesTheSend();

      const summary = await sweep(job());

      expect(sent).not.toHaveBeenCalled();
      expect(summary).toEqual({ taken: 1, done: 0, failed: 0, waiting: 1 });
      // The result belongs to the worker that has the job now.
      expect(mocks.finishAiReplyJob).not.toHaveBeenCalled();
      expect(mocks.releaseAiReplyJob).not.toHaveBeenCalled();
    });

    it("stops before sending once a sign of life is refused, and stops reporting in", async () => {
      vi.useFakeTimers();
      let reachSend!: () => void;
      const sent = vi.fn();
      mocks.processAndReply.mockImplementation(
        async (context: PersistedInboundContext) => {
          await new Promise<void>((resolve) => (reachSend = resolve));
          await context.beforeSend?.(OWN_KEY);
          sent();
          return "sent";
        },
      );
      mocks.heartbeatAiReplyJob.mockResolvedValue(false);
      mocks.claimDueAiReplyJobs.mockResolvedValueOnce([job()]);

      const running = sweepAiReplyJobs();
      await vi.advanceTimersByTimeAsync(AI_REPLY_JOB_HEARTBEAT_MS);
      expect(mocks.heartbeatAiReplyJob).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(AI_REPLY_JOB_HEARTBEAT_MS * 3);
      expect(mocks.heartbeatAiReplyJob).toHaveBeenCalledOnce();

      reachSend();
      await expect(running).resolves.toEqual({
        taken: 1,
        done: 0,
        failed: 0,
        waiting: 1,
      });
      expect(sent).not.toHaveBeenCalled();
      // It already knows; the database is not asked again.
      expect(mocks.noteAiReplyJobSendKey).not.toHaveBeenCalled();
      expect(mocks.finishAiReplyJob).not.toHaveBeenCalled();
      expect(mocks.releaseAiReplyJob).not.toHaveBeenCalled();
    });

    it("goes on when ownership cannot be checked: the send key still allows one text only", async () => {
      mocks.noteAiReplyJobSendKey.mockRejectedValue(new Error("down"));
      const sent = replyThatReachesTheSend();

      await sweep(job());

      expect(sent).toHaveBeenCalledOnce();
      expect(console.warn).toHaveBeenCalledWith(
        "[messaging:ai-reply-jobs] Could not confirm a job before sending; continuing",
        { jobId: JOB_ID },
      );
      expect(mocks.finishAiReplyJob).toHaveBeenCalledExactlyOnceWith(
        CLAIM,
        "done",
        "sent",
      );
    });
  });

  it.each([
    [
      "the review-texting handoff is in progress",
      () => mocks.handoffPaused.mockResolvedValue(true),
      "handoff_paused",
    ],
    [
      "the plan, AI mode or account no longer allows it",
      () => mocks.canStillSendAutomatedReply.mockResolvedValue(false),
      "no_longer_allowed",
    ],
    [
      "the customer has opted out",
      () => {
        db.suppression = { data: { destination: "+15745550100" }, error: null };
      },
      "recipient_opted_out",
    ],
  ])("does not reply late when %s", async (_name, arrange, code) => {
    arrange();

    await sweep(job());

    expectNoReplyAttempt();
    expect(mocks.finishAiReplyJob).toHaveBeenCalledExactlyOnceWith(
      CLAIM,
      "done",
      code,
    );
  });

  it("checks the opt-out list for this business and this customer's number", async () => {
    await sweep(job());

    expect(
      queries.find((q) => q.table === "tenant_sms_suppressions")?.filters,
    ).toEqual(
      expect.arrayContaining([
        ["eq", "business_id", BUSINESS_ID],
        ["eq", "destination", "+15745550100"],
      ]),
    );
  });

  it.each([
    ["the inbound message", () => (db.message = { data: null, error: null })],
    ["the conversation", () => (db.conversation = { data: null, error: null })],
  ])("closes the job when %s no longer exists", async (_name, arrange) => {
    arrange();

    await sweep(job());

    expectNoReplyAttempt();
    expect(mocks.finishAiReplyJob).toHaveBeenCalledExactlyOnceWith(
      CLAIM,
      "done",
      "source_missing",
    );
  });

  it.each([
    [
      "the message belongs to another business",
      () =>
        (db.message = {
          data: { ...(db.message.data as object), business_id: "other" },
          error: null,
        }),
      "source_mismatch",
    ],
    [
      "the message is not a customer text",
      () =>
        (db.message = {
          data: { ...(db.message.data as object), role: "assistant" },
          error: null,
        }),
      "source_mismatch",
    ],
    [
      "the conversation belongs to another business",
      () =>
        (db.conversation = {
          data: { ...CONVERSATION, business_id: "other" },
          error: null,
        }),
      "source_mismatch",
    ],
    [
      "the contact has no usable number",
      () =>
        (db.contact = {
          data: { ...CONTACT, phone_number: null },
          error: null,
        }),
      "contact_unavailable",
    ],
    [
      "the contact belongs to another business",
      () =>
        (db.contact = {
          data: { ...CONTACT, business_id: "other" },
          error: null,
        }),
      "contact_unavailable",
    ],
  ])("refuses to reply when %s", async (_name, arrange, code) => {
    arrange();

    await sweep(job());

    expectNoReplyAttempt();
    expect(mocks.finishAiReplyJob).toHaveBeenCalledExactlyOnceWith(
      CLAIM,
      "failed",
      code,
    );
  });

  it.each([
    ["message", () => (db.message = { data: null, error: { message: "x" } })],
    ["own sends", () => (db.ownSends = { data: null, error: { message: "x" } })],
    [
      "sends since the text",
      () => (db.sendsSince = { data: null, error: { message: "x" } }),
    ],
    [
      "newer text",
      () => (db.newerJobs = { data: null, error: { message: "x" } }),
    ],
    [
      "reply by a person",
      () => (db.person = { data: null, error: { message: "x" } }),
    ],
    [
      "other send's source text",
      () => {
        db.sendsSince = {
          data: [
            send({ id: "s2", idempotency_key: `ai-reply:${OLDER_MESSAGE_ID}` }),
          ],
          error: null,
        };
        db.newerSources = { data: null, error: { message: "x" } };
      },
    ],
    [
      "read-back owner",
      () => {
        db.sendsSince = {
          data: [send({ id: "s2", idempotency_key: READBACK_KEY })],
          error: null,
        };
        db.readBackNotedByAny = { data: null, error: { message: "x" } };
      },
    ],
    [
      "newer read-back owner",
      () => {
        db.sendsSince = {
          data: [send({ id: "s2", idempotency_key: READBACK_KEY })],
          error: null,
        };
        db.readBackNotedByNewer = { data: null, error: { message: "x" } };
      },
    ],
    [
      "conversation",
      () => (db.conversation = { data: null, error: { message: "x" } }),
    ],
    ["contact", () => (db.contact = { data: null, error: { message: "x" } })],
    [
      "opt-out",
      () => (db.suppression = { data: null, error: { message: "x" } }),
    ],
    [
      "handoff state",
      () => mocks.handoffPaused.mockRejectedValue(new Error("unavailable")),
    ],
    [
      "plan and takeover state",
      () =>
        mocks.canStillSendAutomatedReply.mockRejectedValue(
          new Error("unavailable"),
        ),
    ],
  ])(
    "does not guess when the %s lookup fails: no reply now, another try later",
    async (_name, arrange) => {
      arrange();

      const summary = await sweep(job());

      expect(summary).toEqual({ taken: 1, done: 0, failed: 0, waiting: 1 });
      expectNoReplyAttempt();
      expect(mocks.finishAiReplyJob).not.toHaveBeenCalled();
      expect(mocks.releaseAiReplyJob).toHaveBeenCalledExactlyOnceWith(
        CLAIM,
        "error_error",
        { retryAfterSeconds: 120 },
      );
    },
  );

  it("hands the job back for another try when the late reply throws", async () => {
    mocks.processAndReply.mockRejectedValue(new Error("model unavailable"));

    await sweep(job());

    expect(mocks.releaseAiReplyJob).toHaveBeenCalledExactlyOnceWith(
      CLAIM,
      "error_error",
      { retryAfterSeconds: 120 },
    );
    expect(console.error).toHaveBeenCalledWith(
      "[messaging:ai-reply-jobs] Late reply attempt failed:",
      { jobId: JOB_ID, businessId: BUSINESS_ID, attempt: 2 },
      expect.any(Error),
    );
  });

  it.each([
    [
      "waits for an earlier read-back's result",
      new AutomatedReplyHalted("defer", "send_unconfirmed"),
      () =>
        expect(mocks.releaseAiReplyJob).toHaveBeenCalledExactlyOnceWith(
          CLAIM,
          "send_unconfirmed",
          { retryAfterSeconds: 60, refundAttempt: true },
        ),
    ],
    [
      "gives up on a read-back the provider refused",
      new AutomatedReplyHalted("failed", "booking_summary_not_sent"),
      () =>
        expect(mocks.finishAiReplyJob).toHaveBeenCalledExactlyOnceWith(
          CLAIM,
          "failed",
          "booking_summary_not_sent",
        ),
    ],
  ])("%s when the reply stops itself", async (_name, stop, expectation) => {
    mocks.processAndReply.mockRejectedValue(stop);

    await sweep(job());

    expectation();
  });

  it("records the outcome the reply reported when it deliberately sent nothing", async () => {
    mocks.processAndReply.mockResolvedValue("blocked_usage");

    await sweep(job());

    expect(mocks.finishAiReplyJob).toHaveBeenCalledExactlyOnceWith(
      CLAIM,
      "done",
      "blocked_usage",
    );
  });

  it("takes jobs one at a time, oldest first, until none is due", async () => {
    const second = job({
      id: "00000000-0000-4000-8000-0000000000cc",
      claim_token: "00000000-0000-4000-8000-0000000000dd",
    });
    const order: string[] = [];
    mocks.processAndReply.mockImplementation(async () => {
      order.push(`reply:${mocks.claimDueAiReplyJobs.mock.calls.length}`);
      return "sent";
    });

    const summary = await sweep(job(), second);

    expect(summary).toEqual({ taken: 2, done: 2, failed: 0, waiting: 0 });
    // The second job was only claimed after the first reply had finished.
    expect(order).toEqual(["reply:1", "reply:2"]);
    expect(mocks.claimDueAiReplyJobs).toHaveBeenCalledTimes(3);
    expect(mocks.claimDueAiReplyJobs).toHaveBeenCalledWith(1);
    expect(mocks.finishAiReplyJob).toHaveBeenNthCalledWith(
      2,
      { jobId: second.id, claimToken: second.claim_token },
      "done",
      "sent",
    );
  });

  it("stops after ten jobs in one sweep", async () => {
    mocks.claimDueAiReplyJobs.mockResolvedValue([job()]);

    const summary = await sweepAiReplyJobs();

    expect(summary.taken).toBe(10);
    expect(mocks.claimDueAiReplyJobs).toHaveBeenCalledTimes(10);
  });

  it("runs one sweep at a time: a second caller joins the running one", async () => {
    let release!: (value: string) => void;
    mocks.processAndReply.mockImplementation(
      () => new Promise<string>((resolve) => (release = resolve)),
    );
    mocks.claimDueAiReplyJobs.mockResolvedValueOnce([job()]);

    const first = sweepAiReplyJobs();
    const second = sweepAiReplyJobs();
    expect(second).toBe(first);
    await vi.waitFor(() => expect(mocks.processAndReply).toHaveBeenCalledOnce());
    release("sent");

    await expect(first).resolves.toMatchObject({ taken: 1, done: 1 });
    expect(mocks.claimDueAiReplyJobs).toHaveBeenCalledTimes(2);

    // Once it has finished, the next call starts a fresh sweep.
    await sweepAiReplyJobs();
    expect(mocks.claimDueAiReplyJobs).toHaveBeenCalledTimes(3);
  });

  it("rejects, and can run again, when jobs cannot be claimed", async () => {
    mocks.claimDueAiReplyJobs.mockRejectedValueOnce(
      new Error("ai_reply_job_claim_failed"),
    );
    await expect(sweepAiReplyJobs()).rejects.toThrow(
      "ai_reply_job_claim_failed",
    );
    await expect(sweepAiReplyJobs()).resolves.toMatchObject({ taken: 0 });
  });

  it("survives a job result that cannot be written", async () => {
    mocks.finishAiReplyJob.mockRejectedValue(new Error("down"));

    await expect(sweep(job())).resolves.toMatchObject({ taken: 1, done: 1 });
    expect(console.error).toHaveBeenCalledWith(
      "[messaging:ai-reply-jobs] Could not record a job result",
      { jobId: JOB_ID, result: "done", code: "sent" },
    );
  });

  it("reports in every 30 seconds while a reply is being written, and stops afterwards", async () => {
    vi.useFakeTimers();
    let release!: (value: string) => void;
    mocks.processAndReply.mockImplementation(
      () => new Promise<string>((resolve) => (release = resolve)),
    );
    mocks.claimDueAiReplyJobs.mockResolvedValueOnce([job()]);

    const running = sweepAiReplyJobs();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.heartbeatAiReplyJob).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(AI_REPLY_JOB_HEARTBEAT_MS);
    expect(mocks.heartbeatAiReplyJob).toHaveBeenCalledExactlyOnceWith(CLAIM);
    // A failed report must not disturb the reply.
    mocks.heartbeatAiReplyJob.mockRejectedValueOnce(new Error("down"));
    await vi.advanceTimersByTimeAsync(AI_REPLY_JOB_HEARTBEAT_MS);
    expect(mocks.heartbeatAiReplyJob).toHaveBeenCalledTimes(2);

    release("sent");
    await running;
    await vi.advanceTimersByTimeAsync(AI_REPLY_JOB_HEARTBEAT_MS * 3);
    expect(mocks.heartbeatAiReplyJob).toHaveBeenCalledTimes(2);
    expect(mocks.finishAiReplyJob).toHaveBeenCalledExactlyOnceWith(
      CLAIM,
      "done",
      "sent",
    );
  });
});

describe("telling staff about texts left unanswered", () => {
  const FAILED_ID = "00000000-0000-4000-8000-0000000000f1";
  const EXPIRED_ID = "00000000-0000-4000-8000-0000000000f2";
  const OTHER_ID = "00000000-0000-4000-8000-0000000000f3";

  it("sends one report per sweep, with job ids and reason codes only", async () => {
    mocks.takeUnreportedAiReplyJobFailures.mockResolvedValue([
      { id: FAILED_ID, status: "failed", reason: "attempts_exhausted" },
      { id: EXPIRED_ID, status: "expired", reason: "send_unconfirmed" },
      { id: OTHER_ID, status: "failed", reason: "attempts_exhausted" },
    ]);

    // Nothing was due: the jobs were closed by the database or by the reply
    // that ran when the text arrived. They are still reported.
    await sweepAiReplyJobs();

    expect(mocks.takeUnreportedAiReplyJobFailures).toHaveBeenCalledExactlyOnceWith(
      20,
    );
    expect(mocks.reportServerError).toHaveBeenCalledOnce();
    const [error, context] = mocks.reportServerError.mock.calls[0];
    expect(context).toEqual({ source: "ai-reply-jobs", kind: "unhandled" });
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("AiRepliesNotSent");
    expect(error.message).toBe(
      "Customers texted a business and got no automated reply. The jobs named here ended as failed or expired in the ai_reply_jobs table. " +
        "failed=2 expired=1. Reasons: attempts_exhausted x2, send_unconfirmed x1. " +
        `Jobs: ${FAILED_ID} ${EXPIRED_ID} ${OTHER_ID}`,
    );
    expect(console.error).toHaveBeenCalledWith(
      "[messaging:ai-reply-jobs] Texts were left without an automated reply",
      {
        failed: 2,
        expired: 1,
        reasons: "attempts_exhausted x2, send_unconfirmed x1",
        jobIds: [FAILED_ID, EXPIRED_ID, OTHER_ID],
      },
    );
  });

  it("opens every report with the same 120 characters, so repeats within the hour are one email", async () => {
    mocks.takeUnreportedAiReplyJobFailures
      .mockResolvedValueOnce([
        { id: FAILED_ID, status: "failed", reason: "sms_provider_rejected" },
      ])
      .mockResolvedValueOnce([
        { id: EXPIRED_ID, status: "expired", reason: "expired" },
      ]);

    await sweepAiReplyJobs();
    await sweepAiReplyJobs();

    const [first, second] = mocks.reportServerError.mock.calls.map(
      ([error]) => error.message as string,
    );
    expect(first).not.toBe(second);
    expect(first.slice(0, 120)).toBe(second.slice(0, 120));
    // Nothing in the opening is a count, a code or an id.
    expect(first.slice(0, 120)).not.toMatch(/\d|=/);
  });

  it("reports after the sweep's own work, including a job this sweep just failed", async () => {
    db.ownSends = {
      data: [send({ status: "not_sent", provider_message_id: null })],
      error: null,
    };
    const order: string[] = [];
    mocks.finishAiReplyJob.mockImplementation(async () => {
      order.push("job closed");
      return true;
    });
    mocks.takeUnreportedAiReplyJobFailures.mockImplementation(async () => {
      order.push("failures collected");
      return [{ id: JOB_ID, status: "failed", reason: "send_not_possible" }];
    });

    await sweep(job());

    expect(order).toEqual(["job closed", "failures collected"]);
    expect(mocks.reportServerError).toHaveBeenCalledOnce();
  });

  it("sends nothing when no text was left unanswered", async () => {
    await sweep(job());

    expect(mocks.takeUnreportedAiReplyJobFailures).toHaveBeenCalledOnce();
    expect(mocks.reportServerError).not.toHaveBeenCalled();
  });

  it("never lets the report break a sweep", async () => {
    mocks.takeUnreportedAiReplyJobFailures.mockRejectedValue(new Error("down"));
    await expect(sweep(job())).resolves.toEqual({
      taken: 1,
      done: 1,
      failed: 0,
      waiting: 0,
    });
    expect(mocks.reportServerError).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledWith(
      "[messaging:ai-reply-jobs] Could not check for texts left unanswered",
    );

    mocks.takeUnreportedAiReplyJobFailures.mockResolvedValue([
      { id: FAILED_ID, status: "failed", reason: "attempts_exhausted" },
    ]);
    mocks.reportServerError.mockImplementation(() => {
      throw new Error("mail down");
    });
    await expect(sweepAiReplyJobs()).resolves.toMatchObject({ taken: 0 });
  });
});

describe("dispatchAutomatedReply", () => {
  const context = {
    businessId: BUSINESS_ID,
    sourceMessageId: MESSAGE_ID,
  } as unknown as PersistedInboundContext;
  const tracked = { ...context, beforeSend: expect.any(Function) };

  it("starts the job, replies, and closes the job", async () => {
    dispatchAutomatedReply(context, "ai_reply", JOB_ID);
    await vi.waitFor(() => expect(mocks.finishAiReplyJob).toHaveBeenCalled());

    expect(mocks.startAiReplyJob).toHaveBeenCalledExactlyOnceWith(JOB_ID);
    expect(mocks.processAndReply).toHaveBeenCalledExactlyOnceWith(tracked);
    expect(mocks.finishAiReplyJob).toHaveBeenCalledExactlyOnceWith(
      CLAIM,
      "done",
      "sent",
    );
    // The immediate path never re-reads history: the webhook just checked it.
    expect(mocks.from).not.toHaveBeenCalled();
  });

  it("uses the fallback reply for a photo-only text", async () => {
    dispatchAutomatedReply(context, "mms_fallback", JOB_ID);
    await vi.waitFor(() => expect(mocks.finishAiReplyJob).toHaveBeenCalled());

    expect(mocks.sendFallbackReply).toHaveBeenCalledExactlyOnceWith(tracked);
    expect(mocks.processAndReply).not.toHaveBeenCalled();
  });

  it("confirms it still owns the job just before sending, without re-reading the conversation", async () => {
    const sent = replyThatReachesTheSend(READBACK_KEY);

    dispatchAutomatedReply(context, "ai_reply", JOB_ID);
    await vi.waitFor(() => expect(mocks.finishAiReplyJob).toHaveBeenCalled());

    expect(mocks.noteAiReplyJobSendKey).toHaveBeenCalledExactlyOnceWith(
      CLAIM,
      READBACK_KEY,
    );
    expect(sent).toHaveBeenCalledOnce();
    // A text that has just arrived is answered as it always was: the checks
    // for newer texts apply to late attempts only.
    expect(mocks.from).not.toHaveBeenCalled();
  });

  it("does not send, and records nothing, when the job was taken over meanwhile", async () => {
    mocks.noteAiReplyJobSendKey.mockResolvedValue(false);
    const sent = replyThatReachesTheSend();

    dispatchAutomatedReply(context, "ai_reply", JOB_ID);
    await vi.waitFor(() =>
      expect(mocks.noteAiReplyJobSendKey).toHaveBeenCalled(),
    );
    await flush();

    expect(sent).not.toHaveBeenCalled();
    expect(mocks.finishAiReplyJob).not.toHaveBeenCalled();
    expect(mocks.releaseAiReplyJob).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
  });

  it("does not reply when the job is already owned or closed", async () => {
    mocks.startAiReplyJob.mockResolvedValue(null);

    dispatchAutomatedReply(context, "ai_reply", JOB_ID);
    await vi.waitFor(() => expect(mocks.startAiReplyJob).toHaveBeenCalled());
    await flush();

    expectNoReplyAttempt();
    expect(mocks.finishAiReplyJob).not.toHaveBeenCalled();
  });

  describe("when the job cannot be started (a database hiccup)", () => {
    it("replies right away all the same, then closes the job once the database answers", async () => {
      mocks.startAiReplyJob
        .mockRejectedValueOnce(new Error("down"))
        .mockResolvedValueOnce(CLAIM);

      dispatchAutomatedReply(context, "ai_reply", JOB_ID);
      await vi.waitFor(() => expect(mocks.finishAiReplyJob).toHaveBeenCalled());

      // Exactly the reply the webhook would send with no job at all.
      expect(mocks.processAndReply).toHaveBeenCalledExactlyOnceWith(context);
      expect(mocks.startAiReplyJob).toHaveBeenCalledTimes(2);
      expect(mocks.finishAiReplyJob).toHaveBeenCalledExactlyOnceWith(
        CLAIM,
        "done",
        "sent",
      );
      expect(console.error).toHaveBeenCalledWith(
        "[messaging:ai-reply-jobs] Could not start tracking a reply; replying now without it",
        { jobId: JOB_ID },
      );
    });

    it("replies right away and leaves the job to the sweeper when the database stays down", async () => {
      mocks.startAiReplyJob.mockRejectedValue(new Error("down"));

      dispatchAutomatedReply(context, "mms_fallback", JOB_ID);
      await vi.waitFor(() =>
        expect(mocks.startAiReplyJob).toHaveBeenCalledTimes(2),
      );
      await flush();

      expect(mocks.sendFallbackReply).toHaveBeenCalledExactlyOnceWith(context);
      expect(mocks.finishAiReplyJob).not.toHaveBeenCalled();
      expect(mocks.releaseAiReplyJob).not.toHaveBeenCalled();
    });

    it("leaves the job alone when the sweeper has picked it up in the meantime", async () => {
      mocks.startAiReplyJob
        .mockRejectedValueOnce(new Error("down"))
        .mockResolvedValueOnce(null);

      dispatchAutomatedReply(context, "ai_reply", JOB_ID);
      await vi.waitFor(() =>
        expect(mocks.startAiReplyJob).toHaveBeenCalledTimes(2),
      );
      await flush();

      expect(mocks.processAndReply).toHaveBeenCalledOnce();
      expect(mocks.finishAiReplyJob).not.toHaveBeenCalled();
      expect(mocks.releaseAiReplyJob).not.toHaveBeenCalled();
    });

    it("hands a reply that failed back to the sweeper", async () => {
      const failure = new Error("model unavailable");
      mocks.processAndReply.mockRejectedValue(failure);
      mocks.startAiReplyJob
        .mockRejectedValueOnce(new Error("down"))
        .mockResolvedValueOnce(CLAIM);

      dispatchAutomatedReply(context, "ai_reply", JOB_ID);
      await vi.waitFor(() =>
        expect(mocks.releaseAiReplyJob).toHaveBeenCalled(),
      );

      expect(mocks.releaseAiReplyJob).toHaveBeenCalledExactlyOnceWith(
        CLAIM,
        "error_error",
        { retryAfterSeconds: 120 },
      );
      expect(console.error).toHaveBeenCalledWith(
        "[messaging:webhook] AI reply processing failed:",
        failure,
      );
    });
  });

  it("replies without a job when none could be recorded, logging a failure", async () => {
    const failure = new Error("model unavailable");
    mocks.processAndReply.mockRejectedValue(failure);

    dispatchAutomatedReply(context, "ai_reply", null);
    await vi.waitFor(() =>
      expect(console.error).toHaveBeenCalledWith(
        "[messaging:webhook] AI reply processing failed:",
        failure,
      ),
    );

    expect(mocks.processAndReply).toHaveBeenCalledExactlyOnceWith(context);
    expect(mocks.startAiReplyJob).not.toHaveBeenCalled();
    expect(mocks.finishAiReplyJob).not.toHaveBeenCalled();
    expect(mocks.releaseAiReplyJob).not.toHaveBeenCalled();
  });

  it("hands a failed first try back to the sweeper", async () => {
    const failure = new Error("model unavailable");
    mocks.sendFallbackReply.mockRejectedValue(failure);

    dispatchAutomatedReply(context, "mms_fallback", JOB_ID);
    await vi.waitFor(() => expect(mocks.releaseAiReplyJob).toHaveBeenCalled());

    expect(mocks.releaseAiReplyJob).toHaveBeenCalledExactlyOnceWith(
      CLAIM,
      "error_error",
      { retryAfterSeconds: 120 },
    );
    expect(console.error).toHaveBeenCalledWith(
      "[messaging:webhook] MMS fallback processing failed:",
      failure,
    );
  });
});

describe("requestAiReplySweep", () => {
  it("starts a sweep without waiting and at most once every 30 seconds", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-05T10:00:00Z"));

    requestAiReplySweep();
    requestAiReplySweep();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.claimDueAiReplyJobs).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(29_000);
    requestAiReplySweep();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.claimDueAiReplyJobs).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_000);
    requestAiReplySweep();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.claimDueAiReplyJobs).toHaveBeenCalledTimes(2);
  });

  it("never lets a failed sweep reach the caller", async () => {
    mocks.claimDueAiReplyJobs.mockRejectedValue(new Error("down"));

    expect(() => requestAiReplySweep()).not.toThrow();
    await vi.waitFor(() =>
      expect(console.warn).toHaveBeenCalledWith(
        "[messaging:ai-reply-jobs] Sweep needs retry",
      ),
    );
  });
});
