BEGIN;

CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SET LOCAL search_path = public, extensions;

SELECT plan(116);

-- ---------------------------------------------------------------------------
-- Private, append-only retirement ledger and service-only functions
-- ---------------------------------------------------------------------------

SELECT has_table(
  'public',
  'chat_only_checkout_attempt_retirements',
  'Chat Only re-subscribe has a durable retirement ledger'
);

SELECT ok(
  (
    SELECT class.relrowsecurity
    FROM pg_class AS class
    WHERE class.oid =
          'public.chat_only_checkout_attempt_retirements'::regclass
  )
  AND NOT EXISTS (
    SELECT 1
    FROM pg_policy AS policy
    WHERE policy.polrelid =
          'public.chat_only_checkout_attempt_retirements'::regclass
  ),
  'retirements enable RLS without any customer-visible policy'
);

SELECT ok(
  has_table_privilege(
    'service_role',
    'public.chat_only_checkout_attempt_retirements',
    'SELECT'
  )
  AND NOT has_table_privilege(
    'service_role',
    'public.chat_only_checkout_attempt_retirements',
    'INSERT'
  )
  AND NOT has_table_privilege(
    'service_role',
    'public.chat_only_checkout_attempt_retirements',
    'UPDATE'
  )
  AND NOT has_table_privilege(
    'service_role',
    'public.chat_only_checkout_attempt_retirements',
    'DELETE'
  )
  AND NOT has_table_privilege(
    'authenticated',
    'public.chat_only_checkout_attempt_retirements',
    'SELECT'
  )
  AND NOT has_table_privilege(
    'anon',
    'public.chat_only_checkout_attempt_retirements',
    'SELECT'
  ),
  'the service can only read retirements; customers cannot see them at all'
);

SELECT ok(
  has_function_privilege(
    'service_role',
    'public.chat_only_reacquisition_decision(uuid)',
    'EXECUTE'
  )
  AND has_function_privilege(
    'service_role',
    'public.retire_chat_only_checkout_attempt(uuid,uuid,text,text,text,text,text)',
    'EXECUTE'
  )
  AND NOT has_function_privilege(
    'authenticated',
    'public.chat_only_reacquisition_decision(uuid)',
    'EXECUTE'
  )
  AND NOT has_function_privilege(
    'anon',
    'public.chat_only_reacquisition_decision(uuid)',
    'EXECUTE'
  )
  AND NOT has_function_privilege(
    'authenticated',
    'public.retire_chat_only_checkout_attempt(uuid,uuid,text,text,text,text,text)',
    'EXECUTE'
  )
  AND NOT has_function_privilege(
    'anon',
    'public.retire_chat_only_checkout_attempt(uuid,uuid,text,text,text,text,text)',
    'EXECUTE'
  )
  AND NOT has_function_privilege(
    'service_role',
    'public.guard_chat_only_checkout_attempt_retirement()',
    'EXECUTE'
  ),
  'only the service can read the decision or record a retirement'
);

SELECT ok(
  (
    SELECT bool_and(
      function_row.prosecdef
      AND function_row.proconfig @> ARRAY['search_path=""']
    )
    FROM pg_proc AS function_row
    WHERE function_row.oid IN (
      'public.chat_only_reacquisition_decision(uuid)'::regprocedure,
      'public.retire_chat_only_checkout_attempt(uuid,uuid,text,text,text,text,text)'
        ::regprocedure,
      'public.guard_chat_only_checkout_attempt_retirement()'::regprocedure
    )
  ),
  'the new functions are fixed-path definers'
);

SELECT ok(
  pg_get_functiondef(
    'public.sync_chat_only_subscription_from_attempt(uuid,uuid,text,timestamptz,text,text,text,timestamptz,timestamptz,text,text,boolean,timestamptz)'
      ::regprocedure
  ) LIKE '%chat_only_checkout_attempt_retirements%'
  AND pg_get_functiondef(
    'public.sync_stripe_subscription_if_business_active(uuid,text,text,text,text,timestamptz,timestamptz,text,text,text,timestamptz,boolean,timestamptz)'
      ::regprocedure
  ) LIKE '%chat_only_checkout_attempt_retirements%'
  AND pg_get_functiondef(
    'public.purge_chat_only_checkout_attempts_on_tombstone()'::regprocedure
  ) LIKE '%chat_only_checkout_attempt_retirements%'
  AND pg_get_functiondef(
    'public.acquire_chat_only_checkout_attempt(uuid,text,text,uuid)'
      ::regprocedure
  ) LIKE '%chat_only_reacquisition_decision%',
  'all four existing functions carry the retirement patch'
);

SELECT ok(
  has_function_privilege(
    'service_role',
    'public.acquire_chat_only_checkout_attempt(uuid,text,text,uuid)',
    'EXECUTE'
  )
  AND NOT has_function_privilege(
    'authenticated',
    'public.acquire_chat_only_checkout_attempt(uuid,text,text,uuid)',
    'EXECUTE'
  )
  AND has_function_privilege(
    'service_role',
    'public.sync_chat_only_subscription_from_attempt(uuid,uuid,text,timestamptz,text,text,text,timestamptz,timestamptz,text,text,boolean,timestamptz)',
    'EXECUTE'
  )
  AND NOT has_function_privilege(
    'authenticated',
    'public.sync_chat_only_subscription_from_attempt(uuid,uuid,text,timestamptz,text,text,text,timestamptz,timestamptz,text,text,boolean,timestamptz)',
    'EXECUTE'
  )
  AND NOT has_function_privilege(
    'authenticated',
    'public.sync_stripe_subscription_if_business_active(uuid,text,text,text,text,timestamptz,timestamptz,text,text,text,timestamptz,boolean,timestamptz)',
    'EXECUTE'
  )
  AND NOT has_function_privilege(
    'service_role',
    'public.purge_chat_only_checkout_attempts_on_tombstone()',
    'EXECUTE'
  ),
  'patching kept every existing grant exactly as it was'
);

-- ---------------------------------------------------------------------------
-- Fixtures
-- ---------------------------------------------------------------------------

INSERT INTO auth.users (id, email)
VALUES (
  '00000000-0000-4000-b204-000000000001',
  'chat-resubscribe-b204@example.test'
);

UPDATE public.businesses
SET id = '10000000-0000-4000-b204-000000000001',
    name = 'Chat Resubscribe Full Cycle',
    slug = 'chat-resubscribe-full-cycle-b204',
    onboarding_selected_plan = 'chat_only',
    onboarding_completed_at = now() - interval '90 days'
WHERE owner_id = '00000000-0000-4000-b204-000000000001';

INSERT INTO public.businesses (
  id, owner_id, name, business_type, slug, onboarding_selected_plan,
  billing_mode
)
SELECT
  ('10000000-0000-4000-b204-0000000000' || lpad(n::text, 2, '0'))::uuid,
  '00000000-0000-4000-b204-000000000001',
  'Chat Resubscribe ' || n,
  'general',
  'chat-resubscribe-b204-' || n,
  'chat_only',
  'stripe'
FROM generate_series(2, 12) AS n;

CREATE TEMP TABLE rs_state (
  name text PRIMARY KEY,
  id uuid,
  payload jsonb
) ON COMMIT DROP;

CREATE FUNCTION pg_temp.rs_business(p_number integer)
RETURNS uuid
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT ('10000000-0000-4000-b204-0000000000' || lpad(p_number::text, 2, '0'))::uuid
$$;

CREATE FUNCTION pg_temp.rs_acquire(p_business uuid, p_token uuid)
RETURNS jsonb
LANGUAGE sql
AS $$
  SELECT public.acquire_chat_only_checkout_attempt(
    p_business, 'price_chat_rs', repeat('a', 64), p_token
  )
$$;

-- Acquire a new attempt and record its open Checkout Session.
CREATE FUNCTION pg_temp.rs_open(
  p_business uuid,
  p_token uuid,
  p_session text
) RETURNS uuid
LANGUAGE plpgsql
AS $$
DECLARE
  v_decision jsonb;
BEGIN
  v_decision := pg_temp.rs_acquire(p_business, p_token);
  IF v_decision->>'status' IS DISTINCT FROM 'create' THEN
    RAISE EXCEPTION 'rs_open expected create, got %', v_decision;
  END IF;
  IF NOT public.record_chat_only_checkout_session(
    (v_decision->>'attempt_id')::uuid,
    p_token,
    p_session,
    NULL,
    'https://checkout.stripe.test/' || p_session,
    (v_decision->>'checkout_session_expires_at')::timestamptz
  ) THEN
    RAISE EXCEPTION 'rs_open could not record %', p_session;
  END IF;
  RETURN (v_decision->>'attempt_id')::uuid;
END;
$$;

-- One Stripe subscription event for an attempt.
CREATE FUNCTION pg_temp.rs_sync(
  p_business uuid,
  p_attempt uuid,
  p_customer text,
  p_subscription text,
  p_status text,
  p_session text
) RETURNS boolean
LANGUAGE sql
AS $$
  SELECT public.sync_chat_only_subscription_from_attempt(
    p_business,
    p_attempt,
    repeat('a', 64),
    (
      SELECT attempt.checkout_session_expires_at
      FROM public.chat_only_checkout_attempts AS attempt
      WHERE attempt.id = p_attempt
    ),
    p_customer,
    p_subscription,
    p_status,
    now() - interval '1 day',
    now() + interval '29 days',
    'price_chat_rs',
    p_session,
    false,
    clock_timestamp()
  )
$$;

CREATE FUNCTION pg_temp.rs_decision(p_business uuid)
RETURNS text
LANGUAGE sql
AS $$
  SELECT public.chat_only_reacquisition_decision(p_business)->>'decision'
$$;

CREATE FUNCTION pg_temp.rs_reason(p_business uuid)
RETURNS text
LANGUAGE sql
AS $$
  SELECT public.chat_only_reacquisition_decision(p_business)->>'reason'
$$;

CREATE FUNCTION pg_temp.rs_subscription(p_business uuid)
RETURNS jsonb
LANGUAGE sql
AS $$
  SELECT to_jsonb(subscription)
  FROM public.subscriptions AS subscription
  WHERE subscription.business_id = p_business
$$;

-- Soft-delete a business and move it past the 60-day cleanup boundary.
CREATE FUNCTION pg_temp.rs_delete_and_expire(p_business uuid)
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  v_deleted_at timestamptz := now() - interval '60 days 1 second';
  v_release_at timestamptz := v_deleted_at + interval '60 days';
BEGIN
  UPDATE public.businesses
  SET deleted_at = statement_timestamp(),
      deletion_scheduled_for = statement_timestamp() + interval '60 days'
  WHERE id = p_business;

  UPDATE public.businesses
  SET deleted_at = v_deleted_at,
      deletion_scheduled_for = v_release_at
  WHERE id = p_business;

  UPDATE public.telnyx_resource_release_reasons
  SET triggered_at = v_deleted_at,
      release_at = v_release_at,
      updated_at = clock_timestamp()
  WHERE business_id = p_business
    AND reason_type = 'account_deletion'
    AND status = 'active';

  UPDATE public.telnyx_resource_release_runs
  SET effective_release_at = v_release_at,
      updated_at = clock_timestamp()
  WHERE business_id = p_business
    AND status = 'parked';
END;
$$;

-- ---------------------------------------------------------------------------
-- Business 10: a first-time signup is untouched
-- ---------------------------------------------------------------------------

SELECT is(
  pg_temp.rs_decision(pg_temp.rs_business(10)),
  'first_time',
  'a business with no subscription and no history is a first-time signup'
);

SELECT is(
  pg_temp.rs_acquire(
    pg_temp.rs_business(10), '40000000-0000-4000-b204-000000000010'
  )->>'status',
  'create',
  'a first-time signup still gets its attempt exactly as before'
);

SELECT is(
  pg_temp.rs_acquire(
    pg_temp.rs_business(10), '40000000-0000-4000-b204-000000000110'
  )->>'status',
  'in_progress',
  'a second first-time request still waits on the one live attempt'
);

SELECT is(
  (
    SELECT count(*)::integer
    FROM public.chat_only_checkout_attempt_retirements
  ),
  0,
  'first-time acquisition records no retirement'
);

-- ---------------------------------------------------------------------------
-- Business 1: paid, ended, retired, paid again
-- ---------------------------------------------------------------------------

INSERT INTO rs_state (name, id)
SELECT 'b1_gen1', pg_temp.rs_open(
  pg_temp.rs_business(1),
  '40000000-0000-4000-b204-000000000001',
  'cs_b1_gen1'
);

SELECT ok(
  pg_temp.rs_sync(
    pg_temp.rs_business(1),
    (SELECT id FROM rs_state WHERE name = 'b1_gen1'),
    'cus_B1Gen1', 'sub_B1Gen1', 'active', 'cs_b1_gen1'
  ),
  'the first generation pays and completes'
);

SELECT is(
  pg_temp.rs_decision(pg_temp.rs_business(1)),
  'unavailable',
  'an active subscription is never open for re-subscribe'
);

SELECT is(
  pg_temp.rs_reason(pg_temp.rs_business(1)),
  'subscription_not_ended',
  'the reason names the still-active subscription'
);

SELECT is(
  public.retire_chat_only_checkout_attempt(
    pg_temp.rs_business(1),
    (SELECT id FROM rs_state WHERE name = 'b1_gen1'),
    'sub_B1Gen1', 'cus_B1Gen1', 'canceled', 'cs_b1_gen1', NULL
  ),
  false,
  'a subscription that is still active locally cannot be retired'
);

SELECT ok(
  pg_temp.rs_sync(
    pg_temp.rs_business(1),
    (SELECT id FROM rs_state WHERE name = 'b1_gen1'),
    'cus_B1Gen1', 'sub_B1Gen1', 'canceled', NULL
  ),
  'the first subscription ends'
);

SELECT is(
  pg_temp.rs_decision(pg_temp.rs_business(1)),
  'retirement_required',
  'an ended subscription must be re-read from Stripe before anything else'
);

SELECT is(
  public.chat_only_reacquisition_decision(pg_temp.rs_business(1))
    - 'attempt_id',
  jsonb_build_object(
    'decision', 'retirement_required',
    'attempt_state', 'completed',
    'stripe_subscription_id', 'sub_B1Gen1',
    'stripe_customer_id', 'cus_B1Gen1',
    'stripe_checkout_session_id', 'cs_b1_gen1'
  ),
  'the decision names the exact subscription to verify with Stripe'
);

SELECT is(
  pg_temp.rs_acquire(
    pg_temp.rs_business(1), '40000000-0000-4000-b204-000000000101'
  )->>'status',
  'unavailable',
  'the local canceled label alone never opens a new Checkout'
);

SELECT is(
  (
    SELECT count(*)::integer
    FROM public.chat_only_checkout_attempts
    WHERE business_id = pg_temp.rs_business(1)
  ),
  1,
  'the refused acquisition created nothing'
);

SELECT throws_ok(
  format(
    $$
      SELECT public.retire_chat_only_checkout_attempt(
        %L, %L, 'sub_B1Gen1', 'cus_B1Gen1', 'incomplete', 'cs_b1_gen1', NULL
      )
    $$,
    pg_temp.rs_business(1),
    (SELECT id FROM rs_state WHERE name = 'b1_gen1')
  ),
  '22023',
  'invalid_chat_only_checkout_attempt_retirement',
  'a Stripe status that can still recover (incomplete) is rejected'
);

SELECT throws_ok(
  format(
    $$
      SELECT public.retire_chat_only_checkout_attempt(
        %L, %L, 'sub_B1Gen1', 'cus_B1Gen1', 'unpaid', 'cs_b1_gen1', NULL
      )
    $$,
    pg_temp.rs_business(1),
    (SELECT id FROM rs_state WHERE name = 'b1_gen1')
  ),
  '22023',
  'invalid_chat_only_checkout_attempt_retirement',
  'a Stripe status that can still recover (unpaid) is rejected'
);

SELECT throws_ok(
  format(
    $$
      SELECT public.retire_chat_only_checkout_attempt(
        %L, %L, 'sub_B1Gen1', 'cus_B1Gen1', 'active', 'cs_b1_gen1', NULL
      )
    $$,
    pg_temp.rs_business(1),
    (SELECT id FROM rs_state WHERE name = 'b1_gen1')
  ),
  '22023',
  'invalid_chat_only_checkout_attempt_retirement',
  'an active Stripe status is rejected'
);

SELECT is(
  public.retire_chat_only_checkout_attempt(
    pg_temp.rs_business(1),
    (SELECT id FROM rs_state WHERE name = 'b1_gen1'),
    'sub_Other', 'cus_B1Gen1', 'canceled', 'cs_b1_gen1', NULL
  ),
  false,
  'a different subscription id cannot retire this attempt'
);

SELECT is(
  public.retire_chat_only_checkout_attempt(
    pg_temp.rs_business(1),
    (SELECT id FROM rs_state WHERE name = 'b1_gen1'),
    'sub_B1Gen1', 'cus_Other', 'canceled', 'cs_b1_gen1', NULL
  ),
  false,
  'a different customer id cannot retire this attempt'
);

SELECT is(
  public.retire_chat_only_checkout_attempt(
    pg_temp.rs_business(1),
    (SELECT id FROM rs_state WHERE name = 'b1_gen1'),
    'sub_B1Gen1', 'cus_B1Gen1', 'canceled', 'cs_other', NULL
  ),
  false,
  'a different Checkout Session cannot retire this attempt'
);

SELECT is(
  public.retire_chat_only_checkout_attempt(
    pg_temp.rs_business(2),
    (SELECT id FROM rs_state WHERE name = 'b1_gen1'),
    'sub_B1Gen1', 'cus_B1Gen1', 'canceled', 'cs_b1_gen1', NULL
  ),
  false,
  'another business cannot retire this attempt'
);

SELECT is(
  (
    SELECT count(*)::integer
    FROM public.chat_only_checkout_attempt_retirements
  ),
  0,
  'every refused retirement recorded nothing'
);

SELECT is(
  public.retire_chat_only_checkout_attempt(
    pg_temp.rs_business(1),
    (SELECT id FROM rs_state WHERE name = 'b1_gen1'),
    'sub_B1Gen1', 'cus_B1Gen1', 'canceled', 'cs_b1_gen1', NULL
  ),
  true,
  'Stripe-verified cancellation retires the ended subscription'
);

SELECT is(
  public.retire_chat_only_checkout_attempt(
    pg_temp.rs_business(1),
    (SELECT id FROM rs_state WHERE name = 'b1_gen1'),
    'sub_B1Gen1', 'cus_B1Gen1', 'canceled', 'cs_b1_gen1', NULL
  ),
  true,
  'an exact retirement retry is idempotent'
);

SELECT ok(
  (
    SELECT count(*) = 1
       AND bool_and(
         retirement.attempt_id =
           (SELECT id FROM rs_state WHERE name = 'b1_gen1')
         AND retirement.stripe_subscription_id = 'sub_B1Gen1'
         AND retirement.stripe_customer_id = 'cus_B1Gen1'
         AND retirement.stripe_subscription_status = 'canceled'
         AND retirement.attempt_state_at_retirement = 'completed'
       )
    FROM public.chat_only_checkout_attempt_retirements AS retirement
    WHERE retirement.business_id = pg_temp.rs_business(1)
  )
  AND (
    SELECT attempt.state = 'completed'
       AND attempt.stripe_subscription_id = 'sub_B1Gen1'
    FROM public.chat_only_checkout_attempts AS attempt
    WHERE attempt.id = (SELECT id FROM rs_state WHERE name = 'b1_gen1')
  ),
  'exactly one retirement holds the Stripe proof; the completed attempt is unchanged'
);

SELECT throws_ok(
  $$
    UPDATE public.chat_only_checkout_attempt_retirements
    SET stripe_subscription_status = 'incomplete_expired'
    WHERE stripe_subscription_id = 'sub_B1Gen1'
  $$,
  '55000',
  'chat_only_checkout_attempt_retirement_immutable',
  'a retirement can never be edited'
);

SELECT throws_ok(
  $$
    DELETE FROM public.chat_only_checkout_attempt_retirements
    WHERE stripe_subscription_id = 'sub_B1Gen1'
  $$,
  '55000',
  'chat_only_checkout_attempt_retirement_immutable',
  'a retirement cannot be removed while its attempt exists'
);

SELECT is(
  pg_temp.rs_decision(pg_temp.rs_business(1)),
  'new_generation',
  'with the old subscription retired, a new Checkout may begin'
);

INSERT INTO rs_state (name, payload)
SELECT 'b1_retired_row', pg_temp.rs_subscription(pg_temp.rs_business(1));

-- Retiring the old subscription grants nothing by itself.
SELECT is(
  public.get_current_ai_reply_usage(pg_temp.rs_business(1))->>'outcome',
  'not_entitled',
  'a retired subscription gives no service until a new one is paid'
);

-- Late events from the retired subscription, before a new one exists.
SELECT is(
  pg_temp.rs_sync(
    pg_temp.rs_business(1),
    (SELECT id FROM rs_state WHERE name = 'b1_gen1'),
    'cus_B1Gen1', 'sub_B1Gen1', 'active', NULL
  ),
  false,
  'a late event cannot bring the retired subscription back to life'
);

SELECT is(
  pg_temp.rs_subscription(pg_temp.rs_business(1)),
  (SELECT payload FROM rs_state WHERE name = 'b1_retired_row'),
  'the subscription row is untouched by that late event'
);

-- A failed invoice that names no subscription is matched by customer only.
SELECT is(
  public.mark_stripe_subscription_past_due_if_business_active(
    'cus_B1Gen1', now()
  ),
  false,
  'a failed invoice for the old customer cannot mark the retired subscription past due'
);

SELECT is(
  pg_temp.rs_subscription(pg_temp.rs_business(1)),
  (SELECT payload FROM rs_state WHERE name = 'b1_retired_row'),
  'the ended row stays ended, so the customer can still re-subscribe'
);

INSERT INTO rs_state (name, id)
SELECT 'b1_gen2', pg_temp.rs_open(
  pg_temp.rs_business(1),
  '40000000-0000-4000-b204-000000000002',
  'cs_b1_gen2'
);

SELECT isnt(
  (SELECT id FROM rs_state WHERE name = 'b1_gen2'),
  (SELECT id FROM rs_state WHERE name = 'b1_gen1'),
  're-subscribe creates a new attempt with its own Stripe idempotency identity'
);

SELECT is(
  pg_temp.rs_acquire(
    pg_temp.rs_business(1), '40000000-0000-4000-b204-000000000102'
  )->>'status',
  'open',
  'a repeated click returns the same open Checkout, never a second one'
);

SELECT is(
  (
    SELECT count(*)::integer
    FROM public.chat_only_checkout_attempts
    WHERE business_id = pg_temp.rs_business(1)
      AND state IN ('creating', 'open')
  ),
  1,
  'exactly one live attempt exists for the business'
);

SELECT is(
  pg_temp.rs_decision(pg_temp.rs_business(1)),
  'resume_live',
  'the in-flight second generation is the one live attempt'
);

-- The old subscription speaks again while the new Checkout is open.
SELECT is(
  pg_temp.rs_sync(
    pg_temp.rs_business(1),
    (SELECT id FROM rs_state WHERE name = 'b1_gen1'),
    'cus_B1Gen1', 'sub_B1Gen1', 'past_due', NULL
  ),
  false,
  'a late old-subscription event is ignored while the new Checkout is open'
);

SELECT is(
  pg_temp.rs_sync(
    pg_temp.rs_business(1),
    (SELECT id FROM rs_state WHERE name = 'b1_gen2'),
    'cus_B1Gen1', 'sub_B1Gen1', 'active', NULL
  ),
  false,
  'the retired subscription cannot attach itself to the new attempt either'
);

SELECT ok(
  (
    SELECT attempt.stripe_subscription_id IS NULL
       AND attempt.state = 'open'
    FROM public.chat_only_checkout_attempts AS attempt
    WHERE attempt.id = (SELECT id FROM rs_state WHERE name = 'b1_gen2')
  ),
  'the new attempt is still unbound after those late events'
);

-- The new subscription: never-paid first, then paid.
SELECT ok(
  pg_temp.rs_sync(
    pg_temp.rs_business(1),
    (SELECT id FROM rs_state WHERE name = 'b1_gen2'),
    'cus_B1Gen2', 'sub_B1Gen2', 'canceled', NULL
  ),
  'the new subscription first appears unpaid'
);

SELECT ok(
  pg_temp.rs_sync(
    pg_temp.rs_business(1),
    (SELECT id FROM rs_state WHERE name = 'b1_gen2'),
    'cus_B1Gen2', 'sub_B1Gen2', 'active', 'cs_b1_gen2'
  ),
  'the new subscription is paid and completes its attempt'
);

SELECT ok(
  (
    SELECT subscription.stripe_subscription_id = 'sub_B1Gen2'
       AND subscription.stripe_customer_id = 'cus_B1Gen2'
       AND subscription.stripe_checkout_session_id = 'cs_b1_gen2'
       AND subscription.plan = 'chat_only'
       AND subscription.status = 'active'
    FROM public.subscriptions AS subscription
    WHERE subscription.business_id = pg_temp.rs_business(1)
  )
  AND (
    SELECT count(*) = 1
    FROM public.subscriptions
    WHERE business_id = pg_temp.rs_business(1)
  ),
  'the one subscription row now describes only the new subscription'
);

SELECT ok(
  (
    SELECT attempt.state = 'completed'
       AND attempt.stripe_subscription_id = 'sub_B1Gen2'
       AND attempt.stripe_customer_id = 'cus_B1Gen2'
    FROM public.chat_only_checkout_attempts AS attempt
    WHERE attempt.id = (SELECT id FROM rs_state WHERE name = 'b1_gen2')
  ),
  'the new attempt is completed and bound to the new subscription'
);

SELECT ok(
  public.complete_chat_only_checkout_attempt(
    pg_temp.rs_business(1),
    (SELECT id FROM rs_state WHERE name = 'b1_gen2'),
    'cs_b1_gen2', 'cus_B1Gen2', 'sub_B1Gen2', repeat('a', 64),
    (
      SELECT checkout_session_expires_at
      FROM public.chat_only_checkout_attempts
      WHERE id = (SELECT id FROM rs_state WHERE name = 'b1_gen2')
    )
  ),
  'the unchanged completion step confirms the new generation'
);

SELECT isnt(
  public.get_current_ai_reply_usage(pg_temp.rs_business(1))->>'outcome',
  'not_entitled',
  'the paid new subscription restores service'
);

INSERT INTO rs_state (name, payload)
SELECT 'b1_gen2_row', pg_temp.rs_subscription(pg_temp.rs_business(1));

-- Every way an old-subscription event could try to overwrite the new one.
SELECT is(
  pg_temp.rs_sync(
    pg_temp.rs_business(1),
    (SELECT id FROM rs_state WHERE name = 'b1_gen1'),
    'cus_B1Gen1', 'sub_B1Gen1', 'canceled', NULL
  ),
  false,
  'a late cancellation of the old subscription cannot end the new one'
);

SELECT is(
  pg_temp.rs_sync(
    pg_temp.rs_business(1),
    (SELECT id FROM rs_state WHERE name = 'b1_gen1'),
    'cus_B1Gen1', 'sub_B1Gen1', 'active', 'cs_b1_gen1'
  ),
  false,
  'a replayed old Checkout completion cannot replace the new subscription'
);

SELECT is(
  pg_temp.rs_sync(
    pg_temp.rs_business(1),
    (SELECT id FROM rs_state WHERE name = 'b1_gen2'),
    'cus_B1Gen1', 'sub_B1Gen1', 'canceled', NULL
  ),
  false,
  'the old subscription cannot write through the new attempt'
);

SELECT is(
  public.sync_stripe_subscription_if_business_active(
    pg_temp.rs_business(1), 'cus_B1Gen1', 'sub_B1Gen1', 'chat_only',
    'canceled', now() - interval '40 days', now() - interval '10 days',
    'price_chat_rs', NULL, NULL, NULL, false, clock_timestamp()
  ),
  false,
  'the shared subscription writer refuses the retired subscription directly'
);

SELECT is(
  public.sync_stripe_subscription_if_business_active(
    pg_temp.rs_business(1), 'cus_B1Gen2', 'sub_B1Gen1', 'chat_only',
    'active', now() - interval '1 day', now() + interval '29 days',
    'price_chat_rs', NULL, NULL, NULL, false, clock_timestamp()
  ),
  false,
  'the shared writer refuses the retired subscription id under any customer'
);

SELECT is(
  pg_temp.rs_subscription(pg_temp.rs_business(1)),
  (SELECT payload FROM rs_state WHERE name = 'b1_gen2_row'),
  'after every late old event the new subscription row is byte-for-byte unchanged'
);

SELECT is(
  public.retire_chat_only_checkout_attempt(
    pg_temp.rs_business(1),
    (SELECT id FROM rs_state WHERE name = 'b1_gen2'),
    'sub_B1Gen2', 'cus_B1Gen2', 'canceled', 'cs_b1_gen2', NULL
  ),
  false,
  'the live new subscription cannot be retired while it is active'
);

SELECT is(
  pg_temp.rs_acquire(
    pg_temp.rs_business(1), '40000000-0000-4000-b204-000000000103'
  )->>'status',
  'unavailable',
  'an active re-subscribed business cannot open another Checkout'
);

-- Features that key on the current subscription see the new generation.
SELECT ok(
  EXISTS (
    SELECT 1
    FROM public.chat_only_checkout_attempts AS attempt
    JOIN public.subscriptions AS subscription
      ON subscription.business_id = attempt.business_id
    WHERE attempt.business_id = pg_temp.rs_business(1)
      AND attempt.state = 'completed'
      AND attempt.stripe_subscription_id =
            subscription.stripe_subscription_id
      AND attempt.stripe_customer_id = subscription.stripe_customer_id
  )
  AND NOT EXISTS (
    SELECT 1
    FROM public.chat_only_checkout_attempts AS attempt
    WHERE attempt.business_id = pg_temp.rs_business(1)
      AND attempt.state IN ('creating', 'open')
  ),
  'the texting-upgrade source proof (migration 091) holds for the new subscription'
);

SELECT lives_ok(
  format(
    $$
      SELECT public.save_chat_texting_upgrade(
        %L, '00000000-0000-4000-b204-000000000001', 'sms_and_chat', false
      )
    $$,
    pg_temp.rs_business(1)
  ),
  'a re-subscribed customer can still start a texting upgrade'
);

DELETE FROM public.chat_texting_upgrades
WHERE business_id = pg_temp.rs_business(1);

-- A second ending and a third generation work the same way.
SELECT ok(
  pg_temp.rs_sync(
    pg_temp.rs_business(1),
    (SELECT id FROM rs_state WHERE name = 'b1_gen2'),
    'cus_B1Gen2', 'sub_B1Gen2', 'canceled', NULL
  ),
  'the second subscription ends'
);

SELECT is(
  public.chat_only_reacquisition_decision(pg_temp.rs_business(1))
    ->>'stripe_subscription_id',
  'sub_B1Gen2',
  'the decision now asks for the second subscription to be verified'
);

SELECT is(
  public.retire_chat_only_checkout_attempt(
    pg_temp.rs_business(1),
    (SELECT id FROM rs_state WHERE name = 'b1_gen2'),
    'sub_B1Gen2', 'cus_B1Gen2', 'canceled', NULL, NULL
  ),
  true,
  'the second subscription retires on Stripe-verified cancellation'
);

INSERT INTO rs_state (name, id)
SELECT 'b1_gen3', pg_temp.rs_open(
  pg_temp.rs_business(1),
  '40000000-0000-4000-b204-000000000003',
  'cs_b1_gen3'
);

SELECT ok(
  pg_temp.rs_sync(
    pg_temp.rs_business(1),
    (SELECT id FROM rs_state WHERE name = 'b1_gen3'),
    'cus_B1Gen3', 'sub_B1Gen3', 'active', 'cs_b1_gen3'
  ),
  'a third generation pays'
);

SELECT ok(
  (
    SELECT count(*) = 3
       AND count(*) FILTER (
             WHERE NOT EXISTS (
               SELECT 1
               FROM public.chat_only_checkout_attempt_retirements AS retirement
               WHERE retirement.attempt_id = attempt.id
             )
           ) = 1
    FROM public.chat_only_checkout_attempts AS attempt
    WHERE attempt.business_id = pg_temp.rs_business(1)
      AND attempt.stripe_subscription_id IS NOT NULL
  )
  AND (
    SELECT subscription.stripe_subscription_id = 'sub_B1Gen3'
       AND subscription.status = 'active'
    FROM public.subscriptions AS subscription
    WHERE subscription.business_id = pg_temp.rs_business(1)
  ),
  'of three subscriptions ever created, exactly one is unretired and it is the current row'
);

-- Account deletion after re-subscribing.
SELECT lives_ok(
  format(
    $$ SELECT pg_temp.rs_delete_and_expire(%L) $$,
    pg_temp.rs_business(1)
  ),
  'a re-subscribed account can be scheduled for deletion'
);

SELECT ok(
  (
    SELECT action.stripe_subscription_id = 'sub_B1Gen3'
    FROM public.account_deletion_stripe_actions AS action
    WHERE action.business_id = pg_temp.rs_business(1)
  ),
  'deletion targets the one live subscription'
);

SELECT is(
  public.cleanup_expired_business(pg_temp.rs_business(1)),
  '00000000-0000-4000-b204-000000000001'::uuid,
  'permanent cleanup completes for a re-subscribed account'
);

SELECT ok(
  NOT EXISTS (
    SELECT 1
    FROM public.chat_only_checkout_attempts
    WHERE business_id = pg_temp.rs_business(1)
  )
  AND NOT EXISTS (
    SELECT 1
    FROM public.chat_only_checkout_attempt_retirements
    WHERE business_id = pg_temp.rs_business(1)
  )
  AND (
    SELECT action.desired_action = 'cancel'
       AND action.stripe_subscription_id = 'sub_B1Gen3'
    FROM public.account_deletion_stripe_actions AS action
    WHERE action.business_id = pg_temp.rs_business(1)
  ),
  'cleanup purges every attempt and retirement and keeps the cancel order for the live subscription'
);

-- ---------------------------------------------------------------------------
-- Business 2: a failed first payment no longer blocks forever
-- ---------------------------------------------------------------------------

INSERT INTO rs_state (name, id)
SELECT 'b2_gen1', pg_temp.rs_open(
  pg_temp.rs_business(2),
  '40000000-0000-4000-b204-000000000021',
  'cs_b2_gen1'
);

SELECT ok(
  pg_temp.rs_sync(
    pg_temp.rs_business(2),
    (SELECT id FROM rs_state WHERE name = 'b2_gen1'),
    'cus_B2Gen1', 'sub_B2Gen1', 'canceled', NULL
  ),
  'a failed first payment leaves a never-paid subscription on an open attempt'
);

SELECT is(
  pg_temp.rs_decision(pg_temp.rs_business(2)),
  'resume_live',
  'the customer may go back to the same open Checkout'
);

SELECT is(
  pg_temp.rs_acquire(
    pg_temp.rs_business(2), '40000000-0000-4000-b204-000000000121'
  ),
  jsonb_build_object(
    'status', 'open',
    'attempt_id', (SELECT id FROM rs_state WHERE name = 'b2_gen1'),
    'stripe_checkout_session_id', 'cs_b2_gen1',
    'stripe_customer_id', 'cus_B2Gen1',
    'checkout_session_expires_at', (
      SELECT checkout_session_expires_at
      FROM public.chat_only_checkout_attempts
      WHERE id = (SELECT id FROM rs_state WHERE name = 'b2_gen1')
    )
  ),
  'acquisition hands back that same Session and creates nothing new'
);

SELECT is(
  public.expire_chat_only_checkout_attempt(
    pg_temp.rs_business(2),
    (SELECT id FROM rs_state WHERE name = 'b2_gen1'),
    'cs_b2_gen1', repeat('a', 64),
    (
      SELECT checkout_session_expires_at
      FROM public.chat_only_checkout_attempts
      WHERE id = (SELECT id FROM rs_state WHERE name = 'b2_gen1')
    )
  ),
  false,
  'plain expiry still cannot discard an attempt that holds a subscription'
);

SELECT is(
  public.retire_chat_only_checkout_attempt(
    pg_temp.rs_business(2),
    (SELECT id FROM rs_state WHERE name = 'b2_gen1'),
    'sub_B2Gen1', 'cus_B2Gen1', 'incomplete_expired', NULL, NULL
  ),
  false,
  'an unfinished attempt cannot be closed without Stripe''s Session status'
);

SELECT is(
  public.retire_chat_only_checkout_attempt(
    pg_temp.rs_business(2),
    (SELECT id FROM rs_state WHERE name = 'b2_gen1'),
    'sub_B2Gen1', 'cus_B2Gen1', 'incomplete_expired', 'cs_b2_other',
    'expired'
  ),
  false,
  'a different Session cannot close this attempt'
);

SELECT is(
  public.retire_chat_only_checkout_attempt(
    pg_temp.rs_business(2),
    (SELECT id FROM rs_state WHERE name = 'b2_gen1'),
    'sub_B2Gen1', 'cus_B2Gen1', 'incomplete_expired', 'cs_b2_gen1',
    'expired'
  ),
  true,
  'Stripe-verified expiry of both the Session and the subscription closes the attempt'
);

SELECT ok(
  (
    SELECT attempt.state = 'expired'
       AND attempt.stripe_subscription_id IS NULL
       AND attempt.stripe_checkout_session_id = 'cs_b2_gen1'
       AND attempt.expired_at IS NOT NULL
       AND attempt.completed_at IS NULL
    FROM public.chat_only_checkout_attempts AS attempt
    WHERE attempt.id = (SELECT id FROM rs_state WHERE name = 'b2_gen1')
  )
  AND (
    SELECT retirement.stripe_subscription_id = 'sub_B2Gen1'
       AND retirement.stripe_subscription_status = 'incomplete_expired'
       AND retirement.attempt_state_at_retirement = 'open'
       AND retirement.stripe_checkout_session_id = 'cs_b2_gen1'
       AND retirement.stripe_checkout_session_status = 'expired'
    FROM public.chat_only_checkout_attempt_retirements AS retirement
    WHERE retirement.attempt_id =
          (SELECT id FROM rs_state WHERE name = 'b2_gen1')
  ),
  'the attempt is an ordinary expired attempt and the never-paid subscription lives in its retirement'
);

SELECT is(
  pg_temp.rs_sync(
    pg_temp.rs_business(2),
    (SELECT id FROM rs_state WHERE name = 'b2_gen1'),
    'cus_B2Gen1', 'sub_B2Gen1', 'canceled', NULL
  ),
  false,
  'Stripe''s own late expiry event for that subscription is acknowledged quietly'
);

SELECT is(
  pg_temp.rs_sync(
    pg_temp.rs_business(2),
    (SELECT id FROM rs_state WHERE name = 'b2_gen1'),
    'cus_B2Gen1', 'sub_B2Gen1', 'active', 'cs_b2_gen1'
  ),
  false,
  'the closed attempt can never be paid into'
);

SELECT is(
  pg_temp.rs_decision(pg_temp.rs_business(2)),
  'new_generation',
  'the customer can now start a fresh Checkout on their own'
);

INSERT INTO rs_state (name, id)
SELECT 'b2_gen2', pg_temp.rs_open(
  pg_temp.rs_business(2),
  '40000000-0000-4000-b204-000000000022',
  'cs_b2_gen2'
);

SELECT ok(
  pg_temp.rs_sync(
    pg_temp.rs_business(2),
    (SELECT id FROM rs_state WHERE name = 'b2_gen2'),
    'cus_B2Gen2', 'sub_B2Gen2', 'active', 'cs_b2_gen2'
  ),
  'the fresh Checkout is paid'
);

SELECT ok(
  (
    SELECT subscription.stripe_subscription_id = 'sub_B2Gen2'
       AND subscription.status = 'active'
    FROM public.subscriptions AS subscription
    WHERE subscription.business_id = pg_temp.rs_business(2)
  ),
  'the customer is subscribed once, on the new subscription'
);

-- ---------------------------------------------------------------------------
-- Business 9: paid Session whose completion was never recorded
-- ---------------------------------------------------------------------------

INSERT INTO rs_state (name, id)
SELECT 'b9_gen1', pg_temp.rs_open(
  pg_temp.rs_business(9),
  '40000000-0000-4000-b204-000000000091',
  'cs_b9_gen1'
);

SELECT ok(
  pg_temp.rs_sync(
    pg_temp.rs_business(9),
    (SELECT id FROM rs_state WHERE name = 'b9_gen1'),
    'cus_B9Gen1', 'sub_B9Gen1', 'active', NULL
  )
  AND pg_temp.rs_sync(
    pg_temp.rs_business(9),
    (SELECT id FROM rs_state WHERE name = 'b9_gen1'),
    'cus_B9Gen1', 'sub_B9Gen1', 'canceled', NULL
  ),
  'a subscription ran and ended while its attempt stayed open'
);

SELECT is(
  public.retire_chat_only_checkout_attempt(
    pg_temp.rs_business(9),
    (SELECT id FROM rs_state WHERE name = 'b9_gen1'),
    'sub_B9Gen1', 'cus_B9Gen1', 'canceled', 'cs_b9_gen1', 'complete'
  ),
  true,
  'a Stripe-complete Session with a canceled subscription closes the attempt as completed'
);

SELECT ok(
  (
    SELECT attempt.state = 'completed'
       AND attempt.stripe_subscription_id = 'sub_B9Gen1'
       AND attempt.stripe_customer_id = 'cus_B9Gen1'
       AND attempt.completed_at IS NOT NULL
    FROM public.chat_only_checkout_attempts AS attempt
    WHERE attempt.id = (SELECT id FROM rs_state WHERE name = 'b9_gen1')
  )
  AND pg_temp.rs_decision(pg_temp.rs_business(9)) = 'new_generation',
  'that business can re-subscribe too'
);

-- ---------------------------------------------------------------------------
-- Businesses 3 to 8: everything else stays with support
-- ---------------------------------------------------------------------------

-- Give businesses 3..8 one ended first generation each.
DO $ended_generations$
DECLARE
  v_number integer;
  v_attempt uuid;
BEGIN
  FOR v_number IN 3..8 LOOP
    v_attempt := pg_temp.rs_open(
      pg_temp.rs_business(v_number),
      ('40000000-0000-4000-b204-0000000003' || lpad(v_number::text, 2, '0'))
        ::uuid,
      'cs_b' || v_number || '_gen1'
    );
    PERFORM pg_temp.rs_sync(
      pg_temp.rs_business(v_number), v_attempt,
      'cus_B' || v_number || 'Gen1', 'sub_B' || v_number || 'Gen1',
      'active', 'cs_b' || v_number || '_gen1'
    );
    PERFORM pg_temp.rs_sync(
      pg_temp.rs_business(v_number), v_attempt,
      'cus_B' || v_number || 'Gen1', 'sub_B' || v_number || 'Gen1',
      'canceled', NULL
    );
    INSERT INTO rs_state (name, id)
    VALUES ('b' || v_number || '_gen1', v_attempt);
  END LOOP;
END;
$ended_generations$;

SELECT is(
  (
    SELECT array_agg(pg_temp.rs_decision(pg_temp.rs_business(n)) ORDER BY n)
    FROM generate_series(3, 8) AS n
  ),
  ARRAY[
    'retirement_required', 'retirement_required', 'retirement_required',
    'retirement_required', 'retirement_required', 'retirement_required'
  ],
  'six plain ended subscriptions all start as retirable'
);

-- 4: a review-texting account is bound to the old subscription.
INSERT INTO public.review_sms_accounts (business_id, owner_id, billing_source)
VALUES (
  pg_temp.rs_business(4), '00000000-0000-4000-b204-000000000001', 'direct'
);

-- 5: a texting upgrade is in progress.
INSERT INTO public.chat_texting_upgrades (
  business_id, owner_id, source_subscription_id, source_customer_id,
  target_plan
) VALUES (
  pg_temp.rs_business(5), '00000000-0000-4000-b204-000000000001',
  'sub_B5Gen1', 'cus_B5Gen1', 'sms_and_chat'
);

-- 6: SMS billing history exists.
INSERT INTO public.sms_billing_accounts (business_id)
VALUES (pg_temp.rs_business(6));

-- 7: deletion work is pending for the business.
INSERT INTO public.account_deletion_stripe_actions (
  business_id, stripe_subscription_id, desired_action
) VALUES (pg_temp.rs_business(7), 'sub_B7Gen1', 'resume');

-- 8: the subscription row drifted to a different subscription.
UPDATE public.subscriptions
SET stripe_subscription_id = 'sub_B8Drift'
WHERE business_id = pg_temp.rs_business(8);

SELECT is(
  (
    SELECT array_agg(
      pg_temp.rs_decision(pg_temp.rs_business(n)) || ':' ||
      pg_temp.rs_reason(pg_temp.rs_business(n))
      ORDER BY n
    )
    FROM generate_series(4, 8) AS n
  ),
  ARRAY[
    'unavailable:review_texting_account',
    'unavailable:texting_upgrade',
    'unavailable:sms_billing_history',
    'unavailable:deletion_state',
    'unavailable:history_mismatch'
  ],
  'each coupled or inconsistent account is unavailable for its own stated reason'
);

SELECT is(
  (
    SELECT array_agg(
      public.retire_chat_only_checkout_attempt(
        pg_temp.rs_business(n),
        (SELECT id FROM rs_state WHERE name = 'b' || n || '_gen1'),
        'sub_B' || n || 'Gen1', 'cus_B' || n || 'Gen1', 'canceled',
        'cs_b' || n || '_gen1', NULL
      )
      ORDER BY n
    )
    FROM generate_series(4, 8) AS n
  ),
  ARRAY[false, false, false, false, false],
  'none of those accounts can be retired, even with a Stripe-canceled status'
);

SELECT is(
  (
    SELECT array_agg(
      pg_temp.rs_acquire(
        pg_temp.rs_business(n),
        ('40000000-0000-4000-b204-0000000004' || lpad(n::text, 2, '0'))::uuid
      )->>'status'
      ORDER BY n
    )
    FROM generate_series(3, 8) AS n
  ),
  ARRAY[
    'unavailable', 'unavailable', 'unavailable',
    'unavailable', 'unavailable', 'unavailable'
  ],
  'none of them, nor the unretired business 3, can open a new Checkout'
);

SELECT is(
  (
    SELECT count(*)::integer
    FROM public.chat_only_checkout_attempts
    WHERE business_id IN (
      SELECT pg_temp.rs_business(n) FROM generate_series(3, 8) AS n
    )
  ),
  6,
  'no replacement attempt was created for any of them'
);

-- An abandoned upgrade draft no longer couples the account.
UPDATE public.chat_texting_upgrades
SET state = 'abandoned'
WHERE business_id = pg_temp.rs_business(5);

SELECT is(
  pg_temp.rs_decision(pg_temp.rs_business(5)),
  'retirement_required',
  'an abandoned, never-paid upgrade draft does not block re-subscribe'
);

-- Business 3: other business-level states.
UPDATE public.subscriptions
SET status = 'past_due'
WHERE business_id = pg_temp.rs_business(3);

SELECT is(
  pg_temp.rs_reason(pg_temp.rs_business(3)),
  'subscription_not_ended',
  'a past-due subscription is recovered through billing, not re-subscribed'
);

UPDATE public.subscriptions
SET status = 'canceled', plan = 'sms_only'
WHERE business_id = pg_temp.rs_business(3);

SELECT is(
  pg_temp.rs_reason(pg_temp.rs_business(3)),
  'subscription_not_ended',
  'an ended texting subscription never opens a Chat Only Checkout'
);

UPDATE public.subscriptions
SET plan = 'chat_only'
WHERE business_id = pg_temp.rs_business(3);

DELETE FROM public.business_plan_family_locks
WHERE business_id = pg_temp.rs_business(3);

SELECT is(
  pg_temp.rs_reason(pg_temp.rs_business(3)),
  'plan_family',
  're-subscribe requires the durable Chat Only family lock'
);

INSERT INTO public.business_plan_family_locks (business_id, family, claimed_by)
VALUES (pg_temp.rs_business(3), 'chat_only', 'stripe_sync');

SELECT is(
  public.retire_chat_only_checkout_attempt(
    pg_temp.rs_business(3),
    (SELECT id FROM rs_state WHERE name = 'b3_gen1'),
    'sub_B3Gen1', 'cus_B3Gen1', 'canceled', 'cs_b3_gen1', NULL
  ),
  true,
  'with every proof back in place business 3 retires'
);

-- A retired history with no subscription row is not a first-time signup.
INSERT INTO rs_state (name, payload)
SELECT 'b3_row', pg_temp.rs_subscription(pg_temp.rs_business(3));

DELETE FROM public.subscriptions
WHERE business_id = pg_temp.rs_business(3);

SELECT is(
  pg_temp.rs_decision(pg_temp.rs_business(3)) || ':' ||
    pg_temp.rs_reason(pg_temp.rs_business(3)),
  'unavailable:subscription_missing',
  'retired history without a subscription row fails closed'
);

SELECT is(
  pg_temp.rs_acquire(
    pg_temp.rs_business(3), '40000000-0000-4000-b204-000000000503'
  )->>'status',
  'unavailable',
  'and cannot open a Checkout'
);

-- Suspended and partner-managed businesses keep the migration-064 fences.
INSERT INTO public.subscriptions
SELECT * FROM jsonb_populate_record(
  NULL::public.subscriptions,
  (SELECT payload FROM rs_state WHERE name = 'b3_row')
);

SELECT is(
  pg_temp.rs_decision(pg_temp.rs_business(3)),
  'new_generation',
  'business 3 is ready again once its row is restored'
);

UPDATE public.businesses
SET operations_suspended_at = now()
WHERE id = pg_temp.rs_business(3);

SELECT is(
  pg_temp.rs_acquire(
    pg_temp.rs_business(3), '40000000-0000-4000-b204-000000000603'
  )->>'status',
  'unavailable',
  'a suspended workspace still cannot open a Checkout'
);

UPDATE public.businesses
SET operations_suspended_at = NULL,
    billing_comped = true
WHERE id = pg_temp.rs_business(3);

SELECT is(
  pg_temp.rs_acquire(
    pg_temp.rs_business(3), '40000000-0000-4000-b204-000000000703'
  )->>'status',
  'unavailable',
  'a comped workspace still cannot open a Checkout'
);

UPDATE public.businesses
SET billing_comped = false
WHERE id = pg_temp.rs_business(3);

SELECT throws_ok(
  format(
    $$
      UPDATE public.businesses
      SET onboarding_selected_plan = 'sms_and_chat'
      WHERE id = %L
    $$,
    pg_temp.rs_business(3)
  ),
  '55000',
  'plan_family_transition_not_supported',
  'the saved Chat Only selection of a re-subscribable business still cannot be switched to texting'
);

SELECT is(
  pg_temp.rs_acquire(
    pg_temp.rs_business(3), '40000000-0000-4000-b204-000000000803'
  )->>'status',
  'create',
  'with every fence satisfied again, business 3 opens its new Checkout'
);

-- ---------------------------------------------------------------------------
-- Business 11: deletion still refuses an unretired second subscription
-- ---------------------------------------------------------------------------

INSERT INTO public.business_plan_family_locks (business_id, family, claimed_by)
VALUES (pg_temp.rs_business(11), 'chat_only', 'stripe_sync');

INSERT INTO public.chat_only_checkout_attempts (
  id, business_id, stripe_price_id, request_fingerprint, state, claim_token,
  claimed_at, claim_expires_at, stripe_checkout_session_id,
  stripe_customer_id, stripe_subscription_id, checkout_session_expires_at,
  completed_at, created_at
) VALUES
  (
    '50000000-0000-4000-b204-000000000111', pg_temp.rs_business(11),
    'price_chat_rs', repeat('a', 64), 'completed',
    '40000000-0000-4000-b204-000000000111',
    now() - interval '50 days', now() - interval '50 days',
    'cs_b11_a', 'cus_B11A', 'sub_B11A', now() - interval '49 days',
    now() - interval '50 days', now() - interval '50 days'
  ),
  (
    '50000000-0000-4000-b204-000000000112', pg_temp.rs_business(11),
    'price_chat_rs', repeat('a', 64), 'completed',
    '40000000-0000-4000-b204-000000000112',
    now() - interval '10 days', now() - interval '10 days',
    'cs_b11_b', 'cus_B11B', 'sub_B11B', now() - interval '9 days',
    now() - interval '10 days', now() - interval '10 days'
  );

INSERT INTO public.subscriptions (
  business_id, stripe_customer_id, stripe_subscription_id,
  stripe_checkout_session_id, stripe_price_id, plan, status
) VALUES (
  pg_temp.rs_business(11), 'cus_B11B', 'sub_B11B', 'cs_b11_b',
  'price_chat_rs', 'chat_only', 'canceled'
);

SELECT is(
  pg_temp.rs_decision(pg_temp.rs_business(11)) || ':' ||
    pg_temp.rs_reason(pg_temp.rs_business(11)),
  'unavailable:ambiguous_history',
  'two unretired subscriptions on one business are never re-subscribable'
);

SELECT lives_ok(
  format(
    $$ SELECT pg_temp.rs_delete_and_expire(%L) $$,
    pg_temp.rs_business(11)
  ),
  'that business can be scheduled for deletion'
);

SELECT throws_ok(
  format(
    $$ SELECT public.cleanup_expired_business(%L) $$,
    pg_temp.rs_business(11)
  ),
  '55000',
  'chat_only_checkout_retention_missing_cancel_authority',
  'cleanup still refuses to forget a subscription that is neither canceled by deletion nor retired'
);

INSERT INTO public.chat_only_checkout_attempt_retirements (
  attempt_id, business_id, stripe_subscription_id, stripe_customer_id,
  stripe_subscription_status, attempt_state_at_retirement,
  stripe_checkout_session_id
) VALUES (
  '50000000-0000-4000-b204-000000000111', pg_temp.rs_business(11),
  'sub_B11A', 'cus_B11A', 'canceled', 'completed', 'cs_b11_a'
);

SELECT is(
  public.cleanup_expired_business(pg_temp.rs_business(11)),
  '00000000-0000-4000-b204-000000000001'::uuid,
  'once the older subscription is retired, cleanup completes'
);

SELECT ok(
  NOT EXISTS (
    SELECT 1
    FROM public.chat_only_checkout_attempt_retirements
    WHERE business_id = pg_temp.rs_business(11)
  )
  AND (
    SELECT action.desired_action = 'cancel'
       AND action.stripe_subscription_id = 'sub_B11B'
    FROM public.account_deletion_stripe_actions AS action
    WHERE action.business_id = pg_temp.rs_business(11)
  ),
  'the retirement is purged with its attempt and the newer subscription keeps its cancel order'
);

-- ---------------------------------------------------------------------------
-- Business 2: deleting an account whose only subscriptions are one retired
-- never-paid attempt and one live subscription
-- ---------------------------------------------------------------------------

SELECT lives_ok(
  format(
    $$ SELECT pg_temp.rs_delete_and_expire(%L) $$,
    pg_temp.rs_business(2)
  ),
  'the recovered failed-payment account can be scheduled for deletion'
);

SELECT is(
  public.cleanup_expired_business(pg_temp.rs_business(2)),
  '00000000-0000-4000-b204-000000000001'::uuid,
  'and permanently cleaned up'
);

SELECT ok(
  NOT EXISTS (
    SELECT 1
    FROM public.chat_only_checkout_attempts
    WHERE business_id = pg_temp.rs_business(2)
  )
  AND NOT EXISTS (
    SELECT 1
    FROM public.chat_only_checkout_attempt_retirements
    WHERE business_id = pg_temp.rs_business(2)
  )
  AND (
    SELECT action.desired_action = 'cancel'
       AND action.stripe_subscription_id = 'sub_B2Gen2'
    FROM public.account_deletion_stripe_actions AS action
    WHERE action.business_id = pg_temp.rs_business(2)
  ),
  'with the cancel order pointing at the one subscription that could still bill'
);

-- ---------------------------------------------------------------------------
-- Business 6: the past-due marker is unchanged for an unretired subscription
-- ---------------------------------------------------------------------------

SELECT is(
  public.mark_stripe_subscription_past_due_if_business_active(
    'cus_B6Gen1', now()
  ),
  true,
  'a subscription that was never retired is still marked past due as before'
);

SELECT is(
  (
    SELECT status
    FROM public.subscriptions
    WHERE business_id = pg_temp.rs_business(6)
  ),
  'past_due',
  'and its row shows it'
);

-- ---------------------------------------------------------------------------
-- Service role surface
-- ---------------------------------------------------------------------------

SET LOCAL ROLE service_role;

SELECT is(
  public.chat_only_reacquisition_decision(pg_temp.rs_business(10))
    ->>'decision',
  'first_time',
  'the service can read the decision'
);

SELECT throws_ok(
  $$
    INSERT INTO public.chat_only_checkout_attempt_retirements (
      attempt_id, business_id, stripe_subscription_id, stripe_customer_id,
      stripe_subscription_status, attempt_state_at_retirement
    ) VALUES (
      '50000000-0000-4000-b204-000000000999',
      '10000000-0000-4000-b204-000000000010',
      'sub_Forged', 'cus_Forged', 'canceled', 'completed'
    )
  $$,
  '42501',
  NULL,
  'the service cannot forge a retirement outside the retire function'
);

RESET ROLE;

SELECT * FROM finish();

ROLLBACK;
