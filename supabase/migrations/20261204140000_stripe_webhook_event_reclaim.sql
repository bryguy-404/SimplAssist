-- A Stripe event whose handler was cut off part-way (a deploy restart, a
-- crash, a lost database connection while recording the failure) left a row
-- that was neither processed nor failed. Every later Stripe retry of that
-- event was then acknowledged as a duplicate, Stripe stopped retrying, and
-- the event (for example a paid checkout) was never applied.
--
-- This adds an ownership stamp to each claim so that:
--   * a retry that arrives while the first attempt is still running is told
--     to come back later instead of being acknowledged,
--   * an attempt that has shown no result for 10 minutes can be taken over,
--   * only the attempt that holds the claim can mark the event processed or
--     failed,
--   * an attempt that is a retry or a takeover is told so, because the copy
--     of the subscription inside an old event may be out of date by then.
--
-- Safe to apply before the new application code: the code that is live today
-- keeps working unchanged (its inserts pick up the column defaults).
-- The new application code requires this migration.

BEGIN;

ALTER TABLE public.stripe_webhook_events
  ADD COLUMN IF NOT EXISTS claimed_at timestamptz,
  ADD COLUMN IF NOT EXISTS claim_token uuid,
  ADD COLUMN IF NOT EXISTS claim_attempts integer NOT NULL DEFAULT 1;

-- Existing rows were claimed when they were received.
UPDATE public.stripe_webhook_events
SET claimed_at = received_at
WHERE claimed_at IS NULL;

ALTER TABLE public.stripe_webhook_events
  ALTER COLUMN claimed_at SET DEFAULT now(),
  ALTER COLUMN claimed_at SET NOT NULL;

COMMENT ON COLUMN public.stripe_webhook_events.claimed_at IS
  'When the current (or last) processing attempt took this event. An unprocessed, unfailed row older than 10 minutes may be taken over.';
COMMENT ON COLUMN public.stripe_webhook_events.claim_token IS
  'Identifies the attempt that owns this event. Only that attempt may mark it processed or failed. NULL on rows written before this column existed.';

COMMENT ON COLUMN public.stripe_webhook_events.claim_attempts IS
  'How many attempts have taken this event. Above 1 means the current attempt is a retry or a takeover.';

-- Only the server (service role) reads or writes this table. Row level
-- security with no policies keeps browser-side keys out of it, and the
-- table privileges are removed from them as well.
ALTER TABLE public.stripe_webhook_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.stripe_webhook_events
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.claim_stripe_webhook_event(
  p_event_id text,
  p_event_type text
) RETURNS TABLE(outcome text, token uuid, reclaimed boolean)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $claim_stripe_webhook_event$
DECLARE
  v_token uuid := gen_random_uuid();
  v_processed_at timestamptz;
  v_attempts integer := 0;
BEGIN
  IF p_event_id IS NULL OR btrim(p_event_id) = ''
     OR p_event_type IS NULL OR btrim(p_event_type) = '' THEN
    RAISE EXCEPTION 'stripe event id and type are required'
      USING ERRCODE = '22023';
  END IF;

  LOOP
    v_attempts := v_attempts + 1;

    -- INSERT takes a first claim. The conditional conflict update takes over
    -- only an attempt that recorded a failure or has gone quiet; a processed
    -- event or a live attempt is never overwritten. One statement, so two
    -- simultaneous retries cannot both win.
    RETURN QUERY
    INSERT INTO public.stripe_webhook_events AS claimed_event (
      id,
      event_type,
      claimed_at,
      claim_token
    ) VALUES (
      p_event_id,
      p_event_type,
      now(),
      v_token
    )
    ON CONFLICT (id) DO UPDATE
    SET processing_error = NULL,
        claimed_at = now(),
        claim_token = v_token,
        claim_attempts = claimed_event.claim_attempts + 1
    WHERE claimed_event.processed_at IS NULL
      AND (
        claimed_event.processing_error IS NOT NULL
        OR claimed_event.claimed_at < now() - interval '10 minutes'
      )
    RETURNING
      'claimed'::text,
      claimed_event.claim_token,
      claimed_event.claim_attempts > 1;

    IF FOUND THEN
      RETURN;
    END IF;

    SELECT event.processed_at
    INTO v_processed_at
    FROM public.stripe_webhook_events AS event
    WHERE event.id = p_event_id;

    IF NOT FOUND THEN
      -- The row vanished between the conflict and this read. Try the insert
      -- again rather than report a claim that no longer exists.
      IF v_attempts >= 3 THEN
        RAISE EXCEPTION 'stripe event claim could not settle for %', p_event_id
          USING ERRCODE = '40001';
      END IF;
      CONTINUE;
    END IF;

    IF v_processed_at IS NOT NULL THEN
      RETURN QUERY SELECT 'completed'::text, NULL::uuid, false;
    ELSE
      RETURN QUERY SELECT 'in_progress'::text, NULL::uuid, false;
    END IF;
    RETURN;
  END LOOP;
END;
$claim_stripe_webhook_event$;

COMMENT ON FUNCTION public.claim_stripe_webhook_event(text, text) IS
  'Atomically claims a Stripe webhook event. claimed = process it with the returned token (reclaimed = true when this is a retry or a takeover, so the event payload may be out of date); completed = already processed, acknowledge; in_progress = another attempt holds it, ask Stripe to retry.';

REVOKE ALL ON FUNCTION public.claim_stripe_webhook_event(text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_stripe_webhook_event(text, text)
  TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE
  ON TABLE public.stripe_webhook_events TO service_role;

COMMIT;
