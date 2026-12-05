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
import { sendVoiceLinesFullAlertEmail } from "./voiceLinesFullAlert";

const BRAND = {
  partnerId: null,
  name: "SimplAssist",
  publicOrigin: "https://app.example.test",
  from: "SimplAssist <hello@example.test>",
  usedFallbackSender: false,
};
const INPUT = {
  activeCalls: 4,
  lineLimit: 4,
  observedAt: new Date("2026-12-04T15:00:00.000Z"),
};

function sentMessage() {
  return mocks.sendBusinessEmail.mock.calls[0][0] as {
    brand: unknown;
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

describe("voice lines full staff alert", () => {
  it("sends an internal SimplAssist-branded email to the staff addresses", async () => {
    await expect(sendVoiceLinesFullAlertEmail(INPUT)).resolves.toBe(true);

    // No customer business is involved, so the default brand is used.
    expect(mocks.resolveBusinessEmailBrand).toHaveBeenCalledExactlyOnceWith(null);
    const sent = sentMessage();
    expect(sent.brand).toBe(BRAND);
    expect(sent.internal).toBe(true);
    expect(sent.message.to).toEqual(["ops@example.test", "second@example.test"]);
    expect(sent.message.subject).toBe("All AI phone lines were busy");
  });

  it("says how many lines, when, and what happened to the caller", async () => {
    await sendVoiceLinesFullAlertEmail(INPUT);

    const { text, html } = sentMessage().message;
    expect(text).toContain("All 4 AI phone lines were in use at 2026-12-04T15:00:00.000Z (UTC)");
    // Worded as a possibility: the check cannot prove the caller was turned away.
    expect(text).toContain("That caller may not have reached the AI assistant");
    expect(text).toContain("missed-call follow-up");
    expect(text).toContain("not an exact count");
    expect(text).toContain("at most once an hour");
    expect(text).toContain("Lines in use when checked: 4 of 4.");
    expect(html).toContain("<p>All 4 AI phone lines were in use");
  });

  it("uses the support inbox variable when the staff address is unset or empty", async () => {
    vi.stubEnv("A2P_REVIEW_EMAIL", "");
    vi.stubEnv("SUPPORT_EMAIL", "Help@Example.test");

    await sendVoiceLinesFullAlertEmail(INPUT);

    expect(sentMessage().message.to).toEqual(["help@example.test"]);
  });

  it("falls back to the built-in support address when both variables are empty", async () => {
    // An empty variable must never silence the alert.
    vi.stubEnv("A2P_REVIEW_EMAIL", "");
    vi.stubEnv("SUPPORT_EMAIL", "");

    await expect(sendVoiceLinesFullAlertEmail(INPUT)).resolves.toBe(true);

    expect(sentMessage().message.to).toEqual([SUPPORT_EMAIL.toLowerCase()]);
  });

  it("falls back to the next address when a variable holds only separators or spaces", async () => {
    // A mistyped variable must not silence the alert any more than an empty one.
    vi.stubEnv("A2P_REVIEW_EMAIL", " , ");
    vi.stubEnv("SUPPORT_EMAIL", "  ");

    await expect(sendVoiceLinesFullAlertEmail(INPUT)).resolves.toBe(true);
    expect(sentMessage().message.to).toEqual([SUPPORT_EMAIL.toLowerCase()]);
  });

  it.each([
    ["the brand lookup", () => mocks.resolveBusinessEmailBrand.mockRejectedValue(new Error("db down"))],
    ["the email provider", () => mocks.sendBusinessEmail.mockRejectedValue(new Error("provider down"))],
  ])("reports false and never throws when %s fails", async (_label, breakIt) => {
    breakIt();
    await expect(sendVoiceLinesFullAlertEmail(INPUT)).resolves.toBe(false);
  });
});
