-- Account deletion left personal data behind in a few child tables.
--
-- cleanup_expired_business scrubs the business row, contacts and messages,
-- and newer features add their own tombstone triggers. These older tables
-- were never covered, so they kept their contents after the account was
-- permanently deleted:
--
--   call_forwarding_attempts     caller and forward-to phone numbers
--   knowledge_gaps               customer questions and the AI's answers
--   telnyx_registration_events   raw carrier request/response bodies (legal
--                                name, EIN, address, representative) and
--                                rejection text
--   a2p_risk_review_events       risk-screen message, findings and payload
--                                (the same text the business row already
--                                has scrubbed)
--   rejected_brands / rejected_campaigns
--                                archived carrier rejection text (the same
--                                text the business row already has scrubbed)
--
-- This follows the existing pattern (see scrub_voicemail_on_business_cleanup):
-- a trigger on public.businesses that fires when owner_id is cleared, which
-- only cleanup_expired_business does. The live cleanup function is not
-- touched. Rows that carry audit or provider-release value are kept with
-- only their free text and payloads blanked: event type, provider resource
-- ids, statuses and timestamps all survive.
--
-- One payload is kept on purpose: an unresolved phone-number order attempt
-- (phone_number_order_create_intent, status 'started') keeps its format
-- version and the Telnyx number that was requested. That number is the only
-- record of which number a lost order may have bought, so whoever releases
-- the account's Telnyx resources can still look it up. Everything else in
-- that payload is dropped.
--
-- The same rules are applied to rows written AFTER the scrub (sections D
-- and D2): a late row for a scrubbed account is stored blank, or refused
-- when the table has nothing but personal data in it.
--
-- Section D3 lets account cleanup ask which scrubbed accounts still have logo
-- files in storage, so it can remove them through the Storage API.
--
-- Safe to run more than once.

begin;

-- ============================================================================
-- A. One definition of "this business has been permanently scrubbed"
-- ============================================================================
-- cleanup_pii_scrubbed_at arrived in migration 034; the '[deleted]' name
-- recognises any tombstone scrubbed before that column existed.

create or replace function public.business_is_scrubbed_tombstone(
  p_business_id uuid
) returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.businesses as business
    where business.id = p_business_id
      and business.deleted_at is not null
      and business.owner_id is null
      and (
        business.cleanup_pii_scrubbed_at is not null
        or business.name = '[deleted]'
      )
  );
$$;

-- ============================================================================
-- A2. What a carrier audit row may keep once its account is scrubbed
-- ============================================================================
-- Nothing, with one exception. An unresolved phone-number order attempt is
-- the fence that says "a paid order may have reached Telnyx and its outcome
-- was never learned". The code that settles it (numbers.ts and launch.ts)
-- reads exactly two keys from it: version and phoneNumber. Those two are
-- provider facts, not customer data, and they are kept only while the
-- attempt is still unresolved. The other create intents carry nothing that
-- is read back, so they keep nothing.

create or replace function public.scrubbed_registration_event_payload(
  p_event_type text,
  p_status text,
  p_raw_payload jsonb
) returns jsonb
language sql
immutable
set search_path = ''
as $$
  select case
    when p_event_type = 'phone_number_order_create_intent'
         and p_status = 'started'
         and jsonb_typeof(p_raw_payload) = 'object'
         and jsonb_typeof(p_raw_payload -> 'phoneNumber') = 'string'
         and (p_raw_payload ->> 'phoneNumber') ~ '^\+[1-9][0-9]{6,14}$'
      then
        case
          when jsonb_typeof(p_raw_payload -> 'version') = 'number'
            then jsonb_build_object('version', p_raw_payload -> 'version')
          else '{}'::jsonb
        end
        || jsonb_build_object('phoneNumber', p_raw_payload -> 'phoneNumber')
    else null
  end;
$$;

-- A risk-review row keeps which staff member reviewed it and nothing else.
create or replace function public.scrubbed_risk_review_event_payload(
  p_raw_payload jsonb
) returns jsonb
language sql
immutable
set search_path = ''
as $$
  select case
    when jsonb_typeof(p_raw_payload) = 'object' and p_raw_payload ? 'reviewedBy'
      then jsonb_build_object('reviewedBy', p_raw_payload -> 'reviewedBy')
    else null
  end;
$$;

-- ============================================================================
-- B. The scrub itself
-- ============================================================================
-- Does nothing unless the business is already a scrubbed tombstone, so it can
-- never remove a live or grace-period account's data. Every statement is
-- guarded so a repeat run changes no rows.

create or replace function public.scrub_deleted_business_child_pii(
  p_business_id uuid
) returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not public.business_is_scrubbed_tombstone(p_business_id) then
    return;
  end if;

  -- Per-call forwarding state: caller number, the owner's forward-to number
  -- and provider error text. Nothing reads it once the account is gone.
  delete from public.call_forwarding_attempts
  where business_id = p_business_id;

  -- Customer questions the AI could not answer, with the AI's replies.
  delete from public.knowledge_gaps
  where business_id = p_business_id;

  -- Carrier audit trail: keep what happened and to which provider resource,
  -- drop the bodies and rejection text (see section A2 for the one payload
  -- that is reduced instead of dropped).
  update public.telnyx_registration_events as event
  set raw_payload = public.scrubbed_registration_event_payload(
        event.event_type, event.status, event.raw_payload
      ),
      rejection_reason = null
  where event.business_id = p_business_id
    and (
      event.rejection_reason is not null
      or event.raw_payload is distinct from
         public.scrubbed_registration_event_payload(
           event.event_type, event.status, event.raw_payload
         )
    );

  -- Risk-review audit trail: keep the event, its status and which staff
  -- member reviewed it; drop the message, findings and the rest of the
  -- payload.
  update public.a2p_risk_review_events as event
  set message = null,
      findings = null,
      raw_payload = public.scrubbed_risk_review_event_payload(event.raw_payload)
  where event.business_id = p_business_id
    and (
      event.message is not null
      or event.findings is not null
      or event.raw_payload is distinct from
         public.scrubbed_risk_review_event_payload(event.raw_payload)
    );

  -- Archived rejections: keep the provider ids and the provider-side
  -- deletion outcome (needed to release leftovers), drop the carrier's text.
  update public.rejected_brands
  set rejection_reason = null
  where business_id = p_business_id
    and rejection_reason is not null;

  update public.rejected_campaigns
  set rejection_reason = null
  where business_id = p_business_id
    and rejection_reason is not null;
end;
$$;

-- ============================================================================
-- C. Run it when an account is permanently scrubbed
-- ============================================================================

create or replace function public.scrub_account_deletion_child_pii()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.owner_id is not null and new.owner_id is null then
    perform public.scrub_deleted_business_child_pii(new.id);
  end if;
  return new;
end;
$$;

drop trigger if exists scrub_child_pii_on_business_cleanup
  on public.businesses;
create trigger scrub_child_pii_on_business_cleanup
  after update of owner_id on public.businesses
  for each row execute function public.scrub_account_deletion_child_pii();

-- ============================================================================
-- D. Keep a scrubbed account's carrier audit trail blank
-- ============================================================================
-- Provider release work can still log events for an account after it has
-- been scrubbed. Those rows keep their type, resource id and status, but a
-- body or rejection text written later is dropped on the way in. Settling an
-- unresolved phone-number order attempt (a status change) drops the number
-- it was holding as well.

create or replace function public.keep_scrubbed_registration_events_blank()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if (new.raw_payload is not null or new.rejection_reason is not null)
     and public.business_is_scrubbed_tombstone(new.business_id) then
    new.raw_payload := public.scrubbed_registration_event_payload(
      new.event_type, new.status, new.raw_payload
    );
    new.rejection_reason := null;
  end if;
  return new;
end;
$$;

drop trigger if exists keep_scrubbed_registration_events_blank
  on public.telnyx_registration_events;
create trigger keep_scrubbed_registration_events_blank
  before insert or update of raw_payload, rejection_reason, status
  on public.telnyx_registration_events
  for each row execute function public.keep_scrubbed_registration_events_blank();

-- ============================================================================
-- D2. The other scrubbed tables get the same protection for late rows
-- ============================================================================
-- A request that was already running when an account was scrubbed, or a
-- staff action aimed at a scrubbed account (the admin risk approval takes any
-- business id and stores the reviewer's note), could otherwise put personal
-- text back after the scrub.

-- Risk-review rows: stored without message or findings, payload reduced to
-- the reviewer.
create or replace function public.keep_scrubbed_risk_review_events_blank()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if (new.message is not null
      or new.findings is not null
      or new.raw_payload is not null)
     and public.business_is_scrubbed_tombstone(new.business_id) then
    new.message := null;
    new.findings := null;
    new.raw_payload :=
      public.scrubbed_risk_review_event_payload(new.raw_payload);
  end if;
  return new;
end;
$$;

drop trigger if exists keep_scrubbed_risk_review_events_blank
  on public.a2p_risk_review_events;
create trigger keep_scrubbed_risk_review_events_blank
  before insert or update of message, findings, raw_payload
  on public.a2p_risk_review_events
  for each row execute function public.keep_scrubbed_risk_review_events_blank();

-- Archived rejections: stored without the carrier's text. Provider ids and
-- the provider-side deletion outcome are still recorded.
create or replace function public.keep_scrubbed_rejection_archive_blank()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.rejection_reason is not null
     and public.business_is_scrubbed_tombstone(new.business_id) then
    new.rejection_reason := null;
  end if;
  return new;
end;
$$;

drop trigger if exists keep_scrubbed_rejection_archive_blank
  on public.rejected_brands;
create trigger keep_scrubbed_rejection_archive_blank
  before insert or update of rejection_reason on public.rejected_brands
  for each row execute function public.keep_scrubbed_rejection_archive_blank();

drop trigger if exists keep_scrubbed_rejection_archive_blank
  on public.rejected_campaigns;
create trigger keep_scrubbed_rejection_archive_blank
  before insert or update of rejection_reason on public.rejected_campaigns
  for each row execute function public.keep_scrubbed_rejection_archive_blank();

-- Forwarding attempts and knowledge gaps are nothing but personal data
-- (phone numbers, customer questions), so there is no blank form to store.
-- A new row for a scrubbed account is refused. Nothing legitimate writes one:
-- a scrubbed account has no forward-to number, no subscription and no AI
-- settings left.
create or replace function public.refuse_rows_for_scrubbed_business()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if public.business_is_scrubbed_tombstone(new.business_id) then
    raise exception
      'business % was permanently deleted; % no longer accepts rows for it',
      new.business_id, tg_table_name
      using errcode = '23514';
  end if;
  return new;
end;
$$;

drop trigger if exists refuse_rows_for_scrubbed_business
  on public.call_forwarding_attempts;
create trigger refuse_rows_for_scrubbed_business
  before insert on public.call_forwarding_attempts
  for each row execute function public.refuse_rows_for_scrubbed_business();

drop trigger if exists refuse_rows_for_scrubbed_business
  on public.knowledge_gaps;
create trigger refuse_rows_for_scrubbed_business
  before insert on public.knowledge_gaps
  for each row execute function public.refuse_rows_for_scrubbed_business();

-- ============================================================================
-- D3. Which scrubbed accounts still have logo files in storage
-- ============================================================================
-- Widget logos are stored as widget-logos/<business id>/<file>. Account
-- cleanup removes them through the Storage API; this only tells it where to
-- look, so it never has to page through every live account's folder to find
-- the few that belong to scrubbed accounts. An emptied folder drops out of
-- the answer by itself, so repeated runs always move forward. The order is
-- random so that one folder that keeps failing cannot hold up the others.
--
-- Read-only: files are never removed from here.

create or replace function public.list_scrubbed_business_logo_folders(
  p_limit integer
) returns table (business_id uuid)
language sql
volatile
security definer
set search_path = ''
as $$
  select business.id
  from public.businesses as business
  where business.deleted_at is not null
    and business.owner_id is null
    and (
      business.cleanup_pii_scrubbed_at is not null
      or business.name = '[deleted]'
    )
    and exists (
      select 1
      from storage.objects as stored
      where stored.bucket_id = 'widget-logos'
        -- Every name that starts with "<business id>/" ("0" is the
        -- character right after "/").
        and stored.name collate "C" >= (business.id::text || '/') collate "C"
        and stored.name collate "C" <  (business.id::text || '0') collate "C"
    )
  order by random()
  limit least(greatest(coalesce(p_limit, 0), 0), 500);
$$;

-- ============================================================================
-- E. Execution boundary
-- ============================================================================
-- Internal only. Triggers run their functions regardless of EXECUTE rights;
-- no API role may call any of these directly. The one exception is the logo
-- folder listing, which the server (service role) calls during cleanup.

revoke all on function public.business_is_scrubbed_tombstone(uuid)
  from public, anon, authenticated, service_role;
revoke all on function public.scrubbed_registration_event_payload(text, text, jsonb)
  from public, anon, authenticated, service_role;
revoke all on function public.scrub_deleted_business_child_pii(uuid)
  from public, anon, authenticated, service_role;
revoke all on function public.scrub_account_deletion_child_pii()
  from public, anon, authenticated, service_role;
revoke all on function public.keep_scrubbed_registration_events_blank()
  from public, anon, authenticated, service_role;
revoke all on function public.scrubbed_risk_review_event_payload(jsonb)
  from public, anon, authenticated, service_role;
revoke all on function public.keep_scrubbed_risk_review_events_blank()
  from public, anon, authenticated, service_role;
revoke all on function public.keep_scrubbed_rejection_archive_blank()
  from public, anon, authenticated, service_role;
revoke all on function public.refuse_rows_for_scrubbed_business()
  from public, anon, authenticated, service_role;

revoke all on function public.list_scrubbed_business_logo_folders(integer)
  from public, anon, authenticated, service_role;
grant execute on function public.list_scrubbed_business_logo_folders(integer)
  to service_role;

comment on function public.scrub_deleted_business_child_pii(uuid) is
  'Removes personal data from older child tables of a permanently scrubbed business. No-op for any business that is not a scrubbed tombstone.';
comment on function public.keep_scrubbed_registration_events_blank() is
  'Drops rejection_reason and reduces raw_payload (see scrubbed_registration_event_payload) on carrier audit rows written for an already scrubbed business.';
comment on function public.list_scrubbed_business_logo_folders(integer) is
  'Ids of permanently scrubbed businesses that still have files under widget-logos/<id>/. Read-only; account cleanup removes the files through the Storage API.';
comment on function public.refuse_rows_for_scrubbed_business() is
  'Refuses new rows for a permanently scrubbed business in tables that hold only personal data.';
comment on function public.scrubbed_registration_event_payload(text, text, jsonb) is
  'What a carrier audit row keeps after its account is scrubbed: version and phoneNumber of an unresolved phone-number order attempt, otherwise nothing.';

-- ============================================================================
-- F. One-time catch-up for accounts that were scrubbed before this migration
-- ============================================================================
-- Touches only businesses that are already permanently scrubbed, and only
-- the rows listed in section B. Changes nothing on a repeat run.

do $catch_up$
declare
  v_business_id uuid;
begin
  for v_business_id in
    select business.id
    from public.businesses as business
    where business.deleted_at is not null
      and business.owner_id is null
      and (
        business.cleanup_pii_scrubbed_at is not null
        or business.name = '[deleted]'
      )
    order by business.id
  loop
    perform public.scrub_deleted_business_child_pii(v_business_id);
  end loop;
end;
$catch_up$;

commit;
