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
  sendChargeDisputeAlertEmail,
  type ChargeDisputeAlertInput,
} from "./chargeDisputeAlert";

const BUSINESS_ID = "10000000-0000-4000-a000-000000000042";
const BRAND = {
  partnerId: null,
  name: "SimplAssist",
  publicOrigin: "https://app.example.test",
  from: "SimplAssist <hello@example.test>",
  usedFallbackSender: false,
};
const INPUT: ChargeDisputeAlertInput = {
  disputeId: "dp_1TestDispute",
  amountCents: 6500,
  currency: "usd",
  reason: "fraudulent",
  respondBy: new Date("2026-12-18T23:59:59.000Z"),
  livemode: true,
  businessId: BUSINESS_ID,
  businessName: "Acme Plumbing",
};

function sentMessage() {
  return mocks.sendBusinessEmail.mock.calls[0][0] as {
    brand: unknown;
    internal: boolean;
    context: string;
    message: { to: string[]; subject: string; text: string; html: string };
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.test");
  vi.stubEnv("A2P_REVIEW_EMAIL", "Ops@Example.test");
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  mocks.resolveBusinessEmailBrand.mockResolvedValue(BRAND);
  mocks.sendBusinessEmail.mockResolvedValue({ data: { id: "email" }, error: null });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("charge dispute staff alert", () => {
  it("sends an internal email to staff naming the account, amount, reason and deadline", async () => {
    await expect(sendChargeDisputeAlertEmail(INPUT)).resolves.toBe(true);

    // Our own sender, never the account's brand.
    expect(mocks.resolveBusinessEmailBrand).toHaveBeenCalledExactlyOnceWith(null);
    const sent = sentMessage();
    expect(sent.brand).toBe(BRAND);
    expect(sent.internal).toBe(true);
    expect(sent.context).toBe("chargeDispute");
    expect(sent.message.to).toEqual(["ops@example.test"]);
    expect(sent.message.subject).toBe("Payment dispute opened: Acme Plumbing");

    const { text } = sent.message;
    expect(text).toContain(
      "opened a dispute (a chargeback) on a payment of $65.00 from Acme Plumbing.",
    );
    expect(text).toContain(
      "Reason from the bank: the cardholder says they did not make this payment.",
    );
    expect(text).toContain("Stripe needs your reply by December 18, 2026 (UTC).");
    expect(text).toContain("https://dashboard.stripe.com/disputes/dp_1TestDispute");
    expect(text).toContain(`Account: https://app.example.test/admin/${BUSINESS_ID}`);
    expect(text).toContain("Dispute ID: dp_1TestDispute");
  });

  it("says plainly that nothing was changed on the account", async () => {
    await sendChargeDisputeAlertEmail(INPUT);

    expect(sentMessage().message.text).toContain(
      "Nothing has been changed on the account. It is still active, and pausing or canceling it is your call.",
    );
  });

  it("still alerts, with the dispute ID, when the payment could not be matched to an account", async () => {
    await sendChargeDisputeAlertEmail({
      ...INPUT,
      businessId: null,
      businessName: null,
    });

    expect(mocks.resolveBusinessEmailBrand).toHaveBeenCalledExactlyOnceWith(null);
    const { subject, text } = sentMessage().message;
    expect(subject).toBe("Payment dispute opened");
    expect(text).toContain("We could not match it to an account automatically");
    expect(text).toContain("Dispute ID: dp_1TestDispute");
    expect(text).not.toContain("Account: ");
  });

  it("links to the test dashboard and labels a test-mode dispute", async () => {
    await sendChargeDisputeAlertEmail({ ...INPUT, livemode: false });

    const { text } = sentMessage().message;
    expect(text).toContain(
      "https://dashboard.stripe.com/test/disputes/dp_1TestDispute",
    );
    expect(text).toContain("Dispute ID: dp_1TestDispute (test mode)");
  });

  it("copes with a missing deadline and an unknown or missing reason", async () => {
    await sendChargeDisputeAlertEmail({
      ...INPUT,
      respondBy: null,
      reason: "some_new_category",
    });
    expect(sentMessage().message.text).toContain(
      "Check the reply deadline in Stripe.",
    );
    expect(sentMessage().message.text).toContain(
      "Reason from the bank: some new category.",
    );

    mocks.sendBusinessEmail.mockClear();
    await sendChargeDisputeAlertEmail({ ...INPUT, reason: null });
    expect(sentMessage().message.text).toContain(
      "Reason from the bank: no specific reason was given.",
    );
  });

  it("never prints free text or markup from an unexpected reason or id", async () => {
    await sendChargeDisputeAlertEmail({
      ...INPUT,
      reason: "<script>alert(1)</script> card 4242424242424242",
      disputeId: "dp_1/../../evil?x=<b>",
      businessName: "Acme <Plumbing> & Sons",
    });

    const { text, html } = sentMessage().message;
    expect(text).not.toContain("4242424242424242");
    expect(text).not.toContain("<script>");
    expect(text).not.toContain("dashboard.stripe.com");
    expect(text).toContain("Dispute ID: not available");
    expect(html).toContain("Acme &lt;Plumbing&gt; &amp; Sons");
    expect(html).not.toContain("<Plumbing>");
  });

  it("falls back to the support inbox when the staff variables are empty", async () => {
    vi.stubEnv("A2P_REVIEW_EMAIL", "");
    vi.stubEnv("SUPPORT_EMAIL", "");

    await expect(sendChargeDisputeAlertEmail(INPUT)).resolves.toBe(true);
    expect(sentMessage().message.to).toEqual([SUPPORT_EMAIL.toLowerCase()]);
  });

  it("still reaches staff when the account's own email brand cannot be resolved", async () => {
    // What the real lookup does for an account whose partner is inactive or
    // disconnected. Staff mail must not depend on it.
    mocks.resolveBusinessEmailBrand.mockImplementation(
      async (businessId: string | null) => {
        if (businessId !== null) throw new Error("partner_unavailable");
        return BRAND;
      },
    );

    await expect(sendChargeDisputeAlertEmail(INPUT)).resolves.toBe(true);

    const sent = sentMessage();
    expect(sent.brand).toBe(BRAND);
    expect(sent.message.subject).toBe("Payment dispute opened: Acme Plumbing");
    expect(sent.message.text).toContain(`/admin/${BUSINESS_ID}`);
  });

  it.each([
    ["the brand lookup", () => mocks.resolveBusinessEmailBrand.mockRejectedValue(new Error("db down"))],
    ["the email provider", () => mocks.sendBusinessEmail.mockRejectedValue(new Error("provider down"))],
  ])("reports false and never throws when %s fails", async (_label, breakIt) => {
    breakIt();

    await expect(sendChargeDisputeAlertEmail(INPUT)).resolves.toBe(false);
    expect(console.error).toHaveBeenCalledWith(
      "[email:chargeDispute] send failed",
      "Error",
    );
  });
});
