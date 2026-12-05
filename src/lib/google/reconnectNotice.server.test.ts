import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;

const state = vi.hoisted(() => ({
  notices: [] as Record<string, unknown>[],
  tokens: [] as Record<string, unknown>[],
  /** Table name → error returned by every query against it. */
  failing: new Map<string, { message: string }>(),
  /** Called just before a notice claim is written (to simulate a race). */
  beforeClaim: null as null | (() => void),
  sendCalendarDisconnectedEmail: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/email/ownerAlerts", () => ({
  sendCalendarDisconnectedEmail: state.sendCalendarDisconnectedEmail,
}));
vi.mock("@/lib/supabase/admin", () => {
  const tableRows = (table: string) =>
    table === "google_calendar_reconnect_notices" ? state.notices : state.tokens;

  function query(table: string) {
    type Filter = (row: Row) => boolean;
    const filters: Filter[] = [];
    let action: "select" | "update" | "delete" = "select";
    let patch: Row = {};
    let limit = Number.POSITIVE_INFINITY;
    let orderBy: string | null = null;

    const run = () => {
      const failure = state.failing.get(table);
      if (failure) return { data: null, error: failure };
      if (action === "update" && "notice_attempts" in patch && state.beforeClaim) {
        const hook = state.beforeClaim;
        state.beforeClaim = null;
        hook();
      }
      const rows = tableRows(table);
      const matched = rows.filter((row) => filters.every((f) => f(row)));
      if (action === "update") {
        for (const row of matched) Object.assign(row, patch);
        return { data: matched.map((row) => ({ ...row })), error: null };
      }
      if (action === "delete") {
        for (const row of matched) rows.splice(rows.indexOf(row), 1);
        return { data: null, error: null };
      }
      const sorted = orderBy
        ? [...matched].sort((a, b) =>
            String(a[orderBy!]).localeCompare(String(b[orderBy!])),
          )
        : matched;
      return {
        data: sorted.slice(0, limit).map((row) => ({ ...row })),
        error: null,
      };
    };

    const chain = {
      select: () => chain,
      update: (values: Row) => {
        action = "update";
        patch = values;
        return chain;
      },
      delete: () => {
        action = "delete";
        return chain;
      },
      upsert: async (values: Row) => {
        const failure = state.failing.get(table);
        if (failure) return { data: null, error: failure };
        const rows = tableRows(table);
        if (!rows.some((row) => row.business_id === values.business_id)) {
          rows.push({
            credential_removed: false,
            detected_at: new Date().toISOString(),
            notified_at: null,
            notice_attempts: 0,
            last_attempt_at: null,
            ...values,
          });
        }
        return { data: null, error: null };
      },
      eq: (column: string, value: unknown) => {
        filters.push((row) => row[column] === value);
        return chain;
      },
      neq: (column: string, value: unknown) => {
        filters.push((row) => row[column] !== value);
        return chain;
      },
      is: (column: string, value: unknown) => {
        filters.push((row) => (row[column] ?? null) === value);
        return chain;
      },
      lt: (column: string, value: number) => {
        filters.push((row) => (row[column] as number) < value);
        return chain;
      },
      order: (column: string) => {
        orderBy = column;
        return chain;
      },
      limit: (count: number) => {
        limit = count;
        return chain;
      },
      maybeSingle: async () => {
        const result = run();
        if (result.error) return result;
        const rows = (result.data ?? []) as Row[];
        return { data: rows[0] ?? null, error: null };
      },
      then: (
        resolve: (value: unknown) => unknown,
        reject: (reason: unknown) => unknown,
      ) => Promise.resolve(run()).then(resolve, reject),
    };
    return chain;
  }

  return { supabaseAdmin: { from: (table: string) => query(table) } };
});

import {
  RECONNECT_NOTICE_MAX_ATTEMPTS,
  RECONNECT_NOTICE_RETRY_AFTER_MS,
  closeGoogleCalendarReconnectNoticeOnDisconnect,
  deliverGoogleCalendarReconnectNotice,
  googleCalendarNeedsReconnect,
  notifyGoogleCalendarReconnectNeeded,
  recordGoogleCalendarReconnectNeeded,
  retryGoogleCalendarReconnectNotices,
} from "./reconnectNotice.server";

const BUSINESS = "10000000-0000-4000-8000-000000000001";
const OTHER_BUSINESS = "10000000-0000-4000-8000-000000000002";
const REJECTED = "20000000-0000-4000-8000-0000000000aa";
const REPLACEMENT = "20000000-0000-4000-8000-0000000000bb";

// Each test starts well past the previous one so the ten-minute retry-pass
// throttle (module state) never carries over.
let clock = Date.parse("2026-12-04T12:00:00.000Z");

const notice = () => state.notices.find((row) => row.business_id === BUSINESS);
/** What the rejection path passes once it has removed the credential itself. */
const REMOVED = { credentialRemoved: true };

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  clock += 24 * 60 * 60 * 1000;
  vi.setSystemTime(clock);
  state.notices.length = 0;
  state.tokens.length = 0;
  state.failing.clear();
  state.beforeClaim = null;
  state.sendCalendarDisconnectedEmail.mockResolvedValue(true);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("recording that a reconnect is needed", () => {
  it("creates one pending notice for the rejected credential", async () => {
    await expect(
      recordGoogleCalendarReconnectNeeded({
        businessId: BUSINESS,
        credentialVersion: REJECTED,
      }),
    ).resolves.toBe(true);

    expect(state.notices).toHaveLength(1);
    expect(notice()).toMatchObject({
      credential_version: REJECTED,
      notified_at: null,
      notice_attempts: 0,
    });
  });

  it("leaves an already delivered notice alone when the same credential is rejected again", async () => {
    state.notices.push({
      business_id: BUSINESS,
      credential_version: REJECTED,
      credential_removed: true,
      detected_at: "2026-12-01T00:00:00.000Z",
      notified_at: "2026-12-01T00:00:05.000Z",
      notice_attempts: 1,
      last_attempt_at: "2026-12-01T00:00:01.000Z",
    });

    await recordGoogleCalendarReconnectNeeded({
      businessId: BUSINESS,
      credentialVersion: REJECTED,
    });

    expect(state.notices).toHaveLength(1);
    expect(notice()).toMatchObject({
      notified_at: "2026-12-01T00:00:05.000Z",
      notice_attempts: 1,
      detected_at: "2026-12-01T00:00:00.000Z",
    });
  });

  it("starts a fresh notice when a later, different credential is rejected", async () => {
    state.notices.push({
      business_id: BUSINESS,
      credential_version: REJECTED,
      credential_removed: true,
      detected_at: "2026-12-01T00:00:00.000Z",
      notified_at: "2026-12-01T00:00:05.000Z",
      notice_attempts: 3,
      last_attempt_at: "2026-12-01T00:00:01.000Z",
    });

    await recordGoogleCalendarReconnectNeeded({
      businessId: BUSINESS,
      credentialVersion: REPLACEMENT,
    });

    expect(state.notices).toHaveLength(1);
    expect(notice()).toMatchObject({
      credential_version: REPLACEMENT,
      notified_at: null,
      notice_attempts: 0,
      last_attempt_at: null,
      detected_at: new Date(clock).toISOString(),
    });
  });

  it("reports failure instead of throwing when the database is unavailable", async () => {
    state.failing.set("google_calendar_reconnect_notices", { message: "down" });

    await expect(
      recordGoogleCalendarReconnectNeeded({
        businessId: BUSINESS,
        credentialVersion: REJECTED,
      }),
    ).resolves.toBe(false);
    expect(console.error).toHaveBeenCalled();
  });
});

describe("delivering the owner's notice", () => {
  beforeEach(async () => {
    await recordGoogleCalendarReconnectNeeded({
      businessId: BUSINESS,
      credentialVersion: REJECTED,
    });
  });

  it("emails once and marks the notice delivered when the credential was removed", async () => {
    await expect(
      deliverGoogleCalendarReconnectNotice(BUSINESS, REMOVED),
    ).resolves.toBe("sent");

    expect(state.sendCalendarDisconnectedEmail).toHaveBeenCalledOnce();
    expect(state.sendCalendarDisconnectedEmail).toHaveBeenCalledWith({
      businessId: BUSINESS,
      connectionKept: false,
    });
    expect(notice()).toMatchObject({
      notice_attempts: 1,
      notified_at: new Date(clock).toISOString(),
    });
  });

  it("says the connection was kept when the rejected credential is still stored", async () => {
    state.tokens.push({ business_id: BUSINESS, credential_version: REJECTED });

    await expect(deliverGoogleCalendarReconnectNotice(BUSINESS)).resolves.toBe(
      "sent",
    );
    expect(state.sendCalendarDisconnectedEmail).toHaveBeenCalledWith({
      businessId: BUSINESS,
      connectionKept: true,
    });
  });

  it("never emails twice for the same incident", async () => {
    await deliverGoogleCalendarReconnectNotice(BUSINESS, REMOVED);
    vi.setSystemTime(clock + 2 * RECONNECT_NOTICE_RETRY_AFTER_MS);

    await expect(deliverGoogleCalendarReconnectNotice(BUSINESS)).resolves.toBe(
      "skipped",
    );
    // The same rejection being seen again must not reopen the notice either.
    await recordGoogleCalendarReconnectNeeded({
      businessId: BUSINESS,
      credentialVersion: REJECTED,
    });
    await expect(deliverGoogleCalendarReconnectNotice(BUSINESS)).resolves.toBe(
      "skipped",
    );
    expect(state.sendCalendarDisconnectedEmail).toHaveBeenCalledOnce();
  });

  it("keeps a failed email owed, waits, then retries it", async () => {
    state.sendCalendarDisconnectedEmail.mockResolvedValueOnce(false);

    await expect(
      deliverGoogleCalendarReconnectNotice(BUSINESS, REMOVED),
    ).resolves.toBe("failed");
    // The later tries below are the maintenance pass, which is told nothing:
    // it must find "removed by the server" saved on the notice.
    expect(notice()).toMatchObject({
      notice_attempts: 1,
      notified_at: null,
      credential_removed: true,
    });
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("it will be retried"),
    );

    // Too soon: no second email yet.
    vi.setSystemTime(clock + RECONNECT_NOTICE_RETRY_AFTER_MS - 1_000);
    await expect(deliverGoogleCalendarReconnectNotice(BUSINESS)).resolves.toBe(
      "skipped",
    );
    expect(state.sendCalendarDisconnectedEmail).toHaveBeenCalledOnce();

    vi.setSystemTime(clock + RECONNECT_NOTICE_RETRY_AFTER_MS + 1_000);
    await expect(deliverGoogleCalendarReconnectNotice(BUSINESS)).resolves.toBe(
      "sent",
    );
    expect(state.sendCalendarDisconnectedEmail).toHaveBeenCalledTimes(2);
    expect(notice()).toMatchObject({ notice_attempts: 2 });
    expect(notice()?.notified_at).not.toBeNull();
  });

  it("gives up after the attempt limit instead of retrying forever", async () => {
    state.sendCalendarDisconnectedEmail.mockResolvedValue(false);

    for (let attempt = 0; attempt < RECONNECT_NOTICE_MAX_ATTEMPTS + 3; attempt++) {
      vi.setSystemTime(clock + attempt * (RECONNECT_NOTICE_RETRY_AFTER_MS + 1_000));
      await deliverGoogleCalendarReconnectNotice(
        BUSINESS,
        attempt === 0 ? REMOVED : {},
      );
    }

    expect(state.sendCalendarDisconnectedEmail).toHaveBeenCalledTimes(
      RECONNECT_NOTICE_MAX_ATTEMPTS,
    );
    expect(notice()).toMatchObject({
      notice_attempts: RECONNECT_NOTICE_MAX_ATTEMPTS,
      notified_at: null,
    });
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("giving up"),
    );
  });

  it("drops the notice unsent when the owner has already reconnected", async () => {
    state.tokens.push({ business_id: BUSINESS, credential_version: REPLACEMENT });

    await expect(deliverGoogleCalendarReconnectNotice(BUSINESS)).resolves.toBe(
      "skipped",
    );
    expect(state.sendCalendarDisconnectedEmail).not.toHaveBeenCalled();
    expect(state.notices).toHaveLength(0);
  });

  it("lets only one of two simultaneous callers send", async () => {
    // Another request claims the attempt between this one's read and write.
    state.beforeClaim = () => {
      notice()!.notice_attempts = 1;
      notice()!.last_attempt_at = new Date(clock).toISOString();
    };

    await expect(
      deliverGoogleCalendarReconnectNotice(BUSINESS, REMOVED),
    ).resolves.toBe("skipped");
    expect(state.sendCalendarDisconnectedEmail).not.toHaveBeenCalled();
  });

  it("does nothing when no notice is owed", async () => {
    await expect(
      deliverGoogleCalendarReconnectNotice(OTHER_BUSINESS),
    ).resolves.toBe("skipped");
    expect(state.sendCalendarDisconnectedEmail).not.toHaveBeenCalled();
  });
});

describe("notifying after a rejection", () => {
  it("delivers the recorded notice", async () => {
    await recordGoogleCalendarReconnectNeeded({
      businessId: BUSINESS,
      credentialVersion: REJECTED,
    });

    await notifyGoogleCalendarReconnectNeeded({
      businessId: BUSINESS,
      connectionKept: false,
      recorded: true,
    });

    expect(state.sendCalendarDisconnectedEmail).toHaveBeenCalledOnce();
    expect(notice()?.notified_at).not.toBeNull();
  });

  it("still emails once when the removed credential's notice could not be recorded", async () => {
    await notifyGoogleCalendarReconnectNeeded({
      businessId: BUSINESS,
      connectionKept: false,
      recorded: false,
    });

    expect(state.sendCalendarDisconnectedEmail).toHaveBeenCalledOnce();
    expect(state.sendCalendarDisconnectedEmail).toHaveBeenCalledWith({
      businessId: BUSINESS,
    });
  });

  it("holds the email back when a kept connection's notice could not be recorded, so it cannot repeat", async () => {
    for (let call = 0; call < 5; call++) {
      await notifyGoogleCalendarReconnectNeeded({
        businessId: BUSINESS,
        connectionKept: true,
        recorded: false,
      });
    }

    expect(state.sendCalendarDisconnectedEmail).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledTimes(5);
  });

  it("never throws, even when the database and the email both fail", async () => {
    state.failing.set("google_calendar_reconnect_notices", { message: "down" });
    state.sendCalendarDisconnectedEmail.mockRejectedValue(new Error("boom"));

    await expect(
      notifyGoogleCalendarReconnectNeeded({
        businessId: BUSINESS,
        connectionKept: false,
        recorded: true,
      }),
    ).resolves.toBeUndefined();
    await expect(
      notifyGoogleCalendarReconnectNeeded({
        businessId: BUSINESS,
        connectionKept: false,
        recorded: false,
      }),
    ).resolves.toBeUndefined();
    expect(console.error).toHaveBeenCalled();
  });
});

describe("the maintenance retry pass", () => {
  it("sends notices that are still owed and skips delivered or exhausted ones", async () => {
    state.notices.push(
      {
        business_id: BUSINESS,
        credential_version: REJECTED,
        credential_removed: true,
        detected_at: "2026-12-01T00:00:00.000Z",
        notified_at: null,
        notice_attempts: 1,
        last_attempt_at: "2026-12-01T00:00:00.000Z",
      },
      {
        business_id: OTHER_BUSINESS,
        credential_version: REJECTED,
        credential_removed: true,
        detected_at: "2026-12-01T00:00:00.000Z",
        notified_at: "2026-12-01T00:00:09.000Z",
        notice_attempts: 1,
        last_attempt_at: "2026-12-01T00:00:00.000Z",
      },
      {
        business_id: "10000000-0000-4000-8000-000000000003",
        credential_version: REJECTED,
        credential_removed: true,
        detected_at: "2026-12-01T00:00:00.000Z",
        notified_at: null,
        notice_attempts: RECONNECT_NOTICE_MAX_ATTEMPTS,
        last_attempt_at: "2026-12-01T00:00:00.000Z",
      },
    );

    await retryGoogleCalendarReconnectNotices();

    expect(state.sendCalendarDisconnectedEmail).toHaveBeenCalledOnce();
    expect(state.sendCalendarDisconnectedEmail).toHaveBeenCalledWith({
      businessId: BUSINESS,
      connectionKept: false,
    });
    expect(notice()?.notified_at).not.toBeNull();
  });

  it("does real work at most once every ten minutes", async () => {
    await retryGoogleCalendarReconnectNotices();
    state.notices.push({
      business_id: BUSINESS,
      credential_version: REJECTED,
      credential_removed: true,
      detected_at: "2026-12-01T00:00:00.000Z",
      notified_at: null,
      notice_attempts: 0,
      last_attempt_at: null,
    });

    vi.setSystemTime(clock + 9 * 60 * 1000);
    await retryGoogleCalendarReconnectNotices();
    expect(state.sendCalendarDisconnectedEmail).not.toHaveBeenCalled();

    vi.setSystemTime(clock + 11 * 60 * 1000);
    await retryGoogleCalendarReconnectNotices();
    expect(state.sendCalendarDisconnectedEmail).toHaveBeenCalledOnce();
  });

  it("carries on to the next business when one fails, and retries a failed lookup on the next tick", async () => {
    state.notices.push(
      {
        business_id: BUSINESS,
        credential_version: REJECTED,
        credential_removed: true,
        detected_at: "2026-12-01T00:00:00.000Z",
        notified_at: null,
        notice_attempts: 0,
        last_attempt_at: null,
      },
      {
        business_id: OTHER_BUSINESS,
        credential_version: REJECTED,
        credential_removed: true,
        detected_at: "2026-12-02T00:00:00.000Z",
        notified_at: null,
        notice_attempts: 0,
        last_attempt_at: null,
      },
    );
    state.failing.set("google_calendar_reconnect_notices", { message: "down" });
    await expect(retryGoogleCalendarReconnectNotices()).rejects.toThrow(
      "reconnect notice retry lookup failed",
    );

    // Not throttled by the failed pass.
    state.failing.clear();
    state.sendCalendarDisconnectedEmail
      .mockRejectedValueOnce(new Error("mail down"))
      .mockResolvedValueOnce(true);
    await retryGoogleCalendarReconnectNotices();

    expect(state.sendCalendarDisconnectedEmail).toHaveBeenCalledTimes(2);
    expect(
      state.notices.find((row) => row.business_id === OTHER_BUSINESS)
        ?.notified_at,
    ).not.toBeNull();
    expect(notice()).toMatchObject({ notified_at: null, notice_attempts: 1 });
  });
});

describe("an owner who disconnects on purpose", () => {
  beforeEach(async () => {
    // Google rejected the connection, but bookings were in progress so the
    // credential had to stay.
    await recordGoogleCalendarReconnectNeeded({
      businessId: BUSINESS,
      credentialVersion: REJECTED,
    });
    state.tokens.push({ business_id: BUSINESS, credential_version: REJECTED });
  });

  it("is not emailed: the disconnect closes the notice that was still unsent", async () => {
    // The first email failed, so the notice is still owed.
    state.sendCalendarDisconnectedEmail.mockResolvedValueOnce(false);
    await deliverGoogleCalendarReconnectNotice(BUSINESS);
    expect(notice()).toMatchObject({ notified_at: null, notice_attempts: 1 });

    // The owner disconnects Google themselves.
    state.tokens.length = 0;
    await expect(
      closeGoogleCalendarReconnectNoticeOnDisconnect(BUSINESS),
    ).resolves.toBe(true);
    expect(state.notices).toHaveLength(0);

    vi.setSystemTime(clock + 11 * 60 * 1000);
    await retryGoogleCalendarReconnectNotices();
    expect(state.sendCalendarDisconnectedEmail).toHaveBeenCalledOnce();
  });

  it("is not emailed even if the notice could not be closed", async () => {
    state.tokens.length = 0;
    state.failing.set("google_calendar_reconnect_notices", { message: "down" });
    await expect(
      closeGoogleCalendarReconnectNoticeOnDisconnect(BUSINESS),
    ).resolves.toBe(false);
    state.failing.clear();
    expect(state.notices).toHaveLength(1);

    // Every later maintenance pass refuses to send it, and it goes quiet.
    for (let pass = 1; pass <= RECONNECT_NOTICE_MAX_ATTEMPTS + 2; pass++) {
      vi.setSystemTime(clock + pass * 11 * 60 * 1000);
      await retryGoogleCalendarReconnectNotices();
    }

    expect(state.sendCalendarDisconnectedEmail).not.toHaveBeenCalled();
    expect(notice()).toMatchObject({
      notified_at: null,
      notice_attempts: RECONNECT_NOTICE_MAX_ATTEMPTS,
    });
  });

  it("keeps a notice that was already sent, as the record of that incident", async () => {
    await deliverGoogleCalendarReconnectNotice(BUSINESS);
    expect(notice()?.notified_at).not.toBeNull();

    state.tokens.length = 0;
    await closeGoogleCalendarReconnectNoticeOnDisconnect(BUSINESS);

    expect(state.notices).toHaveLength(1);
    expect(state.sendCalendarDisconnectedEmail).toHaveBeenCalledOnce();
  });

  it("does not close another business's notice", async () => {
    await closeGoogleCalendarReconnectNoticeOnDisconnect(OTHER_BUSINESS);

    expect(state.notices).toHaveLength(1);
  });

  it("is told again if they reconnect and Google later rejects the new connection", async () => {
    state.tokens.length = 0;
    await closeGoogleCalendarReconnectNoticeOnDisconnect(BUSINESS);

    await recordGoogleCalendarReconnectNeeded({
      businessId: BUSINESS,
      credentialVersion: REPLACEMENT,
    });
    await notifyGoogleCalendarReconnectNeeded({
      businessId: BUSINESS,
      connectionKept: false,
      recorded: true,
    });

    expect(state.sendCalendarDisconnectedEmail).toHaveBeenCalledExactlyOnceWith({
      businessId: BUSINESS,
      connectionKept: false,
    });
  });
});

describe("a credential this server removed itself", () => {
  beforeEach(async () => {
    await recordGoogleCalendarReconnectNeeded({
      businessId: BUSINESS,
      credentialVersion: REJECTED,
    });
  });

  it("is still announced by the maintenance pass after the first email fails", async () => {
    state.sendCalendarDisconnectedEmail.mockResolvedValueOnce(false);
    await notifyGoogleCalendarReconnectNeeded({
      businessId: BUSINESS,
      connectionKept: false,
      recorded: true,
    });
    expect(notice()).toMatchObject({
      credential_removed: true,
      notified_at: null,
      notice_attempts: 1,
    });

    vi.setSystemTime(clock + 11 * 60 * 1000);
    await retryGoogleCalendarReconnectNotices();

    expect(state.sendCalendarDisconnectedEmail).toHaveBeenCalledTimes(2);
    expect(notice()?.notified_at).not.toBeNull();
  });

  it("is remembered even when the notice has to wait for its turn", async () => {
    // Kept at first: one failed email, minutes ago.
    state.tokens.push({ business_id: BUSINESS, credential_version: REJECTED });
    state.sendCalendarDisconnectedEmail.mockResolvedValueOnce(false);
    await deliverGoogleCalendarReconnectNotice(BUSINESS);

    // Then the server manages to remove the credential, inside the retry gap.
    state.tokens.length = 0;
    vi.setSystemTime(clock + 60 * 1000);
    await notifyGoogleCalendarReconnectNeeded({
      businessId: BUSINESS,
      connectionKept: false,
      recorded: true,
    });
    expect(state.sendCalendarDisconnectedEmail).toHaveBeenCalledOnce();
    expect(notice()).toMatchObject({ credential_removed: true });

    vi.setSystemTime(clock + 12 * 60 * 1000);
    await retryGoogleCalendarReconnectNotices();
    expect(state.sendCalendarDisconnectedEmail).toHaveBeenCalledTimes(2);
    expect(state.sendCalendarDisconnectedEmail).toHaveBeenLastCalledWith({
      businessId: BUSINESS,
      connectionKept: false,
    });
  });

  it("is not closed by a stray disconnect request, because nothing was left to disconnect", async () => {
    state.sendCalendarDisconnectedEmail.mockResolvedValueOnce(false);
    await notifyGoogleCalendarReconnectNeeded({
      businessId: BUSINESS,
      connectionKept: false,
      recorded: true,
    });

    await closeGoogleCalendarReconnectNoticeOnDisconnect(BUSINESS);

    expect(notice()).toMatchObject({ credential_removed: true, notified_at: null });
  });

  it("survives a maintenance pass that runs in the instant before the removal is saved", async () => {
    // The pass sees no connection and no mark yet: it must not send, and it
    // must not destroy the notice either.
    await retryGoogleCalendarReconnectNotices();
    expect(state.sendCalendarDisconnectedEmail).not.toHaveBeenCalled();
    expect(notice()).toMatchObject({ notified_at: null, notice_attempts: 1 });

    // The rejection path then saves the removal; the notice is sent on a
    // later pass.
    vi.setSystemTime(clock + 1_000);
    await notifyGoogleCalendarReconnectNeeded({
      businessId: BUSINESS,
      connectionKept: false,
      recorded: true,
    });
    vi.setSystemTime(clock + 12 * 60 * 1000);
    await retryGoogleCalendarReconnectNotices();

    expect(state.sendCalendarDisconnectedEmail).toHaveBeenCalledOnce();
    expect(notice()?.notified_at).not.toBeNull();
  });

  it("starts a later incident unmarked again", async () => {
    await deliverGoogleCalendarReconnectNotice(BUSINESS, REMOVED);
    expect(notice()).toMatchObject({ credential_removed: true });

    await recordGoogleCalendarReconnectNeeded({
      businessId: BUSINESS,
      credentialVersion: REPLACEMENT,
    });

    expect(notice()).toMatchObject({
      credential_version: REPLACEMENT,
      credential_removed: false,
      notified_at: null,
      notice_attempts: 0,
    });
  });

  it("reports a failure to save the removal instead of sending blind", async () => {
    state.failing.set("google_calendar_reconnect_notices", { message: "down" });

    await expect(
      deliverGoogleCalendarReconnectNotice(BUSINESS, REMOVED),
    ).rejects.toThrow();
    expect(state.sendCalendarDisconnectedEmail).not.toHaveBeenCalled();
  });
});

describe("what Settings shows", () => {
  it("needs a reconnect only while the stored credential is the rejected one", async () => {
    await recordGoogleCalendarReconnectNeeded({
      businessId: BUSINESS,
      credentialVersion: REJECTED,
    });

    await expect(googleCalendarNeedsReconnect(BUSINESS, REJECTED)).resolves.toBe(
      true,
    );
    // After a reconnect the stored credential has a new version.
    await expect(
      googleCalendarNeedsReconnect(BUSINESS, REPLACEMENT),
    ).resolves.toBe(false);
    await expect(
      googleCalendarNeedsReconnect(OTHER_BUSINESS, REJECTED),
    ).resolves.toBe(false);
    await expect(googleCalendarNeedsReconnect(BUSINESS, null)).resolves.toBe(
      false,
    );
  });

  it("shows a healthy connection when the check itself fails", async () => {
    state.failing.set("google_calendar_reconnect_notices", { message: "down" });

    await expect(googleCalendarNeedsReconnect(BUSINESS, REJECTED)).resolves.toBe(
      false,
    );
    expect(console.error).toHaveBeenCalled();
  });
});
