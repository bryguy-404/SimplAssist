import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ send: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/email/serverErrorAlert", () => ({ sendServerErrorAlertEmail: mocks.send }));

import {
  reportClientPageError,
  reportServerError,
  reportServerErrorResponse,
  resetServerErrorAlertsForTests,
} from "./serverErrors.server";
import { withErrorReporting } from "./withErrorReporting";

async function settle() {
  // The email module is loaded lazily, which takes a few turns of the loop.
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("NODE_ENV", "production");
  resetServerErrorAlertsForTests();
  mocks.send.mockResolvedValue(true);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("reportServerError", () => {
  it("emails staff about an unexpected error in production", async () => {
    reportServerError(new Error("boom"), { source: "unit" });
    await settle();
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.send.mock.calls[0][0]).toMatchObject({ source: "unit", kind: "thrown", message: "boom" });
  });

  it("stays silent outside production and when switched off", async () => {
    vi.stubEnv("NODE_ENV", "test");
    reportServerError(new Error("boom"), { source: "unit" });
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("SERVER_ERROR_ALERTS", " OFF ");
    reportServerError(new Error("boom"), { source: "unit" });
    reportServerErrorResponse({ source: "unit", status: 500 });
    reportServerErrorResponse({ source: "unit", status: 500 });
    reportServerErrorResponse({ source: "unit", status: 500 });
    await settle();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("ignores redirects and not-found signals, and reports the same error object once", async () => {
    reportServerError(Object.assign(new Error("NEXT_REDIRECT"), { digest: "NEXT_REDIRECT;replace;/login;307;" }), { source: "page" });
    const error = new Error("seen twice");
    reportServerError(error, { source: "wrapper" });
    reportServerError(error, { source: "framework" });
    await settle();
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.send.mock.calls[0][0]).toMatchObject({ source: "wrapper" });
  });

  it("never throws when the email cannot be sent", async () => {
    mocks.send.mockRejectedValue(new Error("provider down"));
    expect(() => reportServerError(new Error("boom"), { source: "unit" })).not.toThrow();
    await settle();
  });
});

describe("withErrorReporting", () => {
  const request = () => new Request("https://simplassist.com/api/example?token=secret", { method: "POST" });

  it("returns the handler's response untouched and stays quiet on success", async () => {
    const response = Response.json({ ok: true });
    const handler = withErrorReporting("example", async (incoming: Request) => { void incoming; return response; });
    expect(await handler(request())).toBe(response);
    await settle();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("reports a crash with the path but not the query string, then re-throws the same error", async () => {
    const failure = new Error("handler crashed");
    const handler = withErrorReporting("example", async (incoming: Request) => { void incoming; throw failure; });
    await expect(handler(request())).rejects.toBe(failure);
    await settle();
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.send.mock.calls[0][0]).toMatchObject({ source: "example", kind: "thrown", route: "/api/example", method: "POST" });
  });

  it("reports a handled 5xx only once it keeps happening", async () => {
    const handler = withErrorReporting("example", async (incoming: Request) => { void incoming; return new Response(null, { status: 503 }); });
    await handler(request());
    await handler(request());
    await settle();
    expect(mocks.send).not.toHaveBeenCalled();
    const third = await handler(request());
    await settle();
    expect(third.status).toBe(503);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.send.mock.calls[0][0]).toMatchObject({ kind: "response", status: 503, route: "/api/example" });
  });

  it("does not report client errors such as 400 or 404", async () => {
    const handler = withErrorReporting("example", async (incoming: Request) => { void incoming; return new Response(null, { status: 404 }); });
    for (let i = 0; i < 5; i += 1) await handler(request());
    await settle();
    expect(mocks.send).not.toHaveBeenCalled();
  });
});

describe("reportClientPageError", () => {
  it("sends at most one email an hour however many pages are reported", async () => {
    for (let i = 0; i < 50; i += 1) reportClientPageError({ digest: `d${i}`, path: `/page-${i}` });
    await settle();
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.send.mock.calls[0][0]).toMatchObject({ source: "error-screen", kind: "client", digest: "d0 on page /page-0" });
  });

  it("cannot use up the allowance for the server's own alerts", async () => {
    reportClientPageError({ digest: "abc", path: "/x" });
    reportServerError(new Error("real failure"), { source: "stripe-webhook" });
    await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(2));
    expect(mocks.send.mock.calls.map(([alert]) => alert.source).sort()).toEqual(["error-screen", "stripe-webhook"]);
  });
});
