BEGIN;

CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;

SET LOCAL search_path = public, extensions;

SELECT plan(277);

-- Businesses used below (owner ids end the same way, phone rows use 2000...):
--   ...01 happy     subscription ended, released end to end
--   ...02 returning customer comes back after the first lease: undone cleanly
--   ...03 comped    never released automatically
--   ...04 deleted   account deletion, upgraded shortly before its deadline
--   ...05 touched   stopped after an attempt: parked for staff, not undone
--   ...06 big       four numbers: stopped by the hourly cap

-- ---------------------------------------------------------------------------
-- Shape and exact grants
-- ---------------------------------------------------------------------------

SELECT has_table(
  'public',
  'telnyx_release_automation_settings',
  'the automation settings table exists'
);

SELECT has_table(
  'public',
  'telnyx_release_automation_checks',
  'the per-business check ledger exists'
);

SELECT has_table(
  'public',
  'telnyx_release_automation_provider_calls',
  'the record of calls started at Telnyx exists'
);

SELECT ok(
  (
    SELECT bool_and(class_row.relrowsecurity)
    FROM pg_class AS class_row
    WHERE class_row.oid IN (
      'public.telnyx_release_automation_settings'::regclass,
      'public.telnyx_release_automation_checks'::regclass,
      'public.telnyx_release_automation_provider_calls'::regclass
    )
  ),
  'every automation table has RLS enabled'
);

SELECT ok(
  NOT EXISTS (
    SELECT 1
    FROM pg_policy AS policy_row
    WHERE policy_row.polrelid IN (
      'public.telnyx_release_automation_settings'::regclass,
      'public.telnyx_release_automation_checks'::regclass,
      'public.telnyx_release_automation_provider_calls'::regclass
    )
  ),
  'the automation tables expose no customer RLS policies'
);

SELECT table_privs_are(
  'public',
  'telnyx_release_automation_settings',
  'service_role',
  ARRAY['SELECT']::name[],
  'service_role can only read the settings'
);

SELECT table_privs_are(
  'public',
  'telnyx_release_automation_checks',
  'service_role',
  ARRAY['SELECT']::name[],
  'service_role can only read the ledger'
);

SELECT table_privs_are(
  'public',
  'telnyx_release_automation_checks',
  'anon',
  ARRAY[]::name[],
  'anon has no access to the ledger'
);

SELECT table_privs_are(
  'public',
  'telnyx_release_automation_checks',
  'authenticated',
  ARRAY[]::name[],
  'signed-in customers have no access to the ledger'
);

SELECT table_privs_are(
  'public',
  'telnyx_release_automation_provider_calls',
  'service_role',
  ARRAY['SELECT']::name[],
  'service_role can only read the record of calls'
);

SELECT table_privs_are(
  'public',
  'telnyx_release_automation_provider_calls',
  'anon',
  ARRAY[]::name[],
  'anon has no access to the record of calls'
);

SELECT table_privs_are(
  'public',
  'telnyx_release_automation_provider_calls',
  'authenticated',
  ARRAY[]::name[],
  'signed-in customers have no access to the record of calls'
);

CREATE TEMP TABLE release_automation_functions (
  signature text PRIMARY KEY
) ON COMMIT DROP;

INSERT INTO release_automation_functions (signature)
VALUES
  ('public.telnyx_release_automation_begin_tick(integer)'),
  ('public.telnyx_release_automation_blocker(uuid,text,boolean)'),
  ('public.telnyx_release_automation_candidates(integer)'),
  ('public.telnyx_release_automation_record_check(uuid,text,text,text,integer,boolean)'),
  ('public.prepare_telnyx_release_automation(uuid,text,text,timestamp with time zone,jsonb,text)'),
  ('public.recheck_telnyx_release_automation(uuid,uuid)'),
  ('public.stop_telnyx_release_automation(uuid,uuid,uuid,uuid,text,text)'),
  ('public.undo_untouched_telnyx_release_automation(uuid,uuid,text,text)'),
  ('public.begin_telnyx_release_provider_call(uuid,uuid,uuid,uuid)'),
  ('public.revoke_telnyx_release_provider_call(uuid,uuid)'),
  ('public.authorize_telnyx_remote_mutation(uuid,text,text,text,uuid,uuid,text,text)'),
  ('public.complete_telnyx_release_automation(uuid,uuid,text)'),
  ('public.telnyx_release_automation_housekeeping(integer,integer,text)');

SELECT ok(
  (
    SELECT bool_and(
      has_function_privilege('service_role', signature, 'EXECUTE')
    )
    FROM release_automation_functions
  ),
  'service_role can execute every automation function'
);

SELECT ok(
  (
    SELECT NOT bool_or(
      has_function_privilege('anon', signature, 'EXECUTE')
      OR has_function_privilege('authenticated', signature, 'EXECUTE')
    )
    FROM release_automation_functions
  ),
  'customers and visitors can execute none of them'
);

SELECT ok(
  (
    SELECT bool_and(
      proc.prosecdef
      AND proc.proconfig @> ARRAY['search_path=public, pg_temp']
    )
    FROM release_automation_functions AS listed
    JOIN pg_proc AS proc
      ON proc.oid = listed.signature::regprocedure
  ),
  'every automation function is SECURITY DEFINER with a pinned search path'
);

SELECT ok(
  (
    SELECT NOT bool_or(
      has_function_privilege('service_role', signature, 'EXECUTE')
      OR has_function_privilege('anon', signature, 'EXECUTE')
      OR has_function_privilege('authenticated', signature, 'EXECUTE')
    )
    FROM (
      VALUES
        ('public.telnyx_release_automation_stop_run(uuid,uuid,uuid,uuid,text,text,boolean)'),
        ('public.telnyx_release_automation_revert_attestation(uuid,uuid)'),
        ('public.authorize_telnyx_remote_mutation_before_release_automation(uuid,text,text,text,uuid,uuid,text,text)')
    ) AS internal(signature)
  ),
  'the internal helpers and the earlier gate cannot be called by anyone directly'
);

SELECT ok(
  (
    SELECT count(*) = 1
       AND bool_and(automation_starts_at <= now())
       AND bool_and(last_tick_started_at IS NULL)
       AND bool_and(last_housekeeping_at IS NULL)
    FROM public.telnyx_release_automation_settings
  ),
  'the settings row exists with its cut-off and no tick or housekeeping yet'
);

-- ---------------------------------------------------------------------------
-- Switched off: nothing is raised, listed or claimed
-- ---------------------------------------------------------------------------

SELECT is(
  public.telnyx_release_automation_begin_tick(3600),
  '{"claimed": false, "reason": "disabled"}'::jsonb,
  'a tick is refused while release is disabled'
);

SELECT ok(
  (
    SELECT last_tick_started_at IS NULL
    FROM public.telnyx_release_automation_settings
    WHERE id = 1
  ),
  'a refused tick records nothing'
);

SELECT is(
  public.telnyx_release_automation_candidates(10),
  '[]'::jsonb,
  'no business is a candidate while release is disabled'
);

SELECT throws_ok(
  $$ SELECT public.telnyx_release_automation_begin_tick(10) $$,
  '22023',
  'telnyx_release_automation_interval_out_of_range',
  'a tick interval under one minute is rejected'
);

SELECT throws_ok(
  $$ SELECT public.telnyx_release_automation_candidates(51) $$,
  '22023',
  'telnyx_release_automation_limit_out_of_range',
  'an oversized candidate page is rejected'
);

-- ---------------------------------------------------------------------------
-- Fixtures
-- ---------------------------------------------------------------------------

CREATE TEMP TABLE release_automation_state (
  name text PRIMARY KEY,
  payload jsonb,
  text_value text,
  uuid_value uuid
) ON COMMIT DROP;

INSERT INTO auth.users (id, email)
SELECT
  ('00000000-0000-4000-a130-00000000000' || n)::uuid,
  'release-automation-' || n || '@example.test'
FROM generate_series(1, 6) AS n;

INSERT INTO public.businesses (id, owner_id, name, business_type, slug)
SELECT
  ('10000000-0000-4000-a130-00000000000' || n)::uuid,
  ('00000000-0000-4000-a130-00000000000' || n)::uuid,
  'Release Automation ' || n,
  'general',
  'release-automation-' || n
FROM generate_series(1, 6) AS n;

UPDATE public.businesses
SET telnyx_resource_state = 'active'
WHERE id::text LIKE '10000000-0000-4000-a130-00000000000_';

UPDATE public.businesses
SET billing_comped = true
WHERE id = '10000000-0000-4000-a130-000000000003';

INSERT INTO public.businesses (
  id,
  owner_id,
  name,
  slug,
  business_type,
  telnyx_brand_id,
  telnyx_brand_source,
  telnyx_campaign_id,
  telnyx_messaging_profile_id,
  telnyx_voice_application_id,
  telnyx_resource_state
) VALUES (
  'aa30a10e-13c1-4c9b-b9d5-6804cf01e6cb',
  NULL,
  'Bryan Develops Protected Fixture',
  'bryan-develops-protected-fixture',
  'general',
  '03400000-0000-4000-a000-0000000000bd',
  'linked_existing',
  'CYLIGTZ',
  '03400000-0000-4000-a000-0000000000aa',
  '340000000001',
  'protected_hold'
);

INSERT INTO public.telnyx_release_protections (
  protection_key,
  scope,
  business_id,
  reason_code,
  reviewed_by
) VALUES (
  'bryan_develops_retain_all',
  'business_all',
  'aa30a10e-13c1-4c9b-b9d5-6804cf01e6cb',
  'known_live_production_resource_relationship',
  'test_a130'
)
ON CONFLICT (protection_key) DO NOTHING;

INSERT INTO public.telnyx_release_protections (
  protection_key,
  scope,
  resource_type,
  provider_id,
  reason_code,
  reviewed_by
) VALUES
  (
    'simplassist_shared_messaging_profile',
    'resource',
    'messaging_profile',
    '03400000-0000-4000-a000-0000000000aa',
    'known_shared_production_messaging_profile',
    'test_a130'
  ),
  (
    'simplassist_shared_voice_application',
    'resource',
    'voice_application',
    '340000000001',
    'known_shared_production_voice_application',
    'test_a130'
  )
ON CONFLICT (protection_key) DO NOTHING;

-- One phone number each for businesses 1 to 5, four for business 6.
INSERT INTO public.phone_numbers (
  id,
  business_id,
  phone_number,
  telnyx_phone_number_id,
  is_active
)
SELECT
  ('20000000-0000-4000-a130-00000000000' || n)::uuid,
  ('10000000-0000-4000-a130-00000000000' || n)::uuid,
  '+1317555130' || n,
  '129338426107573130' || n,
  true
FROM generate_series(1, 5) AS n;

INSERT INTO public.phone_numbers (
  id,
  business_id,
  phone_number,
  telnyx_phone_number_id,
  is_active
)
SELECT
  ('20000000-0000-4000-a130-00000000006' || n)::uuid,
  '10000000-0000-4000-a130-000000000006',
  '+1317555136' || n,
  '129338426107573136' || n,
  true
FROM generate_series(1, 4) AS n;

-- Ended subscriptions for every business except the deleted one.
INSERT INTO public.subscriptions (
  business_id,
  stripe_customer_id,
  stripe_subscription_id,
  plan,
  status,
  current_period_start,
  current_period_end
)
SELECT
  ('10000000-0000-4000-a130-00000000000' || n)::uuid,
  'cus_a130_' || n,
  'sub_a130_' || n,
  'full',
  'canceled',
  now() - interval '61 days',
  now() - interval '31 days'
FROM unnest(ARRAY[1, 2, 3, 5, 6]) AS n;

-- The verified list a worker would send for some of a business's phone rows.
CREATE FUNCTION pg_temp.resources(p_phone_ids uuid[]) RETURNS jsonb
LANGUAGE sql
AS $$
  SELECT jsonb_build_object(
    'phone_numbers',
    COALESCE(
      (
        SELECT jsonb_agg(
          jsonb_build_object(
            'phone_number_id', phone.id,
            'provider_id', phone.telnyx_phone_number_id,
            'e164', phone.phone_number
          )
          ORDER BY phone.id
        )
        FROM public.phone_numbers AS phone
        WHERE phone.id = ANY (p_phone_ids)
      ),
      '[]'::jsonb
    ),
    'campaign_id', NULL::text,
    'messaging_profile_id', NULL::text,
    'voice_application_id', NULL::text
  )
$$;

CREATE FUNCTION pg_temp.all_resources(p_business_id uuid) RETURNS jsonb
LANGUAGE sql
AS $$
  SELECT pg_temp.resources(
    ARRAY(
      SELECT phone.id
      FROM public.phone_numbers AS phone
      WHERE phone.business_id = p_business_id
    )
  )
$$;

CREATE FUNCTION pg_temp.prepare_subscription(
  p_business_id uuid,
  p_subscription_id text,
  p_ended_at timestamptz,
  p_resources jsonb
) RETURNS text
LANGUAGE sql
AS $$
  SELECT public.prepare_telnyx_release_automation(
    p_business_id,
    'subscription_ended',
    p_subscription_id,
    p_ended_at,
    p_resources,
    'test_a130'
  ) ->> 'outcome'
$$;

CREATE FUNCTION pg_temp.active_run(p_business_id uuid) RETURNS uuid
LANGUAGE sql
AS $$
  SELECT business.active_telnyx_release_run_id
  FROM public.businesses AS business
  WHERE business.id = p_business_id
$$;

-- The cut-off is "when the migration first ran". Move it back so that the
-- test can use subscriptions that ended 31 days ago.
UPDATE public.telnyx_release_automation_settings
SET automation_starts_at = now() - interval '90 days'
WHERE id = 1;

SELECT is(
  public.telnyx_release_automation_blocker(
    '10000000-0000-4000-a130-000000000001',
    'subscription_ended',
    false
  ),
  'release_disabled',
  'every business is blocked while release is disabled'
);

SELECT is(
  pg_temp.prepare_subscription(
    '10000000-0000-4000-a130-000000000001',
    'sub_a130_1',
    now() - interval '31 days',
    pg_temp.all_resources('10000000-0000-4000-a130-000000000001')
  ),
  'release_disabled',
  'a release cannot be set up while release is disabled'
);

UPDATE public.telnyx_resource_release_config
SET mode = 'enabled',
    single_business_id = NULL,
    expected_shared_messaging_profile_id =
      '03400000-0000-4000-a000-0000000000aa',
    expected_shared_voice_application_id = '340000000001',
    protection_manifest_fingerprint =
      public.telnyx_release_manifest_fingerprint(
        '03400000-0000-4000-a000-0000000000aa',
        '340000000001'
      ),
    protection_manifest_verified_at = now(),
    protection_manifest_verified_by = 'test_a130',
    dry_run_completed_at = now(),
    dry_run_completed_by = 'test_a130',
    single_business_test_completed_at = now(),
    single_business_test_completed_by = 'test_a130',
    updated_by = 'test_a130'
WHERE id = 1;

-- ---------------------------------------------------------------------------
-- Tick throttle
-- ---------------------------------------------------------------------------

SELECT ok(
  (
    SELECT (tick ->> 'claimed')::boolean
       AND tick ->> 'mode' = 'enabled'
       AND (tick ->> 'automation_starts_at')::timestamptz
             = now() - interval '90 days'
       AND tick -> 'phone_releases_left_today' = '10'::jsonb
    FROM public.telnyx_release_automation_begin_tick(3600) AS tick
  ),
  'the first tick is claimed and reports the mode, the cut-off and the day''s allowance'
);

SELECT is(
  public.telnyx_release_automation_begin_tick(3600),
  '{"claimed": false, "reason": "throttled"}'::jsonb,
  'a second tick inside the hour is throttled'
);

-- ---------------------------------------------------------------------------
-- Business-level blockers
-- ---------------------------------------------------------------------------

SELECT is(
  public.telnyx_release_automation_blocker(
    '10000000-0000-4000-a130-000000000001',
    'subscription_ended',
    false
  ),
  NULL::text,
  'an ordinary ended subscription has no blocker'
);

SELECT is(
  public.telnyx_release_automation_blocker(
    'aa30a10e-13c1-4c9b-b9d5-6804cf01e6cb',
    'subscription_ended',
    false
  ),
  'protected_business',
  'the protected business is never released'
);

SELECT is(
  public.telnyx_release_automation_blocker(
    '10000000-0000-4000-a130-000000000003',
    'subscription_ended',
    false
  ),
  'billing_exception',
  'a comped business is never released automatically'
);

SELECT is(
  public.telnyx_release_automation_blocker(
    '10000000-0000-4000-a130-000000000003',
    NULL,
    true
  ),
  'billing_exception',
  'the same blocker applies at release time'
);

SELECT is(
  public.telnyx_release_automation_blocker(
    'ffffffff-ffff-4fff-afff-ffffffffffff',
    'subscription_ended',
    false
  ),
  'business_not_found',
  'an unknown business is blocked'
);

SELECT is(
  public.telnyx_release_automation_blocker(
    '10000000-0000-4000-a130-000000000001',
    'account_deletion',
    false
  ),
  'account_not_deleted',
  'a live account has no account-deletion release'
);

SELECT is(
  public.telnyx_release_automation_blocker(
    '10000000-0000-4000-a130-000000000001',
    'something_else',
    false
  ),
  'invalid_reason',
  'an unknown reason is blocked'
);

-- ---------------------------------------------------------------------------
-- Candidates
-- ---------------------------------------------------------------------------

SELECT ok(
  EXISTS (
    SELECT 1
    FROM jsonb_array_elements(
      public.telnyx_release_automation_candidates(50)
    ) AS candidate
    WHERE candidate ->> 'business_id'
            = '10000000-0000-4000-a130-000000000001'
      AND candidate ->> 'reason_type' = 'subscription_ended'
      AND candidate ->> 'subject_ref' = 'sub_a130_1'
      AND candidate ->> 'stripe_subscription_id' = 'sub_a130_1'
      AND candidate ->> 'stripe_customer_id' = 'cus_a130_1'
  ),
  'a business with an ended subscription and a number is a candidate'
);

SELECT ok(
  NOT EXISTS (
    SELECT 1
    FROM jsonb_array_elements(
      public.telnyx_release_automation_candidates(50)
    ) AS candidate
    WHERE candidate ->> 'business_id' IN (
      '10000000-0000-4000-a130-000000000004',
      'aa30a10e-13c1-4c9b-b9d5-6804cf01e6cb'
    )
  ),
  'a business without an ended subscription, and the protected one, are not'
);

-- ---------------------------------------------------------------------------
-- Refusals change nothing
-- ---------------------------------------------------------------------------

SELECT is(
  pg_temp.prepare_subscription(
    '10000000-0000-4000-a130-000000000001',
    'sub_a130_1',
    now() - interval '29 days 23 hours',
    pg_temp.all_resources('10000000-0000-4000-a130-000000000001')
  ),
  'waiting_period_not_elapsed',
  'a subscription that ended under 30 days ago is not released'
);

SELECT is(
  pg_temp.prepare_subscription(
    '10000000-0000-4000-a130-000000000001',
    'sub_a130_1',
    now() - interval '120 days',
    pg_temp.all_resources('10000000-0000-4000-a130-000000000001')
  ),
  'ended_before_automation',
  'a subscription that ended before the cut-off is never released'
);

SELECT is(
  pg_temp.prepare_subscription(
    '10000000-0000-4000-a130-000000000001',
    'sub_a130_1',
    now() + interval '1 day',
    pg_temp.all_resources('10000000-0000-4000-a130-000000000001')
  ),
  'subscription_not_ended',
  'an end date in the future is refused'
);

SELECT is(
  pg_temp.prepare_subscription(
    '10000000-0000-4000-a130-000000000001',
    'sub_a130_other',
    now() - interval '31 days',
    pg_temp.all_resources('10000000-0000-4000-a130-000000000001')
  ),
  'subscription_not_ended',
  'a subscription id that is not the saved ended one is refused'
);

SELECT is(
  pg_temp.prepare_subscription(
    '10000000-0000-4000-a130-000000000001',
    'sub_a130_1',
    now() - interval '31 days',
    pg_temp.resources(ARRAY[]::uuid[])
  ),
  'unverified_phone_number',
  'a number missing from the verified list stops the release'
);

SELECT is(
  pg_temp.prepare_subscription(
    '10000000-0000-4000-a130-000000000001',
    'sub_a130_1',
    now() - interval '31 days',
    jsonb_set(
      pg_temp.all_resources('10000000-0000-4000-a130-000000000001'),
      '{phone_numbers,0,provider_id}',
      '"1293384261075731399"'
    )
  ),
  'phone_number_mismatch',
  'a listed number that does not match the saved row stops the release'
);

SELECT is(
  pg_temp.prepare_subscription(
    '10000000-0000-4000-a130-000000000001',
    'sub_a130_1',
    now() - interval '31 days',
    pg_temp.resources(
      ARRAY[
        '20000000-0000-4000-a130-000000000001',
        '20000000-0000-4000-a130-000000000002'
      ]::uuid[]
    )
  ),
  'phone_number_mismatch',
  'another business''s number can never be listed'
);

SELECT is(
  pg_temp.prepare_subscription(
    '10000000-0000-4000-a130-000000000001',
    'sub_a130_1',
    now() - interval '31 days',
    pg_temp.all_resources('10000000-0000-4000-a130-000000000001')
      || '{"campaign_id": "CA130X1"}'::jsonb
  ),
  'campaign_mismatch',
  'a campaign the business does not hold can never be listed'
);

SELECT is(
  pg_temp.prepare_subscription(
    '10000000-0000-4000-a130-000000000001',
    'sub_a130_1',
    now() - interval '31 days',
    jsonb_build_object(
      'phone_numbers',
      (
        SELECT jsonb_agg(
          jsonb_build_object(
            'phone_number_id', gen_random_uuid(),
            'provider_id', '99900000000000000' || n,
            'e164', '+1317555139' || n
          )
        )
        FROM generate_series(1, 6) AS n
      )
    )
  ),
  'too_many_phone_numbers',
  'more than five numbers is never handled automatically'
);

SELECT is(
  pg_temp.prepare_subscription(
    '10000000-0000-4000-a130-000000000003',
    'sub_a130_3',
    now() - interval '31 days',
    pg_temp.all_resources('10000000-0000-4000-a130-000000000003')
  ),
  'billing_exception',
  'a comped business cannot be set up for release'
);

SELECT throws_ok(
  $$
    SELECT public.prepare_telnyx_release_automation(
      '10000000-0000-4000-a130-000000000001',
      'subscription_ended',
      NULL,
      now() - interval '31 days',
      '{"phone_numbers": []}'::jsonb,
      'test_a130'
    )
  $$,
  '22023',
  'telnyx_release_automation_invalid_request',
  'a subscription release needs the subscription id'
);

SELECT ok(
  NOT EXISTS (
    SELECT 1
    FROM public.telnyx_resource_release_runs AS run
    WHERE run.business_id IN (
      '10000000-0000-4000-a130-000000000001',
      '10000000-0000-4000-a130-000000000003'
    )
  )
  AND NOT EXISTS (
    SELECT 1
    FROM public.telnyx_managed_resources AS resource
    WHERE resource.business_id IN (
      '10000000-0000-4000-a130-000000000001',
      '10000000-0000-4000-a130-000000000003'
    )
      AND resource.ownership_state = 'managed_releaseable'
  )
  AND NOT EXISTS (
    SELECT 1
    FROM public.telnyx_release_automation_checks
  )
  AND (
    SELECT telnyx_resource_state = 'active'
       AND active_telnyx_release_run_id IS NULL
    FROM public.businesses
    WHERE id = '10000000-0000-4000-a130-000000000001'
  ),
  'every refusal left runs, ownership records, ledger and business untouched'
);

-- ---------------------------------------------------------------------------
-- Staff-email de-duplication in the ledger
-- ---------------------------------------------------------------------------

SELECT is(
  public.telnyx_release_automation_record_check(
    '10000000-0000-4000-a130-000000000003',
    'subscription_ended',
    'sub_a130_3',
    'billing_exception',
    604800,
    true
  ),
  true,
  'staff are told the first time a business needs a decision'
);

SELECT is(
  public.telnyx_release_automation_record_check(
    '10000000-0000-4000-a130-000000000003',
    'subscription_ended',
    'sub_a130_3',
    'billing_exception',
    604800,
    true
  ),
  false,
  'and not again for the same reason'
);

SELECT is(
  public.telnyx_release_automation_record_check(
    '10000000-0000-4000-a130-000000000003',
    'subscription_ended',
    'sub_a130_3',
    'stripe_unavailable',
    3600,
    false
  ),
  false,
  'a quiet outcome never asks for an email'
);

SELECT is(
  public.telnyx_release_automation_record_check(
    '10000000-0000-4000-a130-000000000003',
    'subscription_ended',
    'sub_a130_3',
    'partner_managed',
    604800,
    true
  ),
  true,
  'a different reason is reported again'
);

SELECT ok(
  NOT EXISTS (
    SELECT 1
    FROM jsonb_array_elements(
      public.telnyx_release_automation_candidates(50)
    ) AS candidate
    WHERE candidate ->> 'business_id'
            = '10000000-0000-4000-a130-000000000003'
  ),
  'a checked business is not looked at again before its next check time'
);

SELECT throws_ok(
  $$
    SELECT public.telnyx_release_automation_record_check(
      '10000000-0000-4000-a130-000000000003',
      'subscription_ended',
      'sub_a130_3',
      'prepared',
      3600,
      false
    )
  $$,
  '22023',
  'telnyx_release_automation_invalid_check',
  'the ledger cannot be told a release was set up from outside'
);

-- ---------------------------------------------------------------------------
-- Subscription ended: set up, release, close
-- ---------------------------------------------------------------------------

INSERT INTO release_automation_state (name, payload)
VALUES (
  'happy_prepare',
  public.prepare_telnyx_release_automation(
    '10000000-0000-4000-a130-000000000001',
    'subscription_ended',
    'sub_a130_1',
    now() - interval '31 days',
    pg_temp.all_resources('10000000-0000-4000-a130-000000000001'),
    'test_a130'
  )
);

SELECT ok(
  (
    SELECT (payload ->> 'prepared')::boolean
       AND payload ->> 'outcome' = 'prepared'
       AND (payload ->> 'run_id')::uuid
             = pg_temp.active_run('10000000-0000-4000-a130-000000000001')
    FROM release_automation_state
    WHERE name = 'happy_prepare'
  ),
  'a fully verified ended subscription is set up for release'
);

INSERT INTO release_automation_state (name, uuid_value)
VALUES (
  'happy_run',
  pg_temp.active_run('10000000-0000-4000-a130-000000000001')
);

SELECT is(
  (
    SELECT run.status
    FROM public.telnyx_resource_release_runs AS run
    JOIN release_automation_state AS state
      ON state.uuid_value = run.id
    WHERE state.name = 'happy_run'
  ),
  'release_pending',
  'the run is due immediately because the 30 days already passed'
);

SELECT ok(
  (
    SELECT reason.reason_type = 'subscription_ended'
       AND reason.status = 'active'
       AND reason.triggered_at = now() - interval '31 days'
       AND reason.release_at = reason.triggered_at + interval '30 days'
       AND reason.release_at <= now()
       AND reason.source_subscription_id = 'sub_a130_1'
    FROM public.telnyx_resource_release_reasons AS reason
    JOIN release_automation_state AS state
      ON state.uuid_value = reason.run_id
    WHERE state.name = 'happy_run'
  ),
  'the reason carries the real end date and a release date 30 days later'
);

SELECT ok(
  (
    SELECT resource.ownership_state = 'managed_releaseable'
       AND resource.provider_origin = 'created_by_simplassist'
       AND resource.verified_by = 'test_a130'
       AND resource.verified_at IS NOT NULL
       AND resource.provider_id = '1293384261075731301'
       AND resource.canonical_e164 = '+13175551301'
    FROM public.telnyx_managed_resources AS resource
    WHERE resource.business_id = '10000000-0000-4000-a130-000000000001'
      AND resource.resource_type = 'phone_number'
      AND resource.phone_number_id = '20000000-0000-4000-a130-000000000001'
  ),
  'the number is recorded as verified and releasable'
);

SELECT ok(
  (
    SELECT count(*) FILTER (
             WHERE action.classification = 'unverified_hold'
                OR action.state IN ('held', 'blocked')
           ) = 0
       AND count(*) FILTER (
             WHERE action.resource_type = 'phone_number'
               AND action.classification = 'managed_releaseable'
               AND action.desired_action = 'release'
               AND action.state = 'pending'
           ) = 1
    FROM public.telnyx_resource_release_actions AS action
    JOIN release_automation_state AS state
      ON state.uuid_value = action.run_id
    WHERE state.name = 'happy_run'
  ),
  'the run has one pending number release and nothing unverified'
);

SELECT ok(
  (
    SELECT ledger.outcome = 'prepared'
       AND ledger.subject_ref = 'sub_a130_1'
       AND ledger.prepared_at IS NOT NULL
       AND ledger.prepared_phone_count = 1
       AND ledger.run_id = state.uuid_value
    FROM public.telnyx_release_automation_checks AS ledger
    CROSS JOIN release_automation_state AS state
    WHERE state.name = 'happy_run'
      AND ledger.business_id = '10000000-0000-4000-a130-000000000001'
      AND ledger.reason_type = 'subscription_ended'
  ),
  'the ledger records the set-up and its phone count for the caps'
);

SELECT ok(
  EXISTS (
    SELECT 1
    FROM public.telnyx_resource_release_events AS event
    JOIN release_automation_state AS state
      ON state.uuid_value = event.run_id
    WHERE state.name = 'happy_run'
      AND event.event_type = 'automation_release_prepared'
      AND event.reason_code = 'subscription_ended'
      AND event.actor = 'test_a130'
  ),
  'the set-up is written to the release event log'
);

SELECT is(
  pg_temp.prepare_subscription(
    '10000000-0000-4000-a130-000000000001',
    'sub_a130_1',
    now() - interval '31 days',
    pg_temp.all_resources('10000000-0000-4000-a130-000000000001')
  ),
  'release_run_exists',
  'a business is never set up twice'
);

SELECT is(
  public.telnyx_release_automation_record_check(
    '10000000-0000-4000-a130-000000000001',
    'subscription_ended',
    'sub_a130_1',
    'release_run_exists',
    3600,
    true
  ),
  false,
  'a later check cannot overwrite the record of an open release'
);

SELECT is(
  (
    SELECT outcome
    FROM public.telnyx_release_automation_checks
    WHERE business_id = '10000000-0000-4000-a130-000000000001'
      AND reason_type = 'subscription_ended'
  ),
  'prepared',
  'the open release is still recorded as set up'
);

SELECT is(
  public.recheck_telnyx_release_automation(
    '10000000-0000-4000-a130-000000000001',
    (SELECT uuid_value FROM release_automation_state WHERE name = 'happy_run')
  ),
  NULL::text,
  'the release-time re-check passes while nothing has changed'
);

SELECT is(
  public.recheck_telnyx_release_automation(
    '10000000-0000-4000-a130-000000000001',
    'ffffffff-ffff-4fff-afff-ffffffffffff'
  ),
  'not_active_run',
  'the re-check refuses a run that is not the business''s current one'
);

SELECT is(
  public.complete_telnyx_release_automation(
    '10000000-0000-4000-a130-000000000001',
    (SELECT uuid_value FROM release_automation_state WHERE name = 'happy_run'),
    'test_a130'
  ),
  'not_released',
  'a run cannot be closed before its actions are done'
);

-- The worker's loop: claim the due action, "release" it, record the result.
DO $release_happy$
DECLARE
  v_action jsonb;
  v_count integer := 0;
BEGIN
  LOOP
    v_action := public.claim_telnyx_release_action('test-a130-worker', 120);
    EXIT WHEN v_action IS NULL;

    v_count := v_count + 1;

    IF v_count > 6
       OR (v_action ->> 'business_id')::uuid
            <> '10000000-0000-4000-a130-000000000001' THEN
      RAISE EXCEPTION 'unexpected release action: %', v_action;
    END IF;

    PERFORM public.finish_telnyx_release_action(
      p_action_id => (v_action ->> 'id')::uuid,
      p_lease_token => (v_action ->> 'lease_token')::uuid,
      p_outcome => 'succeeded',
      p_provider_confirmation_code => 'test_a130_release_accepted',
      p_error_code => NULL,
      p_error_message => NULL,
      p_retry_at => NULL
    );
  END LOOP;

  INSERT INTO release_automation_state (name, payload)
  VALUES ('happy_release_count', to_jsonb(v_count));
END;
$release_happy$;

SELECT ok(
  (
    SELECT (payload #>> '{}')::integer >= 1
    FROM release_automation_state
    WHERE name = 'happy_release_count'
  ),
  'the worker claim found the automation''s due action'
);

SELECT ok(
  (
    SELECT phone.resource_status = 'released'
       AND phone.is_active IS FALSE
       AND phone.telnyx_phone_number_id IS NULL
       AND phone.released_at IS NOT NULL
    FROM public.phone_numbers AS phone
    WHERE phone.id = '20000000-0000-4000-a130-000000000001'
  ),
  'the local phone row is marked released so the app never sends from it'
);

SELECT is(
  (
    SELECT run.status
    FROM public.telnyx_resource_release_runs AS run
    JOIN release_automation_state AS state
      ON state.uuid_value = run.id
    WHERE state.name = 'happy_run'
  ),
  'released',
  'the run is released once every action is done'
);

SELECT is(
  public.complete_telnyx_release_automation(
    '10000000-0000-4000-a130-000000000001',
    (SELECT uuid_value FROM release_automation_state WHERE name = 'happy_run'),
    'test_a130'
  ),
  'completed',
  'a fully released subscription run is closed'
);

SELECT ok(
  (
    SELECT business.telnyx_resource_state = 'provisioning'
       AND business.active_telnyx_release_run_id IS NULL
    FROM public.businesses AS business
    WHERE business.id = '10000000-0000-4000-a130-000000000001'
  ),
  'the business is back in the no-number-yet state, free to set up again'
);

SELECT ok(
  (
    SELECT reason.status = 'consumed' AND reason.consumed_at IS NOT NULL
    FROM public.telnyx_resource_release_reasons AS reason
    JOIN release_automation_state AS state
      ON state.uuid_value = reason.run_id
    WHERE state.name = 'happy_run'
  ),
  'the release reason is consumed'
);

SELECT is(
  (
    SELECT outcome
    FROM public.telnyx_release_automation_checks
    WHERE business_id = '10000000-0000-4000-a130-000000000001'
      AND reason_type = 'subscription_ended'
  ),
  'completed',
  'the ledger records the finished release'
);

SELECT is(
  public.complete_telnyx_release_automation(
    '10000000-0000-4000-a130-000000000001',
    (SELECT uuid_value FROM release_automation_state WHERE name = 'happy_run'),
    'test_a130'
  ),
  'not_active_run',
  'closing twice changes nothing'
);

SELECT ok(
  NOT EXISTS (
    SELECT 1
    FROM jsonb_array_elements(
      public.telnyx_release_automation_candidates(50)
    ) AS candidate
    WHERE candidate ->> 'business_id'
            = '10000000-0000-4000-a130-000000000001'
  ),
  'a business with nothing left at Telnyx is no longer a candidate'
);

-- ---------------------------------------------------------------------------
-- The customer comes back: caught by the last check and by the gate, and
-- undone cleanly however often the release was looked at
-- ---------------------------------------------------------------------------

SELECT is(
  pg_temp.prepare_subscription(
    '10000000-0000-4000-a130-000000000002',
    'sub_a130_2',
    now() - interval '31 days',
    pg_temp.all_resources('10000000-0000-4000-a130-000000000002')
  ),
  'prepared',
  'the returning customer''s release was set up before they came back'
);

INSERT INTO release_automation_state (name, uuid_value)
VALUES (
  'returning_run',
  pg_temp.active_run('10000000-0000-4000-a130-000000000002')
);

INSERT INTO release_automation_state (name, payload)
VALUES (
  'returning_action',
  public.claim_telnyx_release_action('test-a130-worker', 120)
);

SELECT ok(
  (
    SELECT (payload ->> 'business_id')::uuid
             = '10000000-0000-4000-a130-000000000002'
       AND payload ->> 'state' = 'leased'
       AND (payload ->> 'attempt_count')::integer = 1
    FROM release_automation_state
    WHERE name = 'returning_action'
  ),
  'the worker leased the returning customer''s first action'
);

SELECT ok(
  (
    SELECT count(*) = 1
       AND bool_and(resource.ownership_state = 'managed_releaseable')
       AND bool_and(resource.verified_by IS NOT NULL)
    FROM public.telnyx_managed_resources AS resource
    WHERE resource.business_id = '10000000-0000-4000-a130-000000000002'
      AND resource.resource_type = 'phone_number'
  )
  AND (
    SELECT cardinality(ledger.attested_resource_ids) >= 1
    FROM public.telnyx_release_automation_checks AS ledger
    WHERE ledger.business_id = '10000000-0000-4000-a130-000000000002'
  ),
  'setting the release up marked the number releasable and wrote down that it did'
);

SELECT is(
  public.authorize_telnyx_remote_mutation(
    p_business_id => '10000000-0000-4000-a130-000000000002',
    p_context => 'release_worker',
    p_operation => 'release_phone_number',
    p_provider_id => '1293384261075731302',
    p_action_id => (
      SELECT (payload ->> 'id')::uuid
      FROM release_automation_state
      WHERE name = 'returning_action'
    ),
    p_lease_token => (
      SELECT (payload ->> 'lease_token')::uuid
      FROM release_automation_state
      WHERE name = 'returning_action'
    ),
    p_expected_shared_messaging_profile_id =>
      '03400000-0000-4000-a000-0000000000aa',
    p_expected_shared_voice_application_id => '340000000001'
  ),
  NULL::jsonb,
  'the gate refuses a step whose call to Telnyx was never recorded'
);

SELECT is(
  public.begin_telnyx_release_provider_call(
    '10000000-0000-4000-a130-000000000002',
    (SELECT uuid_value FROM release_automation_state WHERE name = 'returning_run'),
    (
      SELECT (payload ->> 'id')::uuid
      FROM release_automation_state
      WHERE name = 'returning_action'
    ),
    'ffffffff-ffff-4fff-afff-ffffffffffff'
  ),
  '{"go": false, "reason": "lease_lost"}'::jsonb,
  'the final check refuses a caller that does not hold the reservation'
);

SELECT is(
  (
    SELECT count(*)::integer
    FROM public.telnyx_release_automation_provider_calls AS provider_call
    JOIN release_automation_state AS state
      ON (state.payload ->> 'id')::uuid = provider_call.action_id
    WHERE state.name = 'returning_action'
  ),
  0,
  'a refused final check records nothing'
);

SELECT is(
  public.begin_telnyx_release_provider_call(
    '10000000-0000-4000-a130-000000000002',
    (SELECT uuid_value FROM release_automation_state WHERE name = 'returning_run'),
    (
      SELECT (payload ->> 'id')::uuid
      FROM release_automation_state
      WHERE name = 'returning_action'
    ),
    (
      SELECT (payload ->> 'lease_token')::uuid
      FROM release_automation_state
      WHERE name = 'returning_action'
    )
  ),
  '{"go": true, "provider_attempts": 1}'::jsonb,
  'the final check passes and records that a call is about to start'
);

SELECT ok(
  (
    SELECT permit IS NOT NULL
       AND permit ->> 'provider_id' = '1293384261075731302'
    FROM (
      SELECT public.authorize_telnyx_remote_mutation(
    p_business_id => '10000000-0000-4000-a130-000000000002',
    p_context => 'release_worker',
    p_operation => 'release_phone_number',
    p_provider_id => '1293384261075731302',
    p_action_id => (
      SELECT (payload ->> 'id')::uuid
      FROM release_automation_state
      WHERE name = 'returning_action'
    ),
    p_lease_token => (
      SELECT (payload ->> 'lease_token')::uuid
      FROM release_automation_state
      WHERE name = 'returning_action'
    ),
    p_expected_shared_messaging_profile_id =>
      '03400000-0000-4000-a000-0000000000aa',
    p_expected_shared_voice_application_id => '340000000001'
  ) AS permit
    ) AS gate
  ),
  'with the call recorded, the gate authorizes it'
);

-- The customer resubscribes after the final check and before the call.
UPDATE public.subscriptions
SET status = 'active'
WHERE business_id = '10000000-0000-4000-a130-000000000002';

SELECT is(
  public.recheck_telnyx_release_automation(
    '10000000-0000-4000-a130-000000000002',
    (
      SELECT uuid_value
      FROM release_automation_state
      WHERE name = 'returning_run'
    )
  ),
  'subscription_active_again',
  'the release-time re-check sees the customer is back'
);

SELECT is(
  public.authorize_telnyx_remote_mutation(
    p_business_id => '10000000-0000-4000-a130-000000000002',
    p_context => 'release_worker',
    p_operation => 'release_phone_number',
    p_provider_id => '1293384261075731302',
    p_action_id => (
      SELECT (payload ->> 'id')::uuid
      FROM release_automation_state
      WHERE name = 'returning_action'
    ),
    p_lease_token => (
      SELECT (payload ->> 'lease_token')::uuid
      FROM release_automation_state
      WHERE name = 'returning_action'
    ),
    p_expected_shared_messaging_profile_id =>
      '03400000-0000-4000-a000-0000000000aa',
    p_expected_shared_voice_application_id => '340000000001'
  ),
  NULL::jsonb,
  'the gate now refuses the very call it authorized a moment ago'
);

SELECT is(
  public.begin_telnyx_release_provider_call(
    '10000000-0000-4000-a130-000000000002',
    (SELECT uuid_value FROM release_automation_state WHERE name = 'returning_run'),
    (
      SELECT (payload ->> 'id')::uuid
      FROM release_automation_state
      WHERE name = 'returning_action'
    ),
    (
      SELECT (payload ->> 'lease_token')::uuid
      FROM release_automation_state
      WHERE name = 'returning_action'
    )
  ),
  '{"go": false, "reason": "subscription_active_again"}'::jsonb,
  'and the final check refuses too, with the reason'
);

SELECT is(
  public.undo_untouched_telnyx_release_automation(
    '10000000-0000-4000-a130-000000000002',
    (SELECT uuid_value FROM release_automation_state WHERE name = 'returning_run'),
    'subscription_active_again',
    'test_a130'
  ),
  'touched',
  'while a call is on record the release is not undone'
);

SELECT is(
  public.revoke_telnyx_release_provider_call(
    (
      SELECT (payload ->> 'id')::uuid
      FROM release_automation_state
      WHERE name = 'returning_action'
    ),
    'ffffffff-ffff-4fff-afff-ffffffffffff'
  ),
  false,
  'only the holder of the reservation can take a call record back'
);

SELECT is(
  public.revoke_telnyx_release_provider_call(
    (
      SELECT (payload ->> 'id')::uuid
      FROM release_automation_state
      WHERE name = 'returning_action'
    ),
    (
      SELECT (payload ->> 'lease_token')::uuid
      FROM release_automation_state
      WHERE name = 'returning_action'
    )
  ),
  true,
  'the worker takes the record back: the gate refused, so nothing was sent'
);

SELECT is(
  (
    SELECT count(*)::integer
    FROM public.telnyx_release_automation_provider_calls AS provider_call
    JOIN release_automation_state AS state
      ON (state.payload ->> 'id')::uuid = provider_call.action_id
    WHERE state.name = 'returning_action'
  ),
  0,
  'no call is on record any more'
);

-- The worker hands the step back untouched, as it does after any check
-- that could not be made.
SELECT is(
  (
    SELECT public.finish_telnyx_release_action(
      p_action_id => (payload ->> 'id')::uuid,
      p_lease_token => (payload ->> 'lease_token')::uuid,
      p_outcome => 'retryable',
      p_provider_confirmation_code => NULL,
      p_error_code => 'check_unavailable',
      p_error_message => NULL,
      p_retry_at => now() + interval '1 hour'
    )
    FROM release_automation_state
    WHERE name = 'returning_action'
  ),
  true,
  'the step is handed back for a later look'
);

SELECT ok(
  (
    SELECT action.state = 'retryable'
       AND action.attempt_count = 1
    FROM public.telnyx_resource_release_actions AS action
    JOIN release_automation_state AS state
      ON (state.payload ->> 'id')::uuid = action.id
    WHERE state.name = 'returning_action'
  ),
  'the look is counted as an attempt by migration 034'
);

SELECT is(
  public.stop_telnyx_release_automation(
    '10000000-0000-4000-a130-000000000002',
    (
      SELECT uuid_value
      FROM release_automation_state
      WHERE name = 'returning_run'
    ),
    NULL,
    NULL,
    'subscription_active_again',
    'test_a130'
  ),
  'canceled',
  'looked at and handed back, yet nothing reached Telnyx: the release is undone'
);

SELECT ok(
  (
    SELECT bool_and(resource.ownership_state = 'unverified_hold')
       AND bool_and(resource.verified_by IS NULL)
       AND bool_and(resource.verified_at IS NULL)
    FROM public.telnyx_managed_resources AS resource
    WHERE resource.business_id = '10000000-0000-4000-a130-000000000002'
  )
  AND (
    SELECT ledger.attested_resource_ids = '{}'::uuid[]
    FROM public.telnyx_release_automation_checks AS ledger
    WHERE ledger.business_id = '10000000-0000-4000-a130-000000000002'
  ),
  'undoing the release withdraws the ''releasable'' mark it had made'
);

SELECT is(
  public.stop_telnyx_release_automation(
    '10000000-0000-4000-a130-000000000002',
    (
      SELECT uuid_value
      FROM release_automation_state
      WHERE name = 'returning_run'
    ),
    NULL,
    NULL,
    'subscription_active_again',
    'test_a130'
  ),
  'not_active_run',
  'stopping an undone release again changes nothing'
);

SELECT ok(
  (
    SELECT business.telnyx_resource_state = 'active'
       AND business.active_telnyx_release_run_id IS NULL
    FROM public.businesses AS business
    WHERE business.id = '10000000-0000-4000-a130-000000000002'
  ),
  'the returning customer''s business is exactly as it was'
);

SELECT ok(
  (
    SELECT phone.resource_status = 'active'
       AND phone.is_active IS TRUE
       AND phone.telnyx_phone_number_id = '1293384261075731302'
       AND phone.released_at IS NULL
    FROM public.phone_numbers AS phone
    WHERE phone.id = '20000000-0000-4000-a130-000000000002'
  ),
  'the returning customer keeps their number'
);

SELECT ok(
  (
    SELECT run.status = 'canceled'
       AND run.point_of_no_return_at IS NULL
    FROM public.telnyx_resource_release_runs AS run
    JOIN release_automation_state AS state
      ON state.uuid_value = run.id
    WHERE state.name = 'returning_run'
  ),
  'the run is canceled and its point of no return cleared'
);

SELECT ok(
  (
    SELECT ledger.outcome = 'subscription_active_again'
       AND ledger.prepared_at IS NULL
       AND ledger.prepared_phone_count IS NULL
       AND ledger.next_check_at = now() + interval '1 day'
    FROM public.telnyx_release_automation_checks AS ledger
    WHERE ledger.business_id = '10000000-0000-4000-a130-000000000002'
      AND ledger.reason_type = 'subscription_ended'
  ),
  'the undone release no longer counts against the caps'
);

SELECT is(
  public.claim_telnyx_release_action('test-a130-worker', 120),
  NULL::jsonb,
  'nothing is left to claim for the returning customer'
);

-- ---------------------------------------------------------------------------
-- Stopped after a call to Telnyx was started: never undone, parked for staff
-- ---------------------------------------------------------------------------

SELECT is(
  pg_temp.prepare_subscription(
    '10000000-0000-4000-a130-000000000005',
    'sub_a130_5',
    now() - interval '31 days',
    pg_temp.all_resources('10000000-0000-4000-a130-000000000005')
  ),
  'prepared',
  'a third release is set up'
);

INSERT INTO release_automation_state (name, uuid_value)
VALUES (
  'touched_run',
  pg_temp.active_run('10000000-0000-4000-a130-000000000005')
);

INSERT INTO release_automation_state (name, payload)
VALUES (
  'touched_action',
  public.claim_telnyx_release_action('test-a130-worker', 120)
);

SELECT is(
  public.begin_telnyx_release_provider_call(
    '10000000-0000-4000-a130-000000000005',
    (SELECT uuid_value FROM release_automation_state WHERE name = 'touched_run'),
    (
      SELECT (payload ->> 'id')::uuid
      FROM release_automation_state
      WHERE name = 'touched_action'
    ),
    (
      SELECT (payload ->> 'lease_token')::uuid
      FROM release_automation_state
      WHERE name = 'touched_action'
    )
  ),
  '{"go": true, "provider_attempts": 1}'::jsonb,
  'the final check passes and the call to Telnyx is recorded'
);

SELECT is(
  (
    SELECT public.finish_telnyx_release_action(
      p_action_id => (payload ->> 'id')::uuid,
      p_lease_token => (payload ->> 'lease_token')::uuid,
      p_outcome => 'retryable',
      p_provider_confirmation_code => NULL,
      p_error_code => 'provider_outcome_unknown',
      p_error_message => NULL,
      p_retry_at => now() + interval '1 hour'
    )
    FROM release_automation_state
    WHERE name = 'touched_action'
  ),
  true,
  'an attempt whose outcome at Telnyx is unknown is recorded for retry'
);

SELECT is(
  public.undo_untouched_telnyx_release_automation(
    '10000000-0000-4000-a130-000000000005',
    (SELECT uuid_value FROM release_automation_state WHERE name = 'touched_run'),
    'billing_change_in_flight',
    'test_a130'
  ),
  'touched',
  'a release that may have reached Telnyx is never quietly undone'
);

SELECT ok(
  (
    SELECT run.status IN ('release_pending', 'releasing')
    FROM public.telnyx_resource_release_runs AS run
    JOIN release_automation_state AS state
      ON state.uuid_value = run.id
    WHERE state.name = 'touched_run'
  )
  AND pg_temp.active_run('10000000-0000-4000-a130-000000000005') = (
    SELECT uuid_value FROM release_automation_state WHERE name = 'touched_run'
  ),
  'and "touched" changes nothing: the release simply carries on later'
);

SELECT is(
  public.stop_telnyx_release_automation(
    '10000000-0000-4000-a130-000000000005',
    (SELECT uuid_value FROM release_automation_state WHERE name = 'touched_run'),
    NULL,
    NULL,
    'subscription_active_again',
    'test_a130'
  ),
  'blocked',
  'a run that may have reached Telnyx is parked for staff, not undone'
);

SELECT ok(
  (
    SELECT run.status = 'blocked'
       AND run.support_required_at IS NOT NULL
    FROM public.telnyx_resource_release_runs AS run
    JOIN release_automation_state AS state
      ON state.uuid_value = run.id
    WHERE state.name = 'touched_run'
  ),
  'the parked run is flagged for support'
);

SELECT ok(
  (
    SELECT action.state = 'blocked'
       AND action.last_error_code = 'subscription_active_again'
       AND action.support_required_at IS NOT NULL
    FROM public.telnyx_resource_release_actions AS action
    JOIN release_automation_state AS state
      ON (state.payload ->> 'id')::uuid = action.id
    WHERE state.name = 'touched_action'
  ),
  'its action is blocked with the reason it was stopped'
);

SELECT is(
  public.claim_telnyx_release_action('test-a130-worker', 120),
  NULL::jsonb,
  'a parked run is never claimed again'
);

SELECT ok(
  (
    SELECT bool_and(resource.ownership_state = 'managed_releaseable')
    FROM public.telnyx_managed_resources AS resource
    WHERE resource.business_id = '10000000-0000-4000-a130-000000000005'
      AND resource.resource_type = 'phone_number'
  ),
  'a parked release keeps its ownership proof for staff'
);

UPDATE public.telnyx_release_automation_settings
SET last_tick_started_at = NULL
WHERE id = 1;

SELECT is(
  public.telnyx_release_automation_begin_tick(3600) -> 'phone_releases_left_today',
  '9'::jsonb,
  'the started phone release counts against the day''s allowance of ten'
);

SELECT is(
  public.stop_telnyx_release_automation(
    '10000000-0000-4000-a130-000000000005',
    (SELECT uuid_value FROM release_automation_state WHERE name = 'touched_run'),
    NULL,
    NULL,
    'subscription_active_again',
    'test_a130'
  ),
  'not_open',
  'stopping a parked run again changes nothing'
);

-- ---------------------------------------------------------------------------
-- Hard caps
-- ---------------------------------------------------------------------------

-- Set up in the last hour so far: business 1 (one number) and business 5 (one
-- number). Business 6 has four numbers: 1 + 1 + 4 is over the hourly cap of 5.
SELECT is(
  pg_temp.prepare_subscription(
    '10000000-0000-4000-a130-000000000006',
    'sub_a130_6',
    now() - interval '31 days',
    pg_temp.all_resources('10000000-0000-4000-a130-000000000006')
  ),
  'cap_reached',
  'the hourly cap of five phone numbers stops a further release'
);

SELECT ok(
  NOT EXISTS (
    SELECT 1
    FROM public.telnyx_release_automation_checks
    WHERE business_id = '10000000-0000-4000-a130-000000000006'
  )
  AND NOT EXISTS (
    SELECT 1
    FROM public.telnyx_resource_release_runs
    WHERE business_id = '10000000-0000-4000-a130-000000000006'
  )
  AND NOT EXISTS (
    SELECT 1
    FROM public.telnyx_managed_resources
    WHERE business_id = '10000000-0000-4000-a130-000000000006'
      AND ownership_state = 'managed_releaseable'
  ),
  'a capped business is left untouched and simply tried again later'
);

-- An hour and a bit later the hourly cap is clear, but two earlier releases
-- of four numbers each put the day at 8: 8 + 4 is over the daily cap of 10.
UPDATE public.telnyx_release_automation_checks
SET prepared_at = now() - interval '2 hours',
    prepared_phone_count = 4
WHERE business_id IN (
  '10000000-0000-4000-a130-000000000001',
  '10000000-0000-4000-a130-000000000005'
);

SELECT is(
  pg_temp.prepare_subscription(
    '10000000-0000-4000-a130-000000000006',
    'sub_a130_6',
    now() - interval '31 days',
    pg_temp.all_resources('10000000-0000-4000-a130-000000000006')
  ),
  'cap_reached',
  'the daily cap of ten phone numbers stops a further release'
);

UPDATE public.telnyx_release_automation_checks
SET prepared_phone_count = 1
WHERE business_id IN (
  '10000000-0000-4000-a130-000000000001',
  '10000000-0000-4000-a130-000000000005'
);

-- ---------------------------------------------------------------------------
-- Account deletion: upgraded shortly before the 60-day deadline
-- ---------------------------------------------------------------------------

UPDATE public.businesses
SET deleted_at = now() - interval '50 days',
    deletion_scheduled_for = now() + interval '10 days'
WHERE id = '10000000-0000-4000-a130-000000000004';

INSERT INTO release_automation_state (name, uuid_value)
VALUES (
  'deleted_run',
  pg_temp.active_run('10000000-0000-4000-a130-000000000004')
);

SELECT ok(
  (
    SELECT run.status = 'parked'
    FROM public.telnyx_resource_release_runs AS run
    JOIN release_automation_state AS state
      ON state.uuid_value = run.id
    WHERE state.name = 'deleted_run'
  )
  AND EXISTS (
    SELECT 1
    FROM public.telnyx_resource_release_reasons AS reason
    JOIN release_automation_state AS state
      ON state.uuid_value = reason.run_id
    WHERE state.name = 'deleted_run'
      AND reason.reason_type = 'account_deletion'
      AND reason.status = 'active'
      AND reason.release_at = now() + interval '10 days'
  ),
  'deleting an account already raises a parked 60-day release reason'
);

SELECT is(
  public.prepare_telnyx_release_automation(
    '10000000-0000-4000-a130-000000000004',
    'account_deletion',
    NULL,
    NULL,
    pg_temp.all_resources('10000000-0000-4000-a130-000000000004'),
    'test_a130'
  ) ->> 'outcome',
  'waiting_period_not_elapsed',
  'a deletion is not touched more than three days before its deadline'
);

SELECT ok(
  NOT EXISTS (
    SELECT 1
    FROM jsonb_array_elements(
      public.telnyx_release_automation_candidates(50)
    ) AS candidate
    WHERE candidate ->> 'business_id'
            = '10000000-0000-4000-a130-000000000004'
  ),
  'nor is it a candidate yet'
);

-- Move the same deletion to two days before its deadline.
DO $near_deadline$
DECLARE
  v_triggered_at timestamptz := now() - interval '58 days';
  v_release_at timestamptz := now() + interval '2 days';
BEGIN
  UPDATE public.businesses
  SET deleted_at = v_triggered_at,
      deletion_scheduled_for = v_release_at
  WHERE id = '10000000-0000-4000-a130-000000000004';

  UPDATE public.telnyx_resource_release_reasons
  SET triggered_at = v_triggered_at,
      release_at = v_release_at,
      updated_at = now()
  WHERE business_id = '10000000-0000-4000-a130-000000000004'
    AND reason_type = 'account_deletion'
    AND status = 'active';

  UPDATE public.telnyx_resource_release_runs
  SET effective_release_at = v_release_at,
      updated_at = now()
  WHERE business_id = '10000000-0000-4000-a130-000000000004'
    AND status = 'parked';
END;
$near_deadline$;

SELECT ok(
  EXISTS (
    SELECT 1
    FROM jsonb_array_elements(
      public.telnyx_release_automation_candidates(50)
    ) AS candidate
    JOIN release_automation_state AS state
      ON state.name = 'deleted_run'
    WHERE candidate ->> 'business_id'
            = '10000000-0000-4000-a130-000000000004'
      AND candidate ->> 'reason_type' = 'account_deletion'
      AND (candidate ->> 'run_id')::uuid = state.uuid_value
      AND candidate ->> 'subject_ref' = state.uuid_value::text
  ),
  'a deletion within three days of its deadline is a candidate'
);

SELECT ok(
  (
    SELECT count(*) FILTER (WHERE action.state = 'held') >= 1
       AND count(*) FILTER (WHERE action.state = 'pending') = 0
    FROM public.telnyx_resource_release_actions AS action
    JOIN release_automation_state AS state
      ON state.uuid_value = action.run_id
    WHERE state.name = 'deleted_run'
  ),
  'before verification the deletion run holds everything and releases nothing'
);

SELECT is(
  public.prepare_telnyx_release_automation(
    '10000000-0000-4000-a130-000000000004',
    'account_deletion',
    NULL,
    NULL,
    pg_temp.resources(ARRAY[]::uuid[]),
    'test_a130'
  ) ->> 'outcome',
  'unverified_phone_number',
  'a deletion with an unverified number stays held'
);

SELECT is(
  public.prepare_telnyx_release_automation(
    '10000000-0000-4000-a130-000000000004',
    'account_deletion',
    NULL,
    NULL,
    pg_temp.all_resources('10000000-0000-4000-a130-000000000004'),
    'test_a130'
  ) ->> 'outcome',
  'prepared',
  'a fully verified deletion is upgraded for release'
);

SELECT ok(
  (
    SELECT run.status = 'parked'
       AND pg_temp.active_run('10000000-0000-4000-a130-000000000004')
             = run.id
    FROM public.telnyx_resource_release_runs AS run
    JOIN release_automation_state AS state
      ON state.uuid_value = run.id
    WHERE state.name = 'deleted_run'
  ),
  'the same run stays parked until the 60 days are up'
);

SELECT ok(
  (
    SELECT count(*) FILTER (
             WHERE action.classification = 'unverified_hold'
                OR action.state IN ('held', 'blocked')
           ) = 0
       AND count(*) FILTER (
             WHERE action.resource_type = 'phone_number'
               AND action.classification = 'managed_releaseable'
               AND action.desired_action = 'release'
               AND action.state = 'pending'
           ) = 1
    FROM public.telnyx_resource_release_actions AS action
    JOIN release_automation_state AS state
      ON state.uuid_value = action.run_id
    WHERE state.name = 'deleted_run'
  ),
  'its held number action is now a pending release and nothing is unverified'
);

SELECT is(
  public.recheck_telnyx_release_automation(
    '10000000-0000-4000-a130-000000000004',
    (SELECT uuid_value FROM release_automation_state WHERE name = 'deleted_run')
  ),
  'waiting_period_not_elapsed',
  'the release-time re-check still refuses before the deadline'
);

SELECT is(
  public.claim_telnyx_release_action('test-a130-worker', 120),
  NULL::jsonb,
  'the worker cannot claim the deletion before its deadline'
);

SELECT ok(
  NOT EXISTS (
    SELECT 1
    FROM jsonb_array_elements(
      public.telnyx_release_automation_candidates(50)
    ) AS candidate
    WHERE candidate ->> 'business_id'
            = '10000000-0000-4000-a130-000000000004'
  ),
  'an upgraded deletion is not offered for set-up again'
);

SELECT is(
  public.stop_telnyx_release_automation(
    '10000000-0000-4000-a130-000000000004',
    (SELECT uuid_value FROM release_automation_state WHERE name = 'deleted_run'),
    NULL,
    NULL,
    'subscription_active_again',
    'test_a130'
  ),
  'not_open',
  'the automation never stops a parked account-deletion run'
);

-- The deadline passes.
DO $past_deadline$
DECLARE
  v_triggered_at timestamptz := now() - interval '60 days 1 second';
  v_release_at timestamptz := now() - interval '1 second';
BEGIN
  UPDATE public.businesses
  SET deleted_at = v_triggered_at,
      deletion_scheduled_for = v_release_at
  WHERE id = '10000000-0000-4000-a130-000000000004';

  UPDATE public.telnyx_resource_release_reasons
  SET triggered_at = v_triggered_at,
      release_at = v_release_at,
      updated_at = now()
  WHERE business_id = '10000000-0000-4000-a130-000000000004'
    AND reason_type = 'account_deletion'
    AND status = 'active';

  UPDATE public.telnyx_resource_release_runs
  SET effective_release_at = v_release_at,
      updated_at = now()
  WHERE business_id = '10000000-0000-4000-a130-000000000004'
    AND status = 'parked';
END;
$past_deadline$;

SELECT is(
  public.recheck_telnyx_release_automation(
    '10000000-0000-4000-a130-000000000004',
    (SELECT uuid_value FROM release_automation_state WHERE name = 'deleted_run')
  ),
  NULL::text,
  'after the deadline the re-check lets the deletion release go ahead'
);

INSERT INTO release_automation_state (name, payload)
VALUES (
  'deleted_action',
  public.claim_telnyx_release_action('test-a130-worker', 120)
);

SELECT ok(
  (
    SELECT (payload ->> 'business_id')::uuid
             = '10000000-0000-4000-a130-000000000004'
       AND (payload ->> 'run_id')::uuid = (
             SELECT uuid_value
             FROM release_automation_state
             WHERE name = 'deleted_run'
           )
       AND payload ->> 'state' = 'leased'
    FROM release_automation_state
    WHERE name = 'deleted_action'
  ),
  'after the deadline the worker claims the deleted account''s action'
);

SELECT is(
  public.stop_telnyx_release_automation(
    '10000000-0000-4000-a130-000000000004',
    (SELECT uuid_value FROM release_automation_state WHERE name = 'deleted_run'),
    (
      SELECT (payload ->> 'id')::uuid
      FROM release_automation_state
      WHERE name = 'deleted_action'
    ),
    (
      SELECT (payload ->> 'lease_token')::uuid
      FROM release_automation_state
      WHERE name = 'deleted_action'
    ),
    'account_restored',
    'test_a130'
  ),
  'account_deletion_owns_run',
  'the automation never cancels or blocks an account-deletion run'
);

SELECT is(
  public.complete_telnyx_release_automation(
    '10000000-0000-4000-a130-000000000004',
    (SELECT uuid_value FROM release_automation_state WHERE name = 'deleted_run'),
    'test_a130'
  ),
  'account_deletion_owns_run',
  'and never closes one: account cleanup does that'
);

-- ---------------------------------------------------------------------------
-- Single-business test mode and the kill switch
-- ---------------------------------------------------------------------------

UPDATE public.telnyx_resource_release_config
SET mode = 'single_business',
    single_business_id = '10000000-0000-4000-a130-000000000003',
    updated_by = 'test_a130_single'
WHERE id = 1;

SELECT is(
  public.telnyx_release_automation_blocker(
    '10000000-0000-4000-a130-000000000006',
    'subscription_ended',
    false
  ),
  'outside_single_business_test',
  'in single-business mode every other business is blocked'
);

SELECT ok(
  NOT EXISTS (
    SELECT 1
    FROM jsonb_array_elements(
      public.telnyx_release_automation_candidates(50)
    ) AS candidate
    WHERE candidate ->> 'business_id'
            <> '10000000-0000-4000-a130-000000000003'
  ),
  'and no other business is a candidate'
);

UPDATE public.telnyx_resource_release_config
SET mode = 'disabled',
    single_business_id = NULL,
    updated_by = 'test_a130_kill_switch'
WHERE id = 1;

SELECT is(
  public.telnyx_release_automation_candidates(50),
  '[]'::jsonb,
  'the kill switch empties the candidate list'
);

SELECT is(
  pg_temp.prepare_subscription(
    '10000000-0000-4000-a130-000000000006',
    'sub_a130_6',
    now() - interval '31 days',
    pg_temp.all_resources('10000000-0000-4000-a130-000000000006')
  ),
  'release_disabled',
  'the kill switch stops new releases being set up'
);

SELECT is(
  public.recheck_telnyx_release_automation(
    '10000000-0000-4000-a130-000000000004',
    (SELECT uuid_value FROM release_automation_state WHERE name = 'deleted_run')
  ),
  'release_disabled',
  'the kill switch stops a release that is already in progress'
);

SELECT is(
  public.claim_telnyx_release_action('test-a130-worker', 120),
  NULL::jsonb,
  'and nothing can be claimed'
);

-- ===========================================================================
-- Second half: other people's numbers, the server role, housekeeping and the
-- hand-over to account cleanup.
--
-- Businesses (ids end in two digits):
--   ...11 partner client             ...16 deleted, released after its scrub
--   ...12 holds a shared brand       ...17 two numbers, one step parked
--   ...13 shared-registration member ...18 comes back while release is off
--   ...14 texting upgrade in flight  ...19 deleted, release overdue
--   ...15 blocked after set-up       ...20 released end to end as the server
-- ===========================================================================

UPDATE public.telnyx_resource_release_config
SET mode = 'enabled',
    single_business_id = NULL,
    updated_by = 'test_a130_second_half'
WHERE id = 1;

CREATE FUNCTION pg_temp.biz(n integer) RETURNS uuid
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT ('10000000-0000-4000-a130-0000000000' || n)::uuid
$$;

CREATE FUNCTION pg_temp.owner_of(n integer) RETURNS uuid
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT ('00000000-0000-4000-a130-0000000000' || n)::uuid
$$;

CREATE FUNCTION pg_temp.phone_of(n integer) RETURNS uuid
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT ('20000000-0000-4000-a130-0000000001' || n)::uuid
$$;

-- The hard caps count set-ups from the last hour and day. Scenarios below
-- are independent of the caps, so earlier set-ups are moved out of range.
CREATE FUNCTION pg_temp.age_setups() RETURNS void
LANGUAGE sql
AS $$
  UPDATE public.telnyx_release_automation_checks
  SET prepared_at = now() - interval '2 days'
  WHERE prepared_at IS NOT NULL
$$;

-- True when the automation left a business exactly as it found it.
CREATE FUNCTION pg_temp.untouched(p_business_id uuid) RETURNS boolean
LANGUAGE sql
AS $$
  SELECT NOT EXISTS (
           SELECT 1
           FROM public.telnyx_resource_release_runs AS run
           WHERE run.business_id = p_business_id
         )
     AND NOT EXISTS (
           SELECT 1
           FROM public.telnyx_managed_resources AS resource
           WHERE resource.business_id = p_business_id
             AND resource.ownership_state = 'managed_releaseable'
         )
     AND NOT EXISTS (
           SELECT 1
           FROM public.telnyx_release_automation_checks AS ledger
           WHERE ledger.business_id = p_business_id
         )
     AND NOT EXISTS (
           SELECT 1
           FROM public.phone_numbers AS phone
           WHERE phone.business_id = p_business_id
             AND (
               phone.is_active IS NOT TRUE
               OR phone.telnyx_phone_number_id IS NULL
               OR phone.released_at IS NOT NULL
             )
         )
     AND COALESCE(
           (
             SELECT business.telnyx_resource_state = 'active'
                AND business.active_telnyx_release_run_id IS NULL
             FROM public.businesses AS business
             WHERE business.id = p_business_id
           ),
           false
         )
$$;

-- True while every number of a business is still held at Telnyx as far as
-- the app knows: nothing was released.
CREATE FUNCTION pg_temp.numbers_kept(p_business_id uuid) RETURNS boolean
LANGUAGE sql
AS $$
  SELECT count(*) >= 1
     AND bool_and(
           phone.telnyx_phone_number_id IS NOT NULL
           AND phone.released_at IS NULL
           AND phone.resource_status IS DISTINCT FROM 'released'
         )
  FROM public.phone_numbers AS phone
  WHERE phone.business_id = p_business_id
$$;

CREATE FUNCTION pg_temp.run_status(p_run_id uuid) RETURNS text
LANGUAGE sql
AS $$
  SELECT run.status
  FROM public.telnyx_resource_release_runs AS run
  WHERE run.id = p_run_id
$$;

-- Move a deleted account's deadline (and its parked release) in time.
CREATE FUNCTION pg_temp.move_deletion(
  p_business_id uuid,
  p_release_at timestamptz
) RETURNS void
LANGUAGE plpgsql
AS $$
BEGIN
  UPDATE public.businesses
  SET deleted_at = p_release_at - interval '60 days',
      deletion_scheduled_for = p_release_at
  WHERE id = p_business_id;

  UPDATE public.telnyx_resource_release_reasons
  SET triggered_at = p_release_at - interval '60 days',
      release_at = p_release_at,
      updated_at = now()
  WHERE business_id = p_business_id
    AND reason_type = 'account_deletion'
    AND status = 'active';

  UPDATE public.telnyx_resource_release_runs
  SET effective_release_at = p_release_at,
      updated_at = now()
  WHERE business_id = p_business_id
    AND status IN ('parked', 'release_pending', 'releasing');
END;
$$;

-- Housekeeping throttles itself to once an hour. The clock does not move
-- inside a test, so the throttle is cleared by hand between scenarios.
CREATE FUNCTION pg_temp.housekeeping() RETURNS jsonb
LANGUAGE plpgsql
AS $$
BEGIN
  UPDATE public.telnyx_release_automation_settings
  SET last_housekeeping_at = NULL
  WHERE id = 1;

  RETURN public.telnyx_release_automation_housekeeping(
    3600,
    20,
    'test_a130_housekeeping'
  );
END;
$$;

SELECT pg_temp.age_setups();

INSERT INTO auth.users (id, email)
SELECT
  pg_temp.owner_of(n),
  'release-automation-' || n || '@example.test'
FROM generate_series(11, 20) AS n;

INSERT INTO public.businesses (id, owner_id, name, business_type, slug)
SELECT
  pg_temp.biz(n),
  pg_temp.owner_of(n),
  'Release Automation ' || n,
  'general',
  'release-automation-' || n
FROM generate_series(11, 20) AS n;

UPDATE public.businesses
SET telnyx_resource_state = 'active'
WHERE id IN (SELECT pg_temp.biz(n) FROM generate_series(11, 20) AS n);

INSERT INTO public.phone_numbers (
  id,
  business_id,
  phone_number,
  telnyx_phone_number_id,
  is_active
)
SELECT
  pg_temp.phone_of(n),
  pg_temp.biz(n),
  '+13175551' || (400 + n),
  '1293384261075731' || (400 + n),
  true
FROM generate_series(11, 20) AS n;

-- Business 17 has a second number.
INSERT INTO public.phone_numbers (
  id,
  business_id,
  phone_number,
  telnyx_phone_number_id,
  is_active
) VALUES (
  '20000000-0000-4000-a130-000000000217',
  pg_temp.biz(17),
  '+13175551497',
  '1293384261075731497',
  true
);

-- Ended subscriptions for everyone except the two deleted accounts.
INSERT INTO public.subscriptions (
  business_id,
  stripe_customer_id,
  stripe_subscription_id,
  plan,
  status,
  current_period_start,
  current_period_end
)
SELECT
  pg_temp.biz(n),
  'cus_a130_' || n,
  'sub_a130_' || n,
  'full',
  'canceled',
  now() - interval '61 days',
  now() - interval '31 days'
FROM unnest(ARRAY[11, 12, 13, 14, 15, 17, 18, 20]) AS n;

SELECT ok(
  (
    SELECT bool_and(
      public.telnyx_release_automation_blocker(
        pg_temp.biz(n),
        'subscription_ended',
        false
      ) IS NULL
    )
    FROM unnest(ARRAY[11, 12, 13, 14, 15, 17, 18, 20]) AS n
  ),
  'before anything is added, each new business could be released'
);

-- ---------------------------------------------------------------------------
-- A partner's client is never released automatically
-- ---------------------------------------------------------------------------

INSERT INTO public.partners (id, name, slug, domain_status, status)
VALUES (
  '30000000-0000-4000-a130-000000000001',
  'Release Automation Partner',
  'release-automation-partner',
  'pending',
  'active'
);

UPDATE public.businesses
SET partner_id = '30000000-0000-4000-a130-000000000001'
WHERE id = pg_temp.biz(11);

SELECT is(
  public.telnyx_release_automation_blocker(
    pg_temp.biz(11),
    'subscription_ended',
    false
  ),
  'partner_managed',
  'a business that belongs to a partner is never set up for release'
);

SELECT is(
  public.telnyx_release_automation_blocker(pg_temp.biz(11), NULL, true),
  'partner_managed',
  'and a release already under way stops when a partner takes the business'
);

SELECT is(
  pg_temp.prepare_subscription(
    pg_temp.biz(11),
    'sub_a130_11',
    now() - interval '31 days',
    pg_temp.all_resources(pg_temp.biz(11))
  ),
  'partner_managed',
  'a fully verified request for a partner''s client is still refused'
);

UPDATE public.businesses
SET partner_id = NULL,
    billing_mode = 'invoiced',
    partner_plan = 'full'
WHERE id = pg_temp.biz(11);

SELECT is(
  public.telnyx_release_automation_blocker(
    pg_temp.biz(11),
    'subscription_ended',
    false
  ),
  'partner_managed',
  'a partner-billed business is refused even without the partner link'
);

SELECT is(
  pg_temp.prepare_subscription(
    pg_temp.biz(11),
    'sub_a130_11',
    now() - interval '31 days',
    pg_temp.all_resources(pg_temp.biz(11))
  ),
  'partner_managed',
  'and cannot be set up for release'
);

SELECT ok(
  pg_temp.untouched(pg_temp.biz(11)),
  'the partner''s client was left exactly as it was'
);

-- ---------------------------------------------------------------------------
-- A registration shared with another business is never released
-- ---------------------------------------------------------------------------

UPDATE public.businesses
SET telnyx_brand_id = '05000000-0000-4000-a130-0000000000b1',
    telnyx_brand_source = 'created_by_simplassist'
WHERE id = pg_temp.biz(12);

SELECT is(
  public.telnyx_release_automation_blocker(
    pg_temp.biz(12),
    'subscription_ended',
    false
  ),
  NULL::text,
  'a brand SimplAssist created for one business alone is no blocker'
);

INSERT INTO public.telnyx_managed_resources (
  id,
  business_id,
  resource_type,
  provider_id,
  public_tcr_id,
  provider_origin,
  ownership_state
) VALUES (
  '40000000-0000-4000-a130-000000000001',
  pg_temp.biz(12),
  'brand',
  '05000000-0000-4000-a130-0000000000b1',
  'BA130X1',
  'created_by_simplassist',
  'unverified_hold'
);

INSERT INTO public.shared_business_registrations (
  id,
  normalized_ein,
  legal_identity,
  identity_fingerprint,
  telnyx_brand_id,
  tcr_brand_id,
  brand_resource_id,
  brand_status,
  provider_verified_at,
  created_by
) VALUES (
  '50000000-0000-4000-a130-000000000001',
  '130000001',
  '{}'::jsonb,
  repeat('a', 64),
  '05000000-0000-4000-a130-0000000000b1',
  'BA130X1',
  '40000000-0000-4000-a130-000000000001',
  'approved',
  now(),
  pg_temp.owner_of(12)
);

INSERT INTO public.shared_business_registration_members (
  business_id,
  registration_id,
  owner_id,
  identity_version,
  purpose,
  state,
  approved_by
) VALUES (
  pg_temp.biz(13),
  '50000000-0000-4000-a130-000000000001',
  pg_temp.owner_of(13),
  1,
  'existing_account',
  'revoked',
  pg_temp.owner_of(12)
);

SELECT is(
  public.telnyx_release_automation_blocker(
    pg_temp.biz(12),
    'subscription_ended',
    false
  ),
  'shared_registration',
  'a business whose brand is a shared registration is never set up'
);

SELECT is(
  public.telnyx_release_automation_blocker(pg_temp.biz(12), NULL, true),
  'shared_registration',
  'and a release under way stops when its brand becomes shared'
);

SELECT is(
  pg_temp.prepare_subscription(
    pg_temp.biz(12),
    'sub_a130_12',
    now() - interval '31 days',
    pg_temp.all_resources(pg_temp.biz(12))
  ),
  'shared_registration',
  'a verified request for the shared brand''s holder is refused'
);

SELECT is(
  public.telnyx_release_automation_blocker(
    pg_temp.biz(13),
    'subscription_ended',
    false
  ),
  'shared_registration',
  'a member of a shared registration is refused, even a revoked one'
);

SELECT is(
  public.telnyx_release_automation_blocker(pg_temp.biz(13), NULL, true),
  'shared_registration',
  'the same holds at release time'
);

SELECT is(
  pg_temp.prepare_subscription(
    pg_temp.biz(13),
    'sub_a130_13',
    now() - interval '31 days',
    pg_temp.all_resources(pg_temp.biz(13))
  ),
  'shared_registration',
  'a verified request for a member is refused'
);

SELECT ok(
  pg_temp.untouched(pg_temp.biz(12)) AND pg_temp.untouched(pg_temp.biz(13)),
  'both businesses of the shared registration were left exactly as they were'
);

-- ---------------------------------------------------------------------------
-- A texting upgrade in flight is never interrupted
-- ---------------------------------------------------------------------------

INSERT INTO public.chat_texting_upgrades (
  id,
  business_id,
  owner_id,
  source_subscription_id,
  source_customer_id,
  target_plan,
  state
) VALUES (
  '70000000-0000-4000-a130-000000000014',
  pg_temp.biz(14),
  pg_temp.owner_of(14),
  'sub_a130_14',
  'cus_a130_14',
  'sms_only',
  'draft'
);

SELECT is(
  public.telnyx_release_automation_blocker(
    pg_temp.biz(14),
    'subscription_ended',
    false
  ),
  'texting_upgrade_in_flight',
  'a business part-way through a texting upgrade is never set up'
);

SELECT is(
  public.telnyx_release_automation_blocker(pg_temp.biz(14), NULL, true),
  'texting_upgrade_in_flight',
  'and a release under way stops when an upgrade starts'
);

SELECT is(
  pg_temp.prepare_subscription(
    pg_temp.biz(14),
    'sub_a130_14',
    now() - interval '31 days',
    pg_temp.all_resources(pg_temp.biz(14))
  ),
  'texting_upgrade_in_flight',
  'a verified request during an upgrade is refused'
);

UPDATE public.chat_texting_upgrades
SET state = 'abandoned'
WHERE id = '70000000-0000-4000-a130-000000000014';

SELECT is(
  public.telnyx_release_automation_blocker(
    pg_temp.biz(14),
    'subscription_ended',
    false
  ),
  NULL::text,
  'an abandoned upgrade no longer blocks'
);

INSERT INTO public.review_sms_accounts (
  id,
  business_id,
  owner_id,
  state,
  billing_source
) VALUES (
  '60000000-0000-4000-a130-000000000014',
  pg_temp.biz(14),
  pg_temp.owner_of(14),
  'carrier_pending',
  'direct'
);

SELECT is(
  public.telnyx_release_automation_blocker(
    pg_temp.biz(14),
    'subscription_ended',
    false
  ),
  'review_texting_in_flight',
  'a review-texting registration waiting on the carrier blocks set-up'
);

SELECT is(
  public.telnyx_release_automation_blocker(pg_temp.biz(14), NULL, true),
  'review_texting_in_flight',
  'and blocks at release time'
);

SELECT is(
  pg_temp.prepare_subscription(
    pg_temp.biz(14),
    'sub_a130_14',
    now() - interval '31 days',
    pg_temp.all_resources(pg_temp.biz(14))
  ),
  'review_texting_in_flight',
  'a verified request during review-texting registration is refused'
);

UPDATE public.review_sms_accounts
SET state = 'released'
WHERE id = '60000000-0000-4000-a130-000000000014';

SELECT is(
  public.telnyx_release_automation_blocker(
    pg_temp.biz(14),
    'subscription_ended',
    false
  ),
  NULL::text,
  'a released review-texting account no longer blocks'
);

INSERT INTO public.review_texting_provider_upgrades (
  upgrade_id,
  business_id,
  owner_id,
  review_account_id,
  stage,
  source_campaign_id,
  brand_id,
  messaging_profile_id,
  phone_number_id,
  phone_number,
  filing,
  filing_hash,
  retirement_state
) VALUES (
  '70000000-0000-4000-a130-000000000014',
  pg_temp.biz(14),
  pg_temp.owner_of(14),
  '60000000-0000-4000-a130-000000000014',
  'review_ready',
  'CSRC130',
  'brand-a130',
  'profile-a130',
  pg_temp.phone_of(14),
  '+13175551414',
  '{}'::jsonb,
  repeat('b', 64),
  'pending'
);

SELECT is(
  public.telnyx_release_automation_blocker(
    pg_temp.biz(14),
    'subscription_ended',
    false
  ),
  'texting_upgrade_in_flight',
  'an upgrade whose old campaign is still being retired blocks set-up'
);

SELECT is(
  public.telnyx_release_automation_blocker(pg_temp.biz(14), NULL, true),
  'texting_upgrade_in_flight',
  'and blocks at release time'
);

SELECT is(
  pg_temp.prepare_subscription(
    pg_temp.biz(14),
    'sub_a130_14',
    now() - interval '31 days',
    pg_temp.all_resources(pg_temp.biz(14))
  ),
  'texting_upgrade_in_flight',
  'a verified request during campaign retirement is refused'
);

SELECT ok(
  pg_temp.untouched(pg_temp.biz(14)),
  'the upgrading business was left exactly as it was'
);

UPDATE public.review_texting_provider_upgrades
SET retirement_state = 'done'
WHERE business_id = pg_temp.biz(14);

SELECT is(
  public.telnyx_release_automation_blocker(
    pg_temp.biz(14),
    'subscription_ended',
    false
  ),
  NULL::text,
  'a finished upgrade no longer blocks'
);

-- ---------------------------------------------------------------------------
-- The whole release, run as the server role the app really uses
-- ---------------------------------------------------------------------------

-- Rows in the two newest child tables of a business, to show a release never
-- needs them changed or removed.
INSERT INTO public.conversations (id, business_id, channel)
VALUES (
  '80000000-0000-4000-a130-000000000020',
  pg_temp.biz(20),
  'sms'
);

INSERT INTO public.messages (id, conversation_id, business_id, role, content, channel)
VALUES (
  '81000000-0000-4000-a130-000000000020',
  '80000000-0000-4000-a130-000000000020',
  pg_temp.biz(20),
  'customer',
  'hello',
  'sms'
);

INSERT INTO public.ai_reply_jobs (
  id,
  source_message_id,
  business_id,
  conversation_id,
  purpose,
  business_number,
  source_created_at
) VALUES (
  '82000000-0000-4000-a130-000000000020',
  '81000000-0000-4000-a130-000000000020',
  pg_temp.biz(20),
  '80000000-0000-4000-a130-000000000020',
  'ai_reply',
  '+13175551420',
  now()
);

INSERT INTO public.google_calendar_reconnect_notices (
  business_id,
  credential_version
) VALUES (
  pg_temp.biz(20),
  '83000000-0000-4000-a130-000000000020'
);

GRANT ALL ON TABLE release_automation_state TO service_role;

INSERT INTO release_automation_state (name, payload)
VALUES ('server_resources', pg_temp.all_resources(pg_temp.biz(20)));

SET LOCAL ROLE service_role;

SELECT throws_ok(
  $$
    UPDATE public.telnyx_release_automation_checks
    SET outcome = 'prepared'
  $$,
  '42501',
  NULL,
  'the server role cannot write the ledger directly'
);

SELECT throws_ok(
  $$
    UPDATE public.telnyx_release_automation_settings
    SET automation_starts_at = now() - interval '10 years'
  $$,
  '42501',
  NULL,
  'the server role cannot move the cut-off date'
);

INSERT INTO release_automation_state (name, payload)
SELECT
  'server_prepare',
  public.prepare_telnyx_release_automation(
    '10000000-0000-4000-a130-000000000020',
    'subscription_ended',
    'sub_a130_20',
    now() - interval '31 days',
    resources.payload,
    'test_a130_server'
  )
FROM release_automation_state AS resources
WHERE resources.name = 'server_resources';

INSERT INTO release_automation_state (name, payload)
VALUES (
  'server_action',
  public.claim_telnyx_release_action('test-a130-server', 120)
);

INSERT INTO release_automation_state (name, text_value)
SELECT
  'server_recheck',
  COALESCE(
    public.recheck_telnyx_release_automation(
      '10000000-0000-4000-a130-000000000020',
      (action.payload ->> 'run_id')::uuid
    ),
    'clear'
  )
FROM release_automation_state AS action
WHERE action.name = 'server_action';

SELECT throws_ok(
  $$
    INSERT INTO public.telnyx_release_automation_provider_calls (
      action_id, run_id, business_id, resource_type, lease_token
    )
    SELECT action.id, action.run_id, action.business_id, 'phone_number',
           gen_random_uuid()
    FROM public.telnyx_resource_release_actions AS action
    LIMIT 1
  $$,
  '42501',
  NULL,
  'the server role cannot record a call to Telnyx except through the final check'
);

SELECT throws_ok(
  $$
    SELECT public.telnyx_release_automation_stop_run(
      '10000000-0000-4000-a130-000000000020',
      gen_random_uuid(), NULL, NULL, 'x', 'x', false
    )
  $$,
  '42501',
  NULL,
  'the server role cannot call the internal stop helper'
);

SELECT throws_ok(
  $$
    SELECT public.authorize_telnyx_remote_mutation_before_release_automation(
      '10000000-0000-4000-a130-000000000020',
      'release_worker', 'release_phone_number', '1293384261075731420',
      gen_random_uuid(), gen_random_uuid(),
      '03400000-0000-4000-a000-0000000000aa', '340000000001'
    )
  $$,
  '42501',
  NULL,
  'the server role cannot go round the new gate to the earlier one'
);

-- The gate before the final check has recorded the call: refused.
INSERT INTO release_automation_state (name, payload)
SELECT
  'server_permit_early',
  COALESCE(
    public.authorize_telnyx_remote_mutation(
    p_business_id => '10000000-0000-4000-a130-000000000020',
    p_context => 'release_worker',
    p_operation => 'release_phone_number',
    p_provider_id => '1293384261075731420',
    p_action_id => (action.payload ->> 'id')::uuid,
    p_lease_token => (action.payload ->> 'lease_token')::uuid,
    p_expected_shared_messaging_profile_id =>
      '03400000-0000-4000-a000-0000000000aa',
    p_expected_shared_voice_application_id => '340000000001'
  ),
    '{"refused": true}'::jsonb
  )
FROM release_automation_state AS action
WHERE action.name = 'server_action';

INSERT INTO release_automation_state (name, payload)
SELECT
  'server_begin',
  public.begin_telnyx_release_provider_call(
    '10000000-0000-4000-a130-000000000020',
    (action.payload ->> 'run_id')::uuid,
    (action.payload ->> 'id')::uuid,
    (action.payload ->> 'lease_token')::uuid
  )
FROM release_automation_state AS action
WHERE action.name = 'server_action';

-- The same gate the app passes immediately before it calls Telnyx.
INSERT INTO release_automation_state (name, payload)
SELECT
  'server_permit',
  public.authorize_telnyx_remote_mutation(
    p_business_id => '10000000-0000-4000-a130-000000000020',
    p_context => 'release_worker',
    p_operation => 'release_phone_number',
    p_provider_id => '1293384261075731420',
    p_action_id => (action.payload ->> 'id')::uuid,
    p_lease_token => (action.payload ->> 'lease_token')::uuid,
    p_expected_shared_messaging_profile_id =>
      '03400000-0000-4000-a000-0000000000aa',
    p_expected_shared_voice_application_id => '340000000001'
  )
FROM release_automation_state AS action
WHERE action.name = 'server_action';

INSERT INTO release_automation_state (name, payload)
SELECT
  'server_finish',
  to_jsonb(
    public.finish_telnyx_release_action(
      p_action_id => (action.payload ->> 'id')::uuid,
      p_lease_token => (action.payload ->> 'lease_token')::uuid,
      p_outcome => 'succeeded',
      p_provider_confirmation_code => 'test_a130_release_accepted',
      p_error_code => NULL,
      p_error_message => NULL,
      p_retry_at => NULL
    )
  )
FROM release_automation_state AS action
WHERE action.name = 'server_action';

INSERT INTO release_automation_state (name, payload)
VALUES (
  'server_second_claim',
  COALESCE(
    public.claim_telnyx_release_action('test-a130-server', 120),
    '{"none": true}'::jsonb
  )
);

INSERT INTO release_automation_state (name, text_value)
SELECT
  'server_complete',
  public.complete_telnyx_release_automation(
    '10000000-0000-4000-a130-000000000020',
    (action.payload ->> 'run_id')::uuid,
    'test_a130_server'
  )
FROM release_automation_state AS action
WHERE action.name = 'server_action';

RESET ROLE;

SELECT is(
  (
    SELECT payload ->> 'outcome'
    FROM release_automation_state
    WHERE name = 'server_prepare'
  ),
  'prepared',
  'the server role can set a release up'
);

SELECT ok(
  (
    SELECT (payload ->> 'business_id')::uuid = pg_temp.biz(20)
       AND payload ->> 'state' = 'leased'
       AND payload ->> 'resource_type' = 'phone_number'
       AND payload ->> 'provider_id' = '1293384261075731420'
    FROM release_automation_state
    WHERE name = 'server_action'
  ),
  'the server role is handed that business''s number release'
);

SELECT is(
  (
    SELECT text_value
    FROM release_automation_state
    WHERE name = 'server_recheck'
  ),
  'clear',
  'the release-time re-check passes for the server role'
);

SELECT is(
  (
    SELECT payload
    FROM release_automation_state
    WHERE name = 'server_permit_early'
  ),
  '{"refused": true}'::jsonb,
  'for the server role too, the gate refuses before the final check has run'
);

SELECT is(
  (
    SELECT payload
    FROM release_automation_state
    WHERE name = 'server_begin'
  ),
  '{"go": true, "provider_attempts": 1}'::jsonb,
  'the server role passes the final check'
);

SELECT ok(
  (
    SELECT payload IS NOT NULL
       AND jsonb_typeof(payload) = 'object'
       AND payload ->> 'provider_id' = '1293384261075731420'
    FROM release_automation_state
    WHERE name = 'server_permit'
  ),
  'after the final check, the gate authorizes the Telnyx call for this number'
);

SELECT is(
  (
    SELECT payload
    FROM release_automation_state
    WHERE name = 'server_finish'
  ),
  'true'::jsonb,
  'the server role records the confirmed release'
);

SELECT is(
  (
    SELECT payload
    FROM release_automation_state
    WHERE name = 'server_second_claim'
  ),
  '{"none": true}'::jsonb,
  'nothing else is handed out'
);

SELECT is(
  (
    SELECT text_value
    FROM release_automation_state
    WHERE name = 'server_complete'
  ),
  'completed',
  'the server role closes the finished release'
);

SELECT ok(
  (
    SELECT phone.resource_status = 'released'
       AND phone.is_active IS FALSE
       AND phone.telnyx_phone_number_id IS NULL
    FROM public.phone_numbers AS phone
    WHERE phone.id = pg_temp.phone_of(20)
  )
  AND (
    SELECT business.telnyx_resource_state = 'provisioning'
       AND business.active_telnyx_release_run_id IS NULL
    FROM public.businesses AS business
    WHERE business.id = pg_temp.biz(20)
  ),
  'the number is released and the business is free to set up again'
);

SELECT ok(
  EXISTS (
    SELECT 1
    FROM public.ai_reply_jobs AS job
    WHERE job.id = '82000000-0000-4000-a130-000000000020'
      AND job.business_id = pg_temp.biz(20)
      AND job.status = 'pending'
      AND job.business_number = '+13175551420'
  )
  AND EXISTS (
    SELECT 1
    FROM public.google_calendar_reconnect_notices AS notice
    WHERE notice.business_id = pg_temp.biz(20)
      AND notice.credential_version
            = '83000000-0000-4000-a130-000000000020'
  ),
  'queued AI replies and calendar notices neither block nor change'
);

SELECT pg_temp.age_setups();

-- ---------------------------------------------------------------------------
-- Something changes after set-up: the release-time re-check stops it
-- ---------------------------------------------------------------------------

SELECT is(
  pg_temp.prepare_subscription(
    pg_temp.biz(15),
    'sub_a130_15',
    now() - interval '31 days',
    pg_temp.all_resources(pg_temp.biz(15))
  ),
  'prepared',
  'a release is set up for a business that is clear today'
);

INSERT INTO release_automation_state (name, uuid_value)
VALUES ('changed_run', pg_temp.active_run(pg_temp.biz(15)));

SELECT pg_temp.age_setups();

UPDATE public.businesses
SET partner_id = '30000000-0000-4000-a130-000000000001'
WHERE id = pg_temp.biz(15);

SELECT is(
  public.recheck_telnyx_release_automation(
    pg_temp.biz(15),
    (SELECT uuid_value FROM release_automation_state WHERE name = 'changed_run')
  ),
  'partner_managed',
  'a partner taking the business over after set-up stops the release'
);

SELECT is(
  public.stop_telnyx_release_automation(
    pg_temp.biz(15),
    (SELECT uuid_value FROM release_automation_state WHERE name = 'changed_run'),
    NULL,
    NULL,
    'partner_managed',
    'test_a130'
  ),
  'canceled',
  'and the untouched release is undone'
);

SELECT ok(
  (
    SELECT business.telnyx_resource_state = 'active'
       AND business.active_telnyx_release_run_id IS NULL
       AND business.partner_id = '30000000-0000-4000-a130-000000000001'
    FROM public.businesses AS business
    WHERE business.id = pg_temp.biz(15)
  )
  AND (
    SELECT phone.is_active IS TRUE
       AND phone.resource_status = 'active'
       AND phone.telnyx_phone_number_id = '1293384261075731415'
       AND phone.released_at IS NULL
    FROM public.phone_numbers AS phone
    WHERE phone.id = pg_temp.phone_of(15)
  ),
  'the partner''s new client keeps a working number'
);

-- ---------------------------------------------------------------------------
-- Housekeeping
-- ---------------------------------------------------------------------------

SELECT throws_ok(
  $$ SELECT public.telnyx_release_automation_housekeeping(30, 20, 'test') $$,
  '22023',
  'telnyx_release_automation_invalid_request',
  'a housekeeping interval under one minute is rejected'
);

SELECT throws_ok(
  $$ SELECT public.telnyx_release_automation_housekeeping(3600, 51, 'test') $$,
  '22023',
  'telnyx_release_automation_invalid_request',
  'an oversized housekeeping page is rejected'
);

-- The deleted account from earlier (business 4) still has a step reserved by
-- a worker. Make its release eight days overdue.
SELECT pg_temp.move_deletion(
  '10000000-0000-4000-a130-000000000004',
  now() - interval '8 days'
);

SELECT is(
  pg_temp.housekeeping(),
  '{"ran": true, "items": []}'::jsonb,
  'a release with a step reserved by a worker is left alone, even overdue'
);

SELECT is(
  public.telnyx_release_automation_housekeeping(
    3600,
    20,
    'test_a130_housekeeping'
  ),
  '{"ran": false, "items": []}'::jsonb,
  'housekeeping runs at most once an hour'
);

SELECT is(
  pg_temp.run_status(
    (SELECT uuid_value FROM release_automation_state WHERE name = 'deleted_run')
  ),
  'releasing',
  'the reserved release is still open'
);

-- The worker died: its reservation runs out.
UPDATE public.telnyx_resource_release_actions
SET lease_expires_at = now() - interval '1 second'
WHERE id = (
  SELECT (payload ->> 'id')::uuid
  FROM release_automation_state
  WHERE name = 'deleted_action'
);

INSERT INTO release_automation_state (name, payload)
VALUES ('overdue_leased', pg_temp.housekeeping());

SELECT ok(
  (
    SELECT (payload ->> 'ran')::boolean
       AND jsonb_array_length(payload -> 'items') = 1
       AND payload #>> '{items,0,business_id}'
             = '10000000-0000-4000-a130-000000000004'
       AND payload #>> '{items,0,reason_type}' = 'account_deletion'
       AND payload #>> '{items,0,outcome}' = 'release_overdue'
       AND (payload #>> '{items,0,run_id}')::uuid = (
             SELECT uuid_value
             FROM release_automation_state
             WHERE name = 'deleted_run'
           )
    FROM release_automation_state
    WHERE name = 'overdue_leased'
  ),
  'a deleted account''s release still open a week late is parked for staff'
);

SELECT ok(
  (
    SELECT run.status = 'blocked'
       AND run.support_required_at IS NOT NULL
    FROM public.telnyx_resource_release_runs AS run
    JOIN release_automation_state AS state
      ON state.uuid_value = run.id
    WHERE state.name = 'deleted_run'
  )
  AND (
    SELECT action.state = 'blocked'
       AND action.lease_token IS NULL
       AND action.last_error_code = 'release_overdue'
       AND action.support_required_at IS NOT NULL
    FROM public.telnyx_resource_release_actions AS action
    JOIN release_automation_state AS state
      ON (state.payload ->> 'id')::uuid = action.id
    WHERE state.name = 'deleted_action'
  )
  AND EXISTS (
    SELECT 1
    FROM public.telnyx_resource_release_events AS event
    JOIN release_automation_state AS state
      ON state.uuid_value = event.run_id
    WHERE state.name = 'deleted_run'
      AND event.event_type = 'automation_release_blocked'
      AND event.reason_code = 'release_overdue'
      AND event.actor = 'test_a130_housekeeping'
  ),
  'the run, its step and the event log all show why it was parked'
);

SELECT ok(
  pg_temp.numbers_kept('10000000-0000-4000-a130-000000000004'),
  'parking releases nothing: the number is still held'
);

-- Two deleted accounts, verified two days before their deadline, and one
-- ended subscription with two numbers.
UPDATE public.businesses
SET deleted_at = now() - interval '58 days',
    deletion_scheduled_for = now() + interval '2 days'
WHERE id IN (pg_temp.biz(16), pg_temp.biz(19));

SELECT is(
  public.prepare_telnyx_release_automation(
    pg_temp.biz(16),
    'account_deletion',
    NULL,
    NULL,
    pg_temp.all_resources(pg_temp.biz(16)),
    'test_a130'
  ) ->> 'outcome',
  'prepared',
  'a deleted account is verified before its deadline'
);

SELECT pg_temp.age_setups();

SELECT is(
  public.prepare_telnyx_release_automation(
    pg_temp.biz(19),
    'account_deletion',
    NULL,
    NULL,
    pg_temp.all_resources(pg_temp.biz(19)),
    'test_a130'
  ) ->> 'outcome',
  'prepared',
  'and so is a second one'
);

SELECT pg_temp.age_setups();

INSERT INTO release_automation_state (name, uuid_value)
VALUES
  ('scrubbed_run', pg_temp.active_run(pg_temp.biz(16))),
  ('overdue_run', pg_temp.active_run(pg_temp.biz(19)));

SELECT is(
  pg_temp.prepare_subscription(
    pg_temp.biz(17),
    'sub_a130_17',
    now() - interval '31 days',
    pg_temp.all_resources(pg_temp.biz(17))
  ),
  'prepared',
  'a business with two numbers is set up for release'
);

SELECT pg_temp.age_setups();

INSERT INTO release_automation_state (name, uuid_value)
VALUES ('half_run', pg_temp.active_run(pg_temp.biz(17)));

INSERT INTO release_automation_state (name, payload)
VALUES (
  'half_action',
  public.claim_telnyx_release_action('test-a130-worker', 120)
);

SELECT ok(
  (
    SELECT (payload ->> 'business_id')::uuid = pg_temp.biz(17)
       AND payload ->> 'state' = 'leased'
    FROM release_automation_state
    WHERE name = 'half_action'
  ),
  'the worker reserves the first of the two number releases'
);

-- Telnyx says the first number no longer carries this business's stamp.
SELECT is(
  (
    SELECT public.finish_telnyx_release_action(
      p_action_id => (payload ->> 'id')::uuid,
      p_lease_token => (payload ->> 'lease_token')::uuid,
      p_outcome => 'blocked',
      p_provider_confirmation_code => NULL,
      p_error_code => 'provider_ownership_changed',
      p_error_message => NULL,
      p_retry_at => NULL
    )
    FROM release_automation_state
    WHERE name = 'half_action'
  ),
  true,
  'one step is parked for staff'
);

SELECT is(
  public.claim_telnyx_release_action('test-a130-worker', 120),
  NULL::jsonb,
  'migration 034 then never hands out the business''s other step'
);

SELECT is(
  pg_temp.run_status(
    (SELECT uuid_value FROM release_automation_state WHERE name = 'half_run')
  ),
  'releasing',
  'which would leave the release open forever'
);

INSERT INTO release_automation_state (name, payload)
VALUES ('half_housekeeping', pg_temp.housekeeping());

SELECT ok(
  (
    SELECT (payload ->> 'ran')::boolean
       AND jsonb_array_length(payload -> 'items') = 1
       AND (payload #>> '{items,0,business_id}')::uuid = pg_temp.biz(17)
       AND payload #>> '{items,0,reason_type}' = 'subscription_ended'
       AND payload #>> '{items,0,outcome}' = 'stopped_after_blocked_step'
    FROM release_automation_state
    WHERE name = 'half_housekeeping'
  ),
  'housekeeping parks the rest of that release and nothing else'
);

SELECT ok(
  (
    SELECT run.status = 'blocked'
       AND run.support_required_at IS NOT NULL
    FROM public.telnyx_resource_release_runs AS run
    JOIN release_automation_state AS state
      ON state.uuid_value = run.id
    WHERE state.name = 'half_run'
  )
  AND (
    SELECT count(*) = 2
       AND count(*) FILTER (
             WHERE action.last_error_code = 'provider_ownership_changed'
           ) = 1
       AND count(*) FILTER (
             WHERE action.last_error_code = 'stopped_after_blocked_step'
               AND action.attempt_count = 0
           ) = 1
    FROM public.telnyx_resource_release_actions AS action
    JOIN release_automation_state AS state
      ON state.uuid_value = action.run_id
    WHERE state.name = 'half_run'
      AND action.classification = 'managed_releaseable'
      AND action.state = 'blocked'
  ),
  'both steps are parked, each with its own reason'
);

SELECT ok(
  pg_temp.numbers_kept(pg_temp.biz(17)),
  'neither of the two numbers was released'
);

SELECT ok(
  (
    SELECT pg_temp.run_status(scrubbed.uuid_value) = 'parked'
       AND pg_temp.run_status(overdue.uuid_value) = 'parked'
    FROM release_automation_state AS scrubbed
    CROSS JOIN release_automation_state AS overdue
    WHERE scrubbed.name = 'scrubbed_run'
      AND overdue.name = 'overdue_run'
  ),
  'releases that are not due yet were not touched by housekeeping'
);

-- ---------------------------------------------------------------------------
-- Hand-over to account cleanup: the scrub never waits for the release
-- ---------------------------------------------------------------------------

-- Business 16: its deadline passes and the nightly cleanup runs first.
SELECT pg_temp.move_deletion(pg_temp.biz(16), now() - interval '1 second');

SELECT lives_ok(
  $$
    SELECT public.cleanup_expired_business(
      '10000000-0000-4000-a130-000000000016'
    )
  $$,
  'the personal-data scrub runs while the release is still open'
);

SELECT ok(
  (
    SELECT business.owner_id IS NULL
       AND business.cleanup_pii_scrubbed_at IS NOT NULL
       AND business.name = '[deleted]'
       AND business.deletion_scheduled_for IS NOT NULL
    FROM public.businesses AS business
    WHERE business.id = pg_temp.biz(16)
  ),
  'the account is scrubbed and its owner link is gone'
);

SELECT ok(
  (
    SELECT run.status IN ('release_pending', 'releasing')
    FROM public.telnyx_resource_release_runs AS run
    JOIN release_automation_state AS state
      ON state.uuid_value = run.id
    WHERE state.name = 'scrubbed_run'
  )
  AND (
    SELECT count(*) FILTER (
             WHERE action.classification = 'managed_releaseable'
               AND action.desired_action = 'release'
               AND action.state = 'pending'
           ) = 1
       AND count(*) FILTER (
             WHERE action.classification = 'unverified_hold'
           ) = 0
    FROM public.telnyx_resource_release_actions AS action
    JOIN release_automation_state AS state
      ON state.uuid_value = action.run_id
    WHERE state.name = 'scrubbed_run'
  )
  AND pg_temp.active_run(pg_temp.biz(16)) = (
    SELECT uuid_value
    FROM release_automation_state
    WHERE name = 'scrubbed_run'
  ),
  'the scrub keeps the verified release exactly as it was set up'
);

SELECT throws_ok(
  $$
    SELECT public.complete_expired_business_cleanup(
      '10000000-0000-4000-a130-000000000016',
      NULL
    )
  $$,
  '55000',
  'business 10000000-0000-4000-a130-000000000016 Telnyx release run is not terminal',
  'only the final bookkeeping step of cleanup waits for the release'
);

SELECT is(
  public.telnyx_release_automation_blocker(
    pg_temp.biz(16),
    'account_deletion',
    false
  ),
  'already_scrubbed',
  'a scrubbed account can never be set up for release afterwards'
);

SELECT is(
  public.recheck_telnyx_release_automation(
    pg_temp.biz(16),
    (SELECT uuid_value FROM release_automation_state WHERE name = 'scrubbed_run')
  ),
  NULL::text,
  'a release set up before the scrub may still go ahead after it'
);

INSERT INTO release_automation_state (name, payload)
VALUES (
  'scrubbed_action',
  public.claim_telnyx_release_action('test-a130-worker', 120)
);

SELECT ok(
  (
    SELECT (payload ->> 'business_id')::uuid = pg_temp.biz(16)
       AND payload ->> 'state' = 'leased'
       AND payload ->> 'provider_id' = '1293384261075731416'
    FROM release_automation_state
    WHERE name = 'scrubbed_action'
  ),
  'the worker is handed the scrubbed account''s number release'
);

SELECT is(
  (
    SELECT public.finish_telnyx_release_action(
      p_action_id => (payload ->> 'id')::uuid,
      p_lease_token => (payload ->> 'lease_token')::uuid,
      p_outcome => 'succeeded',
      p_provider_confirmation_code => 'test_a130_release_accepted',
      p_error_code => NULL,
      p_error_message => NULL,
      p_retry_at => NULL
    )
    FROM release_automation_state
    WHERE name = 'scrubbed_action'
  ),
  true,
  'the release is confirmed'
);

SELECT is(
  pg_temp.run_status(
    (SELECT uuid_value FROM release_automation_state WHERE name = 'scrubbed_run')
  ),
  'released',
  'the deleted account''s run is released'
);

SELECT is(
  public.complete_expired_business_cleanup(
    '10000000-0000-4000-a130-000000000016',
    NULL
  ),
  true,
  'cleanup then finishes on its next nightly run'
);

SELECT ok(
  (
    SELECT business.deletion_scheduled_for IS NULL
       AND business.telnyx_unique_claims_released_at IS NOT NULL
       AND business.owner_id IS NULL
    FROM public.businesses AS business
    WHERE business.id = pg_temp.biz(16)
  )
  AND (
    SELECT phone.resource_status = 'released'
       AND phone.telnyx_phone_number_id IS NULL
    FROM public.phone_numbers AS phone
    WHERE phone.id = pg_temp.phone_of(16)
  ),
  'the account is fully closed and its number released'
);

-- Business 19: release is never carried out (switched off, or stuck) and the
-- account is now eight days past its deadline.
SELECT pg_temp.move_deletion(pg_temp.biz(19), now() - interval '8 days');

SELECT lives_ok(
  $$
    SELECT public.cleanup_expired_business(
      '10000000-0000-4000-a130-000000000019'
    )
  $$,
  'the scrub of the second account does not wait for its release either'
);

SELECT throws_ok(
  $$
    SELECT public.complete_expired_business_cleanup(
      '10000000-0000-4000-a130-000000000019',
      NULL
    )
  $$,
  '55000',
  'business 10000000-0000-4000-a130-000000000019 Telnyx release run is not terminal',
  'its final bookkeeping step waits while the release is open'
);

INSERT INTO release_automation_state (name, payload)
VALUES ('overdue_housekeeping', pg_temp.housekeeping());

SELECT ok(
  (
    SELECT jsonb_array_length(payload -> 'items') = 1
       AND (payload #>> '{items,0,business_id}')::uuid = pg_temp.biz(19)
       AND payload #>> '{items,0,reason_type}' = 'account_deletion'
       AND payload #>> '{items,0,outcome}' = 'release_overdue'
    FROM release_automation_state
    WHERE name = 'overdue_housekeeping'
  ),
  'after a week housekeeping parks the unreleased deletion for staff'
);

SELECT is(
  public.complete_expired_business_cleanup(
    '10000000-0000-4000-a130-000000000019',
    NULL
  ),
  true,
  'so cleanup can finish without the release'
);

SELECT ok(
  (
    SELECT business.deletion_scheduled_for IS NULL
       AND business.telnyx_unique_claims_released_at IS NULL
       AND business.owner_id IS NULL
       AND business.cleanup_pii_scrubbed_at IS NOT NULL
    FROM public.businesses AS business
    WHERE business.id = pg_temp.biz(19)
  )
  AND pg_temp.numbers_kept(pg_temp.biz(19)),
  'the account is closed and its number is kept for a staff decision'
);

SELECT is(
  public.claim_telnyx_release_action('test-a130-worker', 120),
  NULL::jsonb,
  'a parked deletion is never claimed for release'
);

-- ---------------------------------------------------------------------------
-- A number someone else has a record of, and the protected number
-- ---------------------------------------------------------------------------

-- Another business has an old record of business 18's number (it held and
-- released the same number long ago).
INSERT INTO public.phone_numbers (
  id,
  business_id,
  phone_number,
  telnyx_phone_number_id,
  is_active,
  resource_status,
  released_at
) VALUES (
  '20000000-0000-4000-a130-000000000311',
  pg_temp.biz(11),
  '+13175551418',
  NULL,
  false,
  'released',
  now() - interval '1 year'
);

SELECT is(
  pg_temp.prepare_subscription(
    pg_temp.biz(18),
    'sub_a130_18',
    now() - interval '31 days',
    pg_temp.all_resources(pg_temp.biz(18))
  ),
  'resource_used_elsewhere',
  'a number another business also has on record goes to staff instead'
);

DELETE FROM public.phone_numbers
WHERE id = '20000000-0000-4000-a130-000000000311';

-- Business 18 somehow lists SimplAssist's own protected number.
INSERT INTO public.phone_numbers (
  id,
  business_id,
  phone_number,
  telnyx_phone_number_id,
  is_active
) VALUES (
  '20000000-0000-4000-a130-000000000318',
  pg_temp.biz(18),
  '+15742133931',
  '1293384261075731499',
  true
);

SELECT is(
  pg_temp.prepare_subscription(
    pg_temp.biz(18),
    'sub_a130_18',
    now() - interval '31 days',
    pg_temp.all_resources(pg_temp.biz(18))
  ),
  'protected_resource',
  'the protected number is never released, whoever lists it'
);

DELETE FROM public.phone_numbers
WHERE id = '20000000-0000-4000-a130-000000000318';

SELECT ok(
  pg_temp.untouched(pg_temp.biz(18)),
  'both refusals left the business exactly as it was'
);

-- ---------------------------------------------------------------------------
-- A customer who comes back while release is switched off keeps the number
-- ---------------------------------------------------------------------------

SELECT is(
  pg_temp.prepare_subscription(
    pg_temp.biz(18),
    'sub_a130_18',
    now() - interval '31 days',
    pg_temp.all_resources(pg_temp.biz(18))
  ),
  'prepared',
  'one more release is set up'
);

INSERT INTO release_automation_state (name, uuid_value)
VALUES ('switched_off_run', pg_temp.active_run(pg_temp.biz(18)));

UPDATE public.telnyx_resource_release_config
SET mode = 'disabled',
    single_business_id = NULL,
    updated_by = 'test_a130_switched_off'
WHERE id = 1;

SELECT is(
  pg_temp.housekeeping(),
  '{"ran": true, "items": []}'::jsonb,
  'while the subscription is still ended, switching off changes nothing'
);

SELECT is(
  pg_temp.run_status(
    (
      SELECT uuid_value
      FROM release_automation_state
      WHERE name = 'switched_off_run'
    )
  ),
  'release_pending',
  'the release simply waits'
);

UPDATE public.subscriptions
SET status = 'active'
WHERE business_id = pg_temp.biz(18);

INSERT INTO release_automation_state (name, payload)
VALUES ('switched_off_housekeeping', pg_temp.housekeeping());

SELECT ok(
  (
    SELECT jsonb_array_length(payload -> 'items') = 1
       AND (payload #>> '{items,0,business_id}')::uuid = pg_temp.biz(18)
       AND payload #>> '{items,0,outcome}'
             = 'customer_returned_release_canceled'
    FROM release_automation_state
    WHERE name = 'switched_off_housekeeping'
  ),
  'with release switched off, housekeeping still undoes a returning customer''s release'
);

SELECT ok(
  (
    SELECT business.telnyx_resource_state = 'active'
       AND business.active_telnyx_release_run_id IS NULL
    FROM public.businesses AS business
    WHERE business.id = pg_temp.biz(18)
  )
  AND (
    SELECT phone.is_active IS TRUE
       AND phone.resource_status = 'active'
       AND phone.telnyx_phone_number_id = '1293384261075731418'
       AND phone.released_at IS NULL
    FROM public.phone_numbers AS phone
    WHERE phone.id = pg_temp.phone_of(18)
  )
  AND pg_temp.run_status(
        (
          SELECT uuid_value
          FROM release_automation_state
          WHERE name = 'switched_off_run'
        )
      ) = 'canceled',
  'the returning customer keeps a working number'
);

-- ===========================================================================
-- Third part: the daily cap on releases actually carried out, deleted
-- accounts whose billing is still open, a customer at the checkout, and the
-- quiet tidying housekeeping does.
--
-- Businesses:
--   ...21 daily cap                  ...24 release canceled by something else
--   ...22 deleted, billing open      ...25 deleted, never verified, scrubbed
--   ...23 at the checkout, then a number staff had already marked releasable
-- ===========================================================================

UPDATE public.telnyx_resource_release_config
SET mode = 'enabled',
    single_business_id = NULL,
    updated_by = 'test_a130_third_part'
WHERE id = 1;

SELECT pg_temp.age_setups();

INSERT INTO auth.users (id, email)
SELECT
  pg_temp.owner_of(n),
  'release-automation-' || n || '@example.test'
FROM generate_series(21, 25) AS n;

INSERT INTO public.businesses (id, owner_id, name, business_type, slug)
SELECT
  pg_temp.biz(n),
  pg_temp.owner_of(n),
  'Release Automation ' || n,
  'general',
  'release-automation-' || n
FROM generate_series(21, 25) AS n;

UPDATE public.businesses
SET telnyx_resource_state = 'active'
WHERE id IN (SELECT pg_temp.biz(n) FROM generate_series(21, 25) AS n);

INSERT INTO public.phone_numbers (
  id,
  business_id,
  phone_number,
  telnyx_phone_number_id,
  is_active
)
SELECT
  pg_temp.phone_of(n),
  pg_temp.biz(n),
  '+13175551' || (400 + n),
  '1293384261075731' || (400 + n),
  true
FROM generate_series(21, 25) AS n;

INSERT INTO public.subscriptions (
  business_id,
  stripe_customer_id,
  stripe_subscription_id,
  plan,
  status,
  current_period_start,
  current_period_end
)
SELECT
  pg_temp.biz(n),
  'cus_a130_' || n,
  'sub_a130_' || n,
  'full',
  CASE WHEN n = 22 THEN 'active' ELSE 'canceled' END,
  now() - interval '61 days',
  now() - interval '31 days'
FROM unnest(ARRAY[21, 22, 23, 24]) AS n;

-- ---------------------------------------------------------------------------
-- No more than ten phone numbers are released in any 24 hours
-- ---------------------------------------------------------------------------

SELECT is(
  pg_temp.prepare_subscription(
    pg_temp.biz(21),
    'sub_a130_21',
    now() - interval '31 days',
    pg_temp.all_resources(pg_temp.biz(21))
  ),
  'prepared',
  'a release is set up for the daily-cap check'
);

SELECT pg_temp.age_setups();

INSERT INTO release_automation_state (name, uuid_value)
VALUES ('cap_run', pg_temp.active_run(pg_temp.biz(21)));

INSERT INTO release_automation_state (name, payload)
VALUES ('cap_action', public.claim_telnyx_release_action('test-a130-worker', 120));

SELECT ok(
  (
    SELECT (payload ->> 'business_id')::uuid = pg_temp.biz(21)
       AND payload ->> 'resource_type' = 'phone_number'
    FROM release_automation_state
    WHERE name = 'cap_action'
  ),
  'the worker reserves that number release'
);

-- Every step of every other business gets a record of a started phone
-- release, all of them more than 24 hours old; then ten are put inside the
-- last 24 hours.
UPDATE public.telnyx_release_automation_provider_calls
SET resource_type = 'phone_number',
    first_started_at = now() - interval '25 hours',
    last_started_at = now() - interval '25 hours';

INSERT INTO public.telnyx_release_automation_provider_calls (
  action_id,
  run_id,
  business_id,
  resource_type,
  lease_token,
  first_started_at,
  last_started_at
)
SELECT
  action.id,
  action.run_id,
  action.business_id,
  'phone_number',
  gen_random_uuid(),
  now() - interval '25 hours',
  now() - interval '25 hours'
FROM public.telnyx_resource_release_actions AS action
WHERE action.business_id <> pg_temp.biz(21)
  AND NOT EXISTS (
    SELECT 1
    FROM public.telnyx_release_automation_provider_calls AS provider_call
    WHERE provider_call.action_id = action.id
  );

UPDATE public.telnyx_release_automation_settings
SET last_tick_started_at = NULL
WHERE id = 1;

SELECT is(
  public.telnyx_release_automation_begin_tick(3600) -> 'phone_releases_left_today',
  '10'::jsonb,
  'releases started more than 24 hours ago no longer count against the day'
);

WITH chosen AS (
  UPDATE public.telnyx_release_automation_provider_calls AS provider_call
  SET first_started_at = now() - interval '23 hours 59 minutes',
      last_started_at = now()
  WHERE provider_call.action_id IN (
    SELECT other.action_id
    FROM public.telnyx_release_automation_provider_calls AS other
    WHERE other.business_id <> pg_temp.biz(21)
    ORDER BY other.action_id
    LIMIT 10
  )
  RETURNING provider_call.action_id
)
INSERT INTO release_automation_state (name, payload)
SELECT 'cap_fillers', jsonb_agg(action_id) FROM chosen;

SELECT is(
  (
    SELECT jsonb_array_length(payload)
    FROM release_automation_state
    WHERE name = 'cap_fillers'
  ),
  10,
  'ten phone releases were started in the last 24 hours'
);

SELECT is(
  public.begin_telnyx_release_provider_call(
    pg_temp.biz(21),
    (SELECT uuid_value FROM release_automation_state WHERE name = 'cap_run'),
    (SELECT (payload ->> 'id')::uuid FROM release_automation_state WHERE name = 'cap_action'),
    (SELECT (payload ->> 'lease_token')::uuid FROM release_automation_state WHERE name = 'cap_action')
  ),
  '{"go": false, "reason": "daily_release_cap_reached"}'::jsonb,
  'the eleventh phone release of the day is refused by the database itself'
);

SELECT ok(
  NOT EXISTS (
    SELECT 1
    FROM public.telnyx_release_automation_provider_calls AS provider_call
    JOIN release_automation_state AS state
      ON (state.payload ->> 'id')::uuid = provider_call.action_id
    WHERE state.name = 'cap_action'
  )
  AND public.authorize_telnyx_remote_mutation(
        p_business_id => pg_temp.biz(21),
        p_context => 'release_worker',
        p_operation => 'release_phone_number',
        p_provider_id => '1293384261075731421',
        p_action_id => (SELECT (payload ->> 'id')::uuid FROM release_automation_state WHERE name = 'cap_action'),
        p_lease_token => (SELECT (payload ->> 'lease_token')::uuid FROM release_automation_state WHERE name = 'cap_action'),
        p_expected_shared_messaging_profile_id =>
          '03400000-0000-4000-a000-0000000000aa',
        p_expected_shared_voice_application_id => '340000000001'
      ) IS NULL,
  'nothing is recorded for it and the gate would refuse the call'
);

UPDATE public.telnyx_release_automation_settings
SET last_tick_started_at = NULL
WHERE id = 1;

SELECT is(
  public.telnyx_release_automation_begin_tick(3600) -> 'phone_releases_left_today',
  '0'::jsonb,
  'the worker is told the day has nothing left'
);

-- One of the ten is now more than 24 hours old.
UPDATE public.telnyx_release_automation_provider_calls
SET first_started_at = now() - interval '24 hours 1 minute'
WHERE action_id = (
  SELECT (payload ->> 0)::uuid
  FROM release_automation_state
  WHERE name = 'cap_fillers'
);

SELECT is(
  public.begin_telnyx_release_provider_call(
    pg_temp.biz(21),
    (SELECT uuid_value FROM release_automation_state WHERE name = 'cap_run'),
    (SELECT (payload ->> 'id')::uuid FROM release_automation_state WHERE name = 'cap_action'),
    (SELECT (payload ->> 'lease_token')::uuid FROM release_automation_state WHERE name = 'cap_action')
  ),
  '{"go": true, "provider_attempts": 1}'::jsonb,
  'with nine in the last 24 hours the tenth goes ahead'
);

SELECT is(
  public.begin_telnyx_release_provider_call(
    pg_temp.biz(21),
    (SELECT uuid_value FROM release_automation_state WHERE name = 'cap_run'),
    (SELECT (payload ->> 'id')::uuid FROM release_automation_state WHERE name = 'cap_action'),
    (SELECT (payload ->> 'lease_token')::uuid FROM release_automation_state WHERE name = 'cap_action')
  ),
  '{"go": true, "provider_attempts": 2}'::jsonb,
  'a second try at the same number is counted as its second call, not as another number'
);

SELECT is(
  public.revoke_telnyx_release_provider_call(
    (SELECT (payload ->> 'id')::uuid FROM release_automation_state WHERE name = 'cap_action'),
    (SELECT (payload ->> 'lease_token')::uuid FROM release_automation_state WHERE name = 'cap_action')
  ),
  true,
  'taking the second record back'
);

SELECT ok(
  (
    SELECT provider_call.call_count = 1
       AND provider_call.lease_token <> (state.payload ->> 'lease_token')::uuid
    FROM public.telnyx_release_automation_provider_calls AS provider_call
    JOIN release_automation_state AS state
      ON (state.payload ->> 'id')::uuid = provider_call.action_id
    WHERE state.name = 'cap_action'
  )
  AND public.authorize_telnyx_remote_mutation(
        p_business_id => pg_temp.biz(21),
        p_context => 'release_worker',
        p_operation => 'release_phone_number',
        p_provider_id => '1293384261075731421',
        p_action_id => (SELECT (payload ->> 'id')::uuid FROM release_automation_state WHERE name = 'cap_action'),
        p_lease_token => (SELECT (payload ->> 'lease_token')::uuid FROM release_automation_state WHERE name = 'cap_action'),
        p_expected_shared_messaging_profile_id =>
          '03400000-0000-4000-a000-0000000000aa',
        p_expected_shared_voice_application_id => '340000000001'
      ) IS NULL,
  'keeps the first call on record and leaves nothing the gate would accept'
);

SELECT is(
  public.undo_untouched_telnyx_release_automation(
    pg_temp.biz(21),
    (SELECT uuid_value FROM release_automation_state WHERE name = 'cap_run'),
    'checkout_in_progress',
    'test_a130'
  ),
  'touched',
  'so the release still counts as one that may have reached Telnyx'
);

SELECT throws_ok(
  $$
    SELECT public.begin_telnyx_release_provider_call(
      '10000000-0000-4000-a130-000000000021', NULL, NULL, NULL
    )
  $$,
  '22023',
  'telnyx_release_automation_invalid_request',
  'the final check rejects an incomplete request'
);

SELECT throws_ok(
  $$
    SELECT public.undo_untouched_telnyx_release_automation(
      '10000000-0000-4000-a130-000000000021',
      gen_random_uuid(),
      'Not A Code',
      'test_a130'
    )
  $$,
  '22023',
  'telnyx_release_automation_invalid_request',
  'an undo with a malformed reason is rejected'
);

-- The release goes through.
SELECT is(
  (
    SELECT public.finish_telnyx_release_action(
      p_action_id => (payload ->> 'id')::uuid,
      p_lease_token => (payload ->> 'lease_token')::uuid,
      p_outcome => 'succeeded',
      p_provider_confirmation_code => 'test_a130_release_accepted',
      p_error_code => NULL,
      p_error_message => NULL,
      p_retry_at => NULL
    )
    FROM release_automation_state
    WHERE name = 'cap_action'
  ),
  true,
  'the tenth release of the day is confirmed'
);

SELECT is(
  public.complete_telnyx_release_automation(
    pg_temp.biz(21),
    (SELECT uuid_value FROM release_automation_state WHERE name = 'cap_run'),
    'test_a130'
  ),
  'completed',
  'and its run is closed'
);

UPDATE public.telnyx_release_automation_provider_calls
SET first_started_at = now() - interval '25 hours',
    last_started_at = now() - interval '25 hours'
WHERE business_id <> pg_temp.biz(21);

-- ---------------------------------------------------------------------------
-- A deleted account is released only once its billing is closed
-- ---------------------------------------------------------------------------

-- Business 22 deleted its account while subscribed: the subscription was
-- paused at Stripe, and only the nightly cleanup cancels it.
INSERT INTO public.account_deletion_stripe_actions (
  business_id,
  stripe_subscription_id,
  desired_action,
  applied_action,
  status,
  applied_at
) VALUES (
  pg_temp.biz(22),
  'sub_a130_22',
  'pause',
  'pause',
  'applied',
  now() - interval '58 days'
);

UPDATE public.businesses
SET deleted_at = now() - interval '58 days',
    deletion_scheduled_for = now() + interval '2 days'
WHERE id = pg_temp.biz(22);

SELECT is(
  public.prepare_telnyx_release_automation(
    pg_temp.biz(22),
    'account_deletion',
    NULL,
    NULL,
    pg_temp.all_resources(pg_temp.biz(22)),
    'test_a130'
  ) ->> 'outcome',
  'prepared',
  'a deleted account that still has a paused subscription can be verified'
);

SELECT pg_temp.age_setups();

INSERT INTO release_automation_state (name, uuid_value)
VALUES ('billing_run', pg_temp.active_run(pg_temp.biz(22)));

SELECT pg_temp.move_deletion(pg_temp.biz(22), now() - interval '1 second');

SELECT is(
  public.recheck_telnyx_release_automation(
    pg_temp.biz(22),
    (SELECT uuid_value FROM release_automation_state WHERE name = 'billing_run')
  ),
  'deletion_billing_not_closed',
  'past its deadline, the release still waits while a subscription is on record'
);

INSERT INTO release_automation_state (name, payload)
VALUES ('billing_action', public.claim_telnyx_release_action('test-a130-worker', 120));

SELECT ok(
  (
    SELECT (payload ->> 'business_id')::uuid = pg_temp.biz(22)
       AND payload ->> 'state' = 'leased'
    FROM release_automation_state
    WHERE name = 'billing_action'
  ),
  'migration 034 would hand the step out regardless'
);

SELECT is(
  public.begin_telnyx_release_provider_call(
    pg_temp.biz(22),
    (SELECT uuid_value FROM release_automation_state WHERE name = 'billing_run'),
    (SELECT (payload ->> 'id')::uuid FROM release_automation_state WHERE name = 'billing_action'),
    (SELECT (payload ->> 'lease_token')::uuid FROM release_automation_state WHERE name = 'billing_action')
  ),
  '{"go": false, "reason": "deletion_billing_not_closed"}'::jsonb,
  'but the final check refuses it'
);

SELECT is(
  public.undo_untouched_telnyx_release_automation(
    pg_temp.biz(22),
    (SELECT uuid_value FROM release_automation_state WHERE name = 'billing_run'),
    'billing_change_in_flight',
    'test_a130'
  ),
  'account_deletion_owns_run',
  'a deleted account''s release is never undone by the automation: it waits'
);

-- The nightly cleanup scrubs the account (the saved subscription row goes)
-- and asks Stripe to cancel.
DELETE FROM public.subscriptions
WHERE business_id = pg_temp.biz(22);

SELECT is(
  public.recheck_telnyx_release_automation(
    pg_temp.biz(22),
    (SELECT uuid_value FROM release_automation_state WHERE name = 'billing_run')
  ),
  'deletion_billing_not_closed',
  'a subscription that is only paused at Stripe still holds the release back'
);

UPDATE public.account_deletion_stripe_actions
SET desired_action = 'cancel',
    status = 'pending',
    applied_at = NULL,
    applied_action = NULL
WHERE business_id = pg_temp.biz(22);

SELECT is(
  public.recheck_telnyx_release_automation(
    pg_temp.biz(22),
    (SELECT uuid_value FROM release_automation_state WHERE name = 'billing_run')
  ),
  'deletion_billing_not_closed',
  'so does a cancellation that Stripe has not confirmed yet'
);

UPDATE public.account_deletion_stripe_actions
SET status = 'blocked'
WHERE business_id = pg_temp.biz(22);

SELECT is(
  public.recheck_telnyx_release_automation(
    pg_temp.biz(22),
    (SELECT uuid_value FROM release_automation_state WHERE name = 'billing_run')
  ),
  'deletion_billing_not_closed',
  'and one that is stuck'
);

UPDATE public.account_deletion_stripe_actions
SET status = 'applied',
    applied_action = 'cancel',
    applied_at = now()
WHERE business_id = pg_temp.biz(22);

SELECT is(
  public.recheck_telnyx_release_automation(
    pg_temp.biz(22),
    (SELECT uuid_value FROM release_automation_state WHERE name = 'billing_run')
  ),
  NULL::text,
  'once Stripe has confirmed the cancellation the release may go ahead'
);

SELECT is(
  public.begin_telnyx_release_provider_call(
    pg_temp.biz(22),
    (SELECT uuid_value FROM release_automation_state WHERE name = 'billing_run'),
    (SELECT (payload ->> 'id')::uuid FROM release_automation_state WHERE name = 'billing_action'),
    (SELECT (payload ->> 'lease_token')::uuid FROM release_automation_state WHERE name = 'billing_action')
  ),
  '{"go": true, "provider_attempts": 1}'::jsonb,
  'and the final check passes'
);

SELECT is(
  (
    SELECT public.finish_telnyx_release_action(
      p_action_id => (payload ->> 'id')::uuid,
      p_lease_token => (payload ->> 'lease_token')::uuid,
      p_outcome => 'succeeded',
      p_provider_confirmation_code => 'test_a130_release_accepted',
      p_error_code => NULL,
      p_error_message => NULL,
      p_retry_at => NULL
    )
    FROM release_automation_state
    WHERE name = 'billing_action'
  ),
  true,
  'the deleted account''s number is released'
);

-- ---------------------------------------------------------------------------
-- A customer at the checkout
-- ---------------------------------------------------------------------------

SELECT is(
  pg_temp.prepare_subscription(
    pg_temp.biz(23),
    'sub_a130_23',
    now() - interval '31 days',
    pg_temp.all_resources(pg_temp.biz(23))
  ),
  'prepared',
  'a release is set up for a customer who is about to come back'
);

SELECT pg_temp.age_setups();

INSERT INTO release_automation_state (name, uuid_value)
VALUES ('checkout_run', pg_temp.active_run(pg_temp.biz(23)));

UPDATE public.telnyx_resource_release_runs
SET checkout_reservation_token = gen_random_uuid(),
    checkout_reservation_expires_at = now() - interval '1 minute'
WHERE id = (SELECT uuid_value FROM release_automation_state WHERE name = 'checkout_run');

SELECT is(
  public.recheck_telnyx_release_automation(
    pg_temp.biz(23),
    (SELECT uuid_value FROM release_automation_state WHERE name = 'checkout_run')
  ),
  NULL::text,
  'a checkout that has timed out does not hold the release back'
);

UPDATE public.telnyx_resource_release_runs
SET checkout_reservation_expires_at = now() + interval '10 minutes'
WHERE id = (SELECT uuid_value FROM release_automation_state WHERE name = 'checkout_run');

SELECT is(
  public.recheck_telnyx_release_automation(
    pg_temp.biz(23),
    (SELECT uuid_value FROM release_automation_state WHERE name = 'checkout_run')
  ),
  'checkout_in_progress',
  'a customer who is paying right now stops the release'
);

SELECT is(
  public.claim_telnyx_release_action('test-a130-worker', 120),
  NULL::jsonb,
  'and nothing is handed to the worker meanwhile'
);

SELECT is(
  public.undo_untouched_telnyx_release_automation(
    pg_temp.biz(23),
    (SELECT uuid_value FROM release_automation_state WHERE name = 'checkout_run'),
    'checkout_in_progress',
    'test_a130'
  ),
  'canceled',
  'the untouched release is undone so the customer is not held up'
);

SELECT ok(
  (
    SELECT business.telnyx_resource_state = 'active'
       AND business.active_telnyx_release_run_id IS NULL
    FROM public.businesses AS business
    WHERE business.id = pg_temp.biz(23)
  )
  AND pg_temp.numbers_kept(pg_temp.biz(23))
  AND (
    SELECT bool_and(resource.ownership_state = 'unverified_hold')
    FROM public.telnyx_managed_resources AS resource
    WHERE resource.business_id = pg_temp.biz(23)
  )
  AND (
    SELECT ledger.outcome = 'checkout_in_progress'
       AND ledger.prepared_at IS NULL
    FROM public.telnyx_release_automation_checks AS ledger
    WHERE ledger.business_id = pg_temp.biz(23)
  ),
  'they keep their number and the business is exactly as it was'
);

-- Staff had marked this number releasable by hand before the automation
-- looked at it again. Undoing an automatic release must not take that away.
UPDATE public.telnyx_managed_resources
SET ownership_state = 'managed_releaseable',
    provider_origin = 'manually_attested',
    verified_by = 'test_a130_staff',
    verified_at = now() - interval '1 day'
WHERE business_id = pg_temp.biz(23)
  AND resource_type = 'phone_number';

UPDATE public.telnyx_resource_release_runs
SET checkout_reservation_token = NULL,
    checkout_reservation_expires_at = NULL
WHERE id = (SELECT uuid_value FROM release_automation_state WHERE name = 'checkout_run');

SELECT is(
  pg_temp.prepare_subscription(
    pg_temp.biz(23),
    'sub_a130_23',
    now() - interval '31 days',
    pg_temp.all_resources(pg_temp.biz(23))
  ),
  'prepared',
  'the release is set up a second time'
);

SELECT pg_temp.age_setups();

SELECT is(
  (
    SELECT ledger.attested_resource_ids
    FROM public.telnyx_release_automation_checks AS ledger
    WHERE ledger.business_id = pg_temp.biz(23)
  ),
  '{}'::uuid[],
  'this time the automation marked nothing: staff already had'
);

SELECT is(
  public.undo_untouched_telnyx_release_automation(
    pg_temp.biz(23),
    pg_temp.active_run(pg_temp.biz(23)),
    'billing_change_in_flight',
    'test_a130'
  ),
  'canceled',
  'and when this release is undone'
);

SELECT ok(
  (
    SELECT count(*) = 1
       AND bool_and(resource.ownership_state = 'managed_releaseable')
       AND bool_and(resource.verified_by = 'test_a130_staff')
    FROM public.telnyx_managed_resources AS resource
    WHERE resource.business_id = pg_temp.biz(23)
      AND resource.resource_type = 'phone_number'
  ),
  'the mark staff made by hand is left alone'
);

-- ---------------------------------------------------------------------------
-- Housekeeping: a release canceled by something else
-- ---------------------------------------------------------------------------

SELECT is(
  pg_temp.prepare_subscription(
    pg_temp.biz(24),
    'sub_a130_24',
    now() - interval '31 days',
    pg_temp.all_resources(pg_temp.biz(24))
  ),
  'prepared',
  'one more release is set up'
);

SELECT pg_temp.age_setups();

INSERT INTO release_automation_state (name, uuid_value)
VALUES ('elsewhere_run', pg_temp.active_run(pg_temp.biz(24)));

-- Another part of the app cancels the reason (for example a resubscription
-- handled by the billing code).
UPDATE public.telnyx_resource_release_reasons
SET status = 'canceled',
    canceled_at = now(),
    updated_at = now()
WHERE run_id = (SELECT uuid_value FROM release_automation_state WHERE name = 'elsewhere_run')
  AND status = 'active';

SELECT public.refresh_telnyx_release_run(
  (SELECT uuid_value FROM release_automation_state WHERE name = 'elsewhere_run')
);

SELECT ok(
  pg_temp.run_status(
    (SELECT uuid_value FROM release_automation_state WHERE name = 'elsewhere_run')
  ) = 'canceled'
  AND (
    SELECT bool_and(resource.ownership_state = 'managed_releaseable')
    FROM public.telnyx_managed_resources AS resource
    WHERE resource.business_id = pg_temp.biz(24)
      AND resource.resource_type = 'phone_number'
  ),
  'the release is canceled, and the automation''s ''releasable'' mark is left behind'
);

SELECT is(
  pg_temp.housekeeping(),
  '{"ran": true, "items": []}'::jsonb,
  'housekeeping tidies that up without bothering staff'
);

SELECT ok(
  (
    SELECT bool_and(resource.ownership_state = 'unverified_hold')
       AND bool_and(resource.verified_by IS NULL)
    FROM public.telnyx_managed_resources AS resource
    WHERE resource.business_id = pg_temp.biz(24)
  )
  AND (
    SELECT ledger.outcome = 'release_canceled_elsewhere'
       AND ledger.prepared_at IS NULL
       AND ledger.prepared_phone_count IS NULL
       AND ledger.attested_resource_ids = '{}'::uuid[]
    FROM public.telnyx_release_automation_checks AS ledger
    WHERE ledger.business_id = pg_temp.biz(24)
  )
  AND pg_temp.numbers_kept(pg_temp.biz(24)),
  'the mark is withdrawn, the caps are freed and the number is kept'
);

-- ---------------------------------------------------------------------------
-- Housekeeping: a deleted account that was never verified
-- ---------------------------------------------------------------------------

-- Business 25 was deleted and nobody verified its number in the three days
-- before the deadline (release switched off, or the checks kept failing).
UPDATE public.businesses
SET deleted_at = now() - interval '60 days 1 second',
    deletion_scheduled_for = now() - interval '1 second'
WHERE id = pg_temp.biz(25);

SELECT is(
  pg_temp.housekeeping(),
  '{"ran": true, "items": []}'::jsonb,
  'before the account is scrubbed there is nothing to report'
);

SELECT lives_ok(
  $$
    SELECT public.cleanup_expired_business(
      '10000000-0000-4000-a130-000000000025'
    )
  $$,
  'the nightly cleanup scrubs the account'
);

SELECT is(
  public.telnyx_release_automation_blocker(
    pg_temp.biz(25),
    'account_deletion',
    false
  ),
  'already_scrubbed',
  'after which its number can never be released automatically'
);

UPDATE public.telnyx_resource_release_config
SET mode = 'disabled',
    single_business_id = NULL,
    updated_by = 'test_a130_never_verified'
WHERE id = 1;

INSERT INTO release_automation_state (name, payload)
VALUES ('never_verified', pg_temp.housekeeping());

SELECT ok(
  (
    SELECT (payload ->> 'ran')::boolean
       AND jsonb_array_length(payload -> 'items') = 1
       AND (payload #>> '{items,0,business_id}')::uuid = pg_temp.biz(25)
       AND payload #> '{items,0,run_id}' = 'null'::jsonb
       AND payload #>> '{items,0,reason_type}' = 'account_deletion'
       AND payload #>> '{items,0,outcome}'
             = 'deletion_not_verified_number_kept'
    FROM release_automation_state
    WHERE name = 'never_verified'
  ),
  'staff are told the number is still held and billed, even with release switched off'
);

SELECT ok(
  (
    SELECT ledger.outcome = 'deletion_not_verified_number_kept'
       AND ledger.notified_outcome = 'deletion_not_verified_number_kept'
       AND ledger.notified_at IS NOT NULL
       AND ledger.run_id IS NULL
    FROM public.telnyx_release_automation_checks AS ledger
    WHERE ledger.business_id = pg_temp.biz(25)
      AND ledger.reason_type = 'account_deletion'
  )
  AND pg_temp.numbers_kept(pg_temp.biz(25)),
  'it is written down, and nothing was released'
);

SELECT is(
  pg_temp.housekeeping(),
  '{"ran": true, "items": []}'::jsonb,
  'staff are told once, not every hour'
);

SELECT * FROM finish();

ROLLBACK;
