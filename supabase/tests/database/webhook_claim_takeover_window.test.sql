begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select no_plan();

-- outcome:reclaimed, e.g. "claimed:false", "claimed:true", "in_progress:false".
create function pg_temp.claim_within(event_id text, seconds integer)
returns text language sql as $$
  select outcome || ':' || reclaimed::text
  from public.claim_messaging_webhook_event_within(event_id, seconds);
$$;
create function pg_temp.token_of(p_event_id text) returns uuid language sql as $$
  select claim_token from public.processed_webhook_events where event_id = p_event_id;
$$;
create function pg_temp.age(p_event_id text, p_age interval) returns void language sql as $$
  update public.processed_webhook_events
  set claimed_at = now() - p_age
  where event_id = p_event_id;
$$;

-- Shape and safety settings: the same as the original claim function.
select has_function('public', 'claim_messaging_webhook_event_within', array['text', 'integer'],
  'the new claim function exists');
select has_function('public', 'claim_messaging_webhook_event', array['text'],
  'the original claim function is still there');
select is(
  (select pg_get_function_result('public.claim_messaging_webhook_event_within(text, integer)'::regprocedure)),
  'TABLE(outcome text, token uuid, reclaimed boolean)',
  'it reports the outcome, the owner token and whether it was a takeover');
select is(
  (select prosecdef from pg_proc where oid = 'public.claim_messaging_webhook_event_within(text, integer)'::regprocedure),
  false, 'it runs with the caller''s rights, like the original');
select is(
  (select proconfig from pg_proc where oid = 'public.claim_messaging_webhook_event_within(text, integer)'::regprocedure),
  (select proconfig from pg_proc where oid = 'public.claim_messaging_webhook_event(text)'::regprocedure),
  'it pins the same search path as the original');
select is(
  (select pg_get_function_result('public.claim_messaging_webhook_event(text)'::regprocedure)),
  'TABLE(outcome text, token uuid)',
  'the original function keeps its two-column result');

-- Only the server role may call it.
select is(has_function_privilege('service_role', 'public.claim_messaging_webhook_event_within(text, integer)', 'execute'),
  true, 'service_role may claim');
select is(has_function_privilege('anon', 'public.claim_messaging_webhook_event_within(text, integer)', 'execute'),
  false, 'anon may not claim');
select is(has_function_privilege('authenticated', 'public.claim_messaging_webhook_event_within(text, integer)', 'execute'),
  false, 'authenticated may not claim');
select is(
  (select count(*) from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
   where p.oid = 'public.claim_messaging_webhook_event_within(text, integer)'::regprocedure
     and a.grantee = 0),
  0::bigint, 'PUBLIC holds no rights on it');

-- Bad input is refused, and refuses before anything is written.
select throws_ok($$ select * from public.claim_messaging_webhook_event_within('  ', 20) $$,
  '22023', 'event id is required', 'a blank event id is refused');
select throws_ok($$ select * from public.claim_messaging_webhook_event_within(null, 20) $$,
  '22023', 'event id is required', 'a missing event id is refused');
select throws_ok($$ select * from public.claim_messaging_webhook_event_within('tw:bounds', 4) $$,
  '22023', 'takeover window must be between 5 and 600 seconds', 'a window under 5 seconds is refused');
select throws_ok($$ select * from public.claim_messaging_webhook_event_within('tw:bounds', 0) $$,
  '22023', 'takeover window must be between 5 and 600 seconds', 'a zero window is refused');
select throws_ok($$ select * from public.claim_messaging_webhook_event_within('tw:bounds', -30) $$,
  '22023', 'takeover window must be between 5 and 600 seconds', 'a negative window is refused');
select throws_ok($$ select * from public.claim_messaging_webhook_event_within('tw:bounds', 601) $$,
  '22023', 'takeover window must be between 5 and 600 seconds', 'a window over 10 minutes is refused');
select throws_ok($$ select * from public.claim_messaging_webhook_event_within('tw:bounds', null) $$,
  '22023', 'takeover window must be between 5 and 600 seconds', 'a missing window is refused');
select is((select count(*) from public.processed_webhook_events where event_id = 'tw:bounds'),
  0::bigint, 'a refused call writes nothing');
select is(pg_temp.claim_within('tw:edge-low', 5), 'claimed:false', 'the smallest allowed window works');
select is(pg_temp.claim_within('tw:edge-high', 600), 'claimed:false', 'the largest allowed window works');

-- A brand-new event.
select is(pg_temp.claim_within('tw:first', 20), 'claimed:false', 'a new event is claimed and is not a takeover');
select is((select processing_status from public.processed_webhook_events where event_id = 'tw:first'),
  'in_progress', 'the row is in progress');
select is((select claimed_at from public.processed_webhook_events where event_id = 'tw:first'),
  now(), 'the claim time is stored');
select is((select completed_at from public.processed_webhook_events where event_id = 'tw:first'),
  null, 'it is not complete yet');
select is((select token from public.claim_messaging_webhook_event_within('tw:token-match', 20)),
  pg_temp.token_of('tw:token-match'), 'the returned token is the stored token');

-- A duplicate while the first attempt is still running.
create temp table held as select pg_temp.token_of('tw:first') as token;
select is(pg_temp.claim_within('tw:first', 20), 'in_progress:false', 'a live attempt is reported as in progress');
select is((select token from public.claim_messaging_webhook_event_within('tw:first', 20)),
  null, 'and no token is handed out');
select is(pg_temp.token_of('tw:first'), (select token from held), 'the live holder keeps its token');

-- Just inside the chosen window: still protected.
select pg_temp.age('tw:first', interval '19 seconds');
select is(pg_temp.claim_within('tw:first', 20), 'in_progress:false', 'an attempt just inside the window is still protected');
select is(pg_temp.token_of('tw:first'), (select token from held), 'and keeps its token');
select is((select claimed_at from public.processed_webhook_events where event_id = 'tw:first'),
  now() - interval '19 seconds', 'a refused duplicate does not restart the holder''s clock');

-- Just past the chosen window: taken over, and reported as a takeover.
select pg_temp.age('tw:first', interval '21 seconds');
select is(pg_temp.claim_within('tw:first', 20), 'claimed:true', 'an attempt past the window is taken over and says so');
select isnt(pg_temp.token_of('tw:first'), (select token from held), 'the takeover gets a new token');
select is((select claimed_at from public.processed_webhook_events where event_id = 'tw:first'),
  now(), 'the takeover restarts the clock');
select is(pg_temp.claim_within('tw:first', 20), 'in_progress:false', 'the takeover is itself protected from the next duplicate');
select is((select count(*) from public.processed_webhook_events where event_id = 'tw:first'),
  1::bigint, 'still one row per event');

-- The old holder lost the claim: it can neither complete nor release it.
select is(public.complete_messaging_webhook_event('tw:first', (select token from held)), false,
  'the earlier attempt can no longer mark the event complete');
select is(public.release_messaging_webhook_claim('tw:first', (select token from held)), false,
  'the earlier attempt can no longer release the event');
select is((select processing_status from public.processed_webhook_events where event_id = 'tw:first'),
  'in_progress', 'the new holder still owns the event');

-- The window is the caller's: the same age is a takeover for a short window
-- and protected for a long one.
select is(pg_temp.claim_within('tw:window', 20), 'claimed:false', 'window check: first claim');
select pg_temp.age('tw:window', interval '30 seconds');
select is(pg_temp.claim_within('tw:window', 120), 'in_progress:false', '30 seconds old is protected with a 2 minute window');
select is(pg_temp.claim_within('tw:window', 20), 'claimed:true', '30 seconds old is taken over with a 20 second window');

-- The original function is untouched: it still waits two minutes.
select is(pg_temp.claim_within('tw:original', 20), 'claimed:false', 'original check: first claim');
select pg_temp.age('tw:original', interval '21 seconds');
select is((select outcome from public.claim_messaging_webhook_event('tw:original')),
  'in_progress', 'the original function does not take over after 21 seconds');
select pg_temp.age('tw:original', interval '1 minute 59 seconds');
select is((select outcome from public.claim_messaging_webhook_event('tw:original')),
  'in_progress', 'the original function does not take over just under two minutes');
select pg_temp.age('tw:original', interval '2 minutes 1 second');
select is((select outcome from public.claim_messaging_webhook_event('tw:original')),
  'claimed', 'the original function still takes over after two minutes');

-- Both functions share the same rows: a claim made by the original function
-- is honoured, and taken over, by the new one.
select is((select outcome from public.claim_messaging_webhook_event('tw:mixed')), 'claimed', 'mixed: original function claims');
select is(pg_temp.claim_within('tw:mixed', 20), 'in_progress:false', 'mixed: the new function respects that live claim');
select pg_temp.age('tw:mixed', interval '25 seconds');
select is(pg_temp.claim_within('tw:mixed', 20), 'claimed:true', 'mixed: and takes it over once it is past the window');
select is((select outcome from public.claim_messaging_webhook_event('tw:mixed')), 'in_progress',
  'mixed: the original function respects the new holder');

-- A finished event is final, whatever its age.
select is(pg_temp.claim_within('tw:done', 20), 'claimed:false', 'done check: first claim');
select is(public.complete_messaging_webhook_event('tw:done', pg_temp.token_of('tw:done')), true, 'the holder completes it');
select is(pg_temp.claim_within('tw:done', 20), 'completed:false', 'a finished event is reported as completed');
select is((select token from public.claim_messaging_webhook_event_within('tw:done', 20)), null, 'with no token');
select pg_temp.age('tw:done', interval '3 hours');
select is(pg_temp.claim_within('tw:done', 5), 'completed:false', 'a finished event is never taken over, however old');
select is((select processing_status from public.processed_webhook_events where event_id = 'tw:done'),
  'completed', 'and stays completed');

-- A row written by the old seen-set code (event_id only) counts as finished.
insert into public.processed_webhook_events(event_id) values ('tw:legacy');
select is(pg_temp.claim_within('tw:legacy', 5), 'completed:false', 'a legacy seen-set row is treated as completed');

-- A released event is a fresh start, not a takeover. This is the case that
-- used to be mistaken for a takeover: a slow first delivery fails and
-- releases, and the duplicate that arrives next must handle the event fully.
select is(pg_temp.claim_within('tw:released', 20), 'claimed:false', 'release check: first claim');
select pg_temp.age('tw:released', interval '90 seconds');
select is(public.release_messaging_webhook_claim('tw:released', pg_temp.token_of('tw:released')), true,
  'the holder releases after a failure');
select is((select count(*) from public.processed_webhook_events where event_id = 'tw:released'),
  0::bigint, 'the release removes the row');
select is(pg_temp.claim_within('tw:released', 20), 'claimed:false', 'the next delivery claims it as new, not as a takeover');
select is((select claimed_at from public.processed_webhook_events where event_id = 'tw:released'),
  now(), 'with a fresh claim time');

-- A takeover can be completed, and a takeover can be taken over again.
select is(pg_temp.claim_within('tw:chain', 20), 'claimed:false', 'chain: first claim');
select pg_temp.age('tw:chain', interval '1 minute');
select is(pg_temp.claim_within('tw:chain', 20), 'claimed:true', 'chain: first takeover');
select pg_temp.age('tw:chain', interval '1 minute');
select is(pg_temp.claim_within('tw:chain', 20), 'claimed:true', 'chain: second takeover');
select is(public.complete_messaging_webhook_event('tw:chain', pg_temp.token_of('tw:chain')), true,
  'chain: the last holder completes it');
select is(pg_temp.claim_within('tw:chain', 20), 'completed:false', 'chain: and it is then final');

-- Events do not interfere with each other.
select is(pg_temp.claim_within('tw:other-a', 20), 'claimed:false', 'separate events: a');
select is(pg_temp.claim_within('tw:other-b', 20), 'claimed:false', 'separate events: b');

-- The server role can run the whole lifecycle; the browser roles cannot.
set local role service_role;
select is((select outcome || ':' || reclaimed::text from public.claim_messaging_webhook_event_within('tw:role', 20)),
  'claimed:false', 'service_role can claim');
reset role;
set local role authenticated;
select throws_ok($$ select * from public.claim_messaging_webhook_event_within('tw:role-auth', 20) $$,
  '42501', null, 'authenticated cannot claim');
reset role;
set local role anon;
select throws_ok($$ select * from public.claim_messaging_webhook_event_within('tw:role-anon', 20) $$,
  '42501', null, 'anon cannot claim');
reset role;

select * from finish();
rollback;
