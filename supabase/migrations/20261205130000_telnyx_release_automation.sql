-- Automatic Telnyx release: the scheduling and safety layer on top of the
-- release machinery from migration 034.
--
-- The rule: a business's phone number(s), then its carrier campaign and its
-- per-business messaging profile and voice application, are released at
-- Telnyx 30 days after its subscription ends and 60 days after an account
-- deletion. A customer who comes back inside the window keeps everything.
-- The carrier brand is kept (migration 034 retains every brand).
--
-- Migration 034 already owns the destructive part: runs, reasons, actions,
-- the atomic claim, the two authorization gates and the result recording.
-- What it deliberately left out, and what this migration adds:
--
--   * nothing ever raised a 'subscription_ended' reason;
--   * nothing ever proved a resource belongs to the business, so every
--     resource stayed 'unverified_hold' and every run ended 'blocked';
--   * nothing finished a subscription run after its last action.
--
-- The release worker (src/lib/messaging/release) checks Stripe and Telnyx
-- live, then calls the functions below. Every function here re-checks the
-- database itself under the business row lock and refuses when anything is
-- unclear. Nothing in this file calls Telnyx, and nothing in this file can
-- release anything while public.telnyx_resource_release_config is 'disabled'.
--
-- Businesses whose subscription ended, or whose account was deleted, BEFORE
-- this migration first ran are never picked up automatically: the cut-off is
-- stored once in telnyx_release_automation_settings.automation_starts_at.
--
-- Safe to run more than once.

BEGIN;

-- ============================================================================
-- A. Settings (one row) and the per-business check ledger
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.telnyx_release_automation_settings (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  -- Only subscription ends and account deletions at or after this moment are
  -- handled automatically. Set once, when this migration first runs.
  automation_starts_at timestamptz NOT NULL DEFAULT now(),
  last_tick_started_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Housekeeping (section I) keeps its own once-an-hour clock, because it also
-- runs while release is switched off.
ALTER TABLE public.telnyx_release_automation_settings
  ADD COLUMN IF NOT EXISTS last_housekeeping_at timestamptz;

INSERT INTO public.telnyx_release_automation_settings (id)
VALUES (1)
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.telnyx_release_automation_checks (
  business_id uuid NOT NULL
    REFERENCES public.businesses(id) ON DELETE CASCADE,
  reason_type text NOT NULL
    CHECK (reason_type IN ('subscription_ended', 'account_deletion')),
  -- The Stripe subscription id (subscription_ended) or the release run id
  -- (account_deletion) this result is about. No personal data.
  subject_ref text,
  outcome text NOT NULL
    CHECK (outcome ~ '^[a-z0-9_]{1,96}$'),
  run_id uuid
    REFERENCES public.telnyx_resource_release_runs(id) ON DELETE SET NULL,
  checked_at timestamptz NOT NULL DEFAULT now(),
  next_check_at timestamptz,
  prepared_at timestamptz,
  prepared_phone_count integer
    CHECK (prepared_phone_count IS NULL OR prepared_phone_count >= 0),
  notified_outcome text,
  notified_subject_ref text,
  notified_at timestamptz,

  PRIMARY KEY (business_id, reason_type)
);

CREATE INDEX IF NOT EXISTS telnyx_release_automation_checks_prepared
ON public.telnyx_release_automation_checks (prepared_at)
WHERE prepared_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS telnyx_release_automation_checks_run
ON public.telnyx_release_automation_checks (run_id)
WHERE run_id IS NOT NULL;

-- The registry rows this automation itself marked releasable for the open
-- release, so that exactly those are put back if the release is undone.
ALTER TABLE public.telnyx_release_automation_checks
  ADD COLUMN IF NOT EXISTS attested_resource_ids uuid[]
    NOT NULL DEFAULT '{}'::uuid[];

-- One row per release step for which a call to Telnyx was started. Written
-- by begin_telnyx_release_provider_call immediately before the call, under
-- the business row lock. It is what "something may have reached Telnyx"
-- means everywhere in this file: a release with no row here and no finished
-- step can always be undone cleanly, however often it was looked at. It is
-- also what the daily cap on executed phone-number releases counts.
CREATE TABLE IF NOT EXISTS public.telnyx_release_automation_provider_calls (
  action_id uuid PRIMARY KEY
    REFERENCES public.telnyx_resource_release_actions(id) ON DELETE CASCADE,
  run_id uuid NOT NULL
    REFERENCES public.telnyx_resource_release_runs(id) ON DELETE CASCADE,
  business_id uuid NOT NULL
    REFERENCES public.businesses(id) ON DELETE CASCADE,
  resource_type text NOT NULL,
  lease_token uuid NOT NULL,
  call_count integer NOT NULL DEFAULT 1 CHECK (call_count >= 1),
  first_started_at timestamptz NOT NULL DEFAULT now(),
  last_started_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS telnyx_release_automation_provider_calls_run
ON public.telnyx_release_automation_provider_calls (run_id);

CREATE INDEX IF NOT EXISTS telnyx_release_automation_provider_calls_started
ON public.telnyx_release_automation_provider_calls (first_started_at)
WHERE resource_type = 'phone_number';

ALTER TABLE public.telnyx_release_automation_settings
  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.telnyx_release_automation_checks
  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.telnyx_release_automation_provider_calls
  ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.telnyx_release_automation_settings
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE public.telnyx_release_automation_checks
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE public.telnyx_release_automation_provider_calls
  FROM PUBLIC, anon, authenticated, service_role;

-- Read-only for the server. Every write goes through the functions below.
GRANT SELECT ON TABLE public.telnyx_release_automation_settings
  TO service_role;
GRANT SELECT ON TABLE public.telnyx_release_automation_checks
  TO service_role;
GRANT SELECT ON TABLE public.telnyx_release_automation_provider_calls
  TO service_role;

COMMENT ON TABLE public.telnyx_release_automation_settings IS
  'One row. automation_starts_at is the cut-off: earlier subscription ends and account deletions are never released automatically.';
COMMENT ON TABLE public.telnyx_release_automation_provider_calls IS
  'Release steps for which a Telnyx call was started. Decides whether a release can still be undone cleanly and enforces the daily cap on executed phone-number releases. No personal data.';
COMMENT ON TABLE public.telnyx_release_automation_checks IS
  'Latest automatic-release check per business and reason. Drives fairness, the release caps and staff-email de-duplication. No personal data.';

-- ============================================================================
-- B. Tick throttle
-- ============================================================================

-- Claims one worker tick. Returns claimed=false when release is switched off
-- in the database or when another tick started too recently, so the worker
-- can be triggered as often as anyone likes.
CREATE OR REPLACE FUNCTION public.telnyx_release_automation_begin_tick(
  p_min_interval_seconds integer
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_config public.telnyx_resource_release_config%ROWTYPE;
  v_settings public.telnyx_release_automation_settings%ROWTYPE;
BEGIN
  IF p_min_interval_seconds IS NULL
     OR p_min_interval_seconds < 60
     OR p_min_interval_seconds > 86400 THEN
    RAISE EXCEPTION 'telnyx_release_automation_interval_out_of_range'
      USING ERRCODE = '22023';
  END IF;

  SELECT config.*
  INTO v_config
  FROM public.telnyx_resource_release_config AS config
  WHERE config.id = 1;

  IF NOT FOUND OR v_config.mode = 'disabled' THEN
    RETURN jsonb_build_object('claimed', false, 'reason', 'disabled');
  END IF;

  UPDATE public.telnyx_release_automation_settings AS settings
  SET last_tick_started_at = now()
  WHERE settings.id = 1
    AND (
      settings.last_tick_started_at IS NULL
      OR settings.last_tick_started_at
           <= now() - make_interval(secs => p_min_interval_seconds)
    )
  RETURNING settings.* INTO v_settings;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('claimed', false, 'reason', 'throttled');
  END IF;

  RETURN jsonb_build_object(
    'claimed', true,
    'mode', v_config.mode,
    'single_business_id', v_config.single_business_id,
    'automation_starts_at', v_settings.automation_starts_at,
    -- Daily cap on executed releases (see
    -- begin_telnyx_release_provider_call, which enforces it).
    'phone_releases_left_today', GREATEST(
      0,
      10 - (
        SELECT count(*)
        FROM public.telnyx_release_automation_provider_calls AS provider_call
        WHERE provider_call.resource_type = 'phone_number'
          AND provider_call.first_started_at > now() - interval '24 hours'
      )
    )
  );
END;
$$;

-- ============================================================================
-- C. Business-level reasons never to release automatically
-- ============================================================================

-- Returns NULL when nothing about the business itself forbids an automatic
-- release, otherwise a short code. p_in_run = false is the stricter check
-- used before a release is set up; p_in_run = true is the re-check made
-- immediately before each Telnyx call.
CREATE OR REPLACE FUNCTION public.telnyx_release_automation_blocker(
  p_business_id uuid,
  p_reason_type text,
  p_in_run boolean
) RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_config public.telnyx_resource_release_config%ROWTYPE;
  v_business public.businesses%ROWTYPE;
BEGIN
  SELECT config.*
  INTO v_config
  FROM public.telnyx_resource_release_config AS config
  WHERE config.id = 1;

  IF NOT FOUND OR v_config.mode = 'disabled' THEN
    RETURN 'release_disabled';
  END IF;

  IF v_config.mode = 'single_business'
     AND v_config.single_business_id IS DISTINCT FROM p_business_id THEN
    RETURN 'outside_single_business_test';
  END IF;

  SELECT business.*
  INTO v_business
  FROM public.businesses AS business
  WHERE business.id = p_business_id;

  IF NOT FOUND THEN
    RETURN 'business_not_found';
  END IF;

  IF v_business.id = 'aa30a10e-13c1-4c9b-b9d5-6804cf01e6cb'
     OR EXISTS (
       SELECT 1
       FROM public.telnyx_release_protections AS protection
       WHERE protection.scope = 'business_all'
         AND protection.business_id = p_business_id
     ) THEN
    RETURN 'protected_business';
  END IF;

  IF v_business.telnyx_unique_claims_released_at IS NOT NULL THEN
    RETURN 'claims_already_released';
  END IF;

  IF v_business.billing_mode IS DISTINCT FROM 'stripe'
     OR v_business.partner_id IS NOT NULL
     OR v_business.partner_plan IS NOT NULL THEN
    RETURN 'partner_managed';
  END IF;

  IF v_business.billing_pilot IS TRUE
     OR v_business.billing_comped IS TRUE
     OR v_business.billing_exempt IS TRUE THEN
    RETURN 'billing_exception';
  END IF;

  IF v_business.operations_suspended_at IS NOT NULL THEN
    RETURN 'operations_suspended';
  END IF;

  IF v_business.shared_registration_id IS NOT NULL
     OR EXISTS (
       SELECT 1
       FROM public.shared_business_registration_members AS member
       WHERE member.business_id = p_business_id
     )
     OR (
       v_business.telnyx_brand_id IS NOT NULL
       AND EXISTS (
         SELECT 1
         FROM public.shared_business_registrations AS registration
         WHERE lower(registration.telnyx_brand_id)
                 = lower(v_business.telnyx_brand_id)
       )
     ) THEN
    RETURN 'shared_registration';
  END IF;

  IF v_business.telnyx_brand_id IS NOT NULL
     AND v_business.telnyx_brand_source
           IS DISTINCT FROM 'created_by_simplassist' THEN
    RETURN 'brand_not_created_by_simplassist';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.review_sms_accounts AS account
    WHERE account.business_id = p_business_id
      AND account.state NOT IN ('draft', 'released')
  ) THEN
    RETURN 'review_texting_in_flight';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.chat_texting_upgrades AS upgrade
    WHERE upgrade.business_id = p_business_id
      AND upgrade.state NOT IN ('activated', 'abandoned')
  ) OR EXISTS (
    SELECT 1
    FROM public.review_texting_provider_upgrades AS upgrade
    WHERE upgrade.business_id = p_business_id
      AND (
        upgrade.retirement_state <> 'done'
        OR upgrade.stage <> 'review_ready'
      )
  ) THEN
    RETURN 'texting_upgrade_in_flight';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.sms_billing_operations AS operation
    WHERE operation.business_id = p_business_id
      AND operation.state IN (
        'prepared',
        'confirming',
        'pending',
        'scheduled'
      )
  ) THEN
    RETURN 'billing_change_in_flight';
  END IF;

  IF public.account_reactivation_stripe_in_progress(p_business_id) THEN
    RETURN 'reactivation_in_progress';
  END IF;

  IF p_in_run IS TRUE THEN
    RETURN NULL;
  END IF;

  IF p_reason_type = 'subscription_ended' THEN
    IF v_business.deleted_at IS NOT NULL
       OR v_business.deletion_scheduled_for IS NOT NULL THEN
      RETURN 'account_deletion_pending';
    END IF;

    IF v_business.owner_id IS NULL THEN
      RETURN 'owner_missing';
    END IF;

    IF v_business.active_telnyx_release_run_id IS NOT NULL
       OR v_business.telnyx_resource_state
            NOT IN ('provisioning', 'active') THEN
      RETURN 'release_run_exists';
    END IF;
  ELSIF p_reason_type = 'account_deletion' THEN
    IF v_business.deleted_at IS NULL THEN
      RETURN 'account_not_deleted';
    END IF;

    IF v_business.cleanup_pii_scrubbed_at IS NOT NULL THEN
      RETURN 'already_scrubbed';
    END IF;
  ELSE
    RETURN 'invalid_reason';
  END IF;

  RETURN NULL;
END;
$$;

-- ============================================================================
-- D. Candidates and the check ledger
-- ============================================================================

-- Businesses the worker should look at next, least recently checked first.
-- Read-only. Returns [] while release is switched off.
CREATE OR REPLACE FUNCTION public.telnyx_release_automation_candidates(
  p_limit integer
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_config public.telnyx_resource_release_config%ROWTYPE;
  v_settings public.telnyx_release_automation_settings%ROWTYPE;
  v_result jsonb;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 50 THEN
    RAISE EXCEPTION 'telnyx_release_automation_limit_out_of_range'
      USING ERRCODE = '22023';
  END IF;

  SELECT config.*
  INTO v_config
  FROM public.telnyx_resource_release_config AS config
  WHERE config.id = 1;

  IF NOT FOUND OR v_config.mode = 'disabled' THEN
    RETURN '[]'::jsonb;
  END IF;

  SELECT settings.*
  INTO v_settings
  FROM public.telnyx_release_automation_settings AS settings
  WHERE settings.id = 1;

  IF NOT FOUND THEN
    RETURN '[]'::jsonb;
  END IF;

  WITH subscription_candidates AS (
    SELECT
      business.id AS business_id,
      'subscription_ended'::text AS reason_type,
      subscription.stripe_subscription_id AS subject_ref,
      subscription.stripe_subscription_id,
      subscription.stripe_customer_id,
      NULL::uuid AS run_id,
      NULL::timestamptz AS triggered_at,
      NULL::timestamptz AS release_at,
      ledger.checked_at
    FROM public.subscriptions AS subscription
    JOIN public.businesses AS business
      ON business.id = subscription.business_id
    LEFT JOIN public.telnyx_release_automation_checks AS ledger
      ON ledger.business_id = business.id
     AND ledger.reason_type = 'subscription_ended'
    WHERE subscription.status = 'canceled'
      AND business.deleted_at IS NULL
      AND business.deletion_scheduled_for IS NULL
      AND business.active_telnyx_release_run_id IS NULL
      AND business.telnyx_resource_state IN ('provisioning', 'active')
      AND business.id <> 'aa30a10e-13c1-4c9b-b9d5-6804cf01e6cb'
      AND (
        v_config.mode <> 'single_business'
        OR business.id = v_config.single_business_id
      )
      AND (
        business.telnyx_campaign_id IS NOT NULL
        OR business.telnyx_messaging_profile_id IS NOT NULL
        OR business.telnyx_voice_application_id IS NOT NULL
        OR EXISTS (
          SELECT 1
          FROM public.phone_numbers AS phone
          WHERE phone.business_id = business.id
            AND phone.resource_status <> 'released'
        )
      )
      AND (
        ledger.business_id IS NULL
        OR ledger.next_check_at IS NULL
        OR ledger.next_check_at <= now()
        OR ledger.subject_ref
             IS DISTINCT FROM subscription.stripe_subscription_id
      )
  ),
  deletion_candidates AS (
    SELECT
      business.id AS business_id,
      'account_deletion'::text AS reason_type,
      run.id::text AS subject_ref,
      NULL::text AS stripe_subscription_id,
      NULL::text AS stripe_customer_id,
      run.id AS run_id,
      reason.triggered_at,
      reason.release_at,
      ledger.checked_at
    FROM public.telnyx_resource_release_reasons AS reason
    JOIN public.telnyx_resource_release_runs AS run
      ON run.id = reason.run_id
     AND run.business_id = reason.business_id
    JOIN public.businesses AS business
      ON business.id = reason.business_id
     AND business.active_telnyx_release_run_id = run.id
    LEFT JOIN public.telnyx_release_automation_checks AS ledger
      ON ledger.business_id = business.id
     AND ledger.reason_type = 'account_deletion'
    WHERE reason.reason_type = 'account_deletion'
      AND reason.status = 'active'
      AND reason.triggered_at >= v_settings.automation_starts_at
      AND reason.release_at <= now() + interval '3 days'
      AND run.status IN ('parked', 'release_pending')
      AND run.point_of_no_return_at IS NULL
      AND business.deleted_at IS NOT NULL
      AND business.cleanup_pii_scrubbed_at IS NULL
      AND business.id <> 'aa30a10e-13c1-4c9b-b9d5-6804cf01e6cb'
      AND (
        v_config.mode <> 'single_business'
        OR business.id = v_config.single_business_id
      )
      AND NOT COALESCE(
        ledger.outcome = 'prepared' AND ledger.run_id = run.id,
        false
      )
      AND (
        ledger.business_id IS NULL
        OR ledger.next_check_at IS NULL
        OR ledger.next_check_at <= now()
        OR ledger.subject_ref IS DISTINCT FROM run.id::text
      )
  ),
  picked AS (
    SELECT *
    FROM (
      SELECT * FROM subscription_candidates
      UNION ALL
      SELECT * FROM deletion_candidates
    ) AS candidate
    ORDER BY candidate.checked_at NULLS FIRST, candidate.business_id
    LIMIT p_limit
  )
  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'business_id', picked.business_id,
        'reason_type', picked.reason_type,
        'subject_ref', picked.subject_ref,
        'stripe_subscription_id', picked.stripe_subscription_id,
        'stripe_customer_id', picked.stripe_customer_id,
        'run_id', picked.run_id,
        'triggered_at', picked.triggered_at,
        'release_at', picked.release_at
      )
      ORDER BY picked.checked_at NULLS FIRST, picked.business_id
    ),
    '[]'::jsonb
  )
  INTO v_result
  FROM picked;

  RETURN v_result;
END;
$$;

-- Records why a business was not released this time and when to look again.
-- Returns true when staff should be told (first time for this outcome and
-- subject, or more than 30 days since the last email about it).
CREATE OR REPLACE FUNCTION public.telnyx_release_automation_record_check(
  p_business_id uuid,
  p_reason_type text,
  p_subject_ref text,
  p_outcome text,
  p_recheck_seconds integer,
  p_notify boolean
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_existing public.telnyx_release_automation_checks%ROWTYPE;
  v_found boolean;
  v_notify boolean;
BEGIN
  IF p_business_id IS NULL
     OR p_reason_type IS NULL
     OR p_reason_type NOT IN ('subscription_ended', 'account_deletion')
     OR p_outcome IS NULL
     OR p_outcome !~ '^[a-z0-9_]{1,96}$'
     OR p_outcome IN ('prepared', 'completed')
     OR p_recheck_seconds IS NULL
     OR p_recheck_seconds < 60
     OR p_recheck_seconds > 31536000
     OR (p_subject_ref IS NOT NULL AND length(p_subject_ref) > 128) THEN
    RAISE EXCEPTION 'telnyx_release_automation_invalid_check'
      USING ERRCODE = '22023';
  END IF;

  PERFORM 1
  FROM public.businesses AS business
  WHERE business.id = p_business_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  SELECT ledger.*
  INTO v_existing
  FROM public.telnyx_release_automation_checks AS ledger
  WHERE ledger.business_id = p_business_id
    AND ledger.reason_type = p_reason_type
  FOR UPDATE;

  v_found := FOUND;

  -- Never overwrite the record of a release that is set up and still open.
  IF v_found
     AND v_existing.outcome = 'prepared'
     AND v_existing.run_id IS NOT NULL
     AND EXISTS (
       SELECT 1
       FROM public.businesses AS business
       WHERE business.id = p_business_id
         AND business.active_telnyx_release_run_id = v_existing.run_id
     ) THEN
    RETURN false;
  END IF;

  v_notify := COALESCE(p_notify, false) AND (
    NOT v_found
    OR v_existing.notified_outcome IS DISTINCT FROM p_outcome
    OR v_existing.notified_subject_ref IS DISTINCT FROM p_subject_ref
    OR v_existing.notified_at IS NULL
    OR v_existing.notified_at < now() - interval '30 days'
  );

  INSERT INTO public.telnyx_release_automation_checks AS ledger (
    business_id,
    reason_type,
    subject_ref,
    outcome,
    run_id,
    checked_at,
    next_check_at,
    notified_outcome,
    notified_subject_ref,
    notified_at
  ) VALUES (
    p_business_id,
    p_reason_type,
    p_subject_ref,
    p_outcome,
    NULL,
    now(),
    now() + make_interval(secs => p_recheck_seconds),
    CASE WHEN v_notify THEN p_outcome ELSE NULL END,
    CASE WHEN v_notify THEN p_subject_ref ELSE NULL END,
    CASE WHEN v_notify THEN now() ELSE NULL END
  )
  ON CONFLICT (business_id, reason_type) DO UPDATE
  SET subject_ref = EXCLUDED.subject_ref,
      outcome = EXCLUDED.outcome,
      run_id = NULL,
      checked_at = EXCLUDED.checked_at,
      next_check_at = EXCLUDED.next_check_at,
      notified_outcome = CASE
        WHEN v_notify THEN EXCLUDED.outcome
        ELSE ledger.notified_outcome
      END,
      notified_subject_ref = CASE
        WHEN v_notify THEN EXCLUDED.subject_ref
        ELSE ledger.notified_subject_ref
      END,
      notified_at = CASE
        WHEN v_notify THEN EXCLUDED.checked_at
        ELSE ledger.notified_at
      END;

  RETURN v_notify;
END;
$$;

-- ============================================================================
-- E. Set a release up (attest ownership, raise or upgrade the run)
-- ============================================================================

-- The worker calls this only after it has confirmed, live, that Stripe shows
-- the subscription ended and that every listed resource carries this
-- business's own stamp at Telnyx. This function trusts none of that blindly:
-- it re-checks every database fact under the business row lock, refuses when
-- any resource is missing from the verified list, shared, protected or
-- claimed elsewhere, and rolls its own writes back unless the resulting run
-- contains nothing unverified.
--
-- p_resources: {
--   "phone_numbers": [{"phone_number_id": uuid, "provider_id": text,
--                      "e164": text}, ...],
--   "campaign_id": text | null,
--   "messaging_profile_id": text | null,
--   "voice_application_id": text | null
-- }
--
-- Hard limits enforced here, whatever the caller does: at most 5 businesses
-- and 5 phone numbers set up per rolling hour, 10 phone numbers per rolling
-- 24 hours, and never a business with more than 5 phone numbers.
CREATE OR REPLACE FUNCTION public.prepare_telnyx_release_automation(
  p_business_id uuid,
  p_reason_type text,
  p_subscription_id text,
  p_ended_at timestamptz,
  p_resources jsonb,
  p_actor text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_settings public.telnyx_release_automation_settings%ROWTYPE;
  v_config public.telnyx_resource_release_config%ROWTYPE;
  v_business public.businesses%ROWTYPE;
  v_reason public.telnyx_resource_release_reasons%ROWTYPE;
  v_run_id uuid;
  v_run_status text;
  v_outcome text;
  v_subject_ref text;
  v_campaign_id text;
  v_profile_id text;
  v_voice_id text;
  v_profile_protected boolean := false;
  v_voice_protected boolean := false;
  v_listed_count integer;
  v_distinct_count integer;
  v_matched_count integer;
  v_resource_id uuid;
  v_resource_ids uuid[] := '{}'::uuid[];
  v_already_releasable uuid[] := '{}'::uuid[];
  v_attested_ids uuid[] := '{}'::uuid[];
  v_phone record;
  v_unsafe_count integer;
  v_releasable_count integer;
  v_hour_businesses integer;
  v_hour_phones integer;
  v_day_phones integer;
BEGIN
  IF p_business_id IS NULL
     OR p_reason_type IS NULL
     OR p_reason_type NOT IN ('subscription_ended', 'account_deletion')
     OR p_actor IS NULL
     OR btrim(p_actor) = ''
     OR length(p_actor) > 128
     OR p_resources IS NULL
     OR jsonb_typeof(p_resources) <> 'object'
     OR jsonb_typeof(p_resources -> 'phone_numbers')
          IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'telnyx_release_automation_invalid_request'
      USING ERRCODE = '22023';
  END IF;

  IF p_reason_type = 'subscription_ended'
     AND (
       p_subscription_id IS NULL
       OR btrim(p_subscription_id) = ''
       OR p_ended_at IS NULL
     ) THEN
    RAISE EXCEPTION 'telnyx_release_automation_invalid_request'
      USING ERRCODE = '22023';
  END IF;

  SELECT business.*
  INTO v_business
  FROM public.businesses AS business
  WHERE business.id = p_business_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'prepared', false,
      'outcome', 'business_not_found'
    );
  END IF;

  SELECT config.*
  INTO v_config
  FROM public.telnyx_resource_release_config AS config
  WHERE config.id = 1;

  SELECT settings.*
  INTO v_settings
  FROM public.telnyx_release_automation_settings AS settings
  WHERE settings.id = 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'prepared', false,
      'outcome', 'release_disabled'
    );
  END IF;

  v_outcome := public.telnyx_release_automation_blocker(
    p_business_id,
    p_reason_type,
    false
  );

  -- --------------------------------------------------------------------------
  -- Timing: the wait must have fully elapsed, and the trigger must be newer
  -- than the automation cut-off.
  -- --------------------------------------------------------------------------
  IF v_outcome IS NULL AND p_reason_type = 'subscription_ended' THEN
    v_subject_ref := p_subscription_id;

    IF NOT EXISTS (
      SELECT 1
      FROM public.subscriptions AS subscription
      WHERE subscription.business_id = p_business_id
        AND subscription.status = 'canceled'
        AND subscription.stripe_subscription_id = p_subscription_id
    ) THEN
      v_outcome := 'subscription_not_ended';
    ELSIF p_ended_at > now() THEN
      v_outcome := 'subscription_not_ended';
    ELSIF p_ended_at < v_settings.automation_starts_at THEN
      v_outcome := 'ended_before_automation';
    ELSIF p_ended_at + interval '30 days' > now() THEN
      v_outcome := 'waiting_period_not_elapsed';
    END IF;
  ELSIF v_outcome IS NULL THEN
    SELECT reason.*
    INTO v_reason
    FROM public.telnyx_resource_release_reasons AS reason
    JOIN public.telnyx_resource_release_runs AS run
      ON run.id = reason.run_id
     AND run.business_id = reason.business_id
    WHERE reason.business_id = p_business_id
      AND reason.reason_type = 'account_deletion'
      AND reason.status = 'active'
      AND run.id = v_business.active_telnyx_release_run_id
      AND run.status IN ('parked', 'release_pending')
      AND run.point_of_no_return_at IS NULL
    ORDER BY reason.created_at, reason.id::text
    LIMIT 1
    FOR UPDATE OF reason, run;

    IF NOT FOUND THEN
      v_outcome := 'deletion_run_not_ready';
    ELSE
      v_run_id := v_reason.run_id;
      v_subject_ref := v_run_id::text;

      IF EXISTS (
        SELECT 1
        FROM public.telnyx_resource_release_reasons AS other_reason
        WHERE other_reason.run_id = v_run_id
          AND other_reason.status = 'active'
          AND other_reason.id <> v_reason.id
      ) THEN
        v_outcome := 'mixed_release_reasons';
      ELSIF v_reason.triggered_at < v_settings.automation_starts_at THEN
        v_outcome := 'deleted_before_automation';
      ELSIF v_reason.release_at > now() + interval '3 days' THEN
        v_outcome := 'waiting_period_not_elapsed';
      END IF;
    END IF;
  END IF;

  -- --------------------------------------------------------------------------
  -- Resources: the verified list must be exactly what the business holds.
  -- --------------------------------------------------------------------------
  IF v_outcome IS NULL THEN
    v_campaign_id := NULLIF(btrim(p_resources ->> 'campaign_id'), '');
    v_profile_id :=
      NULLIF(btrim(p_resources ->> 'messaging_profile_id'), '');
    v_voice_id :=
      NULLIF(btrim(p_resources ->> 'voice_application_id'), '');

    SELECT
      count(*),
      count(DISTINCT listed.phone_number_id)
    INTO v_listed_count, v_distinct_count
    FROM jsonb_to_recordset(p_resources -> 'phone_numbers')
      AS listed(phone_number_id uuid, provider_id text, e164 text);

    SELECT count(*)
    INTO v_matched_count
    FROM jsonb_to_recordset(p_resources -> 'phone_numbers')
      AS listed(phone_number_id uuid, provider_id text, e164 text)
    JOIN public.phone_numbers AS phone
      ON phone.id = listed.phone_number_id
     AND phone.business_id = p_business_id
     AND phone.phone_number = listed.e164
     AND phone.telnyx_phone_number_id = listed.provider_id
    WHERE listed.provider_id ~ '^[0-9]+$'
      AND listed.e164 ~ '^\+[1-9][0-9]{7,14}$'
      AND phone.is_active IS TRUE
      AND phone.released_at IS NULL
      AND (
        (
          p_reason_type = 'subscription_ended'
          AND phone.resource_status = 'active'
        )
        OR (
          p_reason_type = 'account_deletion'
          AND phone.resource_status IN ('active', 'parked')
        )
      )
      AND (
        phone.telnyx_campaign_assignment_campaign_id IS NULL
        OR phone.telnyx_campaign_assignment_status = 'unassigned'
        OR phone.telnyx_campaign_assignment_campaign_id
             = v_business.telnyx_campaign_id
      );

    IF v_listed_count > 5 THEN
      v_outcome := 'too_many_phone_numbers';
    ELSIF v_listed_count <> v_distinct_count
          OR v_listed_count <> v_matched_count THEN
      v_outcome := 'phone_number_mismatch';
    ELSIF EXISTS (
      -- A phone row that was not verified must already be fully released.
      SELECT 1
      FROM public.phone_numbers AS phone
      WHERE phone.business_id = p_business_id
        AND NOT EXISTS (
          SELECT 1
          FROM jsonb_to_recordset(p_resources -> 'phone_numbers')
            AS listed(phone_number_id uuid, provider_id text, e164 text)
          WHERE listed.phone_number_id = phone.id
        )
        AND (
          phone.resource_status <> 'released'
          OR phone.telnyx_phone_number_id IS NOT NULL
          OR NOT EXISTS (
            SELECT 1
            FROM public.telnyx_managed_resources AS resource
            WHERE resource.resource_type = 'phone_number'
              AND resource.business_id = p_business_id
              AND resource.phone_number_id = phone.id
          )
          OR EXISTS (
            SELECT 1
            FROM public.telnyx_managed_resources AS resource
            WHERE resource.resource_type = 'phone_number'
              AND resource.business_id = p_business_id
              AND resource.phone_number_id = phone.id
              AND resource.ownership_state <> 'released'
          )
        )
    ) THEN
      v_outcome := 'unverified_phone_number';
    END IF;
  END IF;

  IF v_outcome IS NULL THEN
    IF v_business.telnyx_campaign_id IS NULL THEN
      IF v_campaign_id IS NOT NULL THEN
        v_outcome := 'campaign_mismatch';
      END IF;
    ELSIF v_business.telnyx_campaign_id
            <> upper(btrim(v_business.telnyx_campaign_id))
          OR v_campaign_id IS DISTINCT FROM v_business.telnyx_campaign_id
          THEN
      v_outcome := 'campaign_mismatch';
    END IF;
  END IF;

  IF v_outcome IS NULL
     AND v_business.telnyx_messaging_profile_id IS NOT NULL THEN
    v_profile_protected :=
      lower(btrim(v_business.telnyx_messaging_profile_id))
        = lower(btrim(COALESCE(
            v_config.expected_shared_messaging_profile_id,
            ''
          )))
      OR public.telnyx_release_protection_id(
           p_business_id,
           'messaging_profile',
           v_business.telnyx_messaging_profile_id,
           NULL,
           NULL,
           NULL
         ) IS NOT NULL;
  END IF;

  IF v_outcome IS NULL THEN
    IF v_business.telnyx_messaging_profile_id IS NULL
       OR v_profile_protected THEN
      -- A shared or protected profile is kept, never listed for release.
      IF v_profile_id IS NOT NULL THEN
        v_outcome := 'messaging_profile_mismatch';
      END IF;
    ELSIF v_business.telnyx_messaging_profile_id
            <> lower(btrim(v_business.telnyx_messaging_profile_id))
          OR v_profile_id
               IS DISTINCT FROM v_business.telnyx_messaging_profile_id
          THEN
      v_outcome := 'messaging_profile_mismatch';
    END IF;
  END IF;

  IF v_outcome IS NULL
     AND v_business.telnyx_voice_application_id IS NOT NULL THEN
    v_voice_protected :=
      btrim(v_business.telnyx_voice_application_id)
        = btrim(COALESCE(
            v_config.expected_shared_voice_application_id,
            ''
          ))
      OR public.telnyx_release_protection_id(
           p_business_id,
           'voice_application',
           v_business.telnyx_voice_application_id,
           NULL,
           NULL,
           NULL
         ) IS NOT NULL;
  END IF;

  IF v_outcome IS NULL THEN
    IF v_business.telnyx_voice_application_id IS NULL
       OR v_voice_protected THEN
      IF v_voice_id IS NOT NULL THEN
        v_outcome := 'voice_application_mismatch';
      END IF;
    ELSIF v_business.telnyx_voice_application_id !~ '^[0-9]+$'
          OR v_voice_id
               IS DISTINCT FROM v_business.telnyx_voice_application_id
          THEN
      v_outcome := 'voice_application_mismatch';
    END IF;
  END IF;

  IF v_outcome IS NULL
     AND v_listed_count = 0
     AND v_campaign_id IS NULL
     AND v_profile_id IS NULL
     AND v_voice_id IS NULL THEN
    v_outcome := 'nothing_to_release';
  END IF;

  -- --------------------------------------------------------------------------
  -- Nothing else may use, protect or claim any listed resource.
  -- --------------------------------------------------------------------------
  IF v_outcome IS NULL AND (
    upper(COALESCE(v_campaign_id, '')) = 'CYLIGTZ'
    OR (
      v_campaign_id IS NOT NULL
      AND public.telnyx_release_protection_id(
            p_business_id,
            'campaign',
            v_campaign_id,
            NULL,
            v_campaign_id,
            NULL
          ) IS NOT NULL
    )
    OR EXISTS (
      SELECT 1
      FROM jsonb_to_recordset(p_resources -> 'phone_numbers')
        AS listed(phone_number_id uuid, provider_id text, e164 text)
      WHERE listed.e164 = '+15742133931'
         OR public.telnyx_release_protection_id(
              p_business_id,
              'phone_number',
              listed.provider_id,
              listed.e164,
              NULL,
              NULL
            ) IS NOT NULL
    )
  ) THEN
    v_outcome := 'protected_resource';
  END IF;

  IF v_outcome IS NULL AND (
    EXISTS (
      SELECT 1
      FROM public.businesses AS other
      WHERE other.id <> p_business_id
        AND (
          (
            v_campaign_id IS NOT NULL
            AND upper(btrim(other.telnyx_campaign_id)) = v_campaign_id
          )
          OR (
            v_profile_id IS NOT NULL
            AND lower(btrim(other.telnyx_messaging_profile_id))
                  = v_profile_id
          )
          OR (
            v_voice_id IS NOT NULL
            AND btrim(other.telnyx_voice_application_id) = v_voice_id
          )
        )
    )
    OR EXISTS (
      SELECT 1
      FROM public.phone_numbers AS other
      JOIN jsonb_to_recordset(p_resources -> 'phone_numbers')
        AS listed(phone_number_id uuid, provider_id text, e164 text)
        ON other.telnyx_phone_number_id = listed.provider_id
        OR other.phone_number = listed.e164
      WHERE other.id <> listed.phone_number_id
    )
    OR (
      v_campaign_id IS NOT NULL
      AND EXISTS (
        SELECT 1
        FROM public.phone_numbers AS other
        WHERE other.business_id <> p_business_id
          AND upper(btrim(other.telnyx_campaign_assignment_campaign_id))
                = v_campaign_id
      )
    )
    OR EXISTS (
      SELECT 1
      FROM public.telnyx_managed_resources AS resource
      WHERE resource.business_id <> p_business_id
        AND resource.local_claim_active IS TRUE
        AND resource.ownership_state <> 'released'
        AND (
          (
            resource.provider_id IS NOT NULL
            AND (
              lower(resource.provider_id) = lower(v_campaign_id)
              OR lower(resource.provider_id) = lower(v_profile_id)
              OR lower(resource.provider_id) = lower(v_voice_id)
              OR EXISTS (
                SELECT 1
                FROM jsonb_to_recordset(p_resources -> 'phone_numbers')
                  AS listed(
                    phone_number_id uuid,
                    provider_id text,
                    e164 text
                  )
                WHERE resource.resource_type = 'phone_number'
                  AND listed.provider_id = resource.provider_id
              )
            )
          )
          OR (
            resource.canonical_e164 IS NOT NULL
            AND EXISTS (
              SELECT 1
              FROM jsonb_to_recordset(p_resources -> 'phone_numbers')
                AS listed(
                  phone_number_id uuid,
                  provider_id text,
                  e164 text
                )
              WHERE listed.e164 = resource.canonical_e164
            )
          )
        )
    )
    OR EXISTS (
      SELECT 1
      FROM public.owner_booking_alert_control AS control
      WHERE (
          v_profile_id IS NOT NULL
          AND lower(btrim(control.messaging_profile_id)) = v_profile_id
        )
        OR EXISTS (
          SELECT 1
          FROM jsonb_to_recordset(p_resources -> 'phone_numbers')
            AS listed(phone_number_id uuid, provider_id text, e164 text)
          WHERE listed.e164 = control.sender
        )
    )
    OR (
      v_campaign_id IS NOT NULL
      AND EXISTS (
        SELECT 1
        FROM public.shared_brand_campaign_reservations AS reservation
        WHERE upper(btrim(reservation.provider_campaign_id))
                = v_campaign_id
      )
    )
  ) THEN
    v_outcome := 'resource_used_elsewhere';
  END IF;

  -- --------------------------------------------------------------------------
  -- Hard caps.
  -- --------------------------------------------------------------------------
  IF v_outcome IS NULL THEN
    SELECT
      count(*) FILTER (
        WHERE ledger.prepared_at > now() - interval '1 hour'
      ),
      COALESCE(sum(ledger.prepared_phone_count) FILTER (
        WHERE ledger.prepared_at > now() - interval '1 hour'
      ), 0),
      COALESCE(sum(ledger.prepared_phone_count), 0)
    INTO v_hour_businesses, v_hour_phones, v_day_phones
    FROM public.telnyx_release_automation_checks AS ledger
    WHERE ledger.prepared_at > now() - interval '24 hours'
      AND NOT (
        ledger.business_id = p_business_id
        AND ledger.reason_type = p_reason_type
      );

    IF v_hour_businesses >= 5
       OR v_hour_phones + v_listed_count > 5
       OR v_day_phones + v_listed_count > 10 THEN
      -- Not recorded: the same business is simply tried again later.
      RETURN jsonb_build_object(
        'prepared', false,
        'outcome', 'cap_reached'
      );
    END IF;
  END IF;

  IF v_outcome IS NOT NULL THEN
    RETURN jsonb_build_object('prepared', false, 'outcome', v_outcome);
  END IF;

  -- --------------------------------------------------------------------------
  -- Attest the verified resources and raise or upgrade the run. Everything
  -- in this block is undone unless the run ends up with nothing unverified.
  -- --------------------------------------------------------------------------
  -- Rows someone else already marked releasable are not this release's to
  -- put back if it is undone, and keep who marked them and when.
  SELECT COALESCE(array_agg(resource.id), '{}'::uuid[])
  INTO v_already_releasable
  FROM public.telnyx_managed_resources AS resource
  WHERE resource.business_id = p_business_id
    AND resource.ownership_state = 'managed_releaseable';

  BEGIN
    FOR v_phone IN
      SELECT listed.phone_number_id, listed.provider_id, listed.e164
      FROM jsonb_to_recordset(p_resources -> 'phone_numbers')
        AS listed(phone_number_id uuid, provider_id text, e164 text)
      ORDER BY listed.phone_number_id
    LOOP
      SELECT resource.id
      INTO v_resource_id
      FROM public.telnyx_managed_resources AS resource
      WHERE resource.business_id = p_business_id
        AND resource.resource_type = 'phone_number'
        AND resource.phone_number_id = v_phone.phone_number_id
        AND resource.ownership_state <> 'released'
        AND resource.local_claim_active IS TRUE
      ORDER BY resource.created_at, resource.id::text
      LIMIT 1
      FOR UPDATE;

      IF FOUND THEN
        UPDATE public.telnyx_managed_resources
        SET provider_id = v_phone.provider_id,
            canonical_e164 = v_phone.e164,
            provider_origin = CASE
              WHEN ownership_state = 'managed_releaseable' THEN provider_origin
              ELSE 'created_by_simplassist'
            END,
            ownership_state = 'managed_releaseable',
            verified_by = CASE
              WHEN ownership_state = 'managed_releaseable' THEN verified_by
              ELSE p_actor
            END,
            verified_at = CASE
              WHEN ownership_state = 'managed_releaseable' THEN verified_at
              ELSE now()
            END,
            updated_at = now()
        WHERE id = v_resource_id;
      ELSE
        INSERT INTO public.telnyx_managed_resources (
          business_id,
          phone_number_id,
          resource_type,
          provider_id,
          canonical_e164,
          provider_origin,
          ownership_state,
          verified_by,
          verified_at
        ) VALUES (
          p_business_id,
          v_phone.phone_number_id,
          'phone_number',
          v_phone.provider_id,
          v_phone.e164,
          'created_by_simplassist',
          'managed_releaseable',
          p_actor,
          now()
        )
        RETURNING id INTO v_resource_id;
      END IF;

      v_resource_ids := v_resource_ids || v_resource_id;
    END LOOP;

    IF v_campaign_id IS NOT NULL THEN
      SELECT resource.id
      INTO v_resource_id
      FROM public.telnyx_managed_resources AS resource
      WHERE resource.business_id = p_business_id
        AND resource.resource_type = 'campaign'
        AND lower(resource.provider_id) = lower(v_campaign_id)
        AND resource.ownership_state <> 'released'
        AND resource.local_claim_active IS TRUE
      ORDER BY resource.created_at, resource.id::text
      LIMIT 1
      FOR UPDATE;

      IF FOUND THEN
        UPDATE public.telnyx_managed_resources
        SET provider_id = v_campaign_id,
            public_tcr_id = v_campaign_id,
            provider_origin = CASE
              WHEN ownership_state = 'managed_releaseable' THEN provider_origin
              ELSE 'created_by_simplassist'
            END,
            ownership_state = 'managed_releaseable',
            verified_by = CASE
              WHEN ownership_state = 'managed_releaseable' THEN verified_by
              ELSE p_actor
            END,
            verified_at = CASE
              WHEN ownership_state = 'managed_releaseable' THEN verified_at
              ELSE now()
            END,
            updated_at = now()
        WHERE id = v_resource_id;
      ELSE
        INSERT INTO public.telnyx_managed_resources (
          business_id,
          resource_type,
          provider_id,
          public_tcr_id,
          provider_origin,
          ownership_state,
          verified_by,
          verified_at
        ) VALUES (
          p_business_id,
          'campaign',
          v_campaign_id,
          v_campaign_id,
          'created_by_simplassist',
          'managed_releaseable',
          p_actor,
          now()
        )
        RETURNING id INTO v_resource_id;
      END IF;

      v_resource_ids := v_resource_ids || v_resource_id;
    END IF;

    IF v_profile_id IS NOT NULL THEN
      SELECT resource.id
      INTO v_resource_id
      FROM public.telnyx_managed_resources AS resource
      WHERE resource.business_id = p_business_id
        AND resource.resource_type = 'messaging_profile'
        AND lower(resource.provider_id) = v_profile_id
        AND resource.ownership_state <> 'released'
        AND resource.local_claim_active IS TRUE
      ORDER BY resource.created_at, resource.id::text
      LIMIT 1
      FOR UPDATE;

      IF FOUND THEN
        UPDATE public.telnyx_managed_resources
        SET provider_id = v_profile_id,
            provider_origin = CASE
              WHEN ownership_state = 'managed_releaseable' THEN provider_origin
              ELSE 'created_by_simplassist'
            END,
            ownership_state = 'managed_releaseable',
            verified_by = CASE
              WHEN ownership_state = 'managed_releaseable' THEN verified_by
              ELSE p_actor
            END,
            verified_at = CASE
              WHEN ownership_state = 'managed_releaseable' THEN verified_at
              ELSE now()
            END,
            updated_at = now()
        WHERE id = v_resource_id;
      ELSE
        INSERT INTO public.telnyx_managed_resources (
          business_id,
          resource_type,
          provider_id,
          provider_origin,
          ownership_state,
          verified_by,
          verified_at
        ) VALUES (
          p_business_id,
          'messaging_profile',
          v_profile_id,
          'created_by_simplassist',
          'managed_releaseable',
          p_actor,
          now()
        )
        RETURNING id INTO v_resource_id;
      END IF;

      v_resource_ids := v_resource_ids || v_resource_id;
    END IF;

    IF v_voice_id IS NOT NULL THEN
      SELECT resource.id
      INTO v_resource_id
      FROM public.telnyx_managed_resources AS resource
      WHERE resource.business_id = p_business_id
        AND resource.resource_type = 'voice_application'
        AND resource.provider_id = v_voice_id
        AND resource.ownership_state <> 'released'
        AND resource.local_claim_active IS TRUE
      ORDER BY resource.created_at, resource.id::text
      LIMIT 1
      FOR UPDATE;

      IF FOUND THEN
        UPDATE public.telnyx_managed_resources
        SET provider_origin = CASE
              WHEN ownership_state = 'managed_releaseable' THEN provider_origin
              ELSE 'created_by_simplassist'
            END,
            ownership_state = 'managed_releaseable',
            verified_by = CASE
              WHEN ownership_state = 'managed_releaseable' THEN verified_by
              ELSE p_actor
            END,
            verified_at = CASE
              WHEN ownership_state = 'managed_releaseable' THEN verified_at
              ELSE now()
            END,
            updated_at = now()
        WHERE id = v_resource_id;
      ELSE
        INSERT INTO public.telnyx_managed_resources (
          business_id,
          resource_type,
          provider_id,
          provider_origin,
          ownership_state,
          verified_by,
          verified_at
        ) VALUES (
          p_business_id,
          'voice_application',
          v_voice_id,
          'created_by_simplassist',
          'managed_releaseable',
          p_actor,
          now()
        )
        RETURNING id INTO v_resource_id;
      END IF;

      v_resource_ids := v_resource_ids || v_resource_id;
    END IF;

    IF p_reason_type = 'subscription_ended' THEN
      v_run_id := public.ensure_telnyx_release_reason(
        p_business_id,
        'subscription_ended',
        p_ended_at,
        p_ended_at + interval '30 days',
        p_subscription_id,
        NULL,
        p_actor
      );
    ELSE
      -- Adds actions for any registry row created above, then upgrades the
      -- held actions of exactly the resources verified in this call.
      PERFORM public.snapshot_telnyx_release_actions(
        v_run_id,
        p_business_id
      );

      UPDATE public.telnyx_resource_release_actions AS action
      SET classification = 'managed_releaseable',
          desired_action = CASE action.resource_type
            WHEN 'phone_number_assignment' THEN 'unassign'
            WHEN 'phone_number' THEN 'release'
            WHEN 'campaign' THEN 'deactivate'
            ELSE 'delete'
          END,
          state = 'pending',
          provider_id = resource.provider_id,
          canonical_e164 = resource.canonical_e164,
          public_tcr_id = CASE
            WHEN action.resource_type = 'phone_number_assignment'
              THEN action.public_tcr_id
            ELSE resource.public_tcr_id
          END,
          support_required_at = NULL,
          last_error_code = NULL,
          last_error_message = NULL,
          updated_at = now()
      FROM public.telnyx_managed_resources AS resource
      WHERE action.run_id = v_run_id
        AND action.business_id = p_business_id
        AND action.managed_resource_id = resource.id
        AND resource.business_id = p_business_id
        AND resource.id = ANY (v_resource_ids)
        AND action.classification = 'unverified_hold'
        AND action.state = 'held'
        AND action.resource_type IN (
          'phone_number_assignment',
          'phone_number',
          'campaign',
          'messaging_profile',
          'voice_application'
        );

      PERFORM public.refresh_telnyx_release_run(v_run_id);
    END IF;

    SELECT
      count(*) FILTER (
        WHERE action.classification = 'unverified_hold'
           OR action.state IN ('held', 'blocked')
      ),
      count(*) FILTER (
        WHERE action.classification = 'managed_releaseable'
          AND action.state = 'pending'
      )
    INTO v_unsafe_count, v_releasable_count
    FROM public.telnyx_resource_release_actions AS action
    WHERE action.run_id = v_run_id;

    SELECT run.status
    INTO v_run_status
    FROM public.telnyx_resource_release_runs AS run
    WHERE run.id = v_run_id
      AND run.business_id = p_business_id;

    IF v_run_id IS NULL
       OR v_run_status IS NULL
       OR v_unsafe_count > 0
       OR v_releasable_count = 0
       OR (
         p_reason_type = 'subscription_ended'
         AND v_run_status <> 'release_pending'
       )
       OR (
         p_reason_type = 'account_deletion'
         AND v_run_status NOT IN ('parked', 'release_pending')
       ) THEN
      RAISE EXCEPTION 'telnyx_release_automation_unsafe_run'
        USING ERRCODE = 'TRA01';
    END IF;

    INSERT INTO public.telnyx_resource_release_events (
      run_id,
      business_id,
      event_type,
      new_state,
      reason_code,
      actor
    ) VALUES (
      v_run_id,
      p_business_id,
      'automation_release_prepared',
      v_run_status,
      p_reason_type,
      p_actor
    );
  EXCEPTION
    WHEN SQLSTATE 'TRA01' THEN
      v_outcome := 'unverified_resources_remain';
    WHEN unique_violation THEN
      v_outcome := 'resource_claimed_elsewhere';
  END;

  IF v_outcome IS NOT NULL THEN
    RETURN jsonb_build_object('prepared', false, 'outcome', v_outcome);
  END IF;

  SELECT COALESCE(array_agg(DISTINCT attested.id), '{}'::uuid[])
  INTO v_attested_ids
  FROM unnest(v_resource_ids) AS attested(id)
  WHERE NOT (attested.id = ANY (v_already_releasable));

  INSERT INTO public.telnyx_release_automation_checks AS ledger (
    business_id,
    reason_type,
    subject_ref,
    outcome,
    run_id,
    checked_at,
    next_check_at,
    prepared_at,
    prepared_phone_count,
    attested_resource_ids
  ) VALUES (
    p_business_id,
    p_reason_type,
    v_subject_ref,
    'prepared',
    v_run_id,
    now(),
    NULL,
    now(),
    v_listed_count,
    v_attested_ids
  )
  ON CONFLICT (business_id, reason_type) DO UPDATE
  SET subject_ref = EXCLUDED.subject_ref,
      outcome = 'prepared',
      run_id = EXCLUDED.run_id,
      checked_at = EXCLUDED.checked_at,
      next_check_at = NULL,
      prepared_at = EXCLUDED.prepared_at,
      prepared_phone_count = EXCLUDED.prepared_phone_count,
      attested_resource_ids = EXCLUDED.attested_resource_ids;

  RETURN jsonb_build_object(
    'prepared', true,
    'outcome', 'prepared',
    'run_id', v_run_id
  );
END;
$$;

-- ============================================================================
-- F. Re-check immediately before each Telnyx call
-- ============================================================================

-- NULL means "still fine to release"; anything else is a reason to stop.
-- This is in addition to, not instead of, authorize_telnyx_remote_mutation.
CREATE OR REPLACE FUNCTION public.recheck_telnyx_release_automation(
  p_business_id uuid,
  p_run_id uuid
) RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_business public.businesses%ROWTYPE;
  v_blocker text;
  v_has_subscription_reason boolean;
  v_has_deletion_reason boolean;
  v_due boolean;
BEGIN
  IF p_business_id IS NULL OR p_run_id IS NULL THEN
    RETURN 'invalid_request';
  END IF;

  v_blocker := public.telnyx_release_automation_blocker(
    p_business_id,
    NULL,
    true
  );

  IF v_blocker IS NOT NULL THEN
    RETURN v_blocker;
  END IF;

  SELECT business.*
  INTO v_business
  FROM public.businesses AS business
  WHERE business.id = p_business_id;

  IF NOT FOUND
     OR v_business.active_telnyx_release_run_id
          IS DISTINCT FROM p_run_id THEN
    RETURN 'not_active_run';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.telnyx_release_automation_checks AS ledger
    WHERE ledger.business_id = p_business_id
      AND ledger.run_id = p_run_id
      AND ledger.outcome = 'prepared'
  ) THEN
    RETURN 'run_not_prepared_by_automation';
  END IF;

  SELECT
    COALESCE(bool_or(reason.reason_type = 'subscription_ended'), false),
    COALESCE(bool_or(reason.reason_type = 'account_deletion'), false),
    COALESCE(bool_or(reason.release_at <= now()), false)
  INTO v_has_subscription_reason, v_has_deletion_reason, v_due
  FROM public.telnyx_resource_release_reasons AS reason
  WHERE reason.run_id = p_run_id
    AND reason.business_id = p_business_id
    AND reason.status = 'active';

  IF NOT v_due THEN
    RETURN 'waiting_period_not_elapsed';
  END IF;

  -- Someone is at the checkout for this business right now.
  IF EXISTS (
    SELECT 1
    FROM public.telnyx_resource_release_runs AS run
    WHERE run.id = p_run_id
      AND run.business_id = p_business_id
      AND run.checkout_reservation_token IS NOT NULL
      AND run.checkout_reservation_expires_at > now()
  ) THEN
    RETURN 'checkout_in_progress';
  END IF;

  IF v_has_deletion_reason AND v_business.deleted_at IS NULL THEN
    RETURN 'account_restored';
  END IF;

  -- A deleted account's number is released only once its billing is closed:
  -- no saved subscription that is not ended, and no Stripe step of the
  -- deletion still open (the paused subscription is cancelled, with proof,
  -- by the nightly cleanup right after the scrub). Until then the release
  -- waits; it never goes ahead on a deleted account that could still be
  -- billed.
  IF v_has_deletion_reason AND (
    EXISTS (
      SELECT 1
      FROM public.subscriptions AS subscription
      WHERE subscription.business_id = p_business_id
        AND subscription.status IS DISTINCT FROM 'canceled'
    )
    OR EXISTS (
      SELECT 1
      FROM public.account_deletion_stripe_actions AS stripe_action
      WHERE stripe_action.business_id = p_business_id
        AND NOT (
          stripe_action.desired_action = 'cancel'
          AND stripe_action.status = 'applied'
          AND stripe_action.applied_action = 'cancel'
        )
    )
  ) THEN
    RETURN 'deletion_billing_not_closed';
  END IF;

  IF NOT v_has_deletion_reason AND v_business.deleted_at IS NOT NULL THEN
    RETURN 'account_deletion_pending';
  END IF;

  IF v_has_subscription_reason AND NOT EXISTS (
    SELECT 1
    FROM public.telnyx_resource_release_reasons AS reason
    JOIN public.subscriptions AS subscription
      ON subscription.business_id = reason.business_id
     AND subscription.stripe_subscription_id
           = reason.source_subscription_id
    WHERE reason.run_id = p_run_id
      AND reason.business_id = p_business_id
      AND reason.reason_type = 'subscription_ended'
      AND reason.status = 'active'
      AND reason.release_at <= now()
      AND subscription.status = 'canceled'
  ) THEN
    RETURN 'subscription_active_again';
  END IF;

  RETURN NULL;
END;
$$;


-- The last check, made immediately before a step is sent to Telnyx, after
-- the worker's own Stripe and Telnyx reads. One transaction, under the
-- business row lock:
--   * the caller still holds the step's reservation;
--   * the release-time re-check above still passes;
--   * the daily cap on executed phone-number releases (10 per rolling 24
--     hours) is not used up;
--   * and only then the call is recorded in
--     telnyx_release_automation_provider_calls.
-- The authorization gate (section K) refuses any step of an automatic
-- release that has not been recorded here with the same reservation, and
-- repeats the re-check under the same lock, so nothing reaches Telnyx on a
-- stale answer.
--
-- Returns {"go": true, "provider_attempts": n} or {"go": false,
-- "reason": code}.
CREATE OR REPLACE FUNCTION public.begin_telnyx_release_provider_call(
  p_business_id uuid,
  p_run_id uuid,
  p_action_id uuid,
  p_lease_token uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_action public.telnyx_resource_release_actions%ROWTYPE;
  v_reason text;
  v_count integer;
BEGIN
  IF p_business_id IS NULL
     OR p_run_id IS NULL
     OR p_action_id IS NULL
     OR p_lease_token IS NULL THEN
    RAISE EXCEPTION 'telnyx_release_automation_invalid_request'
      USING ERRCODE = '22023';
  END IF;

  PERFORM 1
  FROM public.businesses AS business
  WHERE business.id = p_business_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('go', false, 'reason', 'business_not_found');
  END IF;

  SELECT action.*
  INTO v_action
  FROM public.telnyx_resource_release_actions AS action
  WHERE action.id = p_action_id
    AND action.run_id = p_run_id
    AND action.business_id = p_business_id
  FOR UPDATE;

  IF NOT FOUND
     OR v_action.state <> 'leased'
     OR v_action.lease_token IS DISTINCT FROM p_lease_token
     OR v_action.lease_expires_at <= now()
     OR v_action.classification <> 'managed_releaseable' THEN
    RETURN jsonb_build_object('go', false, 'reason', 'lease_lost');
  END IF;

  v_reason := public.recheck_telnyx_release_automation(
    p_business_id,
    p_run_id
  );

  IF v_reason IS NOT NULL THEN
    RETURN jsonb_build_object('go', false, 'reason', v_reason);
  END IF;

  IF v_action.resource_type = 'phone_number' AND (
    SELECT count(*)
    FROM public.telnyx_release_automation_provider_calls AS provider_call
    WHERE provider_call.resource_type = 'phone_number'
      AND provider_call.first_started_at > now() - interval '24 hours'
      AND provider_call.action_id <> p_action_id
  ) >= 10 THEN
    RETURN jsonb_build_object(
      'go', false,
      'reason', 'daily_release_cap_reached'
    );
  END IF;

  INSERT INTO public.telnyx_release_automation_provider_calls AS provider_call (
    action_id,
    run_id,
    business_id,
    resource_type,
    lease_token
  ) VALUES (
    p_action_id,
    p_run_id,
    p_business_id,
    v_action.resource_type,
    p_lease_token
  )
  ON CONFLICT (action_id) DO UPDATE
  SET lease_token = EXCLUDED.lease_token,
      call_count = provider_call.call_count + 1,
      last_started_at = now()
  RETURNING provider_call.call_count INTO v_count;

  RETURN jsonb_build_object('go', true, 'provider_attempts', v_count);
END;
$$;

-- Takes back the record of a call that was refused by the authorization
-- gate, so nothing was sent to Telnyx. Only the holder of the same
-- reservation can do this, and only for its own latest record.
CREATE OR REPLACE FUNCTION public.revoke_telnyx_release_provider_call(
  p_action_id uuid,
  p_lease_token uuid
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_call public.telnyx_release_automation_provider_calls%ROWTYPE;
BEGIN
  IF p_action_id IS NULL OR p_lease_token IS NULL THEN
    RAISE EXCEPTION 'telnyx_release_automation_invalid_request'
      USING ERRCODE = '22023';
  END IF;

  SELECT provider_call.*
  INTO v_call
  FROM public.telnyx_release_automation_provider_calls AS provider_call
  WHERE provider_call.action_id = p_action_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  PERFORM 1
  FROM public.businesses AS business
  WHERE business.id = v_call.business_id
  FOR UPDATE;

  SELECT provider_call.*
  INTO v_call
  FROM public.telnyx_release_automation_provider_calls AS provider_call
  WHERE provider_call.action_id = p_action_id
    AND provider_call.lease_token = p_lease_token
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  IF v_call.call_count <= 1 THEN
    DELETE FROM public.telnyx_release_automation_provider_calls
    WHERE action_id = p_action_id;
  ELSE
    -- An earlier attempt did start a call. Keep that record, and forget the
    -- reservation so the refused attempt can no longer be authorized.
    UPDATE public.telnyx_release_automation_provider_calls
    SET call_count = call_count - 1,
        lease_token = gen_random_uuid()
    WHERE action_id = p_action_id;
  END IF;

  RETURN true;
END;
$$;

-- Puts back the registry rows this automation marked releasable for a
-- release that was undone. Internal: not granted to the server role.
CREATE OR REPLACE FUNCTION public.telnyx_release_automation_revert_attestation(
  p_business_id uuid,
  p_run_id uuid
) RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_count integer;
BEGIN
  UPDATE public.telnyx_managed_resources AS resource
  SET ownership_state = 'unverified_hold',
      verified_by = NULL,
      verified_at = NULL,
      updated_at = now()
  FROM public.telnyx_release_automation_checks AS ledger
  WHERE ledger.business_id = p_business_id
    AND ledger.run_id = p_run_id
    AND resource.business_id = p_business_id
    AND resource.id = ANY (ledger.attested_resource_ids)
    AND resource.ownership_state = 'managed_releaseable';

  GET DIAGNOSTICS v_count = ROW_COUNT;

  UPDATE public.telnyx_release_automation_checks
  SET attested_resource_ids = '{}'::uuid[]
  WHERE business_id = p_business_id
    AND run_id = p_run_id;

  RETURN v_count;
END;
$$;

-- ============================================================================
-- G. Stop a subscription release (the customer came back, or a check failed)
-- ============================================================================

-- Returns 'canceled' when the run was undone and the business put back
-- exactly as it was, which is only possible while nothing has been sent to
-- Telnyx for it: no finished step, and no call to Telnyx ever started (see
-- telnyx_release_automation_provider_calls). Being looked at, reserved or
-- handed back any number of times does not count. Otherwise, with
-- p_block_if_touched the remaining actions are blocked for staff and
-- 'blocked' is returned; without it nothing is changed and 'touched' is
-- returned. Account-deletion runs are never touched here.
--
-- Internal: the server role calls the two wrappers below.
CREATE OR REPLACE FUNCTION public.telnyx_release_automation_stop_run(
  p_business_id uuid,
  p_run_id uuid,
  p_action_id uuid,
  p_lease_token uuid,
  p_reason_code text,
  p_actor text,
  p_block_if_touched boolean
) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_business public.businesses%ROWTYPE;
  v_run public.telnyx_resource_release_runs%ROWTYPE;
  v_succeeded integer;
  v_provider_calls integer;
BEGIN
  IF p_business_id IS NULL
     OR p_run_id IS NULL
     OR p_reason_code IS NULL
     OR p_reason_code !~ '^[a-z0-9_]{1,96}$'
     OR p_reason_code IN ('prepared', 'completed')
     OR p_actor IS NULL
     OR btrim(p_actor) = ''
     OR length(p_actor) > 128 THEN
    RAISE EXCEPTION 'telnyx_release_automation_invalid_request'
      USING ERRCODE = '22023';
  END IF;

  SELECT business.*
  INTO v_business
  FROM public.businesses AS business
  WHERE business.id = p_business_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN 'not_found';
  END IF;

  SELECT run.*
  INTO v_run
  FROM public.telnyx_resource_release_runs AS run
  WHERE run.id = p_run_id
    AND run.business_id = p_business_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN 'not_found';
  END IF;

  IF v_business.active_telnyx_release_run_id IS DISTINCT FROM p_run_id THEN
    RETURN 'not_active_run';
  END IF;

  IF v_run.status NOT IN ('release_pending', 'releasing') THEN
    RETURN 'not_open';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.telnyx_release_automation_checks AS ledger
    WHERE ledger.business_id = p_business_id
      AND ledger.run_id = p_run_id
      AND ledger.outcome = 'prepared'
  ) THEN
    RETURN 'run_not_prepared_by_automation';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.telnyx_resource_release_reasons AS reason
    WHERE reason.run_id = p_run_id
      AND reason.reason_type = 'account_deletion'
      AND reason.status = 'active'
  ) THEN
    RETURN 'account_deletion_owns_run';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.telnyx_resource_release_reasons AS reason
    WHERE reason.run_id = p_run_id
      AND reason.reason_type = 'subscription_ended'
      AND reason.status = 'active'
  ) THEN
    RETURN 'no_subscription_reason';
  END IF;

  SELECT count(*) FILTER (WHERE action.state = 'succeeded')
  INTO v_succeeded
  FROM public.telnyx_resource_release_actions AS action
  WHERE action.run_id = p_run_id;

  SELECT count(*)
  INTO v_provider_calls
  FROM public.telnyx_release_automation_provider_calls AS provider_call
  WHERE provider_call.run_id = p_run_id;

  IF v_succeeded = 0 AND v_provider_calls = 0 THEN
    -- Nothing has ever been sent to Telnyx for this run: undo it cleanly.
    -- The business row lock is held, and the authorization gate refuses any
    -- step without a recorded call, so no worker can be mid-call here; a
    -- worker that still holds a reservation finds it gone at its next step.
    UPDATE public.telnyx_resource_release_actions
    SET state = 'pending',
        lease_token = NULL,
        lease_owner = NULL,
        lease_expires_at = NULL,
        lease_authorization_epoch = NULL,
        updated_at = now()
    WHERE run_id = p_run_id
      AND state = 'leased';

    UPDATE public.telnyx_resource_release_runs
    SET point_of_no_return_at = NULL,
        updated_at = now()
    WHERE id = p_run_id;

    UPDATE public.telnyx_resource_release_reasons
    SET status = 'canceled',
        canceled_at = now(),
        updated_at = now()
    WHERE run_id = p_run_id
      AND reason_type = 'subscription_ended'
      AND status = 'active';

    INSERT INTO public.telnyx_resource_release_events (
      run_id,
      business_id,
      event_type,
      previous_state,
      new_state,
      reason_code,
      actor
    ) VALUES (
      p_run_id,
      p_business_id,
      'automation_release_canceled',
      v_run.status,
      'canceled',
      p_reason_code,
      p_actor
    );

    PERFORM public.refresh_telnyx_release_run(p_run_id);

    -- The ownership proof was for this release only.
    PERFORM public.telnyx_release_automation_revert_attestation(
      p_business_id,
      p_run_id
    );

    UPDATE public.telnyx_release_automation_checks
    SET outcome = p_reason_code,
        checked_at = now(),
        next_check_at = now() + interval '1 day',
        prepared_at = NULL,
        prepared_phone_count = NULL
    WHERE business_id = p_business_id
      AND run_id = p_run_id
      AND outcome = 'prepared';

    RETURN 'canceled';
  END IF;

  IF p_block_if_touched IS NOT TRUE THEN
    RETURN 'touched';
  END IF;

  -- Something may already have changed at Telnyx. Stop here for staff.
  UPDATE public.telnyx_resource_release_actions
  SET state = 'blocked',
      lease_token = NULL,
      lease_owner = NULL,
      lease_expires_at = NULL,
      lease_authorization_epoch = NULL,
      next_retry_at = NULL,
      last_error_code = p_reason_code,
      last_error_message = NULL,
      support_required_at = now(),
      updated_at = now()
  WHERE run_id = p_run_id
    AND classification = 'managed_releaseable'
    AND (
      state IN ('pending', 'retryable')
      OR (
        state = 'leased'
        AND (
          lease_token IS NOT DISTINCT FROM p_lease_token
          OR lease_expires_at <= now()
        )
      )
    );

  INSERT INTO public.telnyx_resource_release_events (
    run_id,
    business_id,
    event_type,
    previous_state,
    new_state,
    reason_code,
    actor
  ) VALUES (
    p_run_id,
    p_business_id,
    'automation_release_blocked',
    v_run.status,
    'blocked',
    p_reason_code,
    p_actor
  );

  PERFORM public.refresh_telnyx_release_run(p_run_id);

  RETURN 'blocked';
END;
$$;

-- Undo when nothing reached Telnyx, otherwise park for staff.
CREATE OR REPLACE FUNCTION public.stop_telnyx_release_automation(
  p_business_id uuid,
  p_run_id uuid,
  p_action_id uuid,
  p_lease_token uuid,
  p_reason_code text,
  p_actor text
) RETURNS text
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT public.telnyx_release_automation_stop_run(
    p_business_id,
    p_run_id,
    p_action_id,
    p_lease_token,
    p_reason_code,
    p_actor,
    true
  )
$$;

-- Undo when nothing reached Telnyx, otherwise change nothing ('touched').
-- For reasons that pass on their own, where a half-done release should
-- simply carry on later instead of being parked.
CREATE OR REPLACE FUNCTION public.undo_untouched_telnyx_release_automation(
  p_business_id uuid,
  p_run_id uuid,
  p_reason_code text,
  p_actor text
) RETURNS text
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT public.telnyx_release_automation_stop_run(
    p_business_id,
    p_run_id,
    NULL,
    NULL,
    p_reason_code,
    p_actor,
    false
  )
$$;

-- ============================================================================
-- H. Finish a subscription release
-- ============================================================================

-- After the last action of a subscription run succeeds, migration 034 leaves
-- the business pointing at the finished run in state 'released', which would
-- stop a returning customer from setting texting up again. This closes the
-- run: the reason is consumed and the business goes back to 'provisioning'
-- (the state of a business that has no number yet). The retained brand
-- pointer is untouched. Account-deletion runs are finished by
-- complete_expired_business_cleanup, never here.
CREATE OR REPLACE FUNCTION public.complete_telnyx_release_automation(
  p_business_id uuid,
  p_run_id uuid,
  p_actor text
) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_business public.businesses%ROWTYPE;
  v_run public.telnyx_resource_release_runs%ROWTYPE;
  v_consumed integer;
BEGIN
  IF p_business_id IS NULL
     OR p_run_id IS NULL
     OR p_actor IS NULL
     OR btrim(p_actor) = ''
     OR length(p_actor) > 128 THEN
    RAISE EXCEPTION 'telnyx_release_automation_invalid_request'
      USING ERRCODE = '22023';
  END IF;

  SELECT business.*
  INTO v_business
  FROM public.businesses AS business
  WHERE business.id = p_business_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN 'not_found';
  END IF;

  SELECT run.*
  INTO v_run
  FROM public.telnyx_resource_release_runs AS run
  WHERE run.id = p_run_id
    AND run.business_id = p_business_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN 'not_found';
  END IF;

  IF v_business.active_telnyx_release_run_id IS DISTINCT FROM p_run_id THEN
    RETURN 'not_active_run';
  END IF;

  IF v_business.deleted_at IS NOT NULL
     OR EXISTS (
       SELECT 1
       FROM public.telnyx_resource_release_reasons AS reason
       WHERE reason.run_id = p_run_id
         AND reason.reason_type = 'account_deletion'
         AND reason.status = 'active'
     ) THEN
    RETURN 'account_deletion_owns_run';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.telnyx_release_automation_checks AS ledger
    WHERE ledger.business_id = p_business_id
      AND ledger.run_id = p_run_id
      AND ledger.outcome = 'prepared'
  ) THEN
    RETURN 'run_not_prepared_by_automation';
  END IF;

  IF v_run.status <> 'released'
     OR EXISTS (
       SELECT 1
       FROM public.telnyx_resource_release_actions AS action
       WHERE action.run_id = p_run_id
         AND action.state NOT IN ('succeeded', 'retained')
     ) THEN
    RETURN 'not_released';
  END IF;

  UPDATE public.telnyx_resource_release_reasons
  SET status = 'consumed',
      consumed_at = now(),
      updated_at = now()
  WHERE run_id = p_run_id
    AND reason_type = 'subscription_ended'
    AND status = 'active';

  GET DIAGNOSTICS v_consumed = ROW_COUNT;

  IF v_consumed <> 1 THEN
    RAISE EXCEPTION 'telnyx_release_automation_reason_missing'
      USING ERRCODE = '55000';
  END IF;

  UPDATE public.businesses
  SET active_telnyx_release_run_id = NULL,
      telnyx_resource_state = 'provisioning',
      telnyx_resource_state_updated_at = now(),
      updated_at = now()
  WHERE id = p_business_id;

  INSERT INTO public.telnyx_resource_release_events (
    run_id,
    business_id,
    event_type,
    previous_state,
    new_state,
    reason_code,
    actor
  ) VALUES (
    p_run_id,
    p_business_id,
    'automation_release_completed',
    'released',
    'released',
    'subscription_ended',
    p_actor
  );

  UPDATE public.telnyx_release_automation_checks
  SET outcome = 'completed',
      checked_at = now(),
      next_check_at = NULL
  WHERE business_id = p_business_id
    AND run_id = p_run_id
    AND outcome = 'prepared';

  RETURN 'completed';
END;
$$;

-- ============================================================================
-- I. Housekeeping: never leave a set-up release half open
-- ============================================================================

-- Works on releases this automation set up and that are still open. It never
-- releases anything and never calls anyone; it only moves a release to a
-- final state so that nothing else is left waiting on it. It deliberately
-- runs whether release is switched on or off:
--
--   * One step of a release was parked for staff. Migration 034 then never
--     hands out the remaining steps, so the run would stay open forever, the
--     business would stay "releasing" and, for a deleted account, the nightly
--     cleanup could never finish. The remaining steps are parked too.
--   * The customer of a subscription release has come back (their saved
--     subscription is no longer the ended one). The release is undone when
--     nothing reached Telnyx, otherwise parked for staff.
--   * A deleted account's release is still open 7 days after its deadline
--     (release switched off, or stuck). It is parked for staff, which is
--     exactly what happened to every deleted account before this migration,
--     so the account's cleanup can finish.
--   * A release this automation set up was cancelled by something else (for
--     example a reactivation). The ownership proof made for it is withdrawn.
--   * A deleted account was scrubbed without its number ever having been
--     verified for release (release switched off, or never verifiable, in
--     its 3-day window). It can never be released automatically now, so
--     staff are told once: the number is kept and still paid for.
--
-- A run with a step currently reserved by a worker is left alone.
--
-- Returns {"ran": false} when called again inside the interval, otherwise
-- {"ran": true, "items": [{business_id, run_id, reason_type, outcome}]}.
CREATE OR REPLACE FUNCTION public.telnyx_release_automation_housekeeping(
  p_min_interval_seconds integer,
  p_limit integer,
  p_actor text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_item record;
  v_business public.businesses%ROWTYPE;
  v_run public.telnyx_resource_release_runs%ROWTYPE;
  v_items jsonb := '[]'::jsonb;
  v_outcome text;
  v_stop_result text;
  v_has_blocked boolean;
  v_live_lease boolean;
  v_open_count integer;
  v_has_subscription_reason boolean;
  v_has_deletion_reason boolean;
  v_release_at timestamptz;
BEGIN
  IF p_min_interval_seconds IS NULL
     OR p_min_interval_seconds < 60
     OR p_min_interval_seconds > 86400
     OR p_limit IS NULL
     OR p_limit < 1
     OR p_limit > 50
     OR p_actor IS NULL
     OR btrim(p_actor) = ''
     OR length(p_actor) > 128 THEN
    RAISE EXCEPTION 'telnyx_release_automation_invalid_request'
      USING ERRCODE = '22023';
  END IF;

  UPDATE public.telnyx_release_automation_settings AS settings
  SET last_housekeeping_at = now()
  WHERE settings.id = 1
    AND (
      settings.last_housekeeping_at IS NULL
      OR settings.last_housekeeping_at
           <= now() - make_interval(secs => p_min_interval_seconds)
    );

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ran', false, 'items', '[]'::jsonb);
  END IF;

  FOR v_item IN
    SELECT ledger.business_id, ledger.run_id, ledger.reason_type
    FROM public.telnyx_release_automation_checks AS ledger
    JOIN public.businesses AS business
      ON business.id = ledger.business_id
     AND business.active_telnyx_release_run_id = ledger.run_id
    JOIN public.telnyx_resource_release_runs AS run
      ON run.id = ledger.run_id
     AND run.business_id = ledger.business_id
    WHERE ledger.outcome = 'prepared'
      AND run.status IN ('parked', 'release_pending', 'releasing')
    ORDER BY ledger.prepared_at NULLS FIRST, ledger.business_id
    LIMIT p_limit
  LOOP
    SELECT business.*
    INTO v_business
    FROM public.businesses AS business
    WHERE business.id = v_item.business_id
    FOR UPDATE;

    CONTINUE WHEN NOT FOUND;
    CONTINUE WHEN v_business.active_telnyx_release_run_id
                    IS DISTINCT FROM v_item.run_id;

    SELECT run.*
    INTO v_run
    FROM public.telnyx_resource_release_runs AS run
    WHERE run.id = v_item.run_id
      AND run.business_id = v_item.business_id
      AND run.status IN ('parked', 'release_pending', 'releasing')
    FOR UPDATE;

    CONTINUE WHEN NOT FOUND;

    SELECT
      COALESCE(bool_or(action.state = 'blocked'), false),
      COALESCE(bool_or(
        action.state = 'leased' AND action.lease_expires_at > now()
      ), false),
      count(*) FILTER (
        WHERE action.classification = 'managed_releaseable'
          AND action.state IN ('pending', 'retryable', 'leased')
      )
    INTO v_has_blocked, v_live_lease, v_open_count
    FROM public.telnyx_resource_release_actions AS action
    WHERE action.run_id = v_item.run_id;

    -- A worker is in the middle of a step: its own checks decide.
    CONTINUE WHEN v_live_lease;

    SELECT
      COALESCE(bool_or(reason.reason_type = 'subscription_ended'), false),
      COALESCE(bool_or(reason.reason_type = 'account_deletion'), false),
      min(reason.release_at)
    INTO v_has_subscription_reason, v_has_deletion_reason, v_release_at
    FROM public.telnyx_resource_release_reasons AS reason
    WHERE reason.run_id = v_item.run_id
      AND reason.business_id = v_item.business_id
      AND reason.status = 'active';

    v_outcome := NULL;

    IF v_has_blocked AND v_open_count > 0 THEN
      v_outcome := 'stopped_after_blocked_step';
    ELSIF v_has_subscription_reason
          AND NOT v_has_deletion_reason
          AND v_business.deleted_at IS NULL
          AND NOT EXISTS (
            SELECT 1
            FROM public.telnyx_resource_release_reasons AS reason
            JOIN public.subscriptions AS subscription
              ON subscription.business_id = reason.business_id
             AND subscription.stripe_subscription_id
                   = reason.source_subscription_id
            WHERE reason.run_id = v_item.run_id
              AND reason.business_id = v_item.business_id
              AND reason.reason_type = 'subscription_ended'
              AND reason.status = 'active'
              AND subscription.status = 'canceled'
          ) THEN
      -- The saved subscription is no longer the ended one: the customer is
      -- back. Undo when untouched, otherwise park for staff.
      v_stop_result := public.stop_telnyx_release_automation(
        v_item.business_id,
        v_item.run_id,
        NULL,
        NULL,
        'subscription_active_again',
        p_actor
      );

      IF v_stop_result IN ('canceled', 'blocked') THEN
        v_items := v_items || jsonb_build_array(
          jsonb_build_object(
            'business_id', v_item.business_id,
            'run_id', v_item.run_id,
            'reason_type', v_item.reason_type,
            'outcome', CASE v_stop_result
              WHEN 'canceled' THEN 'customer_returned_release_canceled'
              ELSE 'customer_returned_release_blocked'
            END
          )
        );
      END IF;

      CONTINUE;
    ELSIF v_has_deletion_reason
          AND v_open_count > 0
          AND v_release_at < now() - interval '7 days' THEN
      v_outcome := 'release_overdue';
    END IF;

    CONTINUE WHEN v_outcome IS NULL;

    -- No live lease exists here, so any 'leased' row is an expired one.
    UPDATE public.telnyx_resource_release_actions
    SET state = 'blocked',
        lease_token = NULL,
        lease_owner = NULL,
        lease_expires_at = NULL,
        lease_authorization_epoch = NULL,
        next_retry_at = NULL,
        last_error_code = v_outcome,
        last_error_message = NULL,
        support_required_at = now(),
        updated_at = now()
    WHERE run_id = v_item.run_id
      AND classification = 'managed_releaseable'
      AND state IN ('pending', 'retryable', 'leased');

    INSERT INTO public.telnyx_resource_release_events (
      run_id,
      business_id,
      event_type,
      previous_state,
      new_state,
      reason_code,
      actor
    ) VALUES (
      v_item.run_id,
      v_item.business_id,
      'automation_release_blocked',
      v_run.status,
      'blocked',
      v_outcome,
      p_actor
    );

    PERFORM public.refresh_telnyx_release_run(v_item.run_id);

    v_items := v_items || jsonb_build_array(
      jsonb_build_object(
        'business_id', v_item.business_id,
        'run_id', v_item.run_id,
        'reason_type', v_item.reason_type,
        'outcome', v_outcome
      )
    );
  END LOOP;

  -- Releases cancelled by something other than this automation: withdraw
  -- the ownership proof that was made for them. Nobody needs telling.
  FOR v_item IN
    SELECT ledger.business_id, ledger.run_id, ledger.reason_type
    FROM public.telnyx_release_automation_checks AS ledger
    JOIN public.telnyx_resource_release_runs AS run
      ON run.id = ledger.run_id
     AND run.business_id = ledger.business_id
    WHERE ledger.outcome = 'prepared'
      AND run.status = 'canceled'
    ORDER BY ledger.business_id
    LIMIT p_limit
  LOOP
    PERFORM 1
    FROM public.businesses AS business
    WHERE business.id = v_item.business_id
    FOR UPDATE;

    CONTINUE WHEN NOT FOUND;

    -- Re-read under the lock.
    CONTINUE WHEN NOT EXISTS (
      SELECT 1
      FROM public.telnyx_release_automation_checks AS ledger
      JOIN public.telnyx_resource_release_runs AS run
        ON run.id = ledger.run_id
       AND run.business_id = ledger.business_id
      WHERE ledger.business_id = v_item.business_id
        AND ledger.reason_type = v_item.reason_type
        AND ledger.run_id = v_item.run_id
        AND ledger.outcome = 'prepared'
        AND run.status = 'canceled'
    );

    PERFORM public.telnyx_release_automation_revert_attestation(
      v_item.business_id,
      v_item.run_id
    );

    UPDATE public.telnyx_release_automation_checks
    SET outcome = 'release_canceled_elsewhere',
        checked_at = now(),
        next_check_at = now() + interval '1 day',
        prepared_at = NULL,
        prepared_phone_count = NULL
    WHERE business_id = v_item.business_id
      AND reason_type = v_item.reason_type
      AND run_id = v_item.run_id
      AND outcome = 'prepared';
  END LOOP;

  -- Deleted accounts that were scrubbed while still holding something at
  -- Telnyx, without ever having been verified for release. Told once.
  FOR v_item IN
    SELECT business.id AS business_id
    FROM public.businesses AS business
    CROSS JOIN public.telnyx_release_automation_settings AS settings
    LEFT JOIN public.telnyx_release_automation_checks AS ledger
      ON ledger.business_id = business.id
     AND ledger.reason_type = 'account_deletion'
    WHERE settings.id = 1
      AND business.deleted_at IS NOT NULL
      AND business.deleted_at >= settings.automation_starts_at
      AND business.cleanup_pii_scrubbed_at IS NOT NULL
      AND business.telnyx_unique_claims_released_at IS NULL
      AND business.id <> 'aa30a10e-13c1-4c9b-b9d5-6804cf01e6cb'
      AND (
        business.telnyx_campaign_id IS NOT NULL
        OR EXISTS (
          SELECT 1
          FROM public.phone_numbers AS phone
          WHERE phone.business_id = business.id
            AND phone.resource_status <> 'released'
            AND phone.telnyx_phone_number_id IS NOT NULL
        )
      )
      AND (
        ledger.business_id IS NULL
        OR ledger.outcome NOT IN (
          'prepared',
          'deletion_not_verified_number_kept'
        )
      )
    ORDER BY business.deleted_at, business.id
    LIMIT p_limit
  LOOP
    INSERT INTO public.telnyx_release_automation_checks AS ledger (
      business_id,
      reason_type,
      subject_ref,
      outcome,
      run_id,
      checked_at,
      next_check_at,
      notified_outcome,
      notified_subject_ref,
      notified_at
    ) VALUES (
      v_item.business_id,
      'account_deletion',
      NULL,
      'deletion_not_verified_number_kept',
      NULL,
      now(),
      NULL,
      'deletion_not_verified_number_kept',
      NULL,
      now()
    )
    ON CONFLICT (business_id, reason_type) DO UPDATE
    SET outcome = EXCLUDED.outcome,
        subject_ref = NULL,
        run_id = NULL,
        checked_at = EXCLUDED.checked_at,
        next_check_at = NULL,
        notified_outcome = EXCLUDED.notified_outcome,
        notified_subject_ref = NULL,
        notified_at = EXCLUDED.notified_at
    WHERE ledger.outcome NOT IN (
      'prepared',
      'deletion_not_verified_number_kept'
    );

    CONTINUE WHEN NOT FOUND;

    v_items := v_items || jsonb_build_array(
      jsonb_build_object(
        'business_id', v_item.business_id,
        'run_id', NULL,
        'reason_type', 'account_deletion',
        'outcome', 'deletion_not_verified_number_kept'
      )
    );
  END LOOP;

  RETURN jsonb_build_object('ran', true, 'items', v_items);
END;
$$;

-- ============================================================================
-- K. The authorization gate: last word before anything reaches Telnyx
-- ============================================================================

-- Migration 034's gate (as extended by 113 and 117) knows nothing about
-- subscriptions, partners, shared registrations or upgrades. For a step of a
-- release this automation set up, the gate now also requires, in the same
-- transaction and under the business row lock:
--   * the release-time re-check still passes, and
--   * the caller recorded this call with begin_telnyx_release_provider_call
--     using the same reservation.
-- The app asks the gate twice immediately before every Telnyx call, so a
-- change of state after the worker's own checks is caught here. Every other
-- caller and every other kind of release goes straight to the earlier gate,
-- unchanged.
DO $rename_gate$
BEGIN
  IF to_regprocedure(
       'public.authorize_telnyx_remote_mutation_before_release_automation(uuid,text,text,text,uuid,uuid,text,text)'
     ) IS NULL THEN
    ALTER FUNCTION public.authorize_telnyx_remote_mutation(
      uuid, text, text, text, uuid, uuid, text, text
    ) RENAME TO authorize_telnyx_remote_mutation_before_release_automation;
  END IF;
END;
$rename_gate$;

CREATE OR REPLACE FUNCTION public.authorize_telnyx_remote_mutation(
  p_business_id uuid,
  p_context text,
  p_operation text,
  p_provider_id text,
  p_action_id uuid,
  p_lease_token uuid,
  p_expected_shared_messaging_profile_id text,
  p_expected_shared_voice_application_id text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_run_id uuid;
BEGIN
  IF p_context = 'release_worker'
     AND p_business_id IS NOT NULL
     AND p_action_id IS NOT NULL THEN
    PERFORM 1
    FROM public.businesses AS business
    WHERE business.id = p_business_id
    FOR UPDATE;

    SELECT action.run_id
    INTO v_run_id
    FROM public.telnyx_resource_release_actions AS action
    WHERE action.id = p_action_id
      AND action.business_id = p_business_id;

    IF v_run_id IS NOT NULL
       AND EXISTS (
         SELECT 1
         FROM public.telnyx_release_automation_checks AS ledger
         WHERE ledger.business_id = p_business_id
           AND ledger.run_id = v_run_id
       )
       AND (
         public.recheck_telnyx_release_automation(p_business_id, v_run_id)
           IS NOT NULL
         OR p_lease_token IS NULL
         OR NOT EXISTS (
           SELECT 1
           FROM public.telnyx_release_automation_provider_calls
             AS provider_call
           WHERE provider_call.action_id = p_action_id
             AND provider_call.lease_token = p_lease_token
         )
       ) THEN
      RETURN NULL;
    END IF;
  END IF;

  RETURN public.authorize_telnyx_remote_mutation_before_release_automation(
    p_business_id,
    p_context,
    p_operation,
    p_provider_id,
    p_action_id,
    p_lease_token,
    p_expected_shared_messaging_profile_id,
    p_expected_shared_voice_application_id
  );
END;
$$;

-- ============================================================================
-- J. Exact grants: server only
-- ============================================================================

-- Internal helpers and the earlier gate are reachable only through the
-- functions above.
REVOKE ALL ON FUNCTION
  public.telnyx_release_automation_stop_run(
    uuid, uuid, uuid, uuid, text, text, boolean
  )
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION
  public.telnyx_release_automation_revert_attestation(uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION
  public.authorize_telnyx_remote_mutation_before_release_automation(
    uuid, text, text, text, uuid, uuid, text, text
  )
  FROM PUBLIC, anon, authenticated, service_role;

REVOKE ALL ON FUNCTION
  public.authorize_telnyx_remote_mutation(
    uuid, text, text, text, uuid, uuid, text, text
  )
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION
  public.authorize_telnyx_remote_mutation(
    uuid, text, text, text, uuid, uuid, text, text
  )
  TO service_role;

REVOKE ALL ON FUNCTION
  public.begin_telnyx_release_provider_call(uuid, uuid, uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION
  public.revoke_telnyx_release_provider_call(uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION
  public.undo_untouched_telnyx_release_automation(uuid, uuid, text, text)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION
  public.begin_telnyx_release_provider_call(uuid, uuid, uuid, uuid)
  TO service_role;
GRANT EXECUTE ON FUNCTION
  public.revoke_telnyx_release_provider_call(uuid, uuid)
  TO service_role;
GRANT EXECUTE ON FUNCTION
  public.undo_untouched_telnyx_release_automation(uuid, uuid, text, text)
  TO service_role;

REVOKE ALL ON FUNCTION
  public.telnyx_release_automation_begin_tick(integer)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION
  public.telnyx_release_automation_blocker(uuid, text, boolean)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION
  public.telnyx_release_automation_candidates(integer)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION
  public.telnyx_release_automation_record_check(
    uuid, text, text, text, integer, boolean
  )
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION
  public.prepare_telnyx_release_automation(
    uuid, text, text, timestamptz, jsonb, text
  )
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION
  public.recheck_telnyx_release_automation(uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION
  public.stop_telnyx_release_automation(
    uuid, uuid, uuid, uuid, text, text
  )
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION
  public.complete_telnyx_release_automation(uuid, uuid, text)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION
  public.telnyx_release_automation_housekeeping(integer, integer, text)
  FROM PUBLIC, anon, authenticated, service_role;

GRANT EXECUTE ON FUNCTION
  public.telnyx_release_automation_begin_tick(integer)
  TO service_role;
GRANT EXECUTE ON FUNCTION
  public.telnyx_release_automation_blocker(uuid, text, boolean)
  TO service_role;
GRANT EXECUTE ON FUNCTION
  public.telnyx_release_automation_candidates(integer)
  TO service_role;
GRANT EXECUTE ON FUNCTION
  public.telnyx_release_automation_record_check(
    uuid, text, text, text, integer, boolean
  )
  TO service_role;
GRANT EXECUTE ON FUNCTION
  public.prepare_telnyx_release_automation(
    uuid, text, text, timestamptz, jsonb, text
  )
  TO service_role;
GRANT EXECUTE ON FUNCTION
  public.recheck_telnyx_release_automation(uuid, uuid)
  TO service_role;
GRANT EXECUTE ON FUNCTION
  public.stop_telnyx_release_automation(
    uuid, uuid, uuid, uuid, text, text
  )
  TO service_role;
GRANT EXECUTE ON FUNCTION
  public.complete_telnyx_release_automation(uuid, uuid, text)
  TO service_role;
GRANT EXECUTE ON FUNCTION
  public.telnyx_release_automation_housekeeping(integer, integer, text)
  TO service_role;

COMMENT ON FUNCTION public.prepare_telnyx_release_automation(
  uuid, text, text, timestamptz, jsonb, text
) IS
  'Service-role only. Attests live-verified Telnyx resources and raises (subscription ended) or upgrades (account deletion) the release run, or changes nothing. Never calls Telnyx.';
COMMENT ON FUNCTION public.stop_telnyx_release_automation(
  uuid, uuid, uuid, uuid, text, text
) IS
  'Service-role only. Undoes a subscription release that has not reached Telnyx, otherwise blocks it for staff.';
COMMENT ON FUNCTION public.begin_telnyx_release_provider_call(
  uuid, uuid, uuid, uuid
) IS
  'Service-role only. The final check before a release step is sent to Telnyx: reservation still held, release still right, daily cap not used up. Records the call; the authorization gate refuses a step that was not recorded.';
COMMENT ON FUNCTION public.authorize_telnyx_remote_mutation(
  uuid, text, text, text, uuid, uuid, text, text
) IS
  'Service-role only. Authorization gate for destructive Telnyx calls. For automatic releases it repeats the release-time re-check under the business row lock, then defers to the earlier gate.';
COMMENT ON FUNCTION public.telnyx_release_automation_housekeeping(
  integer, integer, text
) IS
  'Service-role only. Runs whether release is on or off. Parks or undoes releases this automation set up and left open; never releases anything.';
COMMENT ON FUNCTION public.complete_telnyx_release_automation(
  uuid, uuid, text
) IS
  'Service-role only. Closes a fully released subscription run and returns the business to the provisioning state.';

COMMIT;
