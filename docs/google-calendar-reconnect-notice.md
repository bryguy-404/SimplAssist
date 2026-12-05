# Google Calendar reconnect notice: run sheet

Written 2026-12-04 for audit round 3. Nothing here has been applied, committed or deployed.

## What this fixes

When Google stops accepting a business's calendar connection, the owner has to reconnect. Before this change:

- The "your calendar was disconnected" email was sent once and never retried. If the send failed, the owner was never told.
- If bookings were still in progress, the broken connection could not be removed yet. In that case no email was sent at all, and Settings kept showing a green "Connected".

After this change:

- The owner gets one email per incident, in both cases. A failed email is retried about every 10 minutes, up to 6 tries, then given up on (and logged).
- Settings shows an amber "Needs reconnecting" with a Reconnect button instead of "Connected" while the stored connection is one Google has rejected.
- The Calendar page shows the same "Needs reconnecting" control instead of an empty connected calendar, and the dashboard shows a "Google Calendar needs reconnecting" card that links to Settings.
- A short outage, a timeout or Google being busy is still never treated as a disconnect. Only Google's explicit "this sign-in is no longer valid" answer counts.
- An owner who disconnects Google on purpose is not emailed to reconnect. Their disconnect closes any notice that had not been sent yet. As a second guard, a notice is only sent with no connection stored when the app removed the broken connection itself (the `credential_removed` column); if the connection went away any other way, the notice is never sent.

## Pieces

- Migration: `supabase/migrations/20261204231500_google_calendar_reconnect_notices.sql`. One new table, `google_calendar_reconnect_notices`. Server-only (no browser role can read or write it). It holds ids and timestamps, no customer content.
- Code: `src/lib/google/reconnectNotice.server.ts`, called from `src/lib/google/client.ts` and from the owner's disconnect (`src/app/api/google/disconnect/route.ts`); retried from the voice maintenance heartbeat; read by the Settings page, the dashboard and the Calendar page (`googleCalendarNeedsReconnect`).
- Database test: `supabase/tests/database/google_calendar_reconnect_notices.test.sql`.

## Order

Apply the migration **before** deploying the app. If the app is deployed first it still works: it falls back to the old one-shot email and Settings shows "Connected" as it does today, and it logs that the notice could not be recorded.

## 1. Pre-check (read-only)

```sql
SELECT
  to_regclass('public.google_calendar_reconnect_notices') IS NOT NULL AS already_applied,
  EXISTS (SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'google_calendar_tokens'
            AND column_name = 'credential_version') AS tokens_have_version,
  (SELECT count(*) FROM public.google_calendar_tokens) AS connected_calendars;
```

Expected: `already_applied = false`, `tokens_have_version = true`. The count is only for information.

## 2. Apply

Run the full migration file once in the Supabase SQL editor. It is one transaction. It creates one empty table and one index; it changes no existing table and no data.

## 3. Post-check (read-only)

```sql
SELECT
  to_regclass('public.google_calendar_reconnect_notices') IS NOT NULL AS table_exists,  -- true
  (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.google_calendar_reconnect_notices'::regclass) AS rls_on,  -- true
  has_table_privilege('service_role', 'public.google_calendar_reconnect_notices', 'SELECT')
    AND has_table_privilege('service_role', 'public.google_calendar_reconnect_notices', 'INSERT')
    AND has_table_privilege('service_role', 'public.google_calendar_reconnect_notices', 'UPDATE')
    AND has_table_privilege('service_role', 'public.google_calendar_reconnect_notices', 'DELETE') AS server_can_use,  -- true
  has_table_privilege('authenticated', 'public.google_calendar_reconnect_notices', 'SELECT') AS owners_can_read,  -- false
  has_table_privilege('anon', 'public.google_calendar_reconnect_notices', 'SELECT') AS visitors_can_read,         -- false
  (SELECT count(*) FROM public.google_calendar_reconnect_notices) AS rows;                                         -- 0
```

## 4. Watching it

```sql
SELECT n.detected_at, b.name, n.notified_at, n.notice_attempts, n.credential_removed,
       EXISTS (SELECT 1 FROM public.google_calendar_tokens t
               WHERE t.business_id = n.business_id
                 AND t.credential_version = n.credential_version) AS broken_connection_still_stored
FROM public.google_calendar_reconnect_notices n
LEFT JOIN public.businesses b ON b.id = n.business_id
ORDER BY n.detected_at DESC LIMIT 50;
```

- `notified_at` filled: the owner was emailed.
- `notified_at` empty, `notice_attempts = 6` and either `credential_removed = true` or `broken_connection_still_stored = true`: the email could not be delivered; contact the owner another way.
- `notified_at` empty, `credential_removed = false` and `broken_connection_still_stored = false`: the connection was removed on purpose before the email went out, so no email was owed. Nothing to do.
- `broken_connection_still_stored = true`: Settings is showing "Needs reconnecting" for that business.

A row is left in place after the owner reconnects. It is harmless: it only applies while it matches the stored connection.

## Off switch

Dropping the table (or not applying the migration) returns the app to the old behaviour without a deploy: one best-effort email when the connection is removed, nothing when it has to be kept.

## Known limits

- The retry runs inside the heartbeat the voice worker sends. If the voice worker is down, a failed email waits until it is back.
- If an email takes longer than 8 seconds to hand to the mail provider it is counted as failed and sent again later, so in rare cases an owner could get it twice.
- Settings, the dashboard and the Calendar page all use the same check, so they agree: a stored connection Google has rejected shows as needing a reconnect, with a way to reconnect (the dashboard card links to Settings). If that check itself cannot be read, all three fall back to showing the connection as connected rather than raising a false warning.
- If Google rejects the connection while the Calendar page is already open, that open page shows the ordinary "Connect your Google Calendar" prompt until it is reloaded.
- Not verified against real Google or real email: unit tests only.
- The migration and its database test changed on 2026-12-05 (new `credential_removed` column, two new checks). The earlier 16/16 run was of the version before that change, so the database test needs one more run on a throwaway database before this is applied.
