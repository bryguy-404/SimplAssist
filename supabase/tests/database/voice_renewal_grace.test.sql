BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SET LOCAL search_path=public,extensions;
SELECT no_plan();

-- Every account starts as a verified Pro subscriber whose PAID month ended
-- `ended_ago` before now() (a negative value means it has not ended yet).
-- now() is fixed for this transaction, so every boundary below is exact.
CREATE TEMP TABLE acct(n integer PRIMARY KEY,b uuid,o uuid,sid text,cid text,e timestamptz);
CREATE FUNCTION pg_temp.subscriber(n integer,ended_ago interval,p_paid boolean DEFAULT true,p_included integer DEFAULT 6000,
  p_business uuid DEFAULT gen_random_uuid()) RETURNS void LANGUAGE plpgsql AS $$
DECLARE b uuid:=p_business; o uuid:=gen_random_uuid(); op uuid:=gen_random_uuid();
  sid text:='sub_grace'||n; cid text:='cus_grace'||n; e timestamptz:=now()-ended_ago; s timestamptz:=now()-ended_ago-interval '30 days';
BEGIN
  INSERT INTO auth.users(id,email) VALUES(o,'voice-grace-'||n||'@example.test');
  INSERT INTO public.businesses(id,owner_id,name,business_type,slug) VALUES(b,o,'Renewal grace','general','voice-grace-'||n);
  INSERT INTO public.phone_numbers(business_id,phone_number,telnyx_phone_number_id,is_active)
    VALUES(b,'+15555552'||lpad(n::text,3,'0'),'grace-number-'||n,true);
  INSERT INTO public.subscriptions(business_id,stripe_customer_id,stripe_subscription_id,plan,status,current_period_start,current_period_end)
    VALUES(b,cid,sid,'full','active',s,e);
  INSERT INTO public.sms_billing_operations(id,business_id,owner_id,kind,state,target_plan,target_price_id,stripe_customer_id,stripe_subscription_id,
    source_fingerprint,created_at,expires_at,confirmed_at,applied_at,invoice_id,payment_effective_at,payment_verified_at)
    VALUES(op,b,o,'checkout','applied','full','price_grace',cid,sid,repeat('a',64),s,s+interval '1 day',s,s,'in_grace_first'||n,s,s);
  INSERT INTO public.voice_commercial_settings(business_id,primary_response) VALUES(b,'voice');
  INSERT INTO public.voice_billing_projection(business_id,subscription_id,requested_revision,applied_revision,plan,status,period_start,period_end,verified_at,entitlement_operation_id)
    VALUES(b,sid,1,1,'full','active',s,e,s,op);
  IF p_paid THEN
    INSERT INTO public.voice_billing_payments(invoice_id,business_id,subscription_id,customer_id,period_start,period_end,paid_at)
      VALUES('in_grace_old'||n,b,sid,cid,s,e,s);
  END IF;
  INSERT INTO public.voice_allowance_periods(business_id,subscription_id,period_start,period_end,included_seconds,grant_effective_at)
    VALUES(b,sid,s,e,p_included,s);
  INSERT INTO acct VALUES(n,b,o,sid,cid,e);
END $$;
-- One Stripe subscription event: take a ticket, mirror Stripe's current
-- object into subscriptions, apply it. The renewing month is [e, e+30 days).
CREATE FUNCTION pg_temp.stripe_event(p_n integer,p_status text DEFAULT 'active',p_plan text DEFAULT 'full',p_rolled boolean DEFAULT true) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE a acct; rev bigint; ps timestamptz; pe timestamptz;
BEGIN
  SELECT * INTO a FROM acct WHERE n=p_n;
  ps:=CASE WHEN p_rolled THEN a.e ELSE a.e-interval '30 days' END; pe:=ps+interval '30 days';
  rev:=public.begin_voice_billing_reconciliation(a.b,a.sid,a.cid);
  UPDATE public.subscriptions SET plan=p_plan,status=p_status,current_period_start=ps,current_period_end=pe WHERE business_id=a.b;
  RETURN public.apply_voice_billing_projection(a.b,rev,a.sid,p_plan,p_status,ps,pe,false,now());
END $$;
-- Stripe's invoice.payment_succeeded for the renewing month.
CREATE FUNCTION pg_temp.stripe_paid(p_n integer) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE a acct; rev bigint;
BEGIN
  SELECT * INTO a FROM acct WHERE n=p_n;
  rev:=public.begin_voice_billing_reconciliation(a.b,a.sid,a.cid);
  UPDATE public.subscriptions SET status='active' WHERE business_id=a.b;
  IF NOT public.record_voice_billing_payment(a.b,rev,a.sid,a.cid,'in_grace_new'||p_n,a.e,a.e+interval '30 days',now()) THEN RETURN false; END IF;
  RETURN public.apply_voice_billing_projection(a.b,rev,a.sid,'full','active',a.e,a.e+interval '30 days',false,now());
END $$;
CREATE FUNCTION pg_temp.reason(p_n integer) RETURNS text LANGUAGE sql AS $$
  SELECT public.voice_commercial_access_reason((SELECT b FROM acct WHERE n=p_n)) $$;
CREATE FUNCTION pg_temp.months(p_n integer) RETURNS integer LANGUAGE sql AS $$
  SELECT count(*)::integer FROM public.voice_allowance_periods WHERE business_id=(SELECT b FROM acct WHERE n=p_n) $$;
CREATE FUNCTION pg_temp.grants(p_n integer) RETURNS integer LANGUAGE sql AS $$
  SELECT count(*)::integer FROM public.voice_commercial_audit WHERE business_id=(SELECT b FROM acct WHERE n=p_n) AND kind='renewal_grace_grant' $$;
CREATE FUNCTION pg_temp.new_month(p_n integer) RETURNS public.voice_allowance_periods LANGUAGE sql AS $$
  SELECT x FROM public.voice_allowance_periods x JOIN acct a ON a.b=x.business_id WHERE a.n=p_n AND x.period_start=a.e $$;

UPDATE public.voice_rollout_control SET enabled=true,max_concurrent_calls=4;
SELECT pg_temp.subscriber(1,interval '10 minutes');
SELECT pg_temp.subscriber(2,interval '10 minutes');
SELECT pg_temp.subscriber(3,interval '7 hours');
SELECT pg_temp.subscriber(4,interval '10 minutes',false);
SELECT pg_temp.subscriber(5,interval '61 minutes');
SELECT pg_temp.subscriber(6,interval '10 minutes');
SELECT pg_temp.subscriber(7,interval '10 minutes');
SELECT pg_temp.subscriber(8,interval '10 minutes');
SELECT pg_temp.subscriber(9,interval '10 minutes');
SELECT pg_temp.subscriber(10,interval '10 minutes',true,30);
SELECT pg_temp.subscriber(11,interval '10 minutes');
SELECT pg_temp.subscriber(12,-interval '10 days');
-- The private pilot is pinned to one business by a table constraint.
SELECT pg_temp.subscriber(13,interval '10 minutes',true,6000,'ea848911-ef72-44a6-8cf3-c47b3959be26');
SELECT pg_temp.subscriber(14,interval '10 minutes');

-- The migration patched the live definitions; nothing earlier was lost.
SELECT ok(pg_get_functiondef('public.voice_commercial_access_reason(uuid)'::regprocedure) LIKE '%public.get_business_effective_service_plan(p_business_id,p.plan)%',
  'delivered-service check added by 091 survives the patch');
SELECT ok(pg_get_functiondef('public.voice_commercial_access_reason(uuid)'::regprocedure) LIKE '%p.period_end<=now()%',
  'original fail-closed block is still present');
SELECT is(public.voice_renewal_grace_window(),interval '6 hours','renewal grace is six hours');
SELECT is(public.voice_renewal_leftover_window(),interval '1 hour','leftover minutes are usable for one hour only');
SELECT ok(NOT bool_or(has_function_privilege(r,f,'EXECUTE')),'owners and visitors cannot call the grace helpers')
  FROM unnest(ARRAY['anon','authenticated']) r, unnest(ARRAY['public.voice_renewal_grace_window()','public.voice_renewal_leftover_window()',
    'public.voice_period_settled(uuid,text,timestamptz)','public.voice_renewal_grace_applies(uuid)']) f;
SELECT ok(has_function_privilege('service_role','public.voice_renewal_grace_applies(uuid)','EXECUTE'),'the server can evaluate grace');

-- An ordinary paid month is unaffected.
SELECT is(pg_temp.reason(12),NULL::text,'paid current month stays eligible');
SELECT ok(pg_temp.stripe_event(12,'active','full',false),'mid-month Stripe event applies');
SELECT is(pg_temp.months(12),1,'mid-month event opens no extra month');
SELECT is(pg_temp.grants(12),0,'mid-month event records no grace grant');

-- 1. The normal renewal. Before Stripe's renewal reaches us, calls use what
-- was left of the paid month.
SELECT is(pg_temp.reason(1),NULL::text,'paid month just ended: voice keeps answering');
CREATE TEMP TABLE calls(k text PRIMARY KEY,id uuid);
INSERT INTO calls SELECT 'leftover',(public.admit_voice_commercial(b,'grace-call-1a','grace-session-1a','+15555559001','+15555552001',true)).id FROM acct WHERE n=1;
SELECT is((SELECT response_mode FROM public.voice_sessions WHERE id=(SELECT id FROM calls WHERE k='leftover')),'voice','call before rollover is answered by voice');
SELECT is((SELECT period_id FROM public.voice_customer_usage WHERE call_key=(SELECT id FROM calls WHERE k='leftover')),
  (SELECT x.id FROM public.voice_allowance_periods x JOIN acct a ON a.b=x.business_id WHERE a.n=1 AND x.period_end=a.e),
  'call before rollover is charged to the month that was already paid');
-- Stripe starts the new month; its invoice is still a draft.
SELECT public.begin_voice_billing_reconciliation(b,sid,cid) FROM acct WHERE n=1;
SELECT is(pg_temp.reason(1),'billing_pending','an in-flight Stripe read still fails closed');
UPDATE public.voice_billing_projection SET requested_revision=applied_revision WHERE business_id=(SELECT b FROM acct WHERE n=1);
SELECT ok(pg_temp.stripe_event(1),'unpaid renewal applies');
SELECT is(pg_temp.months(1),2,'renewing month is opened before payment');
SELECT is((pg_temp.new_month(1)).included_seconds,6000,'renewing month has the normal 100 minutes, no more');
SELECT is((pg_temp.new_month(1)).grant_effective_at,(SELECT e FROM acct WHERE n=1),'early grant is dated at the month start, like a paid grant');
SELECT is(pg_temp.grants(1),1,'early grant is audited');
SELECT ok(NOT EXISTS(SELECT 1 FROM public.voice_billing_payments p JOIN acct a ON a.b=p.business_id WHERE a.n=1 AND p.period_start=a.e),'no payment proof was invented');
SELECT is(pg_temp.reason(1),NULL::text,'draft-invoice hour: voice keeps answering');
INSERT INTO calls SELECT 'grace',(public.admit_voice_commercial(b,'grace-call-1b','grace-session-1b','+15555559002','+15555552001',true)).id FROM acct WHERE n=1;
SELECT is((SELECT response_mode FROM public.voice_sessions WHERE id=(SELECT id FROM calls WHERE k='grace')),'voice','call in the draft-invoice hour is answered by voice');
SELECT is((SELECT period_id FROM public.voice_customer_usage WHERE call_key=(SELECT id FROM calls WHERE k='grace')),(pg_temp.new_month(1)).id,
  'grace call is charged to the NEW month');
SELECT is((public.get_voice_commercial_summary((SELECT b FROM acct WHERE n=1))->>'period_id')::uuid,(pg_temp.new_month(1)).id,'owner sees the new month');
SELECT is((public.get_voice_commercial_summary((SELECT b FROM acct WHERE n=1))->>'available_seconds')::numeric,5400::numeric,'grace call already reduces the new month');
-- A second Stripe event inside the window repeats nothing.
SELECT ok(pg_temp.stripe_event(1),'second unpaid event applies');
SELECT is(pg_temp.months(1),2,'second event opens no further month');
SELECT is(pg_temp.grants(1),1,'second event writes no second audit row');
-- The payment lands about an hour later.
SELECT ok(pg_temp.stripe_paid(1),'paid renewal applies');
SELECT is(pg_temp.months(1),2,'payment adds no second allowance for the month');
SELECT is((pg_temp.new_month(1)).included_seconds,6000,'payment does not top the month up');
SELECT is((public.get_voice_commercial_summary((SELECT b FROM acct WHERE n=1))->>'available_seconds')::numeric,5400::numeric,
  'grace usage stays counted after payment: no free minutes, no double count');
SELECT is((public.get_voice_commercial_summary((SELECT b FROM acct WHERE n=1))->>'held_seconds')::numeric,600::numeric,'the grace call is held exactly once');
SELECT is(pg_temp.reason(1),NULL::text,'paid renewal is eligible');
SELECT ok(public.voice_period_settled(b,sid,e+interval '30 days'),'the renewed month is now settled for the next renewal') FROM acct WHERE n=1;

-- 2. The renewal payment fails: voice stops as soon as Stripe says past_due.
SELECT ok(pg_temp.stripe_event(2),'unpaid renewal applies');
SELECT is(pg_temp.reason(2),NULL::text,'grace before the charge is attempted');
SELECT ok(pg_temp.stripe_event(2,'past_due'),'failed payment applies');
SELECT is(pg_temp.reason(2),'payment_required','failed renewal payment ends grace immediately');
SELECT ok(NOT public.voice_period_settled(b,sid,e+interval '30 days'),'an unpaid month can never justify the next grace') FROM acct WHERE n=2;
SELECT ok(pg_temp.stripe_paid(2),'late payment of the same invoice applies');
SELECT is(pg_temp.months(2),2,'late payment reuses the month opened during grace');
SELECT is(pg_temp.reason(2),NULL::text,'late payment restores voice');

-- 3. Stripe's renewal reaches us after the window: nothing is opened early.
SELECT ok(pg_temp.stripe_event(3),'late unpaid renewal applies');
SELECT is(pg_temp.months(3),1,'expired window opens no month');
SELECT is(pg_temp.reason(3),'billing_pending','expired window is not eligible');
INSERT INTO public.voice_allowance_periods(business_id,subscription_id,period_start,period_end,included_seconds,grant_effective_at)
  SELECT b,sid,e,e+interval '30 days',6000,e FROM acct WHERE n=3;
SELECT is(pg_temp.reason(3),'billing_pending','an allowance row alone never extends the window');

-- 4. The month that just ended was never paid.
SELECT is(pg_temp.reason(4),'billing_pending','unpaid ended month gets no leftover use');
SELECT ok(pg_temp.stripe_event(4),'unpaid renewal after an unpaid month applies');
SELECT is(pg_temp.months(4),1,'no early month without a paid month before it');
SELECT is(pg_temp.reason(4),'billing_pending','no grace without a paid month before it');
-- Payment evidence for a different month does not count.
INSERT INTO public.voice_billing_payments(invoice_id,business_id,subscription_id,customer_id,period_start,period_end,paid_at)
  SELECT 'in_grace_other4',b,sid,cid,e-interval '60 days',e-interval '30 days',e-interval '60 days' FROM acct WHERE n=4;
SELECT ok(NOT public.voice_period_settled(b,sid,e),'payment and allowance must be for the same month') FROM acct WHERE n=4;

-- 5. Leftover minutes are usable for one hour only; grace itself lasts six.
SELECT is(pg_temp.reason(5),'billing_pending','leftover minutes stop one hour after the month ends');
SELECT ok(pg_temp.stripe_event(5),'renewal inside the six-hour window applies');
SELECT is(pg_temp.months(5),2,'renewing month still opens inside six hours');
SELECT is(pg_temp.reason(5),NULL::text,'grace still applies inside six hours');

-- 6. A subscription set to cancel at month end gets nothing.
UPDATE public.subscriptions SET cancel_at_period_end=true WHERE business_id=(SELECT b FROM acct WHERE n=6);
SELECT is(pg_temp.reason(6),'billing_pending','cancelling subscription gets no leftover use');
UPDATE public.subscriptions SET cancel_at_period_end=false WHERE business_id=(SELECT b FROM acct WHERE n=6);
UPDATE public.voice_billing_projection SET cancel_at_period_end=true WHERE business_id=(SELECT b FROM acct WHERE n=6);
SELECT is(pg_temp.reason(6),'billing_pending','either cancellation flag is enough to deny');
UPDATE public.voice_billing_projection SET cancel_at_period_end=false WHERE business_id=(SELECT b FROM acct WHERE n=6);
SELECT is(pg_temp.reason(6),NULL::text,'without a cancellation the same account is eligible');

-- 7. A downgrade that is scheduled or still being written gets nothing.
INSERT INTO public.sms_billing_operations(business_id,owner_id,kind,state,target_plan,target_price_id,source_fingerprint,expires_at)
  SELECT b,o,'downgrade','scheduled','sms_and_chat','price_grace_down',repeat('b',64),now()+interval '1 day' FROM acct WHERE n=7;
SELECT is(pg_temp.reason(7),'billing_pending','scheduled downgrade gets no leftover use');
UPDATE public.sms_billing_operations SET state='confirming' WHERE business_id=(SELECT b FROM acct WHERE n=7) AND kind='downgrade';
SELECT is(pg_temp.reason(7),'billing_pending','downgrade mid-confirmation gets no leftover use');
UPDATE public.sms_billing_operations SET state='pending' WHERE business_id=(SELECT b FROM acct WHERE n=7) AND kind='downgrade';
SELECT is(pg_temp.reason(7),'billing_pending','pending downgrade gets no leftover use');
UPDATE public.sms_billing_operations SET state='expired' WHERE business_id=(SELECT b FROM acct WHERE n=7) AND kind='downgrade';
SELECT is(pg_temp.reason(7),NULL::text,'an abandoned downgrade no longer blocks');

-- 8. The plan is no longer Pro when the new month starts.
SELECT ok(pg_temp.stripe_event(8,'active','sms_and_chat'),'downgraded renewal applies');
SELECT is(pg_temp.months(8),1,'non-Pro renewal opens no voice month');
SELECT is(pg_temp.reason(8),'plan_required','non-Pro renewal has no voice');

-- 9. Accounts not billed through Stripe never pass.
SELECT is(pg_temp.reason(9),NULL::text,'baseline: Stripe-billed account is eligible');
ALTER TABLE public.businesses DISABLE TRIGGER USER;
UPDATE public.businesses SET billing_mode='comped',partner_plan='full' WHERE id=(SELECT b FROM acct WHERE n=9);
ALTER TABLE public.businesses ENABLE TRIGGER USER;
SELECT is(pg_temp.reason(9),'billing_pending','comped account gains no grace');

-- 10. Nothing left of the ended month: no borrowed minutes before rollover.
SELECT is(pg_temp.reason(10),NULL::text,'eligible, but only for what is left');
INSERT INTO calls SELECT 'empty',(public.admit_voice_commercial(b,'grace-call-10','grace-session-10','+15555559003','+15555552010',true)).id FROM acct WHERE n=10;
SELECT is((SELECT response_mode||':'||outcome FROM public.voice_sessions WHERE id=(SELECT id FROM calls WHERE k='empty')),'text:minutes_unavailable',
  'an exhausted ended month is not topped up before the new month exists');

-- 11. Only an already verified Pro subscription can renew into grace.
UPDATE public.voice_billing_projection SET verified_at=NULL WHERE business_id=(SELECT b FROM acct WHERE n=11);
SELECT ok(pg_temp.stripe_event(11),'unverified projection synchronizes');
SELECT is(pg_temp.months(11),1,'an unverified projection opens no month early');
SELECT is(pg_temp.grants(11),0,'an unverified projection records no grace grant');

-- 13. The private pilot and operational stops are unaffected by grace.
INSERT INTO public.voice_pilot_settings(business_id,enabled) SELECT b,true FROM acct WHERE n=13;
SELECT is(pg_temp.reason(13),'rollout_closed','active pilot never uses commercial grace');
UPDATE public.businesses SET ai_replies_paused_at=now() WHERE id=(SELECT b FROM acct WHERE n=14);
SELECT is(pg_temp.reason(14),'temporarily_unavailable','a paused account is not answered during grace');
UPDATE public.businesses SET ai_replies_paused_at=NULL WHERE id=(SELECT b FROM acct WHERE n=14);
UPDATE public.voice_rollout_control SET emergency_stop=true;
SELECT is(pg_temp.reason(14),'rollout_closed','the emergency stop overrides grace');
UPDATE public.voice_rollout_control SET emergency_stop=false;

-- The documented off switch: a zero window restores the old behaviour at once.
SELECT is(pg_temp.reason(5),NULL::text,'baseline: account 5 is inside renewal grace');
SELECT is(pg_temp.reason(6),NULL::text,'baseline: account 6 is using leftover minutes');
CREATE OR REPLACE FUNCTION public.voice_renewal_grace_window() RETURNS interval
LANGUAGE sql STABLE SET search_path='' AS $$ SELECT interval '0' $$;
CREATE OR REPLACE FUNCTION public.voice_renewal_leftover_window() RETURNS interval
LANGUAGE sql STABLE SET search_path='' AS $$ SELECT interval '0' $$;
SELECT is(pg_temp.reason(5),'billing_pending','zero grace window: unpaid renewal waits for payment again');
SELECT is(pg_temp.reason(6),'billing_pending','zero leftover window: ended month stops answering again');
SELECT is(pg_temp.reason(1),NULL::text,'zero windows leave a paid month untouched');
SELECT ok(pg_temp.stripe_event(14),'renewal with grace switched off applies');
SELECT is(pg_temp.months(14),1,'grace switched off opens no month early');
SELECT ok(NOT has_function_privilege('authenticated','public.voice_renewal_grace_window()','EXECUTE'),'replacing a window keeps it private');

SELECT * FROM finish();
ROLLBACK;
