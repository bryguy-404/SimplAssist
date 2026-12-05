import { describe, expect, it } from "vitest";

import {
  planRequiresSmsProvisioning,
  SUBSCRIPTION_PLAN_ORDER,
} from "@/lib/billing/features";

import {
  buildSignupCampaignSample,
  isFixableSignupLinkError,
  isSignupLinkTooLong,
  maxSignupLinkLength,
  signupLinkLimitApplies,
  SIGNUP_LINK_INVALID_MESSAGE,
  signupLinkTooLongMessage,
  TELNYX_CAMPAIGN_SAMPLE_MAX_CHARACTERS,
} from "./signupLinkLimit";

const link = (length: number) =>
  `https://example.com/${"a".repeat(length - "https://example.com/".length)}`;

describe("website-goal link limit", () => {
  it("builds the exact sample carriers receive", () => {
    expect(
      buildSignupCampaignSample("Acme Camps", "https://signup.example.com/enroll")
    ).toBe(
      "Thanks for contacting Acme Camps. Here's the website link you requested: https://signup.example.com/enroll. Reply STOP to opt out."
    );
  });

  it("uses the same fallback name as the filing when the name is blank", () => {
    expect(buildSignupCampaignSample("   ", "https://a.example")).toContain(
      "Thanks for contacting Your Business."
    );
    expect(maxSignupLinkLength(null)).toBe(maxSignupLinkLength("Your Business"));
  });

  it("derives the limit from the sample, so name and link share 255 characters", () => {
    expect(TELNYX_CAMPAIGN_SAMPLE_MAX_CHARACTERS).toBe(255);
    for (const name of ["A", "SimplAssist", "Bob's Heating, Cooling & Plumbing of Greater Indianapolis"]) {
      const max = maxSignupLinkLength(name);
      expect(buildSignupCampaignSample(name, link(max))).toHaveLength(255);
      expect(isSignupLinkTooLong(name, link(max))).toBe(false);
      expect(isSignupLinkTooLong(name, link(max + 1))).toBe(true);
    }
    expect(maxSignupLinkLength("SimplAssist")).toBe(157);
  });

  it("trims the name and the link the way they are stored", () => {
    const max = maxSignupLinkLength("SimplAssist");
    expect(maxSignupLinkLength("  SimplAssist  ")).toBe(max);
    expect(isSignupLinkTooLong("SimplAssist", `  ${link(max)}  `)).toBe(false);
  });

  it("does not call a missing or malformed link too long", () => {
    for (const value of [null, undefined, "", "   ", "http://example.com", "not a url"]) {
      expect(isSignupLinkTooLong("SimplAssist", value)).toBe(false);
    }
  });

  it("tells the owner how long the link may be", () => {
    expect(signupLinkTooLongMessage("SimplAssist")).toBe(
      "Your website link is too long. Use a link with 157 characters or fewer."
    );
  });

  it("points at the name when no real link could ever fit", () => {
    const hugeName = "N".repeat(170);
    expect(maxSignupLinkLength(hugeName)).toBeLessThan(12);
    expect(signupLinkTooLongMessage(hugeName)).toBe(
      "Your business name is too long to use with a website link. Contact support for help."
    );
  });

  it("recognises the saved errors a new link can fix, old wording included", () => {
    expect(isFixableSignupLinkError(signupLinkTooLongMessage("SimplAssist"))).toBe(true);
    expect(isFixableSignupLinkError(SIGNUP_LINK_INVALID_MESSAGE)).toBe(true);
    expect(
      isFixableSignupLinkError(
        "The website link is too long for a carrier campaign sample. Add a shorter direct HTTPS website link before retrying SMS registration."
      )
    ).toBe(true);
  });

  it("does not offer the link fix for anything else", () => {
    for (const message of [
      null,
      undefined,
      "",
      "Couldn't submit your SMS registration right now. Please try again or contact support from the Support page.",
      signupLinkTooLongMessage("N".repeat(170)),
      "The business name is too long for the review-text campaign samples. Shorten the displayed business name before submitting.",
    ]) {
      expect(isFixableSignupLinkError(message)).toBe(false);
    }
  });
});

describe("which businesses the link limit applies to", () => {
  it("limits every plan that includes texting", () => {
    expect(signupLinkLimitApplies({ plan: "sms_only" })).toBe(true);
    expect(signupLinkLimitApplies({ plan: "sms_and_chat" })).toBe(true);
    expect(signupLinkLimitApplies({ plan: "full" })).toBe(true);
  });

  it("does not limit Chat Only, which files no carrier campaign", () => {
    expect(signupLinkLimitApplies({ plan: "chat_only" })).toBe(false);
    expect(
      signupLinkLimitApplies({
        plan: "chat_only",
        textingUpgradeInProgress: false,
      })
    ).toBe(false);
  });

  it("limits Chat Only again once a texting upgrade is in progress", () => {
    expect(
      signupLinkLimitApplies({
        plan: "chat_only",
        textingUpgradeInProgress: true,
      })
    ).toBe(true);
  });

  it("limits an account whose plan is not known yet", () => {
    expect(signupLinkLimitApplies({ plan: null })).toBe(true);
    expect(signupLinkLimitApplies({ plan: undefined })).toBe(true);
    expect(
      signupLinkLimitApplies({ plan: "not_a_plan" as unknown as null })
    ).toBe(true);
  });

  it("follows the billing capability table for every plan it lists", () => {
    for (const plan of SUBSCRIPTION_PLAN_ORDER) {
      expect(signupLinkLimitApplies({ plan })).toBe(
        planRequiresSmsProvisioning(plan)
      );
    }
  });
});
