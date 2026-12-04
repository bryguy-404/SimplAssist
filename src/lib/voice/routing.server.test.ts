import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ notify: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({ supabaseAdmin: {} }));
vi.mock("@/lib/messaging/client", () => ({ telnyx: {} }));
vi.mock("@/lib/messaging/missed-call", () => ({ sendMissedCallSMS: vi.fn() }));
vi.mock("./capacityAlert.server", () => ({ notifyVoiceLinesFull: mocks.notify }));

import { pilotRoutingDependencies } from "./routing.server";

const fullWorker = {
  ready: true,
  model: "gpt-live-1.1",
  profile: "pcm16",
  commercialProtocol: 2,
  actionProtocol: 1,
  naturalOpeningProtocol: 1,
  activeCalls: 4,
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("VOICE_SERVICE_URL", "https://voice.example");
  vi.stubEnv("VOICE_INTERNAL_TOKEN", "x".repeat(32));
  vi.spyOn(globalThis, "fetch").mockImplementation(
    async () => new Response(JSON.stringify(fullWorker))
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("voice routing dependencies and the lines-full alert", () => {
  it("raises the alert from both worker probes when routing a live call", async () => {
    const deps = pilotRoutingDependencies({ alertWhenLinesFull: true });

    expect(await deps.workerReady()).toBe(true);
    expect(await deps.commercialWorkerReady?.()).toBe(true);
    expect(await deps.commercialWorkerReady?.(true)).toBe(true);

    expect(mocks.notify).toHaveBeenCalledTimes(3);
    expect(mocks.notify).toHaveBeenCalledWith(4);
  });

  it("stays silent for admin pages and maintenance jobs, which probe without a caller", async () => {
    const deps = pilotRoutingDependencies();

    expect(await deps.workerReady()).toBe(true);
    expect(await deps.commercialWorkerReady?.()).toBe(true);

    expect(mocks.notify).not.toHaveBeenCalled();
  });

  describe("which callers switch the alert on", () => {
    const calls = (file: string) =>
      Array.from(
        readFileSync(join(process.cwd(), file), "utf8").matchAll(
          /pilotRoutingDependencies\(([^)]*)\)/g
        ),
        (match) => match[1].trim()
      );

    it("is on for every place the call webhook routes a live call", () => {
      const webhookCalls = calls("src/app/api/messaging/voice/route.ts");

      expect(webhookCalls.length).toBeGreaterThanOrEqual(3);
      for (const argument of webhookCalls) {
        expect(argument).toBe("{ alertWhenLinesFull: true }");
      }
    });

    it.each([
      "src/app/api/admin/voice-pilot/route.ts",
      "src/app/api/internal/voice/maintenance/route.ts",
      "src/lib/voice/admin.server.ts",
    ])("is off in %s, which probes with no caller waiting", (file) => {
      const probeCalls = calls(file);

      expect(probeCalls.length).toBeGreaterThan(0);
      for (const argument of probeCalls) expect(argument).toBe("");
    });
  });
});
