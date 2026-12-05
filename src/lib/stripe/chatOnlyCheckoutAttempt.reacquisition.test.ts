import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ rpc: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: { rpc: mocks.rpc },
}));

import {
  canStartChatOnlyReacquisition,
  readChatOnlyReacquisitionDecision,
  retireChatOnlyCheckoutAttempt,
} from "./chatOnlyCheckoutAttempt.server";

const BUSINESS_ID = "10000000-0000-4000-a000-000000000001";
const ATTEMPT_ID = "20000000-0000-4000-a000-000000000002";
const SESSION_ID = "cs_test_checkout_attempt_123";
const CUSTOMER_ID = "cus_CheckoutAttempt123";
const SUBSCRIPTION_ID = "sub_checkoutattempt123";

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("readChatOnlyReacquisitionDecision", () => {
  it("asks the database about exactly this business", async () => {
    mocks.rpc.mockResolvedValue({
      data: { decision: "new_generation" },
      error: null,
    });

    await expect(
      readChatOnlyReacquisitionDecision(BUSINESS_ID),
    ).resolves.toEqual({ decision: "new_generation" });
    expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith(
      "chat_only_reacquisition_decision",
      { p_business_id: BUSINESS_ID },
    );
  });

  it("passes first_time through unchanged", async () => {
    mocks.rpc.mockResolvedValue({
      data: { decision: "first_time" },
      error: null,
    });

    await expect(
      readChatOnlyReacquisitionDecision(BUSINESS_ID),
    ).resolves.toEqual({ decision: "first_time" });
  });

  it("reads a live attempt that still carries a never-paid subscription", async () => {
    mocks.rpc.mockResolvedValue({
      data: {
        decision: "resume_live",
        attempt_id: ATTEMPT_ID,
        attempt_state: "open",
        stripe_subscription_id: SUBSCRIPTION_ID,
        stripe_customer_id: CUSTOMER_ID,
        stripe_checkout_session_id: SESSION_ID,
      },
      error: null,
    });

    await expect(
      readChatOnlyReacquisitionDecision(BUSINESS_ID),
    ).resolves.toEqual({
      decision: "resume_live",
      attemptId: ATTEMPT_ID,
      subscriptionId: SUBSCRIPTION_ID,
      customerId: CUSTOMER_ID,
      // The stored Checkout Session is what a later close is checked against.
      sessionId: SESSION_ID,
    });
  });

  it("reads a live attempt of a later generation that has no subscription yet", async () => {
    mocks.rpc.mockResolvedValue({
      data: {
        decision: "resume_live",
        attempt_id: ATTEMPT_ID,
        attempt_state: "creating",
        stripe_subscription_id: null,
        stripe_customer_id: null,
        stripe_checkout_session_id: null,
      },
      error: null,
    });

    await expect(
      readChatOnlyReacquisitionDecision(BUSINESS_ID),
    ).resolves.toEqual({
      decision: "resume_live",
      attemptId: ATTEMPT_ID,
      subscriptionId: null,
      customerId: null,
      sessionId: null,
    });
  });

  it("reads the ended subscription that still has to be retired", async () => {
    mocks.rpc.mockResolvedValue({
      data: {
        decision: "retirement_required",
        attempt_id: ATTEMPT_ID,
        attempt_state: "completed",
        stripe_subscription_id: SUBSCRIPTION_ID,
        stripe_customer_id: CUSTOMER_ID,
        stripe_checkout_session_id: SESSION_ID,
      },
      error: null,
    });

    await expect(
      readChatOnlyReacquisitionDecision(BUSINESS_ID),
    ).resolves.toEqual({
      decision: "retirement_required",
      attemptId: ATTEMPT_ID,
      subscriptionId: SUBSCRIPTION_ID,
      customerId: CUSTOMER_ID,
      sessionId: SESSION_ID,
    });
  });

  it("reports no stored Checkout Session when the database sends none", async () => {
    mocks.rpc.mockResolvedValue({
      data: {
        decision: "resume_live",
        attempt_id: ATTEMPT_ID,
        stripe_subscription_id: SUBSCRIPTION_ID,
        stripe_customer_id: CUSTOMER_ID,
      },
      error: null,
    });

    await expect(
      readChatOnlyReacquisitionDecision(BUSINESS_ID),
    ).resolves.toEqual({
      decision: "resume_live",
      attemptId: ATTEMPT_ID,
      subscriptionId: SUBSCRIPTION_ID,
      customerId: CUSTOMER_ID,
      sessionId: null,
    });
  });

  it.each(["resume_live", "retirement_required"])(
    "does not accept a %s answer whose stored Checkout Session id is not one",
    async (decision) => {
      for (const sessionId of ["sub_notasession", "", 42, "cs_bad id"]) {
        mocks.rpc.mockResolvedValue({
          data: {
            decision,
            attempt_id: ATTEMPT_ID,
            stripe_subscription_id: SUBSCRIPTION_ID,
            stripe_customer_id: CUSTOMER_ID,
            stripe_checkout_session_id: sessionId,
          },
          error: null,
        });

        await expect(
          readChatOnlyReacquisitionDecision(BUSINESS_ID),
        ).resolves.toEqual({
          decision: "unavailable",
          reason: "invalid_response",
        });
      }
    },
  );

  it("keeps the database's reason for an unavailable account", async () => {
    mocks.rpc.mockResolvedValue({
      data: { decision: "unavailable", reason: "texting_upgrade" },
      error: null,
    });

    await expect(
      readChatOnlyReacquisitionDecision(BUSINESS_ID),
    ).resolves.toEqual({ decision: "unavailable", reason: "texting_upgrade" });
  });

  it.each([
    ["PostgREST does not know the function", { code: "PGRST202", message: "Could not find the function" }],
    ["Postgres does not know the function", { code: "42883", message: "function does not exist" }],
  ])("treats a database without the migration as unavailable: %s", async (_label, error) => {
    mocks.rpc.mockResolvedValue({ data: null, error });

    await expect(
      readChatOnlyReacquisitionDecision(BUSINESS_ID),
    ).resolves.toEqual({ decision: "unavailable", reason: "not_installed" });
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("treats any other database error as unavailable and logs only its code", async () => {
    mocks.rpc.mockResolvedValue({
      data: null,
      error: { code: "57014", message: "canceling statement for business X" },
    });

    await expect(
      readChatOnlyReacquisitionDecision(BUSINESS_ID),
    ).resolves.toEqual({ decision: "unavailable", reason: "decision_failed" });
    expect(console.warn).toHaveBeenCalledExactlyOnceWith(
      "[stripe:chat-checkout] reacquisition decision failed",
      { code: "57014" },
    );
  });

  it("treats a thrown client error as unavailable", async () => {
    mocks.rpc.mockRejectedValue(new Error("network down"));

    await expect(
      readChatOnlyReacquisitionDecision(BUSINESS_ID),
    ).resolves.toEqual({ decision: "unavailable", reason: "decision_failed" });
  });

  it.each([
    ["null", null],
    ["a bare string", "new_generation"],
    ["an unknown decision", { decision: "go_ahead" }],
    ["a missing attempt id", { decision: "retirement_required", stripe_subscription_id: SUBSCRIPTION_ID, stripe_customer_id: CUSTOMER_ID }],
    ["a missing subscription id", { decision: "retirement_required", attempt_id: ATTEMPT_ID, stripe_subscription_id: null, stripe_customer_id: CUSTOMER_ID }],
    ["a missing customer id", { decision: "retirement_required", attempt_id: ATTEMPT_ID, stripe_subscription_id: SUBSCRIPTION_ID, stripe_customer_id: null }],
    ["a malformed subscription id", { decision: "resume_live", attempt_id: ATTEMPT_ID, stripe_subscription_id: "sub_bad id", stripe_customer_id: CUSTOMER_ID }],
    ["a subscription without its customer", { decision: "resume_live", attempt_id: ATTEMPT_ID, stripe_subscription_id: SUBSCRIPTION_ID, stripe_customer_id: null }],
    ["a malformed attempt id", { decision: "resume_live", attempt_id: "not-a-uuid", stripe_subscription_id: null, stripe_customer_id: null }],
  ])("fails closed on %s", async (_label, data) => {
    mocks.rpc.mockResolvedValue({ data, error: null });

    await expect(
      readChatOnlyReacquisitionDecision(BUSINESS_ID),
    ).resolves.toEqual({ decision: "unavailable", reason: "invalid_response" });
  });

  it("never echoes an unexpected reason string", async () => {
    mocks.rpc.mockResolvedValue({
      data: { decision: "unavailable", reason: "Owner Name <owner@example.test>" },
      error: null,
    });

    await expect(
      readChatOnlyReacquisitionDecision(BUSINESS_ID),
    ).resolves.toEqual({ decision: "unavailable", reason: "unspecified" });
  });
});

describe("canStartChatOnlyReacquisition", () => {
  it.each([
    ["resume_live", { decision: "resume_live", attempt_id: ATTEMPT_ID, stripe_subscription_id: null, stripe_customer_id: null }, true],
    ["retirement_required", { decision: "retirement_required", attempt_id: ATTEMPT_ID, stripe_subscription_id: SUBSCRIPTION_ID, stripe_customer_id: CUSTOMER_ID }, true],
    ["new_generation", { decision: "new_generation" }, true],
    // An ended subscription row can never be a first purchase; if the
    // database says so, the picture is inconsistent and the button stays off.
    ["first_time", { decision: "first_time" }, false],
    ["unavailable", { decision: "unavailable", reason: "review_texting_account" }, false],
  ])("answers for %s", async (_label, data, expected) => {
    mocks.rpc.mockResolvedValue({ data, error: null });

    await expect(canStartChatOnlyReacquisition(BUSINESS_ID)).resolves.toBe(
      expected,
    );
  });

  it("is false when the migration is not applied", async () => {
    mocks.rpc.mockResolvedValue({
      data: null,
      error: { code: "PGRST202", message: "Could not find the function" },
    });

    await expect(canStartChatOnlyReacquisition(BUSINESS_ID)).resolves.toBe(
      false,
    );
  });
});

describe("retireChatOnlyCheckoutAttempt", () => {
  const args = {
    businessId: BUSINESS_ID,
    attemptId: ATTEMPT_ID,
    subscriptionId: SUBSCRIPTION_ID,
    customerId: CUSTOMER_ID,
    subscriptionStatus: "incomplete_expired",
    sessionId: SESSION_ID,
    sessionStatus: "expired",
  } as const;

  it("forwards exactly what Stripe reported", async () => {
    mocks.rpc.mockResolvedValue({ data: true, error: null });

    await expect(retireChatOnlyCheckoutAttempt(args)).resolves.toBe(true);
    expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith(
      "retire_chat_only_checkout_attempt",
      {
        p_business_id: BUSINESS_ID,
        p_attempt_id: ATTEMPT_ID,
        p_stripe_subscription_id: SUBSCRIPTION_ID,
        p_stripe_customer_id: CUSTOMER_ID,
        p_stripe_subscription_status: "incomplete_expired",
        p_stripe_checkout_session_id: SESSION_ID,
        p_stripe_checkout_session_status: "expired",
      },
    );
  });

  it("sends no Checkout Session proof for a completed attempt", async () => {
    mocks.rpc.mockResolvedValue({ data: true, error: null });

    await retireChatOnlyCheckoutAttempt({
      ...args,
      subscriptionStatus: "canceled",
      sessionId: null,
      sessionStatus: null,
    });

    expect(mocks.rpc).toHaveBeenCalledWith(
      "retire_chat_only_checkout_attempt",
      expect.objectContaining({
        p_stripe_subscription_status: "canceled",
        p_stripe_checkout_session_id: null,
        p_stripe_checkout_session_status: null,
      }),
    );
  });

  it("reports a database refusal as false", async () => {
    mocks.rpc.mockResolvedValue({ data: false, error: null });

    await expect(retireChatOnlyCheckoutAttempt(args)).resolves.toBe(false);
  });

  it("throws on a database error instead of guessing", async () => {
    const databaseError = {
      message: "invalid_chat_only_checkout_attempt_retirement",
    };
    mocks.rpc.mockResolvedValue({ data: true, error: databaseError });

    await expect(retireChatOnlyCheckoutAttempt(args)).rejects.toMatchObject({
      name: "ChatOnlyCheckoutAttemptStateError",
      cause: databaseError,
    });
  });

  it("throws on anything that is not a boolean", async () => {
    mocks.rpc.mockResolvedValue({ data: null, error: null });

    await expect(retireChatOnlyCheckoutAttempt(args)).rejects.toMatchObject({
      name: "ChatOnlyCheckoutAttemptStateError",
      message: "[stripe:chat-checkout] retire returned an invalid response.",
    });
  });
});
