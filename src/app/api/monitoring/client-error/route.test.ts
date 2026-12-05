import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ report: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/monitoring/serverErrors.server", () => ({ reportClientPageError: mocks.report }));

import { POST } from "./route";

function request(body: unknown, headers: Record<string, string> = {}) {
  return new Request("https://simplassist.com/api/monitoring/client-error", {
    method: "POST",
    headers: { origin: "https://simplassist.com", host: "simplassist.com", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

beforeEach(() => vi.clearAllMocks());

describe("client error report", () => {
  it("passes on a reference code and page path from the site itself", async () => {
    const response = await POST(request({ digest: "1234567890", path: "/dashboard" }));
    expect(response.status).toBe(204);
    expect(mocks.report).toHaveBeenCalledWith({ digest: "1234567890", path: "/dashboard" });
  });

  it("accepts dynamic page paths", async () => {
    await POST(request({ path: "/c/joes-plumbing/book" }));
    expect(mocks.report).toHaveBeenCalledWith({ digest: null, path: "/c/joes-plumbing/book" });
  });

  it.each([
    ["another site", { digest: "abc" }, { origin: "https://evil.example" }],
    ["no origin", { digest: "abc" }, { origin: "" }],
    ["nothing usable", { digest: "has spaces and <tags>", path: "https://evil.example/x?token=1" }, {}],
    ["an oversized body", { digest: "abc", extra: "x".repeat(2_000) }, {}],
    ["invalid JSON", "{not json", {}],
  ])("ignores a report from %s, answering the same way", async (_label, body, headers) => {
    const response = await POST(request(body, headers as Record<string, string>));
    expect(response.status).toBe(204);
    expect(mocks.report).not.toHaveBeenCalled();
  });

  it("drops fields that fail validation but keeps the valid one", async () => {
    await POST(request({ digest: "ok123", path: "/settings?email=jane@example.com" }));
    expect(mocks.report).toHaveBeenCalledWith({ digest: "ok123", path: null });
  });

  it("refuses a path that a mail program could turn into a link", async () => {
    await POST(request({ digest: "ok123", path: "/www.example.com/win-a-prize" }));
    expect(mocks.report).toHaveBeenCalledWith({ digest: "ok123", path: null });
  });
});
