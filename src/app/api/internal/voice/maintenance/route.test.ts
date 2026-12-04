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
