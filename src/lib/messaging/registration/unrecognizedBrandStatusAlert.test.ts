import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  from: vi.fn(),
  sendBrandStatusUnrecognizedAlertEmail: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: { from: mocks.from },
}));
vi.mock("@/lib/email/brandStatusUnrecognizedAlert", () => ({
  sendBrandStatusUnrecognizedAlertEmail:
    mocks.sendBrandStatusUnrecognizedAlertEmail,
}));

import {
  alertUnrecognizedBrandStatus,
  BRAND_STATUS_UNRECOGNIZED_EVENT,
} from "./unrecognizedBrandStatusAlert";

const BUSINESS_ID = "00000000-0000-4000-8000-000000000471";
const BRAND_ID = "4b20019d-e93e-4000-8000-000000000471";
const RECORD_ID = "10000000-0000-4000-8000-000000000471";
const OTHER_RECORD_ID = "10000000-0000-4000-8000-000000000472";
const SHAPE = "identityStatus=UNVERIFIED status=OK";

type QueryChain = Record<string, ReturnType<typeof vi.fn>>;
const chains: QueryChain[] = [];

function queueResults(...results: unknown[]) {
  const queue = [...results];
  chains.length = 0;
  mocks.from.mockImplementation(() => {
    const result = queue.shift() ?? {
      data: null,
      error: { message: "unexpected query" },
    };
    const chain: QueryChain = {};
    for (const method of [
      "select",
      "insert",
      "update",
      "delete",
      "eq",
      "order",
      "limit",
      "single",
      "maybeSingle",
    ]) {
      chain[method] = vi.fn(() => chain);
    }
    const promise =
      result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
    promise.catch(() => undefined);
    Object.assign(chain, {
      then: promise.then.bind(promise),
      catch: promise.catch.bind(promise),
    });
    chains.push(chain);
    return chain;
  });
}

const unknownStatus = {
  businessId: BUSINESS_ID,
  brandId: BRAND_ID,
  identityStatus: "UNVERIFIED",
  status: "OK",
  source: "webhook" as const,
};

const noEarlierRecord = { data: [], error: null };
const recorded = { data: { id: RECORD_ID }, error: null };
const firstIsOurs = { data: { id: RECORD_ID }, error: null };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.sendBrandStatusUnrecognizedAlertEmail.mockResolvedValue(true);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("alertUnrecognizedBrandStatus", () => {
  it("records the status, then emails staff once", async () => {
    queueResults(noEarlierRecord, recorded, firstIsOurs);

    await alertUnrecognizedBrandStatus(unknownStatus);

    expect(mocks.from).toHaveBeenCalledTimes(3);
    for (const call of mocks.from.mock.calls) {
      expect(call).toEqual(["telnyx_registration_events"]);
    }
    // 1. Has staff already been told about this brand and this status?
    expect(chains[0].eq.mock.calls).toEqual([
      ["business_id", BUSINESS_ID],
      ["event_type", BRAND_STATUS_UNRECOGNIZED_EVENT],
      ["telnyx_resource_id", BRAND_ID],
      ["status", SHAPE],
    ]);
    expect(chains[0].limit).toHaveBeenCalledExactlyOnceWith(1);
    // 2. Record it before sending. No customer details go into the row.
    expect(chains[1].insert).toHaveBeenCalledExactlyOnceWith({
      business_id: BUSINESS_ID,
      event_type: "brand_status_unrecognized",
      telnyx_resource_type: "brand",
      telnyx_resource_id: BRAND_ID,
      status: SHAPE,
      raw_payload: { source: "webhook", statusShape: SHAPE },
    });
    // 3. Only the earliest record sends.
    expect(chains[2].order.mock.calls).toEqual([
      ["created_at", { ascending: true }],
      ["id", { ascending: true }],
    ]);
    expect(
      mocks.sendBrandStatusUnrecognizedAlertEmail
    ).toHaveBeenCalledExactlyOnceWith({
      businessId: BUSINESS_ID,
      brandId: BRAND_ID,
      statusShape: SHAPE,
    });
  });

  it("stays quiet when this brand and status were already reported", async () => {
    queueResults({ data: [{ id: OTHER_RECORD_ID }], error: null });

    await alertUnrecognizedBrandStatus(unknownStatus);

    expect(mocks.from).toHaveBeenCalledTimes(1);
    expect(mocks.sendBrandStatusUnrecognizedAlertEmail).not.toHaveBeenCalled();
  });

  it("reports a different unknown status for the same brand separately", async () => {
    queueResults(noEarlierRecord, recorded, firstIsOurs);

    await alertUnrecognizedBrandStatus({
      ...unknownStatus,
      identityStatus: null,
      status: "Suspended!",
      source: "status_check",
    });

    expect(chains[0].eq).toHaveBeenCalledWith(
      "status",
      "identityStatus=none status=SUSPENDED_"
    );
    expect(chains[1].insert).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        status: "identityStatus=none status=SUSPENDED_",
        raw_payload: {
          source: "status_check",
          statusShape: "identityStatus=none status=SUSPENDED_",
        },
      })
    );
    expect(mocks.sendBrandStatusUnrecognizedAlertEmail).toHaveBeenCalledOnce();
  });

  it("lets only the first of two simultaneous deliveries send", async () => {
    queueResults(noEarlierRecord, recorded, {
      data: { id: OTHER_RECORD_ID },
      error: null,
    });

    await alertUnrecognizedBrandStatus(unknownStatus);

    expect(mocks.sendBrandStatusUnrecognizedAlertEmail).not.toHaveBeenCalled();
  });

  it.each([
    ["approved", { identityStatus: "VERIFIED", status: "OK" }],
    ["rejected", { identityStatus: "UNVERIFIED", status: "REGISTRATION_FAILED" }],
    ["still pending", { identityStatus: "UNVERIFIED", status: "REGISTRATION_PENDING" }],
    ["a heartbeat", { identityStatus: null, status: "OK" }],
    ["a delivery with no status at all", { identityStatus: null, status: null }],
  ])("does nothing for a status the mapper understands: %s", async (_label, status) => {
    queueResults();

    await alertUnrecognizedBrandStatus({ ...unknownStatus, ...status });

    expect(mocks.from).not.toHaveBeenCalled();
    expect(mocks.sendBrandStatusUnrecognizedAlertEmail).not.toHaveBeenCalled();
  });

  it.each([null, undefined, "", "   "])(
    "does nothing without a brand to name (%j)",
    async (brandId) => {
      queueResults();

      await alertUnrecognizedBrandStatus({ ...unknownStatus, brandId });

      expect(mocks.from).not.toHaveBeenCalled();
      expect(mocks.sendBrandStatusUnrecognizedAlertEmail).not.toHaveBeenCalled();
    }
  );

  it("releases its record when the email could not be sent, so a later sighting retries", async () => {
    mocks.sendBrandStatusUnrecognizedAlertEmail.mockResolvedValue(false);
    queueResults(noEarlierRecord, recorded, firstIsOurs, {
      data: null,
      error: null,
    });

    await alertUnrecognizedBrandStatus(unknownStatus);

    expect(mocks.from).toHaveBeenCalledTimes(4);
    expect(chains[3].update).toHaveBeenCalledExactlyOnceWith({
      status: "alert_not_sent",
    });
    expect(chains[3].eq.mock.calls).toEqual([
      ["id", RECORD_ID],
      ["business_id", BUSINESS_ID],
      ["event_type", BRAND_STATUS_UNRECOGNIZED_EVENT],
    ]);
    expect(chains[3].delete).not.toHaveBeenCalled();
  });

  it.each([
    ["the history read fails", [{ data: null, error: { message: "down" } }]],
    ["the record cannot be written", [noEarlierRecord, { data: null, error: { message: "down" } }]],
    ["the order read fails", [noEarlierRecord, recorded, { data: null, error: { message: "down" } }]],
    ["the database throws", [new Error("connection reset")]],
  ])("never throws and never emails when %s", async (_label, results) => {
    queueResults(...results);

    await expect(
      alertUnrecognizedBrandStatus(unknownStatus)
    ).resolves.toBeUndefined();

    expect(mocks.sendBrandStatusUnrecognizedAlertEmail).not.toHaveBeenCalled();
  });

  it("never throws when the email sender itself throws", async () => {
    mocks.sendBrandStatusUnrecognizedAlertEmail.mockRejectedValue(
      new Error("provider down")
    );
    queueResults(noEarlierRecord, recorded, firstIsOurs);

    await expect(
      alertUnrecognizedBrandStatus(unknownStatus)
    ).resolves.toBeUndefined();
  });

  it("gives up waiting after eight seconds instead of stalling the caller", async () => {
    vi.useFakeTimers();
    mocks.sendBrandStatusUnrecognizedAlertEmail.mockReturnValue(
      new Promise(() => undefined)
    );
    queueResults(noEarlierRecord, recorded, firstIsOurs);

    let settled = false;
    const pending = alertUnrecognizedBrandStatus(unknownStatus).then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(7_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(settled).toBe(true);
  });
});
