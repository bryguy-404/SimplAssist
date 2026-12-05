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

import { sendBrandStatusUnrecognizedAlertEmail } from "./brandStatusUnrecognizedAlert";

const BUSINESS_ID = "00000000-0000-4000-8000-000000000481";
const BRAND_ID = "4b20019d-e93e-4000-8000-000000000481";
const BRAND = {
  partnerId: null,
  name: "SimplAssist",
  publicOrigin: "https://app.example.test",
  from: "SimplAssist <hello@example.test>",
  usedFallbackSender: false,
};
const INPUT = {
  businessId: BUSINESS_ID,
  brandId: BRAND_ID,
  statusShape: "identityStatus=UNVERIFIED status=OK",
};

let selectedColumns: string[];

function businessRow(row: { name: string | null; brand_status: string | null } | null) {
  mocks.from.mockImplementation(() => {
    const chain: Record<string, unknown> = {};
    chain.select = vi.fn((columns: string) => {
      selectedColumns.push(columns);
      return chain;
    });
    chain.eq = vi.fn(() => chain);
    chain.maybeSingle = vi.fn(async () => ({ data: row, error: null }));
    return chain;
  });
}

function sentMessage() {
  return mocks.sendBusinessEmail.mock.calls[0][0] as {
    internal: boolean;
    context: string;
    message: { to: string[]; subject: string; text: string; html: string };
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  selectedColumns = [];
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.test");
  vi.stubEnv("A2P_REVIEW_EMAIL", "Ops@Example.test, second@example.test");
  mocks.resolveBusinessEmailBrand.mockResolvedValue(BRAND);
  mocks.sendBusinessEmail.mockResolvedValue({ data: { id: "email" }, error: null });
  businessRow({ name: "Ruiz & Sons <Plumbing>", brand_status: "pending" });
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("sendBrandStatusUnrecognizedAlertEmail", () => {
  it("sends staff one internal email that says what was seen and what to do", async () => {
    await expect(sendBrandStatusUnrecognizedAlertEmail(INPUT)).resolves.toBe(true);

    const sent = sentMessage();
    expect(sent.internal).toBe(true);
    expect(sent.context).toBe("brandStatusUnrecognized");
    expect(sent.message.to).toEqual(["ops@example.test", "second@example.test"]);
    expect(sent.message.subject).toBe(
      "Unrecognised business verification status: Ruiz & Sons <Plumbing>"
    );
    expect(sent.message.text).toContain("identityStatus=UNVERIFIED status=OK");
    expect(sent.message.text).toContain("currently shows: pending");
    expect(sent.message.text).toContain("look at this brand in Telnyx");
    expect(sent.message.text).toContain("once for this brand and this status");
    expect(sent.message.text).toContain(
      `Account: https://app.example.test/admin/${BUSINESS_ID}`
    );
    expect(sent.message.text).toContain(`Business ID: ${BUSINESS_ID}`);
    expect(sent.message.text).toContain(`Telnyx brand ID: ${BRAND_ID}`);
  });

  it("escapes the business name in the HTML body", async () => {
    await sendBrandStatusUnrecognizedAlertEmail(INPUT);

    const { html } = sentMessage().message;
    expect(html).toContain("Ruiz &amp; Sons &lt;Plumbing&gt;");
    expect(html).not.toContain("<Plumbing>");
  });

  it("reads only the business name and its verification status", async () => {
    await sendBrandStatusUnrecognizedAlertEmail(INPUT);

    expect(selectedColumns).toEqual(["name, brand_status"]);
    const { text } = sentMessage().message;
    expect(text).not.toMatch(/@(?!example\.test)/);
  });

  it("still sends when the business row cannot be read", async () => {
    businessRow(null);

    await expect(sendBrandStatusUnrecognizedAlertEmail(INPUT)).resolves.toBe(true);

    const sent = sentMessage();
    expect(sent.message.subject).toBe(
      "Unrecognised business verification status: a business"
    );
    expect(sent.message.text).toContain("currently shows: not set");
  });

  it.each([
    ["empty", ""],
    ["blank", " , "],
  ])(
    "falls back to the support address when the review address is %s",
    async (_label, configured) => {
      vi.stubEnv("A2P_REVIEW_EMAIL", configured);
      vi.stubEnv("SUPPORT_EMAIL", "");

      await expect(
        sendBrandStatusUnrecognizedAlertEmail(INPUT)
      ).resolves.toBe(true);

      expect(sentMessage().message.to).toEqual(["support@simplassist.com"]);
    }
  );

  it("reports false instead of throwing when delivery fails", async () => {
    mocks.sendBusinessEmail.mockRejectedValue(new Error("provider down"));

    await expect(sendBrandStatusUnrecognizedAlertEmail(INPUT)).resolves.toBe(false);
  });
});
