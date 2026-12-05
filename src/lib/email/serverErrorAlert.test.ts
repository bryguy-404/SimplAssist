import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ send: vi.fn(), brand: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("./sender", () => ({ sendBusinessEmail: mocks.send }));
vi.mock("./businessEmailBrand.server", () => ({ resolveBusinessEmailBrand: mocks.brand }));

import type { ErrorAlert } from "@/lib/monitoring/errorAlerts";
import { SUPPORT_EMAIL } from "@/lib/support/constants";
import { sendServerErrorAlertEmail, serverErrorAlertLines } from "./serverErrorAlert";

const alert = (overrides: Partial<ErrorAlert> = {}): ErrorAlert => ({
  source: "stripe-webhook", kind: "thrown", route: "/api/stripe/webhook", method: "POST", status: null,
  digest: "1234567890", errorName: "TypeError", message: "Cannot text [number]",
  observedAt: new Date("2026-12-04T15:00:00.000Z"), occurrences: 1, droppedByCap: 0, ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.brand.mockResolvedValue({ partnerId: null, from: "SimplAssist <no-reply@simplassist.com>" });
  mocks.send.mockResolvedValue({});
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("server error alert email", () => {
  it("sends an internal email to the support inbox by default", async () => {
    vi.stubEnv("SERVER_ERROR_ALERT_EMAIL", "");
    vi.stubEnv("A2P_REVIEW_EMAIL", "");
    vi.stubEnv("SUPPORT_EMAIL", "");
    expect(await sendServerErrorAlertEmail(alert())).toBe(true);
    const input = mocks.send.mock.calls[0][0];
    expect(input.internal).toBe(true);
    expect(input.message.to).toEqual([SUPPORT_EMAIL.toLowerCase()]);
    expect(input.message.subject).toBe("SimplAssist error: stripe-webhook");
    expect(input.message.text).toContain("Where: stripe-webhook (POST /api/stripe/webhook)");
    expect(input.message.text).toContain("2026-12-04T15:00:00.000Z");
  });

  it("is not silenced by a dedicated list that holds no address", async () => {
    vi.stubEnv("SERVER_ERROR_ALERT_EMAIL", " , ");
    vi.stubEnv("A2P_REVIEW_EMAIL", "");
    vi.stubEnv("SUPPORT_EMAIL", "");
    await sendServerErrorAlertEmail(alert());
    expect(mocks.send.mock.calls[0][0].message.to).toEqual([SUPPORT_EMAIL.toLowerCase()]);
  });

  it("prefers a dedicated recipient list when one is configured", async () => {
    vi.stubEnv("SERVER_ERROR_ALERT_EMAIL", " Ops@Example.com , second@example.com ");
    await sendServerErrorAlertEmail(alert());
    expect(mocks.send.mock.calls[0][0].message.to).toEqual(["ops@example.com", "second@example.com"]);
  });

  it("mentions repeats and held-back alerts only when there are any", () => {
    expect(serverErrorAlertLines(alert()).join("\n")).not.toMatch(/Times seen|held back/);
    const text = serverErrorAlertLines(alert({ occurrences: 12, droppedByCap: 3, kind: "response", status: 503 })).join("\n");
    expect(text).toContain("Times seen since the last alert about this: 12");
    expect(text).toContain("3 alert(s) about other problems were held back");
    expect(text).toContain("Status returned: 503");
  });

  it("escapes HTML in the details", async () => {
    await sendServerErrorAlertEmail(alert({ message: "<script>alert(1)</script>" }));
    expect(mocks.send.mock.calls[0][0].message.html).not.toContain("<script>");
  });

  it("reports false instead of throwing when the send fails", async () => {
    mocks.send.mockRejectedValue(new Error("provider down"));
    expect(await sendServerErrorAlertEmail(alert())).toBe(false);
  });
});
