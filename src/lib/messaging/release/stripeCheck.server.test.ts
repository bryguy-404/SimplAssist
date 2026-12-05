import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  retrieve: vi.fn(),
  list: vi.fn(),
  sessionsList: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/stripe/client", () => ({
  stripe: {
    subscriptions: { retrieve: mocks.retrieve, list: mocks.list },
    checkout: { sessions: { list: mocks.sessionsList } },
  },
}));

import { checkSubscriptionEnded } from "./stripeCheck.server";

const BUSINESS = "10000000-0000-4000-a000-000000000001";
const NOW = new Date("2027-03-01T12:00:00.000Z");
const STARTS = new Date("2026-12-05T00:00:00.000Z");
const DAY = 86_400;

function seconds(date: string) {
  return Math.floor(new Date(date).getTime() / 1000);
}

function subscription(overrides: Record<string, unknown> = {}) {
  return {
    id: "sub_1",
    customer: "cus_1",
    status: "canceled",
    ended_at: seconds("2027-01-15T00:00:00.000Z"),
    metadata: { business_id: BUSINESS },
    ...overrides,
  };
}

function check() {
  return checkSubscriptionEnded({
    businessId: BUSINESS,
    subscriptionId: "sub_1",
    customerId: "cus_1",
    automationStartsAt: STARTS,
    now: NOW,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.retrieve.mockResolvedValue(subscription());
  mocks.list.mockResolvedValue({ data: [subscription()], has_more: false });
  mocks.sessionsList.mockResolvedValue({ data: [] });
});

describe("live Stripe check before a subscription release", () => {
  it("confirms a subscription that ended more than 30 days ago", async () => {
    await expect(check()).resolves.toEqual({
      ok: true,
      endedAt: new Date("2027-01-15T00:00:00.000Z"),
    });
    // No retries and a short time limit on every call: an unclear answer is
    // a "no", and the worker's run must stay short.
    const options = { maxNetworkRetries: 0, timeout: 8_000 };
    expect(mocks.retrieve).toHaveBeenCalledWith("sub_1", undefined, options);
    expect(mocks.list).toHaveBeenCalledWith(
      { customer: "cus_1", status: "all", limit: 100 },
      options
    );
    expect(mocks.sessionsList).toHaveBeenCalledWith(
      { customer: "cus_1", status: "open", limit: 1 },
      options
    );
  });

  it("accepts an expanded customer object", async () => {
    mocks.retrieve.mockResolvedValue(subscription({ customer: { id: "cus_1" } }));
    await expect(check()).resolves.toMatchObject({ ok: true });
  });

  it("treats a Stripe outage as not now, without bothering staff", async () => {
    mocks.retrieve.mockRejectedValue(new Error("network"));
    await expect(check()).resolves.toEqual({
      ok: false,
      outcome: "stripe_unavailable",
      recheckSeconds: 3600,
      notify: false,
    });
    expect(mocks.list).not.toHaveBeenCalled();
  });

  it("hands a subscription Stripe does not know to staff", async () => {
    mocks.retrieve.mockRejectedValue({ code: "resource_missing" });
    await expect(check()).resolves.toMatchObject({
      ok: false,
      outcome: "stripe_subscription_missing",
      notify: true,
    });
  });

  it.each([
    ["a different customer", { customer: "cus_other" }],
    ["a different business in metadata", { metadata: { business_id: "x" } }],
    ["no business in metadata", { metadata: {} }],
    ["a different subscription id", { id: "sub_other" }],
  ])("refuses %s", async (_label, overrides) => {
    mocks.retrieve.mockResolvedValue(subscription(overrides));
    await expect(check()).resolves.toMatchObject({
      ok: false,
      outcome: "stripe_identity_unconfirmed",
      notify: true,
    });
  });

  it.each(["active", "past_due", "trialing", "paused", "unpaid", "incomplete"])(
    "does not release while Stripe says %s",
    async (status) => {
      mocks.retrieve.mockResolvedValue(subscription({ status }));
      await expect(check()).resolves.toMatchObject({
        ok: false,
        outcome: "subscription_not_ended",
      });
    }
  );

  it("refuses a canceled subscription without an end date", async () => {
    mocks.retrieve.mockResolvedValue(subscription({ ended_at: null }));
    await expect(check()).resolves.toMatchObject({
      ok: false,
      outcome: "stripe_end_date_missing",
      notify: true,
    });
  });

  it.each(["active", "trialing", "past_due", "incomplete", "paused", "unpaid"])(
    "keeps the number when the customer has another %s subscription",
    async (status) => {
      mocks.list.mockResolvedValue({
        data: [subscription(), subscription({ id: "sub_2", status })],
        has_more: false,
      });
      await expect(check()).resolves.toMatchObject({
        ok: false,
        outcome: "customer_has_other_subscription",
        notify: false,
      });
    }
  );

  it("ignores other subscriptions that ended earlier", async () => {
    mocks.list.mockResolvedValue({
      data: [
        subscription(),
        subscription({ id: "sub_0", ended_at: seconds("2026-06-01T00:00:00Z") }),
        subscription({ id: "sub_x", status: "incomplete_expired", ended_at: null }),
      ],
      has_more: false,
    });
    await expect(check()).resolves.toMatchObject({ ok: true });
  });

  it("refuses when another subscription ended later than the saved one", async () => {
    mocks.list.mockResolvedValue({
      data: [
        subscription(),
        subscription({ id: "sub_2", ended_at: seconds("2027-02-20T00:00:00Z") }),
      ],
      has_more: false,
    });
    await expect(check()).resolves.toMatchObject({
      ok: false,
      outcome: "subscription_record_stale",
      notify: true,
    });
  });

  it("refuses when the customer has more subscriptions than one page", async () => {
    mocks.list.mockResolvedValue({ data: [subscription()], has_more: true });
    await expect(check()).resolves.toMatchObject({
      ok: false,
      outcome: "customer_subscriptions_unclear",
    });
  });

  it("refuses when the customer's list does not contain the subscription", async () => {
    mocks.list.mockResolvedValue({ data: [], has_more: false });
    await expect(check()).resolves.toMatchObject({
      ok: false,
      outcome: "customer_subscriptions_unclear",
    });
  });

  it("treats a failed list or checkout lookup as not now", async () => {
    mocks.list.mockRejectedValue(new Error("network"));
    await expect(check()).resolves.toMatchObject({
      ok: false,
      outcome: "stripe_unavailable",
    });
    mocks.list.mockResolvedValue({ data: [subscription()], has_more: false });
    mocks.sessionsList.mockRejectedValue(new Error("network"));
    await expect(check()).resolves.toMatchObject({
      ok: false,
      outcome: "stripe_unavailable",
    });
  });

  it("waits while a checkout is open", async () => {
    mocks.sessionsList.mockResolvedValue({ data: [{ id: "cs_1" }] });
    await expect(check()).resolves.toMatchObject({
      ok: false,
      outcome: "checkout_in_progress",
      recheckSeconds: 3600,
    });
  });

  it("waits until the full 30 days have passed", async () => {
    const ended = seconds("2027-02-10T12:00:00.000Z");
    mocks.retrieve.mockResolvedValue(subscription({ ended_at: ended }));
    mocks.list.mockResolvedValue({
      data: [subscription({ ended_at: ended })],
      has_more: false,
    });
    await expect(check()).resolves.toEqual({
      ok: false,
      outcome: "waiting_period_not_elapsed",
      // 30 days after Feb 10 is Mar 12; 11 days from "now".
      recheckSeconds: 11 * DAY,
      notify: false,
    });
  });

  it("releases at exactly 30 days and not one second earlier", async () => {
    const exact = seconds("2027-01-30T12:00:00.000Z");
    mocks.retrieve.mockResolvedValue(subscription({ ended_at: exact }));
    mocks.list.mockResolvedValue({
      data: [subscription({ ended_at: exact })],
      has_more: false,
    });
    await expect(check()).resolves.toMatchObject({ ok: true });

    mocks.retrieve.mockResolvedValue(subscription({ ended_at: exact + 1 }));
    mocks.list.mockResolvedValue({
      data: [subscription({ ended_at: exact + 1 })],
      has_more: false,
    });
    await expect(check()).resolves.toMatchObject({
      ok: false,
      outcome: "waiting_period_not_elapsed",
    });
  });

  it("never auto-releases a subscription that ended before automation began", async () => {
    const old = seconds("2026-10-01T00:00:00.000Z");
    mocks.retrieve.mockResolvedValue(subscription({ ended_at: old }));
    mocks.list.mockResolvedValue({
      data: [subscription({ ended_at: old })],
      has_more: false,
    });
    await expect(check()).resolves.toMatchObject({
      ok: false,
      outcome: "ended_before_automation",
      notify: false,
    });
  });

  it("refuses an end date in the future", async () => {
    const future = seconds("2027-04-01T00:00:00.000Z");
    mocks.retrieve.mockResolvedValue(subscription({ ended_at: future }));
    mocks.list.mockResolvedValue({
      data: [subscription({ ended_at: future })],
      has_more: false,
    });
    await expect(check()).resolves.toMatchObject({
      ok: false,
      outcome: "subscription_not_ended",
    });
  });
});
