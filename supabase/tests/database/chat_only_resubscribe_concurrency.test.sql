BEGIN;

CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS dblink WITH SCHEMA extensions;
SET LOCAL search_path = public, extensions;
SET LOCAL statement_timeout = '60s';

-- Chat Only re-subscribe under real row-lock contention. dblink workers
-- commit outside this pgTAP transaction, so refuse every database except the
-- disposable local Supabase instance (or an explicitly attested disposable
-- runner), exactly like the migration-064 concurrency suite.
DO $require_disposable_local_database$
DECLARE
  v_server_address inet := inet_server_addr();
  v_known_local_jwt boolean := current_setting(
    'app.settings.jwt_secret', true
  ) = 'super-secret-jwt-token-with-at-least-32-characters-long';
  v_explicit_disposable_attestation boolean := current_setting(
    'simplassist.disposable_test_database', true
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
      'test_chat_only_resubscribe_concurrency_requires_disposable_local_database'
      USING ERRCODE = '55000';
  END IF;
END;
$require_disposable_local_database$;

SELECT plan(30);

SELECT extensions.dblink_connect(
  connection_name,
  'host=supabase_db_SimplAssist port=' || current_setting('port') ||
  ' dbname=' || current_database() || ' user=' || current_user ||
  ' password=postgres'
)
FROM unnest(ARRAY['chat_resub_setup', 'chat_resub_a', 'chat_resub_b'])
  AS connection_name;

SELECT extensions.dblink_exec(
  connection_name,
  'SET statement_timeout = ''20s''; SET lock_timeout = ''10s'''
)
FROM unnest(ARRAY['chat_resub_setup', 'chat_resub_a', 'chat_resub_b'])
  AS connection_name;

-- Exact synthetic rows only. Attempts go first; their retirements follow.
CREATE FUNCTION pg_temp.chat_resub_cleanup_sql()
RETURNS text
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT $cleanup_sql$
    DELETE FROM public.chat_only_checkout_attempts
    WHERE business_id IN (
      SELECT id FROM public.businesses
      WHERE owner_id = '00000000-0000-4000-b205-000000000001'
    );
    DELETE FROM public.businesses
    WHERE owner_id = '00000000-0000-4000-b205-000000000001';
    DELETE FROM auth.users
    WHERE id = '00000000-0000-4000-b205-000000000001'
      AND email = 'chat-resubscribe-race-b205@example.test';
  $cleanup_sql$
$$;

-- Remove only exact fixtures left by an interrupted disposable run.
SELECT extensions.dblink_exec(
  'chat_resub_setup', pg_temp.chat_resub_cleanup_sql()
);

-- Five businesses, each with one paid-then-ended first generation built with
-- the real functions: attempt completed, subscription row canceled.
SELECT extensions.dblink_exec('chat_resub_setup', $fixture_sql$
  INSERT INTO auth.users (id, email)
  VALUES (
    '00000000-0000-4000-b205-000000000001',
    'chat-resubscribe-race-b205@example.test'
  );

  UPDATE public.businesses
  SET id = '10000000-0000-4000-b205-000000000001',
      name = 'Chat Resubscribe Race 1',
      slug = 'chat-resubscribe-race-b205-1',
      onboarding_selected_plan = 'chat_only'
  WHERE owner_id = '00000000-0000-4000-b205-000000000001';

  INSERT INTO public.businesses (
    id, owner_id, name, business_type, slug, onboarding_selected_plan,
    billing_mode
  )
  SELECT
    ('10000000-0000-4000-b205-00000000000' || n)::uuid,
    '00000000-0000-4000-b205-000000000001',
    'Chat Resubscribe Race ' || n,
    'general',
    'chat-resubscribe-race-b205-' || n,
    'chat_only',
    'stripe'
  FROM generate_series(2, 5) AS n;

  DO $build$
  DECLARE
    v_number integer;
    v_business uuid;
    v_token uuid;
    v_decision jsonb;
    v_attempt uuid;
    v_expires timestamptz;
    v_status text;
  BEGIN
    FOR v_number IN 1..5 LOOP
      v_business := ('10000000-0000-4000-b205-00000000000' || v_number)::uuid;
      v_token := ('30000000-0000-4000-b205-00000000000' || v_number)::uuid;
      v_decision := public.acquire_chat_only_checkout_attempt(
        v_business, 'price_chat_race', repeat('a', 64), v_token
      );
      IF v_decision->>'status' IS DISTINCT FROM 'create' THEN
        RAISE EXCEPTION 'fixture acquire %: %', v_number, v_decision;
      END IF;
      v_attempt := (v_decision->>'attempt_id')::uuid;
      v_expires := (v_decision->>'checkout_session_expires_at')::timestamptz;
      IF NOT public.record_chat_only_checkout_session(
        v_attempt, v_token, 'cs_race_gen1_' || v_number, NULL,
        'https://checkout.stripe.test/cs_race_gen1_' || v_number, v_expires
      ) THEN
        RAISE EXCEPTION 'fixture record %', v_number;
      END IF;
      FOREACH v_status IN ARRAY ARRAY['active', 'canceled'] LOOP
        IF NOT public.sync_chat_only_subscription_from_attempt(
          v_business, v_attempt, repeat('a', 64), v_expires,
          'cus_RaceGen1x' || v_number, 'sub_RaceGen1x' || v_number, v_status,
          now() - interval '1 day', now() + interval '29 days',
          'price_chat_race', 'cs_race_gen1_' || v_number, false,
          clock_timestamp()
        ) THEN
          RAISE EXCEPTION 'fixture sync % %', v_number, v_status;
        END IF;
      END LOOP;
    END LOOP;
  END;
  $build$;
$fixture_sql$);

CREATE FUNCTION pg_temp.race_business(p_number integer)
RETURNS uuid
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT ('10000000-0000-4000-b205-00000000000' || p_number)::uuid
$$;

CREATE FUNCTION pg_temp.race_attempt(p_number integer)
RETURNS uuid
LANGUAGE sql
STABLE
AS $$
  SELECT attempt.id
  FROM public.chat_only_checkout_attempts AS attempt
  WHERE attempt.business_id = pg_temp.race_business(p_number)
    AND attempt.stripe_checkout_session_id = 'cs_race_gen1_' || p_number
$$;

CREATE FUNCTION pg_temp.race_retire_sql(p_number integer, p_status text)
RETURNS text
LANGUAGE sql
STABLE
AS $$
  SELECT format(
    'SELECT public.retire_chat_only_checkout_attempt(%L, %L, %L, %L, %L, NULL, NULL)',
    pg_temp.race_business(p_number),
    pg_temp.race_attempt(p_number),
    'sub_RaceGen1x' || p_number,
    'cus_RaceGen1x' || p_number,
    p_status
  )
$$;

CREATE FUNCTION pg_temp.race_acquire_sql(p_number integer, p_token text)
RETURNS text
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT format(
    'SELECT public.acquire_chat_only_checkout_attempt(%L, %L, %L, %L)',
    pg_temp.race_business(p_number), 'price_chat_race', repeat('a', 64),
    p_token
  )
$$;

-- A Stripe event for the first-generation subscription through the Chat Only
-- sync wrapper.
CREATE FUNCTION pg_temp.race_old_event_sql(p_number integer, p_status text)
RETURNS text
LANGUAGE sql
STABLE
AS $$
  SELECT format(
    'SELECT public.sync_chat_only_subscription_from_attempt(%L, %L, %L, %L::timestamptz, %L, %L, %L, now() - interval ''1 day'', now() + interval ''29 days'', %L, %L, false, clock_timestamp())',
    pg_temp.race_business(p_number),
    attempt.id,
    repeat('a', 64),
    attempt.checkout_session_expires_at,
    'cus_RaceGen1x' || p_number,
    'sub_RaceGen1x' || p_number,
    p_status,
    'price_chat_race',
    'cs_race_gen1_' || p_number
  )
  FROM public.chat_only_checkout_attempts AS attempt
  WHERE attempt.id = pg_temp.race_attempt(p_number)
$$;

SELECT is(
  (
    SELECT count(*)::integer
    FROM generate_series(1, 5) AS n
    WHERE public.chat_only_reacquisition_decision(pg_temp.race_business(n))
            ->>'decision' = 'retirement_required'
  ),
  5,
  'every fixture is an ended first generation that still needs retirement'
);

-- ---------------------------------------------------------------------------
-- 1. Two re-subscribe requests at once create exactly one new attempt
-- ---------------------------------------------------------------------------

SELECT ok(result, 'fixture 1 is retired')
FROM extensions.dblink(
  'chat_resub_setup', pg_temp.race_retire_sql(1, 'canceled')
) AS r(result boolean);

SELECT extensions.dblink_exec('chat_resub_a', 'BEGIN');
SELECT is(
  result->>'status', 'create',
  'the first re-subscribe request creates the new attempt'
)
FROM extensions.dblink(
  'chat_resub_a',
  pg_temp.race_acquire_sql(1, '40000000-0000-4000-b205-00000000000a')
) AS r(result jsonb);
SELECT extensions.dblink_send_query(
  'chat_resub_b',
  pg_temp.race_acquire_sql(1, '40000000-0000-4000-b205-00000000000b')
);
SELECT pg_sleep(0.2);
SELECT is(
  extensions.dblink_is_busy('chat_resub_b'), 1,
  'the second re-subscribe request waits on the business lock'
);
SELECT extensions.dblink_exec('chat_resub_a', 'COMMIT');
SELECT is(
  result->>'status', 'in_progress',
  'the waiting request sees the first one''s attempt instead of creating another'
)
FROM extensions.dblink_get_result('chat_resub_b') AS r(result jsonb);
SELECT * FROM extensions.dblink_get_result('chat_resub_b') AS r(result jsonb);
SELECT is(
  (
    SELECT count(*)::integer
    FROM public.chat_only_checkout_attempts
    WHERE business_id = pg_temp.race_business(1)
      AND state IN ('creating', 'open')
  ),
  1,
  'exactly one live attempt exists after the race'
);
SELECT is(
  (
    SELECT count(*)::integer
    FROM public.chat_only_checkout_attempts
    WHERE business_id = pg_temp.race_business(1)
  ),
  2,
  'the business has the retired attempt and one new attempt, nothing else'
);

-- ---------------------------------------------------------------------------
-- 2. An acquisition racing the retirement waits and then sees it
-- ---------------------------------------------------------------------------

SELECT is(
  result->>'status', 'unavailable',
  'without a retirement the acquisition is refused'
)
FROM extensions.dblink(
  'chat_resub_b',
  pg_temp.race_acquire_sql(2, '40000000-0000-4000-b205-00000000000c')
) AS r(result jsonb);

SELECT extensions.dblink_exec('chat_resub_a', 'BEGIN');
SELECT ok(result, 'the retirement is written but not yet committed')
FROM extensions.dblink(
  'chat_resub_a', pg_temp.race_retire_sql(2, 'canceled')
) AS r(result boolean);
SELECT extensions.dblink_send_query(
  'chat_resub_b',
  pg_temp.race_acquire_sql(2, '40000000-0000-4000-b205-00000000000c')
);
SELECT pg_sleep(0.2);
SELECT is(
  extensions.dblink_is_busy('chat_resub_b'), 1,
  'the acquisition waits for the retirement transaction'
);
SELECT extensions.dblink_exec('chat_resub_a', 'COMMIT');
SELECT is(
  result->>'status', 'create',
  'after the retirement commits, the waiting acquisition may create'
)
FROM extensions.dblink_get_result('chat_resub_b') AS r(result jsonb);
SELECT * FROM extensions.dblink_get_result('chat_resub_b') AS r(result jsonb);

-- The mirror image: a rolled-back retirement leaves the acquisition refused.
SELECT extensions.dblink_exec('chat_resub_a', 'BEGIN');
SELECT ok(result, 'a retirement that will be rolled back')
FROM extensions.dblink(
  'chat_resub_a', pg_temp.race_retire_sql(3, 'canceled')
) AS r(result boolean);
SELECT extensions.dblink_send_query(
  'chat_resub_b',
  pg_temp.race_acquire_sql(3, '40000000-0000-4000-b205-00000000000d')
);
SELECT pg_sleep(0.2);
SELECT is(
  extensions.dblink_is_busy('chat_resub_b'), 1,
  'the acquisition waits for the undecided retirement'
);
SELECT extensions.dblink_exec('chat_resub_a', 'ROLLBACK');
SELECT is(
  result->>'status', 'unavailable',
  'a retirement that never committed unlocks nothing'
)
FROM extensions.dblink_get_result('chat_resub_b') AS r(result jsonb);
SELECT * FROM extensions.dblink_get_result('chat_resub_b') AS r(result jsonb);
SELECT is(
  (
    SELECT count(*)::integer
    FROM public.chat_only_checkout_attempts
    WHERE business_id = pg_temp.race_business(3)
  ),
  1,
  'no attempt was created beside the unretired one'
);

-- ---------------------------------------------------------------------------
-- 3. A late event racing the retirement cannot write after it
-- ---------------------------------------------------------------------------

SELECT extensions.dblink_exec('chat_resub_a', 'BEGIN');
SELECT ok(result, 'fixture 3 is retired inside an open transaction')
FROM extensions.dblink(
  'chat_resub_a', pg_temp.race_retire_sql(3, 'canceled')
) AS r(result boolean);
SELECT extensions.dblink_send_query(
  'chat_resub_b', pg_temp.race_old_event_sql(3, 'active')
);
SELECT pg_sleep(0.2);
SELECT is(
  extensions.dblink_is_busy('chat_resub_b'), 1,
  'the old subscription''s event waits for the retirement'
);
SELECT extensions.dblink_exec('chat_resub_a', 'COMMIT');
SELECT is(
  result, false,
  'once the retirement commits, the waiting old event is ignored'
)
FROM extensions.dblink_get_result('chat_resub_b') AS r(result boolean);
SELECT * FROM extensions.dblink_get_result('chat_resub_b') AS r(result boolean);
SELECT is(
  (
    SELECT status
    FROM public.subscriptions
    WHERE business_id = pg_temp.race_business(3)
  ),
  'canceled',
  'the subscription row was not reactivated by the old event'
);

-- The same race against the shared subscription writer, called directly.
SELECT extensions.dblink_exec('chat_resub_a', 'BEGIN');
SELECT ok(result, 'fixture 4 is retired inside an open transaction')
FROM extensions.dblink(
  'chat_resub_a', pg_temp.race_retire_sql(4, 'canceled')
) AS r(result boolean);
SELECT extensions.dblink_send_query(
  'chat_resub_b',
  format(
    'SELECT public.sync_stripe_subscription_if_business_active(%L, %L, %L, %L, %L, now() - interval ''1 day'', now() + interval ''29 days'', %L, NULL, NULL, NULL, false, clock_timestamp())',
    pg_temp.race_business(4), 'cus_RaceGen1x4', 'sub_RaceGen1x4',
    'chat_only', 'active', 'price_chat_race'
  )
);
SELECT pg_sleep(0.2);
SELECT is(
  extensions.dblink_is_busy('chat_resub_b'), 1,
  'the shared writer waits for the retirement'
);
SELECT extensions.dblink_exec('chat_resub_a', 'COMMIT');
SELECT is(
  result, false,
  'the shared writer ignores the retired subscription after waiting'
)
FROM extensions.dblink_get_result('chat_resub_b') AS r(result boolean);
SELECT * FROM extensions.dblink_get_result('chat_resub_b') AS r(result boolean);
SELECT is(
  (
    SELECT status
    FROM public.subscriptions
    WHERE business_id = pg_temp.race_business(4)
  ),
  'canceled',
  'the shared writer did not reactivate the retired subscription'
);

-- ---------------------------------------------------------------------------
-- 4. A retirement racing a real reactivation loses
-- ---------------------------------------------------------------------------

-- Stripe turns out to still have the subscription active; that event commits
-- first. The waiting retirement must then decline, because the subscription
-- row is no longer an ended one.
SELECT extensions.dblink_exec('chat_resub_a', 'BEGIN');
SELECT ok(result, 'the still-active subscription is synchronized first')
FROM extensions.dblink(
  'chat_resub_a', pg_temp.race_old_event_sql(5, 'active')
) AS r(result boolean);
SELECT extensions.dblink_send_query(
  'chat_resub_b', pg_temp.race_retire_sql(5, 'canceled')
);
SELECT pg_sleep(0.2);
SELECT is(
  extensions.dblink_is_busy('chat_resub_b'), 1,
  'the retirement waits for the subscription event'
);
SELECT extensions.dblink_exec('chat_resub_a', 'COMMIT');
SELECT is(
  result, false,
  'the waiting retirement declines once the subscription is active again'
)
FROM extensions.dblink_get_result('chat_resub_b') AS r(result boolean);
SELECT * FROM extensions.dblink_get_result('chat_resub_b') AS r(result boolean);
SELECT is(
  (
    SELECT count(*)::integer
    FROM public.chat_only_checkout_attempt_retirements
    WHERE business_id = pg_temp.race_business(5)
  ),
  0,
  'no retirement exists for a subscription that is active'
);
SELECT is(
  result->>'status', 'unavailable',
  'an active subscription still blocks any new Checkout'
)
FROM extensions.dblink(
  'chat_resub_b',
  pg_temp.race_acquire_sql(5, '40000000-0000-4000-b205-00000000000e')
) AS r(result jsonb);

-- ---------------------------------------------------------------------------
-- Dispose only this file's synthetic rows
-- ---------------------------------------------------------------------------

SELECT extensions.dblink_exec(
  'chat_resub_setup', pg_temp.chat_resub_cleanup_sql()
);
SELECT extensions.dblink_disconnect(connection_name)
FROM unnest(ARRAY['chat_resub_setup', 'chat_resub_a', 'chat_resub_b'])
  AS connection_name;

SELECT is(
  (
    SELECT count(*)::integer
    FROM public.businesses
    WHERE owner_id = '00000000-0000-4000-b205-000000000001'
  ),
  0,
  'concurrency fixtures are cleaned up'
);
SELECT is(
  (
    SELECT count(*)::integer
    FROM public.chat_only_checkout_attempt_retirements
    WHERE stripe_subscription_id LIKE 'sub\_RaceGen1x%'
  ),
  0,
  'retirements are removed together with their attempts'
);

SELECT * FROM finish();
ROLLBACK;
