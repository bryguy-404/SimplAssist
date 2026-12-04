# Chat Only re-subscribe: run sheet

Written 2026-12-04 on branch `claude/audit-fixes-round2`. Nothing here has been applied to production, committed or deployed.

## What this fixes

Until now a business could buy Chat Only exactly once. After that, two kinds of customer were stuck on "contact support" for good:

- a customer whose Chat Only subscription had fully ended and who wanted it back, and
- a customer whose very first payment failed. Stripe leaves a never-paid subscription behind in that case, and our records treated it like a real one.

After this change both can start a new Chat Only Checkout on their own from the onboarding review step, with these rules:

- A new Checkout can start only after our server has re-read the earlier subscription from Stripe and Stripe itself says it is finished for good (`canceled` or `incomplete_expired`). Our own "canceled" label is never enough.
- That fact is saved as a **retirement**. Once a subscription is retired, nothing Stripe sends about it later can change the customer's record again.
- If Stripe says the earlier subscription is still live, no new Checkout starts. The stale local record is refreshed instead.
- Stripe is only read for the earlier subscription, never changed.

Accounts that stay on "contact support" on purpose: any account with a review-texting add-on, a texting upgrade started or paid, SMS billing history, pending deletion work, a suspended or free-flagged workspace, or history that does not line up.

Pieces:

- Database: `supabase/migrations/20261204200000_chat_only_resubscribe.sql`
- App: `src/lib/stripe/checkout.ts`, `src/lib/stripe/chatOnlyCheckoutAttempt.server.ts`, `src/app/api/billing/checkout/route.ts`, `src/lib/onboarding/state.ts`

**Order does not matter.** The app asks the database whether re-subscribe is supported. On a database without the migration the answer is "no" and every screen and response is the same as today. The migration on its own changes nothing a customer can reach until the app is deployed.

## 1. Pre-check (read-only, run first)

**Query A. Is production in the shape the migration expects?**

```sql
WITH d AS (
  SELECT
    pg_get_functiondef('public.acquire_chat_only_checkout_attempt(uuid,text,text,uuid)'::regprocedure) AS acquire_def,
    pg_get_functiondef('public.sync_chat_only_subscription_from_attempt(uuid,uuid,text,timestamptz,text,text,text,timestamptz,timestamptz,text,text,boolean,timestamptz)'::regprocedure) AS wrapper_def,
    pg_get_functiondef('public.sync_stripe_subscription_if_business_active(uuid,text,text,text,text,timestamptz,timestamptz,text,text,text,timestamptz,boolean,timestamptz)'::regprocedure) AS writer_def,
    pg_get_functiondef('public.purge_chat_only_checkout_attempts_on_tombstone()'::regprocedure) AS purge_def,
    pg_get_functiondef('public.mark_stripe_subscription_past_due_if_business_active(text,timestamptz)'::regprocedure) AS marker_def
)
SELECT
  to_regclass('public.chat_only_checkout_attempt_retirements') IS NOT NULL AS already_applied,
  (length(acquire_def) - length(replace(acquire_def, $n$  IF EXISTS (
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
  END IF;$n$, ''))) / length($n$  IF EXISTS (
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
  END IF;$n$) AS acquire_needle,
  (length(wrapper_def) - length(replace(wrapper_def, $n$  IF NOT FOUND
     OR v_attempt.state = 'expired'$n$, ''))) / length($n$  IF NOT FOUND
     OR v_attempt.state = 'expired'$n$) AS wrapper_needle,
  (length(writer_def) - length(replace(writer_def, $n$ SELECT * INTO s FROM public.subscriptions WHERE business_id=p_business_id;$n$, ''))) / length($n$ SELECT * INTO s FROM public.subscriptions WHERE business_id=p_business_id;$n$) AS writer_needle,
  (length(purge_def) - length(replace(purge_def, $n$      AND attempt.stripe_subscription_id IS NOT NULL
      AND NOT EXISTS ($n$, ''))) / length($n$      AND attempt.stripe_subscription_id IS NOT NULL
      AND NOT EXISTS ($n$) AS purge_needle,
  (length(marker_def) - length(replace(marker_def, $n$    AND subscription.stripe_customer_id = p_stripe_customer_id
    AND business.deleted_at IS NULL
    AND business.billing_mode = 'stripe';$n$, ''))) / length($n$    AND subscription.stripe_customer_id = p_stripe_customer_id
    AND business.deleted_at IS NULL
    AND business.billing_mode = 'stripe';$n$) AS marker_needle
FROM d;
```

Expected: `already_applied = false` and all five needle counts exactly `1`. If any count is not 1, stop: the migration would refuse to run (it raises a `chat_only_resubscribe_..._drift` error and changes nothing), and the live function has to be compared with the repository first.

**Query B. Who is affected today?** Every ended Chat Only subscription, with what would keep it on "contact support".

```sql
SELECT
  s.business_id,
  s.status,
  s.updated_at::date AS row_updated,
  s.stripe_subscription_id IS NOT NULL AND s.stripe_customer_id IS NOT NULL AS has_stripe_ids,
  (SELECT string_agg(
            a.state || CASE WHEN a.stripe_subscription_id IS NULL THEN '' WHEN a.stripe_subscription_id = s.stripe_subscription_id THEN '+same_sub' ELSE '+OTHER_SUB' END,
            ', ' ORDER BY a.created_at)
     FROM public.chat_only_checkout_attempts a WHERE a.business_id = s.business_id) AS attempts,
  EXISTS (SELECT 1 FROM public.business_plan_family_locks l WHERE l.business_id = s.business_id AND l.family = 'chat_only') AS chat_family_lock,
  EXISTS (SELECT 1 FROM public.review_sms_accounts r WHERE r.business_id = s.business_id) AS review_texting,
  EXISTS (SELECT 1 FROM public.chat_texting_upgrades u WHERE u.business_id = s.business_id AND (u.state <> 'abandoned' OR u.paid_at IS NOT NULL)) AS texting_upgrade,
  EXISTS (SELECT 1 FROM public.sms_billing_accounts x WHERE x.business_id = s.business_id) AS sms_billing,
  EXISTS (SELECT 1 FROM public.account_deletion_stripe_actions d WHERE d.business_id = s.business_id) AS deletion_action,
  b.deleted_at IS NOT NULL OR b.deletion_scheduled_for IS NOT NULL AS deleting,
  b.operations_suspended_at IS NOT NULL AS suspended,
  b.billing_pilot OR b.billing_comped OR b.billing_exempt AS free_flags
FROM public.subscriptions s
JOIN public.businesses b ON b.id = s.business_id
WHERE s.plan = 'chat_only' AND s.status = 'canceled'
ORDER BY s.updated_at DESC;
```

How to read it: a row with `attempts = completed+same_sub` and every flag to its right `false` (and `chat_family_lock = true`) can re-subscribe after the change. `open+same_sub` or `creating+same_sub` is a first payment that never went through. `+OTHER_SUB`, a missing attempt, or any `true` flag stays with support.

**Query C. Checkouts still in flight.**

```sql
SELECT
  a.business_id,
  a.state,
  a.created_at,
  a.checkout_session_expires_at,
  a.stripe_checkout_session_id IS NOT NULL AS has_session,
  a.stripe_subscription_id IS NOT NULL AS holds_subscription,
  s.status AS subscription_row_status
FROM public.chat_only_checkout_attempts a
LEFT JOIN public.subscriptions s ON s.business_id = a.business_id
WHERE a.state IN ('creating', 'open')
ORDER BY a.created_at;
```

Rows with `holds_subscription = true` and an old `created_at` are the stuck first payments this change unblocks.

## 2. Apply

Paste `supabase/migrations/20261204200000_chat_only_resubscribe.sql` exactly as it is. It is one transaction: it either applies completely or not at all.

## 3. Post-check (read-only)

**Query A. Everything is in place and private.**

```sql
SELECT
  to_regclass('public.chat_only_checkout_attempt_retirements') IS NOT NULL AS table_exists,
  (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.chat_only_checkout_attempt_retirements'::regclass) AS rls_on,
  (SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'chat_only_checkout_attempt_retirements') AS policies,
  (SELECT string_agg(grantee || ':' || privilege_type, ', ' ORDER BY grantee, privilege_type)
     FROM information_schema.role_table_grants
    WHERE table_schema = 'public' AND table_name = 'chat_only_checkout_attempt_retirements'
      AND grantee IN ('anon', 'authenticated', 'service_role', 'PUBLIC')) AS api_grants,
  has_function_privilege('service_role', 'public.chat_only_reacquisition_decision(uuid)', 'EXECUTE') AS service_can_decide,
  has_function_privilege('service_role', 'public.retire_chat_only_checkout_attempt(uuid,uuid,text,text,text,text,text)', 'EXECUTE') AS service_can_retire,
  has_function_privilege('anon', 'public.chat_only_reacquisition_decision(uuid)', 'EXECUTE')
    OR has_function_privilege('authenticated', 'public.chat_only_reacquisition_decision(uuid)', 'EXECUTE')
    OR has_function_privilege('anon', 'public.retire_chat_only_checkout_attempt(uuid,uuid,text,text,text,text,text)', 'EXECUTE')
    OR has_function_privilege('authenticated', 'public.retire_chat_only_checkout_attempt(uuid,uuid,text,text,text,text,text)', 'EXECUTE') AS public_can_call,
  position('chat_only_reacquisition_decision' IN pg_get_functiondef('public.acquire_chat_only_checkout_attempt(uuid,text,text,uuid)'::regprocedure)) > 0 AS acquire_patched,
  position('chat_only_checkout_attempt_retirements' IN pg_get_functiondef('public.sync_chat_only_subscription_from_attempt(uuid,uuid,text,timestamptz,text,text,text,timestamptz,timestamptz,text,text,boolean,timestamptz)'::regprocedure)) > 0 AS wrapper_patched,
  position('chat_only_checkout_attempt_retirements' IN pg_get_functiondef('public.sync_stripe_subscription_if_business_active(uuid,text,text,text,text,timestamptz,timestamptz,text,text,text,timestamptz,boolean,timestamptz)'::regprocedure)) > 0 AS writer_patched,
  position('chat_only_checkout_attempt_retirements' IN pg_get_functiondef('public.purge_chat_only_checkout_attempts_on_tombstone()'::regprocedure)) > 0 AS purge_patched,
  position('chat_only_checkout_attempt_retirements' IN pg_get_functiondef('public.mark_stripe_subscription_past_due_if_business_active(text,timestamptz)'::regprocedure)) > 0 AS marker_patched,
  (SELECT count(*) FROM public.chat_only_checkout_attempt_retirements) AS retirements;
```

Expected, in order: `true, true, 0, service_role:SELECT, true, true, false, true, true, true, true, true, 0`.

**Query B. What the database now says for each ended Chat Only account.**

```sql
SELECT
  s.business_id,
  public.chat_only_reacquisition_decision(s.business_id) AS decision
FROM public.subscriptions s
WHERE s.plan = 'chat_only' AND s.status = 'canceled'
ORDER BY s.updated_at DESC;
```

`retirement_required` means "can re-subscribe; Stripe will be re-read on the first click". `resume_live` with a subscription id is a stuck first payment. `unavailable` shows the reason the account stays with support.

## 4. Off switch

Database only, takes effect at once, no deploy:

```sql
REVOKE EXECUTE ON FUNCTION public.chat_only_reacquisition_decision(uuid) FROM service_role;
```

The app then gets "no" for everyone and goes back to "contact support". Retirements already saved keep protecting those accounts. To turn it back on:

```sql
GRANT EXECUTE ON FUNCTION public.chat_only_reacquisition_decision(uuid) TO service_role;
```

## 5. Stripe test-mode checklist

These are the things the code assumes about Stripe that tests on our side cannot prove. Use a Stripe test-mode account wired to a non-production copy of the app.

1. **A failed first payment leaves a never-paid subscription.** Start a Chat Only Checkout and pay with the always-declined test card `4000 0000 0000 0002`. In Stripe, confirm a subscription now exists with status `incomplete`. In the app, the review step should still show the pay button, and clicking it should reopen the same Checkout page.
2. **Retrying in the same Checkout pays the same subscription.** On that reopened page pay with `4242 4242 4242 4242`. Confirm in Stripe that the *same* subscription id became `active` and no second subscription exists for the customer. The app should finish setup.
3. **An abandoned failed payment unblocks by itself.** Repeat step 1, then do not pay. After the Checkout expires (1 hour) click pay in the app: it should say the earlier attempt is still closing. Advance a Stripe test clock past 23 hours (or wait a day) and confirm the subscription shows `incomplete_expired`. Click pay: the app says the previous Checkout expired. Click again: a brand-new Checkout opens. Pay it and confirm one active subscription and a working dashboard.
4. **A full re-subscribe.** With an active Chat Only test account, cancel the subscription immediately in Stripe. The app sends the customer to the review step with the pay button. Click it once: a new Checkout opens. Pay. Confirm in Stripe: old subscription `canceled`, exactly one new `active` subscription, on a *new* customer record (Checkout creates a new Stripe customer each time; the old customer keeps the old invoices).
5. **The old subscription cannot disturb the new one.** After step 4, in Stripe open the old canceled subscription's events and resend `customer.subscription.deleted` to the webhook. The app's subscription must stay active on the new subscription.
6. **Still live at Stripe means no second sale.** With an active test account, set the local row to canceled by hand in the test database only (`UPDATE subscriptions SET status = 'canceled' ...`). Click pay: the app must refuse, and the row must be back to `active` on refresh. No new Checkout may appear in Stripe.
7. **Deleting an account whose first payment never succeeded.** Take the account from step 3 before paying (subscription `incomplete_expired`), delete the account in the app, and confirm the deletion finishes. This path is older than this change: the deletion job treats only `canceled` as finished, so check that Stripe's answer to cancelling an `incomplete_expired` subscription does not leave the job retrying.

## 6. What was verified before hand-off

- Database: on a throwaway local stack rebuilt from every migration, the whole existing database suite passed before the migration (120 files, 4,801 checks) and after it (122 files, 4,943 checks), with the two new suites included: `chat_only_resubscribe.test.sql` (112 checks) and `chat_only_resubscribe_concurrency.test.sql` (30 checks, real lock contention on two connections). The migration-064 and migration-091 suites are unmodified and pass.
- Each of the four patched functions was put back to its old version in turn; the new suites failed every time, then passed again with the patch restored.
- A fifth patch was added after review: the past-due marker (used for a failed invoice that names no subscription) skips a row that still describes a retired subscription. Covered by four checks in the main suite.
- App: typecheck clean; the full unit suite passes except the two known home-v2 failures.
- Not verified: anything against real Stripe. Section 5 is that list.

## Known limits (not changed here)

- A customer whose first payment failed waits until Stripe closes the never-paid subscription, about 23 hours after the attempt. Our Checkout page itself stays usable for the first hour. We do not cancel that subscription ourselves, to avoid ever voiding a payment that is still going through.
- A gift code is not pre-applied to a re-subscribe (that is for first purchases). Stripe's own "Add promotion code" field is still on the page.
- Stripe keeps retrying its "Checkout expired" notice for a failed-first-payment attempt and our webhook keeps answering with an error until the customer's next click retires the attempt. This was already the case; it is noise, not harm.
- The billing page's "Your Chat Only plan has ended" notice still says to contact support. An ended Chat Only customer is sent to the onboarding review step, where the pay button is, so the notice is not normally reachable.
