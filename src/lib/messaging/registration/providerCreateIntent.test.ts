import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  from: vi.fn(),
  alertBlockedProviderCreate: vi.fn(),
  alertRejectedProviderCreate: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: { from: mocks.from },
}));
vi.mock("./stuckIntentAlert", () => ({
  alertBlockedProviderCreate: mocks.alertBlockedProviderCreate,
  alertRejectedProviderCreate: mocks.alertRejectedProviderCreate,
}));

import { APIConnectionError, APIConnectionTimeoutError, APIError } from "telnyx";
import {
  beginProviderCreateIntent,
  ProviderCreateReconciliationRequiredError,
  readUnresolvedProviderCreateIntent,
  releaseProviderCreateIntentIfRejected,
  resolveProviderCreateIntent,
  resolveProviderCreateIntentForPayload,
  resolveProviderCreateIntents,
} from "./providerCreateIntent";

const BUSINESS_ID = "00000000-0000-4000-8000-000000000351";
const INTENT_ID = "10000000-0000-4000-8000-000000000351";
const OTHER_INTENT_ID = "20000000-0000-4000-8000-000000000351";
const SPEC = {
  eventType: "messaging_profile_create_intent",
  resourceType: "messaging_profile",
} as const;
const PHONE_NUMBER = "+15749318431";
const PHONE_SPEC = {
  eventType: "phone_number_order_create_intent",
  resourceType: "phone_number",
} as const;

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
      "insert",
      "update",
      "eq",
      "order",
      "limit",
      "maybeSingle",
      "single",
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
  vi.useRealTimers();
  chains.length = 0;
  mocks.alertBlockedProviderCreate.mockResolvedValue(undefined);
  mocks.alertRejectedProviderCreate.mockResolvedValue(undefined);
});

function providerResponseError(status: number, detail = "Name is invalid") {
  return APIError.generate(
    status,
    { errors: [{ code: "10015", detail }] },
    undefined,
    new Headers()
  );
}

describe("provider create intent fence", () => {
  it("persists and verifies the oldest intent before authorizing a provider create", async () => {
    queueResults(
      { data: null, error: null },
      { data: { id: INTENT_ID }, error: null },
      { data: { id: INTENT_ID }, error: null }
    );

    await expect(
      beginProviderCreateIntent({ businessId: BUSINESS_ID, spec: SPEC })
    ).resolves.toBe(INTENT_ID);

    expect(mocks.from).toHaveBeenCalledTimes(3);
    expect(mocks.from).toHaveBeenNthCalledWith(1, "telnyx_registration_events");
    expect(chains[1].insert).toHaveBeenCalledWith({
      business_id: BUSINESS_ID,
      event_type: SPEC.eventType,
      telnyx_resource_type: SPEC.resourceType,
      status: "started",
      raw_payload: { version: 1 },
    });
    expect(chains[2].order).toHaveBeenNthCalledWith(1, "created_at", {
      ascending: true,
    });
    expect(chains[2].order).toHaveBeenNthCalledWith(2, "id", {
      ascending: true,
    });
  });

  it("fails closed on an unresolved prior intent without inserting another", async () => {
    queueResults({ data: { id: INTENT_ID }, error: null });

    await expect(
      beginProviderCreateIntent({ businessId: BUSINESS_ID, spec: SPEC })
    ).rejects.toBeInstanceOf(ProviderCreateReconciliationRequiredError);

    expect(mocks.from).toHaveBeenCalledTimes(1);
    expect(chains[0].insert).not.toHaveBeenCalled();
  });

  it("fails closed when the database unique fence rejects a contender", async () => {
    queueResults(
      { data: null, error: null },
      { data: null, error: { message: "duplicate key value" } }
    );

    await expect(
      beginProviderCreateIntent({ businessId: BUSINESS_ID, spec: SPEC })
    ).rejects.toThrow("Could not persist messaging_profile create intent");

    expect(mocks.from).toHaveBeenCalledTimes(2);
  });

  it("rejects a contender that is not the deterministic oldest owner", async () => {
    queueResults(
      { data: null, error: null },
      { data: { id: INTENT_ID }, error: null },
      { data: { id: OTHER_INTENT_ID }, error: null }
    );

    await expect(
      beginProviderCreateIntent({ businessId: BUSINESS_ID, spec: SPEC })
    ).rejects.toBeInstanceOf(ProviderCreateReconciliationRequiredError);
  });

  it("resolves only started intents for the exact business and resource kind", async () => {
    queueResults({ error: null });

    await expect(
      resolveProviderCreateIntents({ businessId: BUSINESS_ID, spec: SPEC })
    ).resolves.toBeUndefined();

    expect(chains[0].update).toHaveBeenCalledWith({ status: "resolved" });
    expect(chains[0].eq).toHaveBeenNthCalledWith(1, "business_id", BUSINESS_ID);
    expect(chains[0].eq).toHaveBeenNthCalledWith(2, "event_type", SPEC.eventType);
    expect(chains[0].eq).toHaveBeenNthCalledWith(3, "status", "started");
  });

  it("stores exact phone-number order payload before authorizing a paid POST", async () => {
    queueResults(
      { data: null, error: null },
      { data: { id: INTENT_ID }, error: null },
      { data: { id: INTENT_ID }, error: null }
    );

    await beginProviderCreateIntent({
      businessId: BUSINESS_ID,
      spec: PHONE_SPEC,
      rawPayload: { phoneNumber: PHONE_NUMBER },
    });

    expect(chains[1].insert).toHaveBeenCalledWith({
      business_id: BUSINESS_ID,
      event_type: PHONE_SPEC.eventType,
      telnyx_resource_type: PHONE_SPEC.resourceType,
      status: "started",
      raw_payload: { phoneNumber: PHONE_NUMBER, version: 1 },
    });
  });

  it("resolves a definite provider rejection by exact intent id", async () => {
    queueResults({ data: { id: INTENT_ID }, error: null });

    await resolveProviderCreateIntent({
      businessId: BUSINESS_ID,
      spec: PHONE_SPEC,
      intentId: INTENT_ID,
    });

    expect(chains[0].update).toHaveBeenCalledWith({ status: "resolved" });
    expect(chains[0].eq).toHaveBeenNthCalledWith(1, "id", INTENT_ID);
    expect(chains[0].eq).toHaveBeenNthCalledWith(2, "business_id", BUSINESS_ID);
    expect(chains[0].eq).toHaveBeenNthCalledWith(
      3,
      "event_type",
      PHONE_SPEC.eventType
    );
    expect(chains[0].eq).toHaveBeenNthCalledWith(
      4,
      "telnyx_resource_type",
      PHONE_SPEC.resourceType
    );
    expect(chains[0].eq).toHaveBeenNthCalledWith(5, "status", "started");
  });

  it("resolves recovered ownership only for an intent carrying the same phone number", async () => {
    queueResults(
      {
        data: {
          id: INTENT_ID,
          raw_payload: { version: 1, phoneNumber: PHONE_NUMBER },
        },
        error: null,
      },
      { data: { id: INTENT_ID }, error: null }
    );

    await resolveProviderCreateIntentForPayload({
      businessId: BUSINESS_ID,
      spec: PHONE_SPEC,
      expectedPayload: { version: 1, phoneNumber: PHONE_NUMBER },
    });

    expect(mocks.from).toHaveBeenCalledTimes(2);
    expect(chains[1].eq).toHaveBeenNthCalledWith(1, "id", INTENT_ID);
  });

  it.each([
    { version: 1, phoneNumber: "+15745559999" },
    { phoneNumber: PHONE_NUMBER },
    { version: 2, phoneNumber: PHONE_NUMBER },
  ])("keeps a mismatched or unclassified intent fail-closed", async (rawPayload) => {
    queueResults({
      data: {
        id: INTENT_ID,
        raw_payload: rawPayload,
      },
      error: null,
    });

    await expect(
      resolveProviderCreateIntentForPayload({
        businessId: BUSINESS_ID,
        spec: PHONE_SPEC,
        expectedPayload: { version: 1, phoneNumber: PHONE_NUMBER },
      })
    ).rejects.toBeInstanceOf(ProviderCreateReconciliationRequiredError);

    expect(mocks.from).toHaveBeenCalledTimes(1);
    expect(chains[0].update).not.toHaveBeenCalled();
  });

  it("accepts a concurrent exact resolution only after proving the row is resolved", async () => {
    queueResults(
      { data: null, error: null },
      { data: { id: INTENT_ID, status: "resolved" }, error: null }
    );

    await expect(
      resolveProviderCreateIntent({
        businessId: BUSINESS_ID,
        spec: PHONE_SPEC,
        intentId: INTENT_ID,
      })
    ).resolves.toBeUndefined();

    expect(chains[1].select).toHaveBeenCalledWith("id, status");
  });

  it("fails closed when an exact resolve updates no row and cannot prove resolution", async () => {
    queueResults(
      { data: null, error: null },
      { data: { id: INTENT_ID, status: "started" }, error: null }
    );

    await expect(
      resolveProviderCreateIntent({
        businessId: BUSINESS_ID,
        spec: PHONE_SPEC,
        intentId: INTENT_ID,
      })
    ).rejects.toThrow("intent was not resolved");
  });

  describe("reading the unresolved earlier attempt", () => {
    it("returns the oldest started intent for the exact business and step", async () => {
      queueResults({
        data: {
          id: INTENT_ID,
          created_at: "2026-12-01T12:00:00.000Z",
          raw_payload: { phoneNumber: PHONE_NUMBER, version: 1 },
        },
        error: null,
      });

      await expect(
        readUnresolvedProviderCreateIntent({
          businessId: BUSINESS_ID,
          spec: PHONE_SPEC,
        })
      ).resolves.toEqual({
        id: INTENT_ID,
        createdAt: "2026-12-01T12:00:00.000Z",
        rawPayload: { phoneNumber: PHONE_NUMBER, version: 1 },
      });

      expect(mocks.from).toHaveBeenCalledWith("telnyx_registration_events");
      expect(chains).toHaveLength(1);
      expect(chains[0].eq.mock.calls).toEqual([
        ["business_id", BUSINESS_ID],
        ["event_type", "phone_number_order_create_intent"],
        ["status", "started"],
      ]);
      expect(chains[0].order).toHaveBeenCalledWith("created_at", {
        ascending: true,
      });
      expect(chains[0].update).not.toHaveBeenCalled();
      expect(chains[0].insert).not.toHaveBeenCalled();
    });

    it("returns null when nothing is unresolved", async () => {
      queueResults({ data: null, error: null });

      await expect(
        readUnresolvedProviderCreateIntent({
          businessId: BUSINESS_ID,
          spec: PHONE_SPEC,
        })
      ).resolves.toBeNull();
    });

    it("throws instead of reporting nothing when the read fails", async () => {
      queueResults({ data: null, error: { message: "read unavailable" } });

      await expect(
        readUnresolvedProviderCreateIntent({
          businessId: BUSINESS_ID,
          spec: PHONE_SPEC,
        })
      ).rejects.toThrow("read unavailable");
    });
  });

  describe("a Retry that meets an unresolved earlier attempt", () => {
    const NOW = Date.parse("2026-12-03T18:00:00.000Z");
    const WAIT_MS = 15 * 60_000;

    it("alerts staff once it refuses, and says it never clears by itself when no wait applies", async () => {
      vi.useFakeTimers({ now: NOW });
      queueResults({
        data: { id: INTENT_ID, created_at: "2026-12-01T00:00:00.000Z" },
        error: null,
      });

      await expect(
        beginProviderCreateIntent({
          businessId: BUSINESS_ID,
          spec: PHONE_SPEC,
          rawPayload: { phoneNumber: PHONE_NUMBER },
        })
      ).rejects.toBeInstanceOf(ProviderCreateReconciliationRequiredError);

      // A paid number order never passes a wait, however old the intent is.
      expect(mocks.alertBlockedProviderCreate).toHaveBeenCalledWith({
        businessId: BUSINESS_ID,
        resourceType: "phone_number",
        intentId: INTENT_ID,
        clearsAt: null,
      });
      expect(mocks.from).toHaveBeenCalledTimes(1);
      expect(chains[0].update).not.toHaveBeenCalled();
    });

    it("keeps refusing inside the wait and tells staff when it lifts", async () => {
      vi.useFakeTimers({ now: NOW });
      const startedAt = NOW - WAIT_MS + 60_000;
      queueResults({
        data: { id: INTENT_ID, created_at: new Date(startedAt).toISOString() },
        error: null,
      });

      await expect(
        beginProviderCreateIntent({
          businessId: BUSINESS_ID,
          spec: SPEC,
          abandonUnresolvedAfterMs: WAIT_MS,
        })
      ).rejects.toBeInstanceOf(ProviderCreateReconciliationRequiredError);

      expect(mocks.alertBlockedProviderCreate).toHaveBeenCalledWith({
        businessId: BUSINESS_ID,
        resourceType: "messaging_profile",
        intentId: INTENT_ID,
        clearsAt: startedAt + WAIT_MS,
      });
      expect(mocks.from).toHaveBeenCalledTimes(1);
    });

    it("retires an intent past the wait and authorizes exactly one fresh create", async () => {
      vi.useFakeTimers({ now: NOW });
      queueResults(
        {
          data: {
            id: OTHER_INTENT_ID,
            created_at: new Date(NOW - WAIT_MS).toISOString(),
          },
          error: null,
        },
        { error: null },
        { data: { id: INTENT_ID }, error: null },
        { data: { id: INTENT_ID }, error: null }
      );

      await expect(
        beginProviderCreateIntent({
          businessId: BUSINESS_ID,
          spec: SPEC,
          abandonUnresolvedAfterMs: WAIT_MS,
        })
      ).resolves.toBe(INTENT_ID);

      expect(chains[1].update).toHaveBeenCalledWith(
        expect.objectContaining({ status: "abandoned" })
      );
      expect(chains[1].eq).toHaveBeenCalledWith("id", OTHER_INTENT_ID);
      expect(chains[1].eq).toHaveBeenCalledWith("status", "started");
      expect(chains[2].insert).toHaveBeenCalledTimes(1);
      expect(mocks.alertBlockedProviderCreate).not.toHaveBeenCalled();
    });

    it("retires an old intent when the caller's proof names that same intent", async () => {
      vi.useFakeTimers({ now: NOW });
      queueResults(
        {
          data: {
            id: OTHER_INTENT_ID,
            created_at: new Date(NOW - WAIT_MS).toISOString(),
          },
          error: null,
        },
        { error: null },
        { data: { id: INTENT_ID }, error: null },
        { data: { id: INTENT_ID }, error: null }
      );

      await expect(
        beginProviderCreateIntent({
          businessId: BUSINESS_ID,
          spec: PHONE_SPEC,
          rawPayload: { phoneNumber: PHONE_NUMBER },
          abandonUnresolvedAfterMs: WAIT_MS,
          abandonUnresolvedIntentId: OTHER_INTENT_ID,
        })
      ).resolves.toBe(INTENT_ID);

      expect(chains[1].update).toHaveBeenCalledWith(
        expect.objectContaining({ status: "abandoned" })
      );
      expect(chains[1].eq).toHaveBeenCalledWith("id", OTHER_INTENT_ID);
      expect(mocks.alertBlockedProviderCreate).not.toHaveBeenCalled();
    });

    it("keeps refusing, with no promise to clear, when the proof was about a different intent", async () => {
      vi.useFakeTimers({ now: NOW });
      // Another request replaced the intent after the caller ran its proof.
      queueResults({
        data: {
          id: INTENT_ID,
          created_at: new Date(NOW - WAIT_MS * 10).toISOString(),
        },
        error: null,
      });

      await expect(
        beginProviderCreateIntent({
          businessId: BUSINESS_ID,
          spec: PHONE_SPEC,
          rawPayload: { phoneNumber: PHONE_NUMBER },
          abandonUnresolvedAfterMs: WAIT_MS,
          abandonUnresolvedIntentId: OTHER_INTENT_ID,
        })
      ).rejects.toBeInstanceOf(ProviderCreateReconciliationRequiredError);

      expect(mocks.from).toHaveBeenCalledTimes(1);
      expect(chains[0].update).not.toHaveBeenCalled();
      expect(mocks.alertBlockedProviderCreate).toHaveBeenCalledWith({
        businessId: BUSINESS_ID,
        resourceType: "phone_number",
        intentId: INTENT_ID,
        clearsAt: null,
      });
    });

    it("fails closed when the stale intent cannot be retired", async () => {
      vi.useFakeTimers({ now: NOW });
      queueResults(
        {
          data: {
            id: OTHER_INTENT_ID,
            created_at: new Date(NOW - WAIT_MS - 1).toISOString(),
          },
          error: null,
        },
        { error: { message: "write unavailable" } }
      );

      await expect(
        beginProviderCreateIntent({
          businessId: BUSINESS_ID,
          spec: SPEC,
          abandonUnresolvedAfterMs: WAIT_MS,
        })
      ).rejects.toThrow("Could not retire stale messaging_profile create intent");

      expect(mocks.from).toHaveBeenCalledTimes(2);
    });

    it("refuses when the intent's age cannot be read", async () => {
      queueResults({ data: { id: INTENT_ID, created_at: null }, error: null });

      await expect(
        beginProviderCreateIntent({
          businessId: BUSINESS_ID,
          spec: SPEC,
          abandonUnresolvedAfterMs: WAIT_MS,
        })
      ).rejects.toBeInstanceOf(ProviderCreateReconciliationRequiredError);

      expect(mocks.from).toHaveBeenCalledTimes(1);
    });
  });

  describe("releasing the fence after a failed provider create", () => {
    it.each([400, 401, 402, 403, 404, 405, 422, 429])(
      "releases on a definite HTTP %i refusal and alerts staff",
      async (status) => {
        queueResults({ data: { id: INTENT_ID }, error: null });

        await expect(
          releaseProviderCreateIntentIfRejected({
            businessId: BUSINESS_ID,
            spec: SPEC,
            intentId: INTENT_ID,
            providerError: providerResponseError(status),
          })
        ).resolves.toBe(true);

        expect(chains[0].update).toHaveBeenCalledWith({
          status: "rejected",
          rejection_reason: `HTTP ${status}: Name is invalid`,
        });
        expect(chains[0].eq).toHaveBeenCalledWith("id", INTENT_ID);
        expect(chains[0].eq).toHaveBeenCalledWith("business_id", BUSINESS_ID);
        expect(chains[0].eq).toHaveBeenCalledWith("status", "started");
        expect(mocks.alertRejectedProviderCreate).toHaveBeenCalledWith({
          businessId: BUSINESS_ID,
          eventType: SPEC.eventType,
          resourceType: "messaging_profile",
          intentId: INTENT_ID,
          reason: `HTTP ${status}: Name is invalid`,
        });
      }
    );

    it.each([
      ["a request timeout answer", () => providerResponseError(408)],
      ["a conflict", () => providerResponseError(409)],
      ["a server error", () => providerResponseError(500)],
      ["a gateway error", () => providerResponseError(502)],
      ["a dropped connection", () => new APIConnectionError({ message: "reset" })],
      ["a client timeout", () => new APIConnectionTimeoutError()],
      ["a response the app could not use", () => new Error("invalid id")],
      [
        "a look-alike object that is not a provider response",
        () => ({ status: 422, error: { errors: [] } }),
      ],
    ])("keeps the fence on %s", async (_label, makeError) => {
      queueResults({ data: { id: INTENT_ID }, error: null });

      await expect(
        releaseProviderCreateIntentIfRejected({
          businessId: BUSINESS_ID,
          spec: SPEC,
          intentId: INTENT_ID,
          providerError: makeError(),
        })
      ).resolves.toBe(false);

      expect(mocks.from).not.toHaveBeenCalled();
      expect(mocks.alertRejectedProviderCreate).not.toHaveBeenCalled();
    });

    it("stays quiet when another attempt already settled the intent", async () => {
      queueResults({ data: null, error: null });

      await expect(
        releaseProviderCreateIntentIfRejected({
          businessId: BUSINESS_ID,
          spec: SPEC,
          intentId: INTENT_ID,
          providerError: providerResponseError(422),
        })
      ).resolves.toBe(false);

      expect(mocks.alertRejectedProviderCreate).not.toHaveBeenCalled();
    });

    it("leaves the fence in place, without throwing, when the release cannot be saved", async () => {
      queueResults({ data: null, error: { message: "write unavailable" } });
      const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});

      await expect(
        releaseProviderCreateIntentIfRejected({
          businessId: BUSINESS_ID,
          spec: SPEC,
          intentId: INTENT_ID,
          providerError: providerResponseError(422),
        })
      ).resolves.toBe(false);

      expect(mocks.alertRejectedProviderCreate).not.toHaveBeenCalled();
      errorLog.mockRestore();
    });
  });
});
