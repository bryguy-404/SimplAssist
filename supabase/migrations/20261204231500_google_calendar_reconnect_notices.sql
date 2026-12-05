-- Remembers that Google has rejected a business's calendar connection, so the
-- owner is emailed exactly once per incident and a failed email is retried
-- instead of lost.
--
-- Before this, the only trace was the deleted token row plus a fire-and-forget
-- email. When bookings were still in flight the token could not be deleted, so
-- no email was sent at all and Settings kept saying "Connected".
--
-- One row per business. `credential_version` is the generation of the
-- credential Google rejected (google_calendar_tokens.credential_version, which
-- the database rotates on every reconnect or refresh). A row therefore only
-- describes the CURRENT connection while the versions match, and a reconnect
-- makes an old row harmless without anything having to clear it.
--
-- `credential_removed` is set once the server itself has removed the rejected
-- credential. It is what tells "we removed the broken connection, the owner
-- still needs telling" apart from "the connection is gone because the owner
-- disconnected on purpose", which must never produce a reconnect email.
--
-- No customer content and no secrets: ids and timestamps only. Written and
-- read only by the server (service role).

BEGIN;

CREATE TABLE public.google_calendar_reconnect_notices (
  business_id uuid PRIMARY KEY
    REFERENCES public.businesses(id) ON DELETE CASCADE,
  credential_version uuid NOT NULL,
  credential_removed boolean NOT NULL DEFAULT false,
  detected_at timestamptz NOT NULL DEFAULT now(),
  notified_at timestamptz,
  notice_attempts integer NOT NULL DEFAULT 0 CHECK (notice_attempts >= 0),
  last_attempt_at timestamptz
);

COMMENT ON TABLE public.google_calendar_reconnect_notices IS
  'Google rejected this business''s calendar credential; tracks the one owner notice for that incident.';
COMMENT ON COLUMN public.google_calendar_reconnect_notices.credential_version IS
  'Generation of the rejected credential. The row applies to the current connection only while this equals google_calendar_tokens.credential_version, or while no token row exists.';
COMMENT ON COLUMN public.google_calendar_reconnect_notices.credential_removed IS
  'True once the server removed the rejected credential itself. While false, a missing token row means the connection was removed some other way (for example the owner disconnected) and the notice is not sent.';

-- The retry pass looks only at notices that have not been delivered yet.
CREATE INDEX google_calendar_reconnect_notices_pending
  ON public.google_calendar_reconnect_notices (detected_at)
  WHERE notified_at IS NULL;

ALTER TABLE public.google_calendar_reconnect_notices ENABLE ROW LEVEL SECURITY;

-- New tables get no automatic grants. Give the server exactly what it uses;
-- no browser role may read or write this table.
REVOKE ALL ON public.google_calendar_reconnect_notices
  FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE
  ON public.google_calendar_reconnect_notices TO service_role;

COMMIT;
