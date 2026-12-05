-- Webhook events are claimed before they are handled and marked complete
-- afterwards, so a process that dies part-way leaves an unfinished claim that
-- a later redelivery can take over. Until now that takeover always waited two
-- minutes (claim_messaging_webhook_event, migration 031).
--
-- Two minutes is too long for the phone-call events that only record an
-- outcome (call ended, voicemail saved). They finish in seconds, and the
-- carrier may stop redelivering before two minutes have passed, in which case
-- a crashed event was never picked up again and the caller never got the
-- missed-call text.
--
-- This adds a second claim function that lets the caller choose the waiting
-- time, and that also says whether the claim was a takeover. It does not
-- change the existing function, the table, or any stored row:
--   * claim_messaging_webhook_event keeps its fixed two-minute behaviour for
--     the text-message webhook and for application code that is live today.
--   * the new function reads and writes the same rows in the same way, so
--     both can be used side by side on the same table.
--
-- Safe to apply before the new application code (nothing calls the new
-- function yet) and safe to apply after it (the new code falls back to the
-- existing function until this one exists). Safe to run more than once.

BEGIN;

CREATE OR REPLACE FUNCTION public.claim_messaging_webhook_event_within(
  p_event_id text,
  p_takeover_seconds integer
) RETURNS TABLE(outcome text, token uuid, reclaimed boolean)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $claim_messaging_webhook_event_within$
DECLARE
  v_token uuid := gen_random_uuid();
  v_status text;
BEGIN
  IF p_event_id IS NULL OR btrim(p_event_id) = '' THEN
    RAISE EXCEPTION 'event id is required' USING ERRCODE = '22023';
  END IF;

  -- Bounded on purpose. Too short and a handler that is merely slow is run a
  -- second time alongside itself; too long and the claim is never retaken.
  IF p_takeover_seconds IS NULL
     OR p_takeover_seconds < 5
     OR p_takeover_seconds > 600 THEN
    RAISE EXCEPTION 'takeover window must be between 5 and 600 seconds'
      USING ERRCODE = '22023';
  END IF;

  LOOP
    -- 1. A brand-new event: this caller is the first to see it.
    INSERT INTO public.processed_webhook_events (
      event_id,
      processed_at,
      processing_status,
      claim_token,
      claimed_at,
      completed_at
    ) VALUES (
      p_event_id,
      now(),
      'in_progress',
      v_token,
      now(),
      NULL
    )
    ON CONFLICT (event_id) DO NOTHING;

    IF FOUND THEN
      RETURN QUERY SELECT 'claimed'::text, v_token, false;
      RETURN;
    END IF;

    -- 2. An unfinished claim that has waited long enough: take it over. The
    --    condition is re-checked under the row lock, so of two callers racing
    --    for the same abandoned claim exactly one wins. A fresh holder and a
    --    completed event are never overwritten.
    UPDATE public.processed_webhook_events AS claimed_event
    SET processed_at = now(),
        processing_status = 'in_progress',
        claim_token = v_token,
        claimed_at = now(),
        completed_at = NULL
    WHERE claimed_event.event_id = p_event_id
      AND claimed_event.processing_status = 'in_progress'
      AND (
        claimed_event.claimed_at IS NULL
        OR claimed_event.claimed_at
             < now() - make_interval(secs => p_takeover_seconds)
      );

    IF FOUND THEN
      RETURN QUERY SELECT 'claimed'::text, v_token, true;
      RETURN;
    END IF;

    -- 3. Someone else holds it, or it is finished.
    SELECT event.processing_status
    INTO v_status
    FROM public.processed_webhook_events AS event
    WHERE event.event_id = p_event_id;

    -- The holder released (deleted) the row between the steps above and this
    -- read. Start again: the insert will now succeed as a brand-new claim.
    IF NOT FOUND THEN
      CONTINUE;
    END IF;

    IF v_status = 'completed' THEN
      RETURN QUERY SELECT 'completed'::text, NULL::uuid, false;
    ELSE
      RETURN QUERY SELECT 'in_progress'::text, NULL::uuid, false;
    END IF;
    RETURN;
  END LOOP;
END;
$claim_messaging_webhook_event_within$;

COMMENT ON FUNCTION public.claim_messaging_webhook_event_within(text, integer) IS
  'Atomically claims a webhook event, taking over an unfinished claim older than p_takeover_seconds (5 to 600). claimed = handle it with the returned token (reclaimed = true when an earlier delivery left it unfinished); completed = already handled, acknowledge; in_progress = another delivery holds it, ask the sender to retry. Finish with complete_messaging_webhook_event or release_messaging_webhook_claim.';

REVOKE ALL ON FUNCTION public.claim_messaging_webhook_event_within(text, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_messaging_webhook_event_within(text, integer)
  TO service_role;

COMMIT;
