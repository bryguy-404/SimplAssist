import { NextRequest, NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getUser: vi.fn(),
  from: vi.fn(),
  retrieveCheckoutSession: vi.fn(),
  syncCheckoutSession: vi.fn(),
  finalizePaidCheckout: vi.fn(),
  getOnboardingStateForBusinessId: vi.fn(),
  resolveAssignedPartnerName: vi.fn(),
  requireWorkspaceRouteAccess: vi.fn(),
  reportServerError: vi.fn(),
  reportServerErrorResponse: vi.fn(),
}));

vi.mock("@/lib/supabase/server", () => ({
  createClient: vi.fn(async () => ({
    auth: { getUser: mocks.getUser },
    from: mocks.from,
  })),
}));
vi.mock("@/lib/stripe/client", () => ({
  stripe: {
    checkout: { sessions: { retrieve: mocks.retrieveCheckoutSession } },
  },
}));
vi.mock("@/lib/stripe/subscriptionSync", () => ({
  syncCheckoutSession: mocks.syncCheckoutSession,
}));
vi.mock("@/lib/billing/finalizePaidCheckout.server", () => ({
  finalizePaidCheckout: mocks.finalizePaidCheckout,
}));
vi.mock("@/lib/onboarding/state", () => ({
  getOnboardingStateForBusinessId: mocks.getOnboardingStateForBusinessId,
}));
vi.mock("@/lib/billing/partnerManagedBilling.server", () => ({
  resolveAssignedPartnerName: mocks.resolveAssignedPartnerName,
  partnerManagedBillingMessage: (partnerName: string | null) =>
    partnerName
      ? `Billing is handled by ${partnerName}.`
      : "Billing is managed externally.",
}));
vi.mock("@/lib/customer/workspaceRouteResponse.server", () => ({
  requireWorkspaceRouteAccess: mocks.requireWorkspaceRouteAccess,
}));
vi.mock("@/lib/monitoring/serverErrors.server", () => ({
  reportServerError: mocks.reportServerError,
  reportServerErrorResponse: mocks.reportServerErrorResponse,
}));

import { POST } from "./route";
import { REJECTION_SUPPORT_MESSAGE } from "@/lib/onboarding/rejectionGuidance";
import { SmsBillingError } from "@/lib/stripe/smsBilling";
import { SUPPORT_EMAIL } from "@/lib/support/constants";

const BUSINESS = {
  id: "business-1",
  partner_id: null,
  billing_mode: "stripe",
  brand_status: null,
  campaign_status: null,
};

const SESSION = {
  id: "cs_finalize_1",
  metadata: { business_id: BUSINESS.id, plan: "sms_and_chat" },
};

// What Stripe returns once the customer has actually paid.
const PAID_SESSION = {
  ...SESSION,
  status: "complete",
  payment_status: "paid",
};

const NEUTRAL_LAUNCH_ERRORS = [
  [
    "submission_disabled",
    "SMS registration is disabled for this account. Contact support if this looks wrong.",
  ],
  [
    "existing_brand_review_required",
    "Your existing Telnyx brand link needs review before SMS registration can continue. Contact support.",
  ],
  [
    "linked_brand_needs_support",
    "Your linked Telnyx brand needs support before SMS registration can continue. Its existing Telnyx resources were not replaced.",
  ],
  [
    "failed",
    "We could not recheck your existing Telnyx brand right now. No new Telnyx resources were created; please try again shortly.",
  ],
  [
    "missing_phone_number",
    "Choose your business number before submitting SMS registration.",
  ],
] as const;

function queueBusinessResults(...results: unknown[]) {
  const queue = [...results];
  mocks.from.mockImplementation(() => {
    const result = queue.shift() ?? {
      data: null,
      error: { message: "Unexpected database query" },
    };
    const chain: Record<string, ReturnType<typeof vi.fn>> = {};
    for (const method of ["select", "eq", "maybeSingle"]) {
      chain[method] = vi.fn(() => chain);
    }
    const promise = Promise.resolve(result);
    (chain as Record<string, unknown>).then = promise.then.bind(promise);
    (chain as Record<string, unknown>).catch = promise.catch.bind(promise);
    return chain;
  });
}

function request(sessionId = SESSION.id) {
  return new NextRequest("http://localhost:8080/api/billing/finalize", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId }),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getUser.mockResolvedValue({
    data: { user: { id: "owner-1" } },
    error: null,
  });
  mocks.retrieveCheckoutSession.mockResolvedValue(SESSION);
  mocks.syncCheckoutSession.mockResolvedValue({
    businessId: BUSINESS.id,
    customerId: "cus_finalize_1",
    subscriptionId: "sub_finalize_1",
    plan: "sms_and_chat",
  });
  mocks.finalizePaidCheckout.mockResolvedValue({ status: "submitted" });
  mocks.getOnboardingStateForBusinessId.mockResolvedValue({
    currentStep: "carrier_review",
  });
  mocks.resolveAssignedPartnerName.mockResolvedValue(null);
  mocks.requireWorkspaceRouteAccess.mockResolvedValue({
    ok: true,
    access: {
      status: "resolved",
      user: { id: "owner-1" },
      business: { id: BUSINESS.id, partner_id: null },
      hostKind: "canonical",
    },
  });
});

describe("POST /api/billing/finalize billing authority", () => {
  it.each([
    [401, { error: "Unauthorized" }],
    [403, { error: "workspace_access_denied" }],
    [503, { error: "workspace_access_unavailable", retryable: true }],
  ])(
    "returns workspace %i before parsing or Stripe work",
    async (status, body) => {
      mocks.requireWorkspaceRouteAccess.mockResolvedValue({
        ok: false,
        response: NextResponse.json(body, { status }),
      });
      const guardedRequest = request();
      const json = vi.spyOn(guardedRequest, "json");

      const response = await POST(guardedRequest);

      expect(response.status).toBe(status);
      expect(json).not.toHaveBeenCalled();
      expect(mocks.from).not.toHaveBeenCalled();
      expect(mocks.retrieveCheckoutSession).not.toHaveBeenCalled();
      expect(mocks.syncCheckoutSession).not.toHaveBeenCalled();
      expect(mocks.finalizePaidCheckout).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["partner-1", "Alpha Dog Agency"],
    ["partner-2", "Second Partner"],
  ])(
    "rejects a partner-managed business with the assigned %s name before Stripe",
    async (partnerId, partnerName) => {
      queueBusinessResults({
        data: {
          ...BUSINESS,
          partner_id: partnerId,
          billing_mode: "invoiced",
        },
        error: null,
      });
      mocks.resolveAssignedPartnerName.mockResolvedValue(partnerName);

      const response = await POST(request());

      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({
        error: "billing_managed_by_partner",
        message: `Billing is handled by ${partnerName}.`,
      });
      expect(mocks.resolveAssignedPartnerName).toHaveBeenCalledWith(partnerId);
      expect(mocks.retrieveCheckoutSession).not.toHaveBeenCalled();
      expect(mocks.syncCheckoutSession).not.toHaveBeenCalled();
      expect(mocks.finalizePaidCheckout).not.toHaveBeenCalled();
      expect(mocks.getOnboardingStateForBusinessId).not.toHaveBeenCalled();
    },
  );

  it("uses the exact external-billing fallback for an orphaned comped business", async () => {
    queueBusinessResults({
      data: { ...BUSINESS, billing_mode: "comped" },
      error: null,
    });

    const response = await POST(request());

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: "billing_managed_by_partner",
      message: "Billing is managed externally.",
    });
    expect(mocks.resolveAssignedPartnerName).toHaveBeenCalledWith(null);
    expect(mocks.retrieveCheckoutSession).not.toHaveBeenCalled();
    expect(mocks.syncCheckoutSession).not.toHaveBeenCalled();
    expect(mocks.finalizePaidCheckout).not.toHaveBeenCalled();
  });

  it("rejects a stale Checkout after partner assignment and before local synchronization or launch", async () => {
    queueBusinessResults(
      { data: BUSINESS, error: null },
      {
        data: {
          ...BUSINESS,
          partner_id: "partner-1",
          billing_mode: "invoiced",
        },
        error: null,
      },
    );
    mocks.resolveAssignedPartnerName.mockResolvedValue("Alpha Dog Agency");

    const response = await POST(request());

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: "billing_managed_by_partner",
      message: "Billing is handled by Alpha Dog Agency.",
    });
    expect(mocks.retrieveCheckoutSession).toHaveBeenCalledWith(SESSION.id);
    expect(mocks.syncCheckoutSession).not.toHaveBeenCalled();
    expect(mocks.finalizePaidCheckout).not.toHaveBeenCalled();
    expect(mocks.getOnboardingStateForBusinessId).not.toHaveBeenCalled();
  });

  it("preserves Stripe finalization and launch after both authority checks", async () => {
    queueBusinessResults(
      { data: BUSINESS, error: null },
      { data: BUSINESS, error: null },
    );

    const response = await POST(request());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      success: true,
      state: { currentStep: "carrier_review" },
    });
    expect(mocks.from.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.retrieveCheckoutSession.mock.invocationCallOrder[0],
    );
    expect(mocks.syncCheckoutSession).toHaveBeenCalledWith(SESSION);
    expect(mocks.finalizePaidCheckout).toHaveBeenCalledWith(
      {
        businessId: BUSINESS.id,
        customerId: "cus_finalize_1",
        subscriptionId: "sub_finalize_1",
        plan: "sms_and_chat",
      },
      "stripe_finalize",
    );
    expect(mocks.getOnboardingStateForBusinessId).toHaveBeenCalledWith(
      BUSINESS.id,
    );
  });

  it.each([
    ["campaign-only", { brand_status: "approved", campaign_status: "rejected" }],
    ["brand-only", { brand_status: "rejected", campaign_status: null }],
    ["dual", { brand_status: "rejected", campaign_status: "rejected" }],
  ])(
    "records a paid SMS Checkout for a %s rejection but blocks launch",
    async (_label, statuses) => {
      const rejectedBusiness = { ...BUSINESS, ...statuses };
      queueBusinessResults(
        { data: rejectedBusiness, error: null },
        { data: rejectedBusiness, error: null },
      );

      const response = await POST(request());

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({
        error: REJECTION_SUPPORT_MESSAGE,
        code: "rejection_support_required",
        state: { currentStep: "carrier_review" },
      });
      expect(mocks.syncCheckoutSession).toHaveBeenCalledWith(SESSION);
      expect(mocks.finalizePaidCheckout).not.toHaveBeenCalled();
    },
  );

  it("keeps Chat Only finalization independent from SMS rejection state", async () => {
    const rejectedBusiness = {
      ...BUSINESS,
      brand_status: "rejected",
      campaign_status: "rejected",
    };
    queueBusinessResults(
      { data: rejectedBusiness, error: null },
      { data: rejectedBusiness, error: null },
    );
    const chatSession = {
      ...SESSION,
      metadata: { business_id: BUSINESS.id, plan: "chat_only" },
    };
    const synced = {
      businessId: BUSINESS.id,
      customerId: "cus_chat_finalize",
      subscriptionId: "sub_chat_finalize",
      plan: "chat_only",
    };
    mocks.retrieveCheckoutSession.mockResolvedValue(chatSession);
    mocks.syncCheckoutSession.mockResolvedValue(synced);
    mocks.finalizePaidCheckout.mockResolvedValue({ status: "completed" });

    const response = await POST(request());

    expect(response.status).toBe(200);
    expect(mocks.syncCheckoutSession).toHaveBeenCalledWith(chatSession);
    expect(mocks.finalizePaidCheckout).toHaveBeenCalledWith(
      synced,
      "stripe_finalize",
    );
  });

  it("maps a launch-time rejection race to the support-required conflict", async () => {
    queueBusinessResults(
      { data: BUSINESS, error: null },
      { data: BUSINESS, error: null },
    );
    mocks.finalizePaidCheckout.mockResolvedValue({
      status: "rejection_support_required",
      message: REJECTION_SUPPORT_MESSAGE,
    });

    const response = await POST(request());

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: REJECTION_SUPPORT_MESSAGE,
      code: "rejection_support_required",
      state: { currentStep: "carrier_review" },
    });
  });

  it("accepts idempotent Chat Only core completion from both browser retries", async () => {
    queueBusinessResults(
      { data: BUSINESS, error: null },
      { data: BUSINESS, error: null },
      { data: BUSINESS, error: null },
      { data: BUSINESS, error: null },
    );
    const synced = {
      businessId: BUSINESS.id,
      customerId: "cus_chat_finalize",
      subscriptionId: "sub_chat_finalize",
      plan: "chat_only",
    };
    mocks.syncCheckoutSession.mockResolvedValue(synced);
    mocks.finalizePaidCheckout.mockResolvedValue({ status: "completed" });

    const first = await POST(request());
    const second = await POST(request());

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    await expect(first.json()).resolves.toMatchObject({ success: true });
    await expect(second.json()).resolves.toMatchObject({ success: true });
    expect(mocks.finalizePaidCheckout).toHaveBeenCalledTimes(2);
    expect(mocks.finalizePaidCheckout).toHaveBeenNthCalledWith(
      1,
      synced,
      "stripe_finalize",
    );
    expect(mocks.finalizePaidCheckout).toHaveBeenNthCalledWith(
      2,
      synced,
      "stripe_finalize",
    );
  });

  it.each(NEUTRAL_LAUNCH_ERRORS)(
    "returns raw neutral %s launch copy without a product name",
    async (status, message) => {
      queueBusinessResults(
        { data: BUSINESS, error: null },
        { data: BUSINESS, error: null },
      );
      mocks.finalizePaidCheckout.mockResolvedValue({ status, message });

      const response = await POST(request());
      const text = await response.text();

      expect(response.status).toBe(400);
      expect(JSON.parse(text)).toEqual({
        error: message,
        code: status,
        state: { currentStep: "carrier_review" },
      });
      expect(text).not.toContain("SimplAssist");
    },
  );

  it("does not launch when the guarded database sync rejects a final assignment race", async () => {
    queueBusinessResults(
      { data: BUSINESS, error: null },
      { data: BUSINESS, error: null },
    );
    mocks.syncCheckoutSession.mockResolvedValue(null);

    const response = await POST(request());

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "Checkout session could not be finalized",
    });
    expect(mocks.finalizePaidCheckout).not.toHaveBeenCalled();
    expect(mocks.getOnboardingStateForBusinessId).not.toHaveBeenCalled();
  });

  it("rejects Checkout metadata for another business before synchronization", async () => {
    queueBusinessResults({ data: BUSINESS, error: null });
    mocks.retrieveCheckoutSession.mockResolvedValue({
      ...SESSION,
      metadata: { business_id: "business-2" },
    });

    const response = await POST(request());

    expect(response.status).toBe(403);
    expect(mocks.syncCheckoutSession).not.toHaveBeenCalled();
    expect(mocks.finalizePaidCheckout).not.toHaveBeenCalled();
  });

  it("rejects malformed session ids after authority resolution but before Stripe work", async () => {
    queueBusinessResults({ data: BUSINESS, error: null });

    const response = await POST(request("not-a-checkout"));

    expect(response.status).toBe(400);
    expect(mocks.from).toHaveBeenCalledTimes(1);
    expect(mocks.retrieveCheckoutSession).not.toHaveBeenCalled();
    expect(mocks.syncCheckoutSession).not.toHaveBeenCalled();
    expect(mocks.finalizePaidCheckout).not.toHaveBeenCalled();
  });

  it("preserves the unauthenticated response before all billing work", async () => {
    mocks.requireWorkspaceRouteAccess.mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    });

    const response = await POST(request());

    expect(response.status).toBe(401);
    expect(mocks.from).not.toHaveBeenCalled();
    expect(mocks.retrieveCheckoutSession).not.toHaveBeenCalled();
    expect(mocks.syncCheckoutSession).not.toHaveBeenCalled();
    expect(mocks.finalizePaidCheckout).not.toHaveBeenCalled();
  });
});

describe("POST /api/billing/finalize temporary failures", () => {
  const KEEPS_HAPPENING = ` If this keeps happening, contact ${SUPPORT_EMAIL}.`;
  const retryBody = (opening: string) => ({
    error: `${opening} Please try again in a moment.${KEEPS_HAPPENING}`,
    code: "finalize_unavailable",
    retryable: true,
  });
  // Only when this request read a complete, paid Session back from Stripe.
  const PAID_RETRY_BODY = retryBody("Your payment went through.");
  const UNCONFIRMED_RETRY_BODY = retryBody(
    "We couldn't confirm your payment yet.",
  );
  const NOTHING_TO_PAY_RETRY_BODY = retryBody("Your checkout is complete.");

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.retrieveCheckoutSession.mockResolvedValue(PAID_SESSION);
  });

  it("asks for a retry, without claiming payment, when Stripe cannot be reached for the Checkout Session", async () => {
    queueBusinessResults({ data: BUSINESS, error: null });
    mocks.retrieveCheckoutSession.mockRejectedValue(
      Object.assign(new Error("connection reset"), {
        name: "StripeConnectionError",
      }),
    );

    const response = await POST(request());

    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBe("5");
    expect(await response.json()).toEqual(UNCONFIRMED_RETRY_BODY);
    expect(mocks.syncCheckoutSession).not.toHaveBeenCalled();
    expect(mocks.finalizePaidCheckout).not.toHaveBeenCalled();
  });

  it("does not ask for a retry when Stripe says the Checkout Session does not exist", async () => {
    queueBusinessResults({ data: BUSINESS, error: null });
    mocks.retrieveCheckoutSession.mockRejectedValue(
      Object.assign(new Error("No such checkout.session"), {
        code: "resource_missing",
        statusCode: 404,
      }),
    );

    const response = await POST(request());

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "A valid checkout session is required",
    });
    expect(mocks.syncCheckoutSession).not.toHaveBeenCalled();
  });

  it.each([
    ["a 404 that is not Stripe's missing-object answer", { statusCode: 404 }],
    [
      "a missing-object code without Stripe's 404",
      { code: "resource_missing", statusCode: 502 },
    ],
    ["a missing-object code with no status", { code: "resource_missing" }],
  ])("treats %s as a temporary failure, not a bad session", async (_label, shape) => {
    queueBusinessResults({ data: BUSINESS, error: null });
    mocks.retrieveCheckoutSession.mockRejectedValue(
      Object.assign(new Error("not found"), shape),
    );

    const response = await POST(request());

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual(UNCONFIRMED_RETRY_BODY);
  });

  it("says the payment went through when a paid Session was read and the subscription sync throws", async () => {
    queueBusinessResults(
      { data: BUSINESS, error: null },
      { data: BUSINESS, error: null },
    );
    mocks.syncCheckoutSession.mockRejectedValue(
      new Error("[stripe:sync] Failed to sync subscription sub_1 for business business-1"),
    );

    const response = await POST(request());

    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body).toEqual(PAID_RETRY_BODY);
    // Internal ids and messages never reach the customer.
    expect(JSON.stringify(body)).not.toContain("sub_1");
    expect(mocks.finalizePaidCheckout).not.toHaveBeenCalled();
  });

  it.each([
    ["has no status", SESSION],
    ["is still open", { ...SESSION, status: "open", payment_status: "unpaid" }],
    [
      "is complete but not paid yet",
      { ...SESSION, status: "complete", payment_status: "unpaid" },
    ],
    ["has expired", { ...SESSION, status: "expired", payment_status: "unpaid" }],
    [
      "claims payment without being complete",
      { ...SESSION, status: "open", payment_status: "paid" },
    ],
  ])(
    "never says the payment went through when the Session %s",
    async (_label, session) => {
      queueBusinessResults(
        { data: BUSINESS, error: null },
        { data: BUSINESS, error: null },
      );
      mocks.retrieveCheckoutSession.mockResolvedValue(session);
      // What the Chat Only binding check does for a Session that is not
      // complete and paid.
      mocks.syncCheckoutSession.mockRejectedValue(
        new Error("[stripe:sync] Chat Only Checkout Session has invalid single-flight binding"),
      );

      const response = await POST(request());

      expect(response.status).toBe(503);
      const body = await response.json();
      expect(body).toEqual(UNCONFIRMED_RETRY_BODY);
      expect(body.error).not.toContain("went through");
    },
  );

  it("does not call a free checkout a payment", async () => {
    queueBusinessResults(
      { data: BUSINESS, error: null },
      { data: BUSINESS, error: null },
    );
    mocks.retrieveCheckoutSession.mockResolvedValue({
      ...SESSION,
      status: "complete",
      payment_status: "no_payment_required",
    });
    mocks.finalizePaidCheckout.mockRejectedValue(new Error("carrier down"));

    const response = await POST(request());

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual(NOTHING_TO_PAY_RETRY_BODY);
  });

  it("asks for a retry when the launch step throws after a successful sync", async () => {
    queueBusinessResults(
      { data: BUSINESS, error: null },
      { data: BUSINESS, error: null },
    );
    mocks.finalizePaidCheckout.mockRejectedValue(new Error("carrier down"));

    const response = await POST(request());

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual(PAID_RETRY_BODY);
  });

  it("asks for a retry when the onboarding state cannot be read afterwards", async () => {
    queueBusinessResults(
      { data: BUSINESS, error: null },
      { data: BUSINESS, error: null },
    );
    mocks.getOnboardingStateForBusinessId.mockRejectedValue(
      new Error("state unavailable"),
    );

    const response = await POST(request());

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual(PAID_RETRY_BODY);
  });

  it("keeps a payment that is still syncing retryable", async () => {
    queueBusinessResults(
      { data: BUSINESS, error: null },
      { data: BUSINESS, error: null },
    );
    mocks.syncCheckoutSession.mockRejectedValue(
      new SmsBillingError("sms_billing_payment_sync_required", 503),
    );

    const response = await POST(request());

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual(PAID_RETRY_BODY);
    expect(mocks.reportServerError).not.toHaveBeenCalled();
  });

  it("asks for a retry, not 'unauthorized', and claims nothing when the first business lookup fails", async () => {
    queueBusinessResults({
      data: null,
      error: { code: "57014", message: "timeout" },
    });

    const response = await POST(request());

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual(UNCONFIRMED_RETRY_BODY);
    expect(mocks.retrieveCheckoutSession).not.toHaveBeenCalled();
    expect(mocks.syncCheckoutSession).not.toHaveBeenCalled();
    expect(mocks.finalizePaidCheckout).not.toHaveBeenCalled();
  });

  it("asks for a retry, not 'unauthorized', when the second business lookup fails after a paid Session was read", async () => {
    queueBusinessResults(
      { data: BUSINESS, error: null },
      { data: null, error: { code: "57014", message: "timeout" } },
    );

    const response = await POST(request());

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual(PAID_RETRY_BODY);
    expect(mocks.syncCheckoutSession).not.toHaveBeenCalled();
    expect(mocks.finalizePaidCheckout).not.toHaveBeenCalled();
  });

  it("still reports a business that is not the caller's as unauthorized", async () => {
    queueBusinessResults({ data: null, error: null });

    const response = await POST(request());

    expect(response.status).toBe(403);
    expect(mocks.retrieveCheckoutSession).not.toHaveBeenCalled();
  });

  it("turns an unexpected failure outside the guarded steps into the same retry answer", async () => {
    queueBusinessResults({
      data: { ...BUSINESS, partner_id: "partner-1", billing_mode: "invoiced" },
      error: null,
    });
    mocks.resolveAssignedPartnerName.mockRejectedValue(new Error("lookup down"));

    const response = await POST(request());

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual(UNCONFIRMED_RETRY_BODY);
  });

  it("logs the failing step without customer or Stripe details", async () => {
    queueBusinessResults(
      { data: BUSINESS, error: null },
      { data: BUSINESS, error: null },
    );
    mocks.syncCheckoutSession.mockRejectedValue(
      new Error("customer cus_secret owner@example.test"),
    );

    await POST(request());

    const logged = JSON.stringify(vi.mocked(console.error).mock.calls);
    expect(logged).toContain("sync_or_launch");
    expect(logged).not.toContain("cus_secret");
    expect(logged).not.toContain("owner@example.test");
  });
});

describe("POST /api/billing/finalize failures a retry cannot fix", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.retrieveCheckoutSession.mockResolvedValue(PAID_SESSION);
  });

  it.each([
    "sms_billing_payment_unverified",
    "sms_billing_setup_fee_unverified",
    "sms_billing_invoice_source_mismatch",
    "sms_billing_source_changed",
  ])("sends the customer to support instead of a retry loop for %s", async (code) => {
    queueBusinessResults(
      { data: BUSINESS, error: null },
      { data: BUSINESS, error: null },
    );
    const failure = new SmsBillingError(code);
    mocks.syncCheckoutSession.mockRejectedValue(failure);

    const response = await POST(request());

    expect(response.status).toBe(409);
    expect(response.headers.get("Retry-After")).toBeNull();
    const body = await response.json();
    expect(body).toEqual({
      error: `We couldn't finish setting up your plan automatically. Please contact ${SUPPORT_EMAIL} so we can sort it out.`,
      code: "finalize_support_required",
      retryable: false,
    });
    // No claim about the payment either way, and no internal code.
    expect(body.error).not.toContain("went through");
    expect(body.error).not.toContain("try again");
    expect(JSON.stringify(body)).not.toContain(code);
    expect(mocks.finalizePaidCheckout).not.toHaveBeenCalled();
  });

  it("tells staff, because a 409 would otherwise be silent", async () => {
    queueBusinessResults(
      { data: BUSINESS, error: null },
      { data: BUSINESS, error: null },
    );
    const failure = new SmsBillingError("sms_billing_payment_unverified");
    mocks.syncCheckoutSession.mockRejectedValue(failure);

    await POST(request());

    expect(mocks.reportServerError).toHaveBeenCalledTimes(1);
    expect(mocks.reportServerError).toHaveBeenCalledWith(failure, {
      source: "billing/finalize",
      route: "/api/billing/finalize",
      method: "POST",
      status: 409,
    });
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).toContain(
      "sms_billing_payment_unverified",
    );
  });

  it("does not treat a look-alike error from elsewhere as permanent", async () => {
    queueBusinessResults(
      { data: BUSINESS, error: null },
      { data: BUSINESS, error: null },
    );
    mocks.syncCheckoutSession.mockRejectedValue(
      Object.assign(new Error("sms_billing_payment_unverified"), {
        code: "sms_billing_payment_unverified",
      }),
    );

    const response = await POST(request());

    expect(response.status).toBe(503);
    expect((await response.json()).retryable).toBe(true);
    expect(mocks.reportServerError).not.toHaveBeenCalled();
  });
});
