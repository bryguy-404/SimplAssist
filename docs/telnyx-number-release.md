# Automatic number release

Written 2026-12-04, updated 2026-12-05, on branch `claude/audit-fixes-round3`. Nothing here has been applied to production, committed, deployed or run against Telnyx. The migration and its database test suite (277 checks) have been run on a throwaway local database only. An independent review on 2026-12-05 led to the tighter checks described under "Safety limits".

## The rule

A business's phone number(s), then its carrier campaign, are released at Telnyx:

- **30 days after its subscription ends** (the date Stripe says it ended), or
- **60 days after an account deletion** (the existing grace period).

A customer who comes back inside the window keeps their number. Nothing at all changes for the business during the wait: no flag is set and no number is parked. Only once the wait is over does the worker look at the business, and it checks Stripe again at that moment.

Releasing a number cannot be undone. Everywhere below, "not sure" means "do not release".

## What is released, and what is kept

Released, in this order, each only after the one before it succeeded:

1. The number is removed from its campaign.
2. The phone number is released.
3. The carrier campaign is deactivated.
4. The business's own messaging profile and voice application are deleted.

Kept, always:

- **The carrier brand.** The release machinery (migration 034) keeps every brand. This is a deliberate difference from "campaign and brand": see "Open points" at the end.
- SimplAssist's shared messaging profile and shared voice application.
- Anything on the protection list (`telnyx_release_protections`), including the whole protected business, the live SimplAssist number and the live SimplAssist campaign.

## Who is never released automatically

The worker hands these to a person instead (one staff email, then a reminder at most every 30 days):

- partner-managed businesses, and anything on a shared registration or shared brand;
- comped, pilot or billing-exempt businesses, and suspended ones;
- a business whose brand was linked rather than created by SimplAssist;
- a business with review texting or a texting upgrade in any unfinished state;
- a business with more than 5 phone numbers;
- a business with an older, re-filed campaign still on record;
- a number saved under an old-style id, or any number, campaign, profile or voice application that does not carry this business's own stamp at Telnyx;
- anything used, protected or claimed by another business, including a number that another business has any record of, even one it released long ago;
- **every business whose subscription ended, or whose account was deleted, before this feature was installed** (see "Businesses that had already cancelled").

These wait quietly and are simply tried again later, with no email: a Stripe or Telnyx outage, an open checkout, a billing change or reactivation in progress, the wait not being over yet.

If looking at a business fails part-way (a database call does not answer), that is written down like any other result: the business goes to the back of the queue for 6 hours and staff get one email, not one every hour.

## Safety limits

| Limit | Value | Where |
| --- | --- | --- |
| Phone numbers released per run | 5 | worker |
| Businesses set up for release per hour | 5 | database |
| Phone numbers set up for release per hour | 5 | database |
| Phone numbers set up for release per 24 hours | 10 | database |
| Phone numbers actually released per 24 hours | 10 | database (the worker also stops early) |
| Phone numbers per business | 5 (more goes to a person) | database |
| Real work | at most once an hour, however often it is triggered | database |
| One run at a time | a second run in the same server process is refused | worker |
| Calls to Telnyx for one step whose answer never arrived | 5, then parked for a person | database count, worker |
| Looks at a step that could not go ahead yet | 48, then parked for a person with an email | worker |
| Time allowed per Stripe call | 8 seconds, no retries | worker |
| Time allowed per Telnyx lookup | 10 seconds, no retries | worker |

The daily limit of 10 counts calls actually started, in any rolling 24 hours, so a backlog that was set up while release was switched off cannot all go out at once when it is switched back on.

Checks made before anything is released:

1. **When a release is set up** (worker, then database under a row lock): the business has no blocker from the list above; Stripe, asked live, says this exact subscription is `canceled`, belongs to this business and customer, ended on or after the cut-off and at least 30 full days ago, and the customer has no other live or newer subscription and no open checkout; every number, campaign, profile and voice application is read from Telnyx and carries this business's stamp; the list matches the database exactly.
2. **Immediately before each Telnyx call**, in this order:
   1. the resource is read from Telnyx again and must still carry this business's stamp;
   2. Stripe is asked again. The answer is never reused, not even from seconds earlier in the same run;
   3. last of all, the database makes the final check in one locked step: the worker still holds the step, the business has no blocker, the wait is over, the subscription is still ended (or the account still deleted and its billing closed), nobody is at the checkout, and the daily limit is not used up. Only if all of that holds does it write down that a call to Telnyx is about to start;
   4. the authorization gate, which the app passes twice more right before the call, repeats the same check under the same lock and refuses any step that was not written down in step 3.
3. **Any lookup that fails or is unclear**: the step is handed back untouched and looked at again later (1 hour for a failed lookup, 6 hours for most other waits). Nothing is undone or parked for that. A step that has been looked at 48 times without going ahead is parked for a person with an email. Waiting because release is switched off never parks anything.

What is left: a few thousandths of a second between the gate's last answer and the call arriving at Telnyx. No check can close that.

**Undoing.** If the customer has come back, the release is undone and the business is put back exactly as it was, including the "releasable" marks the worker made (marks a person made by hand are left alone). That is possible as long as no call to Telnyx has been started for it. Being looked at, reserved or handed back any number of times does not count. If a call was started, the run is stopped and parked for a person instead.

While the customer is doing something right now (at the checkout, a billing change, a reactivation or a texting upgrade in progress), a release nothing was sent for is undone at once; one that is part-way through waits and is looked at again.

**"Not found" at Telnyx** counts as done only when an earlier call for that step was started and its answer never arrived. On a first attempt it is parked for a person (`provider_resource_missing`) and nothing is marked released, because a wrong API key or a Telnyx incident also answers "not found". A campaign that Telnyx itself shows as expired counts as done. "Not found" from the release call itself is treated as unknown, never as done.

When a number is released, its row is marked released (`is_active = false`, no Telnyx id), so the app can never send from it.

## Housekeeping (runs even when release is switched off)

At most once an hour the worker also tidies up releases it set up earlier that are still open. This step never releases anything and never contacts Telnyx or Stripe. It is not affected by either off switch, on purpose, so that switching release off cannot leave a business stuck.

- **A customer came back** (their saved subscription is no longer the ended one): the release is undone and the business put back exactly as it was. If something may already have reached Telnyx, it is parked for a person instead.
- **One step was parked for a person:** the rest of that business's steps are parked too. Without this the release would stay open forever, because the release machinery never hands out the remaining steps of a release that has a parked step.
- **A deleted account's release is still open 7 days after its deadline** (release switched off, or stuck): it is parked for a person, so the account's cleanup can finish. The number is kept, exactly as for every deleted account before this feature.

- **A deleted account was scrubbed without ever being verified for release** (see the next section): staff get one email with the code `deletion_not_verified_number_kept`. The number is still held and billed at Telnyx until a person releases it by hand or decides to keep it.
- **A release was cancelled by another part of the app:** the "releasable" marks made for it are withdrawn. No email.

A release with a step currently reserved by a running worker is left alone. Anything parked here appears in the staff email with one of these codes: `stopped_after_blocked_step`, `release_overdue`, `customer_returned_release_blocked`.

## Deleted accounts: who waits for whom

The personal-data scrub never waits for the release.

1. Up to 3 days before the 60-day deadline the worker verifies the account's number(s) and marks them releasable. This has to happen before the scrub, because the scrub erases the partner and billing markers the safety checks rely on. An account that was not verified before its scrub is never released automatically; staff get one email about it (`deletion_not_verified_number_kept`) so the number is not kept and billed unnoticed.
2. On the first nightly cleanup after the deadline the account is scrubbed whatever the release is doing: messages, contacts, business details, the subscription row and the owner link are removed, the Stripe subscription is cancelled and the login is deleted.
3. The worker releases the number, but only once the account's billing is closed: no subscription is on record for it any more and, if it had one, Stripe has confirmed the cancellation. A deleted account's subscription is only paused until step 2 cancels it, so for an account that was subscribed the release comes after step 2. Until then the step waits (`deletion_billing_not_closed`); it is never released while the account could still be billed.
4. Only the last bookkeeping step of cleanup waits for the release to reach a final state. Until then the nightly cleanup lists that account as not completed. What is kept while it waits is bookkeeping only: the deletion date, the id of the already-deleted login, Stripe ids used for billing records, and the phone number row. No names, emails, messages or contacts are kept longer. Nothing is visible to the customer.
5. If the release has not happened 7 days after the deadline, housekeeping parks it for a person and cleanup finishes on its next run, keeping the number.

## How it runs

The worker is `runTelnyxReleaseTick()` in `src/lib/messaging/release/worker.server.ts`. Something has to call it. Two ways:

- **A. From the existing reconcile heartbeat** (no new scheduler). This is wired in: `src/app/api/internal/onboarding/reconcile/route.ts` calls it. It throttles itself to once an hour and never throws.
- **B. Its own cron-job.org job** (optional, not needed while A is in place): `POST https://simplassist.com/api/internal/telnyx-release/run`, hourly, header `Authorization: Bearer <TELNYX_RELEASE_WORKER_TOKEN>`. The token is a new variable on the web service, at least 32 characters. While it is unset the route answers 404 to everyone. The response contains counts only.

Either trigger alone releases nothing. The switches below decide that.

## Staff email

One email per run that did something worth knowing, to the usual staff alert address (`A2P_REVIEW_EMAIL`, then `SUPPORT_EMAIL`). Subject starts with "Number release:". It lists:

- everything released (cannot be undone);
- every step that did not finish. Only a step marked `provider_outcome_unknown` may have gone through at Telnyx; it is checked again before anything is re-sent;
- every business that needs a person to decide, with a short code. The codes a person must act on are followed by a sentence in plain words.

Businesses are named by id only.

## Turning it on

Do this at deploy, watching. Order matters. Nothing is released until the last step of stage 1.

**Stage 0: install (releases nothing).**

1. Apply `supabase/migrations/20261205130000_telnyx_release_automation.sql`. The moment it first runs becomes the cut-off: earlier cancellations and deletions are never released automatically.
2. Deploy the web service with the new code and the trigger (A or B above).

**Stage 1: one business.**

3. On the Railway web service set:
   - `TELNYX_REMOTE_RELEASE_ENABLED=1`
   - `TELNYX_PROTECTED_MESSAGING_PROFILE_ID=<SimplAssist's shared messaging profile id>`
   - `TELNYX_PROTECTED_VOICE_APPLICATION_ID=<SimplAssist's shared voice application id>`
   - `TELNYX_RELEASE_WORKER_TOKEN=<32+ random characters>` (only for trigger B)
4. In the SQL editor, make sure the two shared resources are on the protection list (changing the list switches release off, which is what we want at this point):

```sql
INSERT INTO public.telnyx_release_protections
  (protection_key, scope, resource_type, provider_id, reason_code, reviewed_by)
VALUES
  ('simplassist_shared_messaging_profile', 'resource', 'messaging_profile',
   lower('<shared messaging profile id>'),
   'known_shared_production_messaging_profile', 'bryan'),
  ('simplassist_shared_voice_application', 'resource', 'voice_application',
   '<shared voice application id>',
   'known_shared_production_voice_application', 'bryan')
ON CONFLICT (protection_key) DO NOTHING;
```

5. Switch on for one test business only. The ids must be the same two as in step 3:

```sql
UPDATE public.telnyx_resource_release_config
SET mode = 'single_business',
    single_business_id = '<test business id>',
    expected_shared_messaging_profile_id = '<shared messaging profile id>',
    expected_shared_voice_application_id = '<shared voice application id>',
    protection_manifest_fingerprint =
      public.telnyx_release_manifest_fingerprint(
        '<shared messaging profile id>',
        '<shared voice application id>'
      ),
    protection_manifest_verified_at = now(),
    protection_manifest_verified_by = 'bryan',
    dry_run_completed_at = now(),
    dry_run_completed_by = 'bryan',
    updated_by = 'bryan'
WHERE id = 1;
```

   If this fails with `telnyx_release_protection_manifest_mismatch`, a protection row is missing or an id is wrong. Nothing was switched on.

   The test business must be a real one whose subscription ended (in Stripe) after the cut-off and at least 30 days ago, so the first real test cannot happen until 30 days after install unless a test account is cancelled and its dates are arranged for the purpose.

**Stage 2: everyone.** Only after the single-business release went through cleanly:

```sql
UPDATE public.telnyx_resource_release_config
SET mode = 'enabled',
    single_business_id = NULL,
    single_business_test_completed_at = now(),
    single_business_test_completed_by = 'bryan',
    updated_by = 'bryan'
WHERE id = 1;
```

## Turning it off

Either switch stops everything. Use both if in doubt.

- **Fastest:** on the Railway web service set `TELNYX_REMOTE_RELEASE_ENABLED=0` (or remove it). The worker sets up and releases nothing, and the code that talks to Telnyx refuses every release.
- **Database:**

```sql
UPDATE public.telnyx_resource_release_config
SET mode = 'disabled', single_business_id = NULL, updated_by = 'bryan'
WHERE id = 1;
```

With either switch off: no business is looked at for release, no release is set up, nothing is claimed, and a step already in flight is refused at the authorization gate before it reaches Telnyx. Housekeeping (above) keeps running, which only ever undoes or parks.

One side effect to know about: a deleted account whose release was already set up is scrubbed on time, but the nightly cleanup reports it as not completed until the release finishes. While release is off that lasts at most 7 days past the account's deadline; then housekeeping parks the release for a person, cleanup finishes and the number is kept. A subscription release that was already set up simply waits, and is undone if the customer comes back.

## Looking at what it is doing

```sql
-- Latest result per business
SELECT business_id, reason_type, outcome, checked_at, next_check_at,
       prepared_at, prepared_phone_count, run_id
FROM public.telnyx_release_automation_checks
ORDER BY checked_at DESC;

-- Release runs and their steps
SELECT run.business_id, run.status, action.resource_type, action.state,
       action.attempt_count, action.last_error_code, action.updated_at
FROM public.telnyx_resource_release_runs AS run
JOIN public.telnyx_resource_release_actions AS action ON action.run_id = run.id
WHERE run.created_at > now() - interval '30 days'
ORDER BY run.created_at DESC, action.action_order;

-- Calls to Telnyx that were started (this is what the daily limit counts)
SELECT business_id, resource_type, call_count, first_started_at, last_started_at
FROM public.telnyx_release_automation_provider_calls
ORDER BY last_started_at DESC;
```

In the second query `attempt_count` is how often a step was looked at, not how often Telnyx was called; the third query shows the calls.

## Businesses that had already cancelled

Everything that existed before this feature is recorded as "ownership not verified", and the cut-off means the worker never picks up a subscription that ended, or an account that was deleted, before install. So nothing that is already cancelled today will be released automatically, ever. Each one is a decision for a person.

Read-only list of them (business, number, when it ended):

```sql
SELECT
  b.id                         AS business_id,
  b.name                       AS business,
  p.phone_number,
  CASE WHEN b.deleted_at IS NOT NULL THEN 'account deleted'
       ELSE 'subscription ended' END AS why,
  s.stripe_subscription_id,
  s.ended_at                   AS ended_at_saved,
  s.current_period_end         AS last_period_end,
  b.deleted_at,
  b.deletion_scheduled_for,
  b.telnyx_campaign_id,
  b.telnyx_messaging_profile_id,
  b.telnyx_voice_application_id,
  b.telnyx_resource_state,
  b.partner_id IS NOT NULL     AS partner_managed
FROM public.businesses AS b
LEFT JOIN public.subscriptions AS s ON s.business_id = b.id
LEFT JOIN public.phone_numbers AS p
  ON p.business_id = b.id AND p.resource_status <> 'released'
WHERE (s.status = 'canceled' OR b.deleted_at IS NOT NULL)
  AND (
    p.id IS NOT NULL
    OR b.telnyx_campaign_id IS NOT NULL
    OR b.telnyx_messaging_profile_id IS NOT NULL
    OR b.telnyx_voice_application_id IS NOT NULL
  )
ORDER BY COALESCE(b.deleted_at, s.ended_at, s.current_period_end) NULLS LAST;
```

`ended_at_saved` is often empty: the true end date is the `ended_at` of that subscription in Stripe. `last_period_end` is a good first guess. An account that has already been permanently deleted shows a placeholder name.

## Releasing one by hand

For a business the worker will not handle (already cancelled before install, or flagged for a decision).

1. **Confirm** in Stripe that the subscription is cancelled and when it ended (or that the account is deleted), and that the wait is over.
2. **At Telnyx (Mission Control), by a person:** confirm the number and campaign belong to this business, then remove the number from the campaign, release the number, deactivate the campaign, and delete the business's own messaging profile and voice application. Never touch the brand, the shared messaging profile, the shared voice application, or anything on the protection list.
3. **Record it locally** so the app never uses the number. This is a production data repair: show the before-state and the row counts first, then Bryan runs the writes. The writes mirror exactly what the worker records:

```sql
-- Before-state (read-only)
SELECT id, phone_number, telnyx_phone_number_id, is_active, resource_status
FROM public.phone_numbers WHERE business_id = '<business id>';
SELECT telnyx_campaign_id, telnyx_messaging_profile_id,
       telnyx_voice_application_id, telnyx_resource_state,
       active_telnyx_release_run_id
FROM public.businesses WHERE id = '<business id>';

-- Phone number (one row; must report UPDATE 1)
UPDATE public.phone_numbers
SET telnyx_phone_number_id = NULL, is_active = false,
    resource_status = 'released', released_at = now()
WHERE id = '<phone row id>' AND business_id = '<business id>'
  AND telnyx_phone_number_id = '<the Telnyx id seen in the before-state>';

-- Campaign, profile and voice application pointers (must report UPDATE 1)
UPDATE public.businesses
SET telnyx_campaign_id = NULL, campaign_status = NULL,
    campaign_status_updated_at = now(), campaign_rejection_reason = NULL,
    telnyx_messaging_profile_id = NULL, telnyx_voice_application_id = NULL,
    updated_at = now()
WHERE id = '<business id>'
  AND telnyx_campaign_id IS NOT DISTINCT FROM '<campaign id seen before, or NULL>';

-- Ownership records for what was released
UPDATE public.telnyx_managed_resources
SET ownership_state = 'released', local_claim_active = false,
    released_at = now(), updated_at = now()
WHERE business_id = '<business id>'
  AND resource_type IN ('phone_number', 'campaign', 'messaging_profile', 'voice_application')
  AND ownership_state <> 'released';
```

   Leave out of the second statement any pointer that was kept (for example a shared messaging profile). These statements have not been run anywhere; check them against the before-state each time.

If the business has an open release run that is parked (`telnyx_resource_state = 'blocked'`), a returning customer cannot set texting up again until a person clears it. There is no button for that yet; it is another by-hand repair.

## Open points

- **Brand.** The decision said "campaign and brand". The brand is kept, because migration 034 retains every brand by design and has no step that removes one. Removing brands would be a separate change to that machinery.
- **Ownership is proven automatically.** Migration 034 said existing resources are never treated as releasable automatically. This feature treats a resource as releasable only after reading it from Telnyx and finding this business's own stamp on it, at set-up and again at release. Anything without the stamp goes to a person.
- **Not verified against real Telnyx:** that a missing number, campaign, profile or application answers 404; that a deactivated campaign reads back as `EXPIRED`; how quickly "remove from campaign" takes effect before the number release is accepted. If Telnyx is slow there, the number release is retried on a later run.
- **After a completed subscription release** the business is put back in the "no number yet" state so a returning customer can set texting up again. That return journey has not been tested end to end.
- **Time limit on the release calls themselves.** Lookups at Telnyx and Stripe have short limits and no retries. The five calls that actually delete or release live in `src/lib/messaging/telnyxDestructive.ts`; they should carry the same limit (10 seconds, no retries) so one slow call cannot hold up a run. A run that outlives its caller is harmless: it starts no new work after 20 seconds, each step is reserved for 2 minutes, and a second run cannot start beside it.
- **The database test suite** (`supabase/tests/database/telnyx_release_automation.test.sql`, 277 checks) passes on a throwaway local database with every migration applied, and the migration re-runs cleanly. It has not been run against production data. The existing suites for the release machinery, account deletion and cleanup still pass with it applied.
- **A number another business once held.** If Telnyx ever sells SimplAssist a number that a different business held and released earlier, the old record makes the worker hand the new holder's release to a person rather than release it. Rare, and on the safe side.
