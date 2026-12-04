-- Chat Only re-subscribe.
--
-- Migration 064 allowed exactly one Chat Only Checkout generation per
-- business: any subscription row, or any attempt that ever carried a Stripe
-- subscription, made acquisition "unavailable" forever. A customer whose
-- Chat Only subscription ended, or whose very first payment failed and left a
-- never-paid Stripe subscription behind, could only be recovered by support.
--
-- This migration adds one new fact, a RETIREMENT: durable proof that the
-- Stripe subscription of an earlier attempt is finished for good. The server
-- records it only after re-reading that subscription from Stripe and seeing a
-- terminal status (`canceled` or `incomplete_expired`, neither of which can
-- ever bill or become active again). The local `canceled` label alone is
-- never enough, because it also covers Stripe states that can still recover
-- (`incomplete`, `unpaid`, `paused`).
--
-- Invariants, and what upholds each one:
--
--   1. One live subscription per business. A new attempt can be created only
--      when every earlier attempt that ever carried a subscription has a
--      retirement row, and the subscriptions row itself is bound to a retired
--      subscription. The existing one-live-attempt unique index and the
--      business row lock still serialize everything else.
--   2. An old subscription can never write again. Both the Chat Only sync
--      wrapper and the shared subscription writer return false, without
--      touching anything, for a retired attempt or a retired subscription id.
--      The customer-keyed past-due marker skips a row that still describes a
--      retired subscription. Retirements are append-only.
--   3. Account deletion still covers every subscription. At most one
--      subscription per business is ever unretired, and it is the one in the
--      subscriptions row, which is the one the deletion ledger cancels. The
--      tombstone purge now accepts a retired attempt without a cancel action,
--      because Stripe already reported that subscription as terminal.
--   4. First-time signup is unchanged. Without a retirement row every
--      function below returns exactly what it returned before; the unmodified
--      064 and 091 suites still pass.
--
-- Deliberately out of scope (these accounts stay on "contact support"):
-- accounts with a review-texting account, a texting upgrade in progress or
-- paid, SMS billing history, or pending deletion work.
--
-- Existing functions are patched from their live definitions, with a drift
-- check on every needle, in the style of migrations 057 and 091.

BEGIN;

-- ---------------------------------------------------------------------------
-- Retirement ledger
-- ---------------------------------------------------------------------------

CREATE TABLE public.chat_only_checkout_attempt_retirements (
  attempt_id uuid PRIMARY KEY,
  -- No separate reference to businesses: the attempt reference below already
  -- ties the row to its business, and a single delete path keeps the removal
  -- order (attempt first, then its retirement) independent of trigger order.
  business_id uuid NOT NULL,
  stripe_subscription_id text NOT NULL UNIQUE
    CHECK (
      char_length(stripe_subscription_id) BETWEEN 5 AND 255
      AND stripe_subscription_id ~ '^sub_[A-Za-z0-9]+$'
    ),
  stripe_customer_id text NOT NULL
    CHECK (
      char_length(stripe_customer_id) BETWEEN 5 AND 255
      AND stripe_customer_id ~ '^cus_[A-Za-z0-9]+$'
    ),
  -- The status Stripe itself reported when the server re-read the
  -- subscription. Only Stripe's two terminal statuses are accepted.
  stripe_subscription_status text NOT NULL
    CHECK (stripe_subscription_status IN ('canceled', 'incomplete_expired')),
  attempt_state_at_retirement text NOT NULL
    CHECK (attempt_state_at_retirement IN ('creating', 'open', 'completed')),
  stripe_checkout_session_id text
    CHECK (
      stripe_checkout_session_id IS NULL
      OR (
        char_length(stripe_checkout_session_id) BETWEEN 4 AND 255
        AND stripe_checkout_session_id ~ '^cs_[A-Za-z0-9_]+$'
      )
    ),
  stripe_checkout_session_status text
    CHECK (
      stripe_checkout_session_status IS NULL
      OR stripe_checkout_session_status IN ('expired', 'complete')
    ),
  retired_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (attempt_id, business_id)
    REFERENCES public.chat_only_checkout_attempts (id, business_id)
    ON DELETE CASCADE,
  -- An attempt that never completed can be closed only with Stripe's own
  -- terminal Checkout Session status.
  CONSTRAINT chat_only_checkout_attempt_retirement_session_proof CHECK (
    attempt_state_at_retirement = 'completed'
    OR (
      stripe_checkout_session_id IS NOT NULL
      AND stripe_checkout_session_status IS NOT NULL
    )
  )
);

CREATE INDEX chat_only_checkout_attempt_retirements_business_idx
  ON public.chat_only_checkout_attempt_retirements (business_id);

ALTER TABLE public.chat_only_checkout_attempt_retirements
  ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.chat_only_checkout_attempt_retirements
  FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.chat_only_checkout_attempt_retirements
  TO service_role;

-- A retirement is the fence that keeps an old subscription from writing
-- again, so it can never be edited, and it can be removed only together with
-- its attempt (the guarded tombstone purge at permanent account cleanup).
CREATE FUNCTION public.guard_chat_only_checkout_attempt_retirement()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'chat_only_checkout_attempt_retirement_immutable'
      USING ERRCODE = '55000';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.chat_only_checkout_attempts AS attempt
    WHERE attempt.id = OLD.attempt_id
  ) THEN
    RAISE EXCEPTION 'chat_only_checkout_attempt_retirement_immutable'
      USING ERRCODE = '55000';
  END IF;

  RETURN OLD;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_chat_only_checkout_attempt_retirement()
  FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER guard_chat_only_checkout_attempt_retirement
BEFORE UPDATE OR DELETE ON public.chat_only_checkout_attempt_retirements
FOR EACH ROW
EXECUTE FUNCTION public.guard_chat_only_checkout_attempt_retirement();

-- ---------------------------------------------------------------------------
-- One read-only decision shared by acquisition, retirement, and the app
-- ---------------------------------------------------------------------------

-- Returns {"decision": ...}:
--   first_time           no subscription and no subscription-bound history;
--                        migration 064 behaviour applies unchanged.
--   resume_live          the one live attempt may continue.
--   retirement_required  the ended subscription still has to be re-read from
--                        Stripe and retired before a new attempt may start.
--   new_generation       every earlier subscription is retired; a new attempt
--                        may be created.
--   unavailable          anything else; "reason" says why. Fail closed.
CREATE FUNCTION public.chat_only_reacquisition_decision(p_business_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_business public.businesses%ROWTYPE;
  v_subscription public.subscriptions%ROWTYPE;
  v_has_subscription boolean;
  v_unretired_count integer;
  v_unretired public.chat_only_checkout_attempts%ROWTYPE;
  v_live public.chat_only_checkout_attempts%ROWTYPE;
BEGIN
  IF p_business_id IS NULL THEN
    RETURN jsonb_build_object(
      'decision', 'unavailable', 'reason', 'invalid_request'
    );
  END IF;

  SELECT subscription.*
  INTO v_subscription
  FROM public.subscriptions AS subscription
  WHERE subscription.business_id = p_business_id;
  v_has_subscription := FOUND;

  IF NOT v_has_subscription
     AND NOT EXISTS (
       SELECT 1
       FROM public.chat_only_checkout_attempts AS attempt
       WHERE attempt.business_id = p_business_id
         AND (
           attempt.state = 'completed'
           OR attempt.stripe_subscription_id IS NOT NULL
         )
     )
     AND NOT EXISTS (
       SELECT 1
       FROM public.chat_only_checkout_attempt_retirements AS retirement
       WHERE retirement.business_id = p_business_id
     ) THEN
    RETURN jsonb_build_object('decision', 'first_time');
  END IF;

  -- Everything below is a second or later generation. Every proof must be
  -- present; anything unexpected stays with support.
  IF NOT v_has_subscription THEN
    RETURN jsonb_build_object(
      'decision', 'unavailable', 'reason', 'subscription_missing'
    );
  END IF;

  IF v_subscription.plan IS DISTINCT FROM 'chat_only'
     OR v_subscription.status IS DISTINCT FROM 'canceled'
     OR v_subscription.pending_plan IS NOT NULL THEN
    RETURN jsonb_build_object(
      'decision', 'unavailable', 'reason', 'subscription_not_ended'
    );
  END IF;

  IF v_subscription.stripe_subscription_id IS NULL
     OR v_subscription.stripe_customer_id IS NULL THEN
    RETURN jsonb_build_object(
      'decision', 'unavailable', 'reason', 'subscription_unbound'
    );
  END IF;

  SELECT business.*
  INTO v_business
  FROM public.businesses AS business
  WHERE business.id = p_business_id;

  IF NOT FOUND
     OR v_business.deleted_at IS NOT NULL
     OR v_business.deletion_scheduled_for IS NOT NULL
     OR v_business.active_telnyx_release_run_id IS NOT NULL
     OR EXISTS (
       SELECT 1
       FROM public.account_deletion_stripe_actions AS action
       WHERE action.business_id = p_business_id
     ) THEN
    RETURN jsonb_build_object(
      'decision', 'unavailable', 'reason', 'deletion_state'
    );
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.business_plan_family_locks AS family_lock
    WHERE family_lock.business_id = p_business_id
      AND family_lock.family = 'chat_only'
  ) THEN
    RETURN jsonb_build_object(
      'decision', 'unavailable', 'reason', 'plan_family'
    );
  END IF;

  -- Features bound to the ended subscription's exact Stripe identity are not
  -- re-homed by this migration.
  IF EXISTS (
       SELECT 1
       FROM public.review_sms_accounts AS review_account
       WHERE review_account.business_id = p_business_id
     ) THEN
    RETURN jsonb_build_object(
      'decision', 'unavailable', 'reason', 'review_texting_account'
    );
  END IF;

  IF EXISTS (
       SELECT 1
       FROM public.chat_texting_upgrades AS upgrade
       WHERE upgrade.business_id = p_business_id
         AND (upgrade.state <> 'abandoned' OR upgrade.paid_at IS NOT NULL)
     ) THEN
    RETURN jsonb_build_object(
      'decision', 'unavailable', 'reason', 'texting_upgrade'
    );
  END IF;

  IF EXISTS (
       SELECT 1
       FROM public.sms_billing_accounts AS sms_account
       WHERE sms_account.business_id = p_business_id
     )
     OR EXISTS (
       SELECT 1
       FROM public.sms_billing_operations AS operation
       WHERE operation.business_id = p_business_id
         AND operation.state IN (
           'prepared', 'confirming', 'pending', 'scheduled'
         )
     )
     OR EXISTS (
       SELECT 1
       FROM public.billing_usage_periods AS usage_period
       WHERE usage_period.business_id = p_business_id
         AND usage_period.plan <> 'chat_only'
     ) THEN
    RETURN jsonb_build_object(
      'decision', 'unavailable', 'reason', 'sms_billing_history'
    );
  END IF;

  SELECT count(*)::integer
  INTO v_unretired_count
  FROM public.chat_only_checkout_attempts AS attempt
  WHERE attempt.business_id = p_business_id
    AND (
      attempt.state = 'completed'
      OR attempt.stripe_subscription_id IS NOT NULL
    )
    AND NOT EXISTS (
      SELECT 1
      FROM public.chat_only_checkout_attempt_retirements AS retirement
      WHERE retirement.attempt_id = attempt.id
    );

  IF v_unretired_count > 1 THEN
    RETURN jsonb_build_object(
      'decision', 'unavailable', 'reason', 'ambiguous_history'
    );
  END IF;

  SELECT attempt.*
  INTO v_live
  FROM public.chat_only_checkout_attempts AS attempt
  WHERE attempt.business_id = p_business_id
    AND attempt.state IN ('creating', 'open');

  IF v_unretired_count = 1 THEN
    SELECT attempt.*
    INTO v_unretired
    FROM public.chat_only_checkout_attempts AS attempt
    WHERE attempt.business_id = p_business_id
      AND (
        attempt.state = 'completed'
        OR attempt.stripe_subscription_id IS NOT NULL
      )
      AND NOT EXISTS (
        SELECT 1
        FROM public.chat_only_checkout_attempt_retirements AS retirement
        WHERE retirement.attempt_id = attempt.id
      );

    -- The one unretired subscription must be the one the subscriptions row
    -- describes, and no other attempt may be in flight beside it.
    IF v_unretired.stripe_subscription_id IS DISTINCT FROM
         v_subscription.stripe_subscription_id
       OR (
         v_unretired.stripe_customer_id IS NOT NULL
         AND v_unretired.stripe_customer_id IS DISTINCT FROM
               v_subscription.stripe_customer_id
       )
       OR (v_live.id IS NOT NULL AND v_live.id <> v_unretired.id) THEN
      RETURN jsonb_build_object(
        'decision', 'unavailable', 'reason', 'history_mismatch'
      );
    END IF;

    RETURN jsonb_build_object(
      'decision',
        CASE
          WHEN v_unretired.state IN ('creating', 'open') THEN 'resume_live'
          ELSE 'retirement_required'
        END,
      'attempt_id', v_unretired.id,
      'attempt_state', v_unretired.state,
      'stripe_subscription_id', v_unretired.stripe_subscription_id,
      'stripe_customer_id', v_subscription.stripe_customer_id,
      'stripe_checkout_session_id', v_unretired.stripe_checkout_session_id
    );
  END IF;

  -- Every earlier subscription is retired. The subscriptions row must itself
  -- describe one of those retired subscriptions.
  IF NOT EXISTS (
    SELECT 1
    FROM public.chat_only_checkout_attempt_retirements AS retirement
    WHERE retirement.business_id = p_business_id
      AND retirement.stripe_subscription_id =
            v_subscription.stripe_subscription_id
      AND retirement.stripe_customer_id =
            v_subscription.stripe_customer_id
  ) THEN
    RETURN jsonb_build_object(
      'decision', 'unavailable', 'reason', 'subscription_unbound'
    );
  END IF;

  IF v_live.id IS NOT NULL THEN
    RETURN jsonb_build_object(
      'decision', 'resume_live',
      'attempt_id', v_live.id,
      'attempt_state', v_live.state,
      'stripe_subscription_id', NULL,
      'stripe_customer_id', v_live.stripe_customer_id,
      'stripe_checkout_session_id', v_live.stripe_checkout_session_id
    );
  END IF;

  RETURN jsonb_build_object('decision', 'new_generation');
END;
$$;

REVOKE ALL ON FUNCTION public.chat_only_reacquisition_decision(uuid)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.chat_only_reacquisition_decision(uuid)
  TO service_role;

-- ---------------------------------------------------------------------------
-- Record Stripe-verified retirement of one attempt's subscription
-- ---------------------------------------------------------------------------

-- The caller passes what Stripe returned for the subscription (and, for an
-- attempt that never completed, for its Checkout Session). The database
-- re-checks every local binding under the business lock and accepts only
-- Stripe's terminal statuses. Exact retries return true.
CREATE FUNCTION public.retire_chat_only_checkout_attempt(
  p_business_id uuid,
  p_attempt_id uuid,
  p_stripe_subscription_id text,
  p_stripe_customer_id text,
  p_stripe_subscription_status text,
  p_stripe_checkout_session_id text,
  p_stripe_checkout_session_status text
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_attempt public.chat_only_checkout_attempts%ROWTYPE;
  v_retirement public.chat_only_checkout_attempt_retirements%ROWTYPE;
  v_decision jsonb;
BEGIN
  IF p_business_id IS NULL
     OR p_attempt_id IS NULL
     OR p_stripe_subscription_id IS NULL
     OR char_length(p_stripe_subscription_id) NOT BETWEEN 5 AND 255
     OR p_stripe_subscription_id !~ '^sub_[A-Za-z0-9]+$'
     OR p_stripe_customer_id IS NULL
     OR char_length(p_stripe_customer_id) NOT BETWEEN 5 AND 255
     OR p_stripe_customer_id !~ '^cus_[A-Za-z0-9]+$'
     OR p_stripe_subscription_status IS NULL
     OR p_stripe_subscription_status NOT IN (
       'canceled', 'incomplete_expired'
     )
     OR (
       p_stripe_checkout_session_id IS NOT NULL
       AND (
         char_length(p_stripe_checkout_session_id) NOT BETWEEN 4 AND 255
         OR p_stripe_checkout_session_id !~ '^cs_[A-Za-z0-9_]+$'
       )
     )
     OR (
       p_stripe_checkout_session_status IS NOT NULL
       AND p_stripe_checkout_session_status NOT IN ('expired', 'complete')
     ) THEN
    RAISE EXCEPTION 'invalid_chat_only_checkout_attempt_retirement'
      USING ERRCODE = '22023';
  END IF;

  PERFORM 1
  FROM public.businesses AS business
  WHERE business.id = p_business_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  SELECT attempt.*
  INTO v_attempt
  FROM public.chat_only_checkout_attempts AS attempt
  WHERE attempt.id = p_attempt_id
    AND attempt.business_id = p_business_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  SELECT retirement.*
  INTO v_retirement
  FROM public.chat_only_checkout_attempt_retirements AS retirement
  WHERE retirement.attempt_id = p_attempt_id;

  IF FOUND THEN
    RETURN v_retirement.business_id = p_business_id
       AND v_retirement.stripe_subscription_id = p_stripe_subscription_id
       AND v_retirement.stripe_customer_id = p_stripe_customer_id;
  END IF;

  -- The shared decision re-validates the ended subscription row, the family,
  -- every coupling guard, and that this is the one unretired attempt.
  v_decision := public.chat_only_reacquisition_decision(p_business_id);

  IF COALESCE(v_decision->>'decision', 'unavailable')
       NOT IN ('retirement_required', 'resume_live')
     OR v_decision->>'attempt_id' IS DISTINCT FROM v_attempt.id::text
     OR v_decision->>'stripe_subscription_id' IS DISTINCT FROM
          p_stripe_subscription_id
     OR v_decision->>'stripe_customer_id' IS DISTINCT FROM
          p_stripe_customer_id
     OR v_attempt.stripe_subscription_id IS DISTINCT FROM
          p_stripe_subscription_id
     OR (
       v_attempt.stripe_checkout_session_id IS NOT NULL
       AND p_stripe_checkout_session_id IS NOT NULL
       AND v_attempt.stripe_checkout_session_id <>
             p_stripe_checkout_session_id
     ) THEN
    RETURN false;
  END IF;

  IF v_attempt.state = 'completed' THEN
    INSERT INTO public.chat_only_checkout_attempt_retirements (
      attempt_id, business_id, stripe_subscription_id, stripe_customer_id,
      stripe_subscription_status, attempt_state_at_retirement,
      stripe_checkout_session_id, stripe_checkout_session_status, retired_at
    ) VALUES (
      v_attempt.id, p_business_id, p_stripe_subscription_id,
      p_stripe_customer_id, p_stripe_subscription_status, 'completed',
      v_attempt.stripe_checkout_session_id, NULL, v_now
    );
    RETURN true;
  END IF;

  IF v_attempt.state NOT IN ('creating', 'open')
     OR p_stripe_checkout_session_id IS NULL
     OR p_stripe_checkout_session_status IS NULL THEN
    RETURN false;
  END IF;

  INSERT INTO public.chat_only_checkout_attempt_retirements (
    attempt_id, business_id, stripe_subscription_id, stripe_customer_id,
    stripe_subscription_status, attempt_state_at_retirement,
    stripe_checkout_session_id, stripe_checkout_session_status, retired_at
  ) VALUES (
    v_attempt.id, p_business_id, p_stripe_subscription_id,
    p_stripe_customer_id, p_stripe_subscription_status, v_attempt.state,
    p_stripe_checkout_session_id, p_stripe_checkout_session_status, v_now
  );

  IF p_stripe_checkout_session_status = 'expired' THEN
    -- The never-paid subscription identity now lives in the retirement row,
    -- so the attempt closes in the ordinary migration-064 expired shape.
    UPDATE public.chat_only_checkout_attempts
    SET state = 'expired',
        stripe_checkout_session_id = p_stripe_checkout_session_id,
        stripe_subscription_id = NULL,
        claim_expires_at = v_now,
        expired_at = COALESCE(expired_at, v_now),
        updated_at = v_now
    WHERE id = v_attempt.id;
  ELSE
    UPDATE public.chat_only_checkout_attempts
    SET state = 'completed',
        stripe_checkout_session_id = p_stripe_checkout_session_id,
        stripe_customer_id = p_stripe_customer_id,
        claim_expires_at = v_now,
        completed_at = COALESCE(completed_at, v_now),
        updated_at = v_now
    WHERE id = v_attempt.id;
  END IF;

  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.retire_chat_only_checkout_attempt(
  uuid, uuid, text, text, text, text, text
) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.retire_chat_only_checkout_attempt(
  uuid, uuid, text, text, text, text, text
) TO service_role;

-- ---------------------------------------------------------------------------
-- Patch the five existing functions from their live definitions
-- ---------------------------------------------------------------------------

DO $chat_only_resubscribe_patches$
DECLARE
  v_definition text;
  v_needle text;
  v_replacement text;
  v_found integer;
BEGIN
  -- 1. Acquisition: the "new businesses only" pause becomes the shared
  --    decision. Without a retirement row the answer is the same as before.
  v_definition := pg_get_functiondef(
    'public.acquire_chat_only_checkout_attempt(uuid,text,text,uuid)'
      ::regprocedure
  );
  v_needle := $needle$  IF EXISTS (
       SELECT 1
       FROM public.subscriptions AS subscription
       WHERE subscription.business_id = v_business.id
     )
     OR EXISTS (
       SELECT 1
       FROM public.chat_only_checkout_attempts AS historical_attempt
       WHERE historical_attempt.business_id = v_business.id
         AND (
           historical_attempt.state = 'completed'
           OR historical_attempt.stripe_subscription_id IS NOT NULL
         )
     )
     OR v_business.onboarding_selected_plan IS DISTINCT FROM 'chat_only' THEN
    RETURN jsonb_build_object('status', 'unavailable');
  END IF;$needle$;
  v_replacement := $replacement$  -- Re-subscribe: an earlier subscription no longer blocks acquisition once
  -- its Stripe-verified retirement is recorded. The shared decision keeps
  -- every other case unavailable. Independently of that decision, a
  -- subscription row that is anything other than an ended Chat Only row
  -- always blocks a new Checkout.
  IF v_business.onboarding_selected_plan IS DISTINCT FROM 'chat_only'
     OR EXISTS (
       SELECT 1
       FROM public.subscriptions AS subscription
       WHERE subscription.business_id = v_business.id
         AND (
           subscription.plan IS DISTINCT FROM 'chat_only'
           OR subscription.status IS DISTINCT FROM 'canceled'
         )
     )
     OR COALESCE(
          public.chat_only_reacquisition_decision(v_business.id)->>'decision',
          'unavailable'
        ) NOT IN ('first_time', 'resume_live', 'new_generation') THEN
    RETURN jsonb_build_object('status', 'unavailable');
  END IF;$replacement$;
  v_found := (length(v_definition) - length(replace(v_definition, v_needle, '')))
    / length(v_needle);
  IF v_found <> 1 THEN
    RAISE EXCEPTION
      'chat_only_resubscribe_acquire_drift: expected 1 acquisition pause, found %',
      v_found
      USING ERRCODE = '55000';
  END IF;
  EXECUTE replace(v_definition, v_needle, v_replacement);

  -- 2. Chat Only sync wrapper: a retired attempt or subscription is ignored
  --    before any other check, so a late event is acknowledged quietly.
  v_definition := pg_get_functiondef(
    'public.sync_chat_only_subscription_from_attempt(uuid,uuid,text,timestamptz,text,text,text,timestamptz,timestamptz,text,text,boolean,timestamptz)'
      ::regprocedure
  );
  v_needle := $needle$  IF NOT FOUND
     OR v_attempt.state = 'expired'$needle$;
  v_replacement := $replacement$  IF EXISTS (
    SELECT 1
    FROM public.chat_only_checkout_attempt_retirements AS retirement
    WHERE retirement.attempt_id = p_attempt_id
       OR retirement.stripe_subscription_id = p_stripe_subscription_id
  ) THEN
    RETURN false;
  END IF;

$replacement$ || v_needle;
  v_found := (length(v_definition) - length(replace(v_definition, v_needle, '')))
    / length(v_needle);
  IF v_found <> 1 THEN
    RAISE EXCEPTION
      'chat_only_resubscribe_sync_wrapper_drift: expected 1 attempt check, found %',
      v_found
      USING ERRCODE = '55000';
  END IF;
  EXECUTE replace(v_definition, v_needle, v_replacement);

  -- 3. Shared subscription writer: the same fence at the single place every
  --    plan's subscription row is written, whatever path reaches it.
  v_definition := pg_get_functiondef(
    'public.sync_stripe_subscription_if_business_active(uuid,text,text,text,text,timestamptz,timestamptz,text,text,text,timestamptz,boolean,timestamptz)'
      ::regprocedure
  );
  v_needle :=
    ' SELECT * INTO s FROM public.subscriptions WHERE business_id=p_business_id;';
  v_replacement := v_needle || $replacement$
 IF EXISTS(SELECT 1 FROM public.chat_only_checkout_attempt_retirements r WHERE r.stripe_subscription_id=p_stripe_subscription_id) THEN RETURN false; END IF;$replacement$;
  v_found := (length(v_definition) - length(replace(v_definition, v_needle, '')))
    / length(v_needle);
  IF v_found <> 1 THEN
    RAISE EXCEPTION
      'chat_only_resubscribe_sync_writer_drift: expected 1 subscription read, found %',
      v_found
      USING ERRCODE = '55000';
  END IF;
  EXECUTE replace(v_definition, v_needle, v_replacement);

  -- 4. Tombstone purge: a retired attempt needs no cancel action, because
  --    Stripe already reported its subscription as terminal.
  v_definition := pg_get_functiondef(
    'public.purge_chat_only_checkout_attempts_on_tombstone()'::regprocedure
  );
  v_needle := $needle$      AND attempt.stripe_subscription_id IS NOT NULL
      AND NOT EXISTS ($needle$;
  v_replacement := $replacement$      AND attempt.stripe_subscription_id IS NOT NULL
      AND NOT EXISTS (
        SELECT 1
        FROM public.chat_only_checkout_attempt_retirements AS retirement
        WHERE retirement.attempt_id = attempt.id
      )
      AND NOT EXISTS ($replacement$;
  v_found := (length(v_definition) - length(replace(v_definition, v_needle, '')))
    / length(v_needle);
  IF v_found <> 1 THEN
    RAISE EXCEPTION
      'chat_only_resubscribe_purge_drift: expected 1 cancel-authority check, found %',
      v_found
      USING ERRCODE = '55000';
  END IF;
  EXECUTE replace(v_definition, v_needle, v_replacement);

  -- 5. Past-due marker: it is keyed by Stripe customer, not subscription, and
  --    is used for a failed invoice that names no subscription. A row that
  --    still describes a retired subscription must stay ended: nothing could
  --    ever move it back, because that subscription can no longer write.
  v_definition := pg_get_functiondef(
    'public.mark_stripe_subscription_past_due_if_business_active(text,timestamptz)'
      ::regprocedure
  );
  v_needle := $needle$    AND subscription.stripe_customer_id = p_stripe_customer_id
    AND business.deleted_at IS NULL
    AND business.billing_mode = 'stripe';$needle$;
  v_replacement := $replacement$    AND subscription.stripe_customer_id = p_stripe_customer_id
    AND business.deleted_at IS NULL
    AND business.billing_mode = 'stripe'
    AND NOT EXISTS (
      SELECT 1
      FROM public.chat_only_checkout_attempt_retirements AS retirement
      WHERE retirement.stripe_subscription_id =
              subscription.stripe_subscription_id
    );$replacement$;
  v_found := (length(v_definition) - length(replace(v_definition, v_needle, '')))
    / length(v_needle);
  IF v_found <> 1 THEN
    RAISE EXCEPTION
      'chat_only_resubscribe_past_due_marker_drift: expected 1 guarded update, found %',
      v_found
      USING ERRCODE = '55000';
  END IF;
  EXECUTE replace(v_definition, v_needle, v_replacement);
END;
$chat_only_resubscribe_patches$;

COMMENT ON TABLE public.chat_only_checkout_attempt_retirements IS
  'Append-only proof that the Stripe subscription of a Chat Only Checkout attempt was re-read from Stripe in a terminal status. A retired subscription can never write again; removed only with its attempt at permanent account cleanup.';
COMMENT ON FUNCTION public.chat_only_reacquisition_decision(uuid) IS
  'Read-only decision for a second or later Chat Only Checkout generation: first_time, resume_live, retirement_required, new_generation, or unavailable with a reason.';
COMMENT ON FUNCTION public.retire_chat_only_checkout_attempt(
  uuid, uuid, text, text, text, text, text
) IS
  'Records that Stripe reported an attempt''s subscription as canceled or incomplete_expired, re-checking every local binding under the business lock.';
COMMENT ON FUNCTION public.acquire_chat_only_checkout_attempt(
  uuid, text, text, uuid
) IS
  'Acquires or recovers the one live Chat Only Checkout attempt under the business mutex. A later generation requires every earlier subscription to be retired.';

COMMIT;
