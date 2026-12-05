BEGIN;

CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS dblink WITH SCHEMA extensions;

SET LOCAL search_path = public, extensions;

-- This test commits a few throwaway rows through dblink so that independent
-- transactions can really contend for the same event. Refuse any database
-- that is not a disposable local one, even if the file is run by hand.
DO $require_disposable_local_database$
DECLARE
  v_server_address inet := inet_server_addr();
  v_known_local_jwt boolean := current_setting(
    'app.settings.jwt_secret',
    true
  ) = 'super-secret-jwt-token-with-at-least-32-characters-long';
  v_explicit_disposable_attestation boolean := current_setting(
    'simplassist.disposable_test_database',
    true
  ) = 'on';
BEGIN
  IF current_database() <> 'postgres'
     OR current_user <> 'postgres'
     OR current_setting('port') <> '5432'
     OR NOT (
       v_server_address IS NULL
       OR v_server_address <<= inet '127.0.0.0/8'
       OR v_server_address <<= inet '10.0.0.0/8'
       OR v_server_address <<= inet '172.16.0.0/12'
       OR v_server_address <<= inet '192.168.0.0/16'
       OR v_server_address <<= inet '::1/128'
       OR v_server_address <<= inet 'fc00::/7'
     )
     OR NOT (
       (
         current_setting('data_directory') = '/var/lib/postgresql/data'
         AND v_known_local_jwt
       )
       OR v_explicit_disposable_attestation
     ) THEN
    RAISE EXCEPTION
      'test_webhook_claim_takeover_concurrency_requires_disposable_local_database'
      USING ERRCODE = '55000';
  END IF;
END;
$require_disposable_local_database$;

SELECT no_plan();

-- Every row this test commits starts with this prefix and is deleted at the
-- end (and at the start, in case an earlier run was interrupted).
CREATE FUNCTION pg_temp.claim_sql(p_event_id text, p_seconds integer)
RETURNS text LANGUAGE sql AS $$
  SELECT format(
    'SELECT outcome || '':'' || reclaimed::text FROM public.claim_messaging_webhook_event_within(%L, %s)',
    p_event_id, p_seconds
  );
$$;

-- Connect back to this same server by the address this session reached it
-- on, so the test runs in any local stack whatever its container is called.
-- (The loopback address will not do: it needs no password, and a role that
-- is not a superuser may only open a link that is password-checked.)
CREATE FUNCTION pg_temp.link() RETURNS text LANGUAGE sql AS $$
  SELECT format(
    'host=%s port=5432 dbname=postgres user=postgres password=postgres',
    coalesce(host(inet_server_addr()), 'supabase_db_SimplAssist')
  );
$$;
SELECT dblink_connect('tw_setup', pg_temp.link());
SELECT dblink_connect('tw_a', pg_temp.link());
SELECT dblink_connect('tw_b', pg_temp.link());

SELECT dblink_exec('tw_setup', $$DELETE FROM public.processed_webhook_events WHERE event_id LIKE 'tw-race:%'$$);

-- 1. Two deliveries race to take over the same abandoned claim. Exactly one
--    wins; the other is told the event is in progress.
SELECT dblink_exec('tw_setup', $$
  INSERT INTO public.processed_webhook_events
    (event_id, processing_status, claim_token, claimed_at, completed_at)
  VALUES
    ('tw-race:takeover', 'in_progress', gen_random_uuid(), now() - interval '1 minute', NULL)
$$);
SELECT dblink_exec('tw_a', 'BEGIN');
SELECT is(
  (SELECT r FROM dblink('tw_a', pg_temp.claim_sql('tw-race:takeover', 20)) AS t(r text)),
  'claimed:true', 'the first of two racing deliveries takes the abandoned claim over');
SELECT dblink_send_query('tw_b', pg_temp.claim_sql('tw-race:takeover', 20));
SELECT pg_sleep(0.4);
SELECT is(dblink_is_busy('tw_b'), 1, 'the second delivery waits for the first to settle');
SELECT dblink_exec('tw_a', 'COMMIT');
SELECT is(
  (SELECT r FROM dblink_get_result('tw_b') AS t(r text)),
  'in_progress:false', 'and is then told the event is in progress, not handed a second claim');
SELECT count(*) FROM dblink_get_result('tw_b') AS t(r text);
SELECT is(
  (SELECT n FROM dblink('tw_setup', $$SELECT count(*) FROM public.processed_webhook_events WHERE event_id = 'tw-race:takeover'$$) AS t(n bigint)),
  1::bigint, 'one row, one holder');

-- 2. The first racer's takeover never commits (its process died). The waiting
--    delivery then takes the claim over itself.
SELECT dblink_exec('tw_setup', $$
  UPDATE public.processed_webhook_events
  SET claimed_at = now() - interval '1 minute'
  WHERE event_id = 'tw-race:takeover'
$$);
SELECT dblink_exec('tw_a', 'BEGIN');
SELECT is(
  (SELECT r FROM dblink('tw_a', pg_temp.claim_sql('tw-race:takeover', 20)) AS t(r text)),
  'claimed:true', 'a takeover starts');
SELECT dblink_send_query('tw_b', pg_temp.claim_sql('tw-race:takeover', 20));
SELECT pg_sleep(0.4);
SELECT is(dblink_is_busy('tw_b'), 1, 'the next delivery waits');
SELECT dblink_exec('tw_a', 'ROLLBACK');
SELECT is(
  (SELECT r FROM dblink_get_result('tw_b') AS t(r text)),
  'claimed:true', 'when that takeover is lost, the waiting delivery takes over instead');
SELECT count(*) FROM dblink_get_result('tw_b') AS t(r text);

-- 3. Two deliveries of a brand-new event arrive together. One claims it; the
--    other is told it is in progress. Neither is called a takeover.
SELECT dblink_exec('tw_a', 'BEGIN');
SELECT is(
  (SELECT r FROM dblink('tw_a', pg_temp.claim_sql('tw-race:new', 20)) AS t(r text)),
  'claimed:false', 'the first delivery of a new event claims it');
SELECT dblink_send_query('tw_b', pg_temp.claim_sql('tw-race:new', 20));
SELECT pg_sleep(0.4);
SELECT is(dblink_is_busy('tw_b'), 1, 'a simultaneous duplicate waits');
SELECT dblink_exec('tw_a', 'COMMIT');
SELECT is(
  (SELECT r FROM dblink_get_result('tw_b') AS t(r text)),
  'in_progress:false', 'and is told the event is in progress');
SELECT count(*) FROM dblink_get_result('tw_b') AS t(r text);

-- 4. The release race. The holder of an OLD claim fails and releases while a
--    duplicate is in the middle of claiming. The duplicate must come out as a
--    brand-new claim, never as a takeover, so that it handles the event fully.
SELECT dblink_exec('tw_setup', $$
  INSERT INTO public.processed_webhook_events
    (event_id, processing_status, claim_token, claimed_at, completed_at)
  VALUES
    ('tw-race:release', 'in_progress', '00000000-0000-4000-a000-0000000000aa', now() - interval '10 seconds', NULL)
$$);
SELECT dblink_exec('tw_a', 'BEGIN');
SELECT is(
  (SELECT r FROM dblink('tw_a', $$SELECT public.release_messaging_webhook_claim('tw-race:release', '00000000-0000-4000-a000-0000000000aa')$$) AS t(r boolean)),
  true, 'the slow first delivery starts releasing its claim');
SELECT dblink_send_query('tw_b', pg_temp.claim_sql('tw-race:release', 20));
SELECT pg_sleep(0.4);
SELECT is(dblink_is_busy('tw_b'), 1, 'the duplicate waits for the release');
SELECT dblink_exec('tw_a', 'COMMIT');
SELECT is(
  (SELECT r FROM dblink_get_result('tw_b') AS t(r text)),
  'claimed:false', 'after the release the duplicate holds a brand-new claim, not a takeover');
SELECT count(*) FROM dblink_get_result('tw_b') AS t(r text);

-- 5. The same race when the released claim was already past the window: the
--    duplicate first tries to take it over, loses the row to the release, and
--    must still come out as a brand-new claim.
SELECT dblink_exec('tw_setup', $$
  INSERT INTO public.processed_webhook_events
    (event_id, processing_status, claim_token, claimed_at, completed_at)
  VALUES
    ('tw-race:release-old', 'in_progress', '00000000-0000-4000-a000-0000000000bb', now() - interval '5 minutes', NULL)
$$);
SELECT dblink_exec('tw_a', 'BEGIN');
SELECT is(
  (SELECT r FROM dblink('tw_a', $$SELECT public.release_messaging_webhook_claim('tw-race:release-old', '00000000-0000-4000-a000-0000000000bb')$$) AS t(r boolean)),
  true, 'a long-running first delivery starts releasing its claim');
SELECT dblink_send_query('tw_b', pg_temp.claim_sql('tw-race:release-old', 20));
SELECT pg_sleep(0.4);
SELECT is(dblink_is_busy('tw_b'), 1, 'the duplicate waits for the release');
SELECT dblink_exec('tw_a', 'COMMIT');
SELECT is(
  (SELECT r FROM dblink_get_result('tw_b') AS t(r text)),
  'claimed:false', 'a claim that was released is never reported as a takeover, even when it was old');
SELECT count(*) FROM dblink_get_result('tw_b') AS t(r text);

-- Clean up everything this test committed.
SELECT dblink_exec('tw_setup', $$DELETE FROM public.processed_webhook_events WHERE event_id LIKE 'tw-race:%'$$);
SELECT is(
  (SELECT n FROM dblink('tw_setup', $$SELECT count(*) FROM public.processed_webhook_events WHERE event_id LIKE 'tw-race:%'$$) AS t(n bigint)),
  0::bigint, 'the test leaves no rows behind');
SELECT dblink_disconnect('tw_a');
SELECT dblink_disconnect('tw_b');
SELECT dblink_disconnect('tw_setup');

SELECT * FROM finish();
ROLLBACK;
