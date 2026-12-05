import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ runTelnyxReleaseTick: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/messaging/release/worker.server", () => ({
  runTelnyxReleaseTick: mocks.runTelnyxReleaseTick,
}));

import { POST } from "./route";

const TOKEN = "release-worker-token-0123456789abcdef";

function request(authorization?: string) {
  return new NextRequest("https://app.example.test/api/internal/telnyx-release/run", {
    method: "POST",
    headers: authorization ? { authorization } : undefined,
  });
}

function tick(overrides: Record<string, unknown> = {}) {
  return {
    ran: true,
    prepared: 0,
    completed: 0,
    canceled: 0,
    deferred: 0,
    released: [],
    failures: [],
    attention: [],
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("TELNYX_RELEASE_WORKER_TOKEN", TOKEN);
  mocks.runTelnyxReleaseTick.mockResolvedValue(tick());
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("POST /api/internal/telnyx-release/run", () => {
  it.each([
    ["no header", undefined],
    ["the wrong token", `Bearer ${TOKEN.slice(0, -1)}x`],
    ["a token of a different length", `Bearer ${TOKEN}extra`],
    ["the token without Bearer", TOKEN],
    ["an empty Bearer", "Bearer "],
  ])("answers 404 and runs nothing with %s", async (_label, header) => {
    const response = await POST(request(header));
    expect(response.status).toBe(404);
    expect(mocks.runTelnyxReleaseTick).not.toHaveBeenCalled();
  });

  it.each([
    ["unset", ""],
    ["shorter than 32 characters", "short-token"],
  ])("answers 404 to everyone while the token is %s", async (_label, token) => {
    vi.stubEnv("TELNYX_RELEASE_WORKER_TOKEN", token);
    const response = await POST(request(`Bearer ${token}`));
    expect(response.status).toBe(404);
    expect(mocks.runTelnyxReleaseTick).not.toHaveBeenCalled();
  });

  it("runs one tick and returns counts only", async () => {
    mocks.runTelnyxReleaseTick.mockResolvedValue(
      tick({
        prepared: 1,
        completed: 2,
        canceled: 1,
        deferred: 3,
        released: [
          {
            businessId: "10000000-0000-4000-a000-000000000001",
            resourceType: "phone_number",
            identifier: "+13175550001",
            code: "phone_number_release_accepted",
          },
        ],
        attention: [
          {
            businessId: "10000000-0000-4000-a000-000000000002",
            reasonType: "subscription_ended",
            outcome: "partner_managed",
          },
        ],
      })
    );

    const response = await POST(request(`Bearer ${TOKEN}`));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(mocks.runTelnyxReleaseTick).toHaveBeenCalledExactlyOnceWith();
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({
      ran: true,
      skipped: null,
      prepared: 1,
      completed: 2,
      canceled: 1,
      deferred: 3,
      released: 1,
      failures: 0,
      attention: 1,
    });
    // No business id or phone number in the scheduler's response log.
    expect(text).not.toContain("+13175550001");
    expect(text).not.toContain("10000000-0000-4000-a000");
  });

  it.each(["runtime_disabled", "database_disabled", "throttled", "already_running"])(
    "answers 200 when the tick was skipped as %s",
    async (skipped) => {
      mocks.runTelnyxReleaseTick.mockResolvedValue(tick({ ran: false, skipped }));
      const response = await POST(request(`Bearer ${TOKEN}`));
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({ ran: false, skipped });
    }
  );

  it("answers 503 when the release state could not be read", async () => {
    mocks.runTelnyxReleaseTick.mockResolvedValue(
      tick({ ran: false, skipped: "state_unavailable" })
    );
    const response = await POST(request(`Bearer ${TOKEN}`));
    expect(response.status).toBe(503);
  });

  it("answers 503 when any step failed, still with counts", async () => {
    mocks.runTelnyxReleaseTick.mockResolvedValue(
      tick({
        failures: [{ businessId: null, stage: "claim", code: "claim_unavailable" }],
      })
    );
    const response = await POST(request(`Bearer ${TOKEN}`));
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({ failures: 1 });
  });

  it("answers 503 without details when the tick throws", async () => {
    mocks.runTelnyxReleaseTick.mockRejectedValue(new Error("secret detail"));
    const response = await POST(request(`Bearer ${TOKEN}`));
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const text = await response.text();
    expect(text).not.toContain("secret detail");
  });
});
