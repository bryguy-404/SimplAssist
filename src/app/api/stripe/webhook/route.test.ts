import { NextRequest } from "next/server";
import type Stripe from "stripe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  constructEvent: vi.fn(),
  retrieve: vi.fn(),
  from: vi.fn(),
  claim: vi.fn(),
  update: vi.fn(),
  eq: vi.fn(),
  is: vi.fn(),
  select: vi.fn(),
  rpc: vi.fn(),
  syncCheckoutSession: vi.fn(),
  syncExpiredCheckoutSession: vi.fn(),
  syncStripeSubscription: vi.fn(),
  finalizePaidCheckout: vi.fn(),
  synchronizeReviewSmsCheckout: vi.fn(),
  handleChargeDisputeCreated: vi.fn(),
}));

vi.mock("@/lib/stripe/client", () => ({
  stripe: {
    webhooks: { constructEvent: mocks.constructEvent },
    subscriptions: { retrieve: mocks.retrieve },
  },
}));
vi.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: {
    from: mocks.from,
    // The event claim has its own mock so `mocks.rpc` keeps meaning "a
    // business RPC ran" in every assertion below.
    rpc: (name: string, args: unknown) =>
      name === "claim_stripe_webhook_event"
        ? mocks.claim(name, args)
        : mocks.rpc(name, args),
  },
}));
vi.mock("@/lib/stripe/subscriptionSync", () => ({
  syncCheckoutSession: mocks.syncCheckoutSession,
  syncExpiredCheckoutSession: mocks.syncExpiredCheckoutSession,
  syncStripeSubscription: mocks.syncStripeSubscription,
}));
vi.mock("@/lib/billing/finalizePaidCheckout.server", () => ({
  finalizePaidCheckout: mocks.finalizePaidCheckout,
}));
vi.mock("@/lib/stripe/reviewSms.server", () => ({
  synchronizeReviewSmsCheckout: mocks.synchronizeReviewSmsCheckout,
}));
vi.mock("./chargeDispute", () => ({
  handleChargeDisputeCreated: mocks.handleChargeDisputeCreated,
}));

import { POST as stripeWebhook } from "./route";

const BUSINESS_ID = "00000000-0000-4000-8000-000000000001";
const CUSTOMER_ID = "cus_test_webhook";
const SUBSCRIPTION_ID = "sub_test_webhook";
const CLAIM_TOKEN = "70000000-0000-4000-8000-000000000001";

function claimResult(
  outcome: "claimed" | "in_progress" | "completed",
  token: string | null = outcome === "claimed" ? CLAIM_TOKEN : null,
  reclaimed = false,
) {
  return { data: [{ outcome, token, reclaimed }], error: null };
}

function event(
  type: Stripe.Event.Type,
  object: Record<string, unknown>,
  id = `evt_test_${type.replaceAll(".", "_")}`,
  provenance: Partial<
    Pick<Stripe.Event, "livemode" | "account" | "context">
  > = {},
): Stripe.Event {
  return {
    id,
    type,
    livemode: false,
    ...provenance,
    data: { object },
  } as unknown as Stripe.Event;
}

function request(withSignature = true) {
  const headers = new Headers();
  if (withSignature) headers.set("stripe-signature", "test-signature");
  return new NextRequest("http://localhost/api/stripe/webhook", {
    method: "POST",
    headers,
    body: "{}",
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.synchronizeReviewSmsCheckout.mockReset().mockResolvedValue(true);
  mocks.handleChargeDisputeCreated.mockReset().mockResolvedValue(undefined);
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_unit_only");
  vi.stubEnv("STRIPE_WEBHOOK_SECRET", "whsec_test_only");
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  mocks.claim.mockReset().mockResolvedValue(claimResult("claimed"));
  // The builder is both awaited mid-chain and chained onward, matching the
  // real thenable query builder: markStripeEventProcessed awaits
  // .update().eq().eq().select(); markStripeEventFailed awaits
  // .update().eq().eq().is(). So eq returns a thenable that also carries the
  // next chain step.
  mocks.select.mockReset().mockResolvedValue({
    data: [{ id: "evt_settled" }],
    error: null,
  });
  mocks.is.mockReset().mockImplementation(() => Promise.resolve({ error: null }));
  mocks.eq.mockReset().mockImplementation(() => {
    const result = Promise.resolve({ error: null });
    return {
      eq: mocks.eq,
      is: mocks.is,
      select: mocks.select,
      then: result.then.bind(result),
      catch: result.catch.bind(result),
    };
  });
  mocks.update.mockImplementation(() => ({ eq: mocks.eq }));
  mocks.from.mockReturnValue({ update: mocks.update });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("POST /api/stripe/webhook", () => {
  describe("review SMS activation Checkout events", () => {
    const checkoutTypes = [
      "checkout.session.completed",
      "checkout.session.expired",
    ] as const;
    const session = {
      id: "cs_test_review_activation",
      mode: "payment",
      customer: CUSTOMER_ID,
      metadata: {
        review_sms_operation_id: "operation_review_activation",
        business_id: BUSINESS_ID,
      },
    };

    it.each(checkoutTypes)(
      "routes %s exclusively to the review activation synchronizer",
      async (type) => {
        mocks.constructEvent.mockReturnValue(event(type, session));

        const response = await stripeWebhook(request());

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toEqual({ received: true });
        expect(mocks.synchronizeReviewSmsCheckout).toHaveBeenCalledExactlyOnceWith(
          session,
        );
        expect(mocks.syncCheckoutSession).not.toHaveBeenCalled();
        expect(mocks.syncExpiredCheckoutSession).not.toHaveBeenCalled();
        expect(mocks.finalizePaidCheckout).not.toHaveBeenCalled();
        expect(mocks.update).toHaveBeenCalledWith({
          processed_at: expect.any(String),
          processing_error: null,
        });
      },
    );

    it.each(checkoutTypes)(
      "does not reinterpret an unmatched review %s as a base purchase",
      async (type) => {
        mocks.constructEvent.mockReturnValue(event(type, session));
        mocks.synchronizeReviewSmsCheckout.mockResolvedValueOnce(false);

        const response = await stripeWebhook(request());

        expect(response.status).toBe(200);
        expect(mocks.synchronizeReviewSmsCheckout).toHaveBeenCalledOnce();
        expect(mocks.syncCheckoutSession).not.toHaveBeenCalled();
        expect(mocks.syncExpiredCheckoutSession).not.toHaveBeenCalled();
        expect(mocks.finalizePaidCheckout).not.toHaveBeenCalled();
      },
    );

    it.each(checkoutTypes)(
      "keeps a failed review %s retryable without launching base services",
      async (type) => {
        mocks.constructEvent.mockReturnValue(event(type, session));
        mocks.synchronizeReviewSmsCheckout.mockRejectedValueOnce(
          new Error("review activation state unavailable"),
        );

        const response = await stripeWebhook(request());

        expect(response.status).toBe(500);
        await expect(response.json()).resolves.toEqual({
          error: "Webhook handler failed",
        });
        expect(mocks.update).toHaveBeenCalledWith({
          processing_error: "review activation state unavailable",
        });
        expect(mocks.update).not.toHaveBeenCalledWith(
          expect.objectContaining({ processed_at: expect.any(String) }),
        );
        expect(mocks.is).toHaveBeenCalledWith("processed_at", null);
        expect(mocks.syncCheckoutSession).not.toHaveBeenCalled();
        expect(mocks.syncExpiredCheckoutSession).not.toHaveBeenCalled();
        expect(mocks.finalizePaidCheckout).not.toHaveBeenCalled();
      },
    );

    it("suppresses a duplicate review activation before billing reconciliation", async () => {
      mocks.constructEvent.mockReturnValue(
        event("checkout.session.completed", session),
      );
      mocks.claim.mockResolvedValueOnce(claimResult("completed"));

      const response = await stripeWebhook(request());

      await expect(response.json()).resolves.toEqual({
        received: true,
        duplicate: true,
      });
      expect(mocks.synchronizeReviewSmsCheckout).not.toHaveBeenCalled();
      expect(mocks.finalizePaidCheckout).not.toHaveBeenCalled();
    });

    it("reclaims and reconciles a previously failed review activation", async () => {
      const reviewEvent = event("checkout.session.completed", session);
      mocks.constructEvent.mockReturnValue(reviewEvent);
      // The database hands a recorded failure straight back as a new claim.
      mocks.claim.mockResolvedValueOnce(claimResult("claimed"));

      const response = await stripeWebhook(request());

      expect(response.status).toBe(200);
      expect(mocks.synchronizeReviewSmsCheckout).toHaveBeenCalledExactlyOnceWith(
        session,
      );
      expect(mocks.claim).toHaveBeenCalledExactlyOnceWith(
        "claim_stripe_webhook_event",
        { p_event_id: reviewEvent.id, p_event_type: reviewEvent.type },
      );
      expect(mocks.finalizePaidCheckout).not.toHaveBeenCalled();
    });

    it("rejects an opposite-mode review activation before claiming or synchronizing", async () => {
      mocks.constructEvent.mockReturnValue(
        event("checkout.session.completed", session, "evt_review_wrong_mode", {
          livemode: true,
        }),
      );

      const response = await stripeWebhook(request());

      expect(response.status).toBe(400);
      expect(mocks.claim).not.toHaveBeenCalled();
      expect(mocks.synchronizeReviewSmsCheckout).not.toHaveBeenCalled();
    });
  });

  it("requires a Stripe signature before claiming an event", async () => {
    const response = await stripeWebhook(request(false));

    expect(response.status).toBe(400);
    expect(mocks.constructEvent).not.toHaveBeenCalled();
    expect(mocks.claim).not.toHaveBeenCalled();
  });

  it.each([
    {
      caseName: "a live event under a test key",
      secretKey: "sk_test_unit_only",
      livemode: true,
    },
    {
      caseName: "a test event under a live key",
      secretKey: "sk_live_unit_only",
      livemode: false,
    },
  ])("rejects $caseName before claiming or processing", async (testCase) => {
    vi.stubEnv("STRIPE_SECRET_KEY", testCase.secretKey);
    mocks.constructEvent.mockReturnValue(
      event(
        "customer.subscription.updated",
        { id: SUBSCRIPTION_ID },
        "evt_wrong_mode",
        { livemode: testCase.livemode },
      ),
    );

    const response = await stripeWebhook(request());

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Invalid event provenance",
    });
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.syncStripeSubscription).not.toHaveBeenCalled();
    expect(mocks.retrieve).not.toHaveBeenCalled();
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it.each([
    {
      caseName: "a connected-account origin",
      provenance: { account: "acct_connected" },
    },
    {
      caseName: "an organization context",
      provenance: { context: "acct_organization_context" },
    },
  ])("rejects $caseName before claiming or processing", async (testCase) => {
    mocks.constructEvent.mockReturnValue(
      event(
        "customer.subscription.updated",
        { id: SUBSCRIPTION_ID },
        "evt_non_direct",
        testCase.provenance,
      ),
    );

    const response = await stripeWebhook(request());

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Invalid event provenance",
    });
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.syncStripeSubscription).not.toHaveBeenCalled();
    expect(mocks.retrieve).not.toHaveBeenCalled();
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it.each(["", "rk_test_unit_only", "not_a_stripe_key"])(
    "rejects an unrecognized configured key mode (%s) before claiming",
    async (secretKey) => {
      vi.stubEnv("STRIPE_SECRET_KEY", secretKey);
      mocks.constructEvent.mockReturnValue(
        event("customer.subscription.updated", { id: SUBSCRIPTION_ID }),
      );

      const response = await stripeWebhook(request());

      expect(response.status).toBe(400);
      expect(mocks.claim).not.toHaveBeenCalled();
      expect(mocks.syncStripeSubscription).not.toHaveBeenCalled();
    },
  );

  it("acknowledges a guarded stale partner-assignment Checkout skip without attempting paid launch", async () => {
    const checkoutEvent = event("checkout.session.completed", {
      id: "cs_test_deleted_business",
    });
    mocks.constructEvent.mockReturnValue(checkoutEvent);
    mocks.syncCheckoutSession.mockResolvedValue(null);

    const response = await stripeWebhook(request());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ received: true });
    expect(mocks.syncCheckoutSession).toHaveBeenCalled();
    expect(mocks.finalizePaidCheckout).not.toHaveBeenCalled();
    expect(mocks.update).toHaveBeenCalledWith(
      expect.objectContaining({
        processed_at: expect.any(String),
        processing_error: null,
      }),
    );
  });

  it("processes a direct live-mode checkout under a live key", async () => {
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_live_unit_only");
    const checkoutEvent = event(
      "checkout.session.completed",
      { id: "cs_live_real_customer" },
      "evt_live_checkout",
      { livemode: true },
    );
    mocks.constructEvent.mockReturnValue(checkoutEvent);
    mocks.syncCheckoutSession.mockResolvedValue({
      businessId: BUSINESS_ID,
      customerId: CUSTOMER_ID,
      subscriptionId: SUBSCRIPTION_ID,
      plan: "sms_only",
    });

    const response = await stripeWebhook(request());

    expect(response.status).toBe(200);
    expect(mocks.syncCheckoutSession).toHaveBeenCalled();
    expect(mocks.finalizePaidCheckout).toHaveBeenCalledWith(
      expect.objectContaining({
        businessId: BUSINESS_ID,
        plan: "sms_only",
      }),
      "stripe_webhook",
    );
  });

  it("dispatches Chat Only completion from the synchronized plan", async () => {
    const checkoutEvent = event("checkout.session.completed", {
      id: "cs_test_chat_only",
      metadata: { plan: "sms_only" },
    });
    const synced = {
      businessId: BUSINESS_ID,
      customerId: CUSTOMER_ID,
      subscriptionId: SUBSCRIPTION_ID,
      plan: "chat_only",
    };
    mocks.constructEvent.mockReturnValue(checkoutEvent);
    mocks.syncCheckoutSession.mockResolvedValue(synced);
    mocks.finalizePaidCheckout.mockResolvedValue({ status: "completed" });

    const response = await stripeWebhook(request());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ received: true });
    // Session metadata is intentionally not used for dispatch; the Price
    // resolved by synchronization is authoritative.
    expect(mocks.finalizePaidCheckout).toHaveBeenCalledWith(
      synced,
      "stripe_webhook",
    );
  });

  it("records a retryable Chat Only completion failure and succeeds on redelivery", async () => {
    const checkoutEvent = event(
      "checkout.session.completed",
      { id: "cs_test_chat_retry" },
      "evt_test_chat_retry",
    );
    const synced = {
      businessId: BUSINESS_ID,
      customerId: CUSTOMER_ID,
      subscriptionId: SUBSCRIPTION_ID,
      plan: "chat_only",
    };
    mocks.constructEvent.mockReturnValue(checkoutEvent);
    mocks.syncCheckoutSession.mockResolvedValue(synced);
    mocks.finalizePaidCheckout
      .mockRejectedValueOnce(new Error("serialization failure"))
      .mockResolvedValueOnce({ status: "completed" });

    const failed = await stripeWebhook(request());

    expect(failed.status).toBe(500);
    expect(mocks.update).toHaveBeenCalledWith({
      processing_error: expect.stringContaining("serialization failure"),
    });

    // Stripe redelivers the same event; the recorded failure is claimable.
    const retried = await stripeWebhook(request());

    expect(retried.status).toBe(200);
    await expect(retried.json()).resolves.toEqual({ received: true });
    expect(mocks.finalizePaidCheckout).toHaveBeenCalledTimes(2);
    expect(mocks.update).toHaveBeenCalledWith(
      expect.objectContaining({ processed_at: expect.any(String) }),
    );
  });

  it("records exact Chat Checkout expiry before acknowledging the event", async () => {
    const expiredSession = {
      id: "cs_test_chat_expired",
      status: "expired",
      metadata: { plan: "chat_only" },
    };
    mocks.constructEvent.mockReturnValue(
      event("checkout.session.expired", expiredSession),
    );
    mocks.syncExpiredCheckoutSession.mockResolvedValue(true);

    const response = await stripeWebhook(request());

    expect(response.status).toBe(200);
    expect(mocks.syncExpiredCheckoutSession).toHaveBeenCalledWith(expiredSession);
    expect(mocks.finalizePaidCheckout).not.toHaveBeenCalled();
    expect(mocks.update).toHaveBeenCalledWith(
      expect.objectContaining({
        processed_at: expect.any(String),
        processing_error: null,
      }),
    );
  });

  it("keeps a failed Chat Checkout expiry retryable", async () => {
    mocks.constructEvent.mockReturnValue(
      event("checkout.session.expired", {
        id: "cs_test_chat_expiry_retry",
        status: "expired",
        metadata: { plan: "chat_only" },
      }),
    );
    mocks.syncExpiredCheckoutSession.mockRejectedValue(
      new Error("attempt evidence mismatch"),
    );

    const response = await stripeWebhook(request());

    expect(response.status).toBe(500);
    expect(mocks.update).toHaveBeenCalledWith({
      processing_error: expect.stringContaining("attempt evidence mismatch"),
    });
  });

  it("propagates a 3+3 launch hold without failing the Stripe event", async () => {
    const checkoutEvent = event("checkout.session.completed", {
      id: "cs_test_missing_ai_knowledge",
    });
    mocks.constructEvent.mockReturnValue(checkoutEvent);
    mocks.syncCheckoutSession.mockResolvedValue({
      businessId: BUSINESS_ID,
      customerId: CUSTOMER_ID,
      subscriptionId: SUBSCRIPTION_ID,
      plan: "sms_only",
    });
    mocks.finalizePaidCheckout.mockResolvedValue({
      status: "services_faqs_required",
      message: "Add 3+3 content.",
    });

    const response = await stripeWebhook(request());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      received: true,
      code: "services_faqs_required",
    });
    expect(mocks.update).toHaveBeenCalledWith(
      expect.objectContaining({
        processed_at: expect.any(String),
        processing_error: null,
      }),
    );
  });

  it("acknowledges a support-only carrier rejection and marks the event processed", async () => {
    const checkoutEvent = event("checkout.session.completed", {
      id: "cs_test_carrier_rejected",
    });
    mocks.constructEvent.mockReturnValue(checkoutEvent);
    mocks.syncCheckoutSession.mockResolvedValue({
      businessId: BUSINESS_ID,
      customerId: CUSTOMER_ID,
      subscriptionId: SUBSCRIPTION_ID,
      plan: "sms_only",
    });
    mocks.finalizePaidCheckout.mockResolvedValue({
      status: "rejection_support_required",
      message: "Contact support.",
    });

    const response = await stripeWebhook(request());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      received: true,
      code: "rejection_support_required",
    });
    expect(mocks.update).toHaveBeenCalledWith(
      expect.objectContaining({
        processed_at: expect.any(String),
        processing_error: null,
      }),
    );
    expect(mocks.update).not.toHaveBeenCalledWith(
      expect.objectContaining({ processing_error: expect.any(String) }),
    );
  });

  it("keeps Checkout synchronization ahead of a suspended provisioning no-op", async () => {
    const checkoutEvent = event("checkout.session.completed", {
      id: "cs_test_suspended_operations",
    });
    mocks.constructEvent.mockReturnValue(checkoutEvent);
    mocks.syncCheckoutSession.mockResolvedValue({
      businessId: BUSINESS_ID,
      customerId: CUSTOMER_ID,
      subscriptionId: SUBSCRIPTION_ID,
      plan: "sms_only",
    });
    mocks.finalizePaidCheckout.mockResolvedValue({
      status: "operations_suspended",
      message: "Account operations are suspended.",
    });

    const response = await stripeWebhook(request());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ received: true });
    expect(mocks.syncCheckoutSession).toHaveBeenCalledOnce();
    expect(mocks.finalizePaidCheckout).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: BUSINESS_ID, plan: "sms_only" }),
      "stripe_webhook",
    );
    expect(mocks.syncCheckoutSession.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.finalizePaidCheckout.mock.invocationCallOrder[0],
    );
    expect(mocks.update).toHaveBeenCalledWith(
      expect.objectContaining({
        processed_at: expect.any(String),
        processing_error: null,
      }),
    );
  });

  it("processes a 100%-off checkout ($0 invoice, no payment_intent) like any other", async () => {
    // A fully-discounted promotion code completes checkout with
    // payment_status "no_payment_required" and no payment_intent at all.
    // The route must pass the session through untouched — it never inspects
    // amounts or dereferences payment_intent — and launch normally.
    const checkoutEvent = event("checkout.session.completed", {
      id: "cs_test_promo_zero",
      payment_status: "no_payment_required",
      payment_intent: null,
      amount_total: 0,
    });
    mocks.constructEvent.mockReturnValue(checkoutEvent);
    mocks.syncCheckoutSession.mockResolvedValue({
      businessId: BUSINESS_ID,
      customerId: CUSTOMER_ID,
      subscriptionId: SUBSCRIPTION_ID,
      plan: "sms_only",
    });

    const response = await stripeWebhook(request());

    expect(response.status).toBe(200);
    expect(mocks.syncCheckoutSession).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "cs_test_promo_zero",
        payment_status: "no_payment_required",
      }),
    );
    expect(mocks.finalizePaidCheckout).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: BUSINESS_ID, plan: "sms_only" }),
      "stripe_webhook",
    );
    expect(mocks.update).toHaveBeenCalledWith(
      expect.objectContaining({
        processed_at: expect.any(String),
        processing_error: null,
      }),
    );
  });

  it("attempts paid launch only when checkout synchronization returns an active business", async () => {
    const checkoutEvent = event("checkout.session.completed", {
      id: "cs_test_active_business",
    });
    mocks.constructEvent.mockReturnValue(checkoutEvent);
    mocks.syncCheckoutSession.mockResolvedValue({
      businessId: BUSINESS_ID,
      customerId: CUSTOMER_ID,
      subscriptionId: SUBSCRIPTION_ID,
      plan: "sms_only",
    });

    const response = await stripeWebhook(request());

    expect(response.status).toBe(200);
    expect(mocks.finalizePaidCheckout).toHaveBeenCalledWith(
      expect.objectContaining({ businessId: BUSINESS_ID, plan: "sms_only" }),
      "stripe_webhook",
    );
  });

  it("acknowledges a guarded invoice-failure skip for a deleted or partner-managed business", async () => {
    mocks.constructEvent.mockReturnValue(
      event("invoice.payment_failed", { customer: CUSTOMER_ID }),
    );
    mocks.rpc.mockResolvedValue({ data: false, error: null });

    const response = await stripeWebhook(request());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ received: true });
    expect(mocks.rpc).toHaveBeenCalledWith(
      "mark_stripe_subscription_past_due_if_business_active",
      expect.objectContaining({ p_stripe_customer_id: CUSTOMER_ID }),
    );
    expect(mocks.update).toHaveBeenCalledWith(
      expect.objectContaining({ processed_at: expect.any(String) }),
    );
  });

  it("returns 500 and records failure when guarded invoice persistence errors", async () => {
    mocks.constructEvent.mockReturnValue(
      event("invoice.payment_failed", { customer: CUSTOMER_ID }),
    );
    mocks.rpc.mockResolvedValue({
      data: null,
      error: { message: "serialization failure" },
    });

    const response = await stripeWebhook(request());

    expect(response.status).toBe(500);
    expect(mocks.update).toHaveBeenCalledWith({
      processing_error: expect.stringContaining("serialization failure"),
    });
  });

  it.each([null, 1, "true", { updated: true }])(
    "returns 500 for malformed invoice guard response %#",
    async (data) => {
      mocks.constructEvent.mockReturnValue(
        event("invoice.payment_failed", { customer: CUSTOMER_ID }),
      );
      mocks.rpc.mockResolvedValue({ data, error: null });

      const response = await stripeWebhook(request());

      expect(response.status).toBe(500);
      expect(mocks.update).toHaveBeenCalledWith({
        processing_error: expect.stringContaining(
          "Guarded past-due update returned an invalid response",
        ),
      });
    },
  );

  it("acknowledges subscription sync null so partner-mode events do not gain local authority or retry forever", async () => {
    const subscription = { id: SUBSCRIPTION_ID };
    mocks.constructEvent.mockReturnValue(
      event("customer.subscription.updated", subscription),
    );
    mocks.syncStripeSubscription.mockResolvedValue(null);

    const response = await stripeWebhook(request());

    expect(response.status).toBe(200);
    expect(mocks.syncStripeSubscription).toHaveBeenCalledWith(subscription);
    expect(mocks.finalizePaidCheckout).not.toHaveBeenCalled();
    expect(mocks.update).toHaveBeenCalledWith(
      expect.objectContaining({ processed_at: expect.any(String) }),
    );
  });

  it("acknowledges duplicate event claims without running business logic", async () => {
    const subscriptionEvent = event("customer.subscription.updated", {
      id: SUBSCRIPTION_ID,
    });
    mocks.constructEvent.mockReturnValue(subscriptionEvent);
    mocks.claim.mockResolvedValue(claimResult("completed"));

    const response = await stripeWebhook(request());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      received: true,
      duplicate: true,
    });
    expect(mocks.syncStripeSubscription).not.toHaveBeenCalled();
    // Nothing is written for an already processed event.
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it("ignores invoice failures without a string customer id", async () => {
    mocks.constructEvent.mockReturnValue(
      event("invoice.payment_failed", { customer: null }),
    );

    const response = await stripeWebhook(request());

    expect(response.status).toBe(200);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it("ignores payment successes without a resolvable subscription id", async () => {
    mocks.constructEvent.mockReturnValue(
      event("invoice.payment_succeeded", { customer: CUSTOMER_ID }),
    );

    const response = await stripeWebhook(request());

    expect(response.status).toBe(200);
    expect(mocks.retrieve).not.toHaveBeenCalled();
    expect(mocks.syncStripeSubscription).not.toHaveBeenCalled();
  });

  it("recovers payment success by retrieving the subscription and writing its real status", async () => {
    mocks.constructEvent.mockReturnValue(
      event("invoice.payment_succeeded", {
        customer: CUSTOMER_ID,
        // Legacy invoice shape: subscription id on the invoice root.
        subscription: SUBSCRIPTION_ID,
      }),
    );
    // Payment success alone never fabricates a status — whatever Stripe
    // reports (here still past_due) is what gets written.
    const retrieved = { id: SUBSCRIPTION_ID, status: "past_due" };
    mocks.retrieve.mockResolvedValue(retrieved);
    mocks.syncStripeSubscription.mockResolvedValue({
      businessId: BUSINESS_ID,
      customerId: CUSTOMER_ID,
      subscriptionId: SUBSCRIPTION_ID,
      plan: "sms_only",
    });

    const response = await stripeWebhook(request());

    expect(response.status).toBe(200);
    expect(mocks.retrieve).toHaveBeenCalledWith(SUBSCRIPTION_ID);
    expect(mocks.syncStripeSubscription).toHaveBeenCalledWith(retrieved);
    expect(mocks.update).toHaveBeenCalledWith(
      expect.objectContaining({ processed_at: expect.any(String) }),
    );
  });

  it("writes active when the retrieved subscription is active (modern invoice shape)", async () => {
    mocks.constructEvent.mockReturnValue(
      event("invoice.payment_succeeded", {
        customer: CUSTOMER_ID,
        parent: { subscription_details: { subscription: SUBSCRIPTION_ID } },
      }),
    );
    const retrieved = { id: SUBSCRIPTION_ID, status: "active" };
    mocks.retrieve.mockResolvedValue(retrieved);
    mocks.syncStripeSubscription.mockResolvedValue({
      businessId: BUSINESS_ID,
      customerId: CUSTOMER_ID,
      subscriptionId: SUBSCRIPTION_ID,
      plan: "sms_only",
    });

    const response = await stripeWebhook(request());

    expect(response.status).toBe(200);
    expect(mocks.retrieve).toHaveBeenCalledWith(SUBSCRIPTION_ID);
    expect(mocks.syncStripeSubscription).toHaveBeenCalledWith(
      expect.objectContaining({ status: "active" }),
    );
  });

  it("returns 500 when the recovery retrieve fails so Stripe retries", async () => {
    mocks.constructEvent.mockReturnValue(
      event("invoice.payment_succeeded", {
        customer: CUSTOMER_ID,
        subscription: SUBSCRIPTION_ID,
      }),
    );
    mocks.retrieve.mockRejectedValue(new Error("stripe unreachable"));

    const response = await stripeWebhook(request());

    expect(response.status).toBe(500);
    expect(mocks.syncStripeSubscription).not.toHaveBeenCalled();
    expect(mocks.update).toHaveBeenCalledWith({
      processing_error: expect.stringContaining("stripe unreachable"),
    });
  });

  it("restores active after the past_due then paid production sequence", async () => {
    // 1. invoice.payment_failed marks the business past_due via the guard.
    mocks.constructEvent.mockReturnValueOnce(
      event("invoice.payment_failed", { customer: CUSTOMER_ID }),
    );
    mocks.rpc.mockResolvedValue({ data: true, error: null });

    const failed = await stripeWebhook(request());

    expect(failed.status).toBe(200);
    expect(mocks.rpc).toHaveBeenCalledWith(
      "mark_stripe_subscription_past_due_if_business_active",
      expect.objectContaining({ p_stripe_customer_id: CUSTOMER_ID }),
    );

    // 2. The customer fixes their card; invoice.payment_succeeded restores
    //    the real Stripe status (active) through the guarded sync.
    mocks.constructEvent.mockReturnValueOnce(
      event("invoice.payment_succeeded", {
        customer: CUSTOMER_ID,
        parent: { subscription_details: { subscription: SUBSCRIPTION_ID } },
      }),
    );
    const retrieved = { id: SUBSCRIPTION_ID, status: "active" };
    mocks.retrieve.mockResolvedValue(retrieved);
    mocks.syncStripeSubscription.mockResolvedValue({
      businessId: BUSINESS_ID,
      customerId: CUSTOMER_ID,
      subscriptionId: SUBSCRIPTION_ID,
      plan: "sms_only",
    });

    const paid = await stripeWebhook(request());

    expect(paid.status).toBe(200);
    expect(mocks.syncStripeSubscription).toHaveBeenCalledWith(
      expect.objectContaining({ status: "active" }),
    );
  });

  it("passes a lapsed subscription through the guarded sync for an active business", async () => {
    const subscription = { id: SUBSCRIPTION_ID, status: "canceled" };
    mocks.constructEvent.mockReturnValue(
      event("customer.subscription.deleted", subscription),
    );
    mocks.syncStripeSubscription.mockResolvedValue({
      businessId: BUSINESS_ID,
      customerId: CUSTOMER_ID,
      subscriptionId: SUBSCRIPTION_ID,
      plan: "sms_only",
    });

    const response = await stripeWebhook(request());

    expect(response.status).toBe(200);
    expect(mocks.syncStripeSubscription).toHaveBeenCalledWith(subscription);
    expect(mocks.update).toHaveBeenCalledWith(
      expect.objectContaining({ processed_at: expect.any(String) }),
    );
  });

  it("acknowledges a deleted-business lapse skip so the deletion flow keeps terminal ownership", async () => {
    const subscription = { id: SUBSCRIPTION_ID, status: "canceled" };
    mocks.constructEvent.mockReturnValue(
      event("customer.subscription.deleted", subscription),
    );
    mocks.syncStripeSubscription.mockResolvedValue(null);

    const response = await stripeWebhook(request());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ received: true });
    expect(mocks.syncStripeSubscription).toHaveBeenCalledWith(subscription);
  });

  it("claims through the database with the event id and type before any business logic", async () => {
    const subscription = { id: SUBSCRIPTION_ID, status: "canceled" };
    const deleted = event("customer.subscription.deleted", subscription);
    mocks.constructEvent.mockReturnValue(deleted);

    const response = await stripeWebhook(request());

    expect(response.status).toBe(200);
    expect(mocks.claim).toHaveBeenCalledExactlyOnceWith(
      "claim_stripe_webhook_event",
      { p_event_id: deleted.id, p_event_type: "customer.subscription.deleted" },
    );
    expect(mocks.claim.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.syncStripeSubscription.mock.invocationCallOrder[0],
    );
  });

  it("processes a re-claimed event (recorded failure or stale attempt) and settles it with the new token", async () => {
    const subscription = { id: SUBSCRIPTION_ID, status: "canceled" };
    const deleted = event("customer.subscription.deleted", subscription);
    mocks.constructEvent.mockReturnValue(deleted);
    const takeoverToken = "70000000-0000-4000-8000-000000000002";
    mocks.claim.mockResolvedValue(claimResult("claimed", takeoverToken, true));
    mocks.syncStripeSubscription.mockResolvedValue({
      businessId: BUSINESS_ID,
      customerId: CUSTOMER_ID,
      subscriptionId: SUBSCRIPTION_ID,
      plan: "sms_only",
    });

    const response = await stripeWebhook(request());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ received: true });
    // Deletion is final, so the delivered copy is applied without a re-read.
    expect(mocks.retrieve).not.toHaveBeenCalled();
    expect(mocks.syncStripeSubscription).toHaveBeenCalledWith(subscription);
    expect(mocks.update).toHaveBeenCalledExactlyOnceWith({
      processed_at: expect.any(String),
      processing_error: null,
    });
    // Only the attempt holding the claim may settle the row.
    expect(mocks.eq.mock.calls).toEqual([
      ["id", deleted.id],
      ["claim_token", takeoverToken],
    ]);
  });

  it.each([
    "customer.subscription.created",
    "customer.subscription.updated",
    "customer.subscription.pending_update_applied",
    "customer.subscription.pending_update_expired",
  ] as const)(
    "applies the subscription as it is now, not the old copy, when a %s event is retried",
    async (type) => {
      // The event says past_due; the customer has paid since.
      const delivered = { id: SUBSCRIPTION_ID, status: "past_due" };
      const live = { id: SUBSCRIPTION_ID, status: "active" };
      mocks.constructEvent.mockReturnValue(event(type, delivered));
      mocks.claim.mockResolvedValue(claimResult("claimed", CLAIM_TOKEN, true));
      mocks.retrieve.mockResolvedValue(live);

      const response = await stripeWebhook(request());

      expect(response.status).toBe(200);
      expect(mocks.retrieve).toHaveBeenCalledExactlyOnceWith(SUBSCRIPTION_ID);
      expect(mocks.syncStripeSubscription).toHaveBeenCalledExactlyOnceWith(live);
    },
  );

  it("applies a subscription event as delivered on its first attempt, with no extra Stripe read", async () => {
    const delivered = { id: SUBSCRIPTION_ID, status: "active" };
    mocks.constructEvent.mockReturnValue(
      event("customer.subscription.updated", delivered),
    );

    const response = await stripeWebhook(request());

    expect(response.status).toBe(200);
    expect(mocks.retrieve).not.toHaveBeenCalled();
    expect(mocks.syncStripeSubscription).toHaveBeenCalledExactlyOnceWith(delivered);
  });

  it("records a failure and writes nothing when the live subscription cannot be read on a retry", async () => {
    mocks.constructEvent.mockReturnValue(
      event("customer.subscription.updated", { id: SUBSCRIPTION_ID, status: "past_due" }),
    );
    mocks.claim.mockResolvedValue(claimResult("claimed", CLAIM_TOKEN, true));
    mocks.retrieve.mockRejectedValue(new Error("stripe unavailable"));
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    const response = await stripeWebhook(request());

    expect(response.status).toBe(500);
    expect(mocks.syncStripeSubscription).not.toHaveBeenCalled();
    expect(mocks.update).toHaveBeenCalledExactlyOnceWith({
      processing_error: expect.any(String),
    });
  });

  it("asks Stripe to retry while another attempt still holds the event, and writes nothing", async () => {
    mocks.constructEvent.mockReturnValue(
      event("customer.subscription.updated", { id: SUBSCRIPTION_ID }),
    );
    mocks.claim.mockResolvedValue(claimResult("in_progress"));
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const response = await stripeWebhook(request());

    // A 2xx here would end Stripe's retries; if the holder then died the
    // event would never be applied.
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      error: "Event is still being processed",
    });
    expect(mocks.syncStripeSubscription).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it("lets exactly one of two simultaneous deliveries process the event", async () => {
    // The real serialization is the single-statement claim in Postgres
    // (covered by the database tests); this pins the route's handling of the
    // two outcomes.
    const subscription = { id: SUBSCRIPTION_ID, status: "canceled" };
    mocks.constructEvent.mockReturnValue(
      event("customer.subscription.deleted", subscription),
    );
    mocks.claim
      .mockResolvedValueOnce(claimResult("claimed"))
      .mockResolvedValueOnce(claimResult("in_progress"));
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    mocks.syncStripeSubscription.mockResolvedValue({
      businessId: BUSINESS_ID,
      customerId: CUSTOMER_ID,
      subscriptionId: SUBSCRIPTION_ID,
      plan: "sms_only",
    });

    const [first, second] = await Promise.all([
      stripeWebhook(request()),
      stripeWebhook(request()),
    ]);

    expect([first.status, second.status].sort()).toEqual([200, 503]);
    expect(mocks.syncStripeSubscription).toHaveBeenCalledTimes(1);
  });

  it("throws without processing when the claim errors, so no event runs unclaimed", async () => {
    mocks.constructEvent.mockReturnValue(
      event("customer.subscription.updated", { id: SUBSCRIPTION_ID }),
    );
    mocks.claim.mockResolvedValue({
      data: null,
      error: { message: "connection reset" },
    });

    // claimStripeEvent runs before the processing try/catch, so an unknown
    // claim state propagates (Next.js turns it into a 500 → Stripe retries).
    await expect(stripeWebhook(request())).rejects.toThrow(
      /Failed to claim event/,
    );
    expect(mocks.syncStripeSubscription).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it.each([
    ["no row", { data: [], error: null }],
    ["a null result", { data: null, error: null }],
    ["an unknown outcome", { data: [{ outcome: "maybe", token: CLAIM_TOKEN, reclaimed: false }], error: null }],
    ["a claim without a token", { data: [{ outcome: "claimed", token: null, reclaimed: false }], error: null }],
    ["a claim with an empty token", { data: [{ outcome: "claimed", token: "", reclaimed: false }], error: null }],
    ["a claim that does not say whether it is a retry", { data: [{ outcome: "claimed", token: CLAIM_TOKEN }], error: null }],
    ["a bare boolean", { data: true, error: null }],
  ])("fails closed when the claim returns %s", async (_label, result) => {
    mocks.constructEvent.mockReturnValue(
      event("customer.subscription.updated", { id: SUBSCRIPTION_ID }),
    );
    mocks.claim.mockResolvedValue(result);

    await expect(stripeWebhook(request())).rejects.toThrow(
      /Claim returned an invalid result/,
    );
    expect(mocks.syncStripeSubscription).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it("accepts a single-object claim result as well as a one-row array", async () => {
    mocks.constructEvent.mockReturnValue(
      event("customer.subscription.updated", { id: SUBSCRIPTION_ID }),
    );
    mocks.claim.mockResolvedValue({
      data: { outcome: "claimed", token: CLAIM_TOKEN, reclaimed: false },
      error: null,
    });

    const response = await stripeWebhook(request());

    expect(response.status).toBe(200);
    expect(mocks.syncStripeSubscription).toHaveBeenCalledTimes(1);
  });

  it("acknowledges finished work whose claim was taken over, without failing the delivery", async () => {
    const subscription = { id: SUBSCRIPTION_ID, status: "active" };
    mocks.constructEvent.mockReturnValue(
      event("customer.subscription.updated", subscription),
    );
    // The processed marker matches no row: another attempt owns it now.
    mocks.select.mockResolvedValue({ data: [], error: null });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const response = await stripeWebhook(request());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ received: true });
    expect(mocks.syncStripeSubscription).toHaveBeenCalledWith(subscription);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("a newer attempt now holds the claim"),
    );
    // No failure is recorded against the new owner's row.
    expect(mocks.update).not.toHaveBeenCalledWith(
      expect.objectContaining({ processing_error: expect.any(String) }),
    );
  });

  it.each(["active", "unpaid"])(
    "syncs the live state instead of blind-marking past_due (live %s)",
    async (status) => {
      mocks.constructEvent.mockReturnValue(
        event("invoice.payment_failed", {
          customer: CUSTOMER_ID,
          subscription: SUBSCRIPTION_ID,
        }),
      );
      const live = { id: SUBSCRIPTION_ID, status };
      mocks.retrieve.mockResolvedValue(live);
      mocks.syncStripeSubscription.mockResolvedValue({
        businessId: BUSINESS_ID,
        customerId: CUSTOMER_ID,
        subscriptionId: SUBSCRIPTION_ID,
        plan: "sms_only",
      });

      const response = await stripeWebhook(request());

      expect(response.status).toBe(200);
      // Linked invoices use the authoritative synchronizer, including recovery.
      expect(mocks.rpc).not.toHaveBeenCalled();
      expect(mocks.syncStripeSubscription).toHaveBeenCalledWith(live);
    },
  );

  it("synchronizes live past_due through the same versioned subscription authority", async () => {
    mocks.constructEvent.mockReturnValue(
      event("invoice.payment_failed", {
        customer: CUSTOMER_ID,
        subscription: SUBSCRIPTION_ID,
      }),
    );
    mocks.retrieve.mockResolvedValue({
      id: SUBSCRIPTION_ID,
      status: "past_due",
    });
    mocks.rpc.mockResolvedValue({ data: true, error: null });

    const response = await stripeWebhook(request());

    expect(response.status).toBe(200);
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(mocks.syncStripeSubscription).toHaveBeenCalledWith({ id: SUBSCRIPTION_ID, status: "past_due" });
  });

  it("marks past_due directly when the invoice has no subscription", async () => {
    mocks.constructEvent.mockReturnValue(
      event("invoice.payment_failed", { customer: CUSTOMER_ID }),
    );
    mocks.rpc.mockResolvedValue({ data: true, error: null });

    const response = await stripeWebhook(request());

    expect(response.status).toBe(200);
    expect(mocks.retrieve).not.toHaveBeenCalled();
    expect(mocks.rpc).toHaveBeenCalledWith(
      "mark_stripe_subscription_past_due_if_business_active",
      expect.objectContaining({ p_stripe_customer_id: CUSTOMER_ID }),
    );
  });

  it("returns 500 when the payment-failed freshness check cannot read Stripe", async () => {
    mocks.constructEvent.mockReturnValue(
      event("invoice.payment_failed", {
        customer: CUSTOMER_ID,
        subscription: SUBSCRIPTION_ID,
      }),
    );
    mocks.retrieve.mockRejectedValue(new Error("stripe unreachable"));

    const response = await stripeWebhook(request());

    expect(response.status).toBe(500);
    // Never guess in either direction: no blind past_due mark, no sync.
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(mocks.syncStripeSubscription).not.toHaveBeenCalled();
    expect(mocks.update).toHaveBeenCalledWith({
      processing_error: expect.stringContaining("stripe unreachable"),
    });
  });

  it("returns 500 and records the failure when the processed marker cannot be written", async () => {
    const subscription = { id: SUBSCRIPTION_ID, status: "canceled" };
    mocks.constructEvent.mockReturnValue(
      event("customer.subscription.deleted", subscription),
    );
    mocks.syncStripeSubscription.mockResolvedValue({
      businessId: BUSINESS_ID,
      customerId: CUSTOMER_ID,
      subscriptionId: SUBSCRIPTION_ID,
      plan: "sms_only",
    });
    // markStripeEventProcessed awaits .select(); make that write fail while
    // the failure marker that follows keeps the default behavior.
    mocks.select.mockResolvedValueOnce({
      data: null,
      error: { message: "marker write failed" },
    });

    const response = await stripeWebhook(request());

    // A phantom 200 would end Stripe's retries with the row in-flight; the
    // marker failure must surface as a recorded failure + 500 instead.
    expect(response.status).toBe(500);
    expect(mocks.update).toHaveBeenCalledWith({
      processing_error: expect.stringContaining("marker write failed"),
    });
  });

  it("guards the failure marker so it never stamps a processed row", async () => {
    mocks.constructEvent.mockReturnValue(
      event("invoice.payment_failed", { customer: CUSTOMER_ID }),
    );
    mocks.rpc.mockResolvedValue({
      data: null,
      error: { message: "serialization failure" },
    });

    const response = await stripeWebhook(request());

    expect(response.status).toBe(500);
    // markStripeEventFailed's WHERE includes processed_at IS NULL, and only
    // the attempt holding the claim may record a failure.
    expect(mocks.is).toHaveBeenCalledWith("processed_at", null);
    expect(mocks.eq).toHaveBeenCalledWith("claim_token", CLAIM_TOKEN);
  });

  describe("charge disputes", () => {
    const dispute = {
      id: "dp_test_dispute",
      object: "dispute",
      amount: 6500,
      currency: "usd",
      charge: "ch_test_dispute",
      reason: "fraudulent",
    };

    it("alerts staff about a new dispute, changes no billing state, and settles the event", async () => {
      mocks.constructEvent.mockReturnValue({
        ...event("charge.dispute.created", dispute, "evt_test_dispute"),
        created: 1_796_000_000,
      });

      const response = await stripeWebhook(request());

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ received: true });
      expect(mocks.claim).toHaveBeenCalledWith("claim_stripe_webhook_event", {
        p_event_id: "evt_test_dispute",
        p_event_type: "charge.dispute.created",
      });
      // The event's own timestamp goes along: it is what limits how long a
      // failing alert keeps Stripe redelivering.
      expect(mocks.handleChargeDisputeCreated).toHaveBeenCalledExactlyOnceWith(
        dispute,
        { created: 1_796_000_000 },
      );
      // Reporting only: no subscription sync, no business RPC, no suspension.
      expect(mocks.syncStripeSubscription).not.toHaveBeenCalled();
      expect(mocks.syncCheckoutSession).not.toHaveBeenCalled();
      expect(mocks.finalizePaidCheckout).not.toHaveBeenCalled();
      expect(mocks.rpc).not.toHaveBeenCalled();
      expect(mocks.retrieve).not.toHaveBeenCalled();
      expect(mocks.update).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ processed_at: expect.any(String) }),
      );
      expect(mocks.eq).toHaveBeenCalledWith("claim_token", CLAIM_TOKEN);
    });

    it("alerts once per dispute: a redelivered, already processed event does nothing", async () => {
      mocks.constructEvent.mockReturnValue(
        event("charge.dispute.created", dispute, "evt_test_dispute"),
      );
      mocks.claim
        .mockResolvedValueOnce(claimResult("claimed"))
        .mockResolvedValueOnce(claimResult("completed"));

      await stripeWebhook(request());
      const redelivered = await stripeWebhook(request());

      expect(redelivered.status).toBe(200);
      await expect(redelivered.json()).resolves.toEqual({
        received: true,
        duplicate: true,
      });
      expect(mocks.handleChargeDisputeCreated).toHaveBeenCalledOnce();
    });

    it("does not alert while another delivery of the same event is still being handled", async () => {
      mocks.constructEvent.mockReturnValue(
        event("charge.dispute.created", dispute, "evt_test_dispute"),
      );
      mocks.claim.mockResolvedValue(claimResult("in_progress"));

      const response = await stripeWebhook(request());

      expect(response.status).toBe(503);
      expect(mocks.handleChargeDisputeCreated).not.toHaveBeenCalled();
    });

    it("keeps the event retryable when the alert cannot be sent, then succeeds on redelivery", async () => {
      mocks.constructEvent.mockReturnValue(
        event("charge.dispute.created", dispute, "evt_test_dispute"),
      );
      mocks.handleChargeDisputeCreated
        .mockRejectedValueOnce(
          new Error("Staff alert for dispute dp_test_dispute could not be sent"),
        )
        .mockResolvedValueOnce(undefined);

      const failed = await stripeWebhook(request());

      expect(failed.status).toBe(500);
      expect(mocks.update).toHaveBeenCalledWith({
        processing_error: expect.stringContaining("could not be sent"),
      });
      expect(mocks.update).not.toHaveBeenCalledWith(
        expect.objectContaining({ processed_at: expect.any(String) }),
      );

      mocks.claim.mockResolvedValue(claimResult("claimed", CLAIM_TOKEN, true));
      const retried = await stripeWebhook(request());

      expect(retried.status).toBe(200);
      expect(mocks.handleChargeDisputeCreated).toHaveBeenCalledTimes(2);
      expect(mocks.update).toHaveBeenCalledWith(
        expect.objectContaining({ processed_at: expect.any(String) }),
      );
    });

    it("acknowledges the event once the handler stops asking for redelivery", async () => {
      // The handler resolves (instead of throwing) when its retry limit is
      // up; the route must then settle the event like any success.
      mocks.constructEvent.mockReturnValue(
        event("charge.dispute.created", dispute, "evt_test_dispute"),
      );
      mocks.claim.mockResolvedValue(claimResult("claimed", CLAIM_TOKEN, true));
      mocks.handleChargeDisputeCreated.mockResolvedValue(undefined);

      const response = await stripeWebhook(request());

      expect(response.status).toBe(200);
      expect(mocks.update).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ processed_at: expect.any(String) }),
      );
    });

    it.each([
      "charge.dispute.updated",
      "charge.dispute.closed",
      "charge.refunded",
    ] as const)(
      "acknowledges %s without alerting or changing anything",
      async (type) => {
        mocks.constructEvent.mockReturnValue(event(type, dispute));

        const response = await stripeWebhook(request());

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toEqual({ received: true });
        expect(mocks.handleChargeDisputeCreated).not.toHaveBeenCalled();
        expect(mocks.syncStripeSubscription).not.toHaveBeenCalled();
        expect(mocks.rpc).not.toHaveBeenCalled();
        expect(mocks.update).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ processed_at: expect.any(String) }),
        );
      },
    );
  });
});
