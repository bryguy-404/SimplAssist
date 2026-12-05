begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select no_plan();

-- now() is fixed for the whole transaction, so "time passing" is simulated by
-- moving a job's own timestamps into the past.

-- Fixtures: businesses with one SMS conversation each.
create temp table fx(
  label text primary key, business_id uuid, owner_id uuid,
  contact_id uuid, conversation_id uuid
);
create function pg_temp.make_business(p_label text) returns void
language plpgsql as $$
declare
  b uuid := gen_random_uuid(); o uuid := gen_random_uuid(); c uuid; v uuid;
begin
  insert into auth.users(id, email) values (o, o || '@example.test');
  insert into public.businesses(id, owner_id, name, business_type, slug)
    values (b, o, 'Reply jobs ' || p_label, 'general', 'reply-jobs-' || b);
  insert into public.contacts(business_id, name, source_channel, phone_number)
    values (b, p_label, 'sms', '+15745550100') returning id into c;
  insert into public.conversations(business_id, contact_id, channel, status)
    values (b, c, 'sms', 'active') returning id into v;
  insert into fx values (p_label, b, o, c, v);
end $$;

create function pg_temp.new_message(
  p_business text default 'main', p_role text default 'customer',
  p_channel text default 'sms'
) returns uuid language sql as $$
  insert into public.messages(business_id, conversation_id, role, channel, content)
  select business_id, conversation_id, p_role, p_channel, 'Fixture text'
  from fx where label = p_business
  returning id;
$$;

-- Jobs created through the real enqueue function, remembered by label.
create temp table jobs(label text primary key, id uuid, message_id uuid);
create function pg_temp.new_job(
  p_label text, p_purpose text default 'ai_reply', p_business text default 'main'
) returns uuid language plpgsql as $$
declare m uuid := pg_temp.new_message(p_business); j uuid;
begin
  select public.enqueue_ai_reply_job(m, business_id, conversation_id, p_purpose, '+15745550200')
    into j from fx where label = p_business;
  insert into jobs values (p_label, j, m);
  return j;
end $$;
create function pg_temp.id_of(p_label text) returns uuid language sql as $$
  select id from jobs where label = p_label;
$$;
create function pg_temp.job(p_label text) returns public.ai_reply_jobs language sql as $$
  select j.* from public.ai_reply_jobs j where j.id = pg_temp.id_of(p_label);
$$;
-- Enqueue + start in one step; returns the owner token.
create function pg_temp.running_job(p_label text) returns uuid language sql as $$
  select public.start_ai_reply_job(pg_temp.new_job(p_label));
$$;
create function pg_temp.enqueue_sql(
  p_message uuid, p_business text, p_purpose text, p_number text
) returns text language sql as $$
  select format(
    'select public.enqueue_ai_reply_job(%L, %L, %L, %L, %L)',
    p_message, business_id, conversation_id, p_purpose, p_number
  ) from fx where label = p_business;
$$;

select pg_temp.make_business('main');
select pg_temp.make_business('other');
select pg_temp.make_business('inbox');
select pg_temp.make_business('scrubbed');

-- ---------------------------------------------------------------------------
-- Shape and access: server only.
-- ---------------------------------------------------------------------------
select has_table('public', 'ai_reply_jobs', 'the job table exists');
select col_not_null('public', 'ai_reply_jobs', 'source_message_id', 'every job points at its inbound text');
select col_is_unique('public', 'ai_reply_jobs', 'source_message_id', 'one job per inbound text');
select hasnt_column('public', 'ai_reply_jobs', 'content', 'the job holds no message text');
select hasnt_column('public', 'ai_reply_jobs', 'customer_number', 'the job holds no customer number');
select ok((select relrowsecurity from pg_class where oid = 'public.ai_reply_jobs'::regclass), 'row level security is on');
select is((select count(*) from pg_policies where schemaname = 'public' and tablename = 'ai_reply_jobs'), 0::bigint,
  'no policy opens the table to browser keys');
select ok(has_table_privilege('service_role', 'public.ai_reply_jobs', 'SELECT'), 'the server can read jobs');
select ok(has_table_privilege('service_role', 'public.ai_reply_jobs', 'INSERT'), 'the server can add jobs');
select ok(has_table_privilege('service_role', 'public.ai_reply_jobs', 'UPDATE'), 'the server can update jobs');
select ok(has_table_privilege('service_role', 'public.ai_reply_jobs', 'DELETE'), 'the server can delete jobs');
-- A comma list means "any of these", so it proves none is held.
select ok(not has_table_privilege('anon', 'public.ai_reply_jobs', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'),
  'anonymous keys hold no privilege on the table');
select ok(not has_table_privilege('authenticated', 'public.ai_reply_jobs', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'),
  'signed-in users hold no privilege on the table');

create temp table job_functions(signature text);
insert into job_functions values
  ('public.enqueue_ai_reply_job(uuid,uuid,uuid,text,text)'),
  ('public.start_ai_reply_job(uuid)'),
  ('public.claim_due_ai_reply_jobs(integer)'),
  ('public.heartbeat_ai_reply_job(uuid,uuid)'),
  ('public.note_ai_reply_job_send_key(uuid,uuid,text)'),
  ('public.take_unreported_ai_reply_job_failures(integer)'),
  ('public.finish_ai_reply_job(uuid,uuid,text,text)'),
  ('public.release_ai_reply_job(uuid,uuid,text,integer,boolean)');
select is((select count(*) from job_functions where has_function_privilege('service_role', signature, 'EXECUTE')), 8::bigint,
  'the server can call every job function');
select is((select count(*) from job_functions where has_function_privilege('anon', signature, 'EXECUTE')), 0::bigint,
  'anonymous keys can call no job function');
select is((select count(*) from job_functions where has_function_privilege('authenticated', signature, 'EXECUTE')), 0::bigint,
  'signed-in users can call no job function');
select is((select count(*) from job_functions where (select prosecdef from pg_proc where oid = signature::regprocedure)), 0::bigint,
  'no job function runs with elevated rights');
select ok(not has_function_privilege('anon', 'public.scrub_ai_reply_jobs_business_data()', 'EXECUTE'),
  'anonymous keys cannot call the cleanup trigger function');
select ok(not has_function_privilege('authenticated', 'public.scrub_ai_reply_jobs_business_data()', 'EXECUTE'),
  'signed-in users cannot call the cleanup trigger function');

-- ---------------------------------------------------------------------------
-- Recording an owed reply.
-- ---------------------------------------------------------------------------
select pg_temp.new_job('first');
select is((pg_temp.job('first')).status, 'pending', 'a new job waits for a worker');
select is((pg_temp.job('first')).attempts, 0, 'a new job has used no tries');
select is((pg_temp.job('first')).purpose, 'ai_reply', 'the purpose is stored');
select is((pg_temp.job('first')).business_number, '+15745550200', 'the business number is stored');
select is((pg_temp.job('first')).business_id, (select business_id from fx where label = 'main'), 'the business comes from the saved message');
select is((pg_temp.job('first')).conversation_id, (select conversation_id from fx where label = 'main'), 'the conversation comes from the saved message');
select is((pg_temp.job('first')).claim_token, null, 'nobody owns a new job');
select is((pg_temp.job('first')).finished_at, null, 'a new job is open');
select is((pg_temp.job('first')).next_attempt_at, now() + interval '2 minutes',
  'the sweeper leaves a new job alone for 2 minutes');

select is(
  (select public.enqueue_ai_reply_job(jobs.message_id, fx.business_id, fx.conversation_id, 'ai_reply', '+15745550200')
   from jobs, fx where jobs.label = 'first' and fx.label = 'main'),
  pg_temp.id_of('first'),
  'recording the same text again returns the same job');
select is((select count(*) from public.ai_reply_jobs where source_message_id = (select message_id from jobs where label = 'first')),
  1::bigint, 'and still one job exists for that text');

select pg_temp.new_job('photo', 'mms_fallback');
select is((pg_temp.job('photo')).purpose, 'mms_fallback', 'a photo note job is recorded with its purpose');

create temp table loose as
  select pg_temp.new_message() as customer_text,
         pg_temp.new_message('main', 'assistant') as assistant_text,
         pg_temp.new_message('main', 'customer', 'web_chat') as chat_text,
         pg_temp.new_message('other') as other_business_text;
select throws_ok(pg_temp.enqueue_sql(gen_random_uuid(), 'main', 'ai_reply', '+15745550200'),
  'P0002', 'ai_reply_job_source_not_found', 'a job needs a saved message');
select throws_ok(pg_temp.enqueue_sql((select assistant_text from loose), 'main', 'ai_reply', '+15745550200'),
  'P0002', 'ai_reply_job_source_not_found', 'only a customer message can be owed a reply');
select throws_ok(pg_temp.enqueue_sql((select chat_text from loose), 'main', 'ai_reply', '+15745550200'),
  'P0002', 'ai_reply_job_source_not_found', 'only a text message can be owed a text reply');
select throws_ok(pg_temp.enqueue_sql((select other_business_text from loose), 'main', 'ai_reply', '+15745550200'),
  'P0002', 'ai_reply_job_source_not_found', 'a message of another business cannot be recorded for this one');
select throws_ok(pg_temp.enqueue_sql((select customer_text from loose), 'main', 'review_invitation', '+15745550200'),
  '22023', 'ai_reply_job_invalid', 'an unknown purpose is refused');
select throws_ok(pg_temp.enqueue_sql((select customer_text from loose), 'main', 'ai_reply', '5745550200'),
  '22023', 'ai_reply_job_invalid', 'a malformed business number is refused');
select throws_ok($$select public.enqueue_ai_reply_job(null, gen_random_uuid(), gen_random_uuid(), 'ai_reply', '+15745550200')$$,
  '22023', 'ai_reply_job_invalid', 'a missing message id is refused');
select throws_ok($$select public.enqueue_ai_reply_job(gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), null, '+15745550200')$$,
  '22023', 'ai_reply_job_invalid', 'a missing purpose is refused');
select is((select count(*) from public.ai_reply_jobs where source_message_id in (
    select customer_text from loose union all select assistant_text from loose
    union all select chat_text from loose union all select other_business_text from loose)),
  0::bigint, 'a refused request writes nothing');
-- An existing job cannot be re-read under another business's name.
select throws_ok(pg_temp.enqueue_sql((select message_id from jobs where label = 'first'), 'other', 'ai_reply', '+15745550200'),
  '22023', 'ai_reply_job_source_mismatch', 'an existing job is not handed to another business');

-- ---------------------------------------------------------------------------
-- Starting, reporting in, closing and handing back.
-- ---------------------------------------------------------------------------
create temp table tokens(label text primary key, token uuid);

insert into tokens select 'first', public.start_ai_reply_job(pg_temp.id_of('first'));
select isnt((select token from tokens where label = 'first'), null, 'starting a new job returns an owner token');
select is((pg_temp.job('first')).status, 'running', 'the started job is running');
select is((pg_temp.job('first')).claim_token, (select token from tokens where label = 'first'), 'the returned token is the stored token');
select is((pg_temp.job('first')).attempts, 1, 'starting uses the first try');
select is((pg_temp.job('first')).claimed_at, now(), 'starting records a sign of life');
select is(public.start_ai_reply_job(pg_temp.id_of('first')), null, 'a running job cannot be started a second time');
select is((pg_temp.job('first')).claim_token, (select token from tokens where label = 'first'), 'and its owner keeps the token');
select is(public.start_ai_reply_job(gen_random_uuid()), null, 'an unknown job cannot be started');

-- Reporting in.
update public.ai_reply_jobs set claimed_at = now() - interval '90 seconds' where id = pg_temp.id_of('first');
select is(public.heartbeat_ai_reply_job(pg_temp.id_of('first'), gen_random_uuid()), false, 'a stranger cannot report in for a job');
select is((pg_temp.job('first')).claimed_at, now() - interval '90 seconds', 'and leaves its sign of life untouched');
select is(public.heartbeat_ai_reply_job(pg_temp.id_of('first'), (select token from tokens where label = 'first')), true, 'the owner can report in');
select is((pg_temp.job('first')).claimed_at, now(), 'which refreshes the sign of life');

-- Closing.
select throws_ok(format($$select public.finish_ai_reply_job(%L, %L, 'pending', 'sent')$$, pg_temp.id_of('first'), (select token from tokens where label = 'first')),
  '22023', 'ai_reply_job_invalid', 'a job can only be closed as done or failed');
select throws_ok(format($$select public.finish_ai_reply_job(%L, %L, 'done', 'Sent to +15745550100')$$, pg_temp.id_of('first'), (select token from tokens where label = 'first')),
  '22023', 'ai_reply_job_invalid', 'free text is refused as a result code');
select is(public.finish_ai_reply_job(pg_temp.id_of('first'), gen_random_uuid(), 'done', 'sent'), false, 'a stranger cannot close a job');
select is((pg_temp.job('first')).status, 'running', 'and the job keeps running');
select is(public.finish_ai_reply_job(pg_temp.id_of('first'), (select token from tokens where label = 'first'), 'done', 'sent'), true, 'the owner can close its job');
select is((pg_temp.job('first')).status, 'done', 'the job is done');
select is((pg_temp.job('first')).outcome, 'sent', 'with its result code');
select is((pg_temp.job('first')).last_error, null, 'and no error');
select is((pg_temp.job('first')).finished_at, now(), 'and a finish time');
select is((pg_temp.job('first')).claim_token, null, 'and no owner');
select is(public.finish_ai_reply_job(pg_temp.id_of('first'), (select token from tokens where label = 'first'), 'failed', 'late'), false, 'a closed job cannot be closed again');
select is((pg_temp.job('first')).status, 'done', 'and stays done');
select is(public.heartbeat_ai_reply_job(pg_temp.id_of('first'), (select token from tokens where label = 'first')), false, 'nobody reports in for a closed job');
select is(public.start_ai_reply_job(pg_temp.id_of('first')), null, 'a closed job cannot be started');

insert into tokens select 'gave_up', pg_temp.running_job('gave_up');
select is(public.finish_ai_reply_job(pg_temp.id_of('gave_up'), (select token from tokens where label = 'gave_up'), 'failed', 'sms_provider_rejected'), true, 'a job can be closed as failed');
select is((pg_temp.job('gave_up')).status, 'failed', 'the job is failed');
select is((pg_temp.job('gave_up')).last_error, 'sms_provider_rejected', 'with the failure code');
select is((pg_temp.job('gave_up')).outcome, null, 'and no success code');
select is((pg_temp.job('gave_up')).finished_at, now(), 'and a finish time');

-- Handing back for another try.
insert into tokens select 'retry', pg_temp.running_job('retry');
select throws_ok(format($$select public.release_ai_reply_job(%L, %L, 'Bad Code!', 120, false)$$, pg_temp.id_of('retry'), (select token from tokens where label = 'retry')),
  '22023', 'ai_reply_job_invalid', 'free text is refused as an error code');
select throws_ok(format($$select public.release_ai_reply_job(%L, %L, 'error_error', 901, false)$$, pg_temp.id_of('retry'), (select token from tokens where label = 'retry')),
  '22023', 'ai_reply_job_invalid', 'a wait beyond the answer window is refused');
select is(public.release_ai_reply_job(pg_temp.id_of('retry'), gen_random_uuid(), 'error_error', 120, false), null, 'a stranger cannot hand a job back');
select is((pg_temp.job('retry')).status, 'running', 'and the job keeps running');
select is(public.release_ai_reply_job(pg_temp.id_of('retry'), (select token from tokens where label = 'retry'), 'error_error', 120, false), 'pending', 'the owner can hand its job back');
select is((pg_temp.job('retry')).status, 'pending', 'the job waits again');
select is((pg_temp.job('retry')).attempts, 1, 'the failed try still counts');
select is((pg_temp.job('retry')).last_error, 'error_error', 'the failure code is kept');
select is((pg_temp.job('retry')).claim_token, null, 'nobody owns it');
select is((pg_temp.job('retry')).finished_at, null, 'it is still open');
select is((pg_temp.job('retry')).next_attempt_at, now() + interval '120 seconds', 'the next try waits the requested time');
select is(public.start_ai_reply_job(pg_temp.id_of('retry')), null, 'only the sweeper retries: the immediate path cannot restart a tried job');

-- A wait that did no work gives the try back.
insert into tokens select 'wait', pg_temp.running_job('wait');
select is(public.release_ai_reply_job(pg_temp.id_of('wait'), (select token from tokens where label = 'wait'), 'send_unconfirmed', 60, true), 'pending', 'a wait hands the job back');
select is((pg_temp.job('wait')).attempts, 0, 'without using up a try');
select is((pg_temp.job('wait')).next_attempt_at, now() + interval '60 seconds', 'and looks again after the requested time');

-- The third failed try closes the job.
insert into tokens select 'third', pg_temp.running_job('third');
update public.ai_reply_jobs set attempts = 3 where id = pg_temp.id_of('third');
select is(public.release_ai_reply_job(pg_temp.id_of('third'), (select token from tokens where label = 'third'), 'error_error', 120, false), 'failed', 'handing back after the third try closes the job');
select is((pg_temp.job('third')).status, 'failed', 'the job is failed');
select is((pg_temp.job('third')).finished_at, now(), 'with a finish time');
select is((pg_temp.job('third')).last_error, 'error_error', 'and the last failure code');
insert into tokens select 'third_wait', pg_temp.running_job('third_wait');
update public.ai_reply_jobs set attempts = 3 where id = pg_temp.id_of('third_wait');
select is(public.release_ai_reply_job(pg_temp.id_of('third_wait'), (select token from tokens where label = 'third_wait'), 'send_unconfirmed', 60, true), 'pending', 'a wait on the third try does not close the job');
select is((pg_temp.job('third_wait')).attempts, 2, 'and gives the try back');
-- Park it so the sweeps below do not see it.
update public.ai_reply_jobs set next_attempt_at = now() + interval '10 minutes' where id = pg_temp.id_of('third_wait');

-- The table itself refuses impossible states.
select throws_ok(format($$update public.ai_reply_jobs set claim_token = gen_random_uuid() where id = %L$$, pg_temp.id_of('retry')),
  '23514', null, 'a waiting job cannot have an owner');
select throws_ok(format($$update public.ai_reply_jobs set status = 'running' where id = %L$$, pg_temp.id_of('retry')),
  '23514', null, 'a running job must have an owner');
select throws_ok(format($$update public.ai_reply_jobs set status = 'done' where id = %L$$, pg_temp.id_of('retry')),
  '23514', null, 'a closed job must have a finish time');
select throws_ok(format($$update public.ai_reply_jobs set last_error = 'Phone +15745550100 failed' where id = %L$$, pg_temp.id_of('retry')),
  '23514', null, 'free text cannot be stored as an error code');

-- ---------------------------------------------------------------------------
-- The sweeper: what it takes and what it leaves.
-- ---------------------------------------------------------------------------
select throws_ok($$select * from public.claim_due_ai_reply_jobs(0)$$, '22023', 'ai_reply_job_invalid_limit', 'a sweep must ask for at least one job');
select throws_ok($$select * from public.claim_due_ai_reply_jobs(51)$$, '22023', 'ai_reply_job_invalid_limit', 'a sweep cannot ask for more than 50 jobs');
select throws_ok($$select * from public.claim_due_ai_reply_jobs(null)$$, '22023', 'ai_reply_job_invalid_limit', 'a sweep must say how many jobs it wants');

-- Nothing recorded so far is due: new jobs and handed-back jobs are waiting,
-- running jobs have just reported in, closed jobs are closed.
select is((select count(*) from public.claim_due_ai_reply_jobs(50)), 0::bigint, 'a sweep takes nothing while no job is due');

select pg_temp.new_job('s_new');                      -- nobody started it, not yet 2 minutes old
select pg_temp.new_job('s_never_started');            -- nobody started it for 2 minutes
update public.ai_reply_jobs set next_attempt_at = now() - interval '1 second' where id = pg_temp.id_of('s_never_started');
insert into tokens select 's_live', pg_temp.running_job('s_live');         -- worker alive
insert into tokens select 's_quiet', pg_temp.running_job('s_quiet');       -- worker quiet, but inside the window
update public.ai_reply_jobs set claimed_at = now() - interval '1 minute 59 seconds' where id = pg_temp.id_of('s_quiet');
insert into tokens select 's_dead', pg_temp.running_job('s_dead');         -- worker gone
update public.ai_reply_jobs set claimed_at = now() - interval '2 minutes 1 second' where id = pg_temp.id_of('s_dead');
-- The handed-back job from above becomes due for its retry.
update public.ai_reply_jobs set next_attempt_at = now() - interval '1 second' where id = pg_temp.id_of('retry');
-- Closed jobs never come back, whatever their timestamps say.
update public.ai_reply_jobs set next_attempt_at = now() - interval '1 hour', claimed_at = now() - interval '1 hour'
  where id in (pg_temp.id_of('first'), pg_temp.id_of('gave_up'), pg_temp.id_of('third'));

create temp table sweep_1 as select * from public.claim_due_ai_reply_jobs(50);
select is((select count(*) from sweep_1), 3::bigint, 'a sweep takes exactly the jobs that need a worker');
select ok(exists(select 1 from sweep_1 where id = pg_temp.id_of('s_never_started')), 'a job nobody started for 2 minutes is taken');
select ok(exists(select 1 from sweep_1 where id = pg_temp.id_of('s_dead')), 'a job whose worker went silent for 2 minutes is taken over');
select ok(exists(select 1 from sweep_1 where id = pg_temp.id_of('retry')), 'a handed-back job is taken when its wait is over');
select ok(not exists(select 1 from sweep_1 where id = pg_temp.id_of('s_new')), 'a job under 2 minutes old is left to the request that received it');
select ok(not exists(select 1 from sweep_1 where id = pg_temp.id_of('s_live')), 'a job whose worker is alive is left alone');
select ok(not exists(select 1 from sweep_1 where id = pg_temp.id_of('s_quiet')), 'a worker quiet for under 2 minutes keeps its job');
select ok(not exists(select 1 from sweep_1 where id in (pg_temp.id_of('first'), pg_temp.id_of('gave_up'), pg_temp.id_of('third'))),
  'closed jobs are never taken');
select is((select count(*) from sweep_1 where status = 'running' and claim_token is not null), 3::bigint, 'each taken job is handed out running, with an owner token');
select is((select count(distinct claim_token) from sweep_1), 3::bigint, 'each taken job gets its own token');

select is((pg_temp.job('s_never_started')).attempts, 1, 'taking a never-started job uses its first try');
select is((pg_temp.job('s_never_started')).claimed_at, now(), 'and records a sign of life');
select is((pg_temp.job('s_dead')).attempts, 2, 'a takeover uses the second try');
select isnt((pg_temp.job('s_dead')).claim_token, (select token from tokens where label = 's_dead'), 'a takeover gets a new token');
select is((pg_temp.job('retry')).attempts, 2, 'a retry uses the second try');
select is((pg_temp.job('s_live')).claim_token, (select token from tokens where label = 's_live'), 'a live worker keeps its token');
select is((pg_temp.job('s_quiet')).claim_token, (select token from tokens where label = 's_quiet'), 'a quiet worker inside the window keeps its token');

-- The worker that lost its job cannot change it any more.
select is(public.finish_ai_reply_job(pg_temp.id_of('s_dead'), (select token from tokens where label = 's_dead'), 'done', 'sent'), false, 'the replaced worker cannot close the job');
select is(public.release_ai_reply_job(pg_temp.id_of('s_dead'), (select token from tokens where label = 's_dead'), 'error_error', 120, false), null, 'the replaced worker cannot hand the job back');
select is(public.heartbeat_ai_reply_job(pg_temp.id_of('s_dead'), (select token from tokens where label = 's_dead')), false, 'the replaced worker is told it lost the job');
select is((pg_temp.job('s_dead')).status, 'running', 'the job stays with its new owner');
select is(public.finish_ai_reply_job(pg_temp.id_of('s_dead'), (select claim_token from sweep_1 where id = pg_temp.id_of('s_dead')), 'done', 'already_sent'), true, 'the new owner can close it');

-- A job is handed out once.
select is((select count(*) from public.claim_due_ai_reply_jobs(50)), 0::bigint, 'a second sweep right after takes nothing: no job is handed out twice');
select is(public.start_ai_reply_job(pg_temp.id_of('s_never_started')), null, 'the receiving request cannot start a job the sweeper already took');

-- Oldest first, and only as many as asked for.
select pg_temp.new_job('o_newer');
select pg_temp.new_job('o_older');
select pg_temp.new_job('o_newest');
update public.ai_reply_jobs set created_at = now() - interval '3 minutes', next_attempt_at = now() - interval '1 minute' where id = pg_temp.id_of('o_newer');
update public.ai_reply_jobs set created_at = now() - interval '9 minutes', next_attempt_at = now() - interval '7 minutes' where id = pg_temp.id_of('o_older');
update public.ai_reply_jobs set created_at = now() - interval '2 minutes 30 seconds', next_attempt_at = now() - interval '30 seconds' where id = pg_temp.id_of('o_newest');
create temp table sweep_2 as select * from public.claim_due_ai_reply_jobs(1);
select is((select count(*) from sweep_2), 1::bigint, 'a sweep takes no more than it asked for');
select is((select id from sweep_2), pg_temp.id_of('o_older'), 'and takes the oldest waiting text first');
create temp table sweep_3 as select * from public.claim_due_ai_reply_jobs(1);
select is((select id from sweep_3), pg_temp.id_of('o_newer'), 'then the next oldest');
select is((pg_temp.job('o_newest')).status, 'pending', 'the rest keep waiting');
create temp table sweep_4 as select * from public.claim_due_ai_reply_jobs(50);
select is((select id from sweep_4), pg_temp.id_of('o_newest'), 'until a later sweep takes them');

-- Three tries, then no more.
select pg_temp.new_job('x_pending');                                     -- handed back after try 3 by an older code path
update public.ai_reply_jobs set attempts = 3, next_attempt_at = now() - interval '1 second' where id = pg_temp.id_of('x_pending');
insert into tokens select 'x_dead', pg_temp.running_job('x_dead');       -- third worker went silent
update public.ai_reply_jobs set attempts = 3, claimed_at = now() - interval '3 minutes', last_error = 'error_error' where id = pg_temp.id_of('x_dead');
insert into tokens select 'x_live', pg_temp.running_job('x_live');       -- third worker still alive
update public.ai_reply_jobs set attempts = 3 where id = pg_temp.id_of('x_live');
insert into tokens select 'x_two', pg_temp.running_job('x_two');         -- second worker went silent: one try left
update public.ai_reply_jobs set attempts = 2, claimed_at = now() - interval '3 minutes' where id = pg_temp.id_of('x_two');
create temp table sweep_5 as select * from public.claim_due_ai_reply_jobs(50);
select is((select count(*) from sweep_5), 1::bigint, 'only a job with a try left is taken');
select is((select id from sweep_5), pg_temp.id_of('x_two'), 'the job on its second try gets its third');
select is((pg_temp.job('x_two')).attempts, 3, 'which is recorded');
select is((pg_temp.job('x_pending')).status, 'failed', 'a waiting job that used all 3 tries is closed as failed');
select is((pg_temp.job('x_pending')).last_error, 'attempts_exhausted', 'with a code saying why');
select is((pg_temp.job('x_pending')).finished_at, now(), 'and a finish time');
select is((pg_temp.job('x_dead')).status, 'failed', 'a job whose third worker went silent is closed as failed');
select is((pg_temp.job('x_dead')).last_error, 'error_error', 'keeping the last real failure code');
select is((pg_temp.job('x_dead')).claim_token, null, 'and no owner');
select is((pg_temp.job('x_live')).status, 'running', 'a third worker that is still alive is left to finish');
select is((pg_temp.job('x_live')).claim_token, (select token from tokens where label = 'x_live'), 'with its token');

-- Too old to answer: 15 minutes.
select pg_temp.new_job('e_inside');
update public.ai_reply_jobs set created_at = now() - interval '14 minutes 59 seconds', next_attempt_at = now() - interval '12 minutes' where id = pg_temp.id_of('e_inside');
select pg_temp.new_job('e_pending');
update public.ai_reply_jobs set created_at = now() - interval '15 minutes 1 second', next_attempt_at = now() - interval '13 minutes' where id = pg_temp.id_of('e_pending');
select pg_temp.new_job('e_waiting');                                     -- old, and its retry wait is not even over
update public.ai_reply_jobs set created_at = now() - interval '16 minutes', attempts = 1, last_error = 'send_unconfirmed', next_attempt_at = now() + interval '1 minute' where id = pg_temp.id_of('e_waiting');
insert into tokens select 'e_dead', pg_temp.running_job('e_dead');
update public.ai_reply_jobs set created_at = now() - interval '20 minutes', claimed_at = now() - interval '3 minutes' where id = pg_temp.id_of('e_dead');
insert into tokens select 'e_live', pg_temp.running_job('e_live');       -- old, but its worker is alive right now
update public.ai_reply_jobs set created_at = now() - interval '20 minutes' where id = pg_temp.id_of('e_live');
create temp table sweep_6 as select * from public.claim_due_ai_reply_jobs(50);
select is((select count(*) from sweep_6), 1::bigint, 'only a text still inside the 15 minutes is taken');
select is((select id from sweep_6), pg_temp.id_of('e_inside'), 'a text just inside 15 minutes is still answered');
select is((pg_temp.job('e_pending')).status, 'expired', 'a waiting text older than 15 minutes is closed as expired');
select is((pg_temp.job('e_pending')).last_error, 'expired', 'with a code saying why');
select is((pg_temp.job('e_pending')).finished_at, now(), 'and a finish time');
select is((pg_temp.job('e_waiting')).status, 'expired', 'an old text waiting on a retry is closed as expired too');
select is((pg_temp.job('e_waiting')).last_error, 'send_unconfirmed', 'keeping its last real failure code');
select is((pg_temp.job('e_dead')).status, 'expired', 'an old text whose worker went silent is closed as expired');
select is((pg_temp.job('e_dead')).claim_token, null, 'with no owner');
select is((pg_temp.job('e_live')).status, 'running', 'an old text whose worker is alive is left to finish');
select is(public.finish_ai_reply_job(pg_temp.id_of('e_live'), (select token from tokens where label = 'e_live'), 'done', 'sent'), true, 'and that worker can still close it');
select is(public.finish_ai_reply_job(pg_temp.id_of('e_dead'), (select token from tokens where label = 'e_dead'), 'done', 'sent'), false, 'a worker cannot close a job that expired under it');

-- The receiving request does not start a text that is already too old.
select pg_temp.new_job('late_start');
update public.ai_reply_jobs set created_at = now() - interval '15 minutes 1 second' where id = pg_temp.id_of('late_start');
select is(public.start_ai_reply_job(pg_temp.id_of('late_start')), null, 'a text older than 15 minutes is not started');
select is((pg_temp.job('late_start')).status, 'pending', 'and is left for the sweeper to expire');

-- ---------------------------------------------------------------------------
-- Deleting data never gets blocked by a job and leaves no job behind.
-- ---------------------------------------------------------------------------
select pg_temp.new_job('del_message');
select lives_ok(format($$delete from public.messages where id = %L$$, (select message_id from jobs where label = 'del_message')),
  'an inbound message with a job can be deleted');
select is((select count(*) from public.ai_reply_jobs where id = pg_temp.id_of('del_message')), 0::bigint, 'its job goes with it');

insert into tokens select 'inbox_running', public.start_ai_reply_job(pg_temp.new_job('inbox_running', 'ai_reply', 'inbox'));
select pg_temp.new_job('inbox_pending', 'ai_reply', 'inbox');
select lives_ok(
  format($$select * from public.delete_inbox_conversations(%L, %L, array[%L::uuid])$$,
    (select business_id from fx where label = 'inbox'), (select owner_id from fx where label = 'inbox'),
    (select conversation_id from fx where label = 'inbox')),
  'the owner can delete a conversation that has open reply jobs');
select is((select count(*) from public.ai_reply_jobs where business_id = (select business_id from fx where label = 'inbox')), 0::bigint,
  'its jobs go with it, running or not');
select is((select count(*) from public.claim_due_ai_reply_jobs(50)), 0::bigint, 'and nothing is left for the sweeper');

-- Account deletion clears owner_id first; jobs are dropped at that moment.
insert into tokens select 'scrub_running', public.start_ai_reply_job(pg_temp.new_job('scrub_running', 'ai_reply', 'scrubbed'));
select pg_temp.new_job('scrub_pending', 'mms_fallback', 'scrubbed');
select pg_temp.new_job('scrub_other_business');
select lives_ok(format($$update public.businesses set name = 'Renamed' where id = %L$$, (select business_id from fx where label = 'scrubbed')),
  'an ordinary business update is not disturbed');
select is((select count(*) from public.ai_reply_jobs where business_id = (select business_id from fx where label = 'scrubbed')), 2::bigint,
  'and keeps its jobs');
select lives_ok(format($$update public.businesses set owner_id = null where id = %L$$, (select business_id from fx where label = 'scrubbed')),
  'account deletion can clear the owner of a business with open reply jobs');
select is((select count(*) from public.ai_reply_jobs where business_id = (select business_id from fx where label = 'scrubbed')), 0::bigint,
  'which removes every job of that business');
select is((pg_temp.job('scrub_other_business')).status, 'pending', 'and no job of any other business');

-- Every link to a parent row cascades, so no delete of a business, a
-- conversation or a message can ever be refused because of a job.
select is(
  (select count(*) from pg_constraint
   where conrelid = 'public.ai_reply_jobs'::regclass and contype = 'f' and confdeltype = 'c'
     and confrelid in ('public.businesses'::regclass, 'public.conversations'::regclass, 'public.messages'::regclass)),
  3::bigint, 'the links to business, conversation and message all cascade on delete');
select is(
  (select count(*) from pg_constraint where conrelid = 'public.ai_reply_jobs'::regclass and contype = 'f'),
  3::bigint, 'and the job table has no other link that could block a delete');

-- Housekeeping: the sweep removes rows closed more than 30 days ago, and
-- nothing else.
insert into tokens select 'old_done', pg_temp.running_job('old_done');
select public.finish_ai_reply_job(pg_temp.id_of('old_done'), (select token from tokens where label = 'old_done'), 'done', 'sent');
update public.ai_reply_jobs set created_at = now() - interval '31 days', finished_at = now() - interval '30 days 1 second' where id = pg_temp.id_of('old_done');
insert into tokens select 'old_failed', pg_temp.running_job('old_failed');
select public.finish_ai_reply_job(pg_temp.id_of('old_failed'), (select token from tokens where label = 'old_failed'), 'failed', 'sms_provider_rejected');
update public.ai_reply_jobs set created_at = now() - interval '40 days', finished_at = now() - interval '40 days' where id = pg_temp.id_of('old_failed');
insert into tokens select 'recent_done', pg_temp.running_job('recent_done');
select public.finish_ai_reply_job(pg_temp.id_of('recent_done'), (select token from tokens where label = 'recent_done'), 'done', 'sent');
update public.ai_reply_jobs set created_at = now() - interval '30 days', finished_at = now() - interval '29 days 23 hours' where id = pg_temp.id_of('recent_done');
select is((select count(*) from public.claim_due_ai_reply_jobs(50)), 0::bigint, 'a housekeeping sweep hands out nothing');
select is((select count(*) from public.ai_reply_jobs where id = pg_temp.id_of('old_done')), 0::bigint, 'a job closed more than 30 days ago is removed');
select is((select count(*) from public.ai_reply_jobs where id = pg_temp.id_of('old_failed')), 0::bigint, 'whatever way it was closed');
select is((pg_temp.job('recent_done')).status, 'done', 'a job closed under 30 days ago is kept');
select is((pg_temp.job('s_new')).status, 'pending', 'and an open job is never removed');

-- ---------------------------------------------------------------------------
-- When the text arrived, and which sends belong to it.
-- ---------------------------------------------------------------------------
select col_not_null('public', 'ai_reply_jobs', 'source_created_at', 'every job records when its text arrived');
select col_not_null('public', 'ai_reply_jobs', 'send_keys', 'every job has a list of send keys');

-- The arrival time is the message's, not the moment the job was written.
create temp table arrival as select pg_temp.new_message() as message_id;
update public.messages set created_at = now() - interval '7 seconds' where id = (select message_id from arrival);
create temp table arrival_job as
  select public.enqueue_ai_reply_job(arrival.message_id, fx.business_id, fx.conversation_id, 'ai_reply', '+15745550200') as id
  from arrival, fx where fx.label = 'main';
select is((select source_created_at from public.ai_reply_jobs where id = (select id from arrival_job)), now() - interval '7 seconds',
  'a job records when its text arrived, copied from the saved message');
select is((select created_at from public.ai_reply_jobs where id = (select id from arrival_job)), now(),
  'separately from when the job itself was written');
select is(
  (select count(*) from public.ai_reply_jobs newer
   where newer.conversation_id = (select conversation_id from fx where label = 'main')
     and newer.source_created_at > (select source_created_at from public.ai_reply_jobs where id = (select id from arrival_job))
     and newer.id = pg_temp.id_of('s_new')),
  1::bigint, 'so a text that arrived later can be told apart from one that arrived earlier');

-- The owner writes down each send key just before it sends.
insert into tokens select 'k_run', pg_temp.running_job('k_run');
select is((pg_temp.job('k_run')).send_keys, '{}'::text[], 'a job starts with no send key written down');
update public.ai_reply_jobs set claimed_at = now() - interval '90 seconds' where id = pg_temp.id_of('k_run');
select is(public.note_ai_reply_job_send_key(pg_temp.id_of('k_run'), (select token from tokens where label = 'k_run'),
  'booking-summary:00000000-0000-4000-8000-0000000000d1:2'), true, 'the owner writes down the send key it is about to use');
select is((pg_temp.job('k_run')).send_keys, array['booking-summary:00000000-0000-4000-8000-0000000000d1:2'], 'which is stored on the job');
select is((pg_temp.job('k_run')).claimed_at, now(), 'and counts as a sign of life');
select is(public.note_ai_reply_job_send_key(pg_temp.id_of('k_run'), (select token from tokens where label = 'k_run'),
  'booking-summary:00000000-0000-4000-8000-0000000000d1:2'), true, 'writing the same key down again is fine');
select is(cardinality((pg_temp.job('k_run')).send_keys), 1, 'and stores it once');
select is(public.note_ai_reply_job_send_key(pg_temp.id_of('k_run'), (select token from tokens where label = 'k_run'),
  'ai-reply:00000000-0000-4000-8000-000000000011'), true, 'a second key can be written down');
select is((pg_temp.job('k_run')).send_keys,
  array['booking-summary:00000000-0000-4000-8000-0000000000d1:2', 'ai-reply:00000000-0000-4000-8000-000000000011'],
  'and is added to the first, never replacing it');
select is(public.note_ai_reply_job_send_key(pg_temp.id_of('k_run'), gen_random_uuid(), 'ai-reply:00000000-0000-4000-8000-000000000012'), false,
  'a worker that does not own the job is told so');
select is(cardinality((pg_temp.job('k_run')).send_keys), 2, 'and changes nothing');
select throws_ok(format('select public.note_ai_reply_job_send_key(%L, %L, %L)', pg_temp.id_of('k_run'), (select token from tokens where label = 'k_run'), 'Call +1 574 555 0100'),
  '22023', 'ai_reply_job_invalid', 'free text is refused as a send key');
select throws_ok(format('select public.note_ai_reply_job_send_key(%L, %L, null)', pg_temp.id_of('k_run'), (select token from tokens where label = 'k_run')),
  '22023', 'ai_reply_job_invalid', 'a missing send key is refused');
select throws_ok(format('select public.note_ai_reply_job_send_key(%L, %L, %L)', pg_temp.id_of('k_run'), (select token from tokens where label = 'k_run'), repeat('a', 121)),
  '22023', 'ai_reply_job_invalid', 'an over-long send key is refused');
select throws_ok(format($$update public.ai_reply_jobs set send_keys = array(select 'k' || n from generate_series(1, 51) n) where id = %L$$, pg_temp.id_of('k_run')),
  '23514', null, 'the list of send keys cannot grow without bound');

-- A later attempt still sees the keys, and the worker that lost the job is
-- refused: that refusal is what stops it from sending.
select is(public.release_ai_reply_job(pg_temp.id_of('k_run'), (select token from tokens where label = 'k_run'), 'error_error', 0, false), 'pending',
  'the job is handed back');
select is(public.note_ai_reply_job_send_key(pg_temp.id_of('k_run'), (select token from tokens where label = 'k_run'), 'ai-reply:00000000-0000-4000-8000-000000000013'), false,
  'a job nobody holds accepts no send key');
select is(
  (select send_keys from public.claim_due_ai_reply_jobs(50) where id = pg_temp.id_of('k_run')),
  array['booking-summary:00000000-0000-4000-8000-0000000000d1:2', 'ai-reply:00000000-0000-4000-8000-000000000011'],
  'the next worker is handed the keys earlier attempts wrote down');
select is(public.note_ai_reply_job_send_key(pg_temp.id_of('k_run'), (select token from tokens where label = 'k_run'), 'ai-reply:00000000-0000-4000-8000-000000000013'), false,
  'the worker that lost the job is refused and must not send');
select is(public.note_ai_reply_job_send_key(pg_temp.id_of('k_run'), (pg_temp.job('k_run')).claim_token, 'ai-reply:00000000-0000-4000-8000-000000000013'), true,
  'the worker that holds it now is accepted');
select public.finish_ai_reply_job(pg_temp.id_of('k_run'), (pg_temp.job('k_run')).claim_token, 'done', 'sent');
select is((pg_temp.job('k_run')).send_keys[3], 'ai-reply:00000000-0000-4000-8000-000000000013', 'a closed job keeps its send keys');

-- ---------------------------------------------------------------------------
-- Telling staff: each failed or expired job is handed out once.
-- ---------------------------------------------------------------------------
select has_column('public', 'ai_reply_jobs', 'reported_at', 'a job records when staff were told');
select has_index('public', 'ai_reply_jobs', 'ai_reply_jobs_unreported', 'unreported failures are found without reading the whole table');
select throws_ok('select * from public.take_unreported_ai_reply_job_failures(0)', '22023', 'ai_reply_job_invalid_limit', 'a report of zero rows is refused');
select throws_ok('select * from public.take_unreported_ai_reply_job_failures(101)', '22023', 'ai_reply_job_invalid_limit', 'an oversized report is refused');
select throws_ok('select * from public.take_unreported_ai_reply_job_failures(null)', '22023', 'ai_reply_job_invalid_limit', 'a missing limit is refused');

insert into tokens select 'r_failed', pg_temp.running_job('r_failed');
select public.finish_ai_reply_job(pg_temp.id_of('r_failed'), (select token from tokens where label = 'r_failed'), 'failed', 'sms_provider_rejected');
insert into tokens select 'r_done', pg_temp.running_job('r_done');
select public.finish_ai_reply_job(pg_temp.id_of('r_done'), (select token from tokens where label = 'r_done'), 'done', 'sent');
select pg_temp.new_job('r_expired');
update public.ai_reply_jobs set created_at = now() - interval '16 minutes' where id = pg_temp.id_of('r_expired');
select pg_temp.new_job('r_open');
-- The sweep closes the old one as expired (and hands other due jobs out).
select count(*) from public.claim_due_ai_reply_jobs(50);
select is((pg_temp.job('r_expired')).status, 'expired', 'the sweep expires a job that ran out of time');
select is((pg_temp.job('r_failed')).reported_at, null, 'a failed job starts out unreported');
select is((pg_temp.job('r_expired')).reported_at, null, 'and so does an expired one');

create temp table reported as select * from public.take_unreported_ai_reply_job_failures(100);
select is((select count(*) from reported where id in (pg_temp.id_of('r_failed'), pg_temp.id_of('r_expired'))), 2::bigint,
  'failed and expired jobs are handed out for reporting');
select is((select last_error from reported where id = pg_temp.id_of('r_failed')), 'sms_provider_rejected', 'each with its reason code');
select is((select count(*) from reported where status not in ('failed', 'expired')), 0::bigint, 'nothing else is ever handed out');
select is((select count(*) from reported where id in (pg_temp.id_of('r_done'), pg_temp.id_of('r_open'))), 0::bigint,
  'a settled or still open job is not a failure');
select is((select count(*) from reported where reported_at is distinct from now()), 0::bigint, 'each handed-out job is marked as reported');
select is((pg_temp.job('r_failed')).reported_at, now(), 'and the mark is stored');
select is((pg_temp.job('r_done')).reported_at, null, 'a settled job is never marked');
select is((select count(*) from public.take_unreported_ai_reply_job_failures(100)), 0::bigint, 'a job is reported once, never again');

-- Oldest first, and only as many as asked for.
insert into tokens select 'r_late', pg_temp.running_job('r_late');
select public.finish_ai_reply_job(pg_temp.id_of('r_late'), (select token from tokens where label = 'r_late'), 'failed', 'contact_unavailable');
insert into tokens select 'r_early', pg_temp.running_job('r_early');
select public.finish_ai_reply_job(pg_temp.id_of('r_early'), (select token from tokens where label = 'r_early'), 'failed', 'attempts_exhausted');
update public.ai_reply_jobs set finished_at = now() - interval '1 minute' where id = pg_temp.id_of('r_early');
select is((select id from public.take_unreported_ai_reply_job_failures(1)), pg_temp.id_of('r_early'), 'the report takes the oldest failure first and no more than asked');
select is((select id from public.take_unreported_ai_reply_job_failures(1)), pg_temp.id_of('r_late'), 'the next report takes the next one');
select is((select count(*) from public.take_unreported_ai_reply_job_failures(1)), 0::bigint, 'until none is left');

-- ---------------------------------------------------------------------------
-- The server role can really use it end to end with row level security on.
-- ---------------------------------------------------------------------------
create temp table service_fx as
  select pg_temp.new_message() as message_id, business_id, conversation_id from fx where label = 'main';
grant select on service_fx to service_role;
set local role service_role;
create temp table service_job as
  select public.enqueue_ai_reply_job(message_id, business_id, conversation_id, 'ai_reply', '+15745550200') as id from service_fx;
create temp table service_token as
  select public.start_ai_reply_job(id) as token from service_job;
select isnt((select token from service_token), null, 'service_role records and starts a job through row level security');
select is(public.heartbeat_ai_reply_job((select id from service_job), (select token from service_token)), true, 'service_role reports in');
select is(public.note_ai_reply_job_send_key((select id from service_job), (select token from service_token), 'ai-reply:00000000-0000-4000-8000-000000000011'), true,
  'service_role writes down a send key');
select is((select count(*) from public.take_unreported_ai_reply_job_failures(1)), 0::bigint, 'service_role asks for unreported failures');
select is(public.release_ai_reply_job((select id from service_job), (select token from service_token), 'error_error', 0, false), 'pending', 'service_role hands a job back');
select is((select count(*) from public.claim_due_ai_reply_jobs(50) where id = (select id from service_job)), 1::bigint, 'service_role sweeps it up again');
select is(public.finish_ai_reply_job((select id from service_job), (select claim_token from public.ai_reply_jobs where id = (select id from service_job)), 'done', 'sent'), true, 'service_role closes it');
select is((select status from public.ai_reply_jobs where id = (select id from service_job)), 'done', 'and reads the result');
reset role;

select * from finish();
rollback;
