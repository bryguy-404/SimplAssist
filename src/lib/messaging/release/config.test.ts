import { describe, expect, it } from "vitest";

import {
  ACTION_LEASE_SECONDS,
  DEFAULT_TICK_BUDGET_MS,
  MAX_ACTION_ATTEMPTS,
  MAX_HANDBACKS,
  MAX_PHONE_RELEASES_PER_DAY,
  MAX_PHONE_RELEASES_PER_TICK,
  TICK_MIN_INTERVAL_SECONDS,
  releaseRuntimeGate,
} from "./config";

const PROFILE = "0A000000-0000-4000-A000-0000000000AA";
const VOICE = "1234567890";

function env(values: Record<string, string | undefined>) {
  return values as unknown as NodeJS.ProcessEnv;
}

describe("release runtime gate", () => {
  it("is on only for exactly 1 with both protected ids", () => {
    expect(
      releaseRuntimeGate(
        env({
          TELNYX_REMOTE_RELEASE_ENABLED: "1",
          TELNYX_PROTECTED_MESSAGING_PROFILE_ID: PROFILE,
          TELNYX_PROTECTED_VOICE_APPLICATION_ID: VOICE,
        })
      )
    ).toEqual({
      enabled: true,
      protectedMessagingProfileId: PROFILE.toLowerCase(),
      protectedVoiceApplicationId: VOICE,
    });
  });

  it.each(["true", "yes", "01", " 1", "on", "", undefined])(
    "stays off for the switch value %j",
    (value) => {
      expect(
        releaseRuntimeGate(
          env({
            TELNYX_REMOTE_RELEASE_ENABLED: value,
            TELNYX_PROTECTED_MESSAGING_PROFILE_ID: PROFILE,
            TELNYX_PROTECTED_VOICE_APPLICATION_ID: VOICE,
          })
        )
      ).toEqual({ enabled: false });
    }
  );

  it("stays off when a protected id is missing or malformed", () => {
    for (const [profile, voice] of [
      [undefined, VOICE],
      [PROFILE, undefined],
      ["not-a-uuid", VOICE],
      [PROFILE, "abc"],
      [PROFILE, ""],
    ] as const) {
      expect(
        releaseRuntimeGate(
          env({
            TELNYX_REMOTE_RELEASE_ENABLED: "1",
            TELNYX_PROTECTED_MESSAGING_PROFILE_ID: profile,
            TELNYX_PROTECTED_VOICE_APPLICATION_ID: voice,
          })
        )
      ).toEqual({ enabled: false });
    }
  });

  it("keeps the caps small", () => {
    expect(MAX_PHONE_RELEASES_PER_TICK).toBeLessThanOrEqual(5);
    // The database enforces 10 a day itself; this copy must not be larger.
    expect(MAX_PHONE_RELEASES_PER_DAY).toBe(10);
    expect(MAX_ACTION_ATTEMPTS).toBeLessThanOrEqual(5);
    expect(MAX_HANDBACKS).toBe(48);
    expect(TICK_MIN_INTERVAL_SECONDS).toBeGreaterThanOrEqual(3600);
    // A run stops starting work well inside one step's reservation, so a
    // run nobody is waiting for any more cannot outlive what it reserved.
    expect(DEFAULT_TICK_BUDGET_MS).toBeLessThan(ACTION_LEASE_SECONDS * 1000);
  });
});
