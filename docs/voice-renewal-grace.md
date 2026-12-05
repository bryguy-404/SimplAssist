# Voice renewal grace: run sheet

Written 2026-12-04 against production commit `9d1978d`. Nothing here has been applied, committed or deployed.

## What this fixes

Stripe starts a renewing customer's new month straight away but waits about an hour before charging the card. Our voice gate wanted a paid invoice for the current month, so every Pro customer with voice on lost AI answering for about an hour at each monthly renewal (callers got voicemail plus a text).

After this change, for up to **6 hours** after a paid month ends the AI keeps answering, as long as the subscription is still active, still Pro, not set to cancel and not being downgraded.

- Once Stripe says the new month has started, that month's 100 minutes open early and grace calls count against them. When the payment lands nothing is added or moved.
- Before Stripe says so (normally seconds), calls use only what was left of the paid month, for at most **1 hour**.
- If the renewal payment fails, Stripe marks the subscription past due and voice stops at once, as it does today.

The change is database only: `supabase/migrations/20261204050656_voice_renewal_grace.sql`. No app deploy is needed.

## 1. Pre-check (read-only, run first)

**Query A. Is production in the shape the migration expects?**

```sql
SELECT
  EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'public' AND p.proname = 'voice_renewal_grace_applies') AS already_applied,
  (length(a.def) - length(replace(a.def, 'ON CONFLICT(business_id,subscription_id,period_start) DO NOTHING;', '')))
    / length('ON CONFLICT(business_id,subscription_id,period_start) DO NOTHING;') = 1 AS projection_ok,
  (length(r.def) - length(replace(r.def, $n$IF p.status IS DISTINCT FROM 'active' THEN RETURN 'payment_required'; END IF;$n$, '')))
    / length($n$IF p.status IS DISTINCT FROM 'active' THEN RETURN 'payment_required'; END IF;$n$) = 1 AS access_ok,
  position('public.get_business_effective_service_plan(p_business_id,p.plan)' IN r.def) > 0 AS has_091_line,
  position('p.period_end<=now()' IN r.def) > 0 AS has_original_block
FROM (SELECT pg_get_functiondef('public.apply_voice_billing_projection(uuid,bigint,text,text,text,timestamptz,timestamptz,boolean,timestamptz)'::regprocedure) AS def) a,
     (SELECT pg_get_functiondef('public.voice_commercial_access_reason(uuid)'::regprocedure) AS def) r;
```

Expected: `already_applied = false` and the other four `true`. If anything differs, stop and send me the result. (The migration checks the same things itself and refuses to apply if they are off, so a mismatch cannot half-apply.)

**Query B. Who is affected, and is anyone mid-renewal right now?**

```sql
SELECT c.enabled AS voice_rollout_on, c.emergency_stop,
  (SELECT count(*) FROM public.voice_billing_projection p WHERE p.plan = 'full' AND p.status = 'active') AS pro_accounts,
  (SELECT count(*) FROM public.voice_billing_projection p JOIN public.voice_commercial_settings s USING (business_id)
     WHERE p.plan = 'full' AND p.status = 'active' AND s.primary_response = 'voice') AS pro_accounts_with_voice_on,
  (SELECT count(*) FROM public.voice_billing_projection p
     WHERE p.plan = 'full' AND p.status = 'active'
       AND NOT EXISTS (SELECT 1 FROM public.voice_billing_payments pay
                       WHERE pay.business_id = p.business_id AND pay.subscription_id = p.subscription_id
                         AND pay.period_start = p.period_start AND pay.period_end = p.period_end)) AS waiting_on_a_renewal_payment_now
FROM public.voice_rollout_control c WHERE c.singleton;
```

This only tells you the size of the problem. Any account counted in the last column is in the gap at this moment; it will recover when its payment lands, exactly as today (grace only starts for renewals that begin after the migration is applied).

## 2. Apply

Run the full contents of `supabase/migrations/20261204050656_voice_renewal_grace.sql` once, as a single statement batch, in the Supabase SQL editor. It is one transaction: it either applies completely or not at all. It creates four small helper functions and adds a few lines to two existing functions. It creates no tables and changes no data.

## 3. Post-check (read-only)

```sql
SELECT
  public.voice_renewal_grace_window() AS grace_window,          -- 06:00:00
  public.voice_renewal_leftover_window() AS leftover_window,    -- 01:00:00
  position('voice_renewal_grace_applies' IN pg_get_functiondef('public.voice_commercial_access_reason(uuid)'::regprocedure)) > 0 AS access_patched,          -- true
  position('renewal_grace_grant' IN pg_get_functiondef('public.apply_voice_billing_projection(uuid,bigint,text,text,text,timestamptz,timestamptz,boolean,timestamptz)'::regprocedure)) > 0 AS projection_patched, -- true
  position('public.get_business_effective_service_plan(p_business_id,p.plan)' IN pg_get_functiondef('public.voice_commercial_access_reason(uuid)'::regprocedure)) > 0 AS still_has_091_line, -- true
  has_function_privilege('authenticated', 'public.voice_renewal_grace_applies(uuid)', 'EXECUTE') AS owners_can_call,  -- false
  has_function_privilege('anon', 'public.voice_period_settled(uuid,text,timestamptz)', 'EXECUTE') AS visitors_can_call; -- false
```

## 4. Off switch, and changing the numbers

The two windows are the only knobs. Setting both to zero turns grace off and restores the previous behaviour exactly, immediately, with no deploy:

```sql
CREATE OR REPLACE FUNCTION public.voice_renewal_grace_window() RETURNS interval
LANGUAGE sql STABLE SET search_path='' AS $$ SELECT interval '0' $$;
CREATE OR REPLACE FUNCTION public.voice_renewal_leftover_window() RETURNS interval
LANGUAGE sql STABLE SET search_path='' AS $$ SELECT interval '0' $$;
```

To change a number, run the same statement with a different value (`interval '6 hours'` and `interval '1 hour'` are the shipped values).

## 5. Watching real renewals in production

Every early-opened month is logged. This lists them with how long the payment took:

```sql
SELECT au.created_at AS grace_opened, b.name,
       (au.details->>'period_start')::timestamptz AS month_start,
       pay.paid_at, pay.verified_at - au.created_at AS waited_for_payment
FROM public.voice_commercial_audit au
LEFT JOIN public.businesses b ON b.id = au.business_id
LEFT JOIN public.voice_billing_payments pay
  ON pay.business_id = au.business_id
 AND pay.subscription_id = au.details->>'subscription_id'
 AND pay.period_start = (au.details->>'period_start')::timestamptz
WHERE au.kind = 'renewal_grace_grant'
ORDER BY au.created_at DESC LIMIT 50;
```

Normal rows show a payment about an hour after `grace_opened`. A row with no `paid_at` that is more than 6 hours old is a renewal that never got paid or whose Stripe message was lost: that customer's voice is paused and worth a look in Stripe.

## 6. Stripe test-clock checklist

Run this in **test mode only**: a copy of the app using the Stripe test key and a non-production database that has this migration applied, with Stripe test webhooks reaching it. Never attach a test clock to a live customer. If you would rather not drive it by hand, a Claude session can run the same steps with the Stripe test key.

Setup:

1. In the test environment, sign up a test business on Pro with card `4242 4242 4242 4242`, and turn voice answering on in Settings. Note its business ID.
2. Confirm voice is open in that database: `SELECT enabled, emergency_stop FROM public.voice_rollout_control;` should be `true, false`.
3. In the Stripe test dashboard, open that subscription and click **Run simulation** in the banner. Check that the simulation shows the **same subscription ID** (`sub_...`) the app has. If Stripe shows a different, copied subscription, stop: the app will not see its renewals, and the customer needs to be created on a test clock through the API instead.

Two checks used below (replace `BUSINESS_ID`):

```sql
-- Check 1: is the AI allowed to answer right now? Empty result = yes. Any word = no, and why.
SELECT public.voice_commercial_access_reason('BUSINESS_ID') AS blocked_because;

-- Check 2: this customer's months.
SELECT a.period_start, a.period_end, a.included_seconds,
  EXISTS (SELECT 1 FROM public.voice_billing_payments p
          WHERE p.business_id = a.business_id AND p.subscription_id = a.subscription_id
            AND p.period_start = a.period_start AND p.period_end = a.period_end) AS paid,
  COALESCE((SELECT sum(COALESCE(u.settled_seconds, u.reserved_seconds))
            FROM public.voice_customer_usage u WHERE u.period_id = a.id), 0) AS seconds_counted
FROM public.voice_allowance_periods a
WHERE a.business_id = 'BUSINESS_ID' ORDER BY a.period_start;
```

Run 1, a normal renewal:

| Step | Do | Expect |
|---|---|---|
| 1 | Run both checks before touching the clock. | Check 1 empty. Check 2 shows one month, `paid = true`, 6000. |
| 2 | Advance the clock to 5 minutes after the renewal date. Wait a minute. | Stripe shows a new invoice in **Draft**. Check 1 is **still empty** (before this fix it said `billing_pending`). Check 2 shows a second month, 6000, `paid = false`. The query in section 5 shows one new row. |
| 3 | Optional: call the test number. | The AI answers. Check 2: the new month's `seconds_counted` goes up; the old month's does not. |
| 4 | Advance the clock by another 1 hour 5 minutes. Wait a minute. | Stripe shows the invoice **Paid**. Check 1 empty. Check 2 still shows exactly two months; the new one is now `paid = true`, still 6000, and `seconds_counted` is unchanged from step 3 (nothing doubled, nothing refunded). |

Run 2, the renewal payment fails:

| Step | Do | Expect |
|---|---|---|
| 1 | On the same test customer in Stripe, add card `4000 0000 0000 0341` and make it the default (it attaches fine but every charge fails). | Nothing changes yet. |
| 2 | Advance the clock to 5 minutes after the next renewal date. | Draft invoice. Check 1 empty (grace). |
| 3 | Advance another 1 hour 5 minutes. | Invoice payment failed; subscription **Past due**. Check 1 now says `payment_required`. Check 2: the newest month stays `paid = false`. |
| 4 | Put `4242 4242 4242 4242` back as default and pay the open invoice in Stripe. | Check 1 empty again. Check 2: same number of months as step 3, newest now `paid = true`. |

Run 3 (optional), cancel at month end: set the subscription to cancel at period end, advance the clock past the period end. Check 1 is not empty at any point after the month ends.

Afterwards, delete the simulation in Stripe (it also removes its test customer). A simulation can only move forward about two billing periods per advance and is deleted by Stripe after 30 days.

## 7. What was verified before hand-off

- New database tests `supabase/tests/database/voice_renewal_grace.test.sql`: normal renewal, repeated Stripe events, late payment, failed payment, expired windows, unpaid previous month, cancel at period end, each downgrade state, non-Pro renewal, comped account, exhausted month, unverified subscription, pilot, paused account, emergency stop, the off switch, and function privacy.
- The whole database suite (every file in `supabase/tests/database`) passes on a throwaway local database built from all migrations including this one.
- `npx tsc --noEmit` is clean. The full app test run has only the 2 stale home-v2 wording failures that already fail on main.
- Not verified: a real Stripe test-clock run (section 6) and anything in production.

## Known limits (not changed here)

- ~~If Stripe's "payment succeeded" message is lost for good, voice pauses after the 6 hours until someone re-syncs the subscription.~~ Fixed in audit round 3 (app code, no database change): see "Self-heal for a lost Stripe message" below. Section 5 is still how to spot one.
- Each Stripe subscription message still marks voice billing as pending for a second or two while the app re-reads Stripe.
- While leftover minutes are being used in the moments before Stripe's rollover arrives, the owner's settings page reads "This billing period has ended" even though calls are answered.
- `scripts/test-database-local.mjs` does not recognise timestamp-named migration files, so `npm run test:db:local` currently stops before running any test; its concurrency tests are also hard-wired to the shared local database's container name.

## Self-heal for a lost Stripe message (audit round 3)

Code: `src/lib/voice/renewalPaymentHeal.server.ts`, run from the voice maintenance heartbeat (`src/app/api/internal/voice/maintenance/route.ts`). App code only; no migration.

What it does, at most once every 10 minutes:

1. Finds Pro accounts whose current month still has no payment proof 2 hours after it started (Stripe normally charges within about 1 hour), and Pro accounts whose month ended more than 30 minutes ago without a new one arriving. It looks through every Pro account on every pass, so an older account cannot be hidden behind newer renewals.
2. Asks Stripe about each one, the one that has waited longest first (at most 5 per pass, and the same account no more than once an hour).
3. If Stripe says the invoice is paid, the subscription changed status, or Stripe is already on another month, it runs the normal subscription sync, which records the payment. Voice keeps answering instead of pausing at the 6-hour mark.
4. If Stripe agrees the invoice is unpaid, it changes nothing. A real non-payment still pauses voice exactly as before.

Limits:

- It runs inside the heartbeat the voice worker sends. If the voice worker is down, nothing is healed until it is back (and no calls are being answered by the AI then anyway).
- A healthy renewal costs no Stripe calls. Only an account that is already late is ever looked up.
- The 10-minute pacing and the once-an-hour-per-account schedule are kept in the web server's memory. That assumes one web container, which is how the web service runs today. With several containers Stripe would be asked once per container: still correct, just more calls. Move that state to the database before scaling the web service out.
- The scan stops at 10,000 Pro accounts per pass and logs a warning if it ever gets there.
- Not verified against real Stripe: unit tests only (`renewalPaymentHeal.server.test.ts`).

