begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select no_plan();

create function pg_temp.claim(event_id text, event_type text default 'checkout.session.completed')
returns text language sql as $$
  select outcome || case when token is not null then ':true' else '' end
  from public.claim_stripe_webhook_event(event_id, event_type);
$$;
create function pg_temp.token_of(event_id text) returns uuid language sql as $$
  select claim_token from public.stripe_webhook_events where id = event_id;
$$;

-- Shape.
select has_column('public', 'stripe_webhook_events', 'claimed_at', 'claimed_at exists');
select has_column('public', 'stripe_webhook_events', 'claim_token', 'claim_token exists');
select col_not_null('public', 'stripe_webhook_events', 'claimed_at', 'claimed_at is always set');
select col_has_default('public', 'stripe_webhook_events', 'claimed_at', 'inserts that do not know the column still get a claim time');
select has_column('public', 'stripe_webhook_events', 'claim_attempts', 'claim_attempts exists');
select col_not_null('public', 'stripe_webhook_events', 'claim_attempts', 'claim_attempts is always set');

-- The code that is live before the deploy inserts only id and event_type.
insert into public.stripe_webhook_events(id, event_type) values ('evt_legacy_insert', 'invoice.paid');
select is((select claimed_at from public.stripe_webhook_events where id = 'evt_legacy_insert'), now(),
  'a legacy insert is stamped with the claim time');
select is(pg_temp.token_of('evt_legacy_insert'), null, 'a legacy insert carries no token');
select is((select claim_attempts from public.stripe_webhook_events where id = 'evt_legacy_insert'), 1, 'a legacy insert counts as the first attempt');

-- First claim.
select is(pg_temp.claim('evt_first'), 'claimed:true', 'a new event is claimed with a token');
select is((select event_type from public.stripe_webhook_events where id = 'evt_first'), 'checkout.session.completed', 'event type is stored');
select is((select claimed_at from public.stripe_webhook_events where id = 'evt_first'), now(), 'claim time is stored');
select isnt(pg_temp.token_of('evt_first'), null, 'the token is stored on the row');
select is((select token from public.claim_stripe_webhook_event('evt_token_match', 'invoice.paid')), pg_temp.token_of('evt_token_match'),
  'the returned token is the stored token');

-- A retry while the first attempt is still running is not acknowledged and
-- does not disturb the holder.
create temp table held as select pg_temp.token_of('evt_first') as token;
select is(pg_temp.claim('evt_first'), 'in_progress', 'a live attempt is reported as in progress');
select is(pg_temp.token_of('evt_first'), (select token from held), 'the live holder keeps its token');
update public.stripe_webhook_events set claimed_at = now() - interval '9 minutes 59 seconds' where id = 'evt_first';
select is(pg_temp.claim('evt_first'), 'in_progress', 'an attempt just inside the window is still protected');
select is(pg_temp.token_of('evt_first'), (select token from held), 'and still keeps its token');

-- An attempt that went quiet is taken over.
update public.stripe_webhook_events set claimed_at = now() - interval '10 minutes 1 second' where id = 'evt_first';
select is(pg_temp.claim('evt_first'), 'claimed:true', 'a stale attempt is taken over');
select isnt(pg_temp.token_of('evt_first'), (select token from held), 'the takeover gets a new token');
select is((select claimed_at from public.stripe_webhook_events where id = 'evt_first'), now(), 'the takeover restarts the clock');
select is(pg_temp.claim('evt_first'), 'in_progress', 'the takeover is itself protected from the next retry');
select is((select count(*) from public.stripe_webhook_events where id = 'evt_first'), 1::bigint, 'still one row per event');

-- A stale row written by the old code (no token) is taken over the same way.
update public.stripe_webhook_events set claimed_at = now() - interval '2 hours' where id = 'evt_legacy_insert';
select is(pg_temp.claim('evt_legacy_insert', 'invoice.paid'), 'claimed:true', 'a stranded legacy row is taken over');
select isnt(pg_temp.token_of('evt_legacy_insert'), null, 'and now carries a token');

-- A recorded failure is retried at once, whatever its age.
select pg_temp.claim('evt_failed');
update public.stripe_webhook_events set processing_error = 'handler failed' where id = 'evt_failed';
select is(pg_temp.claim('evt_failed'), 'claimed:true', 'a recorded failure is claimed immediately');
select is((select processing_error from public.stripe_webhook_events where id = 'evt_failed'), null, 'taking the claim clears the old error');
select is(pg_temp.claim('evt_failed'), 'in_progress', 'a second simultaneous retry of the failed event does not also win');

-- A processed event is never claimed again, however old or however marked.
select pg_temp.claim('evt_done');
create temp table done as select pg_temp.token_of('evt_done') as token;
update public.stripe_webhook_events set processed_at = now(), claimed_at = now() - interval '3 days' where id = 'evt_done';
select is(pg_temp.claim('evt_done'), 'completed', 'a processed event is reported completed');
update public.stripe_webhook_events set processing_error = 'stale note' where id = 'evt_done';
select is(pg_temp.claim('evt_done'), 'completed', 'a processed event is never re-claimed even with an error note');
select is(pg_temp.token_of('evt_done'), (select token from done), 'a processed row is left untouched');
select is((select processing_error from public.stripe_webhook_events where id = 'evt_done'), 'stale note', 'including its error note');

-- A retry or takeover is told that it is one; a first claim is not.
select is((select reclaimed from public.claim_stripe_webhook_event('evt_flag', 'customer.subscription.updated')), false,
  'a first claim is not flagged as a retry');
select is((select claim_attempts from public.stripe_webhook_events where id = 'evt_flag'), 1, 'a first claim is attempt 1');
select is((select reclaimed from public.claim_stripe_webhook_event('evt_flag', 'customer.subscription.updated')), false,
  'a refused retry is not flagged');
select is((select claim_attempts from public.stripe_webhook_events where id = 'evt_flag'), 1, 'a refused retry does not count as an attempt');
update public.stripe_webhook_events set claimed_at = now() - interval '11 minutes' where id = 'evt_flag';
select is((select reclaimed from public.claim_stripe_webhook_event('evt_flag', 'customer.subscription.updated')), true,
  'a takeover of a stale attempt is flagged as a retry');
select is((select claim_attempts from public.stripe_webhook_events where id = 'evt_flag'), 2, 'the takeover is attempt 2');
update public.stripe_webhook_events set processing_error = 'handler failed' where id = 'evt_flag';
select is((select reclaimed from public.claim_stripe_webhook_event('evt_flag', 'customer.subscription.updated')), true,
  'a retry of a recorded failure is flagged as a retry');
select is((select claim_attempts from public.stripe_webhook_events where id = 'evt_flag'), 3, 'the retry is attempt 3');
update public.stripe_webhook_events set processed_at = now() where id = 'evt_flag';
select is((select reclaimed from public.claim_stripe_webhook_event('evt_flag', 'customer.subscription.updated')), false,
  'a completed event is not flagged');
select is((select claim_attempts from public.stripe_webhook_events where id = 'evt_flag'), 3, 'a completed event stops counting');
-- A stranded row written by the old code is a retry when the new code takes it.
insert into public.stripe_webhook_events(id, event_type, claimed_at) values ('evt_legacy_flag', 'customer.subscription.updated', now() - interval '1 hour');
select is((select reclaimed from public.claim_stripe_webhook_event('evt_legacy_flag', 'customer.subscription.updated')), true,
  'taking over a stranded legacy row is flagged as a retry');

-- Bad input.
select throws_ok($$select * from public.claim_stripe_webhook_event('', 'invoice.paid')$$, '22023', null, 'an empty event id is refused');
select throws_ok($$select * from public.claim_stripe_webhook_event(null, 'invoice.paid')$$, '22023', null, 'a missing event id is refused');
select throws_ok($$select * from public.claim_stripe_webhook_event('evt_x', '  ')$$, '22023', null, 'an empty event type is refused');
select is((select count(*) from public.stripe_webhook_events where id = 'evt_x'), 0::bigint, 'a refused claim writes nothing');

-- Access: server only.
select ok((select relrowsecurity from pg_class where oid = 'public.stripe_webhook_events'::regclass), 'row level security is on');
select is((select count(*) from pg_policies where schemaname = 'public' and tablename = 'stripe_webhook_events'), 0::bigint, 'no policy opens the table to browser keys');
select ok(has_function_privilege('service_role', 'public.claim_stripe_webhook_event(text,text)', 'EXECUTE'), 'the server can claim');
select ok(not has_function_privilege('anon', 'public.claim_stripe_webhook_event(text,text)', 'EXECUTE'), 'anonymous keys cannot claim');
select ok(not has_function_privilege('authenticated', 'public.claim_stripe_webhook_event(text,text)', 'EXECUTE'), 'signed-in users cannot claim');
select ok(has_table_privilege('service_role', 'public.stripe_webhook_events', 'SELECT'), 'the server can read events');
select ok(has_table_privilege('service_role', 'public.stripe_webhook_events', 'INSERT'), 'the server can add events');
select ok(has_table_privilege('service_role', 'public.stripe_webhook_events', 'UPDATE'), 'the server can update events');
select ok(has_table_privilege('service_role', 'public.stripe_webhook_events', 'DELETE'), 'the server can delete events');
-- A comma list means "any of these", so it proves none is held.
select ok(not has_table_privilege('anon', 'public.stripe_webhook_events', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'),
  'anonymous keys hold no privilege on the table');
select ok(not has_table_privilege('authenticated', 'public.stripe_webhook_events', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'),
  'signed-in users hold no privilege on the table');

-- The server role can really use it end to end with row level security on.
set local role service_role;
select is((select outcome from public.claim_stripe_webhook_event('evt_as_service', 'invoice.paid')), 'claimed', 'service_role claims through row level security');
update public.stripe_webhook_events set processed_at = now() where id = 'evt_as_service' and claim_token is not null;
select is((select outcome from public.claim_stripe_webhook_event('evt_as_service', 'invoice.paid')), 'completed', 'service_role can mark its claim processed');
reset role;

select * from finish();
rollback;
