import { beforeEach, describe, expect, it, vi } from "vitest";

// Chat Only re-subscribe: a new Checkout may start only after the earlier
// subscription was re-read from Stripe in a terminal status and that fact was
// recorded. These tests pin the order of those steps and every way the path
// must stop instead of selling a second subscription.

const mocks = vi.hoisted(() => {
  class ChatOnlyCheckoutAttemptUnavailableError extends Error {}
  class ChatOnlyCheckoutAttemptConflictError extends Error {}
  return {
    order: [] as string[],
    // Set once the database has accepted a retirement, so the mocked
    // database answers "new_generation" and hands out a new attempt after it.
    state: { retired: false },
    ChatOnlyCheckoutAttemptConflictError,
    createCheckoutSession: vi.fn(),
    retrieveCheckoutSession: vi.fn(),
    retrieveSubscription: vi.fn(),
    cancelSubscription: vi.fn(),
    updateSubscription: vi.fn(),
    expireCheckoutSession: vi.fn(),
    retrievePrice: vi.fn(),
    claimCheckoutPlanFamily: vi.fn(),
    createSmsCheckout: vi.fn(),
    acquireChatOnlyCheckoutAttempt: vi.fn(),
    recordChatOnlyCheckoutSession: vi.fn(),
    releaseChatOnlyCheckoutAttemptClaim: vi.fn(),
    expireChatOnlyCheckoutAttempt: vi.fn(),
    readChatOnlyReacquisitionDecision: vi.fn(),
    retireChatOnlyCheckoutAttempt: vi.fn(),
    canStartChatOnlyReacquisition: vi.fn(),
    syncCheckoutSession: vi.fn(),
    syncStripeSubscription: vi.fn(),
    linkServiceAgreementReference: vi.fn(),
    ChatOnlyCheckoutAttemptUnavailableError,
  };
});

vi.mock("server-only", () => ({}));
vi.mock("@/lib/agreements/service.server", () => ({
  linkServiceAgreementReference: mocks.linkServiceAgreementReference,
}));
vi.mock("./smsBilling.server", () => ({
  createSmsCheckout: mocks.createSmsCheckout,
}));
vi.mock("@/lib/billing/planFamilyLock.server", () => ({
  claimCheckoutPlanFamily: mocks.claimCheckoutPlanFamily,
}));
vi.mock("./chatOnlyCheckoutAttempt.server", () => ({
  acquireChatOnlyCheckoutAttempt: mocks.acquireChatOnlyCheckoutAttempt,
  recordChatOnlyCheckoutSession: mocks.recordChatOnlyCheckoutSession,
  releaseChatOnlyCheckoutAttemptClaim:
    mocks.releaseChatOnlyCheckoutAttemptClaim,
  expireChatOnlyCheckoutAttempt: mocks.expireChatOnlyCheckoutAttempt,
  readChatOnlyReacquisitionDecision: mocks.readChatOnlyReacquisitionDecision,
  retireChatOnlyCheckoutAttempt: mocks.retireChatOnlyCheckoutAttempt,
  canStartChatOnlyReacquisition: mocks.canStartChatOnlyReacquisition,
  ChatOnlyCheckoutAttemptConflictError:
    mocks.ChatOnlyCheckoutAttemptConflictError,
  ChatOnlyCheckoutAttemptRecoveryRequiredError: class extends Error {},
  ChatOnlyCheckoutAttemptUnavailableError:
    mocks.ChatOnlyCheckoutAttemptUnavailableError,
}));
vi.mock("./subscriptionSync", () => ({
  syncCheckoutSession: mocks.syncCheckoutSession,
  syncStripeSubscription: mocks.syncStripeSubscription,
}));
vi.mock("./client", () => ({
  stripe: {
    prices: { retrieve: mocks.retrievePrice },
    subscriptions: {
      retrieve: mocks.retrieveSubscription,
      cancel: mocks.cancelSubscription,
      update: mocks.updateSubscription,
    },
    checkout: {
      sessions: {
        create: mocks.createCheckoutSession,
        retrieve: mocks.retrieveCheckoutSession,
        expire: mocks.expireCheckoutSession,
      },
    },
  },
}));

import {
  ChatOnlyCheckoutPendingExpiryError,
  ChatOnlyCheckoutRecoveredCompletionError,
  ChatOnlyCheckoutSessionExpiredError,
  ChatOnlyReacquisitionUnavailableError,
  ChatOnlySubscriptionStillActiveError,
  createChatOnlyReacquisitionCheckoutSession,
  createCheckoutSession,
} from "./checkout";

const BUSINESS_ID = "10000000-0000-4000-a000-000000000001";
const OLD_ATTEMPT_ID = "20000000-0000-4000-a000-000000000002";
const NEW_ATTEMPT_ID = "20000000-0000-4000-a000-000000000003";
const OLD_SUBSCRIPTION_ID = "sub_oldgeneration1";
const OLD_CUSTOMER_ID = "cus_oldgeneration1";
const OLD_SESSION_ID = "cs_test_old_generation";
const SUCCESS_URL =
  "https://simplassist.com/onboarding?checkout=success&session_id={CHECKOUT_SESSION_ID}";
const CANCEL_URL = "https://simplassist.com/onboarding?checkout=canceled";
const SESSION_EXPIRES_AT = "2026-08-19T13:00:00.000Z";
const AGREEMENT_ID = "12100000-0000-4000-8000-000000000001";

// The fingerprint of the request that created the never-paid attempt, used
// when the new request differs from it (another price or site address).
const OLD_REQUEST_FINGERPRINT = "b".repeat(64);

const reacquire = (
  overrides: Partial<{
    planPriceId: string;
    successUrl: string;
    cancelUrl: string;
  }> = {},
) =>
  createChatOnlyReacquisitionCheckoutSession({
    businessId: BUSINESS_ID,
    planPriceId: "price_chat_only",
    successUrl: SUCCESS_URL,
    cancelUrl: CANCEL_URL,
    agreementId: AGREEMENT_ID,
    ...overrides,
  });

function oldSubscription(
  status: string,
  overrides: Record<string, unknown> = {},
) {
  return {
    id: OLD_SUBSCRIPTION_ID,
    customer: OLD_CUSTOMER_ID,
    status,
    metadata: {
      business_id: BUSINESS_ID,
      plan: "chat_only",
      mode: "onboarding",
      checkout_attempt_id: OLD_ATTEMPT_ID,
    },
    ...overrides,
  };
}

function retirementRequired() {
  mocks.readChatOnlyReacquisitionDecision.mockResolvedValue({
    decision: "retirement_required",
    attemptId: OLD_ATTEMPT_ID,
    subscriptionId: OLD_SUBSCRIPTION_ID,
    customerId: OLD_CUSTOMER_ID,
    sessionId: OLD_SESSION_ID,
  });
}

/** The never-paid attempt's own Checkout Session, as Stripe returns it. */
function oldSession(
  status: "open" | "expired" | "complete",
  overrides: Record<string, unknown> = {},
  fingerprint?: string,
) {
  return {
    id: OLD_SESSION_ID,
    url: status === "open" ? "https://checkout.stripe.test/existing" : null,
    customer: OLD_CUSTOMER_ID,
    subscription: OLD_SUBSCRIPTION_ID,
    client_reference_id: BUSINESS_ID,
    mode: "subscription",
    status,
    payment_status: "unpaid",
    expires_at: Date.parse(SESSION_EXPIRES_AT) / 1_000,
    metadata: {
      business_id: BUSINESS_ID,
      plan: "chat_only",
      mode: "onboarding",
      checkout_attempt_id: OLD_ATTEMPT_ID,
      checkout_request_fingerprint:
        fingerprint ??
        mocks.acquireChatOnlyCheckoutAttempt.mock.calls[0]?.[0]
          .requestFingerprint,
      checkout_session_expires_at: SESSION_EXPIRES_AT,
    },
    ...overrides,
  };
}

/**
 * A live attempt whose first payment never succeeded, with its Session.
 *
 * `changedRequest`: the new request differs from the one that created the
 * attempt (price rotated or site address changed), so while the old attempt
 * is live the database refuses acquisition with a conflict.
 */
function unpaidLiveAttempt(
  sessionStatus: "open" | "expired" | "complete",
  options: {
    changedRequest?: boolean;
    storedSessionId?: string | null;
    session?: Record<string, unknown>;
  } = {},
) {
  const storedSessionId =
    options.storedSessionId === undefined
      ? OLD_SESSION_ID
      : options.storedSessionId;
  mocks.readChatOnlyReacquisitionDecision.mockImplementation(async () =>
    mocks.state.retired
      ? { decision: "new_generation" }
      : {
          decision: "resume_live",
          attemptId: OLD_ATTEMPT_ID,
          subscriptionId: OLD_SUBSCRIPTION_ID,
          customerId: OLD_CUSTOMER_ID,
          sessionId: storedSessionId,
        },
  );
  mocks.acquireChatOnlyCheckoutAttempt.mockImplementation(
    async ({ claimToken }) => {
      mocks.order.push("acquire");
      if (mocks.state.retired) {
        return {
          outcome: "create",
          attemptId: NEW_ATTEMPT_ID,
          claimToken,
          customerId: null,
          sessionExpiresAt: SESSION_EXPIRES_AT,
        };
      }
      if (options.changedRequest) {
        throw new mocks.ChatOnlyCheckoutAttemptConflictError();
      }
      return {
        outcome: "open",
        attemptId: OLD_ATTEMPT_ID,
        sessionId: OLD_SESSION_ID,
        customerId: OLD_CUSTOMER_ID,
        sessionExpiresAt: SESSION_EXPIRES_AT,
      };
    },
  );
  mocks.retrieveCheckoutSession.mockImplementation(async () => {
    mocks.order.push("stripe.checkout.sessions.retrieve");
    return oldSession(
      sessionStatus,
      options.session,
      options.changedRequest ? OLD_REQUEST_FINGERPRINT : undefined,
    );
  });
}

function track<T>(name: string, value: T) {
  return async () => {
    mocks.order.push(name);
    return value;
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.order.length = 0;
  mocks.state.retired = false;
  mocks.retrievePrice.mockResolvedValue({
    id: "price_chat_only",
    active: true,
    type: "recurring",
    currency: "usd",
    unit_amount: 1_000,
    recurring: { interval: "month", interval_count: 1, usage_type: "licensed" },
  });
  mocks.readChatOnlyReacquisitionDecision.mockResolvedValue({
    decision: "new_generation",
  });
  mocks.retireChatOnlyCheckoutAttempt.mockImplementation(async () => {
    mocks.order.push("retire");
    mocks.state.retired = true;
    return true;
  });
  mocks.retrieveSubscription.mockImplementation(
    track("stripe.subscriptions.retrieve", oldSubscription("canceled")),
  );
  mocks.acquireChatOnlyCheckoutAttempt.mockImplementation(
    async ({ claimToken }) => {
      mocks.order.push("acquire");
      return {
        outcome: "create",
        attemptId: NEW_ATTEMPT_ID,
        claimToken,
        customerId: null,
        sessionExpiresAt: SESSION_EXPIRES_AT,
      };
    },
  );
  mocks.createCheckoutSession.mockImplementation(async (params) => {
    mocks.order.push("stripe.checkout.sessions.create");
    return {
      id: "cs_test_new_generation",
      url: "https://checkout.stripe.test/new",
      customer: params.customer ?? null,
      subscription: null,
      client_reference_id: params.client_reference_id ?? null,
      mode: params.mode,
      status: "open",
      payment_status: "unpaid",
      expires_at: params.expires_at,
      metadata: params.metadata,
    };
  });
  mocks.recordChatOnlyCheckoutSession.mockResolvedValue(undefined);
  mocks.releaseChatOnlyCheckoutAttemptClaim.mockResolvedValue(undefined);
  mocks.expireChatOnlyCheckoutAttempt.mockResolvedValue(undefined);
  mocks.syncStripeSubscription.mockResolvedValue(null);
});

function expectNoStripeWrites() {
  expect(mocks.cancelSubscription).not.toHaveBeenCalled();
  expect(mocks.updateSubscription).not.toHaveBeenCalled();
  expect(mocks.expireCheckoutSession).not.toHaveBeenCalled();
}

describe("a first purchase is untouched by re-subscribe", () => {
  it("never reads the re-subscribe decision or the old subscription", async () => {
    await expect(
      createCheckoutSession(
        BUSINESS_ID,
        "chat_only",
        "price_chat_only",
        null,
        SUCCESS_URL,
        CANCEL_URL,
        "onboarding",
        true,
      ),
    ).resolves.toBe("https://checkout.stripe.test/new");

    expect(mocks.readChatOnlyReacquisitionDecision).not.toHaveBeenCalled();
    expect(mocks.retrieveSubscription).not.toHaveBeenCalled();
    expect(mocks.retireChatOnlyCheckoutAttempt).not.toHaveBeenCalled();
    expect(mocks.order).toEqual(["acquire", "stripe.checkout.sessions.create"]);
  });

  it("still surfaces the original unavailable error to a first purchase", async () => {
    mocks.acquireChatOnlyCheckoutAttempt.mockRejectedValue(
      new mocks.ChatOnlyCheckoutAttemptUnavailableError(),
    );

    await expect(
      createCheckoutSession(
        BUSINESS_ID,
        "chat_only",
        "price_chat_only",
        null,
        SUCCESS_URL,
        CANCEL_URL,
        "onboarding",
        true,
      ),
    ).rejects.toBeInstanceOf(mocks.ChatOnlyCheckoutAttemptUnavailableError);
  });
});

describe("an ended, once-paid subscription", () => {
  it.each(["canceled", "incomplete_expired"] as const)(
    "retires a Stripe-%s subscription before anything new is acquired",
    async (status) => {
      retirementRequired();
      mocks.retrieveSubscription.mockImplementation(
        track("stripe.subscriptions.retrieve", oldSubscription(status)),
      );

      await expect(reacquire()).resolves.toBe(
        "https://checkout.stripe.test/new",
      );

      expect(mocks.order).toEqual([
        "stripe.subscriptions.retrieve",
        "retire",
        "acquire",
        "stripe.checkout.sessions.create",
      ]);
      expect(mocks.retrieveSubscription).toHaveBeenCalledExactlyOnceWith(
        OLD_SUBSCRIPTION_ID,
      );
      expect(mocks.retireChatOnlyCheckoutAttempt).toHaveBeenCalledExactlyOnceWith({
        businessId: BUSINESS_ID,
        attemptId: OLD_ATTEMPT_ID,
        subscriptionId: OLD_SUBSCRIPTION_ID,
        customerId: OLD_CUSTOMER_ID,
        subscriptionStatus: status,
        sessionId: null,
        sessionStatus: null,
      });
      expectNoStripeWrites();
    },
  );

  it("creates the new Checkout exactly like a first one: new attempt id, no reused customer, no discount", async () => {
    retirementRequired();

    await reacquire();

    expect(mocks.createCheckoutSession).toHaveBeenCalledExactlyOnceWith(
      {
        client_reference_id: BUSINESS_ID,
        mode: "subscription",
        payment_method_types: ["card"],
        allow_promotion_codes: true,
        line_items: [{ price: "price_chat_only", quantity: 1 }],
        success_url: SUCCESS_URL,
        cancel_url: CANCEL_URL,
        expires_at: Date.parse(SESSION_EXPIRES_AT) / 1_000,
        subscription_data: {
          metadata: expect.objectContaining({
            business_id: BUSINESS_ID,
            plan: "chat_only",
            mode: "onboarding",
            checkout_attempt_id: NEW_ATTEMPT_ID,
          }),
        },
        metadata: expect.objectContaining({
          checkout_attempt_id: NEW_ATTEMPT_ID,
        }),
      },
      { idempotencyKey: `chat-checkout-session-v1:${NEW_ATTEMPT_ID}` },
    );
    expect(mocks.recordChatOnlyCheckoutSession).toHaveBeenCalledOnce();
    expect(mocks.linkServiceAgreementReference).toHaveBeenCalledWith(
      AGREEMENT_ID,
      "stripe_checkout",
      "cs_test_new_generation",
    );
  });

  it("goes straight to acquisition once the earlier subscription is already retired", async () => {
    mocks.readChatOnlyReacquisitionDecision.mockResolvedValue({
      decision: "new_generation",
    });

    await expect(reacquire()).resolves.toBe("https://checkout.stripe.test/new");

    expect(mocks.retrieveSubscription).not.toHaveBeenCalled();
    expect(mocks.retireChatOnlyCheckoutAttempt).not.toHaveBeenCalled();
    expect(mocks.order).toEqual(["acquire", "stripe.checkout.sessions.create"]);
  });

  it.each(["active", "trialing", "past_due"] as const)(
    "never sells a second subscription while Stripe says %s, and refreshes the stale record",
    async (status) => {
      retirementRequired();
      const live = oldSubscription(status);
      mocks.retrieveSubscription.mockResolvedValue(live);

      await expect(reacquire()).rejects.toBeInstanceOf(
        ChatOnlySubscriptionStillActiveError,
      );

      expect(mocks.syncStripeSubscription).toHaveBeenCalledExactlyOnceWith(
        live,
        { businessId: BUSINESS_ID },
      );
      expect(mocks.retireChatOnlyCheckoutAttempt).not.toHaveBeenCalled();
      expect(mocks.acquireChatOnlyCheckoutAttempt).not.toHaveBeenCalled();
      expect(mocks.createCheckoutSession).not.toHaveBeenCalled();
      expectNoStripeWrites();
    },
  );

  it.each(["unpaid", "paused", "some_future_status"])(
    "leaves a Stripe-%s subscription to support",
    async (status) => {
      retirementRequired();
      mocks.retrieveSubscription.mockResolvedValue(oldSubscription(status));

      await expect(reacquire()).rejects.toBeInstanceOf(
        ChatOnlyReacquisitionUnavailableError,
      );

      expect(mocks.syncStripeSubscription).not.toHaveBeenCalled();
      expect(mocks.retireChatOnlyCheckoutAttempt).not.toHaveBeenCalled();
      expect(mocks.acquireChatOnlyCheckoutAttempt).not.toHaveBeenCalled();
      expect(mocks.createCheckoutSession).not.toHaveBeenCalled();
    },
  );

  it("waits while Stripe still reports incomplete", async () => {
    retirementRequired();
    mocks.retrieveSubscription.mockResolvedValue(oldSubscription("incomplete"));

    await expect(reacquire()).rejects.toBeInstanceOf(
      ChatOnlyCheckoutPendingExpiryError,
    );
    expect(mocks.acquireChatOnlyCheckoutAttempt).not.toHaveBeenCalled();
  });

  it.each([
    ["another subscription id", { id: "sub_someoneelse" }],
    ["another customer", { customer: "cus_someoneelse" }],
    ["an expanded other customer", { customer: { id: "cus_someoneelse" } }],
    ["another business", { metadata: { business_id: "10000000-0000-4000-a000-00000000ffff", plan: "chat_only", checkout_attempt_id: OLD_ATTEMPT_ID } }],
    ["another attempt", { metadata: { business_id: BUSINESS_ID, plan: "chat_only", checkout_attempt_id: NEW_ATTEMPT_ID } }],
    ["a texting plan", { metadata: { business_id: BUSINESS_ID, plan: "sms_and_chat", checkout_attempt_id: OLD_ATTEMPT_ID } }],
    ["no metadata", { metadata: {} }],
  ])(
    "refuses a canceled Stripe object that is not this attempt's subscription: %s",
    async (_label, overrides) => {
      retirementRequired();
      mocks.retrieveSubscription.mockResolvedValue(
        oldSubscription("canceled", overrides),
      );

      await expect(reacquire()).rejects.toBeInstanceOf(
        ChatOnlyReacquisitionUnavailableError,
      );

      expect(mocks.retireChatOnlyCheckoutAttempt).not.toHaveBeenCalled();
      expect(mocks.acquireChatOnlyCheckoutAttempt).not.toHaveBeenCalled();
      expect(mocks.createCheckoutSession).not.toHaveBeenCalled();
    },
  );

  it("stops when Stripe cannot be read, without guessing", async () => {
    retirementRequired();
    const stripeDown = new Error("stripe unavailable");
    mocks.retrieveSubscription.mockRejectedValue(stripeDown);

    await expect(reacquire()).rejects.toBe(stripeDown);
    expect(mocks.retireChatOnlyCheckoutAttempt).not.toHaveBeenCalled();
    expect(mocks.acquireChatOnlyCheckoutAttempt).not.toHaveBeenCalled();
  });

  it("answers contact support when Stripe no longer has the earlier subscription", async () => {
    retirementRequired();
    mocks.retrieveSubscription.mockRejectedValue(
      Object.assign(new Error("No such subscription"), {
        code: "resource_missing",
        statusCode: 404,
      }),
    );

    // Retrying could never succeed, so this is not left as a generic error.
    await expect(reacquire()).rejects.toBeInstanceOf(
      ChatOnlyReacquisitionUnavailableError,
    );
    expect(mocks.retireChatOnlyCheckoutAttempt).not.toHaveBeenCalled();
    expect(mocks.acquireChatOnlyCheckoutAttempt).not.toHaveBeenCalled();
    expect(mocks.createCheckoutSession).not.toHaveBeenCalled();
  });

  it("stops when the database declines the retirement", async () => {
    retirementRequired();
    mocks.retireChatOnlyCheckoutAttempt.mockResolvedValue(false);

    await expect(reacquire()).rejects.toBeInstanceOf(
      ChatOnlyReacquisitionUnavailableError,
    );
    expect(mocks.acquireChatOnlyCheckoutAttempt).not.toHaveBeenCalled();
    expect(mocks.createCheckoutSession).not.toHaveBeenCalled();
  });

  it("stops when the retirement write fails", async () => {
    retirementRequired();
    const databaseDown = new Error("database unavailable");
    mocks.retireChatOnlyCheckoutAttempt.mockRejectedValue(databaseDown);

    await expect(reacquire()).rejects.toBe(databaseDown);
    expect(mocks.acquireChatOnlyCheckoutAttempt).not.toHaveBeenCalled();
  });
});

describe("accounts the database keeps with support", () => {
  it.each([
    ["the migration is not applied", { decision: "unavailable", reason: "not_installed" }],
    ["a texting upgrade exists", { decision: "unavailable", reason: "texting_upgrade" }],
    ["the picture changed to a first purchase", { decision: "first_time" }],
  ])("touches neither Stripe nor the attempt when %s", async (_label, decision) => {
    mocks.readChatOnlyReacquisitionDecision.mockResolvedValue(decision);

    await expect(reacquire()).rejects.toBeInstanceOf(
      ChatOnlyReacquisitionUnavailableError,
    );

    expect(mocks.retrieveSubscription).not.toHaveBeenCalled();
    expect(mocks.retireChatOnlyCheckoutAttempt).not.toHaveBeenCalled();
    expect(mocks.acquireChatOnlyCheckoutAttempt).not.toHaveBeenCalled();
    expect(mocks.createCheckoutSession).not.toHaveBeenCalled();
  });

  it("answers contact support when the database still refuses the acquisition", async () => {
    mocks.readChatOnlyReacquisitionDecision.mockResolvedValue({
      decision: "new_generation",
    });
    mocks.acquireChatOnlyCheckoutAttempt.mockRejectedValue(
      new mocks.ChatOnlyCheckoutAttemptUnavailableError(),
    );

    await expect(reacquire()).rejects.toBeInstanceOf(
      ChatOnlyReacquisitionUnavailableError,
    );
    expect(mocks.createCheckoutSession).not.toHaveBeenCalled();
  });

  it("passes any other acquisition error through unchanged", async () => {
    const conflict = new Error("chat_only_checkout_attempt_conflict");
    mocks.acquireChatOnlyCheckoutAttempt.mockRejectedValue(conflict);

    await expect(reacquire()).rejects.toBe(conflict);
  });
});

describe("a first payment that never succeeded", () => {
  it("returns the same open Checkout so the customer can retry the same subscription", async () => {
    unpaidLiveAttempt("open");
    mocks.retrieveSubscription.mockImplementation(
      track("stripe.subscriptions.retrieve", oldSubscription("incomplete")),
    );

    await expect(reacquire()).resolves.toBe(
      "https://checkout.stripe.test/existing",
    );

    // One read of the subscription decides nothing is over yet; the old
    // Session is then read once, by the ordinary path, and handed back.
    expect(mocks.order).toEqual([
      "stripe.subscriptions.retrieve",
      "acquire",
      "stripe.checkout.sessions.retrieve",
    ]);
    expect(mocks.retireChatOnlyCheckoutAttempt).not.toHaveBeenCalled();
    expect(mocks.expireChatOnlyCheckoutAttempt).not.toHaveBeenCalled();
    expect(mocks.createCheckoutSession).not.toHaveBeenCalled();
    expectNoStripeWrites();
  });

  it("does not close an attempt whose Checkout is still open, even if Stripe ended the subscription", async () => {
    unpaidLiveAttempt("open");
    mocks.retrieveSubscription.mockResolvedValue(
      oldSubscription("incomplete_expired"),
    );

    await expect(reacquire()).resolves.toBe(
      "https://checkout.stripe.test/existing",
    );

    expect(mocks.retireChatOnlyCheckoutAttempt).not.toHaveBeenCalled();
    expect(mocks.createCheckoutSession).not.toHaveBeenCalled();
    expectNoStripeWrites();
  });

  it("still returns the same open Checkout when the early Stripe read fails", async () => {
    unpaidLiveAttempt("open");
    mocks.retrieveSubscription.mockRejectedValue(new Error("stripe unavailable"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await expect(reacquire()).resolves.toBe(
      "https://checkout.stripe.test/existing",
    );

    expect(mocks.retireChatOnlyCheckoutAttempt).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it.each([
    ["incomplete_expired", "expired"],
    ["canceled", "expired"],
    ["canceled", "complete"],
    ["incomplete_expired", "complete"],
  ] as const)(
    "closes the attempt once Stripe reports the subscription %s and its Checkout %s, then creates the new Checkout in the same request",
    async (status, sessionStatus) => {
      unpaidLiveAttempt(sessionStatus);
      mocks.retrieveSubscription.mockImplementation(
        track("stripe.subscriptions.retrieve", oldSubscription(status)),
      );

      await expect(reacquire()).resolves.toBe(
        "https://checkout.stripe.test/new",
      );

      expect(mocks.order).toEqual([
        "stripe.subscriptions.retrieve",
        "stripe.checkout.sessions.retrieve",
        "retire",
        "acquire",
        "stripe.checkout.sessions.create",
      ]);
      expect(mocks.retrieveCheckoutSession).toHaveBeenCalledExactlyOnceWith(
        OLD_SESSION_ID,
      );
      expect(mocks.retireChatOnlyCheckoutAttempt).toHaveBeenCalledExactlyOnceWith({
        businessId: BUSINESS_ID,
        attemptId: OLD_ATTEMPT_ID,
        subscriptionId: OLD_SUBSCRIPTION_ID,
        customerId: OLD_CUSTOMER_ID,
        subscriptionStatus: status,
        sessionId: OLD_SESSION_ID,
        sessionStatus,
      });
      // The ordinary expiry cannot close an attempt that holds a subscription.
      expect(mocks.expireChatOnlyCheckoutAttempt).not.toHaveBeenCalled();
      expect(mocks.syncCheckoutSession).not.toHaveBeenCalled();
      // Acquisition, not a second read here, decides what happens next.
      expect(mocks.readChatOnlyReacquisitionDecision).toHaveBeenCalledOnce();
      // The new Checkout belongs to the new attempt, never the old one.
      expect(mocks.createCheckoutSession).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          metadata: expect.objectContaining({
            checkout_attempt_id: NEW_ATTEMPT_ID,
          }),
        }),
        { idempotencyKey: `chat-checkout-session-v1:${NEW_ATTEMPT_ID}` },
      );
      expectNoStripeWrites();
    },
  );

  it("accepts an expired Checkout on which Stripe reports no subscription or customer", async () => {
    unpaidLiveAttempt("expired", {
      session: { subscription: null, customer: null },
    });
    mocks.retrieveSubscription.mockResolvedValue(
      oldSubscription("incomplete_expired"),
    );

    await expect(reacquire()).resolves.toBe("https://checkout.stripe.test/new");
    expect(mocks.retireChatOnlyCheckoutAttempt).toHaveBeenCalledOnce();
  });

  describe("after the price or the site address changed", () => {
    const changedRequests = [
      ["a rotated price", { planPriceId: "price_chat_only_rotated" }],
      [
        "a changed site address",
        {
          successUrl:
            "https://app.simplassist.com/onboarding?checkout=success&session_id={CHECKOUT_SESSION_ID}",
          cancelUrl: "https://app.simplassist.com/onboarding?checkout=canceled",
        },
      ],
    ] as const;

    beforeEach(() => {
      mocks.retrievePrice.mockImplementation(async (id: string) => ({
        id,
        active: true,
        type: "recurring",
        currency: "usd",
        unit_amount: 1_000,
        recurring: {
          interval: "month",
          interval_count: 1,
          usage_type: "licensed",
        },
      }));
    });

    it.each(changedRequests)(
      "closes the finished attempt before acquisition and creates the new Checkout: %s",
      async (_label, request) => {
        unpaidLiveAttempt("expired", { changedRequest: true });
        mocks.retrieveSubscription.mockImplementation(
          track(
            "stripe.subscriptions.retrieve",
            oldSubscription("incomplete_expired"),
          ),
        );

        await expect(reacquire(request)).resolves.toBe(
          "https://checkout.stripe.test/new",
        );

        // The retirement comes first, so acquisition never sees the old
        // attempt's price or address.
        expect(mocks.order).toEqual([
          "stripe.subscriptions.retrieve",
          "stripe.checkout.sessions.retrieve",
          "retire",
          "acquire",
          "stripe.checkout.sessions.create",
        ]);
        expect(
          mocks.retireChatOnlyCheckoutAttempt,
        ).toHaveBeenCalledExactlyOnceWith({
          businessId: BUSINESS_ID,
          attemptId: OLD_ATTEMPT_ID,
          subscriptionId: OLD_SUBSCRIPTION_ID,
          customerId: OLD_CUSTOMER_ID,
          subscriptionStatus: "incomplete_expired",
          sessionId: OLD_SESSION_ID,
          sessionStatus: "expired",
        });
        expect(mocks.acquireChatOnlyCheckoutAttempt).toHaveBeenCalledOnce();
        expect(mocks.createCheckoutSession).toHaveBeenCalledOnce();
        expectNoStripeWrites();
      },
    );

    it.each(changedRequests)(
      "leaves the conflict exactly as it was while Stripe still reports incomplete: %s",
      async (_label, request) => {
        unpaidLiveAttempt("expired", { changedRequest: true });
        mocks.retrieveSubscription.mockResolvedValue(
          oldSubscription("incomplete"),
        );

        await expect(reacquire(request)).rejects.toBeInstanceOf(
          mocks.ChatOnlyCheckoutAttemptConflictError,
        );

        // Not terminal, so the old Session is not even read.
        expect(mocks.retrieveCheckoutSession).not.toHaveBeenCalled();
        expect(mocks.retireChatOnlyCheckoutAttempt).not.toHaveBeenCalled();
        expect(mocks.createCheckoutSession).not.toHaveBeenCalled();
        expectNoStripeWrites();
      },
    );

    it.each(["active", "trialing", "past_due", "unpaid", "paused"])(
      "leaves the conflict as it was while Stripe reports %s",
      async (status) => {
        unpaidLiveAttempt("expired", { changedRequest: true });
        mocks.retrieveSubscription.mockResolvedValue(oldSubscription(status));

        await expect(reacquire()).rejects.toBeInstanceOf(
          mocks.ChatOnlyCheckoutAttemptConflictError,
        );

        expect(mocks.retrieveCheckoutSession).not.toHaveBeenCalled();
        expect(mocks.retireChatOnlyCheckoutAttempt).not.toHaveBeenCalled();
        expect(mocks.syncStripeSubscription).not.toHaveBeenCalled();
      },
    );

    it("does not close while the old Checkout is still open", async () => {
      unpaidLiveAttempt("open", { changedRequest: true });
      mocks.retrieveSubscription.mockResolvedValue(
        oldSubscription("incomplete_expired"),
      );

      await expect(reacquire()).rejects.toBeInstanceOf(
        mocks.ChatOnlyCheckoutAttemptConflictError,
      );
      expect(mocks.retireChatOnlyCheckoutAttempt).not.toHaveBeenCalled();
    });

    it.each([
      ["another Session id", { id: "cs_test_someone_else" }],
      ["another business reference", { client_reference_id: "10000000-0000-4000-a000-00000000ffff" }],
      ["another business in metadata", { metadata: { business_id: "10000000-0000-4000-a000-00000000ffff", plan: "chat_only", mode: "onboarding", checkout_attempt_id: OLD_ATTEMPT_ID } }],
      ["another attempt", { metadata: { business_id: BUSINESS_ID, plan: "chat_only", mode: "onboarding", checkout_attempt_id: NEW_ATTEMPT_ID } }],
      ["a texting plan", { metadata: { business_id: BUSINESS_ID, plan: "sms_and_chat", mode: "onboarding", checkout_attempt_id: OLD_ATTEMPT_ID } }],
      ["a billing-page Session", { metadata: { business_id: BUSINESS_ID, plan: "chat_only", mode: "billing", checkout_attempt_id: OLD_ATTEMPT_ID } }],
      ["no metadata", { metadata: {} }],
      ["a one-off payment Session", { mode: "payment" }],
      ["another subscription", { subscription: "sub_someoneelse" }],
      ["another customer", { customer: "cus_someoneelse" }],
    ])(
      "does not close on a Checkout that is not the attempt's own: %s",
      async (_label, session) => {
        unpaidLiveAttempt("expired", { changedRequest: true, session });
        mocks.retrieveSubscription.mockResolvedValue(
          oldSubscription("incomplete_expired"),
        );

        await expect(reacquire()).rejects.toBeInstanceOf(
          mocks.ChatOnlyCheckoutAttemptConflictError,
        );

        expect(mocks.retireChatOnlyCheckoutAttempt).not.toHaveBeenCalled();
        expect(mocks.createCheckoutSession).not.toHaveBeenCalled();
      },
    );

    it("does not accept a completed Checkout that names no subscription", async () => {
      unpaidLiveAttempt("complete", {
        changedRequest: true,
        session: { subscription: null },
      });
      mocks.retrieveSubscription.mockResolvedValue(oldSubscription("canceled"));

      await expect(reacquire()).rejects.toBeInstanceOf(
        mocks.ChatOnlyCheckoutAttemptConflictError,
      );
      expect(mocks.retireChatOnlyCheckoutAttempt).not.toHaveBeenCalled();
    });

    it.each([
      ["another customer", { customer: "cus_someoneelse" }],
      ["another attempt", { metadata: { business_id: BUSINESS_ID, plan: "chat_only", checkout_attempt_id: NEW_ATTEMPT_ID } }],
      ["another business", { metadata: { business_id: "10000000-0000-4000-a000-00000000ffff", plan: "chat_only", checkout_attempt_id: OLD_ATTEMPT_ID } }],
    ])(
      "does not close on a Stripe subscription that is not the attempt's own: %s",
      async (_label, overrides) => {
        unpaidLiveAttempt("expired", { changedRequest: true });
        mocks.retrieveSubscription.mockResolvedValue(
          oldSubscription("incomplete_expired", overrides),
        );

        await expect(reacquire()).rejects.toBeInstanceOf(
          mocks.ChatOnlyCheckoutAttemptConflictError,
        );

        expect(mocks.retrieveCheckoutSession).not.toHaveBeenCalled();
        expect(mocks.retireChatOnlyCheckoutAttempt).not.toHaveBeenCalled();
      },
    );

    it("does nothing early when the attempt has no stored Checkout Session", async () => {
      unpaidLiveAttempt("expired", {
        changedRequest: true,
        storedSessionId: null,
      });

      await expect(reacquire()).rejects.toBeInstanceOf(
        mocks.ChatOnlyCheckoutAttemptConflictError,
      );

      expect(mocks.retrieveSubscription).not.toHaveBeenCalled();
      expect(mocks.retrieveCheckoutSession).not.toHaveBeenCalled();
      expect(mocks.retireChatOnlyCheckoutAttempt).not.toHaveBeenCalled();
    });

    it("leaves the conflict as it was when the database declines the close", async () => {
      unpaidLiveAttempt("expired", { changedRequest: true });
      mocks.retrieveSubscription.mockResolvedValue(
        oldSubscription("incomplete_expired"),
      );
      mocks.retireChatOnlyCheckoutAttempt.mockResolvedValue(false);

      await expect(reacquire()).rejects.toBeInstanceOf(
        mocks.ChatOnlyCheckoutAttemptConflictError,
      );
      expect(mocks.createCheckoutSession).not.toHaveBeenCalled();
    });

    it.each([
      ["the old Session cannot be read", "session"],
      ["the close cannot be written", "retire"],
    ])("leaves the conflict as it was when %s", async (_label, failing) => {
      unpaidLiveAttempt("expired", { changedRequest: true });
      mocks.retrieveSubscription.mockResolvedValue(
        oldSubscription("incomplete_expired"),
      );
      if (failing === "session") {
        mocks.retrieveCheckoutSession.mockRejectedValue(new Error("stripe down"));
      } else {
        mocks.retireChatOnlyCheckoutAttempt.mockRejectedValue(
          new Error("database down"),
        );
      }
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

      await expect(reacquire()).rejects.toBeInstanceOf(
        mocks.ChatOnlyCheckoutAttemptConflictError,
      );

      expect(mocks.createCheckoutSession).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledOnce();
      warn.mockRestore();
    });
  });

  it("keeps waiting while the expired attempt's subscription is still incomplete at Stripe", async () => {
    unpaidLiveAttempt("expired");
    mocks.retrieveSubscription.mockResolvedValue(oldSubscription("incomplete"));

    await expect(reacquire()).rejects.toBeInstanceOf(
      ChatOnlyCheckoutPendingExpiryError,
    );

    expect(mocks.retireChatOnlyCheckoutAttempt).not.toHaveBeenCalled();
    expect(mocks.expireChatOnlyCheckoutAttempt).not.toHaveBeenCalled();
    expect(mocks.createCheckoutSession).not.toHaveBeenCalled();
    expectNoStripeWrites();
  });

  it("does not retire on a mismatched Stripe object", async () => {
    unpaidLiveAttempt("expired");
    mocks.retrieveSubscription.mockResolvedValue(
      oldSubscription("incomplete_expired", { customer: "cus_someoneelse" }),
    );

    await expect(reacquire()).rejects.toBeInstanceOf(
      ChatOnlyReacquisitionUnavailableError,
    );
    expect(mocks.retireChatOnlyCheckoutAttempt).not.toHaveBeenCalled();
  });

  it("stops when the database declines to close the expired attempt", async () => {
    unpaidLiveAttempt("expired");
    mocks.retrieveSubscription.mockResolvedValue(
      oldSubscription("incomplete_expired"),
    );
    mocks.retireChatOnlyCheckoutAttempt.mockResolvedValue(false);

    await expect(reacquire()).rejects.toBeInstanceOf(
      ChatOnlyReacquisitionUnavailableError,
    );
    // A declined close is not a close: the attempt is still carried through
    // the request as the live never-paid one (so the ordinary expired-Session
    // path asks once more), and nothing new is created.
    expect(mocks.retireChatOnlyCheckoutAttempt).toHaveBeenCalledTimes(2);
    expect(mocks.createCheckoutSession).not.toHaveBeenCalled();
  });

  describe("a Checkout that names a different subscription than its attempt", () => {
    // First try in a Checkout leaves sub_1 unpaid and bound to the attempt; a
    // retry in the same Checkout completes with another, paid subscription.
    // A day later sub_1 is finished at Stripe and the customer clicks pay.
    const PAID_SUBSCRIPTION_ID = "sub_paidsecondtry1";

    it.each(["incomplete_expired", "canceled"] as const)(
      "never retires the attempt of a completed Checkout that sold another subscription (attempt's own is %s)",
      async (status) => {
        unpaidLiveAttempt("complete", {
          session: {
            subscription: PAID_SUBSCRIPTION_ID,
            payment_status: "paid",
          },
        });
        mocks.retrieveSubscription.mockResolvedValue(oldSubscription(status));
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);

        await expect(reacquire()).rejects.toBeInstanceOf(
          ChatOnlyReacquisitionUnavailableError,
        );

        expect(mocks.retireChatOnlyCheckoutAttempt).not.toHaveBeenCalled();
        expect(mocks.expireChatOnlyCheckoutAttempt).not.toHaveBeenCalled();
        expect(mocks.syncCheckoutSession).not.toHaveBeenCalled();
        expect(mocks.createCheckoutSession).not.toHaveBeenCalled();
        expectNoStripeWrites();
        // Staff can find it: one line, identifiers only.
        expect(error).toHaveBeenCalledExactlyOnceWith(
          "[stripe:chat-checkout] Checkout does not match the subscription on its attempt; left for support",
          {
            businessId: BUSINESS_ID,
            attemptId: OLD_ATTEMPT_ID,
            checkoutSessionId: OLD_SESSION_ID,
            checkoutSessionStatus: "complete",
            attemptSubscriptionId: OLD_SUBSCRIPTION_ID,
            checkoutSubscriptionId: PAID_SUBSCRIPTION_ID,
          },
        );
        error.mockRestore();
      },
    );

    it("holds the same line when the other subscription arrives as an expanded object", async () => {
      unpaidLiveAttempt("complete", {
        session: { subscription: { id: PAID_SUBSCRIPTION_ID } },
      });
      mocks.retrieveSubscription.mockResolvedValue(oldSubscription("canceled"));
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);

      await expect(reacquire()).rejects.toBeInstanceOf(
        ChatOnlyReacquisitionUnavailableError,
      );
      expect(mocks.retireChatOnlyCheckoutAttempt).not.toHaveBeenCalled();
      expect(mocks.createCheckoutSession).not.toHaveBeenCalled();
      error.mockRestore();
    });

    it("does not retire a completed Checkout that names no subscription", async () => {
      unpaidLiveAttempt("complete", { session: { subscription: null } });
      mocks.retrieveSubscription.mockResolvedValue(oldSubscription("canceled"));
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);

      await expect(reacquire()).rejects.toBeInstanceOf(
        ChatOnlyReacquisitionUnavailableError,
      );
      expect(mocks.retireChatOnlyCheckoutAttempt).not.toHaveBeenCalled();
      expect(mocks.syncCheckoutSession).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledOnce();
      error.mockRestore();
    });

    it("does not retire an expired Checkout that names another subscription", async () => {
      unpaidLiveAttempt("expired", {
        session: { subscription: PAID_SUBSCRIPTION_ID },
      });
      mocks.retrieveSubscription.mockResolvedValue(
        oldSubscription("incomplete_expired"),
      );
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);

      await expect(reacquire()).rejects.toBeInstanceOf(
        ChatOnlyReacquisitionUnavailableError,
      );
      expect(mocks.retireChatOnlyCheckoutAttempt).not.toHaveBeenCalled();
      expect(mocks.createCheckoutSession).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledOnce();
      error.mockRestore();
    });

    it("stops there even while the attempt's own subscription is still live or open", async () => {
      for (const status of ["incomplete", "active"]) {
        mocks.state.retired = false;
        unpaidLiveAttempt("complete", {
          session: { subscription: PAID_SUBSCRIPTION_ID },
        });
        mocks.retrieveSubscription.mockResolvedValue(oldSubscription(status));
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);

        await expect(reacquire()).rejects.toBeInstanceOf(
          ChatOnlyReacquisitionUnavailableError,
        );
        // The ordinary completion sync would bind the wrong subscription.
        expect(mocks.syncCheckoutSession).not.toHaveBeenCalled();
        expect(mocks.retireChatOnlyCheckoutAttempt).not.toHaveBeenCalled();
        error.mockRestore();
      }
    });

    it("leaves an open Checkout alone: the customer still gets the same page back", async () => {
      unpaidLiveAttempt("open", {
        session: { subscription: PAID_SUBSCRIPTION_ID },
      });
      mocks.retrieveSubscription.mockResolvedValue(oldSubscription("incomplete"));

      await expect(reacquire()).resolves.toBe(
        "https://checkout.stripe.test/existing",
      );
    });
  });

  it("hands a completed Checkout with a live subscription to the ordinary completion sync", async () => {
    unpaidLiveAttempt("complete");
    mocks.retrieveSubscription.mockResolvedValue(oldSubscription("active"));
    const synced = {
      businessId: BUSINESS_ID,
      customerId: OLD_CUSTOMER_ID,
      subscriptionId: OLD_SUBSCRIPTION_ID,
      plan: "chat_only" as const,
    };
    mocks.syncCheckoutSession.mockResolvedValue(synced);

    await expect(reacquire()).rejects.toBeInstanceOf(
      ChatOnlyCheckoutRecoveredCompletionError,
    );

    expect(mocks.syncCheckoutSession).toHaveBeenCalledOnce();
    expect(mocks.retireChatOnlyCheckoutAttempt).not.toHaveBeenCalled();
    expect(mocks.createCheckoutSession).not.toHaveBeenCalled();
  });

  it("expires a later generation's subscription-free attempt the ordinary way", async () => {
    mocks.readChatOnlyReacquisitionDecision.mockResolvedValue({
      decision: "resume_live",
      attemptId: NEW_ATTEMPT_ID,
      subscriptionId: null,
      customerId: null,
    });
    mocks.acquireChatOnlyCheckoutAttempt.mockResolvedValue({
      outcome: "open",
      attemptId: NEW_ATTEMPT_ID,
      sessionId: "cs_test_new_generation",
      customerId: null,
      sessionExpiresAt: SESSION_EXPIRES_AT,
    });
    mocks.retrieveCheckoutSession.mockImplementation(async () => ({
      id: "cs_test_new_generation",
      url: null,
      customer: null,
      subscription: null,
      client_reference_id: BUSINESS_ID,
      mode: "subscription",
      status: "expired",
      payment_status: "unpaid",
      expires_at: Date.parse(SESSION_EXPIRES_AT) / 1_000,
      metadata: {
        business_id: BUSINESS_ID,
        plan: "chat_only",
        mode: "onboarding",
        checkout_attempt_id: NEW_ATTEMPT_ID,
        checkout_request_fingerprint:
          mocks.acquireChatOnlyCheckoutAttempt.mock.calls[0]?.[0]
            .requestFingerprint,
        checkout_session_expires_at: SESSION_EXPIRES_AT,
      },
    }));

    await expect(reacquire()).rejects.toBeInstanceOf(
      ChatOnlyCheckoutSessionExpiredError,
    );

    expect(mocks.expireChatOnlyCheckoutAttempt).toHaveBeenCalledOnce();
    expect(mocks.retrieveSubscription).not.toHaveBeenCalled();
    expect(mocks.retireChatOnlyCheckoutAttempt).not.toHaveBeenCalled();
  });

  it("ignores the never-paid subscription when acquisition returns a different attempt", async () => {
    unpaidLiveAttempt("expired");
    mocks.acquireChatOnlyCheckoutAttempt.mockResolvedValue({
      outcome: "open",
      attemptId: NEW_ATTEMPT_ID,
      sessionId: OLD_SESSION_ID,
      customerId: null,
      sessionExpiresAt: SESSION_EXPIRES_AT,
    });
    mocks.retrieveCheckoutSession.mockImplementation(async () => ({
      id: OLD_SESSION_ID,
      url: null,
      customer: null,
      subscription: null,
      client_reference_id: BUSINESS_ID,
      mode: "subscription",
      status: "expired",
      payment_status: "unpaid",
      expires_at: Date.parse(SESSION_EXPIRES_AT) / 1_000,
      metadata: {
        business_id: BUSINESS_ID,
        plan: "chat_only",
        mode: "onboarding",
        checkout_attempt_id: NEW_ATTEMPT_ID,
        checkout_request_fingerprint:
          mocks.acquireChatOnlyCheckoutAttempt.mock.calls[0]?.[0]
            .requestFingerprint,
        checkout_session_expires_at: SESSION_EXPIRES_AT,
      },
    }));

    await expect(reacquire()).rejects.toBeInstanceOf(
      ChatOnlyCheckoutSessionExpiredError,
    );

    // The retirement is never applied to an attempt it was not read for.
    expect(mocks.retireChatOnlyCheckoutAttempt).not.toHaveBeenCalled();
    expect(mocks.expireChatOnlyCheckoutAttempt).toHaveBeenCalledOnce();
  });
});

describe("price guard", () => {
  it("validates the Chat Only price before anything else", async () => {
    retirementRequired();
    mocks.retrievePrice.mockResolvedValue({
      id: "price_chat_only",
      active: false,
      type: "recurring",
      currency: "usd",
      unit_amount: 1_000,
      recurring: { interval: "month", interval_count: 1, usage_type: "licensed" },
    });

    await expect(reacquire()).rejects.toThrow();
    expect(mocks.readChatOnlyReacquisitionDecision).not.toHaveBeenCalled();
    expect(mocks.retrieveSubscription).not.toHaveBeenCalled();
    expect(mocks.acquireChatOnlyCheckoutAttempt).not.toHaveBeenCalled();
  });
});
