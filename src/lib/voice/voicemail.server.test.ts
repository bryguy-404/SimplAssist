import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ from: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({ supabaseAdmin: { from: mocks.from } }));

import {
  listVoicemails,
  listVoicemailsForConversation,
  loadVoicemailForPlayback,
  purgeExpiredVoicemailRecords,
  purgeExpiredVoicemailRecordsHourly,
  saveVoicemailRecording,
} from "./voicemail.server";

type Call = {
  table: string;
  op: string;
  payload?: unknown;
  options?: unknown;
  filters: [string, string, unknown][];
};

const calls: Call[] = [];
let results: Record<string, { data?: unknown; error?: unknown }>;

function result(call: Call) {
  return Promise.resolve({
    data: null,
    error: null,
    ...(results[`${call.table}:${call.op}`] ?? {}),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  calls.length = 0;
  results = {};
  mocks.from.mockImplementation((table: string) => {
    const call: Call = { table, op: "select", filters: [] };
    calls.push(call);
    const query: Record<string, unknown> = {};
    query.select = vi.fn(() => query);
    query.order = vi.fn(() => query);
    query.limit = vi.fn(() => query);
    for (const filter of ["eq", "gt", "lt"])
      query[filter] = vi.fn((field: string, value: unknown) => {
        call.filters.push([filter, field, value]);
        return query;
      });
    query.upsert = vi.fn((payload: unknown, options: unknown) => {
      call.op = "upsert";
      call.payload = payload;
      call.options = options;
      return query;
    });
    query.delete = vi.fn(() => {
      call.op = "delete";
      return query;
    });
    query.maybeSingle = () => result(call);
    query.then = (
      resolve: (value: unknown) => unknown,
      reject: (reason: unknown) => unknown,
    ) => result(call).then(resolve, reject);
    return query;
  });
});

const INPUT = {
  businessId: "business",
  callerPhone: "+15745550100",
  recordingId: "rec_1",
  callControlId: "control_1",
  callSessionId: "session_1",
  durationSeconds: 21.4,
  recordedAt: "2026-12-02T15:00:21.000Z",
};

describe("saving a voicemail", () => {
  it("stores the identifiers, never a link, and schedules the audio for deletion after 30 days", async () => {
    await expect(saveVoicemailRecording(INPUT)).resolves.toBe(true);

    expect(calls.map((call) => `${call.table}:${call.op}`)).toEqual([
      "voicemail_recordings:upsert",
      "voice_recordings:upsert",
    ]);
    expect(calls[0].payload).toEqual({
      recording_id: "rec_1",
      business_id: "business",
      caller_phone: "+15745550100",
      call_control_id: "control_1",
      call_session_id: "session_1",
      duration_seconds: 21,
      recorded_at: "2026-12-02T15:00:21.000Z",
      expires_at: "2027-01-01T15:00:21.000Z",
    });
    expect(calls[1].payload).toEqual({
      recording_id: "rec_1",
      session_id: null,
      business_id: "business",
      delete_after: "2027-01-01T15:00:21.000Z",
    });
    // A redelivered webhook must not create a second row or rewrite the first.
    for (const call of calls)
      expect(call.options).toEqual({
        onConflict: "recording_id",
        ignoreDuplicates: true,
      });
  });

  it("reports not saved, without touching audio cleanup, while the table does not exist yet", async () => {
    results["voicemail_recordings:upsert"] = { error: { code: "PGRST205" } };

    await expect(saveVoicemailRecording(INPUT)).resolves.toBe(false);

    expect(calls).toHaveLength(1);
  });

  it("stays playable when only the cleanup registration fails", async () => {
    results["voice_recordings:upsert"] = { error: { code: "XX000" } };

    await expect(saveVoicemailRecording(INPUT)).resolves.toBe(true);
  });

  it("never throws into the call webhook", async () => {
    mocks.from.mockImplementation(() => {
      throw new Error("database client unavailable");
    });

    await expect(saveVoicemailRecording(INPUT)).resolves.toBe(false);
  });

  it("gives up after a few seconds instead of holding the webhook", async () => {
    vi.useFakeTimers();
    try {
      mocks.from.mockImplementation(() => ({
        upsert: () => new Promise(() => undefined),
      }));
      const saving = saveVoicemailRecording(INPUT);
      await vi.advanceTimersByTimeAsync(3_000);
      await expect(saving).resolves.toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("reading voicemails", () => {
  const ROW = {
    recording_id: "rec/1",
    caller_phone: "+15745550100",
    duration_seconds: 21,
    recorded_at: "2026-12-02T15:00:21.000Z",
    expires_at: "2027-01-01T15:00:21.000Z",
  };

  it("lists only this business's unexpired voicemails with an internal playback route", async () => {
    results["voicemail_recordings:select"] = { data: [ROW] };

    const voicemails = await listVoicemails("business");

    expect(voicemails).toEqual([
      {
        id: "rec/1",
        callerPhone: "+15745550100",
        recordedAt: ROW.recorded_at,
        durationSeconds: 21,
        expiresAt: ROW.expires_at,
        url: "/api/voicemails/rec%2F1/audio",
      },
    ]);
    expect(calls[0].filters).toContainEqual(["eq", "business_id", "business"]);
    expect(calls[0].filters.some(([op, field]) => op === "gt" && field === "expires_at")).toBe(true);
  });

  it("shows no voicemails before the table exists and fails loudly on a real read error", async () => {
    results["voicemail_recordings:select"] = { error: { code: "42P01" } };
    await expect(listVoicemails("business")).resolves.toEqual([]);

    results["voicemail_recordings:select"] = { error: { code: "57014" } };
    await expect(listVoicemails("business")).rejects.toThrow("voicemails_unavailable");
  });

  it("limits a conversation's voicemails to its own contact's number, within the business", async () => {
    results["conversations:select"] = { data: { id: "conversation", contact_id: "contact" } };
    results["contacts:select"] = { data: { phone_number: "+15745550100" } };
    results["voicemail_recordings:select"] = { data: [ROW] };

    const voicemails = await listVoicemailsForConversation("business", "conversation");

    expect(voicemails).toHaveLength(1);
    for (const call of calls)
      expect(call.filters).toContainEqual(["eq", "business_id", "business"]);
    expect(calls[2].filters).toContainEqual(["eq", "caller_phone", "+15745550100"]);
  });

  it("returns null for a conversation outside the business and nothing for a contact without a phone", async () => {
    await expect(listVoicemailsForConversation("business", "other")).resolves.toBeNull();
    expect(calls.map((call) => call.table)).toEqual(["conversations"]);

    results["conversations:select"] = { data: { id: "conversation", contact_id: "contact" } };
    results["contacts:select"] = { data: { phone_number: null } };
    await expect(listVoicemailsForConversation("business", "conversation")).resolves.toEqual([]);
    expect(calls.map((call) => call.table)).not.toContain("voicemail_recordings");
  });

  it("only releases playback identifiers for the owner's own, unexpired voicemail", async () => {
    results["voicemail_recordings:select"] = {
      data: { recording_id: "rec_1", call_control_id: "control_1", call_session_id: "session_1" },
    };

    await expect(loadVoicemailForPlayback("business", "rec_1")).resolves.toEqual({
      recording_id: "rec_1",
      call_control_id: "control_1",
      call_session_id: "session_1",
    });
    expect(calls[0].filters).toContainEqual(["eq", "recording_id", "rec_1"]);
    expect(calls[0].filters).toContainEqual(["eq", "business_id", "business"]);
    expect(calls[0].filters.some(([op, field]) => op === "gt" && field === "expires_at")).toBe(true);

    results["voicemail_recordings:select"] = { data: null };
    await expect(loadVoicemailForPlayback("other-business", "rec_1")).resolves.toBeNull();
  });
});

describe("retention", () => {
  it("removes only records past their expiry and reports how many", async () => {
    results["voicemail_recordings:delete"] = { data: [{ recording_id: "a" }, { recording_id: "b" }] };

    await expect(purgeExpiredVoicemailRecords()).resolves.toBe(2);

    expect(calls[0].op).toBe("delete");
    expect(calls[0].filters).toHaveLength(1);
    expect(calls[0].filters[0].slice(0, 2)).toEqual(["lt", "expires_at"]);
  });

  it("retries a failed hourly purge on the next tick, then waits an hour after a success", async () => {
    results["voicemail_recordings:delete"] = { error: { code: "57014" } };
    await expect(purgeExpiredVoicemailRecordsHourly()).rejects.toThrow("voicemail_purge_failed");

    results["voicemail_recordings:delete"] = { data: [] };
    await purgeExpiredVoicemailRecordsHourly();
    await purgeExpiredVoicemailRecordsHourly();

    expect(calls.filter((call) => call.op === "delete")).toHaveLength(2);
  });

  it("is a no-op before the table exists", async () => {
    results["voicemail_recordings:delete"] = { error: { code: "PGRST205" } };

    await expect(purgeExpiredVoicemailRecords()).resolves.toBe(0);
  });
});
