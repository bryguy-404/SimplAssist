import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  reconcileTenantSmsSends: vi.fn(),
  maintainVoicePilot: vi.fn(),
  recoverVoiceActions: vi.fn(),
  reconcileBookingDrafts: vi.fn(),
  reconcileBookingNotifications: vi.fn(),
  reconcileBookingSummarySends: vi.fn(),
  reconcileCallScreening: vi.fn(),
  bookingEnabled: vi.fn(),
  healUnrecordedVoiceRenewalPayments: vi.fn(),
  retryGoogleCalendarReconnectNotices: vi.fn(),
  sweepAiReplyJobs: vi.fn(),
  sweepUnpaidChatOnlyAttempts: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/messaging/tenantSmsSend.server", () => ({
  reconcileTenantSmsSends: mocks.reconcileTenantSmsSends,
}));
vi.mock("@/lib/booking/summarySend.server", () => ({
  reconcileBookingSummarySends: mocks.reconcileBookingSummarySends,
}));
vi.mock("@/lib/booking/notifications.server", () => ({
  reconcileBookingNotifications: mocks.reconcileBookingNotifications,
}));
vi.mock("@/lib/booking/draft", () => ({
  isBookingConfirmationEnabled: mocks.bookingEnabled,
}));
vi.mock("@/lib/booking/recovery.server", () => ({
  reconcileBookingDrafts: mocks.reconcileBookingDrafts,
}));
vi.mock("@/lib/voice/actionRecovery.server", () => ({
  recoverVoiceActions: mocks.recoverVoiceActions,
}));
vi.mock("@/lib/voice/routing.server", () => ({
  pilotRoutingDependencies: () => ({ db: {}, telnyx: {} }),
}));
vi.mock("@/lib/voice/routing", () => ({ drainFallback: vi.fn() }));
vi.mock("@/lib/voice/maintenance", () => ({
  maintainVoicePilot: mocks.maintainVoicePilot,
}));
vi.mock("@/lib/voice/voicemail.server", () => ({
  purgeExpiredVoicemailRecordsHourly: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/call-screening/settings.server", () => ({
  reconcileCallScreening: mocks.reconcileCallScreening,
}));
vi.mock("@/lib/voice/renewalPaymentHeal.server", () => ({
  healUnrecordedVoiceRenewalPayments: mocks.healUnrecordedVoiceRenewalPayments,
}));
vi.mock("@/lib/messaging/aiReplyJobsRunner.server", () => ({
  sweepAiReplyJobs: mocks.sweepAiReplyJobs,
}));
vi.mock("@/lib/stripe/chatOnlyAttemptRetirement.server", () => ({
  sweepUnpaidChatOnlyAttempts: mocks.sweepUnpaidChatOnlyAttempts,
}));
vi.mock("@/lib/google/reconnectNotice.server", () => ({
  retryGoogleCalendarReconnectNotices: mocks.retryGoogleCalendarReconnectNotices,
}));

import { POST } from "./route";

const TOKEN = "t".repeat(40);

function request(token = TOKEN) {
  return new NextRequest("https://app.test/api/internal/voice/maintenance", {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubEnv("VOICE_INTERNAL_TOKEN", TOKEN);
  mocks.bookingEnabled.mockReturnValue(true);
  for (const job of [
    mocks.reconcileTenantSmsSends,
    mocks.maintainVoicePilot,
    mocks.recoverVoiceActions,
    mocks.reconcileBookingDrafts,
    mocks.reconcileBookingNotifications,
    mocks.reconcileBookingSummarySends,
    mocks.reconcileCallScreening,
    mocks.healUnrecordedVoiceRenewalPayments,
    mocks.retryGoogleCalendarReconnectNotices,
    mocks.sweepAiReplyJobs,
    mocks.sweepUnpaidChatOnlyAttempts,
  ]) {
    job.mockResolvedValue(undefined);
  }
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("voice maintenance heartbeat", () => {
  it("recovers interrupted AI text replies on every heartbeat, even when voice maintenance fails", async () => {
    mocks.maintainVoicePilot.mockRejectedValue(new Error("voice down"));

    const response = await POST(request());

    expect(response.status).toBe(503);
    expect(mocks.sweepAiReplyJobs).toHaveBeenCalledOnce();
  });

  it("does not let a failing reply sweep affect the heartbeat", async () => {
    mocks.sweepAiReplyJobs.mockRejectedValue(new Error("sweep failed"));

    const response = await POST(request());

    expect(response.status).toBe(200);
    expect(mocks.maintainVoicePilot).toHaveBeenCalledOnce();
  });

  it("rejects a wrong token without running anything", async () => {
    const response = await POST(request("x".repeat(40)));

    expect(response.status).toBe(404);
    expect(mocks.maintainVoicePilot).not.toHaveBeenCalled();
  });

  it("runs every job and reports healthy", async () => {
    const response = await POST(request());

    expect(response.status).toBe(200);
    expect(mocks.reconcileTenantSmsSends).toHaveBeenCalledOnce();
    expect(mocks.maintainVoicePilot).toHaveBeenCalledOnce();
    expect(mocks.reconcileBookingDrafts).toHaveBeenCalledOnce();
    expect(mocks.reconcileBookingSummarySends).toHaveBeenCalledOnce();
    expect(mocks.healUnrecordedVoiceRenewalPayments).toHaveBeenCalledOnce();
    expect(mocks.retryGoogleCalendarReconnectNotices).toHaveBeenCalledOnce();
    expect(mocks.sweepUnpaidChatOnlyAttempts).toHaveBeenCalledOnce();
  });

  it("runs the self-throttled jobs only after the voice work", async () => {
    await POST(request());

    const voiceOrder = mocks.maintainVoicePilot.mock.invocationCallOrder[0];
    expect(
      mocks.healUnrecordedVoiceRenewalPayments.mock.invocationCallOrder[0],
    ).toBeGreaterThan(voiceOrder);
    expect(
      mocks.retryGoogleCalendarReconnectNotices.mock.invocationCallOrder[0],
    ).toBeGreaterThan(voiceOrder);
    expect(
      mocks.sweepUnpaidChatOnlyAttempts.mock.invocationCallOrder[0],
    ).toBeGreaterThan(voiceOrder);
  });

  it.each([
    ["the renewal payment check", mocks.healUnrecordedVoiceRenewalPayments],
    ["the calendar notice retry", mocks.retryGoogleCalendarReconnectNotices],
    ["the unpaid Chat Only signup cleanup", mocks.sweepUnpaidChatOnlyAttempts],
  ])("stays healthy for voice when %s fails", async (_label, job) => {
    job.mockRejectedValue(new Error("stripe or mail down"));

    const response = await POST(request());

    expect(response.status).toBe(200);
    expect(mocks.maintainVoicePilot).toHaveBeenCalledOnce();
  });

  it("does not hold the heartbeat for a slow renewal payment check", async () => {
    vi.useFakeTimers();
    let finishHeal: () => void = () => {};
    mocks.healUnrecordedVoiceRenewalPayments.mockImplementation(
      () => new Promise<void>((resolve) => { finishHeal = resolve; }),
    );

    const response = POST(request());
    await vi.advanceTimersByTimeAsync(600);

    expect((await response).status).toBe(200);
    expect(mocks.retryGoogleCalendarReconnectNotices).toHaveBeenCalledOnce();

    // Let the background run finish so no copy is left in flight.
    finishHeal();
    await vi.advanceTimersByTimeAsync(0);
  });

  it("skips both when voice maintenance itself needs a retry", async () => {
    mocks.maintainVoicePilot.mockRejectedValue(new Error("voice state"));

    const response = await POST(request());

    expect(response.status).toBe(503);
    expect(mocks.healUnrecordedVoiceRenewalPayments).not.toHaveBeenCalled();
    expect(mocks.retryGoogleCalendarReconnectNotices).not.toHaveBeenCalled();
    expect(mocks.sweepUnpaidChatOnlyAttempts).not.toHaveBeenCalled();
  });

  it("stays healthy for voice when text-delivery polling fails", async () => {
    mocks.reconcileTenantSmsSends.mockRejectedValue(new Error("carrier down"));

    const response = await POST(request());

    expect(response.status).toBe(200);
    expect(mocks.maintainVoicePilot).toHaveBeenCalledOnce();
  });

  it("stays healthy for voice when booking clean-up fails", async () => {
    mocks.reconcileBookingDrafts.mockRejectedValue(new Error("db blip"));

    const response = await POST(request());

    expect(response.status).toBe(200);
    expect(mocks.maintainVoicePilot).toHaveBeenCalledOnce();
  });

  it("reports unhealthy only when voice maintenance itself fails", async () => {
    mocks.maintainVoicePilot.mockRejectedValue(new Error("voice state"));

    const response = await POST(request());

    expect(response.status).toBe(503);
  });

  it("does not wait on slow text-delivery polling or start a second copy", async () => {
    vi.useFakeTimers();
    let finishSms: () => void = () => {};
    mocks.reconcileTenantSmsSends.mockImplementation(
      () => new Promise<void>((resolve) => { finishSms = resolve; }),
    );

    const first = POST(request());
    await vi.advanceTimersByTimeAsync(4_100);
    expect((await first).status).toBe(200);
    expect(mocks.maintainVoicePilot).toHaveBeenCalledTimes(1);

    const second = POST(request());
    await vi.advanceTimersByTimeAsync(4_100);
    expect((await second).status).toBe(200);
    expect(mocks.reconcileTenantSmsSends).toHaveBeenCalledTimes(1);
    expect(mocks.maintainVoicePilot).toHaveBeenCalledTimes(2);

    finishSms();
    await vi.advanceTimersByTimeAsync(0);
    mocks.reconcileTenantSmsSends.mockResolvedValue(undefined);
    expect((await POST(request())).status).toBe(200);
    expect(mocks.reconcileTenantSmsSends).toHaveBeenCalledTimes(2);
  });
});
