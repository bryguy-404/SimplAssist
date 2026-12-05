-- When a customer texts a business, the server saves the message,
-- acknowledges the phone provider and then writes the AI's reply in the
-- background. If the server restarted, crashed or hit an error during that
-- background step, the customer never got a reply and nothing tried again.
--
-- This table is a to-do list for those replies. One row is written per
-- inbound text BEFORE the provider is acknowledged and is closed when the
-- reply is settled (sent, or deliberately not sent). A sweeper picks up rows
-- nobody finished:
--   * a reply nobody started within 2 minutes,
--   * a reply whose worker has shown no sign of life for 2 minutes,
--   * a reply that failed and is due for another try,
-- up to 3 tries in total, and only while the text is under 15 minutes old.
-- After that the row is closed as expired: a very late reply is worse than
-- none.
--
-- A row never holds the customer's number or any message text. It points at
-- the saved inbound message and keeps short status codes only.
--
-- Two texts sent close together: each gets its own row. A late reply is only
-- written for the newest text of a conversation (the AI reads the whole
-- conversation, so that one reply covers the earlier text too), and a text
-- only counts as answered by a reply to that text or to a newer one. The
-- time each text arrived (source_created_at) is kept on the row for that.
--
-- A row that ends as failed or expired means a customer got no automated
-- answer. Staff are told once per row (reported_at).
--
-- A double text stays impossible for a reason outside this table: every send
-- goes through tenant_sms_sends, which allows one send per reply key
-- ('ai-reply:<message id>'), whoever asks and however often.
--
-- Safe to apply before the new application code (nothing uses these objects
-- until then) and safe to run more than once.

BEGIN;

CREATE TABLE IF NOT EXISTS public.ai_reply_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_message_id uuid NOT NULL UNIQUE
    REFERENCES public.messages(id) ON DELETE CASCADE,
  business_id uuid NOT NULL
    REFERENCES public.businesses(id) ON DELETE CASCADE,
  conversation_id uuid NOT NULL
    REFERENCES public.conversations(id) ON DELETE CASCADE,
  purpose text NOT NULL
    CHECK (purpose IN ('ai_reply', 'mms_fallback')),
  -- The business's own SimplAssist number the customer texted.
  business_number text NOT NULL
    CHECK (business_number ~ '^\+[1-9][0-9]{7,14}$'),
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'running', 'done', 'failed', 'expired')),
  attempts integer NOT NULL DEFAULT 0
    CHECK (attempts BETWEEN 0 AND 100),
  claim_token uuid,
  claimed_at timestamptz,
  next_attempt_at timestamptz NOT NULL DEFAULT (now() + interval '2 minutes'),
  outcome text
    CHECK (outcome IS NULL OR outcome ~ '^[a-z0-9_]{1,64}$'),
  last_error text
    CHECK (last_error IS NULL OR last_error ~ '^[a-z0-9_]{1,64}$'),
  -- When the inbound text arrived (copied from the saved message).
  source_created_at timestamptz NOT NULL,
  -- Every send key a worker of this row was about to use, each written just
  -- before sending.
  send_keys text[] NOT NULL DEFAULT '{}'::text[]
    CHECK (cardinality(send_keys) <= 50),
  -- When staff were told this row ended as failed or expired.
  reported_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  CONSTRAINT ai_reply_jobs_running_has_owner
    CHECK ((status = 'running') = (claim_token IS NOT NULL)),
  CONSTRAINT ai_reply_jobs_running_has_claim_time
    CHECK (status <> 'running' OR claimed_at IS NOT NULL),
  CONSTRAINT ai_reply_jobs_closed_has_finish_time
    CHECK ((status IN ('done', 'failed', 'expired')) = (finished_at IS NOT NULL))
);

-- Bring an earlier draft of this table (without the three columns below) up
-- to date. Does nothing on a database that never had that draft.
ALTER TABLE public.ai_reply_jobs
  ADD COLUMN IF NOT EXISTS source_created_at timestamptz,
  ADD COLUMN IF NOT EXISTS send_keys text[] NOT NULL DEFAULT '{}'::text[]
    CHECK (cardinality(send_keys) <= 50),
  ADD COLUMN IF NOT EXISTS reported_at timestamptz;
UPDATE public.ai_reply_jobs AS job
SET source_created_at = message.created_at
FROM public.messages AS message
WHERE message.id = job.source_message_id
  AND job.source_created_at IS NULL;
ALTER TABLE public.ai_reply_jobs
  ALTER COLUMN source_created_at SET NOT NULL;

COMMENT ON TABLE public.ai_reply_jobs IS
  'One row per inbound customer text that is owed an automated reply. Lets a reply interrupted by a restart, crash or error be finished later. Holds no customer number and no message text.';
COMMENT ON COLUMN public.ai_reply_jobs.status IS
  'pending = waiting for a worker; running = a worker holds it (claim_token) and refreshes claimed_at while alive; done = settled, including deliberately not replying; failed = gave up; expired = too old to answer.';
COMMENT ON COLUMN public.ai_reply_jobs.attempts IS
  'How many times a worker has started this reply. At most 3.';
COMMENT ON COLUMN public.ai_reply_jobs.claimed_at IS
  'Last sign of life from the worker that holds the row. A running row silent for 2 minutes may be taken over.';
COMMENT ON COLUMN public.ai_reply_jobs.next_attempt_at IS
  'A pending row may be picked up by the sweeper from this time on.';
COMMENT ON COLUMN public.ai_reply_jobs.outcome IS
  'Short code for how a done row was settled. Never message text.';
COMMENT ON COLUMN public.ai_reply_jobs.last_error IS
  'Short code for the most recent failure. Never message text.';
COMMENT ON COLUMN public.ai_reply_jobs.source_created_at IS
  'When the inbound text arrived. Decides which of two texts in a conversation is newer.';
COMMENT ON COLUMN public.ai_reply_jobs.send_keys IS
  'Every send key a worker of this row was about to use (for example ai-reply:<message id> or booking-summary:<draft id>:<revision>), each written just before the send. Tells a late attempt which sends belong to this text. Never a phone number or message text.';
COMMENT ON COLUMN public.ai_reply_jobs.reported_at IS
  'When staff were told that this row ended as failed or expired. NULL = not told yet.';

CREATE INDEX IF NOT EXISTS ai_reply_jobs_open
  ON public.ai_reply_jobs (created_at, id)
  WHERE status IN ('pending', 'running');
CREATE INDEX IF NOT EXISTS ai_reply_jobs_business
  ON public.ai_reply_jobs (business_id);
CREATE INDEX IF NOT EXISTS ai_reply_jobs_conversation
  ON public.ai_reply_jobs (conversation_id);
CREATE INDEX IF NOT EXISTS ai_reply_jobs_finished
  ON public.ai_reply_jobs (finished_at)
  WHERE finished_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS ai_reply_jobs_unreported
  ON public.ai_reply_jobs (finished_at, id)
  WHERE status IN ('failed', 'expired') AND reported_at IS NULL;

-- Only the server (service role) reads or writes this table. Row level
-- security with no policies keeps browser-side keys out of it, and new tables
-- get no automatic grants, so the server is given exactly what it uses.
ALTER TABLE public.ai_reply_jobs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.ai_reply_jobs FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.ai_reply_jobs TO service_role;

-- Record that an inbound text is owed a reply. Called before the provider is
-- acknowledged. A provider redelivery of the same text finds the same row.
CREATE OR REPLACE FUNCTION public.enqueue_ai_reply_job(
  p_source_message_id uuid,
  p_business_id uuid,
  p_conversation_id uuid,
  p_purpose text,
  p_business_number text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $enqueue_ai_reply_job$
DECLARE
  v_job public.ai_reply_jobs;
BEGIN
  IF p_source_message_id IS NULL OR p_business_id IS NULL
     OR p_conversation_id IS NULL
     OR p_purpose IS NULL OR p_purpose NOT IN ('ai_reply', 'mms_fallback')
     OR p_business_number IS NULL
     OR p_business_number !~ '^\+[1-9][0-9]{7,14}$' THEN
    RAISE EXCEPTION 'ai_reply_job_invalid' USING ERRCODE = '22023';
  END IF;

  -- The row is built from the saved message itself, so a job can only exist
  -- for a real inbound text of that business and conversation.
  INSERT INTO public.ai_reply_jobs (
    source_message_id, business_id, conversation_id, purpose, business_number,
    source_created_at
  )
  SELECT message.id, message.business_id, message.conversation_id,
         p_purpose, p_business_number, message.created_at
  FROM public.messages AS message
  WHERE message.id = p_source_message_id
    AND message.business_id = p_business_id
    AND message.conversation_id = p_conversation_id
    AND message.role = 'customer'
    AND message.channel = 'sms'
  ON CONFLICT (source_message_id) DO NOTHING;

  SELECT * INTO v_job
  FROM public.ai_reply_jobs AS job
  WHERE job.source_message_id = p_source_message_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ai_reply_job_source_not_found' USING ERRCODE = 'P0002';
  END IF;
  IF v_job.business_id <> p_business_id
     OR v_job.conversation_id <> p_conversation_id THEN
    RAISE EXCEPTION 'ai_reply_job_source_mismatch' USING ERRCODE = '22023';
  END IF;

  RETURN v_job.id;
END;
$enqueue_ai_reply_job$;

COMMENT ON FUNCTION public.enqueue_ai_reply_job(uuid, uuid, uuid, text, text) IS
  'Records that an inbound customer text is owed an automated reply and returns the job id. Calling it again for the same text returns the same job.';

-- The request that received the text starts the reply right away. Only a row
-- nobody has started yet can be taken this way.
CREATE OR REPLACE FUNCTION public.start_ai_reply_job(
  p_job_id uuid
) RETURNS uuid
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $start_ai_reply_job$
DECLARE
  v_token uuid;
BEGIN
  UPDATE public.ai_reply_jobs AS job
  SET status = 'running',
      attempts = job.attempts + 1,
      claim_token = gen_random_uuid(),
      claimed_at = now(),
      updated_at = now()
  WHERE job.id = p_job_id
    AND job.status = 'pending'
    AND job.attempts = 0
    AND job.created_at >= now() - interval '15 minutes'
  RETURNING job.claim_token INTO v_token;

  RETURN v_token;
END;
$start_ai_reply_job$;

COMMENT ON FUNCTION public.start_ai_reply_job(uuid) IS
  'Takes a reply nobody has started yet for immediate processing. Returns the owner token, or NULL when the row was already taken, closed, or is too old to answer.';

-- The sweeper. Closes rows that can no longer be answered, then hands out up
-- to p_limit rows that need (another) try. One statement takes each row, so
-- two sweepers running at the same moment never get the same row. It also
-- removes rows closed more than 30 days ago, which keeps the table small
-- without a separate scheduled job.
CREATE OR REPLACE FUNCTION public.claim_due_ai_reply_jobs(
  p_limit integer DEFAULT 1
) RETURNS SETOF public.ai_reply_jobs
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $claim_due_ai_reply_jobs$
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50 THEN
    RAISE EXCEPTION 'ai_reply_job_invalid_limit' USING ERRCODE = '22023';
  END IF;

  -- Housekeeping: a closed row is only useful for a short look back.
  DELETE FROM public.ai_reply_jobs AS job
  WHERE job.finished_at IS NOT NULL
    AND job.finished_at < now() - interval '30 days';

  -- Too old to answer. A row whose worker is still alive is left to finish.
  UPDATE public.ai_reply_jobs AS job
  SET status = 'expired',
      claim_token = NULL,
      last_error = coalesce(job.last_error, 'expired'),
      finished_at = now(),
      updated_at = now()
  WHERE job.status IN ('pending', 'running')
    AND job.created_at < now() - interval '15 minutes'
    AND (
      job.status = 'pending'
      OR job.claimed_at < now() - interval '2 minutes'
    );

  -- Out of tries: the last allowed worker went silent without closing it.
  UPDATE public.ai_reply_jobs AS job
  SET status = 'failed',
      claim_token = NULL,
      last_error = coalesce(job.last_error, 'attempts_exhausted'),
      finished_at = now(),
      updated_at = now()
  WHERE job.status IN ('pending', 'running')
    AND job.attempts >= 3
    AND (
      job.status = 'pending'
      OR job.claimed_at < now() - interval '2 minutes'
    );

  RETURN QUERY
  WITH due AS (
    SELECT candidate.id
    FROM public.ai_reply_jobs AS candidate
    WHERE candidate.status IN ('pending', 'running')
      AND candidate.created_at >= now() - interval '15 minutes'
      AND candidate.attempts < 3
      AND (
        (candidate.status = 'pending' AND candidate.next_attempt_at <= now())
        OR (
          candidate.status = 'running'
          AND candidate.claimed_at < now() - interval '2 minutes'
        )
      )
    ORDER BY candidate.created_at, candidate.id
    FOR UPDATE SKIP LOCKED
    LIMIT p_limit
  )
  UPDATE public.ai_reply_jobs AS job
  SET status = 'running',
      attempts = job.attempts + 1,
      claim_token = gen_random_uuid(),
      claimed_at = now(),
      updated_at = now()
  FROM due
  WHERE job.id = due.id
  RETURNING job.*;
END;
$claim_due_ai_reply_jobs$;

COMMENT ON FUNCTION public.claim_due_ai_reply_jobs(integer) IS
  'Sweeper entry point. Removes rows closed more than 30 days ago, expires rows older than 15 minutes, fails rows that used all 3 tries, then atomically takes up to p_limit rows that were never started, went silent for 2 minutes, or are due for a retry.';

-- A live worker reports in. Refused once the row was taken over or closed.
CREATE OR REPLACE FUNCTION public.heartbeat_ai_reply_job(
  p_job_id uuid,
  p_claim_token uuid
) RETURNS boolean
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $heartbeat_ai_reply_job$
BEGIN
  UPDATE public.ai_reply_jobs AS job
  SET claimed_at = now(),
      updated_at = now()
  WHERE job.id = p_job_id
    AND job.status = 'running'
    AND job.claim_token = p_claim_token;
  RETURN FOUND;
END;
$heartbeat_ai_reply_job$;

COMMENT ON FUNCTION public.heartbeat_ai_reply_job(uuid, uuid) IS
  'Refreshes the sign of life of the worker that owns a running reply. False when that worker no longer owns it.';

-- The owning worker's last step before it hands a text to the phone
-- provider: confirm it still owns the row and write down the send key it is
-- about to use. False means another worker has taken the row over (or it is
-- closed) and this worker must stop without sending. A send key is an
-- internal label such as 'ai-reply:<message id>' or
-- 'booking-summary:<draft id>:<revision>'.
CREATE OR REPLACE FUNCTION public.note_ai_reply_job_send_key(
  p_job_id uuid,
  p_claim_token uuid,
  p_send_key text
) RETURNS boolean
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $note_ai_reply_job_send_key$
BEGIN
  IF p_send_key IS NULL OR p_send_key !~ '^[a-z0-9:-]{1,120}$' THEN
    RAISE EXCEPTION 'ai_reply_job_invalid' USING ERRCODE = '22023';
  END IF;

  UPDATE public.ai_reply_jobs AS job
  SET send_keys = CASE
        WHEN p_send_key = ANY (job.send_keys) THEN job.send_keys
        ELSE job.send_keys || p_send_key
      END,
      claimed_at = now(),
      updated_at = now()
  WHERE job.id = p_job_id
    AND job.status = 'running'
    AND job.claim_token = p_claim_token;
  RETURN FOUND;
END;
$note_ai_reply_job_send_key$;

COMMENT ON FUNCTION public.note_ai_reply_job_send_key(uuid, uuid, text) IS
  'Called by the owning worker just before it sends: records the send key it is about to use and counts as a sign of life. False when that worker no longer owns the row and must not send.';

-- Rows that ended as failed or expired and that staff have not been told
-- about yet. Each row is handed out once.
CREATE OR REPLACE FUNCTION public.take_unreported_ai_reply_job_failures(
  p_limit integer DEFAULT 20
) RETURNS SETOF public.ai_reply_jobs
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $take_unreported_ai_reply_job_failures$
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'ai_reply_job_invalid_limit' USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
  WITH unreported AS (
    SELECT candidate.id
    FROM public.ai_reply_jobs AS candidate
    WHERE candidate.status IN ('failed', 'expired')
      AND candidate.reported_at IS NULL
    ORDER BY candidate.finished_at, candidate.id
    FOR UPDATE SKIP LOCKED
    LIMIT p_limit
  )
  UPDATE public.ai_reply_jobs AS job
  SET reported_at = now()
  FROM unreported
  WHERE job.id = unreported.id
  RETURNING job.*;
END;
$take_unreported_ai_reply_job_failures$;

COMMENT ON FUNCTION public.take_unreported_ai_reply_job_failures(integer) IS
  'Returns up to p_limit rows that ended as failed or expired and marks them as reported, so staff are told about each unanswered text once.';

-- Close a reply. Only the worker that owns the row can.
CREATE OR REPLACE FUNCTION public.finish_ai_reply_job(
  p_job_id uuid,
  p_claim_token uuid,
  p_status text,
  p_code text
) RETURNS boolean
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $finish_ai_reply_job$
BEGIN
  IF p_status IS NULL OR p_status NOT IN ('done', 'failed')
     OR p_code IS NULL OR p_code !~ '^[a-z0-9_]{1,64}$' THEN
    RAISE EXCEPTION 'ai_reply_job_invalid' USING ERRCODE = '22023';
  END IF;

  UPDATE public.ai_reply_jobs AS job
  SET status = p_status,
      outcome = CASE WHEN p_status = 'done' THEN p_code ELSE job.outcome END,
      last_error = CASE WHEN p_status = 'failed' THEN p_code ELSE job.last_error END,
      claim_token = NULL,
      finished_at = now(),
      updated_at = now()
  WHERE job.id = p_job_id
    AND job.status = 'running'
    AND job.claim_token = p_claim_token;
  RETURN FOUND;
END;
$finish_ai_reply_job$;

COMMENT ON FUNCTION public.finish_ai_reply_job(uuid, uuid, text, text) IS
  'Closes a running reply as done or failed with a short code. False when the caller no longer owns the row.';

-- Hand a reply back for a later try. p_refund_attempt = true is for a wait
-- that did no work (for example waiting to learn whether an earlier send was
-- accepted), so it does not use up one of the 3 tries.
CREATE OR REPLACE FUNCTION public.release_ai_reply_job(
  p_job_id uuid,
  p_claim_token uuid,
  p_code text,
  p_retry_after_seconds integer DEFAULT 120,
  p_refund_attempt boolean DEFAULT false
) RETURNS text
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $release_ai_reply_job$
DECLARE
  v_status text;
BEGIN
  IF p_code IS NULL OR p_code !~ '^[a-z0-9_]{1,64}$'
     OR p_retry_after_seconds IS NULL
     OR p_retry_after_seconds NOT BETWEEN 0 AND 900
     OR p_refund_attempt IS NULL THEN
    RAISE EXCEPTION 'ai_reply_job_invalid' USING ERRCODE = '22023';
  END IF;

  UPDATE public.ai_reply_jobs AS job
  SET status = CASE
        WHEN NOT p_refund_attempt AND job.attempts >= 3 THEN 'failed'
        ELSE 'pending'
      END,
      attempts = CASE
        WHEN p_refund_attempt THEN greatest(job.attempts - 1, 0)
        ELSE job.attempts
      END,
      finished_at = CASE
        WHEN NOT p_refund_attempt AND job.attempts >= 3 THEN now()
        ELSE NULL
      END,
      claim_token = NULL,
      last_error = p_code,
      next_attempt_at = now() + make_interval(secs => p_retry_after_seconds),
      updated_at = now()
  WHERE job.id = p_job_id
    AND job.status = 'running'
    AND job.claim_token = p_claim_token
  RETURNING job.status INTO v_status;

  RETURN v_status;
END;
$release_ai_reply_job$;

COMMENT ON FUNCTION public.release_ai_reply_job(uuid, uuid, text, integer, boolean) IS
  'Hands a running reply back after a failed try. Returns pending (will be retried after the wait), failed (all 3 tries used), or NULL when the caller no longer owns the row.';

REVOKE ALL ON FUNCTION public.enqueue_ai_reply_job(uuid, uuid, uuid, text, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.start_ai_reply_job(uuid)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.claim_due_ai_reply_jobs(integer)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.heartbeat_ai_reply_job(uuid, uuid)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.note_ai_reply_job_send_key(uuid, uuid, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.take_unreported_ai_reply_job_failures(integer)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.finish_ai_reply_job(uuid, uuid, text, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.release_ai_reply_job(uuid, uuid, text, integer, boolean)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enqueue_ai_reply_job(uuid, uuid, uuid, text, text)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.start_ai_reply_job(uuid)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.claim_due_ai_reply_jobs(integer)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.heartbeat_ai_reply_job(uuid, uuid)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.note_ai_reply_job_send_key(uuid, uuid, text)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.take_unreported_ai_reply_job_failures(integer)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.finish_ai_reply_job(uuid, uuid, text, text)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.release_ai_reply_job(uuid, uuid, text, integer, boolean)
  TO service_role;

-- Account deletion. The three foreign keys above cascade, so deleting a
-- business, a conversation or a message never gets blocked by this table and
-- takes its rows along. Account deletion also clears owner_id on the business
-- row before the rest is removed; drop the rows at that moment too, so no
-- reply is retried for, and nothing is left behind from, a deleted account.
CREATE OR REPLACE FUNCTION public.scrub_ai_reply_jobs_business_data()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $scrub_ai_reply_jobs_business_data$
BEGIN
  IF old.owner_id IS NOT NULL AND new.owner_id IS NULL THEN
    DELETE FROM public.ai_reply_jobs WHERE business_id = new.id;
  END IF;
  RETURN new;
END;
$scrub_ai_reply_jobs_business_data$;

REVOKE ALL ON FUNCTION public.scrub_ai_reply_jobs_business_data()
  FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS scrub_ai_reply_jobs_on_business_cleanup
  ON public.businesses;
CREATE TRIGGER scrub_ai_reply_jobs_on_business_cleanup
  AFTER UPDATE OF owner_id ON public.businesses
  FOR EACH ROW EXECUTE FUNCTION public.scrub_ai_reply_jobs_business_data();

COMMIT;
