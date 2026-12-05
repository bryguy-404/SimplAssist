vi.mock("server-only", () => ({}));
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The reply logic's behaviour is covered end to end through the inbound
// webhook (src/app/api/messaging/webhook/route.test.ts). This file covers what
// the job runner relies on: the outcome code each path reports, the send key,
// and skipping the "wait before replying" setting on a late reply.

const mocks = vi.hoisted(() => ({
  send: vi.fn(),
  from: vi.fn(),
  rpc: vi.fn(),
  bookingEnabled: vi.fn(),
  claimBookingSummarySend: vi.fn(),
  recordBookingSummaryAcceptance: vi.fn(),
  markBookingSummaryUncertain: vi.fn(),
  finalizeBookingSummarySend: vi.fn(),
  getOutboundSendContext: vi.fn(),
  insertPausedSystemMessageIfNeeded: vi.fn(),
  resolveOutboundSmsOperationalAccess: vi.fn(),
  processIncomingMessageDetailed: vi.fn(),
  finalizeGoalLinkEvent: vi.fn(),
  recordKnowledgeGap: vi.fn(),
  addMessage: vi.fn(),
  getConversationAiState: vi.fn(),
  resolveBusinessEntitlements: vi.fn(),
  preflightOutboundSms: vi.fn(),
  recordOutboundSmsUsage: vi.fn(),
}));

vi.mock("@/lib/messaging/tenantSmsSend.server", () => ({
  sendTenantSms: mocks.send,
}));
vi.mock("@/lib/booking/draft", () => ({
  isBookingConfirmationEnabled: mocks.bookingEnabled,
}));
vi.mock("@/lib/booking/summarySend.server", () => ({
  claimBookingSummarySend: mocks.claimBookingSummarySend,
  recordBookingSummaryAcceptance: mocks.recordBookingSummaryAcceptance,
  markBookingSummaryUncertain: mocks.markBookingSummaryUncertain,
  finalizeBookingSummarySend: mocks.finalizeBookingSummarySend,
}));
vi.mock("@/lib/messaging/lookup", () => ({
  getOutboundSendContext: mocks.getOutboundSendContext,
}));
vi.mock("@/lib/messaging/pausedNotice", () => ({
  insertPausedSystemMessageIfNeeded: mocks.insertPausedSystemMessageIfNeeded,
}));
vi.mock("@/lib/messaging/outboundSmsOperational.server", () => ({
  resolveOutboundSmsOperationalAccess:
    mocks.resolveOutboundSmsOperationalAccess,
  isOutboundSmsOperationalBlockReason: (reason: string) =>
    ["account_suspended", "texting_paused", "ai_replies_paused"].includes(
      reason,
    ),
}));
vi.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: { from: mocks.from, rpc: mocks.rpc },
}));
vi.mock("@/lib/ai/engine", () => {
  class AIProcessingBlockedError extends Error {
    constructor(readonly reason: string) {
      super(`AI processing blocked: ${reason}`);
      this.name = "AIProcessingBlockedError";
    }
  }
  return {
    AIProcessingBlockedError,
    processIncomingMessageDetailed: mocks.processIncomingMessageDetailed,
  };
});
vi.mock("@/lib/ai/goalEvents", () => ({
  finalizeGoalLinkEvent: mocks.finalizeGoalLinkEvent,
}));
vi.mock("@/lib/ai/knowledgeGaps", () => ({
  recordKnowledgeGap: mocks.recordKnowledgeGap,
}));
vi.mock("@/lib/ai/conversations", () => ({
  addMessage: mocks.addMessage,
  getConversationAiState: mocks.getConversationAiState,
  isAiHandlingActive: (conversation: {
    status: string;
    is_ai_handling: boolean;
  }) => conversation.status === "active" && conversation.is_ai_handling,
}));
vi.mock("@/lib/billing/entitlements", () => ({
  resolveBusinessEntitlements: mocks.resolveBusinessEntitlements,
  canUseFeature: (entitlements: { aiSms: boolean }) => entitlements.aiSms,
}));
vi.mock("@/lib/billing/usage", () => ({
  preflightOutboundSms: mocks.preflightOutboundSms,
  recordOutboundSmsUsage: mocks.recordOutboundSmsUsage,
}));
vi.mock("@/lib/metrics/sourceKeys.server", () => ({
  buildAiConversationSourceKey: () => "source-key",
}));
vi.mock("@/lib/metrics/recording.server", () => ({
  recordBusinessMetricEventBestEffort: vi.fn(),
}));

import { AIProcessingBlockedError } from "@/lib/ai/engine";
import {
  AutomatedReplyHalted,
  automatedReplySendKey,
  bookingSummarySendKey,
  parseBookingSummarySendKey,
  processAndReply,
  sendFallbackReply,
  settleBookingSummaryForSendKey,
  settleClaimedBookingSummary,
  type PersistedInboundContext,
} from "./aiReplyJobsReply.server";

const BUSINESS_ID = "00000000-0000-4000-8000-000000000001";
const CONVERSATION = {
  id: "00000000-0000-4000-8000-000000000003",
  business_id: BUSINESS_ID,
  contact_id: "00000000-0000-4000-8000-000000000002",
  channel: "sms",
  status: "active",
  is_ai_handling: true,
};

function context(
  overrides: Partial<PersistedInboundContext> = {},
): PersistedInboundContext {
  return {
    businessId: BUSINESS_ID,
    from: "+15745550100",
    to: "+15745550200",
    text: "Can I get an estimate?",
    mediaCount: 0,
    appendAiOptOut: false,
    sourceMessageId: "message_1",
    contact: { id: CONVERSATION.contact_id, business_id: BUSINESS_ID },
    conversation: CONVERSATION,
    ...overrides,
  } as PersistedInboundContext;
}

const DRAFT_ID = "00000000-0000-4000-8000-0000000000d1";
const SUMMARY_KEY = `booking-summary:${DRAFT_ID}:2`;

type Result = { data: unknown; error: unknown };
let aiSettings: Result;
/** The send record of the booking read-back (tenant_sms_sends). */
let summarySend: Result;
/** The read-back's claim row (booking_summary_sends). */
let summaryClaimRow: Result;
/** Result of marking the claim accepted. */
let summaryUpdate: Result;
let tableCalls: Array<{ table: string; calls: Array<[string, ...unknown[]]> }>;

function claimRecord(overrides: Record<string, unknown> = {}) {
  return {
    draft_id: DRAFT_ID,
    business_id: BUSINESS_ID,
    revision: 2,
    content: "Please review: Tuesday at 3pm.",
    status: "submitting",
    provider_message_id: null,
    accepted_at: null,
    usage_recorded_at: null,
    ...overrides,
  };
}

function bookingReply() {
  mocks.processIncomingMessageDetailed.mockResolvedValue({
    text: "Please review: Tuesday at 3pm.",
    knowledgeGapDetected: false,
    sourceMessageId: "message_1",
    actions: [],
    bookingReview: { draftId: DRAFT_ID, revision: 2 },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);

  aiSettings = { data: { sms_response_delay_seconds: 0 }, error: null };
  summarySend = { data: null, error: null };
  summaryClaimRow = { data: null, error: null };
  summaryUpdate = { data: null, error: null };
  tableCalls = [];
  mocks.from.mockImplementation((table: string) => {
    const record = { table, calls: [] as Array<[string, ...unknown[]]> };
    tableCalls.push(record);
    const chain: Record<string, unknown> = {};
    for (const method of ["select", "eq", "in", "limit", "update"]) {
      chain[method] = (...args: unknown[]) => {
        record.calls.push([method, ...args]);
        return chain;
      };
    }
    const result = () =>
      table === "tenant_sms_sends"
        ? summarySend
        : table === "booking_summary_sends"
          ? record.calls.some(([method]) => method === "update")
            ? summaryUpdate
            : summaryClaimRow
          : aiSettings;
    chain.maybeSingle = () => Promise.resolve(result());
    chain.then = (
      resolve: (value: Result) => unknown,
      reject: (reason: unknown) => unknown,
    ) => Promise.resolve(result()).then(resolve, reject);
    return chain;
  });
  mocks.finalizeBookingSummarySend.mockResolvedValue({ id: "summary_message" });
  mocks.recordBookingSummaryAcceptance.mockImplementation(
    async (record: object, providerId: string, acceptedAt: string) => ({
      ...record,
      status: "accepted",
      provider_message_id: providerId,
      accepted_at: acceptedAt,
    }),
  );
  mocks.markBookingSummaryUncertain.mockResolvedValue(undefined);
  mocks.bookingEnabled.mockReturnValue(false);
  mocks.getOutboundSendContext.mockResolvedValue({
    businessId: BUSINESS_ID,
    smsReady: true,
    blockReason: null,
    campaignStatus: "approved",
    assignmentStatus: "assigned",
    messagingProfileId: "profile_1",
  });
  mocks.resolveOutboundSmsOperationalAccess.mockResolvedValue({ allowed: true });
  mocks.resolveBusinessEntitlements.mockResolvedValue({ aiSms: true });
  mocks.getConversationAiState.mockResolvedValue(CONVERSATION);
  mocks.processIncomingMessageDetailed.mockResolvedValue({
    text: "Yes, we can help.",
    knowledgeGapDetected: false,
    sourceMessageId: "message_1",
    actions: [],
  });
  mocks.preflightOutboundSms.mockResolvedValue({ allowed: true });
  mocks.send.mockResolvedValue({ data: { id: "telnyx_message_1" } });
  mocks.addMessage.mockResolvedValue({ id: "assistant_message_1" });
  mocks.recordOutboundSmsUsage.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("automatedReplySendKey", () => {
  it("is the one key each inbound text may be answered under", () => {
    expect(automatedReplySendKey("ai_reply", "message_1")).toBe(
      "ai-reply:message_1",
    );
    expect(automatedReplySendKey("mms_fallback", "message_1")).toBe(
      "mms-fallback:message_1",
    );
  });
});

describe("processAndReply outcome codes", () => {
  it("reports sent, under the text's own send key", async () => {
    await expect(processAndReply(context())).resolves.toBe("sent");
    expect(mocks.send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        idempotencyKey: "ai-reply:message_1",
        purpose: "ai_reply",
        to: "+15745550100",
        from: "+15745550200",
        text: "Yes, we can help.",
      }),
    );
    expect(mocks.addMessage).toHaveBeenCalledOnce();
  });

  it("reports a replayed send without writing the conversation again", async () => {
    mocks.send.mockResolvedValue({ data: { id: "telnyx_1" }, replayed: true });
    await expect(processAndReply(context())).resolves.toBe("send_replayed");
    expect(mocks.addMessage).not.toHaveBeenCalled();
    expect(mocks.recordOutboundSmsUsage).not.toHaveBeenCalled();
  });

  it("reports texting that is not ready", async () => {
    mocks.getOutboundSendContext.mockResolvedValue({
      businessId: BUSINESS_ID,
      smsReady: false,
      blockReason: "campaign_not_approved",
    });
    await expect(processAndReply(context())).resolves.toBe(
      "blocked_sms_not_ready",
    );
    expect(mocks.processIncomingMessageDetailed).not.toHaveBeenCalled();
  });

  it("reports an AI pause raised by the engine", async () => {
    mocks.processIncomingMessageDetailed.mockRejectedValue(
      new AIProcessingBlockedError("ai_replies_paused"),
    );
    await expect(processAndReply(context())).resolves.toBe(
      "blocked_ai_replies_paused",
    );
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("lets other engine refusals reach the runner as errors", async () => {
    mocks.processIncomingMessageDetailed.mockRejectedValue(
      new AIProcessingBlockedError("conversation_in_manual_mode"),
    );
    await expect(processAndReply(context())).rejects.toBeInstanceOf(
      AIProcessingBlockedError,
    );
  });

  it("reports a takeover or downgrade that landed while the AI was writing", async () => {
    mocks.getConversationAiState.mockResolvedValue({
      ...CONVERSATION,
      status: "handed_off",
      is_ai_handling: false,
    });
    await expect(processAndReply(context())).resolves.toBe("no_longer_allowed");
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("reports the usage gate", async () => {
    mocks.preflightOutboundSms.mockResolvedValue({
      allowed: false,
      reason: "usage_limit_reached",
    });
    await expect(processAndReply(context())).resolves.toBe("blocked_usage");
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("sends a fresh booking read-back under the booking's key and records it", async () => {
    bookingReply();
    mocks.claimBookingSummarySend.mockResolvedValue({
      send: true,
      record: claimRecord(),
    });

    await expect(processAndReply(context())).resolves.toBe("sent");

    expect(mocks.send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        idempotencyKey: SUMMARY_KEY,
        text: "Please review: Tuesday at 3pm.",
      }),
    );
    expect(mocks.recordBookingSummaryAcceptance).toHaveBeenCalledOnce();
    expect(mocks.finalizeBookingSummarySend).toHaveBeenCalledOnce();
    // The read-back's own record writes the conversation.
    expect(mocks.addMessage).not.toHaveBeenCalled();
  });
});

describe("a booking read-back that was claimed before", () => {
  beforeEach(() => {
    bookingReply();
  });

  it("sends nothing when it was already accepted, and completes its bookkeeping", async () => {
    const record = claimRecord({
      status: "accepted",
      provider_message_id: "telnyx_old",
      accepted_at: "2026-12-05T10:00:00.000Z",
    });
    mocks.claimBookingSummarySend.mockResolvedValue({ send: false, record });

    await expect(processAndReply(context())).resolves.toBe(
      "booking_summary_already_sent",
    );
    expect(mocks.finalizeBookingSummarySend).toHaveBeenCalledExactlyOnceWith(
      record,
    );
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.from).not.toHaveBeenCalledWith("tenant_sms_sends");
  });

  it.each(["submitting", "uncertain"])(
    "repairs a %s claim whose text the provider did accept, without sending again",
    async (status) => {
      // The server stopped between the provider accepting the read-back and
      // the claim being marked accepted.
      mocks.claimBookingSummarySend.mockResolvedValue({
        send: false,
        record: claimRecord({ status }),
      });
      summarySend = {
        data: {
          status: "accepted",
          provider_message_id: "telnyx_readback",
          created_at: "2026-12-05T10:00:07.000Z",
        },
        error: null,
      };

      await expect(processAndReply(context())).resolves.toBe(
        "booking_summary_already_sent",
      );

      expect(mocks.send).not.toHaveBeenCalled();
      const lookup = tableCalls.find((call) => call.table === "tenant_sms_sends");
      expect(lookup?.calls).toEqual(
        expect.arrayContaining([
          ["eq", "business_id", BUSINESS_ID],
          ["eq", "idempotency_key", SUMMARY_KEY],
        ]),
      );
      const update = tableCalls.find((call) =>
        call.calls.some(([method]) => method === "update"),
      );
      expect(update?.table).toBe("booking_summary_sends");
      expect(update?.calls).toEqual([
        [
          "update",
          {
            status: "accepted",
            provider_message_id: "telnyx_readback",
            accepted_at: "2026-12-05T10:00:07.000Z",
          },
        ],
        ["eq", "draft_id", DRAFT_ID],
        ["eq", "business_id", BUSINESS_ID],
        ["in", "status", ["submitting", "uncertain"]],
      ]);
      expect(mocks.finalizeBookingSummarySend).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          draft_id: DRAFT_ID,
          status: "accepted",
          provider_message_id: "telnyx_readback",
          accepted_at: "2026-12-05T10:00:07.000Z",
        }),
      );
    },
  );

  it.each(["submitting", "uncertain"])(
    "waits, sending nothing, while the earlier send is still %s at the provider",
    async (status) => {
      mocks.claimBookingSummarySend.mockResolvedValue({
        send: false,
        record: claimRecord({ status: "submitting" }),
      });
      summarySend = {
        data: { status, provider_message_id: null, created_at: "t" },
        error: null,
      };

      const halted = await processAndReply(context()).catch((error) => error);

      expect(halted).toBeInstanceOf(AutomatedReplyHalted);
      expect(halted).toMatchObject({ kind: "defer", code: "send_unconfirmed" });
      expect(mocks.send).not.toHaveBeenCalled();
      expect(mocks.finalizeBookingSummarySend).not.toHaveBeenCalled();
      // The claim is left exactly as it was.
      expect(mocks.markBookingSummaryUncertain).not.toHaveBeenCalled();
    },
  );

  it("gives up, sending nothing, when the provider refused the earlier send", async () => {
    mocks.claimBookingSummarySend.mockResolvedValue({
      send: false,
      record: claimRecord({ status: "uncertain" }),
    });
    summarySend = {
      data: { status: "not_sent", provider_message_id: null, created_at: "t" },
      error: null,
    };

    const halted = await processAndReply(context()).catch((error) => error);

    expect(halted).toBeInstanceOf(AutomatedReplyHalted);
    expect(halted).toMatchObject({
      kind: "failed",
      code: "booking_summary_not_sent",
    });
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("gives up on a claim marked failed that was never handed to the provider", async () => {
    mocks.claimBookingSummarySend.mockResolvedValue({
      send: false,
      record: claimRecord({ status: "failed" }),
    });

    const halted = await processAndReply(context()).catch((error) => error);

    expect(halted).toMatchObject({
      kind: "failed",
      code: "booking_summary_not_sent",
    });
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it.each(["submitting", "uncertain"])(
    "sends a %s claim that never reached the provider, once, with the claimed text",
    async (status) => {
      // An earlier try claimed the read-back and stopped (or was refused)
      // before the provider was contacted: no send record exists.
      mocks.claimBookingSummarySend.mockResolvedValue({
        send: false,
        record: claimRecord({ status, content: "Please review: Tuesday at 3pm." }),
      });
      mocks.processIncomingMessageDetailed.mockResolvedValue({
        text: "Please review: Tuesday at 3pm.",
        knowledgeGapDetected: false,
        sourceMessageId: "message_1",
        actions: [],
        bookingReview: { draftId: DRAFT_ID, revision: 2 },
      });

      // The opt-out line is NOT added again: the claimed text goes out as is.
      await expect(
        processAndReply(context({ appendAiOptOut: true })),
      ).resolves.toBe("sent");

      expect(mocks.send).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          idempotencyKey: SUMMARY_KEY,
          text: "Please review: Tuesday at 3pm.",
          purpose: "ai_reply",
        }),
      );
      // Marked accepted from either state, then finished.
      const update = tableCalls.find((call) =>
        call.calls.some(([method]) => method === "update"),
      );
      expect(update?.calls).toEqual(
        expect.arrayContaining([
          ["in", "status", ["submitting", "uncertain"]],
          ["eq", "draft_id", DRAFT_ID],
        ]),
      );
      expect(mocks.recordBookingSummaryAcceptance).not.toHaveBeenCalled();
      expect(mocks.finalizeBookingSummarySend).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          status: "accepted",
          provider_message_id: "telnyx_message_1",
        }),
      );
      expect(mocks.addMessage).not.toHaveBeenCalled();
    },
  );

  it("does not guess when the send record cannot be read", async () => {
    mocks.claimBookingSummarySend.mockResolvedValue({
      send: false,
      record: claimRecord(),
    });
    summarySend = { data: null, error: { message: "down" } };

    await expect(processAndReply(context())).rejects.toThrow(
      "booking_summary_send_lookup_failed",
    );
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("does not finish a repair it could not save", async () => {
    mocks.claimBookingSummarySend.mockResolvedValue({
      send: false,
      record: claimRecord(),
    });
    summarySend = {
      data: {
        status: "accepted",
        provider_message_id: "telnyx_readback",
        created_at: "2026-12-05T10:00:07.000Z",
      },
      error: null,
    };
    summaryUpdate = { data: null, error: { message: "down" } };

    await expect(processAndReply(context())).rejects.toThrow(
      "booking_summary_acceptance_not_saved",
    );
    expect(mocks.finalizeBookingSummarySend).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });
});

describe("booking read-back send keys", () => {
  it("builds and reads the key of a booking read-back", () => {
    expect(bookingSummarySendKey(DRAFT_ID, 2)).toBe(SUMMARY_KEY);
    expect(parseBookingSummarySendKey(SUMMARY_KEY)).toEqual({
      draftId: DRAFT_ID,
      revision: 2,
    });
  });

  it.each([
    "ai-reply:00000000-0000-4000-8000-000000000011",
    "booking-summary:draft-1:2",
    `booking-summary:${DRAFT_ID}:0`,
    `booking-summary:${DRAFT_ID}:two`,
    `booking-summary:${DRAFT_ID}:2:extra`,
    "",
  ])("does not read %j as a booking read-back key", (key) => {
    expect(parseBookingSummarySendKey(key)).toBeNull();
  });
});

describe("settleBookingSummaryForSendKey", () => {
  it("finishes the bookkeeping of an accepted read-back found by its key", async () => {
    summaryClaimRow = { data: claimRecord({ status: "submitting" }), error: null };
    summarySend = {
      data: {
        status: "accepted",
        provider_message_id: "telnyx_readback",
        created_at: "2026-12-05T10:00:07.000Z",
      },
      error: null,
    };

    await expect(
      settleBookingSummaryForSendKey(BUSINESS_ID, SUMMARY_KEY),
    ).resolves.toBe("sent");

    const claimLookup = tableCalls.find(
      (call) => call.table === "booking_summary_sends",
    );
    expect(claimLookup?.calls).toEqual(
      expect.arrayContaining([
        ["eq", "draft_id", DRAFT_ID],
        ["eq", "business_id", BUSINESS_ID],
      ]),
    );
    expect(mocks.finalizeBookingSummarySend).toHaveBeenCalledOnce();
  });

  it("changes nothing for a key that is not a read-back, an unknown claim, or another revision", async () => {
    await expect(
      settleBookingSummaryForSendKey(BUSINESS_ID, "ai-reply:x"),
    ).resolves.toBe("unknown");
    expect(mocks.from).not.toHaveBeenCalled();

    await expect(
      settleBookingSummaryForSendKey(BUSINESS_ID, SUMMARY_KEY),
    ).resolves.toBe("unknown");

    summaryClaimRow = { data: claimRecord({ revision: 3 }), error: null };
    await expect(
      settleBookingSummaryForSendKey(BUSINESS_ID, SUMMARY_KEY),
    ).resolves.toBe("unknown");
    expect(mocks.finalizeBookingSummarySend).not.toHaveBeenCalled();
  });

  it("throws when the claim cannot be read", async () => {
    summaryClaimRow = { data: null, error: { message: "down" } };
    await expect(
      settleBookingSummaryForSendKey(BUSINESS_ID, SUMMARY_KEY),
    ).rejects.toThrow("booking_summary_claim_lookup_failed");
  });
});

describe("settleClaimedBookingSummary", () => {
  it.each([
    ["no send record, claim submitting", "submitting", null, "never_sent"],
    ["no send record, claim uncertain", "uncertain", null, "never_sent"],
    ["no send record, claim failed", "failed", null, "refused"],
    ["a refused send", "uncertain", { status: "not_sent" }, "refused"],
    ["a send still in doubt", "submitting", { status: "uncertain" }, "unconfirmed"],
    [
      "an accepted send without a provider id",
      "submitting",
      { status: "accepted", provider_message_id: null },
      "unconfirmed",
    ],
  ])("reports %s", async (_name, status, sendRow, expected) => {
    summarySend = {
      data: sendRow ? { provider_message_id: null, created_at: "t", ...sendRow } : null,
      error: null,
    };
    await expect(
      settleClaimedBookingSummary(
        BUSINESS_ID,
        claimRecord({ status }) as never,
      ),
    ).resolves.toBe(expected);
    expect(mocks.finalizeBookingSummarySend).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });
});

describe("the last look before sending (beforeSend)", () => {
  it("is called once with the reply's own key, before the final permission check and the send", async () => {
    const order: string[] = [];
    mocks.getConversationAiState.mockImplementation(async () => {
      order.push("permission");
      return CONVERSATION;
    });
    mocks.send.mockImplementation(async () => {
      order.push("send");
      return { data: { id: "telnyx_message_1" } };
    });
    const beforeSend = vi.fn(async () => {
      order.push("beforeSend");
    });

    await expect(processAndReply(context({ beforeSend }))).resolves.toBe("sent");

    expect(beforeSend).toHaveBeenCalledExactlyOnceWith("ai-reply:message_1");
    expect(order.slice(-3)).toEqual(["beforeSend", "permission", "send"]);
  });

  it("is given the booking's key for a read-back, before the read-back is claimed", async () => {
    bookingReply();
    const order: string[] = [];
    mocks.claimBookingSummarySend.mockImplementation(async () => {
      order.push("claim");
      return { send: true, record: claimRecord() };
    });
    const beforeSend = vi.fn(async () => {
      order.push("beforeSend");
    });

    await expect(processAndReply(context({ beforeSend }))).resolves.toBe("sent");

    expect(beforeSend).toHaveBeenCalledExactlyOnceWith(SUMMARY_KEY);
    expect(order).toEqual(["beforeSend", "claim"]);
  });

  it("stops the AI reply before anything is claimed or sent when it throws", async () => {
    bookingReply();
    const stop = new AutomatedReplyHalted("abandoned", "claim_lost");

    await expect(
      processAndReply(context({ beforeSend: vi.fn().mockRejectedValue(stop) })),
    ).rejects.toBe(stop);

    expect(mocks.claimBookingSummarySend).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.addMessage).not.toHaveBeenCalled();
  });

  it("is not reached when the reply is blocked earlier", async () => {
    mocks.preflightOutboundSms.mockResolvedValue({
      allowed: false,
      reason: "usage_limit_reached",
    });
    const beforeSend = vi.fn();
    await expect(processAndReply(context({ beforeSend }))).resolves.toBe(
      "blocked_usage",
    );
    expect(beforeSend).not.toHaveBeenCalled();
  });

  it("guards the photo note the same way", async () => {
    const photo = context({ text: "", mediaCount: 1 });
    const beforeSend = vi.fn().mockResolvedValue(undefined);
    await expect(sendFallbackReply({ ...photo, beforeSend })).resolves.toBe(
      "sent",
    );
    expect(beforeSend).toHaveBeenCalledExactlyOnceWith("mms-fallback:message_1");

    mocks.send.mockClear();
    const stop = new AutomatedReplyHalted("done", "superseded");
    await expect(
      sendFallbackReply({ ...photo, beforeSend: vi.fn().mockRejectedValue(stop) }),
    ).rejects.toBe(stop);
    expect(mocks.send).not.toHaveBeenCalled();
  });
});

describe("processAndReply response delay", () => {
  it("waits the business's configured delay on the immediate reply", async () => {
    vi.useFakeTimers();
    aiSettings = { data: { sms_response_delay_seconds: 5 }, error: null };

    const running = processAndReply(context());
    await vi.advanceTimersByTimeAsync(4_999);
    expect(mocks.send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(running).resolves.toBe("sent");
    expect(mocks.from).toHaveBeenCalledWith("ai_settings");
  });

  it("does not add the delay to a reply that is already late", async () => {
    vi.useFakeTimers();
    aiSettings = { data: { sms_response_delay_seconds: 60 }, error: null };

    const running = processAndReply(context({ skipResponseDelay: true }));
    await vi.advanceTimersByTimeAsync(0);
    await expect(running).resolves.toBe("sent");
    expect(mocks.from).not.toHaveBeenCalledWith("ai_settings");
    // The checks right before sending still ran.
    expect(mocks.getConversationAiState).toHaveBeenCalledTimes(2);
    expect(mocks.preflightOutboundSms).toHaveBeenCalledOnce();
  });
});

describe("sendFallbackReply outcome codes", () => {
  const photo = () => context({ text: "", mediaCount: 1 });

  it("reports sent, under the text's own send key", async () => {
    await expect(sendFallbackReply(photo())).resolves.toBe("sent");
    expect(mocks.send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        idempotencyKey: "mms-fallback:message_1",
        purpose: "mms_fallback",
      }),
    );
    expect(mocks.processIncomingMessageDetailed).not.toHaveBeenCalled();
  });

  it("reports a replayed send without writing the conversation again", async () => {
    mocks.send.mockResolvedValue({ data: { id: "telnyx_1" }, replayed: true });
    await expect(sendFallbackReply(photo())).resolves.toBe("send_replayed");
    expect(mocks.addMessage).not.toHaveBeenCalled();
  });

  it("reports when automated replies are no longer allowed", async () => {
    mocks.resolveBusinessEntitlements.mockResolvedValue({ aiSms: false });
    await expect(sendFallbackReply(photo())).resolves.toBe("no_longer_allowed");
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("reports texting that is not ready and the usage gate", async () => {
    mocks.getOutboundSendContext.mockResolvedValueOnce({
      businessId: BUSINESS_ID,
      smsReady: false,
      blockReason: "assignment_pending",
    });
    await expect(sendFallbackReply(photo())).resolves.toBe(
      "blocked_sms_not_ready",
    );
    mocks.preflightOutboundSms.mockResolvedValue({
      allowed: false,
      reason: "billing_paused",
    });
    await expect(sendFallbackReply(photo())).resolves.toBe("blocked_usage");
    expect(mocks.send).not.toHaveBeenCalled();
  });
});
