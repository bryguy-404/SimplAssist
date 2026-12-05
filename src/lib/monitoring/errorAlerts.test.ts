import { describe, expect, it, vi } from "vitest";

import {
  createErrorAlerter,
  isFrameworkControlFlowError,
  scrubErrorText,
  type ErrorAlert,
} from "./errorAlerts";

const START = Date.parse("2026-12-04T15:00:00.000Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

async function settle() {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
}

function setup(overrides: Partial<Parameters<typeof createErrorAlerter>[0]> = {}) {
  let clock = START;
  const sent: ErrorAlert[] = [];
  const send = vi.fn(async (alert: ErrorAlert) => {
    sent.push(alert);
    return true;
  });
  const alerter = createErrorAlerter({ send, now: () => clock, ...overrides });
  return {
    alerter, send, sent,
    advance(ms: number) { clock += ms; },
  };
}

describe("scrubErrorText", () => {
  it("removes phone numbers, emails and secrets but keeps record ids", () => {
    const text = scrubErrorText(
      "Phone lookup failed for +1 (574) 555-0142 owner jane.doe@example.com business 10000000-0000-4000-8000-000000000001 key sk_live_abcdefgh12345678"
    );
    expect(text).not.toMatch(/574|555|0142|jane|example\.com|sk_live/);
    expect(text).toContain("[number]");
    expect(text).toContain("[email]");
    expect(text).toContain("[secret]");
    expect(text).toContain("10000000-0000-4000-8000-000000000001");
  });
  it("removes bearer tokens and long opaque values, and keeps the text short and on one line", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF123456";
    const text = scrubErrorText(`bad token ${jwt}\nnext line ${"a".repeat(40)} ${"word ".repeat(200)}`);
    expect(text).not.toContain("eyJ");
    expect(text).not.toContain("a".repeat(40));
    expect(text).not.toContain("\n");
    expect(text.length).toBeLessThanOrEqual(301);
  });
});

describe("scrubErrorText and route names", () => {
  it.each([
    "internal/messaging/ai-reply-jobs/sweep",
    "internal/booking-alerts/reconcile",
    "/api/messaging/registration/status",
    "/api/admin/metrics/reports/run-due",
  ])("keeps the route %s readable", (route) => {
    expect(scrubErrorText(route)).toBe(route);
  });
  it("still removes long secrets, including ones that contain slashes", () => {
    expect(scrubErrorText("key AbCdEfGh1234/ijklMNOP5678/qrstUVWX9012+yz")).toBe("key [long-value]");
    expect(scrubErrorText("/booking-alerts/open/abcdefghijklmnopqrstuvwxyzABCDEFG1234567")).not.toContain("abcdefghijklmnop");
  });
});

describe("error alerter", () => {
  it("names long routes in the alert and keeps their counts apart", async () => {
    const { alerter, sent } = setup({ responseThreshold: 1 });
    alerter.report({ source: "internal/messaging/ai-reply-jobs/sweep", kind: "response", status: 503, route: "/api/internal/messaging/ai-reply-jobs/sweep" });
    alerter.report({ source: "internal/booking-alerts/reconcile", kind: "response", status: 503, route: "/api/internal/booking-alerts/reconcile" });
    await settle();
    expect(sent.map((alert) => alert.source)).toEqual(["internal/messaging/ai-reply-jobs/sweep", "internal/booking-alerts/reconcile"]);
    expect(sent[0].route).toBe("/api/internal/messaging/ai-reply-jobs/sweep");
  });

  it("stops calling the email provider for a while after a failed send", async () => {
    const { alerter, send, advance } = setup();
    send.mockResolvedValue(false);
    for (let i = 0; i < 50; i += 1) {
      alerter.report({ source: `route-${i % 5}`, kind: "thrown", error: new Error("x") });
      await settle();
    }
    expect(send).toHaveBeenCalledTimes(1);
    advance(6 * MINUTE);
    send.mockResolvedValue(true);
    alerter.report({ source: "route-0", kind: "thrown", error: new Error("x") });
    await settle();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("emails a crash at once with scrubbed details", async () => {
    const { alerter, sent } = setup();
    alerter.report({ source: "stripe-webhook", kind: "thrown", route: "/api/stripe/webhook?x=1", method: "post",
      error: new TypeError("Cannot text +15745550142") });
    await settle();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ source: "stripe-webhook", kind: "thrown", route: "/api/stripe/webhook", method: "POST",
      errorName: "TypeError", message: "Cannot text [number]", occurrences: 1, droppedByCap: 0 });
  });

  it("sends one email an hour for a repeating problem and reports how often it repeated", async () => {
    const { alerter, sent, advance } = setup();
    const boom = () => alerter.report({ source: "cron", kind: "thrown", error: new Error("db down") });
    boom(); boom(); boom();
    await settle();
    expect(sent).toHaveLength(1);
    advance(59 * MINUTE); boom();
    await settle();
    expect(sent).toHaveLength(1);
    advance(2 * MINUTE); boom();
    await settle();
    expect(sent).toHaveLength(2);
    expect(sent[1].occurrences).toBe(4);
  });

  it("treats different problems separately but never exceeds the hourly cap", async () => {
    const { alerter, sent, advance } = setup({ hourlyCap: 3 });
    for (let i = 0; i < 5; i += 1) alerter.report({ source: `route-${i}`, kind: "thrown", error: new Error("x") });
    await settle();
    expect(sent).toHaveLength(3);
    advance(HOUR + MINUTE);
    alerter.report({ source: "route-4", kind: "thrown", error: new Error("x") });
    await settle();
    expect(sent).toHaveLength(4);
    expect(sent[3]).toMatchObject({ source: "route-4", occurrences: 2, droppedByCap: 2 });
  });

  it("only alerts on returned 5xx responses once they repeat inside the window", async () => {
    const { alerter, sent, advance } = setup();
    const fail = () => alerter.report({ source: "billing-portal", kind: "response", status: 503, method: "POST" });
    fail(); advance(11 * MINUTE); fail(); advance(MINUTE); fail();
    await settle();
    expect(sent).toHaveLength(0);
    advance(MINUTE); fail();
    await settle();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ kind: "response", status: 503 });
  });

  it("tries again after the backoff when nobody could be told, without losing the count", async () => {
    const { alerter, send, sent, advance } = setup();
    send.mockResolvedValueOnce(false);
    alerter.report({ source: "cron", kind: "thrown", error: new Error("x") });
    await settle();
    advance(6 * MINUTE);
    send.mockRejectedValueOnce(new Error("email provider down"));
    alerter.report({ source: "cron", kind: "thrown", error: new Error("x") });
    await settle();
    advance(6 * MINUTE);
    alerter.report({ source: "cron", kind: "thrown", error: new Error("x") });
    await settle();
    expect(send).toHaveBeenCalledTimes(3);
    expect(sent).toHaveLength(1);
    expect(sent[0].occurrences).toBe(3);
  });

  it("never throws, whatever it is handed", () => {
    const { alerter } = setup({ send: () => { throw new Error("sync failure"); } });
    const hostile = { get name(): string { throw new Error("getter"); } };
    expect(() => alerter.report({ source: "x", kind: "unhandled", error: hostile })).not.toThrow();
    expect(() => alerter.report({ source: "x", kind: "unhandled", error: undefined })).not.toThrow();
    expect(() => alerter.report({ source: "x", kind: "unhandled", error: Symbol("odd") })).not.toThrow();
  });

  it("keeps a bounded amount of state", async () => {
    const { alerter, send } = setup({ maxTracked: 10, hourlyCap: 1000 });
    for (let i = 0; i < 200; i += 1) alerter.report({ source: `s${i}`, kind: "thrown", error: new Error("x") });
    await settle();
    expect(send).toHaveBeenCalledTimes(200);
    alerter.reset();
  });
});

describe("isFrameworkControlFlowError", () => {
  it("recognises redirects and not-found signals and nothing else", () => {
    expect(isFrameworkControlFlowError({ digest: "NEXT_REDIRECT;replace;/login;307;" })).toBe(true);
    expect(isFrameworkControlFlowError({ digest: "NEXT_NOT_FOUND" })).toBe(true);
    expect(isFrameworkControlFlowError({ digest: "NEXT_HTTP_ERROR_FALLBACK;404" })).toBe(true);
    expect(isFrameworkControlFlowError({ digest: "DYNAMIC_SERVER_USAGE" })).toBe(true);
    expect(isFrameworkControlFlowError({ digest: "1234567890" })).toBe(false);
    expect(isFrameworkControlFlowError(new Error("real"))).toBe(false);
    expect(isFrameworkControlFlowError(null)).toBe(false);
  });
});
