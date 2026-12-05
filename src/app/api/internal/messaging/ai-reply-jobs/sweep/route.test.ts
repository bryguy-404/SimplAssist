import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";

const sweep = vi.hoisted(() => vi.fn());
vi.mock("@/lib/messaging/aiReplyJobsRunner.server", () => ({
  sweepAiReplyJobs: sweep,
}));

import { POST } from "./route";

const TOKEN = "x".repeat(32);
const URL = "https://app.example/api/internal/messaging/ai-reply-jobs/sweep";

function call(authorization?: string) {
  return POST(
    new NextRequest(URL, {
      method: "POST",
      headers: authorization ? { authorization } : {},
    }),
  );
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe("POST /api/internal/messaging/ai-reply-jobs/sweep", () => {
  it.each([undefined, "Bearer wrong", `Bearer ${TOKEN}x`, TOKEN])(
    "hides the route from %s before doing any work",
    async (authorization) => {
      vi.stubEnv("VOICE_INTERNAL_TOKEN", TOKEN);
      const response = await call(authorization);
      expect(response.status).toBe(404);
      expect(sweep).not.toHaveBeenCalled();
    },
  );

  it("stays closed when no strong token is configured", async () => {
    vi.stubEnv("VOICE_INTERNAL_TOKEN", "short");
    expect((await call("Bearer short")).status).toBe(404);
    vi.stubEnv("VOICE_INTERNAL_TOKEN", "");
    expect((await call("Bearer ")).status).toBe(404);
    expect(sweep).not.toHaveBeenCalled();
  });

  it("runs a sweep and reports what it did", async () => {
    vi.stubEnv("VOICE_INTERNAL_TOKEN", TOKEN);
    sweep.mockResolvedValue({ taken: 2, done: 1, failed: 0, waiting: 1 });

    const response = await call(`Bearer ${TOKEN}`);

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      ok: true,
      taken: 2,
      done: 1,
      failed: 0,
      waiting: 1,
    });
    expect(sweep).toHaveBeenCalledOnce();
  });

  it("asks for a retry, without details, when the sweep fails", async () => {
    vi.stubEnv("VOICE_INTERNAL_TOKEN", TOKEN);
    sweep.mockRejectedValue(new Error("private database detail"));

    const response = await call(`Bearer ${TOKEN}`);

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: "AI reply sweep needs retry",
    });
  });

  it("answers after 20 seconds and lets a long sweep keep going", async () => {
    vi.useFakeTimers();
    vi.stubEnv("VOICE_INTERNAL_TOKEN", TOKEN);
    let finish!: (summary: object) => void;
    sweep.mockReturnValue(new Promise((resolve) => (finish = resolve)));

    const pending = call(`Bearer ${TOKEN}`);
    await vi.advanceTimersByTimeAsync(19_999);
    let answered = false;
    void pending.then(() => (answered = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(answered).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const response = await pending;
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, running: true });

    // Finishing later must not throw or reject anything.
    finish({ taken: 1, done: 1, failed: 0, waiting: 0 });
    await vi.advanceTimersByTimeAsync(0);
  });
});
