import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  from: vi.fn(),
  upsert: vi.fn(),
  select: vi.fn(),
  delete: vi.fn(),
  eq: vi.fn(),
}));

vi.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: { rpc: mocks.rpc, from: mocks.from },
}));

import {
  DEFAULT_WEBHOOK_TAKEOVER_SECONDS,
  claimMessagingWebhookEvent,
  claimTelnyxWebhookEvent,
  completeMessagingWebhookEvent,
  markProcessedOnce,
  releaseProcessedEvent,
  releaseMessagingWebhookClaim,
} from "./idempotency";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.from.mockReturnValue({ upsert: mocks.upsert, delete: mocks.delete });
  mocks.upsert.mockReturnValue({ select: mocks.select });
  mocks.delete.mockReturnValue({ eq: mocks.eq });
});

describe("legacy webhook claim lifecycle", () => {
  it("claims an unseen event id", async () => {
    mocks.select.mockResolvedValue({
      data: [{ event_id: "evt_1" }],
      error: null,
    });

    await expect(markProcessedOnce("evt_1")).resolves.toBe(true);
    expect(mocks.from).toHaveBeenCalledWith("processed_webhook_events");
    expect(mocks.upsert).toHaveBeenCalledWith(
      { event_id: "evt_1" },
      { onConflict: "event_id", ignoreDuplicates: true }
    );
  });

  it("returns false for an already-claimed event id", async () => {
    mocks.select.mockResolvedValue({ data: [], error: null });

    await expect(markProcessedOnce("evt_1")).resolves.toBe(false);
  });

  it("throws on a claim query error so callers fail closed", async () => {
    mocks.select.mockResolvedValue({
      data: null,
      error: { message: "connection reset" },
    });

    await expect(markProcessedOnce("evt_1")).rejects.toBeTruthy();
  });

  it("deletes a failed claim row by event id", async () => {
    mocks.eq.mockResolvedValue({ error: null });

    await expect(releaseProcessedEvent("evt_1")).resolves.toBeUndefined();
    expect(mocks.from).toHaveBeenCalledWith("processed_webhook_events");
    expect(mocks.delete).toHaveBeenCalled();
    expect(mocks.eq).toHaveBeenCalledWith("event_id", "evt_1");
  });

  it("throws on a release error so the caller still returns non-2xx", async () => {
    mocks.eq.mockResolvedValue({ error: { message: "connection reset" } });

    await expect(releaseProcessedEvent("evt_1")).rejects.toThrow(
      /Failed to release claim for event evt_1/
    );
  });
});

describe("messaging webhook claim lifecycle", () => {
  it("returns an owned token for a newly claimed event", async () => {
    mocks.rpc.mockResolvedValue({
      data: [{ outcome: "claimed", token: "token-1" }],
      error: null,
    });

    await expect(claimMessagingWebhookEvent("event-1")).resolves.toEqual({
      outcome: "claimed",
      claimToken: "token-1",
    });
    expect(mocks.rpc).toHaveBeenCalledWith(
      "claim_messaging_webhook_event",
      { p_event_id: "event-1" }
    );
  });

  it.each(["in_progress", "completed"] as const)(
    "returns %s without an owner token",
    async (outcome) => {
      mocks.rpc.mockResolvedValue({
        data: [{ outcome, token: null }],
        error: null,
      });

      await expect(claimMessagingWebhookEvent("event-1")).resolves.toEqual({
        outcome,
        claimToken: null,
      });
    }
  );

  it("fails closed when the claim result is malformed", async () => {
    mocks.rpc.mockResolvedValue({
      data: [{ outcome: "claimed", token: null }],
      error: null,
    });

    await expect(claimMessagingWebhookEvent("event-1")).rejects.toThrow(
      "invalid result"
    );
  });

  it("completes only when the database confirms token ownership", async () => {
    mocks.rpc
      .mockResolvedValueOnce({ data: true, error: null })
      .mockResolvedValueOnce({ data: false, error: null });

    await expect(
      completeMessagingWebhookEvent("event-1", "token-1")
    ).resolves.toBeUndefined();
    await expect(
      completeMessagingWebhookEvent("event-1", "stale-token")
    ).rejects.toThrow("Lost completion claim");
  });

  it("releases only when the database confirms token ownership", async () => {
    mocks.rpc
      .mockResolvedValueOnce({ data: true, error: null })
      .mockResolvedValueOnce({ data: false, error: null });

    await expect(
      releaseMessagingWebhookClaim("event-1", "token-1")
    ).resolves.toBeUndefined();
    await expect(
      releaseMessagingWebhookClaim("event-1", "stale-token")
    ).rejects.toThrow("Lost release claim");
  });
});

describe("voice and registration webhook claim (crash-safe, with takeover detection)", () => {
  it("reports a brand-new event as a fresh claim, using the two-minute wait by default", async () => {
    mocks.rpc.mockResolvedValue({
      data: [{ outcome: "claimed", token: "token-1", reclaimed: false }],
      error: null,
    });

    await expect(claimTelnyxWebhookEvent("evt-1")).resolves.toEqual({
      outcome: "claimed",
      claimToken: "token-1",
      reclaimed: false,
    });
    expect(DEFAULT_WEBHOOK_TAKEOVER_SECONDS).toBe(120);
    expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith(
      "claim_messaging_webhook_event_within",
      { p_event_id: "evt-1", p_takeover_seconds: 120 }
    );
    // One statement decides everything: no separate read to go stale.
    expect(mocks.from).not.toHaveBeenCalled();
  });

  it("asks for the shorter wait a caller chooses", async () => {
    mocks.rpc.mockResolvedValue({
      data: [{ outcome: "claimed", token: "token-1", reclaimed: false }],
      error: null,
    });

    await claimTelnyxWebhookEvent("evt-1", { takeoverSeconds: 20 });

    expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith(
      "claim_messaging_webhook_event_within",
      { p_event_id: "evt-1", p_takeover_seconds: 20 }
    );
  });

  it("reports a takeover only because the claim itself says so", async () => {
    mocks.rpc.mockResolvedValue({
      data: [{ outcome: "claimed", token: "token-2", reclaimed: true }],
      error: null,
    });

    await expect(claimTelnyxWebhookEvent("evt-1")).resolves.toEqual({
      outcome: "claimed",
      claimToken: "token-2",
      reclaimed: true,
    });
    expect(mocks.from).not.toHaveBeenCalled();
  });

  it("reports in progress while the earlier delivery's claim is still fresh", async () => {
    mocks.rpc.mockResolvedValue({
      data: [{ outcome: "in_progress", token: null, reclaimed: false }],
      error: null,
    });

    await expect(claimTelnyxWebhookEvent("evt-1")).resolves.toEqual({
      outcome: "in_progress",
      claimToken: null,
    });
  });

  it("acknowledges a finished event", async () => {
    mocks.rpc.mockResolvedValue({
      data: [{ outcome: "completed", token: null, reclaimed: false }],
      error: null,
    });

    await expect(claimTelnyxWebhookEvent("evt-1")).resolves.toEqual({
      outcome: "completed",
      claimToken: null,
    });
  });

  it("accepts a single row as well as a one-row list", async () => {
    mocks.rpc.mockResolvedValue({
      data: { outcome: "claimed", token: "token-1", reclaimed: true },
      error: null,
    });

    await expect(claimTelnyxWebhookEvent("evt-1")).resolves.toEqual({
      outcome: "claimed",
      claimToken: "token-1",
      reclaimed: true,
    });
  });

  it.each([
    ["no rows", []],
    ["a claim without a token", [{ outcome: "claimed", token: null, reclaimed: false }]],
    ["a claim that does not say whether it was a takeover", [{ outcome: "claimed", token: "token-1" }]],
    ["an unknown outcome", [{ outcome: "maybe", token: null, reclaimed: false }]],
  ])("fails closed on %s", async (_label, data) => {
    mocks.rpc.mockResolvedValue({ data, error: null });

    await expect(claimTelnyxWebhookEvent("evt-1")).rejects.toThrow(
      /returned (no|an invalid) result/
    );
  });

  it.each([
    ["a dropped connection", { message: "connection reset" }],
    ["a permission error", { code: "42501", message: "permission denied" }],
    ["a rejected wait", { code: "22023", message: "takeover window must be between 5 and 600 seconds" }],
  ])("fails closed on %s and does not fall back to the older function", async (_label, error) => {
    mocks.rpc.mockResolvedValue({ data: null, error });

    await expect(claimTelnyxWebhookEvent("evt-1")).rejects.toBe(error);
    expect(mocks.rpc).toHaveBeenCalledTimes(1);
    expect(mocks.from).not.toHaveBeenCalled();
  });
});

describe("the same claim on a database that does not have the newer function yet", () => {
  const reads = vi.fn();
  const readEq = vi.fn();
  const readSelect = vi.fn();
  const oldClaim = vi.fn();
  const release = vi.fn();
  let missingError: { code: string; message: string };

  beforeEach(() => {
    missingError = {
      code: "PGRST202",
      message:
        "Could not find the function public.claim_messaging_webhook_event_within(p_event_id, p_takeover_seconds) in the schema cache",
    };
    reads.mockReset();
    readEq.mockReset().mockReturnValue({ maybeSingle: reads });
    readSelect.mockReset().mockReturnValue({ eq: readEq });
    mocks.from.mockReturnValue({ select: readSelect });
    oldClaim.mockReset();
    release.mockReset().mockResolvedValue({ data: true, error: null });
    mocks.rpc.mockImplementation(async (name: string) => {
      if (name === "claim_messaging_webhook_event_within") {
        return { data: null, error: missingError };
      }
      if (name === "claim_messaging_webhook_event") return oldClaim();
      if (name === "release_messaging_webhook_claim") return release();
      throw new Error(`unexpected rpc ${name}`);
    });
  });

  const rpcNames = () => mocks.rpc.mock.calls.map((call) => call[0]);

  it("falls back to the original function and reports a brand-new event as fresh", async () => {
    reads.mockResolvedValueOnce({ data: null, error: null });
    oldClaim.mockResolvedValue({
      data: [{ outcome: "claimed", token: "token-1" }],
      error: null,
    });

    await expect(
      claimTelnyxWebhookEvent("evt-1", { takeoverSeconds: 20 })
    ).resolves.toEqual({
      outcome: "claimed",
      claimToken: "token-1",
      reclaimed: false,
    });
    expect(rpcNames()).toEqual([
      "claim_messaging_webhook_event_within",
      "claim_messaging_webhook_event",
    ]);
    expect(mocks.rpc).toHaveBeenLastCalledWith("claim_messaging_webhook_event", {
      p_event_id: "evt-1",
    });
    expect(mocks.from).toHaveBeenCalledExactlyOnceWith("processed_webhook_events");
    expect(readSelect).toHaveBeenCalledWith("processing_status, claimed_at");
    expect(readEq).toHaveBeenCalledWith("event_id", "evt-1");
  });

  it("also falls back when Postgres itself reports the function missing", async () => {
    missingError = { code: "42883", message: "function does not exist" };
    reads.mockResolvedValueOnce({ data: null, error: null });
    oldClaim.mockResolvedValue({
      data: [{ outcome: "claimed", token: "token-1" }],
      error: null,
    });

    await expect(claimTelnyxWebhookEvent("evt-1")).resolves.toMatchObject({
      outcome: "claimed",
      reclaimed: false,
    });
  });

  it("acknowledges a finished event without asking for a claim", async () => {
    reads.mockResolvedValueOnce({
      data: { processing_status: "completed", claimed_at: null },
      error: null,
    });

    await expect(claimTelnyxWebhookEvent("evt-1")).resolves.toEqual({
      outcome: "completed",
      claimToken: null,
    });
    expect(oldClaim).not.toHaveBeenCalled();
  });

  it("reports in progress while the earlier delivery's claim is still fresh", async () => {
    reads.mockResolvedValueOnce({
      data: { processing_status: "in_progress", claimed_at: "2026-12-05T10:00:00+00:00" },
      error: null,
    });
    oldClaim.mockResolvedValue({
      data: [{ outcome: "in_progress", token: null }],
      error: null,
    });

    await expect(claimTelnyxWebhookEvent("evt-1")).resolves.toEqual({
      outcome: "in_progress",
      claimToken: null,
    });
    expect(mocks.from).toHaveBeenCalledTimes(1);
  });

  it("the release race: an unfinished claim seen just before ours, released by its holder, is a brand-new claim and not a takeover", async () => {
    // Read: the slow first delivery still holds the event (claimed 30s ago).
    reads.mockResolvedValueOnce({
      data: { processing_status: "in_progress", claimed_at: "2026-12-05T10:00:00+00:00" },
      error: null,
    });
    // It then fails and releases; our claim inserts a new row 30s after its.
    oldClaim.mockResolvedValue({
      data: [{ outcome: "claimed", token: "token-2" }],
      error: null,
    });
    reads.mockResolvedValueOnce({
      data: { claim_token: "token-2", claimed_at: "2026-12-05T10:00:30+00:00" },
      error: null,
    });

    await expect(claimTelnyxWebhookEvent("evt-1")).resolves.toEqual({
      outcome: "claimed",
      claimToken: "token-2",
      reclaimed: false,
    });
    expect(readSelect).toHaveBeenLastCalledWith("claim_token, claimed_at");
    expect(release).not.toHaveBeenCalled();
  });

  it("treats exactly two minutes as not a takeover (the original function needs more than two minutes)", async () => {
    reads.mockResolvedValueOnce({
      data: { processing_status: "in_progress", claimed_at: "2026-12-05T10:00:00+00:00" },
      error: null,
    });
    oldClaim.mockResolvedValue({
      data: [{ outcome: "claimed", token: "token-2" }],
      error: null,
    });
    reads.mockResolvedValueOnce({
      data: { claim_token: "token-2", claimed_at: "2026-12-05T10:02:00+00:00" },
      error: null,
    });

    await expect(claimTelnyxWebhookEvent("evt-1")).resolves.toMatchObject({
      reclaimed: false,
    });
  });

  it("reports a takeover when our claim is stamped more than two minutes after the unfinished one", async () => {
    reads.mockResolvedValueOnce({
      data: { processing_status: "in_progress", claimed_at: "2026-12-05T10:00:00+00:00" },
      error: null,
    });
    oldClaim.mockResolvedValue({
      data: [{ outcome: "claimed", token: "token-2" }],
      error: null,
    });
    reads.mockResolvedValueOnce({
      data: { claim_token: "token-2", claimed_at: "2026-12-05T10:02:00.5+00:00" },
      error: null,
    });

    await expect(claimTelnyxWebhookEvent("evt-1")).resolves.toEqual({
      outcome: "claimed",
      claimToken: "token-2",
      reclaimed: true,
    });
    expect(release).not.toHaveBeenCalled();
  });

  it.each([
    ["the follow-up read fails", { data: null, error: { message: "connection reset" } }],
    ["the row is gone", { data: null, error: null }],
    ["the row belongs to someone else", { data: { claim_token: "other", claimed_at: "2026-12-05T10:05:00+00:00" }, error: null }],
    ["the row has no claim time", { data: { claim_token: "token-2", claimed_at: null }, error: null }],
  ])("does not guess when %s: hands the claim back and fails so the event is redelivered", async (_label, after) => {
    reads.mockResolvedValueOnce({
      data: { processing_status: "in_progress", claimed_at: "2026-12-05T10:00:00+00:00" },
      error: null,
    });
    oldClaim.mockResolvedValue({
      data: [{ outcome: "claimed", token: "token-2" }],
      error: null,
    });
    reads.mockResolvedValueOnce(after);

    await expect(claimTelnyxWebhookEvent("evt-1")).rejects.toThrow(
      /Could not tell a new claim from a takeover/
    );
    expect(mocks.rpc).toHaveBeenLastCalledWith("release_messaging_webhook_claim", {
      p_event_id: "evt-1",
      p_claim_token: "token-2",
    });
  });

  it("still fails, without throwing a different error, when handing the claim back fails too", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    reads.mockResolvedValueOnce({
      data: { processing_status: "in_progress", claimed_at: "2026-12-05T10:00:00+00:00" },
      error: null,
    });
    oldClaim.mockResolvedValue({
      data: [{ outcome: "claimed", token: "token-2" }],
      error: null,
    });
    reads.mockRejectedValueOnce(new Error("socket hang up"));
    release.mockResolvedValue({ data: null, error: { message: "down" } });

    await expect(claimTelnyxWebhookEvent("evt-1")).rejects.toThrow(
      /Could not tell a new claim from a takeover/
    );
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("fails closed when the first read errors, without claiming", async () => {
    reads.mockResolvedValueOnce({
      data: null,
      error: { message: "connection reset" },
    });

    await expect(claimTelnyxWebhookEvent("evt-1")).rejects.toBeTruthy();
    expect(oldClaim).not.toHaveBeenCalled();
  });

  it("fails closed when the original claim function errors", async () => {
    reads.mockResolvedValueOnce({ data: null, error: null });
    oldClaim.mockResolvedValue({
      data: null,
      error: { message: "connection reset" },
    });

    await expect(claimTelnyxWebhookEvent("evt-1")).rejects.toBeTruthy();
  });
});
