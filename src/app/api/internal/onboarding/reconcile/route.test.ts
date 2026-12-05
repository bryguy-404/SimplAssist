import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/lib/feedback/delivery.server", () => ({ deliverFeedbackEmail: vi.fn() }));
const reconcile = vi.hoisted(() => vi.fn());
const alerts = vi.hoisted(() => vi.fn());
const campaigns = vi.hoisted(() => vi.fn());
const numberRelease = vi.hoisted(() => vi.fn());
vi.mock("@/lib/messaging/release/worker.server", () => ({ runTelnyxReleaseTick: numberRelease }));
vi.mock("@/lib/onboarding/continueRegistration.server", () => ({ reconcilePendingBrandRegistrations: reconcile }));
vi.mock("@/lib/account-alerts/runner.server", () => ({ runAccountSignupAlerts: alerts }));
vi.mock("@/lib/messaging/registration/campaignStatusReconciler", () => ({ reconcilePendingCampaignStatuses: campaigns }));
import { POST } from "./route";
const NO_CAMPAIGNS = { checked: 0, updated: 0, failed: 0 };
beforeEach(() => { campaigns.mockResolvedValue(NO_CAMPAIGNS); });
afterEach(() => { vi.unstubAllEnvs(); vi.resetAllMocks(); });
function authorizedSweep() {
  return POST(new NextRequest("https://app.example/api/internal/onboarding/reconcile", {
    method: "POST", headers: { authorization: "Bearer " + "x".repeat(32) },
  }));
}
describe("registration reconciliation authentication", () => {
  it.each([undefined, "Bearer wrong"])("rejects %s before any account/provider work", async (authorization) => {
    vi.stubEnv("VOICE_INTERNAL_TOKEN", "x".repeat(32));
    const response = await POST(new NextRequest("https://app.example/api/internal/onboarding/reconcile", {
      method: "POST", headers: authorization ? { authorization } : {},
    }));
    expect(response.status).toBe(404); expect(reconcile).not.toHaveBeenCalled();
    expect(alerts).not.toHaveBeenCalled(); expect(campaigns).not.toHaveBeenCalled();
  });
  it("runs the number-release tick on every authorized sweep, and a failing tick never changes the answer", async () => {
    vi.stubEnv("VOICE_INTERNAL_TOKEN", "x".repeat(32));
    reconcile.mockResolvedValue({ checked: 0, failed: 0 });
    alerts.mockResolvedValue({ enabled: false, retry: 0, needsReview: 0 });
    numberRelease.mockRejectedValue(new Error("release run failed"));
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    const response = await authorizedSweep();
    expect(numberRelease).toHaveBeenCalledOnce();
    expect(response.status).toBe(200);
    expect(warned).toHaveBeenCalledWith("[telnyx-release] background run needs retry");
    warned.mockRestore();
  });
  it("answers without a slow number-release run and does not start a second copy", async () => {
    vi.stubEnv("VOICE_INTERNAL_TOKEN", "x".repeat(32));
    vi.useFakeTimers();
    try {
      reconcile.mockResolvedValue({ checked: 0, failed: 0 });
      alerts.mockResolvedValue({ enabled: false, retry: 0, needsReview: 0 });
      let finish: () => void = () => {};
      numberRelease.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
      const first = authorizedSweep();
      let answered = false;
      void first.then(() => { answered = true; });
      await vi.advanceTimersByTimeAsync(29_000);
      expect(answered).toBe(false);
      await vi.advanceTimersByTimeAsync(1_500);
      expect((await first).status).toBe(200);
      // The first run is still going: the next sweep must not start another.
      const second = authorizedSweep();
      await vi.advanceTimersByTimeAsync(31_000);
      expect((await second).status).toBe(200);
      expect(numberRelease).toHaveBeenCalledOnce();
      // Once it finishes, a later sweep starts a fresh run.
      finish();
      await vi.advanceTimersByTimeAsync(0);
      numberRelease.mockResolvedValue(undefined);
      expect((await authorizedSweep()).status).toBe(200);
      expect(numberRelease).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
  it("does not run the number-release tick for an unauthorized request", async () => {
    vi.stubEnv("VOICE_INTERNAL_TOKEN", "x".repeat(32));
    const response = await POST(new NextRequest("https://app.example/api/internal/onboarding/reconcile", { method: "POST" }));
    expect(response.status).toBe(404); expect(numberRelease).not.toHaveBeenCalled();
  });
  it("runs an authorized sweep and reports partial failure for retry", async () => {
    vi.stubEnv("VOICE_INTERNAL_TOKEN", "x".repeat(32));
    reconcile.mockResolvedValue({ checked: 3, failed: 1 });
    alerts.mockResolvedValue({ enabled: false, retry: 0, needsReview: 0 });
    const response = await POST(new NextRequest("https://app.example/api/internal/onboarding/reconcile", {
      method: "POST", headers: { authorization: "Bearer " + "x".repeat(32) },
    }));
    expect(response.status).toBe(503); expect(await response.json()).toMatchObject({ checked: 3, failed: 1 });
  });
  it("continues registration even when email fails", async () => {
    vi.stubEnv("VOICE_INTERNAL_TOKEN", "x".repeat(32));
    reconcile.mockResolvedValue({ checked: 2, failed: 0 }); alerts.mockRejectedValue(new Error("private details"));
    const response = await POST(new NextRequest("https://app.example/api/internal/onboarding/reconcile", {
      method: "POST", headers: { authorization: "Bearer " + "x".repeat(32) },
    }));
    expect(reconcile).toHaveBeenCalledOnce(); expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ checked: 2, failed: 0, accountAlerts: { error: "Account alerts need retry" }, campaignStatus: NO_CAMPAIGNS });
  });
  it("processes email even when registration fails", async () => {
    vi.stubEnv("VOICE_INTERNAL_TOKEN", "x".repeat(32));
    reconcile.mockRejectedValue(new Error("provider unavailable")); alerts.mockResolvedValue({ retry: 0, needsReview: 0 });
    const response = await POST(new NextRequest("https://app.example/api/internal/onboarding/reconcile", {
      method: "POST", headers: { authorization: "Bearer " + "x".repeat(32) },
    }));
    expect(alerts).toHaveBeenCalledOnce(); expect(response.status).toBe(503);
  });
  it("checks waiting campaigns in the same sweep and reports what changed", async () => {
    vi.stubEnv("VOICE_INTERNAL_TOKEN", "x".repeat(32));
    reconcile.mockResolvedValue({ checked: 0, failed: 0 }); alerts.mockResolvedValue({ enabled: false, retry: 0, needsReview: 0 });
    campaigns.mockResolvedValue({ checked: 2, updated: 1, failed: 0 });
    const response = await authorizedSweep();
    expect(campaigns).toHaveBeenCalledOnce(); expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ checked: 0, failed: 0, campaignStatus: { checked: 2, updated: 1, failed: 0 } });
  });
  it("asks for a retry when a campaign check failed, without hiding brand results", async () => {
    vi.stubEnv("VOICE_INTERNAL_TOKEN", "x".repeat(32));
    reconcile.mockResolvedValue({ checked: 1, failed: 0 }); alerts.mockResolvedValue({ enabled: false, retry: 0, needsReview: 0 });
    campaigns.mockResolvedValue({ checked: 1, updated: 0, failed: 1 });
    const response = await authorizedSweep();
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ checked: 1, failed: 0, campaignStatus: { failed: 1 } });
  });
  it("still continues pending brands when the campaign sweep is unavailable", async () => {
    vi.stubEnv("VOICE_INTERNAL_TOKEN", "x".repeat(32));
    reconcile.mockResolvedValue({ checked: 3, failed: 0 }); alerts.mockResolvedValue({ enabled: false, retry: 0, needsReview: 0 });
    campaigns.mockRejectedValue(new Error("private details"));
    const response = await authorizedSweep();
    expect(reconcile).toHaveBeenCalledOnce(); expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ checked: 3, failed: 0, accountAlerts: { enabled: false, retry: 0, needsReview: 0 },
      campaignStatus: { error: "Campaign status check needs retry" } });
  });
  it("still checks campaigns when the pending-brand sweep fails", async () => {
    vi.stubEnv("VOICE_INTERNAL_TOKEN", "x".repeat(32));
    reconcile.mockRejectedValue(new Error("provider unavailable")); alerts.mockResolvedValue({ retry: 0, needsReview: 0 });
    const response = await authorizedSweep();
    expect(campaigns).toHaveBeenCalledOnce(); expect(response.status).toBe(503);
  });
});
