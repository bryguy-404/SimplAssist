-- Renewal grace for paid commercial voice (Pro / "full").
--
-- Stripe advances a renewing subscription to its new month immediately, but
-- holds the renewal invoice as a draft for about an hour before charging.
-- Until now the access check demanded a paid invoice for the CURRENT month,
-- so every paying account lost AI answering for that hour, every month.
--
-- This keeps voice answering for a short, bounded window after a PAID month
-- ends, without free minutes and without moving any accounting row:
--   A. Stripe has started the new month, invoice not paid yet: the new
--      month's allowance row is opened early (the identical row the paid
--      path would create), so calls are counted in the new month from the
--      first second. When the payment lands, ON CONFLICT DO NOTHING keeps it.
--   B. The paid month has ended and Stripe's renewal has not reached us yet:
--      calls draw only on what was left of that paid month, briefly.
-- A failed payment turns the subscription past_due, which the unchanged
-- status check denies immediately. Grace always requires the month just
-- ended to be settled (verified payment + allowance), so it cannot chain.
--
-- No new tables. Call admission, settlement and the immutable accounting
-- guards are untouched. Existing functions are patched from their LIVE
-- definitions (the 091 pattern) so the line 091 added is preserved; any drift
-- aborts the whole transaction with nothing applied.
BEGIN;

-- Each number lives in exactly one place. STABLE, not IMMUTABLE, so the value
-- is read on every check and never folded into a cached plan: replacing
-- either function (for example with interval '0', which switches that part of
-- grace off and restores the previous behaviour exactly) takes effect at once.
CREATE FUNCTION public.voice_renewal_grace_window() RETURNS interval
LANGUAGE sql STABLE SET search_path='' AS $$ SELECT interval '6 hours' $$;
CREATE FUNCTION public.voice_renewal_leftover_window() RETURNS interval
LANGUAGE sql STABLE SET search_path='' AS $$ SELECT interval '1 hour' $$;

-- True only when ONE billing month ending at p_period_end has both verified
-- payment evidence and its allowance grant, bound to the account's canonical
-- Stripe subscription and customer.
CREATE FUNCTION public.voice_period_settled(p_business_id uuid,p_subscription_id text,p_period_end timestamptz) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
  SELECT EXISTS(SELECT 1 FROM public.voice_billing_payments pay
    JOIN public.subscriptions s ON s.business_id=pay.business_id AND s.stripe_subscription_id=pay.subscription_id
      AND s.stripe_customer_id=pay.customer_id
    JOIN public.voice_allowance_periods a ON a.business_id=pay.business_id AND a.subscription_id=pay.subscription_id
      AND a.period_start=pay.period_start AND a.period_end=pay.period_end
    WHERE pay.business_id=p_business_id AND pay.subscription_id=p_subscription_id AND pay.period_end=p_period_end);
$$;

-- Consulted by voice_commercial_access_reason only after its business,
-- rollout, revision, plan, delivered-service, paid-authority and status
-- checks have passed. It repeats the projection checks so it stays fail
-- closed if it is ever called on its own.
CREATE FUNCTION public.voice_renewal_grace_applies(p_business_id uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE p public.voice_billing_projection; s public.subscriptions;
BEGIN
  SELECT * INTO p FROM public.voice_billing_projection WHERE business_id=p_business_id;
  IF p.business_id IS NULL OR p.applied_revision<>p.requested_revision OR p.verified_at IS NULL
    OR p.plan IS DISTINCT FROM 'full' OR p.status IS DISTINCT FROM 'active'
    OR p.period_start IS NULL OR p.period_end IS NULL OR p.period_start>now() THEN RETURN false; END IF;
  -- Same source binding as the paid path: Stripe-billed, and the canonical
  -- subscription row agrees with the projection exactly.
  SELECT sub.* INTO s FROM public.subscriptions sub JOIN public.businesses b ON b.id=sub.business_id
    WHERE b.id=p_business_id AND b.billing_mode='stripe' AND sub.stripe_subscription_id=p.subscription_id
      AND sub.plan=p.plan AND sub.status=p.status
      AND sub.current_period_start=p.period_start AND sub.current_period_end=p.period_end;
  IF s.business_id IS NULL THEN RETURN false; END IF;
  IF NOT EXISTS(SELECT 1 FROM public.voice_allowance_periods a WHERE a.business_id=p_business_id AND a.subscription_id=p.subscription_id
      AND a.period_start=p.period_start AND a.period_end=p.period_end) THEN RETURN false; END IF;
  IF p.period_end>now() THEN
    -- A. New month started; its invoice is still Stripe's draft. The month
    -- immediately before it must be settled.
    RETURN now()<p.period_start+public.voice_renewal_grace_window()
      AND public.voice_period_settled(p_business_id,p.subscription_id,p.period_start);
  END IF;
  -- B. Paid month ended; Stripe's renewal has not been applied yet. Never for
  -- a subscription that is ending or leaving Pro at this boundary. An
  -- unfinished downgrade counts even before it is recorded as scheduled.
  RETURN now()<p.period_end+public.voice_renewal_leftover_window()
    AND NOT p.cancel_at_period_end AND NOT COALESCE(s.cancel_at_period_end,false)
    AND public.voice_period_settled(p_business_id,p.subscription_id,p.period_end)
    AND NOT EXISTS(SELECT 1 FROM public.sms_billing_operations o WHERE o.business_id=p_business_id
      AND o.kind='downgrade' AND o.state IN ('confirming','pending','scheduled'));
END $$;

DO $renewal_grace$
DECLARE definition text; needle text; found integer;
BEGIN
  -- 1. Open the renewing month's allowance early. The paid branch is
  -- untouched; this ELSIF can only follow it. old.verified_at is reset by
  -- every checkout/upgrade/replacement path, so only a plain renewal of an
  -- already verified Pro subscription can reach it.
  SELECT pg_get_functiondef('public.apply_voice_billing_projection(uuid,bigint,text,text,text,timestamptz,timestamptz,boolean,timestamptz)'::regprocedure) INTO definition;
  needle:='ON CONFLICT(business_id,subscription_id,period_start) DO NOTHING;';
  found:=(length(definition)-length(replace(definition,needle,'')))/length(needle);
  IF found<>1 OR position('voice_renewal_grace_window' IN definition)>0 THEN
    RAISE EXCEPTION 'voice_renewal_grace_projection_drift expected 1 found %',found; END IF;
  EXECUTE replace(definition,needle,needle||E'\n'||
    $patch$  ELSIF p_plan='full' AND p_status='active' AND p_period_start<=now() AND p_period_end>now()
    AND now()<p_period_start+public.voice_renewal_grace_window()
    AND old.plan='full' AND old.verified_at IS NOT NULL
    AND (old.period_end=p_period_start OR old.period_start=p_period_start)
    AND public.voice_paid_authority_current(p_business_id,p_subscription_id)
    AND public.voice_period_settled(p_business_id,p_subscription_id,p_period_start) THEN
    -- Renewal grace: the month just ended was paid and Stripe has started the
    -- next one, but holds its invoice as a draft for about an hour. Open the
    -- same full grant the paid branch would create, so calls answered in that
    -- hour are counted in this month. A later payment adds nothing.
    INSERT INTO public.voice_allowance_periods(business_id,subscription_id,period_start,period_end,included_seconds,grant_effective_at)
      VALUES(p_business_id,p_subscription_id,p_period_start,p_period_end,6000,p_period_start)
      ON CONFLICT(business_id,subscription_id,period_start) DO NOTHING;
    IF FOUND THEN
      INSERT INTO public.voice_commercial_audit(business_id,kind,details) VALUES(p_business_id,'renewal_grace_grant',
        jsonb_build_object('subscription_id',p_subscription_id,'period_start',p_period_start,'period_end',p_period_end,'revision',p_revision));
    END IF;$patch$);

  -- 2. Let the access check consult the grace rule. Everything before this
  -- line, and the original fail-closed block after it, stay exactly as they
  -- are in production (including the delivered-service line 091 inserted).
  SELECT pg_get_functiondef('public.voice_commercial_access_reason(uuid)'::regprocedure) INTO definition;
  needle:='IF p.status IS DISTINCT FROM ''active'' THEN RETURN ''payment_required''; END IF;';
  found:=(length(definition)-length(replace(definition,needle,'')))/length(needle);
  IF found<>1 OR position('voice_renewal_grace_applies' IN definition)>0
    OR position('public.get_business_effective_service_plan(p_business_id,p.plan)' IN definition)=0
    OR position('p.period_end<=now()' IN definition)=0 THEN
    RAISE EXCEPTION 'voice_renewal_grace_access_drift expected 1 found %',found; END IF;
  EXECUTE replace(definition,needle,needle||E'\n'||
    $patch$  -- Bounded renewal grace; see voice_renewal_grace_applies.
  IF public.voice_renewal_grace_applies(p_business_id) THEN RETURN NULL; END IF;$patch$);
END $renewal_grace$;

-- New functions are executable by PUBLIC by default. Only the server may
-- call these; owners can never evaluate or probe billing proof.
REVOKE ALL ON FUNCTION public.voice_renewal_grace_window(),public.voice_renewal_leftover_window(),
  public.voice_period_settled(uuid,text,timestamptz),public.voice_renewal_grace_applies(uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.voice_renewal_grace_window(),public.voice_renewal_leftover_window(),
  public.voice_period_settled(uuid,text,timestamptz),public.voice_renewal_grace_applies(uuid) TO service_role;
COMMIT;
