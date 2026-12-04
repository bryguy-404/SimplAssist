-- Voicemails a caller leaves after the greeting, so the business owner can
-- play them back in the dashboard.
--
-- The audio itself stays with the phone provider (as AI call recordings do)
-- and is streamed through an authenticated route. This table only holds what
-- is needed to find and verify one recording; it stores no recording URL.
--
-- Deleting the audio is handled by the existing public.voice_recordings
-- cleanup: the server registers each voicemail there with the same 30-day
-- expiry, and that table is already expedited when an account is deleted.
--
-- Written and read only by the server (service role). No browser role may
-- touch it.

begin;

create table public.voicemail_recordings (
  recording_id text primary key check (char_length(recording_id) between 1 and 200),
  business_id uuid not null references public.businesses(id) on delete cascade,
  caller_phone text not null check (char_length(caller_phone) <= 128),
  call_control_id text not null check (char_length(call_control_id) between 1 and 1000),
  call_session_id text not null check (char_length(call_session_id) between 1 and 1000),
  duration_seconds integer check (duration_seconds is null or duration_seconds between 0 and 3600),
  recorded_at timestamptz not null,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create index voicemail_recordings_business_recent
  on public.voicemail_recordings (business_id, recorded_at desc);
create index voicemail_recordings_expiry
  on public.voicemail_recordings (expires_at);

alter table public.voicemail_recordings enable row level security;

-- New tables get no automatic grants. Give the server exactly what it uses.
revoke all on public.voicemail_recordings from public, anon, authenticated;
grant select, insert, delete on public.voicemail_recordings to service_role;

-- Account deletion clears owner_id on the business row. Remove the caller
-- details at that moment; the audio is expired by the existing
-- scrub_voice_on_business_cleanup trigger on public.voice_recordings.
create function public.scrub_voicemail_business_data() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if old.owner_id is not null and new.owner_id is null then
    delete from public.voicemail_recordings where business_id = new.id;
  end if;
  return new;
end $$;

revoke all on function public.scrub_voicemail_business_data() from public, anon, authenticated;

create trigger scrub_voicemail_on_business_cleanup
  after update of owner_id on public.businesses
  for each row execute function public.scrub_voicemail_business_data();

commit;
