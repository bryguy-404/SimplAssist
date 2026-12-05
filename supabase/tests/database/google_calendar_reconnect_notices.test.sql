begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select no_plan();

insert into auth.users(id, email) values ('00000000-0000-4000-abce-000000000001', 'reconnect@example.test');
insert into businesses(id, owner_id, name, business_type, slug, billing_mode)
values ('10000000-0000-4000-abce-000000000001', '00000000-0000-4000-abce-000000000001', 'Reconnect Fixture', 'general', 'reconnect-fixture', 'stripe');

select ok(
  (select relrowsecurity from pg_class where oid = 'public.google_calendar_reconnect_notices'::regclass),
  'row level security is on'
);
select is(
  (select count(*) from pg_policies where schemaname = 'public' and tablename = 'google_calendar_reconnect_notices'),
  0::bigint,
  'no policy opens the table to browser roles'
);
select ok(not has_table_privilege('anon', 'public.google_calendar_reconnect_notices', 'SELECT'), 'visitors cannot read notices');
select ok(not has_table_privilege('authenticated', 'public.google_calendar_reconnect_notices', 'SELECT'), 'owners cannot read notices');
select ok(not has_table_privilege('authenticated', 'public.google_calendar_reconnect_notices', 'INSERT'), 'owners cannot write notices');
select ok(has_table_privilege('service_role', 'public.google_calendar_reconnect_notices', 'SELECT'), 'the server can read notices');
select ok(has_table_privilege('service_role', 'public.google_calendar_reconnect_notices', 'INSERT'), 'the server can record a notice');
select ok(has_table_privilege('service_role', 'public.google_calendar_reconnect_notices', 'UPDATE'), 'the server can stamp a notice');
select ok(has_table_privilege('service_role', 'public.google_calendar_reconnect_notices', 'DELETE'), 'the server can drop an obsolete notice');

insert into google_calendar_reconnect_notices(business_id, credential_version)
values ('10000000-0000-4000-abce-000000000001', '20000000-0000-4000-abce-000000000001');

select is(
  (select notice_attempts from google_calendar_reconnect_notices where business_id = '10000000-0000-4000-abce-000000000001'),
  0,
  'a new notice starts with no attempts'
);
select is(
  (select credential_removed from google_calendar_reconnect_notices where business_id = '10000000-0000-4000-abce-000000000001'),
  false,
  'a new notice does not claim the server removed the credential'
);
select throws_ok(
  $$update google_calendar_reconnect_notices set credential_removed = null where business_id = '10000000-0000-4000-abce-000000000001'$$,
  '23502',
  null,
  'whether the server removed the credential is always known'
);
select ok(
  (select notified_at is null and last_attempt_at is null and detected_at is not null
   from google_calendar_reconnect_notices where business_id = '10000000-0000-4000-abce-000000000001'),
  'a new notice is pending and stamped with when it was detected'
);

-- The server records with INSERT ... ON CONFLICT DO NOTHING: a second
-- rejection of the same connection must not create a second notice or reset
-- the first.
update google_calendar_reconnect_notices set notified_at = now(), notice_attempts = 1
where business_id = '10000000-0000-4000-abce-000000000001';
insert into google_calendar_reconnect_notices(business_id, credential_version)
values ('10000000-0000-4000-abce-000000000001', '20000000-0000-4000-abce-000000000001')
on conflict (business_id) do nothing;
select is(
  (select count(*) from google_calendar_reconnect_notices where business_id = '10000000-0000-4000-abce-000000000001'),
  1::bigint,
  'one notice per business'
);
select ok(
  (select notified_at is not null from google_calendar_reconnect_notices where business_id = '10000000-0000-4000-abce-000000000001'),
  'recording the same incident again keeps it marked as delivered'
);

select throws_ok(
  $$update google_calendar_reconnect_notices set notice_attempts = -1 where business_id = '10000000-0000-4000-abce-000000000001'$$,
  '23514',
  null,
  'attempts cannot go negative'
);
select throws_ok(
  $$insert into google_calendar_reconnect_notices(business_id, credential_version) values ('10000000-0000-4000-abce-00000000dead', gen_random_uuid())$$,
  '23503',
  null,
  'a notice must belong to a real business'
);

delete from businesses where id = '10000000-0000-4000-abce-000000000001';
select is(
  (select count(*) from google_calendar_reconnect_notices where business_id = '10000000-0000-4000-abce-000000000001'),
  0::bigint,
  'a notice is removed with its business'
);

select * from finish();
rollback;
