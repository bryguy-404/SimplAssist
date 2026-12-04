import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ send: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/email/voiceLinesFullAlert", () => ({
  sendVoiceLinesFullAlertEmail: mocks.send,
}));

import {
  notifyVoiceLinesFull,
  resetVoiceLinesFullAlertForTests,
} from "./capacityAlert.server";

const START = Date.parse("2026-12-04T15:00:00.000Z");
const HOUR_MS = 60 * 60_000;

async function settle() {
  // Let the background send's then/catch run.
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(START);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  resetVoiceLinesFullAlertForTests();
  mocks.send.mockResolvedValue(true);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("voice lines full alert", () => {
  it("sends one email with the observed count, limit and time", async () => {
    notifyVoiceLinesFull(4);
    await settle();

    expect(mocks.send).toHaveBeenCalledExactlyOnceWith({
      activeCalls: 4,
      lineLimit: 4,
      observedAt: new Date(START),
    });
  });

  it("returns before the email has been sent", () => {
    let finish: (sent: boolean) => void = () => undefined;
    mocks.send.mockReturnValue(
      new Promise<boolean>((resolve) => {
        finish = resolve;
      })
    );

    expect(notifyVoiceLinesFull(4)).toBeUndefined();
    expect(mocks.send).toHaveBeenCalledOnce();
    finish(true);
  });

  it("stays quiet for an hour after an alert, then alerts again", async () => {
    notifyVoiceLinesFull(4);
    await settle();
    vi.setSystemTime(START + HOUR_MS - 1);
    notifyVoiceLinesFull(5);
    notifyVoiceLinesFull(4);
    await settle();
    expect(mocks.send).toHaveBeenCalledTimes(1);

    vi.setSystemTime(START + HOUR_MS);
    notifyVoiceLinesFull(4);
    await settle();
    expect(mocks.send).toHaveBeenCalledTimes(2);
  });

  it("does not send a second email while the first is still being sent", async () => {
    let finish: (sent: boolean) => void = () => undefined;
    mocks.send.mockReturnValue(
      new Promise<boolean>((resolve) => {
        finish = resolve;
      })
    );

    notifyVoiceLinesFull(4);
    notifyVoiceLinesFull(4);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    finish(true);
    await settle();
  });

  it("tries again on the next full moment when the email was not sent", async () => {
    mocks.send.mockResolvedValueOnce(false);
    notifyVoiceLinesFull(4);
    await settle();

    notifyVoiceLinesFull(4);
    await settle();
    expect(mocks.send).toHaveBeenCalledTimes(2);
  });

  it("never throws when the email send rejects, and may try again", async () => {
    mocks.send.mockRejectedValueOnce(new Error("provider down"));
    expect(() => notifyVoiceLinesFull(4)).not.toThrow();
    await settle();

    notifyVoiceLinesFull(4);
    await settle();
    expect(mocks.send).toHaveBeenCalledTimes(2);
  });

  it("never throws when the email send throws synchronously", () => {
    mocks.send.mockImplementationOnce(() => {
      throw new Error("misconfigured");
    });
    expect(() => notifyVoiceLinesFull(4)).not.toThrow();
  });
});
