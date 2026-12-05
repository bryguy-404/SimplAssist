import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The retry sweep behind Stripe's notices: a never-paid attempt whose close
// failed once (or whose notice never arrived) is tried again without the
// customer. It must find candidates in the database only, put each through
// the same guarded close as a notice, stay small, and never throw.

const mocks = vi.hoisted(() => ({
  order: [] as string[],
  rpc: vi.fn(),
  from: vi.fn(),
  listQuery: vi.fn(),
  retrieveSubscription: vi.fn(),
  cancelSubscription: vi.fn(),
  updateSubscription: vi.fn(),
  retrieveCheckoutSession: vi.fn(),
  expireCheckoutSession: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: { rpc: mocks.rpc, from: mocks.from },
}));
vi.mock("./client", () => ({
  stripe: {
    subscriptions: {
      retrieve: mocks.retrieveSubscription,
      cancel: mocks.cancelSubscription,
      update: mocks.updateSubscription,
    },
    checkout: {
      sessions: {
        retrieve: mocks.retrieveCheckoutSession,
        expire: mocks.expireCheckoutSession,
      },
    },
  },
}));

const NOW = Date.parse("2026-12-05T12:00:00.000Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

type Candidate = {
  businessId: string;
  attemptId: string;
  subscriptionId: string;
  customerId: string;
  sessionId: string;
};

function candidate(n: number): Candidate {
  const hex = n.toString(16).padStart(4, "0");
  return {
    businessId: `10000000-0000-4000-a000-00000000${hex}`,
    attemptId: `20000000-0000-4000-a000-00000000${hex}`,
    subscriptionId: `sub_unpaid${hex}`,
    customerId: `cus_unpaid${hex}`,
    sessionId: `cs_test_unpaid_${hex}`,
  };
}

/** What the mocked database and Stripe hold. Reset before each test. */
let world: {
  rows: Candidate[];
  listError: unknown;
  /** Stripe's status per subscription id; default incomplete_expired. */
  subscriptionStatus: Record<string, string>;
  /** Stripe's status per Checkout Session id; default expired. */
  sessionStatus: Record<string, string>;
  /** Attempts the database has retired. */
  retired: Set<string>;
};

function byBusiness(businessId: string) {
  return world.rows.find((row) => row.businessId === businessId);
}

async function loadSweep() {
  return (await import("./chatOnlyAttemptRetirement.server"))
    .sweepUnpaidChatOnlyAttempts;
}

function retireCalls() {
  return mocks.rpc.mock.calls.filter(
    ([name]) => name === "retire_chat_only_checkout_attempt",
  );
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  mocks.order.length = 0;
  world = {
    rows: [candidate(1)],
    listError: null,
    subscriptionStatus: {},
    sessionStatus: {},
    retired: new Set(),
  };

  mocks.listQuery.mockImplementation(async () =>
    world.listError
      ? { data: null, error: world.listError }
      : {
          data: world.rows
            .filter((row) => !world.retired.has(row.attemptId))
            .map((row) => ({
              id: row.attemptId,
              business_id: row.businessId,
              stripe_subscription_id: row.subscriptionId,
            })),
          error: null,
        },
  );
  mocks.from.mockImplementation((table: string) => {
    const calls: unknown[][] = [["from", table]];
    const step =
      (name: string) =>
      (...args: unknown[]) => {
        calls.push([name, ...args]);
        return query;
      };
    const query = {
      select: step("select"),
      eq: step("eq"),
      not: step("not"),
      lt: step("lt"),
      order: step("order"),
      limit: (...args: unknown[]) => {
        calls.push(["limit", ...args]);
        mocks.order.push("list");
        return mocks.listQuery(calls);
      },
    };
    return query;
  });

  mocks.rpc.mockImplementation(async (name: string, params: Record<string, string>) => {
    if (name === "chat_only_reacquisition_decision") {
      const row = byBusiness(params.p_business_id);
      mocks.order.push(`decision:${row?.attemptId.slice(-4)}`);
      return row && !world.retired.has(row.attemptId)
        ? {
            data: {
              decision: "resume_live",
              attempt_id: row.attemptId,
              attempt_state: "open",
              stripe_subscription_id: row.subscriptionId,
              stripe_customer_id: row.customerId,
              stripe_checkout_session_id: row.sessionId,
            },
            error: null,
          }
        : { data: { decision: "new_generation" }, error: null };
    }
    if (name === "retire_chat_only_checkout_attempt") {
      mocks.order.push(`retire:${params.p_attempt_id.slice(-4)}`);
      world.retired.add(params.p_attempt_id);
      return { data: true, error: null };
    }
    throw new Error(`unexpected rpc ${name}`);
  });

  mocks.retrieveSubscription.mockImplementation(async (id: string) => {
    const row = world.rows.find((r) => r.subscriptionId === id)!;
    return {
      id,
      customer: row.customerId,
      status: world.subscriptionStatus[id] ?? "incomplete_expired",
      metadata: {
        business_id: row.businessId,
        plan: "chat_only",
        mode: "onboarding",
        checkout_attempt_id: row.attemptId,
      },
    };
  });
  mocks.retrieveCheckoutSession.mockImplementation(async (id: string) => {
    const row = world.rows.find((r) => r.sessionId === id)!;
    return {
      id,
      status: world.sessionStatus[id] ?? "expired",
      mode: "subscription",
      client_reference_id: row.businessId,
      customer: null,
      subscription: null,
      metadata: {
        business_id: row.businessId,
        plan: "chat_only",
        mode: "onboarding",
        checkout_attempt_id: row.attemptId,
      },
    };
  });

  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  // Stripe is only ever read.
  expect(mocks.cancelSubscription).not.toHaveBeenCalled();
  expect(mocks.updateSubscription).not.toHaveBeenCalled();
  expect(mocks.expireCheckoutSession).not.toHaveBeenCalled();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("sweepUnpaidChatOnlyAttempts", () => {
  it("finds candidates in the database only: open, holding a subscription, at least a day old, oldest first, a bounded read", async () => {
    const sweep = await loadSweep();
    await sweep();

    expect(mocks.listQuery).toHaveBeenCalledExactlyOnceWith([
      ["from", "chat_only_checkout_attempts"],
      ["select", "id,business_id,stripe_subscription_id"],
      ["eq", "state", "open"],
      ["not", "stripe_subscription_id", "is", null],
      ["lt", "created_at", new Date(NOW - 24 * HOUR).toISOString()],
      ["order", "created_at", { ascending: true }],
      ["limit", 50],
    ]);
  });

  it("puts a candidate through the same guarded close as a notice", async () => {
    const [only] = world.rows;
    const sweep = await loadSweep();

    await expect(sweep()).resolves.toBeUndefined();

    expect(mocks.order).toEqual(["list", "decision:0001", "retire:0001"]);
    expect(mocks.retrieveSubscription).toHaveBeenCalledExactlyOnceWith(
      only.subscriptionId,
    );
    expect(mocks.retrieveCheckoutSession).toHaveBeenCalledExactlyOnceWith(
      only.sessionId,
    );
    expect(retireCalls()).toEqual([
      [
        "retire_chat_only_checkout_attempt",
        {
          p_business_id: only.businessId,
          p_attempt_id: only.attemptId,
          p_stripe_subscription_id: only.subscriptionId,
          p_stripe_customer_id: only.customerId,
          p_stripe_subscription_status: "incomplete_expired",
          p_stripe_checkout_session_id: only.sessionId,
          p_stripe_checkout_session_status: "expired",
        },
      ],
    ]);
  });

  it.each([
    ["Stripe still reports the subscription incomplete", () => { world.subscriptionStatus[candidate(1).subscriptionId] = "incomplete"; }],
    ["Stripe reports the subscription active", () => { world.subscriptionStatus[candidate(1).subscriptionId] = "active"; }],
    ["the Checkout is still open", () => { world.sessionStatus[candidate(1).sessionId] = "open"; }],
    ["the Checkout names another subscription", () => mocks.retrieveCheckoutSession.mockResolvedValue({ id: candidate(1).sessionId, status: "complete", mode: "subscription", client_reference_id: candidate(1).businessId, customer: null, subscription: "sub_paidsecondtry1", metadata: { business_id: candidate(1).businessId, plan: "chat_only", mode: "onboarding", checkout_attempt_id: candidate(1).attemptId } })],
    ["the subscription Stripe returns belongs to another attempt", () => mocks.retrieveSubscription.mockResolvedValue({ id: candidate(1).subscriptionId, customer: candidate(1).customerId, status: "incomplete_expired", metadata: { business_id: candidate(1).businessId, plan: "chat_only", checkout_attempt_id: candidate(2).attemptId } })],
  ])("closes nothing when %s", async (_label, arrange) => {
    arrange();
    const sweep = await loadSweep();

    await sweep();

    expect(retireCalls()).toEqual([]);
  });

  it("closes nothing, and reads nothing from Stripe, when the database does not confirm the candidate", async () => {
    // The row says one subscription; the database's decision names another.
    world.rows = [{ ...candidate(1) }];
    mocks.listQuery.mockResolvedValue({
      data: [
        {
          id: candidate(1).attemptId,
          business_id: candidate(1).businessId,
          stripe_subscription_id: "sub_someoneelse",
        },
      ],
      error: null,
    });
    const sweep = await loadSweep();

    await sweep();

    expect(mocks.retrieveSubscription).not.toHaveBeenCalled();
    expect(mocks.retrieveCheckoutSession).not.toHaveBeenCalled();
    expect(retireCalls()).toEqual([]);
  });

  it("runs at most once every ten minutes per process", async () => {
    world.rows = [];
    const sweep = await loadSweep();

    await sweep();
    await sweep();
    vi.setSystemTime(NOW + 10 * MINUTE - 1);
    await sweep();
    expect(mocks.listQuery).toHaveBeenCalledTimes(1);

    vi.setSystemTime(NOW + 10 * MINUTE);
    await sweep();
    expect(mocks.listQuery).toHaveBeenCalledTimes(2);
  });

  it("does not start a second pass while one is running", async () => {
    let release: (value: unknown) => void = () => undefined;
    mocks.listQuery.mockImplementationOnce(
      () => new Promise((resolve) => { release = resolve; }),
    );
    const sweep = await loadSweep();

    const first = sweep();
    vi.setSystemTime(NOW + HOUR);
    await sweep();
    expect(mocks.listQuery).toHaveBeenCalledTimes(1);

    release({ data: [], error: null });
    await first;
  });

  it("tries at most five attempts per pass, oldest first, and carries on with the rest next time", async () => {
    world.rows = Array.from({ length: 12 }, (_, i) => candidate(i + 1));
    const sweep = await loadSweep();

    await sweep();
    expect(Array.from(world.retired).map((id) => id.slice(-4))).toEqual([
      "0001", "0002", "0003", "0004", "0005",
    ]);
    expect(mocks.retrieveSubscription).toHaveBeenCalledTimes(5);

    vi.setSystemTime(NOW + 10 * MINUTE);
    await sweep();
    vi.setSystemTime(NOW + 20 * MINUTE);
    await sweep();
    expect(world.retired.size).toBe(12);
  });

  it("leaves an attempt it could not close alone for an hour, so it cannot use up every pass", async () => {
    world.rows = Array.from({ length: 7 }, (_, i) => candidate(i + 1));
    // The five oldest can never close.
    for (const row of world.rows.slice(0, 5)) {
      world.subscriptionStatus[row.subscriptionId] = "active";
    }
    const sweep = await loadSweep();

    await sweep();
    expect(world.retired.size).toBe(0);
    expect(mocks.retrieveSubscription).toHaveBeenCalledTimes(5);

    // Next pass: the five are skipped, the two behind them get their turn.
    vi.setSystemTime(NOW + 10 * MINUTE);
    await sweep();
    expect(Array.from(world.retired).map((id) => id.slice(-4))).toEqual([
      "0006", "0007",
    ]);
    expect(mocks.retrieveSubscription).toHaveBeenCalledTimes(7);

    // Still inside the hour: nothing is asked of Stripe again.
    vi.setSystemTime(NOW + 50 * MINUTE);
    await sweep();
    expect(mocks.retrieveSubscription).toHaveBeenCalledTimes(7);

    // After the hour the five are tried again.
    vi.setSystemTime(NOW + 60 * MINUTE);
    await sweep();
    expect(mocks.retrieveSubscription).toHaveBeenCalledTimes(12);
  });

  it("retries, an hour later, a close that failed because Stripe was unavailable", async () => {
    mocks.retrieveSubscription.mockRejectedValueOnce(new Error("stripe down"));
    const sweep = await loadSweep();

    await expect(sweep()).resolves.toBeUndefined();
    expect(world.retired.size).toBe(0);
    expect(console.warn).toHaveBeenCalledExactlyOnceWith(
      "[stripe:chat-checkout] unpaid attempt closure failed",
      { error: "Error" },
    );

    vi.setSystemTime(NOW + 60 * MINUTE);
    await sweep();
    expect(world.retired.size).toBe(1);
  });

  it.each([
    ["the candidate read fails", () => { world.listError = { message: "permission denied" }; }],
    ["the candidate read throws", () => mocks.listQuery.mockRejectedValue(new Error("network down"))],
    ["the candidate read answers nonsense", () => mocks.listQuery.mockResolvedValue({ data: "rows", error: null })],
    ["the decision read throws", () => mocks.rpc.mockRejectedValue(new Error("network down"))],
    ["the close throws", () => mocks.rpc.mockImplementation(async (name: string) => {
      if (name === "retire_chat_only_checkout_attempt") throw new Error("database down");
      const row = candidate(1);
      return { data: { decision: "resume_live", attempt_id: row.attemptId, stripe_subscription_id: row.subscriptionId, stripe_customer_id: row.customerId, stripe_checkout_session_id: row.sessionId }, error: null };
    })],
  ])("never throws when %s", async (_label, arrange) => {
    arrange();
    const sweep = await loadSweep();

    await expect(sweep()).resolves.toBeUndefined();
    expect(world.retired.size).toBe(0);
  });

  it("ignores rows that are not well-formed attempts", async () => {
    mocks.listQuery.mockResolvedValue({
      data: [
        null,
        { id: "not-a-uuid", business_id: candidate(1).businessId, stripe_subscription_id: candidate(1).subscriptionId },
        { id: candidate(1).attemptId, business_id: "not-a-uuid", stripe_subscription_id: candidate(1).subscriptionId },
        { id: candidate(1).attemptId, business_id: candidate(1).businessId, stripe_subscription_id: null },
      ],
      error: null,
    });
    const sweep = await loadSweep();

    await sweep();

    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(mocks.retrieveSubscription).not.toHaveBeenCalled();
  });
});
