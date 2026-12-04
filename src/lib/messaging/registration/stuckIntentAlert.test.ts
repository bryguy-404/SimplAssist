import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  from: vi.fn(),
  sendRegistrationStuckAlertEmail: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: { from: mocks.from },
}));
vi.mock("@/lib/email/registrationStuckAlert", () => ({
  sendRegistrationStuckAlertEmail: mocks.sendRegistrationStuckAlertEmail,
}));

import {
  alertBlockedProviderCreate,
  alertRejectedProviderCreate,
} from "./stuckIntentAlert";

const BUSINESS_ID = "00000000-0000-4000-8000-000000000371";
const INTENT_ID = "10000000-0000-4000-8000-000000000371";
const NOW = Date.parse("2026-12-03T18:00:00.000Z");

type QueryChain = Record<string, ReturnType<typeof vi.fn>>;
const chains: QueryChain[] = [];

function queueResults(...results: unknown[]) {
  const queue = [...results];
  chains.length = 0;
  mocks.from.mockImplementation(() => {
    const result = queue.shift() ?? { data: null, error: null };
    const chain: QueryChain = {};
    for (const method of [
      "select",
      "update",
      "eq",
      "neq",
      "gte",
      "is",
      "like",
      "limit",
      "maybeSingle",
    ]) {
      chain[method] = vi.fn(() => chain);
    }
    const promise = Promise.resolve(result);
    Object.assign(chain, {
      then: promise.then.bind(promise),
      catch: promise.catch.bind(promise),
    });
    chains.push(chain);
    return chain;
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ now: NOW });
  mocks.sendRegistrationStuckAlertEmail.mockResolvedValue(true);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("alertBlockedProviderCreate", () => {
  it("stamps the stuck intent, then emails how long until it clears", async () => {
    queueResults({ data: { id: INTENT_ID }, error: null });

    await alertBlockedProviderCreate({
      businessId: BUSINESS_ID,
      resourceType: "messaging_profile",
      intentId: INTENT_ID,
      clearsAt: NOW + 9 * 60_000 + 1,
    });

    expect(mocks.from).toHaveBeenCalledWith("telnyx_registration_events");
    expect(chains[0].eq).toHaveBeenCalledWith("id", INTENT_ID);
    expect(chains[0].eq).toHaveBeenCalledWith("business_id", BUSINESS_ID);
    expect(chains[0].eq).toHaveBeenCalledWith("status", "started");
    // The stamp only lands on an intent nobody has alerted about yet.
    expect(chains[0].is).toHaveBeenCalledWith("rejection_reason", null);
    expect(mocks.sendRegistrationStuckAlertEmail).toHaveBeenCalledWith({
      kind: "blocked",
      businessId: BUSINESS_ID,
      resourceLabel: "messaging profile",
      intentId: INTENT_ID,
      clearsInMinutes: 10,
    });
  });

  it("sends nothing on a later retry of an intent already alerted about", async () => {
    queueResults({ data: null, error: null });

    await alertBlockedProviderCreate({
      businessId: BUSINESS_ID,
      resourceType: "voice_application",
      intentId: INTENT_ID,
      clearsAt: NOW + 60_000,
    });

    expect(mocks.sendRegistrationStuckAlertEmail).not.toHaveBeenCalled();
  });

  it("marks an alert that promised the block clears by itself", async () => {
    queueResults({ data: { id: INTENT_ID }, error: null });

    await alertBlockedProviderCreate({
      businessId: BUSINESS_ID,
      resourceType: "phone_number",
      intentId: INTENT_ID,
      clearsAt: NOW + 60_000,
    });

    const stamp = chains[0].update.mock.calls[0][0] as { rejection_reason: string };
    expect(stamp.rejection_reason).toMatch(/\(expected to clear by itself\)$/);
  });

  it("does not mark an alert that already said the block is permanent", async () => {
    queueResults({ data: { id: INTENT_ID }, error: null });

    await alertBlockedProviderCreate({
      businessId: BUSINESS_ID,
      resourceType: "phone_number",
      intentId: INTENT_ID,
      clearsAt: null,
    });

    const stamp = chains[0].update.mock.calls[0][0] as { rejection_reason: string };
    expect(stamp.rejection_reason).not.toContain("expected to clear by itself");
    expect(mocks.from).toHaveBeenCalledTimes(1);
  });

  it("tells staff once more when a block they were told would clear turns permanent", async () => {
    queueResults(
      // The intent was already alerted about, so the first stamp misses.
      { data: null, error: null },
      // It still carries the "clears by itself" mark, so the correction lands.
      { data: { id: INTENT_ID }, error: null }
    );

    await alertBlockedProviderCreate({
      businessId: BUSINESS_ID,
      resourceType: "phone_number",
      intentId: INTENT_ID,
      clearsAt: null,
    });

    expect(chains[1].eq).toHaveBeenCalledWith("id", INTENT_ID);
    expect(chains[1].eq).toHaveBeenCalledWith("business_id", BUSINESS_ID);
    expect(chains[1].eq).toHaveBeenCalledWith("status", "started");
    expect(chains[1].like).toHaveBeenCalledWith(
      "rejection_reason",
      "%(expected to clear by itself)"
    );
    const correction = chains[1].update.mock.calls[0][0] as { rejection_reason: string };
    expect(correction.rejection_reason).not.toContain("expected to clear by itself");
    expect(mocks.sendRegistrationStuckAlertEmail).toHaveBeenCalledTimes(1);
    expect(mocks.sendRegistrationStuckAlertEmail).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "blocked", clearsInMinutes: null })
    );
  });

  it("sends the permanent-block correction only once", async () => {
    // Already corrected: neither stamp lands on the second permanent refusal.
    queueResults({ data: null, error: null }, { data: null, error: null });

    await alertBlockedProviderCreate({
      businessId: BUSINESS_ID,
      resourceType: "phone_number",
      intentId: INTENT_ID,
      clearsAt: null,
    });

    expect(mocks.from).toHaveBeenCalledTimes(2);
    expect(mocks.sendRegistrationStuckAlertEmail).not.toHaveBeenCalled();
  });

  it("never re-alerts while the block is still expected to clear", async () => {
    queueResults({ data: null, error: null });

    await alertBlockedProviderCreate({
      businessId: BUSINESS_ID,
      resourceType: "phone_number",
      intentId: INTENT_ID,
      clearsAt: NOW + 60_000,
    });

    expect(mocks.from).toHaveBeenCalledTimes(1);
    expect(mocks.sendRegistrationStuckAlertEmail).not.toHaveBeenCalled();
  });

  it("stays quiet when the correction stamp cannot be written", async () => {
    queueResults(
      { data: null, error: null },
      { data: null, error: { message: "write unavailable" } }
    );

    await expect(
      alertBlockedProviderCreate({
        businessId: BUSINESS_ID,
        resourceType: "phone_number",
        intentId: INTENT_ID,
        clearsAt: null,
      })
    ).resolves.toBeUndefined();
    expect(mocks.sendRegistrationStuckAlertEmail).not.toHaveBeenCalled();
  });

  it("says a paid number order never clears by itself", async () => {
    queueResults({ data: { id: INTENT_ID }, error: null });

    await alertBlockedProviderCreate({
      businessId: BUSINESS_ID,
      resourceType: "phone_number",
      intentId: INTENT_ID,
      clearsAt: null,
    });

    expect(mocks.sendRegistrationStuckAlertEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        resourceLabel: "phone number order",
        clearsInMinutes: null,
      })
    );
  });

  it("never fails the registration attempt when the stamp or the email fails", async () => {
    queueResults({ data: null, error: { message: "write unavailable" } });
    await expect(
      alertBlockedProviderCreate({
        businessId: BUSINESS_ID,
        resourceType: "messaging_profile",
        intentId: INTENT_ID,
        clearsAt: null,
      })
    ).resolves.toBeUndefined();
    expect(mocks.sendRegistrationStuckAlertEmail).not.toHaveBeenCalled();

    queueResults({ data: { id: INTENT_ID }, error: null });
    mocks.sendRegistrationStuckAlertEmail.mockRejectedValue(new Error("mail down"));
    await expect(
      alertBlockedProviderCreate({
        businessId: BUSINESS_ID,
        resourceType: "messaging_profile",
        intentId: INTENT_ID,
        clearsAt: null,
      })
    ).resolves.toBeUndefined();
  });

  it("stops waiting for a slow mail provider after eight seconds", async () => {
    queueResults({ data: { id: INTENT_ID }, error: null });
    mocks.sendRegistrationStuckAlertEmail.mockReturnValue(new Promise(() => {}));

    let settled = false;
    const pending = alertBlockedProviderCreate({
      businessId: BUSINESS_ID,
      resourceType: "messaging_profile",
      intentId: INTENT_ID,
      clearsAt: null,
    }).then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(7_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(settled).toBe(true);
  });
});

describe("alertRejectedProviderCreate", () => {
  const args = {
    businessId: BUSINESS_ID,
    eventType: "messaging_profile_create_intent",
    resourceType: "messaging_profile" as const,
    intentId: INTENT_ID,
    reason: "HTTP 401: Authentication failed",
  };

  it("emails the refusal when no earlier one was recorded in the last day", async () => {
    queueResults({ data: [], error: null });

    await alertRejectedProviderCreate(args);

    expect(chains[0].eq).toHaveBeenCalledWith("business_id", BUSINESS_ID);
    expect(chains[0].eq).toHaveBeenCalledWith("event_type", args.eventType);
    expect(chains[0].eq).toHaveBeenCalledWith("status", "rejected");
    expect(chains[0].gte).toHaveBeenCalledWith(
      "created_at",
      new Date(NOW - 24 * 60 * 60 * 1000).toISOString()
    );
    // The attempt that was just refused must not count as its own repeat.
    expect(chains[0].neq).toHaveBeenCalledWith("id", INTENT_ID);
    expect(mocks.sendRegistrationStuckAlertEmail).toHaveBeenCalledWith({
      kind: "rejected",
      businessId: BUSINESS_ID,
      resourceLabel: "messaging profile",
      intentId: INTENT_ID,
      reason: "HTTP 401: Authentication failed",
    });
  });

  it("stays quiet when the same step was already refused today", async () => {
    queueResults({ data: [{ id: "earlier" }], error: null });

    await alertRejectedProviderCreate(args);

    expect(mocks.sendRegistrationStuckAlertEmail).not.toHaveBeenCalled();
  });

  it("sends nothing, and does not throw, when the history cannot be read", async () => {
    queueResults({ data: null, error: { message: "read unavailable" } });

    await expect(alertRejectedProviderCreate(args)).resolves.toBeUndefined();

    expect(mocks.sendRegistrationStuckAlertEmail).not.toHaveBeenCalled();
  });
});
