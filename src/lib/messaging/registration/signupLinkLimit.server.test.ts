import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getTextingUpgrade: vi.fn(),
  resolveSmsProvisioningAccess: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/billing/textingUpgradeStore.server", () => ({
  getTextingUpgrade: mocks.getTextingUpgrade,
}));
vi.mock("@/lib/billing/entitlements", () => ({
  resolveSmsProvisioningAccess: mocks.resolveSmsProvisioningAccess,
}));

import { resolveSignupLinkLimitScope } from "./signupLinkLimit.server";

const BUSINESS_ID = "11111111-1111-4111-8111-111111111111";

const chatOnlyDenied = {
  allowed: false,
  reason: "plan_not_entitled",
  source: "subscription",
  plan: "chat_only",
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getTextingUpgrade.mockResolvedValue(null);
  mocks.resolveSmsProvisioningAccess.mockResolvedValue(chatOnlyDenied);
});

describe("resolveSignupLinkLimitScope", () => {
  it("reads the upgrade and the carrier-setup decision for this business", async () => {
    await resolveSignupLinkLimitScope(BUSINESS_ID);

    expect(mocks.getTextingUpgrade).toHaveBeenCalledExactlyOnceWith(BUSINESS_ID);
    expect(
      mocks.resolveSmsProvisioningAccess
    ).toHaveBeenCalledExactlyOnceWith(BUSINESS_ID, {
      allowDirectPrecheckout: true,
    });
  });

  it("exempts a Chat Only business with no texting upgrade", async () => {
    expect(await resolveSignupLinkLimitScope(BUSINESS_ID)).toBe("exempt");
  });

  it("exempts a Chat Only business that abandoned its upgrade", async () => {
    mocks.getTextingUpgrade.mockResolvedValue({ state: "abandoned" });

    expect(await resolveSignupLinkLimitScope(BUSINESS_ID)).toBe("exempt");
  });

  it.each(["draft", "payment_pending", "carrier_pending", "support_required", "activated"])(
    "applies to a Chat Only business whose upgrade is %s",
    async (state) => {
      mocks.getTextingUpgrade.mockResolvedValue({ state });

      expect(await resolveSignupLinkLimitScope(BUSINESS_ID)).toBe("applies");
    }
  );

  it.each(["sms_only", "sms_and_chat", "full"])(
    "applies to a business on the %s plan",
    async (plan) => {
      mocks.resolveSmsProvisioningAccess.mockResolvedValue({
        allowed: true,
        source: "subscription",
        plan,
      });

      expect(await resolveSignupLinkLimitScope(BUSINESS_ID)).toBe("applies");
    }
  );

  it("applies to a texting signup that has not paid yet", async () => {
    mocks.resolveSmsProvisioningAccess.mockResolvedValue({
      allowed: true,
      source: "direct_precheckout",
      plan: null,
    });

    expect(await resolveSignupLinkLimitScope(BUSINESS_ID)).toBe("applies");
  });

  it("exempts a Chat Only signup that has not paid yet", async () => {
    mocks.resolveSmsProvisioningAccess.mockResolvedValue({
      ...chatOnlyDenied,
      source: "direct_precheckout",
    });

    expect(await resolveSignupLinkLimitScope(BUSINESS_ID)).toBe("exempt");
  });

  it("applies when carrier setup is paused for a texting plan", async () => {
    mocks.resolveSmsProvisioningAccess.mockResolvedValue({
      allowed: false,
      reason: "plan_not_entitled",
      source: "subscription",
      plan: "sms_and_chat",
    });

    expect(await resolveSignupLinkLimitScope(BUSINESS_ID)).toBe("applies");
  });

  it("is unknown when billing cannot be read", async () => {
    mocks.resolveSmsProvisioningAccess.mockResolvedValue({
      allowed: false,
      reason: "billing_state_unavailable",
    });

    expect(await resolveSignupLinkLimitScope(BUSINESS_ID)).toBe("unknown");
  });

  it("still applies when billing cannot be read but an upgrade is under way", async () => {
    mocks.getTextingUpgrade.mockResolvedValue({ state: "carrier_pending" });
    mocks.resolveSmsProvisioningAccess.mockResolvedValue({
      allowed: false,
      reason: "billing_state_unavailable",
    });

    expect(await resolveSignupLinkLimitScope(BUSINESS_ID)).toBe("applies");
  });

  it("is unknown, never exempt, when the upgrade cannot be read", async () => {
    mocks.getTextingUpgrade.mockRejectedValue(new Error("unavailable"));

    expect(await resolveSignupLinkLimitScope(BUSINESS_ID)).toBe("unknown");
  });

  it("is unknown when the billing lookup throws", async () => {
    mocks.resolveSmsProvisioningAccess.mockRejectedValue(new Error("down"));

    expect(await resolveSignupLinkLimitScope(BUSINESS_ID)).toBe("unknown");
  });
});
