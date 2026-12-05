import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  resolveBusinessEmailBrand: vi.fn(),
  sendBusinessEmail: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("./businessEmailBrand.server", () => ({
  resolveBusinessEmailBrand: mocks.resolveBusinessEmailBrand,
}));
vi.mock("./sender", () => ({ sendBusinessEmail: mocks.sendBusinessEmail }));

import { SUPPORT_EMAIL } from "@/lib/support/constants";
import {
  sendTelnyxReleaseAlertEmail,
  type TelnyxReleaseAlertInput,
} from "./telnyxReleaseAlert";

const BRAND = {
  partnerId: null,
  name: "SimplAssist",
  publicOrigin: "https://app.example.test",
  from: "SimplAssist <hello@example.test>",
  usedFallbackSender: false,
};
const BUSINESS = "10000000-0000-4000-a000-000000000001";
const OTHER = "10000000-0000-4000-a000-000000000002";
const OBSERVED = new Date("2027-03-01T12:00:00.000Z");

function input(
  overrides: Partial<TelnyxReleaseAlertInput> = {}
): TelnyxReleaseAlertInput {
  return {
    released: [],
    failures: [],
    attention: [],
    observedAt: OBSERVED,
    ...overrides,
  };
}

function sentMessage() {
  return mocks.sendBusinessEmail.mock.calls[0][0] as {
    brand: unknown;
    context: string;
    internal: boolean;
    message: { to: string[]; subject: string; text: string; html: string };
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("A2P_REVIEW_EMAIL", "Ops@Example.test, second@example.test");
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  mocks.resolveBusinessEmailBrand.mockResolvedValue(BRAND);
  mocks.sendBusinessEmail.mockResolvedValue({ data: { id: "email" }, error: null });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("number release staff alert", () => {
  it("sends nothing when there is nothing to report", async () => {
    await expect(sendTelnyxReleaseAlertEmail(input())).resolves.toBe(false);
    expect(mocks.sendBusinessEmail).not.toHaveBeenCalled();
    expect(mocks.resolveBusinessEmailBrand).not.toHaveBeenCalled();
  });

  it("sends an internal SimplAssist-branded email to the staff addresses", async () => {
    await expect(
      sendTelnyxReleaseAlertEmail(
        input({
          released: [
            {
              businessId: BUSINESS,
              resourceType: "phone_number",
              identifier: "+13175550001",
              code: "phone_number_release_accepted",
            },
          ],
        })
      )
    ).resolves.toBe(true);

    expect(mocks.resolveBusinessEmailBrand).toHaveBeenCalledExactlyOnceWith(null);
    const sent = sentMessage();
    expect(sent.brand).toBe(BRAND);
    expect(sent.internal).toBe(true);
    expect(sent.context).toBe("telnyxRelease");
    expect(sent.message.to).toEqual(["ops@example.test", "second@example.test"]);
    expect(sent.message.subject).toBe("Number release: 1 phone number released");
  });

  it("names every released resource and says it cannot be undone", async () => {
    await sendTelnyxReleaseAlertEmail(
      input({
        released: [
          {
            businessId: BUSINESS,
            resourceType: "phone_number_assignment",
            identifier: "+13175550001",
            code: "campaign_unassign_accepted",
          },
          {
            businessId: BUSINESS,
            resourceType: "phone_number",
            identifier: "+13175550001",
            code: "phone_number_release_accepted",
          },
          {
            businessId: BUSINESS,
            resourceType: "phone_number",
            identifier: "+13175550002",
            code: "phone_number_already_gone",
          },
          {
            businessId: BUSINESS,
            resourceType: "campaign",
            identifier: "CABC123",
            code: "campaign_deactivate_accepted",
          },
          {
            businessId: OTHER,
            resourceType: "messaging_profile",
            identifier: "profile-1",
            code: "messaging_profile_delete_accepted",
          },
          {
            businessId: OTHER,
            resourceType: "voice_application",
            identifier: "5550001",
            code: "voice_application_delete_accepted",
          },
        ],
      })
    );

    const { subject, text, html } = sentMessage().message;
    expect(subject).toBe("Number release: 2 phone numbers released");
    expect(text).toContain("ran at 2027-03-01T12:00:00.000Z (UTC)");
    expect(text).toContain(
      "30 days after a subscription ends and 60 days after an account deletion"
    );
    expect(text).toContain("Released at Telnyx (cannot be undone)");
    expect(text).toContain(
      `- Phone number released: +13175550001 (business ${BUSINESS}; phone_number_release_accepted)`
    );
    expect(text).toContain(
      `- Phone number released: +13175550002 (business ${BUSINESS}; phone_number_already_gone)`
    );
    expect(text).toContain("- Phone number removed from its campaign: +13175550001");
    expect(text).toContain("- Carrier campaign deactivated: CABC123");
    expect(text).toContain(`- Messaging profile deleted: profile-1 (business ${OTHER}`);
    expect(text).toContain("- Voice application deleted: 5550001");
    expect(html).toContain("<strong>Released at Telnyx (cannot be undone)</strong>");
    expect(html).toContain("<li>Phone number released: +13175550001");
  });

  it("uses a general subject when no phone number itself was released", async () => {
    await sendTelnyxReleaseAlertEmail(
      input({
        released: [
          {
            businessId: BUSINESS,
            resourceType: "campaign",
            identifier: "CABC123",
            code: "campaign_deactivate_accepted",
          },
        ],
      })
    );
    expect(sentMessage().message.subject).toBe(
      "Number release: carrier resources released"
    );
  });

  it("reports every failure, with or without a business", async () => {
    await expect(
      sendTelnyxReleaseAlertEmail(
        input({
          failures: [
            { businessId: BUSINESS, stage: "phone_number", code: "provider_outcome_unknown" },
            { businessId: null, stage: "claim", code: "claim_unavailable" },
          ],
        })
      )
    ).resolves.toBe(true);

    const { subject, text } = sentMessage().message;
    expect(subject).toBe("Number release: 2 steps failed");
    expect(text).toContain("Steps that did not finish");
    expect(text).toContain(
      `- phone_number: provider_outcome_unknown (a call was sent to Telnyx and the answer never arrived; it is checked again before anything is re-sent) (business ${BUSINESS})`
    );
    // No business id: the line ends right after the code.
    expect(text.endsWith("- claim: claim_unavailable")).toBe(true);
    expect(text).not.toContain("Released at Telnyx");
  });

  it("lists businesses that need a person to decide and points at the guide", async () => {
    await sendTelnyxReleaseAlertEmail(
      input({
        attention: [
          {
            businessId: BUSINESS,
            reasonType: "subscription_ended",
            outcome: "phone_number_ownership_unverified",
          },
          {
            businessId: OTHER,
            reasonType: "account_deletion",
            outcome: "shared_registration",
          },
        ],
      })
    );

    const { subject, text } = sentMessage().message;
    expect(subject).toBe("Number release: 2 businesses need a decision");
    expect(text).toContain("docs/telnyx-number-release.md");
    expect(text).toContain(
      `- Business ${BUSINESS} (subscription ended): phone_number_ownership_unverified`
    );
    expect(text).toContain(
      `- Business ${OTHER} (account deleted): shared_registration`
    );
  });

  it("says in plain words what the codes staff must act on mean", async () => {
    await sendTelnyxReleaseAlertEmail(
      input({
        failures: [
          {
            businessId: BUSINESS,
            stage: "phone_number",
            code: "provider_resource_missing",
          },
          {
            businessId: BUSINESS,
            stage: "release",
            code: "gave_up_waiting_deletion_billing_not_closed",
          },
          { businessId: null, stage: "claim", code: "claim_unavailable" },
        ],
        attention: [
          {
            businessId: OTHER,
            reasonType: "account_deletion",
            outcome: "deletion_not_verified_number_kept",
          },
          {
            businessId: OTHER,
            reasonType: "subscription_ended",
            outcome: "partner_managed",
          },
        ],
      })
    );
    const { text, html } = sentMessage().message;
    expect(text).toContain(
      "phone_number: provider_resource_missing (Telnyx says this does not exist although nothing was ever sent for it; nothing was marked released"
    );
    expect(text).toContain(
      "release: gave_up_waiting_deletion_billing_not_closed (this step waited two days or more"
    );
    expect(text).toContain(
      `Business ${OTHER} (account deleted): deletion_not_verified_number_kept (this deleted account was never cleared for release, so its number is still held and billed at Telnyx`
    );
    // Codes without a note are shown as they are.
    expect(text).toContain("- claim: claim_unavailable\n");
    expect(text).toContain(`Business ${OTHER} (subscription ended): partner_managed`);
    expect(text).not.toContain("partner_managed (");
    expect(html).toContain("still held and billed at Telnyx");
  });

  it("combines all three parts in one subject", async () => {
    await sendTelnyxReleaseAlertEmail(
      input({
        released: [
          {
            businessId: BUSINESS,
            resourceType: "phone_number",
            identifier: "+13175550001",
            code: "phone_number_release_accepted",
          },
        ],
        failures: [{ businessId: null, stage: "claim", code: "claim_unavailable" }],
        attention: [
          { businessId: OTHER, reasonType: "subscription_ended", outcome: "partner_managed" },
        ],
      })
    );
    expect(sentMessage().message.subject).toBe(
      "Number release: 1 phone number released, 1 step failed, 1 business needs a decision"
    );
  });

  it("escapes anything unexpected in the HTML body", async () => {
    await sendTelnyxReleaseAlertEmail(
      input({
        failures: [
          { businessId: null, stage: "<script>", code: "a&b" },
        ],
      })
    );
    const { html } = sentMessage().message;
    expect(html).toContain("&lt;script&gt;: a&amp;b");
    expect(html).not.toContain("<script>");
  });

  it("never includes a business name, only its id", async () => {
    await sendTelnyxReleaseAlertEmail(
      input({
        attention: [
          { businessId: BUSINESS, reasonType: "subscription_ended", outcome: "partner_managed" },
        ],
      })
    );
    // The alert is built only from ids, codes and phone numbers; the brand
    // lookup is for the sender, never for a customer business.
    expect(mocks.resolveBusinessEmailBrand).toHaveBeenCalledExactlyOnceWith(null);
  });

  it("falls back to the built-in support address when the variables are empty", async () => {
    vi.stubEnv("A2P_REVIEW_EMAIL", "");
    vi.stubEnv("SUPPORT_EMAIL", " , ");
    await expect(
      sendTelnyxReleaseAlertEmail(
        input({ failures: [{ businessId: null, stage: "claim", code: "x" }] })
      )
    ).resolves.toBe(true);
    expect(sentMessage().message.to).toEqual([SUPPORT_EMAIL.toLowerCase()]);
  });

  it.each([
    ["the brand lookup", () => mocks.resolveBusinessEmailBrand.mockRejectedValue(new Error("db down"))],
    ["the email provider", () => mocks.sendBusinessEmail.mockRejectedValue(new Error("provider down"))],
  ])("reports false and never throws when %s fails", async (_label, breakIt) => {
    breakIt();
    await expect(
      sendTelnyxReleaseAlertEmail(
        input({ failures: [{ businessId: null, stage: "claim", code: "x" }] })
      )
    ).resolves.toBe(false);
  });
});
