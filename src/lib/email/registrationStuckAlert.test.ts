import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  from: vi.fn(),
  resolveBusinessEmailBrand: vi.fn(),
  sendBusinessEmail: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({
  supabaseAdmin: { from: mocks.from },
}));
vi.mock("./businessEmailBrand.server", () => ({
  resolveBusinessEmailBrand: mocks.resolveBusinessEmailBrand,
}));
vi.mock("./sender", () => ({ sendBusinessEmail: mocks.sendBusinessEmail }));

import { sendRegistrationStuckAlertEmail } from "./registrationStuckAlert";

const BUSINESS_ID = "00000000-0000-4000-8000-000000000391";
const INTENT_ID = "10000000-0000-4000-8000-000000000391";
const BRAND = {
  partnerId: null,
  name: "SimplAssist",
  publicOrigin: "https://app.example.test",
  from: "SimplAssist <hello@example.test>",
  usedFallbackSender: false,
};

function businessNamed(name: string | null) {
  mocks.from.mockImplementation(() => {
    const chain: Record<string, unknown> = {};
    chain.select = vi.fn(() => chain);
    chain.eq = vi.fn(() => chain);
    chain.maybeSingle = vi.fn(async () => ({ data: { name }, error: null }));
    return chain;
  });
}

function sentMessage() {
  return mocks.sendBusinessEmail.mock.calls[0][0] as {
    internal: boolean;
    message: { to: string[]; subject: string; text: string; html: string };
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.test");
  vi.stubEnv("A2P_REVIEW_EMAIL", "Ops@Example.test, second@example.test");
  mocks.resolveBusinessEmailBrand.mockResolvedValue(BRAND);
  mocks.sendBusinessEmail.mockResolvedValue({ data: { id: "email" }, error: null });
  businessNamed("Ruiz & Sons <Plumbing>");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("sendRegistrationStuckAlertEmail", () => {
  it("tells staff when a self-clearing block lifts and that the customer must retry", async () => {
    await expect(
      sendRegistrationStuckAlertEmail({
        kind: "blocked",
        businessId: BUSINESS_ID,
        resourceLabel: "messaging profile",
        intentId: INTENT_ID,
        clearsInMinutes: 12,
      })
    ).resolves.toBe(true);

    const sent = sentMessage();
    expect(sent.internal).toBe(true);
    expect(sent.message.to).toEqual(["ops@example.test", "second@example.test"]);
    expect(sent.message.subject).toBe(
      "Texting setup is stuck: Ruiz & Sons <Plumbing>"
    );
    expect(sent.message.text).toContain("clears by itself in about 12 minutes");
    expect(sent.message.text).toContain("press Retry");
    expect(sent.message.text).toContain(
      `Account: https://app.example.test/admin/${BUSINESS_ID}`
    );
    expect(sent.message.text).toContain(`Attempt reference: ${INTENT_ID}`);
    // The business name is customer-supplied and must not become markup.
    expect(sent.message.html).toContain("Ruiz &amp; Sons &lt;Plumbing&gt;");
    expect(sent.message.html).not.toContain("<Plumbing>");
  });

  it("says a block that never clears needs a person to check Telnyx", async () => {
    await sendRegistrationStuckAlertEmail({
      kind: "blocked",
      businessId: BUSINESS_ID,
      resourceLabel: "phone number order",
      intentId: INTENT_ID,
      clearsInMinutes: null,
    });

    const { text } = sentMessage().message;
    expect(text).toContain("does not clear by itself");
    expect(text).not.toContain("clears by itself in about");
  });

  it("reports a refusal with Telnyx's reason and a distinct subject", async () => {
    await sendRegistrationStuckAlertEmail({
      kind: "rejected",
      businessId: BUSINESS_ID,
      resourceLabel: "voice application",
      intentId: INTENT_ID,
      reason: "HTTP 401: Authentication failed",
    });

    const sent = sentMessage();
    expect(sent.message.subject).toBe(
      "Texting setup refused by Telnyx: Ruiz & Sons <Plumbing>"
    );
    expect(sent.message.text).toContain(
      "Telnyx refused the request to create the voice application: HTTP 401: Authentication failed"
    );
    expect(sent.message.text).toContain("nothing was charged");
  });

  it("returns false instead of throwing when the email cannot be sent", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.sendBusinessEmail.mockRejectedValue(new Error("mail down"));

    await expect(
      sendRegistrationStuckAlertEmail({
        kind: "blocked",
        businessId: BUSINESS_ID,
        resourceLabel: "messaging profile",
        intentId: INTENT_ID,
        clearsInMinutes: 0,
      })
    ).resolves.toBe(false);
  });

  it.each([
    ["blank", " , "],
    ["empty", ""],
  ])(
    "falls back to the support inbox when the configured recipient is %s, instead of going silent",
    async (_label, configured) => {
      vi.stubEnv("A2P_REVIEW_EMAIL", configured);
      vi.stubEnv("SUPPORT_EMAIL", "");

      await expect(
        sendRegistrationStuckAlertEmail({
          kind: "blocked",
          businessId: BUSINESS_ID,
          resourceLabel: "messaging profile",
          intentId: INTENT_ID,
          clearsInMinutes: 3,
        })
      ).resolves.toBe(true);
      expect(sentMessage().message.to).toEqual(["support@simplassist.com"]);
    }
  );
});
