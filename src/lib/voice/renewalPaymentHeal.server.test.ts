import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;

const state = vi.hoisted(() => ({
  projections: [] as Record<string, unknown>[],
  payments: [] as Record<string, unknown>[],
  businesses: [] as Record<string, unknown>[],
  failing: new Set<string>(),
  queries: [] as string[],
  retrieve: vi.fn(),
  syncStripeSubscription: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/stripe/client", () => ({
  stripe: { subscriptions: { retrieve: state.retrieve } },
}));
vi.mock("@/lib/stripe/subscriptionSync", () => ({
  syncStripeSubscription: state.syncStripeSubscription,
}));
vi.mock("@/lib/supabase/admin", () => {
  const rowsFor = (table: string) =>
    table === "voice_billing_projection"
      ? state.projections
      : table === "voice_billing_payments"
        ? state.payments
        : state.businesses;

  function query(table: string) {
    const filters: Array<(row: Row) => boolean> = [];
    let limit = Number.POSITIVE_INFINITY;
    let sort: { column: string; ascending: boolean } | null = null;
    // Ids compare as text (as the database compares uuids); the rest of the
    // compared columns are timestamps.
    const time = (value: unknown) => Date.parse(String(value));
    const compare = (column: string, a: unknown, b: unknown) =>
      column === "business_id" || column === "id"
        ? String(a).localeCompare(String(b))
        : time(a) - time(b);
    const chain = {
      select: () => chain,
      eq: (column: string, value: unknown) => {
        filters.push((row) => row[column] === value);
        return chain;
      },
      is: (column: string, value: unknown) => {
        filters.push((row) => (row[column] ?? null) === value);
        return chain;
      },
      not: (column: string, _operator: string, value: unknown) => {
        filters.push((row) => (row[column] ?? null) !== value);
        return chain;
      },
      in: (column: string, values: unknown[]) => {
        filters.push((row) => values.includes(row[column]));
        return chain;
      },
      lte: (column: string, value: string) => {
        filters.push((row) => time(row[column]) <= time(value));
        return chain;
      },
      gte: (column: string, value: string) => {
        filters.push((row) => time(row[column]) >= time(value));
        return chain;
      },
      gt: (column: string, value: string) => {
        filters.push((row) => compare(column, row[column], value) > 0);
        return chain;
      },
      order: (column: string, options: { ascending: boolean }) => {
        sort = { column, ascending: options.ascending };
        return chain;
      },
      limit: (count: number) => {
        limit = count;
        return chain;
      },
      then: (
        resolve: (value: unknown) => unknown,
        reject: (reason: unknown) => unknown,
      ) => {
        state.queries.push(table);
        const result = state.failing.has(table)
          ? { data: null, error: { message: "down" } }
          : (() => {
              let rows = rowsFor(table).filter((row) =>
                filters.every((f) => f(row)),
              );
              if (sort) {
                const { column, ascending } = sort;
                rows = [...rows].sort(
                  (a, b) =>
                    compare(column, a[column], b[column]) * (ascending ? 1 : -1),
                );
              }
              return { data: rows.slice(0, limit), error: null };
            })();
        return Promise.resolve(result).then(resolve, reject);
      },
    };
    return chain;
  }

  return { supabaseAdmin: { from: (table: string) => query(table) } };
});

import {
  MAX_RENEWAL_CHECKS_PER_PASS,
  healUnrecordedVoiceRenewalPayments,
} from "./renewalPaymentHeal.server";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const BUSINESS = "10000000-0000-4000-8000-000000000001";

// Every test starts far past the previous one, so the ten-minute pass
// throttle and the per-account schedule (module state) never carry over.
let clock = Date.parse("2027-01-01T00:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

function account(
  id: string,
  periodStart: number,
  overrides: Row = {},
): { projection: Row; subscriptionId: string } {
  const subscriptionId = `sub_${id.replaceAll("-", "").slice(-12)}`;
  const projection = {
    business_id: id,
    subscription_id: subscriptionId,
    plan: "full",
    status: "active",
    verified_at: iso(periodStart - 30 * DAY),
    period_start: iso(periodStart),
    period_end: iso(periodStart + 30 * DAY),
    ...overrides,
  };
  state.projections.push(projection);
  state.businesses.push({
    id,
    deleted_at: null,
    owner_id: "owner",
    billing_mode: "stripe",
  });
  return { projection, subscriptionId };
}

function stripeSubscription(
  projection: Row,
  overrides: Record<string, unknown> = {},
) {
  return {
    id: projection.subscription_id,
    status: "active",
    metadata: { business_id: projection.business_id },
    latest_invoice: { id: "in_renewal", status: "paid" },
    items: {
      data: [
        {
          current_period_start: Date.parse(String(projection.period_start)) / 1000,
          current_period_end: Date.parse(String(projection.period_end)) / 1000,
        },
      ],
    },
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  clock += 400 * DAY;
  vi.setSystemTime(clock);
  state.projections.length = 0;
  state.payments.length = 0;
  state.businesses.length = 0;
  state.failing.clear();
  state.queries.length = 0;
  state.syncStripeSubscription.mockResolvedValue({ businessId: BUSINESS });
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("healing a lost renewal payment message", () => {
  it("re-syncs an account Stripe says has paid but that has no payment proof", async () => {
    const { projection, subscriptionId } = account(BUSINESS, clock - 3 * HOUR);
    state.retrieve.mockResolvedValue(stripeSubscription(projection));

    await healUnrecordedVoiceRenewalPayments();

    expect(state.retrieve).toHaveBeenCalledExactlyOnceWith(subscriptionId, {
      expand: ["latest_invoice"],
    });
    expect(state.syncStripeSubscription).toHaveBeenCalledOnce();
    const [synced, options] = state.syncStripeSubscription.mock.calls[0];
    expect(synced.id).toBe(subscriptionId);
    // Passed on in the shape a webhook delivers: the invoice as an id.
    expect(synced.latest_invoice).toBe("in_renewal");
    expect(options).toEqual({ businessId: BUSINESS });
  });

  it("makes no Stripe call for a month that already has payment proof", async () => {
    const { projection } = account(BUSINESS, clock - 3 * HOUR);
    state.payments.push({
      business_id: BUSINESS,
      subscription_id: projection.subscription_id,
      period_start: projection.period_start,
      period_end: projection.period_end,
    });

    await healUnrecordedVoiceRenewalPayments();

    expect(state.retrieve).not.toHaveBeenCalled();
    expect(state.syncStripeSubscription).not.toHaveBeenCalled();
  });

  it("does not count proof for an earlier month as proof for this one", async () => {
    const { projection } = account(BUSINESS, clock - 3 * HOUR);
    state.payments.push({
      business_id: BUSINESS,
      subscription_id: projection.subscription_id,
      period_start: iso(clock - 3 * HOUR - 30 * DAY),
      period_end: projection.period_start,
    });
    state.retrieve.mockResolvedValue(stripeSubscription(projection));

    await healUnrecordedVoiceRenewalPayments();

    expect(state.syncStripeSubscription).toHaveBeenCalledOnce();
  });

  it("leaves a renewal alone during the normal wait for Stripe to charge", async () => {
    account(BUSINESS, clock - 90 * 60 * 1000);

    await healUnrecordedVoiceRenewalPayments();

    expect(state.retrieve).not.toHaveBeenCalled();
  });

  it("touches nothing when Stripe agrees the invoice is not paid yet", async () => {
    const { projection } = account(BUSINESS, clock - 3 * HOUR);
    state.retrieve.mockResolvedValue(
      stripeSubscription(projection, {
        latest_invoice: { id: "in_renewal", status: "open" },
      }),
    );

    await healUnrecordedVoiceRenewalPayments();

    expect(state.retrieve).toHaveBeenCalledOnce();
    // No sync: it would only flip billing to "pending" for a moment.
    expect(state.syncStripeSubscription).not.toHaveBeenCalled();
  });

  it("syncs when Stripe says the subscription is no longer active, so a real non-payment still pauses", async () => {
    const { projection } = account(BUSINESS, clock - 3 * HOUR);
    state.retrieve.mockResolvedValue(
      stripeSubscription(projection, {
        status: "past_due",
        latest_invoice: { id: "in_renewal", status: "open" },
      }),
    );

    await healUnrecordedVoiceRenewalPayments();

    expect(state.syncStripeSubscription).toHaveBeenCalledOnce();
    expect(state.syncStripeSubscription.mock.calls[0][0].status).toBe("past_due");
  });

  it("re-syncs an account whose month ended without Stripe's renewal reaching us", async () => {
    const start = clock - 30 * DAY - HOUR;
    const { projection } = account(BUSINESS, start);
    state.retrieve.mockResolvedValue(
      stripeSubscription(projection, {
        latest_invoice: { id: "in_next", status: "draft" },
        items: {
          data: [
            {
              current_period_start: (start + 30 * DAY) / 1000,
              current_period_end: (start + 60 * DAY) / 1000,
            },
          ],
        },
      }),
    );

    await healUnrecordedVoiceRenewalPayments();

    expect(state.syncStripeSubscription).toHaveBeenCalledOnce();
  });

  it("never acts on a subscription that belongs to another business", async () => {
    const { projection } = account(BUSINESS, clock - 3 * HOUR);
    state.retrieve.mockResolvedValue(
      stripeSubscription(projection, { metadata: { business_id: "someone-else" } }),
    );

    await healUnrecordedVoiceRenewalPayments();

    expect(state.syncStripeSubscription).not.toHaveBeenCalled();
  });

  it.each([
    ["a deleted account", { deleted_at: "2026-01-01T00:00:00.000Z" }],
    ["an account with no owner", { owner_id: null }],
    ["a partner-billed account", { billing_mode: "invoiced" }],
  ])("skips %s", async (_label, businessOverrides) => {
    account(BUSINESS, clock - 3 * HOUR);
    Object.assign(state.businesses[0], businessOverrides);

    await healUnrecordedVoiceRenewalPayments();

    expect(state.retrieve).not.toHaveBeenCalled();
  });

  it.each([
    ["not on Pro", { plan: "sms_and_chat" }],
    ["not active", { status: "past_due" }],
    ["never verified", { verified_at: null }],
    ["without a usable subscription id", { subscription_id: "not-a-subscription" }],
  ])("ignores an account that is %s", async (_label, projectionOverrides) => {
    account(BUSINESS, clock - 3 * HOUR, projectionOverrides);

    await healUnrecordedVoiceRenewalPayments();

    expect(state.retrieve).not.toHaveBeenCalled();
  });
});

describe("keeping the self-heal bounded", () => {
  it("does real work at most once every ten minutes", async () => {
    await healUnrecordedVoiceRenewalPayments();
    const firstPassQueries = state.queries.length;
    expect(firstPassQueries).toBeGreaterThan(0);

    vi.setSystemTime(clock + 9 * 60 * 1000);
    await healUnrecordedVoiceRenewalPayments();
    expect(state.queries.length).toBe(firstPassQueries);

    vi.setSystemTime(clock + 11 * 60 * 1000);
    await healUnrecordedVoiceRenewalPayments();
    expect(state.queries.length).toBeGreaterThan(firstPassQueries);
  });

  it("asks Stripe about only a few accounts per pass", async () => {
    for (let index = 0; index < MAX_RENEWAL_CHECKS_PER_PASS + 4; index++) {
      const id = `10000000-0000-4000-8000-0000000001${String(index).padStart(2, "0")}`;
      account(id, clock - 3 * HOUR - index * 1000);
    }
    state.retrieve.mockImplementation(async (subscriptionId: string) =>
      stripeSubscription(
        state.projections.find((row) => row.subscription_id === subscriptionId)!,
        { latest_invoice: { id: "in_renewal", status: "open" } },
      ),
    );

    await healUnrecordedVoiceRenewalPayments();
    expect(state.retrieve).toHaveBeenCalledTimes(MAX_RENEWAL_CHECKS_PER_PASS);

    // The rest get their turn on the next pass; nobody is asked twice.
    vi.setSystemTime(clock + 11 * 60 * 1000);
    await healUnrecordedVoiceRenewalPayments();
    expect(state.retrieve).toHaveBeenCalledTimes(MAX_RENEWAL_CHECKS_PER_PASS + 4);
    const asked = state.retrieve.mock.calls.map(([id]) => id);
    expect(new Set(asked).size).toBe(asked.length);
  });

  it("re-asks about the same unpaid month no more than hourly", async () => {
    const { projection } = account(BUSINESS, clock - 3 * HOUR);
    state.retrieve.mockResolvedValue(
      stripeSubscription(projection, {
        latest_invoice: { id: "in_renewal", status: "open" },
      }),
    );

    for (let minutes = 0; minutes <= 55; minutes += 11) {
      vi.setSystemTime(clock + minutes * 60 * 1000);
      await healUnrecordedVoiceRenewalPayments();
    }
    expect(state.retrieve).toHaveBeenCalledOnce();

    vi.setSystemTime(clock + 66 * 60 * 1000);
    await healUnrecordedVoiceRenewalPayments();
    expect(state.retrieve).toHaveBeenCalledTimes(2);
  });

  it("comes straight back after a failed check, then falls back to hourly if it keeps failing", async () => {
    account(BUSINESS, clock - 3 * HOUR);
    state.retrieve.mockRejectedValue(new Error("stripe down"));

    // First attempt plus three quick retries on consecutive passes.
    for (let pass = 0; pass < 4; pass++) {
      vi.setSystemTime(clock + pass * 11 * 60 * 1000);
      await expect(healUnrecordedVoiceRenewalPayments()).resolves.toBeUndefined();
    }
    expect(state.retrieve).toHaveBeenCalledTimes(4);

    // Still failing: no longer retried every pass.
    vi.setSystemTime(clock + 4 * 11 * 60 * 1000);
    await healUnrecordedVoiceRenewalPayments();
    expect(state.retrieve).toHaveBeenCalledTimes(4);
    expect(console.error).toHaveBeenCalled();
  });

  it("retries a failed sync on the next pass, because a half-done sync blocks answering", async () => {
    const { projection } = account(BUSINESS, clock - 3 * HOUR);
    state.retrieve.mockResolvedValue(stripeSubscription(projection));
    state.syncStripeSubscription
      .mockRejectedValueOnce(new Error("voice_billing_reconciliation_unavailable"))
      .mockResolvedValueOnce({ businessId: BUSINESS });

    await healUnrecordedVoiceRenewalPayments();
    vi.setSystemTime(clock + 11 * 60 * 1000);
    await healUnrecordedVoiceRenewalPayments();

    expect(state.syncStripeSubscription).toHaveBeenCalledTimes(2);
  });

  it("carries on to the next account when one check fails", async () => {
    const first = account("10000000-0000-4000-8000-000000000201", clock - 3 * HOUR);
    const second = account("10000000-0000-4000-8000-000000000202", clock - 4 * HOUR);
    state.retrieve.mockImplementation(async (subscriptionId: string) => {
      if (subscriptionId === first.subscriptionId) throw new Error("stripe down");
      return stripeSubscription(second.projection);
    });

    await healUnrecordedVoiceRenewalPayments();

    expect(state.syncStripeSubscription).toHaveBeenCalledOnce();
    expect(state.syncStripeSubscription.mock.calls[0][0].id).toBe(
      second.subscriptionId,
    );
  });

  it("reports a failed database look so the next tick retries it", async () => {
    state.failing.add("voice_billing_projection");
    await expect(healUnrecordedVoiceRenewalPayments()).rejects.toThrow(
      "voice_renewal_heal_lookup_failed",
    );

    // Not throttled by the failed pass.
    state.failing.clear();
    const { projection } = account(BUSINESS, clock - 3 * HOUR);
    state.retrieve.mockResolvedValue(stripeSubscription(projection));
    await healUnrecordedVoiceRenewalPayments();
    expect(state.syncStripeSubscription).toHaveBeenCalledOnce();
  });
});

describe("never starving an account behind newer ones", () => {
  const idFor = (index: number) =>
    `20000000-0000-4000-8000-${String(index).padStart(12, "0")}`;

  function payFor(projection: Row) {
    state.payments.push({
      business_id: projection.business_id,
      subscription_id: projection.subscription_id,
      period_start: projection.period_start,
      period_end: projection.period_end,
    });
  }

  it("finds an older unpaid-looking account behind hundreds of newer, already proven renewals", async () => {
    // 250 newer renewals, all with payment proof.
    for (let index = 0; index < 250; index++) {
      payFor(account(idFor(index), clock - 3 * HOUR - index * 1000).projection);
    }
    // One much older month with no proof. By renewal date it sorts last, and
    // by id it sits in the last page.
    const stale = account(idFor(999), clock - 20 * DAY);
    state.retrieve.mockResolvedValue(stripeSubscription(stale.projection));

    await healUnrecordedVoiceRenewalPayments();

    expect(state.retrieve).toHaveBeenCalledExactlyOnceWith(
      stale.subscriptionId,
      { expand: ["latest_invoice"] },
    );
    expect(state.syncStripeSubscription).toHaveBeenCalledOnce();
  });

  it("finds an ended month behind hundreds of dead rows that ended more recently", async () => {
    // Deleted accounts keep their old rows for ever.
    for (let index = 0; index < 250; index++) {
      const id = idFor(index);
      account(id, clock - 30 * DAY - HOUR - index * 1000);
      state.businesses.find((business) => business.id === id)!.deleted_at =
        iso(clock - DAY);
    }
    const start = clock - 45 * DAY;
    const live = account(idFor(999), start);
    state.retrieve.mockResolvedValue(
      stripeSubscription(live.projection, {
        items: {
          data: [
            {
              current_period_start: (start + 30 * DAY) / 1000,
              current_period_end: (start + 60 * DAY) / 1000,
            },
          ],
        },
      }),
    );

    await healUnrecordedVoiceRenewalPayments();

    expect(state.retrieve).toHaveBeenCalledExactlyOnceWith(
      live.subscriptionId,
      { expand: ["latest_invoice"] },
    );
    expect(state.syncStripeSubscription).toHaveBeenCalledOnce();
  });

  it("asks about the accounts that have waited longest first, whatever their ids", async () => {
    const total = MAX_RENEWAL_CHECKS_PER_PASS + 3;
    const accounts = [];
    for (let index = 0; index < total; index++) {
      // Higher id = older month, so id order is the reverse of need order.
      accounts.push(account(idFor(index), clock - 3 * HOUR - index * HOUR));
    }
    state.retrieve.mockImplementation(async (subscriptionId: string) =>
      stripeSubscription(
        state.projections.find((row) => row.subscription_id === subscriptionId)!,
        { latest_invoice: { id: "in_renewal", status: "open" } },
      ),
    );

    await healUnrecordedVoiceRenewalPayments();

    const oldestFirst = [...accounts].reverse().map((a) => a.subscriptionId);
    expect(state.retrieve.mock.calls.map(([id]) => id)).toEqual(
      oldestFirst.slice(0, MAX_RENEWAL_CHECKS_PER_PASS),
    );

    // The newer ones are not forgotten: they follow on the next pass.
    vi.setSystemTime(clock + 11 * 60 * 1000);
    await healUnrecordedVoiceRenewalPayments();
    expect(state.retrieve.mock.calls.map(([id]) => id)).toEqual(oldestFirst);
  });

  it("puts a month that ended long ago ahead of a month that only recently went unproven", async () => {
    const recent = account(idFor(1), clock - 3 * HOUR);
    const endedStart = clock - 40 * DAY;
    const ended = account(idFor(2), endedStart);
    state.retrieve.mockImplementation(async (subscriptionId: string) =>
      stripeSubscription(
        state.projections.find((row) => row.subscription_id === subscriptionId)!,
        { latest_invoice: { id: "in_renewal", status: "open" } },
      ),
    );

    await healUnrecordedVoiceRenewalPayments();

    expect(state.retrieve.mock.calls.map(([id]) => id)).toEqual([
      ended.subscriptionId,
      recent.subscriptionId,
    ]);
  });

  it("reads each account once per scan, in pages", async () => {
    for (let index = 0; index < 230; index++) {
      payFor(account(idFor(index), clock - 3 * HOUR).projection);
    }

    await healUnrecordedVoiceRenewalPayments();

    // Unproven scan: 3 pages of rows + the empty page that ends it. Ended
    // scan: one empty page. Payment proof: 2 lookups of 50 per full page and
    // 1 for the last 30. No account needed a business lookup.
    const count = (table: string) =>
      state.queries.filter((name) => name === table).length;
    expect(count("voice_billing_projection")).toBe(5);
    expect(count("voice_billing_payments")).toBe(5);
    expect(count("businesses")).toBe(0);
    expect(state.retrieve).not.toHaveBeenCalled();
  });

  it("stops a runaway scan and says so", async () => {
    // Rows the scan reads but can never act on, one more than its ceiling.
    for (let index = 0; index <= 10_000; index++) {
      state.projections.push({
        business_id: idFor(index),
        subscription_id: "not-a-stripe-id",
        plan: "full",
        status: "active",
        verified_at: iso(clock - 60 * DAY),
        period_start: iso(clock - 3 * HOUR),
        period_end: iso(clock + 27 * DAY),
      });
    }

    await healUnrecordedVoiceRenewalPayments();

    expect(
      state.queries.filter((name) => name === "voice_billing_projection").length,
    ).toBe(101);
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining("scan stopped after 10000 accounts"),
    );
    expect(state.retrieve).not.toHaveBeenCalled();
  });
});
