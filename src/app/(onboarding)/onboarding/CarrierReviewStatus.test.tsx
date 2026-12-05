import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import type { OnboardingState } from "@/lib/onboarding/types";
import { REJECTION_SUPPORT_MESSAGE } from "@/lib/onboarding/rejectionGuidance";

vi.mock("@/components/branding/BrandProvider", () => ({
  useBrand: () => ({ name: "SimplAssist" }),
}));

import {
  CarrierReviewStatus,
  saveSignupLinkAndRetry,
} from "./CarrierReviewStatus";

function stateWithRejection(args: {
  brandStatus: "pending" | "approved" | "rejected" | null;
  campaignStatus: "pending" | "approved" | "rejected" | null;
  brandReason?: string | null;
  campaignReason?: string | null;
  status?: "failed" | "submitted";
  smsReady?: boolean;
  error?: string | null;
  assignmentFailureReason?: string | null;
  holdReason?: "held_no_ein" | null;
}): OnboardingState {
  return {
    businessId: "business-1",
    billing: { plan: "full" },
    registration: {
      status: args.status ?? "failed",
      holdReason: args.holdReason ?? null,
      startedAt: null,
      submittedAt: null,
      error: args.error ?? null,
      brandStatus: args.brandStatus,
      brandStatusUpdatedAt: null,
      brandRejectionReason: args.brandReason ?? null,
      campaignStatus: args.campaignStatus,
      campaignStatusUpdatedAt: null,
      campaignRejectionReason: args.campaignReason ?? null,
      assignmentStatus: null,
      assignmentFailureReason: args.assignmentFailureReason ?? null,
      smsReady: args.smsReady ?? false,
      smsBlockReason: null,
      riskReview: {
        registrationStarted: true,
      },
    },
  } as unknown as OnboardingState;
}

function render(state: OnboardingState): string {
  return renderToStaticMarkup(
    <CarrierReviewStatus
      state={state}
      onStatusRefreshed={() => undefined}
      onRetry={() => undefined}
      onDashboard={() => undefined}
    />
  );
}

describe("CarrierReviewStatus rejection actions", () => {
  it("explains the business verification wait without a retry or failure alert", () => {
    const state = stateWithRejection({ brandStatus: "pending", campaignStatus: null, status: "submitted" });
    state.registration.awaitingCampaignSubmission = true;
    const html = render(state);
    expect(html).toContain("Business verification is in progress");
    expect(html).toContain("continue SMS registration automatically");
    expect(html).toContain("Voice answering stays off until you enable it");
    expect(html).not.toContain("Registration needs another try");
    expect(html).not.toContain("Retry registration");
  });
  it.each([
    [
      "brand-only",
      stateWithRejection({
        brandStatus: "rejected",
        campaignStatus: null,
        brandReason: "Carrier brand reason 808",
      }),
      ["Carrier brand reason 808"],
    ],
    [
      "campaign-only",
      stateWithRejection({
        brandStatus: "approved",
        campaignStatus: "rejected",
        campaignReason: "Carrier campaign reason 708",
      }),
      ["Carrier campaign reason 708"],
    ],
    [
      "dual",
      stateWithRejection({
        brandStatus: "rejected",
        campaignStatus: "rejected",
        brandReason: "Carrier brand reason 810",
        campaignReason: "Carrier campaign reason 861",
        status: "submitted",
      }),
      ["Carrier brand reason 810", "Carrier campaign reason 861"],
    ],
  ])(
    "shows only registration support for a %s rejection",
    (_label, state, reasons) => {
      const html = render(state);

      for (const reason of reasons) expect(html).toContain(reason);
      expect(html).toContain(
        'href="/support?category=number_registration"'
      );
      expect(html.match(/<a\b/g)).toHaveLength(1);
      expect(html).toContain("Contact support");
      expect(html).not.toContain("Refresh status");
      expect(html).not.toContain("Fix &amp; resubmit");
      expect(html).not.toContain("Retry registration");
    }
  );

  it("preserves refresh and retry for a non-rejection technical failure", () => {
    const html = render(
      stateWithRejection({
        brandStatus: "pending",
        campaignStatus: null,
      })
    );

    expect(html).toContain("Refresh status");
    expect(html).toContain("Retry registration");
    expect(html).not.toContain("Contact support");
  });

  it("uses one primary support action even for unclassified carrier wording", () => {
    const html = render(
      stateWithRejection({
        brandStatus: "approved",
        campaignStatus: "rejected",
        campaignReason: "Provider response QX-42",
      })
    );

    expect(html).toContain("Provider response QX-42");
    expect(html.match(/<a\b/g)).toHaveLength(1);
    expect(html).not.toContain("Refresh status");
    expect(html).not.toContain("Retry registration");
  });

  it("lets a carrier rejection outrank a legacy No-EIN hold", () => {
    const html = render(
      stateWithRejection({
        brandStatus: "rejected",
        campaignStatus: null,
        brandReason: "Carrier brand reason 808",
        holdReason: "held_no_ein",
      })
    );

    expect(html).toContain("Registration needs support");
    expect(html).toContain(REJECTION_SUPPORT_MESSAGE);
    expect(html).toContain("Contact support");
    expect(html).not.toContain("Add your EIN to continue");
    expect(html).not.toContain("SMS setup is paused until you add an EIN");
  });

  it("lets active SMS outrank obsolete rejection data", () => {
    const html = render(
      stateWithRejection({
        brandStatus: "approved",
        campaignStatus: "rejected",
        campaignReason: "Obsolete carrier rejection",
        status: "submitted",
        smsReady: true,
        error: "Obsolete registration error",
        assignmentFailureReason: "Obsolete assignment error",
      })
    );

    expect(html).toContain("SMS is active");
    expect(html).toContain("Go to dashboard");
    expect(html).not.toContain("Registration needs support");
    expect(html).not.toContain("Contact support");
    expect(html).not.toContain("Obsolete registration error");
    expect(html).not.toContain("Obsolete assignment error");
  });
});

const LEGACY_TOO_LONG =
  "The website link is too long for a carrier campaign sample. Add a shorter direct HTTPS website link before retrying SMS registration.";
// "Example Co" (10 characters) leaves 158 characters for the link.
const NEW_TOO_LONG =
  "Your website link is too long. Use a link with 158 characters or fewer.";
const INVALID_LINK =
  "Add a valid HTTPS website link for your primary goal before retrying SMS registration.";
const linkOf = (length: number) =>
  `https://example.com/${"a".repeat(length - "https://example.com/".length)}`;

function stuckOnLink(
  error: string | null,
  overrides: Partial<Parameters<typeof stateWithRejection>[0]> = {},
  goal: { primaryGoal?: string | null; goalUrl?: string | null } = {}
): OnboardingState {
  const state = stateWithRejection({
    brandStatus: "approved",
    campaignStatus: null,
    error,
    ...overrides,
  });
  return {
    ...state,
    primaryGoal: goal.primaryGoal === undefined ? "signup" : goal.primaryGoal,
    goalUrl: goal.goalUrl === undefined ? linkOf(220) : goal.goalUrl,
    businessInfo: { name: "Example Co" },
  } as unknown as OnboardingState;
}

describe("CarrierReviewStatus website link fix", () => {
  it.each([
    ["the wording already saved on stuck accounts", LEGACY_TOO_LONG],
    ["the current too-long wording", NEW_TOO_LONG],
    ["a missing or invalid link", INVALID_LINK],
  ])("offers Edit website link for %s", (_label, error) => {
    const html = render(stuckOnLink(error));

    expect(html).toContain("Edit website link");
    expect(html).toContain('id="carrier-review-link"');
    expect(html).toContain(`value="${linkOf(220)}"`);
    expect(html).toContain("158 characters or fewer");
    expect(html).toContain("Save link and retry");
    // The reason stays visible, and a plain Retry (which cannot work) is gone.
    expect(html).toContain(error.replace(/'/g, "&#x27;"));
    expect(html).not.toContain("Retry registration");
    expect(html).toContain("Refresh status");
  });

  it("keeps the plain retry for every other failure", () => {
    const html = render(
      stuckOnLink("Couldn't submit your SMS registration right now.")
    );

    expect(html).toContain("Retry registration");
    expect(html).not.toContain("Edit website link");
  });

  it("does not offer the link fix when the goal is no longer the website", () => {
    const html = render(stuckOnLink(LEGACY_TOO_LONG, {}, { primaryGoal: "book" }));

    expect(html).toContain("Retry registration");
    expect(html).not.toContain("Edit website link");
  });

  it("does not offer the link fix once the failure is cleared or SMS is live", () => {
    for (const state of [
      stuckOnLink(LEGACY_TOO_LONG, { status: "submitted" }),
      stuckOnLink(LEGACY_TOO_LONG, { status: "submitted", smsReady: true }),
    ]) {
      expect(render(state)).not.toContain("Edit website link");
    }
  });

  it("keeps a carrier rejection support-only even with a link error saved", () => {
    const html = render(
      stuckOnLink(LEGACY_TOO_LONG, {
        campaignStatus: "rejected",
        campaignReason: "Carrier campaign reason 708",
      })
    );

    expect(html).toContain("Contact support");
    expect(html).not.toContain("Edit website link");
    expect(html).not.toContain("Retry registration");
  });

  it("starts with an empty field when no link was ever saved", () => {
    const html = render(stuckOnLink(INVALID_LINK, {}, { goalUrl: null }));

    expect(html).toContain("Edit website link");
    expect(html).toContain('value=""');
  });
});

describe("saveSignupLinkAndRetry", () => {
  function fetcherReturning(
    ...responses: Array<{ ok: boolean; body: unknown } | Error>
  ) {
    const queue = [...responses];
    return vi.fn(async (...args: Parameters<typeof fetch>) => {
      void args;
      const next = queue.shift();
      if (!next) throw new Error("unexpected request");
      if (next instanceof Error) throw next;
      return {
        ok: next.ok,
        json: async () => next.body,
      } as Response;
    });
  }

  it("saves through the Settings goal endpoint, then retries registration", async () => {
    const nextState = { businessId: "business-1" } as OnboardingState;
    const fetcher = fetcherReturning(
      { ok: true, body: { success: true } },
      { ok: true, body: { state: nextState } }
    );

    const outcome = await saveSignupLinkAndRetry({
      businessId: "business-1",
      businessName: "Example Co",
      link: "  https://example.com/join  ",
      fetcher: fetcher as unknown as typeof fetch,
    });

    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls[0]).toEqual([
      "/api/settings/goal",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          primary_goal: "signup",
          goal_url: "https://example.com/join",
        }),
      },
    ]);
    expect(fetcher.mock.calls[1]).toEqual([
      "/api/onboarding/retry-registration",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ businessId: "business-1" }),
      },
    ]);
    expect(outcome).toEqual({
      status: "retried",
      retry: { status: "answered", ok: true, error: null, state: nextState },
    });
  });

  it.each([
    ["an empty link", ""],
    ["an http link", "http://example.com/join"],
    ["something that is not a link", "example dot com"],
  ])("sends nothing for %s", async (_label, link) => {
    const fetcher = fetcherReturning();

    const outcome = await saveSignupLinkAndRetry({
      businessId: "business-1",
      businessName: "Example Co",
      link,
      fetcher: fetcher as unknown as typeof fetch,
    });

    expect(outcome).toEqual({
      status: "link_rejected",
      message: "Enter your full website link, starting with https://",
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("sends nothing for a link that is still too long", async () => {
    const fetcher = fetcherReturning();

    const outcome = await saveSignupLinkAndRetry({
      businessId: "business-1",
      businessName: "Example Co",
      link: linkOf(159),
      fetcher: fetcher as unknown as typeof fetch,
    });

    expect(outcome).toEqual({ status: "link_rejected", message: NEW_TOO_LONG });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("accepts the longest link that fits", async () => {
    const fetcher = fetcherReturning(
      { ok: true, body: { success: true } },
      { ok: true, body: {} }
    );

    const outcome = await saveSignupLinkAndRetry({
      businessId: "business-1",
      businessName: "Example Co",
      link: linkOf(158),
      fetcher: fetcher as unknown as typeof fetch,
    });

    expect(outcome.status).toBe("retried");
  });

  it("never retries when the save is refused, and shows the server's reason", async () => {
    const fetcher = fetcherReturning({
      ok: false,
      body: { error: "Settings changed. Refresh and try again.", code: "x" },
    });

    const outcome = await saveSignupLinkAndRetry({
      businessId: "business-1",
      businessName: "Example Co",
      link: "https://example.com/join",
      fetcher: fetcher as unknown as typeof fetch,
    });

    expect(outcome).toEqual({
      status: "save_failed",
      message: "Settings changed. Refresh and try again.",
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("never retries when the save cannot be reached or answers without a reason", async () => {
    for (const first of [new Error("offline"), { ok: false, body: null }]) {
      const fetcher = fetcherReturning(first);

      const outcome = await saveSignupLinkAndRetry({
        businessId: "business-1",
        businessName: "Example Co",
        link: "https://example.com/join",
        fetcher: fetcher as unknown as typeof fetch,
      });

      expect(outcome).toEqual({
        status: "save_failed",
        message: "Could not save your website link right now. Please try again.",
      });
      expect(fetcher).toHaveBeenCalledTimes(1);
    }
  });

  it("reports a retry that fails again, with the returned state", async () => {
    const failedState = { businessId: "business-1" } as OnboardingState;
    const fetcher = fetcherReturning(
      { ok: true, body: { success: true } },
      { ok: false, body: { error: "Still failing", state: failedState } }
    );

    const outcome = await saveSignupLinkAndRetry({
      businessId: "business-1",
      businessName: "Example Co",
      link: "https://example.com/join",
      fetcher: fetcher as unknown as typeof fetch,
    });

    expect(outcome).toEqual({
      status: "retried",
      retry: {
        status: "answered",
        ok: false,
        error: "Still failing",
        state: failedState,
      },
    });
  });

  it("reports a saved link whose retry could not be reached", async () => {
    const fetcher = fetcherReturning(
      { ok: true, body: { success: true } },
      new Error("offline")
    );

    const outcome = await saveSignupLinkAndRetry({
      businessId: "business-1",
      businessName: "Example Co",
      link: "https://example.com/join",
      fetcher: fetcher as unknown as typeof fetch,
    });

    expect(outcome).toEqual({
      status: "retried",
      retry: { status: "unreachable" },
    });
  });
});
