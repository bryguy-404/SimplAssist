import type Stripe from "stripe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A Chat Only first payment that never went through, and a customer who never
// comes back. These tests pin what the two Stripe notices do on their own:
//
//   "Checkout expired"       acknowledged instead of failing; the attempt is
//                            closed only if Stripe already reports the
//                            subscription finished (usually it does not yet).
//   "subscription finished"  the attempt is closed, once Stripe itself (read
//                            again, never the notice's own copy) reports the
//                            subscription terminal and the Checkout over.
//
// The attempt module and the shared retirement module run for real; only the
// database client and the Stripe client are replaced.

const mocks = vi.hoisted(() => ({
  order: [] as string[],
  rpc: vi.fn(),
  from: vi.fn(),
  attemptRead: vi.fn(),
  retrieveSubscription: vi.fn(),
  cancelSubscription: vi.fn(),
  updateSubscription: vi.fn(),
  retrieveCheckoutSession: vi.fn(),
  expireCheckoutSession: vi.fn(),
  createCheckoutSession: vi.fn(),
  prepareVoice: vi.fn(),
  upgrade: vi.fn(),
  reviewSms: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("./reviewSms.server", () => ({
  reconcileReviewSmsSubscription: mocks.reviewSms,
}));
vi.mock("@/lib/billing/textingUpgradeStore.server", () => ({
  getTextingUpgrade: mocks.upgrade,
}));
vi.mock("./voiceSubscription.server", () => ({
  prepareVoiceSubscription: mocks.prepareVoice,
}));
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
        create: mocks.createCheckoutSession,
      },
    },
  },
}));

import { closeUnpaidChatOnlyAttemptAfterSubscriptionEnd } from "./chatOnlyAttemptRetirement.server";
import {
  syncCheckoutSession,
  syncExpiredCheckoutSession,
  syncStripeSubscription,
} from "./subscriptionSync";

const BUSINESS_ID = "00000000-0000-4000-8000-000000000001";
const OTHER_BUSINESS_ID = "00000000-0000-4000-8000-00000000ffff";
const CUSTOMER_ID = "cus_testguard";
const SUBSCRIPTION_ID = "sub_testguard";
const ATTEMPT_ID = "20000000-0000-4000-a000-000000000002";
const OTHER_ATTEMPT_ID = "20000000-0000-4000-a000-00000000ffff";
const SESSION_ID = "cs_test_unpaid_attempt";
const REQUEST_FINGERPRINT = "a".repeat(64);
const SESSION_EXPIRES_AT = 1_787_143_600;
const SESSION_EXPIRES_AT_ISO = new Date(
  SESSION_EXPIRES_AT * 1_000,
).toISOString();

const ATTEMPT_METADATA = {
  business_id: BUSINESS_ID,
  plan: "chat_only",
  mode: "onboarding",
  checkout_attempt_id: ATTEMPT_ID,
  checkout_request_fingerprint: REQUEST_FINGERPRINT,
  checkout_session_expires_at: SESSION_EXPIRES_AT_ISO,
};

const SYNCED = {
  businessId: BUSINESS_ID,
  customerId: CUSTOMER_ID,
  subscriptionId: SUBSCRIPTION_ID,
  plan: "chat_only",
};

/** What the mocked database answers, per function. Reset before each test. */
let database: {
  sync: { data: unknown; error: unknown };
  decision: { data: unknown; error: unknown } | Error;
  retire: { data: unknown; error: unknown } | Error;
  expire: { data: unknown; error: unknown };
  complete: { data: unknown; error: unknown };
};

function liveUnpaidDecision(overrides: Record<string, unknown> = {}) {
  return {
    data: {
      decision: "resume_live",
      attempt_id: ATTEMPT_ID,
      attempt_state: "open",
      stripe_subscription_id: SUBSCRIPTION_ID,
      stripe_customer_id: CUSTOMER_ID,
      stripe_checkout_session_id: SESSION_ID,
      ...overrides,
    },
    error: null,
  };
}

/** A Chat Only subscription as a Stripe notice (or a Stripe read) carries it. */
function chatSubscription(
  status: string,
  overrides: Record<string, unknown> = {},
): Stripe.Subscription {
  return {
    id: SUBSCRIPTION_ID,
    customer: CUSTOMER_ID,
    status,
    cancel_at_period_end: false,
    metadata: ATTEMPT_METADATA,
    items: {
      data: [
        {
          price: {
            id: "price_chat_only_test",
            active: true,
            type: "recurring",
            currency: "usd",
            unit_amount: 1_000,
            recurring: {
              interval: "month",
              interval_count: 1,
              usage_type: "licensed",
            },
          },
          quantity: 1,
          current_period_start: 1_700_000_000,
          current_period_end: 1_702_592_000,
        },
      ],
    },
    ...overrides,
  } as unknown as Stripe.Subscription;
}

/** The attempt's own Checkout Session, as Stripe returns it. */
function checkoutSession(
  status: string,
  overrides: Record<string, unknown> = {},
): Stripe.Checkout.Session {
  return {
    id: SESSION_ID,
    status,
    mode: "subscription",
    client_reference_id: BUSINESS_ID,
    customer: null,
    subscription: null,
    payment_status: "unpaid",
    expires_at: SESSION_EXPIRES_AT,
    metadata: ATTEMPT_METADATA,
    ...overrides,
  } as unknown as Stripe.Checkout.Session;
}

/** The attempt row as the private table holds it. */
function attemptRow(overrides: Record<string, unknown> = {}) {
  return {
    state: "open",
    stripe_subscription_id: SUBSCRIPTION_ID,
    stripe_checkout_session_id: SESSION_ID,
    request_fingerprint: REQUEST_FINGERPRINT,
    // Postgres prints the same instant in its own format.
    checkout_session_expires_at: SESSION_EXPIRES_AT_ISO.replace(
      ".000Z",
      "+00:00",
    ),
    ...overrides,
  };
}

function rpcCalls(name: string) {
  return mocks.rpc.mock.calls.filter(([called]) => called === name);
}

function expectNoStripeReads() {
  expect(mocks.retrieveSubscription).not.toHaveBeenCalled();
  expect(mocks.retrieveCheckoutSession).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.order.length = 0;
  database = {
    sync: { data: true, error: null },
    decision: liveUnpaidDecision(),
    retire: { data: true, error: null },
    expire: { data: false, error: null },
    complete: { data: true, error: null },
  };

  mocks.rpc.mockImplementation(async (name: string) => {
    mocks.order.push(`rpc:${name}`);
    const answer =
      name === "sync_chat_only_subscription_from_attempt" ||
      name === "sync_stripe_subscription_if_business_active"
        ? database.sync
        : name === "chat_only_reacquisition_decision"
          ? database.decision
          : name === "retire_chat_only_checkout_attempt"
            ? database.retire
            : name === "expire_chat_only_checkout_attempt"
              ? database.expire
              : name === "complete_chat_only_checkout_attempt"
                ? database.complete
                : new Error(`unexpected rpc ${name}`);
    if (answer instanceof Error) throw answer;
    return answer;
  });

  mocks.attemptRead.mockResolvedValue({ data: attemptRow(), error: null });
  mocks.from.mockImplementation((table: string) => {
    mocks.order.push(`from:${table}`);
    const filters: Record<string, unknown> = {};
    const query = {
      select: () => query,
      eq: (column: string, value: unknown) => {
        filters[column] = value;
        return query;
      },
      maybeSingle: () => mocks.attemptRead(table, filters),
    };
    return query;
  });

  mocks.retrieveSubscription.mockImplementation(async () => {
    mocks.order.push("stripe.subscriptions.retrieve");
    return chatSubscription("incomplete_expired");
  });
  mocks.retrieveCheckoutSession.mockImplementation(async () => {
    mocks.order.push("stripe.checkout.sessions.retrieve");
    return checkoutSession("expired");
  });

  mocks.upgrade.mockResolvedValue(null);
  mocks.reviewSms.mockResolvedValue(undefined);
  mocks.prepareVoice.mockImplementation(async (subscription) => ({
    subscription,
    revision: null,
    observedAt: null,
  }));
  vi.stubEnv("STRIPE_PRICE_SMS_ONLY", "price_sms_only_test");
  vi.stubEnv("STRIPE_PRICE_SMS_AND_CHAT", "price_sms_chat_test");
  vi.stubEnv("STRIPE_PRICE_FULL", "price_full_test");
  vi.stubEnv("STRIPE_PRICE_CHAT_ONLY", "price_chat_only_test");
  vi.stubEnv("STRIPE_PRICE_SETUP_FEE", "price_setup_test");
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  // Stripe is only ever read on these paths.
  expect(mocks.cancelSubscription).not.toHaveBeenCalled();
  expect(mocks.updateSubscription).not.toHaveBeenCalled();
  expect(mocks.expireCheckoutSession).not.toHaveBeenCalled();
  expect(mocks.createCheckoutSession).not.toHaveBeenCalled();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("Stripe's 'Checkout expired' notice", () => {
  const expiredNotice = () => syncExpiredCheckoutSession(checkoutSession("expired"));

  it("is acknowledged, without closing anything, while Stripe has not finished the subscription", async () => {
    mocks.retrieveSubscription.mockImplementation(async () => {
      mocks.order.push("stripe.subscriptions.retrieve");
      return chatSubscription("incomplete");
    });

    await expect(expiredNotice()).resolves.toBe(true);

    // The expiry was asked for and refused; one read of the attempt explained
    // the refusal; the guarded close asked the database and Stripe, found the
    // subscription still open, and stopped before reading the Checkout.
    expect(mocks.order).toEqual([
      "rpc:expire_chat_only_checkout_attempt",
      "from:chat_only_checkout_attempts",
      "rpc:chat_only_reacquisition_decision",
      "stripe.subscriptions.retrieve",
    ]);
    expect(mocks.attemptRead).toHaveBeenCalledExactlyOnceWith(
      "chat_only_checkout_attempts",
      { id: ATTEMPT_ID, business_id: BUSINESS_ID },
    );
    expect(rpcCalls("retire_chat_only_checkout_attempt")).toEqual([]);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it.each(["incomplete_expired", "canceled"] as const)(
    "closes the attempt when Stripe already reports the subscription %s (this may be the last notice)",
    async (stripeStatus) => {
      mocks.retrieveSubscription.mockImplementation(async () => {
        mocks.order.push("stripe.subscriptions.retrieve");
        return chatSubscription(stripeStatus);
      });

      await expect(expiredNotice()).resolves.toBe(true);

      expect(mocks.order).toEqual([
        "rpc:expire_chat_only_checkout_attempt",
        "from:chat_only_checkout_attempts",
        "rpc:chat_only_reacquisition_decision",
        "stripe.subscriptions.retrieve",
        "stripe.checkout.sessions.retrieve",
        "rpc:retire_chat_only_checkout_attempt",
      ]);
      expect(rpcCalls("retire_chat_only_checkout_attempt")).toEqual([
        [
          "retire_chat_only_checkout_attempt",
          {
            p_business_id: BUSINESS_ID,
            p_attempt_id: ATTEMPT_ID,
            p_stripe_subscription_id: SUBSCRIPTION_ID,
            p_stripe_customer_id: CUSTOMER_ID,
            p_stripe_subscription_status: stripeStatus,
            p_stripe_checkout_session_id: SESSION_ID,
            p_stripe_checkout_session_status: "expired",
          },
        ],
      ]);
    },
  );

  it("does not close on the notice's own word: the Checkout is read again and must be over", async () => {
    // The notice says "expired"; Stripe, asked again, says the Checkout is open.
    mocks.retrieveCheckoutSession.mockResolvedValue(checkoutSession("open"));

    await expect(expiredNotice()).resolves.toBe(true);
    expect(mocks.retrieveCheckoutSession).toHaveBeenCalledExactlyOnceWith(
      SESSION_ID,
    );
    expect(rpcCalls("retire_chat_only_checkout_attempt")).toEqual([]);
  });

  it("closes nothing when the database names another subscription for the attempt", async () => {
    mocks.attemptRead.mockResolvedValue({
      data: attemptRow({ stripe_subscription_id: "sub_fromtherow" }),
      error: null,
    });

    await expect(expiredNotice()).resolves.toBe(true);

    expectNoStripeReads();
    expect(rpcCalls("retire_chat_only_checkout_attempt")).toEqual([]);
  });

  it.each([
    ["the account is kept with support", () => { database.decision = { data: { decision: "unavailable", reason: "deletion_state" }, error: null }; }],
    ["Stripe cannot be read", () => mocks.retrieveSubscription.mockRejectedValue(new Error("stripe down"))],
    ["the Checkout cannot be read", () => mocks.retrieveCheckoutSession.mockRejectedValue(new Error("stripe down"))],
    ["the close is refused", () => { database.retire = { data: false, error: null }; }],
    ["the close fails", () => { database.retire = { data: null, error: { message: "database down" } }; }],
  ])("is still acknowledged when %s", async (_label, arrange) => {
    arrange();
    await expect(expiredNotice()).resolves.toBe(true);
  });

  it("is acknowledged for a held attempt whose Session was never stored", async () => {
    mocks.attemptRead.mockResolvedValue({
      data: attemptRow({ state: "creating", stripe_checkout_session_id: null }),
      error: null,
    });
    database.decision = liveUnpaidDecision({
      attempt_state: "creating",
      stripe_checkout_session_id: null,
    });

    await expect(expiredNotice()).resolves.toBe(true);
    expectNoStripeReads();
    expect(rpcCalls("retire_chat_only_checkout_attempt")).toEqual([]);
  });

  it("expires an attempt without a subscription exactly as before, with no extra read", async () => {
    database.expire = { data: true, error: null };

    await expect(expiredNotice()).resolves.toBe(true);

    expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith(
      "expire_chat_only_checkout_attempt",
      {
        p_business_id: BUSINESS_ID,
        p_attempt_id: ATTEMPT_ID,
        p_stripe_checkout_session_id: SESSION_ID,
        p_request_fingerprint: REQUEST_FINGERPRINT,
        p_checkout_session_expires_at: SESSION_EXPIRES_AT_ISO,
      },
    );
    expect(mocks.from).not.toHaveBeenCalled();
    expectNoStripeReads();
  });

  it.each([
    ["the attempt holds no subscription", attemptRow({ stripe_subscription_id: null })],
    ["the attempt already completed", attemptRow({ state: "completed" })],
    ["the attempt expired on another Session", attemptRow({ state: "expired", stripe_subscription_id: null, stripe_checkout_session_id: "cs_test_other" })],
    ["the attempt stores another Session", attemptRow({ stripe_checkout_session_id: "cs_test_other" })],
    ["the attempt belongs to another request", attemptRow({ request_fingerprint: "b".repeat(64) })],
    ["the attempt has another expiry", attemptRow({ checkout_session_expires_at: "2020-01-01T00:00:00+00:00" })],
    ["the subscription id is not one", attemptRow({ stripe_subscription_id: "not-a-subscription" })],
    ["there is no such attempt", null],
  ])("still fails, so Stripe retries, when %s", async (_label, row) => {
    mocks.attemptRead.mockResolvedValue({ data: row, error: null });

    await expect(expiredNotice()).rejects.toThrow(
      "[stripe:chat-checkout] expire did not confirm the exact attempt.",
    );
    expect(rpcCalls("retire_chat_only_checkout_attempt")).toEqual([]);
  });

  it("still fails when the attempt cannot be read", async () => {
    mocks.attemptRead.mockResolvedValue({
      data: attemptRow(),
      error: { message: "permission denied" },
    });
    await expect(expiredNotice()).rejects.toThrow(
      "[stripe:chat-checkout] expire did not confirm the exact attempt.",
    );

    mocks.attemptRead.mockRejectedValue(new Error("network down"));
    await expect(expiredNotice()).rejects.toThrow(
      "[stripe:chat-checkout] expire did not confirm the exact attempt.",
    );
  });

  it("still fails on a database error, without looking at the attempt", async () => {
    database.expire = { data: null, error: { message: "database down" } };

    await expect(expiredNotice()).rejects.toThrow(
      "[stripe:chat-checkout] expire failed: database down",
    );
    expect(mocks.from).not.toHaveBeenCalled();
  });

  it.each([null, "false", 0, undefined])(
    "still fails on an answer that is not a plain refusal: %s",
    async (data) => {
      database.expire = { data, error: null };

      await expect(expiredNotice()).rejects.toThrow(
        "[stripe:chat-checkout] expire did not confirm the exact attempt.",
      );
      expect(mocks.from).not.toHaveBeenCalled();
    },
  );
});

describe("a Stripe subscription notice for a never-paid attempt", () => {
  it.each([
    ["incomplete_expired", "incomplete_expired", "expired"],
    ["canceled", "canceled", "expired"],
    ["canceled", "canceled", "complete"],
    // The notice's own copy is not the evidence: Stripe's answer is.
    ["canceled", "incomplete_expired", "expired"],
  ] as const)(
    "closes the attempt: notice says %s, Stripe says %s, Checkout %s",
    async (noticeStatus, stripeStatus, sessionStatus) => {
      mocks.retrieveSubscription.mockImplementation(async () => {
        mocks.order.push("stripe.subscriptions.retrieve");
        return chatSubscription(stripeStatus);
      });
      mocks.retrieveCheckoutSession.mockImplementation(async () => {
        mocks.order.push("stripe.checkout.sessions.retrieve");
        return checkoutSession(
          sessionStatus,
          sessionStatus === "complete"
            ? { subscription: SUBSCRIPTION_ID, customer: CUSTOMER_ID }
            : {},
        );
      });

      await expect(
        syncStripeSubscription(chatSubscription(noticeStatus)),
      ).resolves.toEqual(SYNCED);

      expect(mocks.order).toEqual([
        "rpc:sync_chat_only_subscription_from_attempt",
        "rpc:chat_only_reacquisition_decision",
        "stripe.subscriptions.retrieve",
        "stripe.checkout.sessions.retrieve",
        "rpc:retire_chat_only_checkout_attempt",
      ]);
      expect(rpcCalls("chat_only_reacquisition_decision")).toEqual([
        ["chat_only_reacquisition_decision", { p_business_id: BUSINESS_ID }],
      ]);
      expect(mocks.retrieveSubscription).toHaveBeenCalledExactlyOnceWith(
        SUBSCRIPTION_ID,
      );
      expect(mocks.retrieveCheckoutSession).toHaveBeenCalledExactlyOnceWith(
        SESSION_ID,
      );
      expect(rpcCalls("retire_chat_only_checkout_attempt")).toEqual([
        [
          "retire_chat_only_checkout_attempt",
          {
            p_business_id: BUSINESS_ID,
            p_attempt_id: ATTEMPT_ID,
            p_stripe_subscription_id: SUBSCRIPTION_ID,
            p_stripe_customer_id: CUSTOMER_ID,
            p_stripe_subscription_status: stripeStatus,
            p_stripe_checkout_session_id: SESSION_ID,
            p_stripe_checkout_session_status: sessionStatus,
          },
        ],
      ]);
    },
  );

  it("closes it even when the subscription record itself was no longer written", async () => {
    database.sync = { data: false, error: null };

    await expect(
      syncStripeSubscription(chatSubscription("incomplete_expired")),
    ).resolves.toBeNull();
    expect(rpcCalls("retire_chat_only_checkout_attempt")).toHaveLength(1);
  });

  it.each(["open", "some_future_status"])(
    "does nothing while the Checkout is %s",
    async (sessionStatus) => {
      mocks.retrieveCheckoutSession.mockResolvedValue(
        checkoutSession(sessionStatus),
      );

      await expect(
        syncStripeSubscription(chatSubscription("incomplete_expired")),
      ).resolves.toEqual(SYNCED);
      expect(rpcCalls("retire_chat_only_checkout_attempt")).toEqual([]);
      expect(console.warn).not.toHaveBeenCalled();
    },
  );

  it.each(["incomplete", "active", "trialing", "past_due", "unpaid", "paused"])(
    "does nothing when the notice says finished but Stripe says %s",
    async (stripeStatus) => {
      mocks.retrieveSubscription.mockResolvedValue(
        chatSubscription(stripeStatus),
      );

      await expect(
        syncStripeSubscription(chatSubscription("incomplete_expired")),
      ).resolves.toEqual(SYNCED);

      expect(mocks.retrieveCheckoutSession).not.toHaveBeenCalled();
      expect(rpcCalls("retire_chat_only_checkout_attempt")).toEqual([]);
      // The fresh "still live" answer is not written anywhere from here.
      expect(rpcCalls("sync_chat_only_subscription_from_attempt")).toHaveLength(1);
    },
  );

  it.each([
    ["the database keeps the account with support", { data: { decision: "unavailable", reason: "deletion_state" }, error: null }],
    ["the function is not installed", { data: null, error: { code: "PGRST202", message: "not found" } }],
    ["the database errors", { data: null, error: { code: "57014", message: "timeout" } }],
    ["the attempt once completed (a paid subscription that ended)", liveUnpaidDecision({ decision: "retirement_required", attempt_state: "completed" })],
    ["everything is already retired", { data: { decision: "new_generation" }, error: null }],
    ["it is a first purchase", { data: { decision: "first_time" }, error: null }],
    ["the live attempt is another one", liveUnpaidDecision({ attempt_id: OTHER_ATTEMPT_ID })],
    ["the live attempt holds another subscription", liveUnpaidDecision({ stripe_subscription_id: "sub_someoneelse" })],
    ["the live attempt holds no subscription", liveUnpaidDecision({ stripe_subscription_id: null, stripe_customer_id: null })],
    ["the live attempt stored no Checkout Session", liveUnpaidDecision({ attempt_state: "creating", stripe_checkout_session_id: null })],
    ["the answer is not understood", { data: "resume_live", error: null }],
  ])("reads nothing from Stripe and closes nothing when %s", async (_label, decision) => {
    database.decision = decision;

    await expect(
      syncStripeSubscription(chatSubscription("incomplete_expired")),
    ).resolves.toEqual(SYNCED);

    expectNoStripeReads();
    expect(rpcCalls("retire_chat_only_checkout_attempt")).toEqual([]);
  });

  it.each([
    ["another subscription id", { id: "sub_someoneelse" }],
    ["another customer", { customer: "cus_someoneelse" }],
    ["another business", { metadata: { ...ATTEMPT_METADATA, business_id: OTHER_BUSINESS_ID } }],
    ["another attempt", { metadata: { ...ATTEMPT_METADATA, checkout_attempt_id: OTHER_ATTEMPT_ID } }],
    ["a texting plan", { metadata: { ...ATTEMPT_METADATA, plan: "sms_and_chat" } }],
    ["no metadata", { metadata: {} }],
  ])(
    "closes nothing when the subscription Stripe returns is not the attempt's own: %s",
    async (_label, overrides) => {
      mocks.retrieveSubscription.mockResolvedValue(
        chatSubscription("incomplete_expired", overrides),
      );

      await expect(
        syncStripeSubscription(chatSubscription("incomplete_expired")),
      ).resolves.toEqual(SYNCED);

      expect(mocks.retrieveCheckoutSession).not.toHaveBeenCalled();
      expect(rpcCalls("retire_chat_only_checkout_attempt")).toEqual([]);
    },
  );

  it.each([
    ["another Session id", { id: "cs_test_someone_else" }],
    ["another business reference", { client_reference_id: OTHER_BUSINESS_ID }],
    ["another business in metadata", { metadata: { ...ATTEMPT_METADATA, business_id: OTHER_BUSINESS_ID } }],
    ["another attempt", { metadata: { ...ATTEMPT_METADATA, checkout_attempt_id: OTHER_ATTEMPT_ID } }],
    ["a texting plan", { metadata: { ...ATTEMPT_METADATA, plan: "sms_and_chat" } }],
    ["a billing-page Session", { metadata: { ...ATTEMPT_METADATA, mode: "billing" } }],
    ["no metadata", { metadata: {} }],
    ["a one-off payment Session", { mode: "payment" }],
    ["another subscription", { subscription: "sub_someoneelse" }],
    ["another customer", { customer: "cus_someoneelse" }],
  ])(
    "closes nothing when the Checkout Stripe returns is not the attempt's own: %s",
    async (_label, overrides) => {
      mocks.retrieveCheckoutSession.mockResolvedValue(
        checkoutSession("expired", overrides),
      );

      await expect(
        syncStripeSubscription(chatSubscription("incomplete_expired")),
      ).resolves.toEqual(SYNCED);

      expect(rpcCalls("retire_chat_only_checkout_attempt")).toEqual([]);
    },
  );

  it("does not compare the old Checkout with any request fingerprint", async () => {
    mocks.retrieveCheckoutSession.mockResolvedValue(
      checkoutSession("expired", {
        metadata: {
          ...ATTEMPT_METADATA,
          checkout_request_fingerprint: "c".repeat(64),
        },
      }),
    );

    await syncStripeSubscription(chatSubscription("incomplete_expired"));
    expect(rpcCalls("retire_chat_only_checkout_attempt")).toHaveLength(1);
  });

  it.each([
    ["Stripe cannot return the subscription", () => mocks.retrieveSubscription.mockRejectedValue(new Error("stripe down")), true],
    ["Stripe no longer has the subscription", () => mocks.retrieveSubscription.mockRejectedValue(Object.assign(new Error("No such subscription"), { code: "resource_missing", statusCode: 404 })), false],
    ["Stripe cannot return the Checkout", () => mocks.retrieveCheckoutSession.mockRejectedValue(new Error("stripe down")), true],
    ["Stripe no longer has the Checkout", () => mocks.retrieveCheckoutSession.mockRejectedValue(Object.assign(new Error("No such session"), { code: "resource_missing", statusCode: 404 })), false],
    ["the decision read throws", () => { database.decision = new Error("network down"); }, false],
    ["the close is refused by the database", () => { database.retire = { data: false, error: null }; }, false],
    ["the close fails in the database", () => { database.retire = { data: null, error: { message: "database down" } }; }, true],
    ["the close throws", () => { database.retire = new Error("network down"); }, true],
    ["the close answers nonsense", () => { database.retire = { data: "yes", error: null }; }, true],
  ])(
    "never fails the subscription notice when %s",
    async (_label, arrange, logged) => {
      arrange();

      await expect(
        syncStripeSubscription(chatSubscription("incomplete_expired")),
      ).resolves.toEqual(SYNCED);

      expect(console.warn).toHaveBeenCalledTimes(logged ? 1 : 0);
    },
  );

  it("logs only the kind of failure, never an identifier", async () => {
    mocks.retrieveSubscription.mockRejectedValue(
      new Error(`boom ${SUBSCRIPTION_ID} ${BUSINESS_ID}`),
    );

    await syncStripeSubscription(chatSubscription("incomplete_expired"));

    expect(console.warn).toHaveBeenCalledExactlyOnceWith(
      "[stripe:chat-checkout] unpaid attempt closure failed",
      { error: "Error" },
    );
  });

  it("does not run when recording the subscription itself failed", async () => {
    database.sync = { data: null, error: { message: "database down" } };

    await expect(
      syncStripeSubscription(chatSubscription("incomplete_expired")),
    ).rejects.toThrow("database down");

    expect(rpcCalls("chat_only_reacquisition_decision")).toEqual([]);
    expectNoStripeReads();
  });
});

describe("subscriptions the automatic close must leave alone", () => {
  it.each(["active", "trialing", "past_due", "incomplete", "unpaid", "paused"])(
    "a Chat Only subscription that is %s costs nothing extra: no decision read, no Stripe read",
    async (status) => {
      await expect(
        syncStripeSubscription(chatSubscription(status)),
      ).resolves.toEqual(SYNCED);

      expect(mocks.rpc).toHaveBeenCalledOnce();
      expect(mocks.order).toEqual([
        "rpc:sync_chat_only_subscription_from_attempt",
      ]);
      expectNoStripeReads();
    },
  );

  it.each(["canceled", "incomplete_expired"])(
    "a %s subscription of another plan is never looked at",
    async (status) => {
      const texting = chatSubscription(status, {
        metadata: { business_id: BUSINESS_ID },
        items: {
          data: [
            {
              price: { id: "price_sms_only_test" },
              current_period_start: 1_700_000_000,
              current_period_end: 1_702_592_000,
            },
          ],
        },
      });

      await expect(syncStripeSubscription(texting)).resolves.toEqual({
        ...SYNCED,
        plan: "sms_only",
      });

      expect(mocks.order).toEqual([
        "rpc:sync_stripe_subscription_if_business_active",
      ]);
      expectNoStripeReads();
    },
  );

  it("a completed Checkout settles its own attempt and is not second-guessed", async () => {
    mocks.retrieveSubscription.mockResolvedValue(chatSubscription("canceled"));

    await expect(
      syncCheckoutSession(
        checkoutSession("complete", {
          customer: CUSTOMER_ID,
          subscription: SUBSCRIPTION_ID,
          payment_status: "paid",
        }),
      ),
    ).resolves.toEqual(SYNCED);

    expect(rpcCalls("chat_only_reacquisition_decision")).toEqual([]);
    expect(rpcCalls("retire_chat_only_checkout_attempt")).toEqual([]);
    expect(mocks.retrieveCheckoutSession).not.toHaveBeenCalled();
  });
});

describe("the one cheap test, on its own", () => {
  it.each([
    ["a texting plan that carries an attempt id", { metadata: { ...ATTEMPT_METADATA, plan: "sms_and_chat" } }],
    ["no plan", { metadata: { ...ATTEMPT_METADATA, plan: undefined } }],
    ["no attempt id", { metadata: { ...ATTEMPT_METADATA, checkout_attempt_id: undefined } }],
    ["an attempt id that is not one", { metadata: { ...ATTEMPT_METADATA, checkout_attempt_id: "attempt-1" } }],
    ["no business id", { metadata: { ...ATTEMPT_METADATA, business_id: undefined } }],
    ["a business id that is not one", { metadata: { ...ATTEMPT_METADATA, business_id: "business-1" } }],
    ["no metadata at all", { metadata: null }],
  ])("asks neither the database nor Stripe for a finished subscription with %s", async (_label, overrides) => {
    await expect(
      closeUnpaidChatOnlyAttemptAfterSubscriptionEnd(
        chatSubscription("incomplete_expired", overrides),
      ),
    ).resolves.toBe(false);

    expect(mocks.rpc).not.toHaveBeenCalled();
    expectNoStripeReads();
  });

  it("does not report a close the database declined", async () => {
    database.retire = { data: false, error: null };

    await expect(
      closeUnpaidChatOnlyAttemptAfterSubscriptionEnd(
        chatSubscription("incomplete_expired"),
      ),
    ).resolves.toBe(false);
    expect(rpcCalls("retire_chat_only_checkout_attempt")).toHaveLength(1);
  });

  it("reports a close", async () => {
    await expect(
      closeUnpaidChatOnlyAttemptAfterSubscriptionEnd(
        chatSubscription("incomplete_expired"),
      ),
    ).resolves.toBe(true);
    expect(rpcCalls("retire_chat_only_checkout_attempt")).toHaveLength(1);
  });
});
