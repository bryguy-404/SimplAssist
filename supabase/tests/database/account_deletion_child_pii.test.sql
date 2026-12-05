BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SET LOCAL search_path = public, extensions;
SELECT plan(87);

-- ---------------------------------------------------------------------------
-- Fixture: four accounts with identical leftover-prone child rows.
--   target  permanently deleted through the real cleanup function
--   live    never deleted (must be untouched)
--   grace   deleted but still inside its grace period (must be untouched)
--   legacy  permanently deleted the way it happened before this migration,
--           then repaired by the one-time catch-up
-- ---------------------------------------------------------------------------
CREATE TEMP TABLE pii_fixture(label text PRIMARY KEY, b uuid NOT NULL, o uuid NOT NULL);
INSERT INTO pii_fixture
SELECT label, gen_random_uuid(), gen_random_uuid()
FROM unnest(ARRAY['target', 'live', 'grace', 'legacy']) AS label;

INSERT INTO auth.users(id, email)
SELECT o, 'child-pii-' || label || '@example.test' FROM pii_fixture;
INSERT INTO public.businesses(id, owner_id, name, business_type, slug)
SELECT b, o, 'Child PII ' || label, 'general', 'child-pii-' || b FROM pii_fixture;

CREATE FUNCTION pg_temp.b(p_label text) RETURNS uuid LANGUAGE sql AS $$
  SELECT b FROM pii_fixture WHERE label = p_label
$$;
CREATE FUNCTION pg_temp.o(p_label text) RETURNS uuid LANGUAGE sql AS $$
  SELECT o FROM pii_fixture WHERE label = p_label
$$;

CREATE FUNCTION pg_temp.seed(p_label text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  v_business uuid := pg_temp.b(p_label);
  v_faq uuid := gen_random_uuid();
BEGIN
  INSERT INTO public.call_forwarding_attempts(
    business_id, inbound_call_control_id, call_session_id,
    caller_phone, forward_to_number, status, error_message
  ) VALUES
    (v_business, 'cc-' || p_label || '-1', 'cs-' || p_label || '-1',
     '+15555550101', '+15555550199', 'ended', NULL),
    (v_business, 'cc-' || p_label || '-2', 'cs-' || p_label || '-2',
     '+15555550102', '+15555550199', 'error', 'Could not dial +15555550199');

  INSERT INTO public.faqs(id, business_id, question, answer, source)
  VALUES (v_faq, v_business, 'Do you offer coupons?', 'Yes, ask us.', 'manual');
  INSERT INTO public.knowledge_gaps(
    business_id, question_text, ai_response_text, channel
  ) VALUES (
    v_business, 'Can Jane Doe at 12 Oak St get a quote?',
    'I am not sure, someone will call you.', 'sms'
  );
  INSERT INTO public.knowledge_gaps(
    business_id, question_text, ai_response_text, channel, status,
    resolved_faq_id
  ) VALUES (
    v_business, 'Do you take coupons from my neighbor Sam?',
    'I am not sure.', 'web_chat', 'resolved', v_faq
  );

  INSERT INTO public.telnyx_registration_events(
    business_id, event_type, telnyx_resource_type, telnyx_resource_id,
    status, rejection_reason, raw_payload
  ) VALUES
    (v_business, 'brand_created', 'brand', 'brand-' || p_label,
     'pending', NULL,
     '{"companyName":"Jane Doe Plumbing LLC","ein":"12-3456789","email":"jane@example.test"}'),
    (v_business, 'brand_status_webhook', 'brand', 'brand-' || p_label,
     'rejected', 'Legal name Jane Doe Plumbing LLC does not match EIN',
     '{"displayName":"Jane Doe Plumbing"}'),
    (v_business, 'messaging_profile_create_intent', 'messaging_profile', NULL,
     'started', NULL, '{"version":1,"name":"Jane Doe Plumbing"}'),
    (v_business, 'phone_number_order_create_intent', 'phone_number', NULL,
     'started', NULL,
     '{"version":1,"phoneNumber":"+15555550150","requestedBy":"jane@example.test"}'),
    (v_business, 'campaign_assigned', 'campaign', 'campaign-' || p_label,
     'approved', NULL, NULL);

  INSERT INTO public.a2p_risk_review_events(
    business_id, event_type, status, input_hash, message, findings, raw_payload
  ) VALUES
    (v_business, 'admin_override', 'admin_approved', 'hash-' || p_label,
     'Owner Jane Doe confirmed the business by phone',
     '[{"code":"identity","detail":"Jane Doe"}]',
     '{"reviewedBy":"staff@example.test","note":"EIN 12-3456789 checked"}'),
    (v_business, 'screening_completed', 'pending_review', 'hash-' || p_label,
     'Website mentions Jane Doe', '[{"code":"website"}]',
     '{"model":"screen","website":"Jane Doe Plumbing since 1999"}'),
    (v_business, 'review_email_sent', 'pending_review', 'hash-' || p_label,
     NULL, NULL, NULL);

  INSERT INTO public.rejected_brands(
    business_id, telnyx_brand_id, rejection_reason, telnyx_deleted,
    deletion_error
  ) VALUES (
    v_business, 'old-brand-' || p_label,
    'Jane Doe Plumbing LLC could not be verified', false, 'brand busy'
  );
  INSERT INTO public.rejected_campaigns(
    business_id, telnyx_campaign_id, rejection_reason, telnyx_deactivated,
    deactivation_error
  ) VALUES (
    v_business, 'old-campaign-' || p_label,
    'Sample message names Jane Doe', true, NULL
  );
END $$;

DO $seed$ BEGIN PERFORM pg_temp.seed(label) FROM pii_fixture; END $seed$;

-- Stored logo files: one per account, a second nested one for the target,
-- and a folder that is not a business id at all.
INSERT INTO storage.objects(bucket_id, name)
SELECT 'widget-logos', b || '/logo.png' FROM pii_fixture;
INSERT INTO storage.objects(bucket_id, name) VALUES
  ('widget-logos', pg_temp.b('target') || '/old/logo.webp'),
  ('widget-logos', 'child-pii-shared/logo.png');

-- The fixture's own part of the logo listing, in a stable order.
CREATE FUNCTION pg_temp.logo_folders() RETURNS text[] LANGUAGE sql AS $$
  SELECT COALESCE(array_agg(fixture.label ORDER BY fixture.label), '{}')
  FROM public.list_scrubbed_business_logo_folders(500) AS listed
  JOIN pii_fixture AS fixture ON fixture.b = listed.business_id
$$;

-- One comparable picture of every table the scrub touches.
CREATE FUNCTION pg_temp.snapshot(p_label text) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object(
    'forwarding_rows',
      (SELECT count(*) FROM public.call_forwarding_attempts
       WHERE business_id = pg_temp.b(p_label)),
    'gap_rows',
      (SELECT count(*) FROM public.knowledge_gaps
       WHERE business_id = pg_temp.b(p_label)),
    'event_rows',
      (SELECT count(*) FROM public.telnyx_registration_events
       WHERE business_id = pg_temp.b(p_label)),
    'event_payloads',
      (SELECT count(*) FROM public.telnyx_registration_events
       WHERE business_id = pg_temp.b(p_label) AND raw_payload IS NOT NULL),
    'event_reasons',
      (SELECT count(*) FROM public.telnyx_registration_events
       WHERE business_id = pg_temp.b(p_label) AND rejection_reason IS NOT NULL),
    'risk_rows',
      (SELECT count(*) FROM public.a2p_risk_review_events
       WHERE business_id = pg_temp.b(p_label)),
    'risk_text',
      (SELECT count(*) FROM public.a2p_risk_review_events
       WHERE business_id = pg_temp.b(p_label)
         AND (message IS NOT NULL OR findings IS NOT NULL)),
    'risk_payloads',
      (SELECT count(*) FROM public.a2p_risk_review_events
       WHERE business_id = pg_temp.b(p_label) AND raw_payload IS NOT NULL),
    'brand_rows',
      (SELECT count(*) FROM public.rejected_brands
       WHERE business_id = pg_temp.b(p_label)),
    'brand_reasons',
      (SELECT count(*) FROM public.rejected_brands
       WHERE business_id = pg_temp.b(p_label) AND rejection_reason IS NOT NULL),
    'campaign_rows',
      (SELECT count(*) FROM public.rejected_campaigns
       WHERE business_id = pg_temp.b(p_label)),
    'campaign_reasons',
      (SELECT count(*) FROM public.rejected_campaigns
       WHERE business_id = pg_temp.b(p_label) AND rejection_reason IS NOT NULL)
  )
$$;

CREATE FUNCTION pg_temp.seeded() RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object(
    'forwarding_rows', 2, 'gap_rows', 2,
    'event_rows', 5, 'event_payloads', 4, 'event_reasons', 1,
    'risk_rows', 3, 'risk_text', 2, 'risk_payloads', 2,
    'brand_rows', 1, 'brand_reasons', 1,
    'campaign_rows', 1, 'campaign_reasons', 1
  )
$$;
CREATE FUNCTION pg_temp.scrubbed() RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object(
    'forwarding_rows', 0, 'gap_rows', 0,
    'event_rows', 5, 'event_payloads', 1, 'event_reasons', 0,
    'risk_rows', 3, 'risk_text', 0, 'risk_payloads', 1,
    'brand_rows', 1, 'brand_reasons', 0,
    'campaign_rows', 1, 'campaign_reasons', 0
  )
$$;

-- ---------------------------------------------------------------------------
-- Catalog and execution boundary
-- ---------------------------------------------------------------------------
SELECT ok(
  NOT has_function_privilege(role_name, function_name, 'EXECUTE'),
  role_name || ' cannot call ' || function_name
)
FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) AS role_name
CROSS JOIN unnest(ARRAY[
  'public.business_is_scrubbed_tombstone(uuid)',
  'public.scrubbed_registration_event_payload(text, text, jsonb)',
  'public.scrubbed_risk_review_event_payload(jsonb)',
  'public.scrub_deleted_business_child_pii(uuid)',
  'public.scrub_account_deletion_child_pii()',
  'public.keep_scrubbed_registration_events_blank()',
  'public.keep_scrubbed_risk_review_events_blank()',
  'public.keep_scrubbed_rejection_archive_blank()',
  'public.refuse_rows_for_scrubbed_business()'
]) AS function_name
ORDER BY function_name, role_name;

SELECT ok(
  NOT has_function_privilege(role_name, 'public.list_scrubbed_business_logo_folders(integer)', 'EXECUTE'),
  role_name || ' cannot list scrubbed logo folders'
)
FROM unnest(ARRAY['anon', 'authenticated']) AS role_name
ORDER BY role_name;
SELECT ok(
  has_function_privilege('service_role', 'public.list_scrubbed_business_logo_folders(integer)', 'EXECUTE'),
  'the server can list scrubbed logo folders'
);

SELECT ok(
  (SELECT bool_and(prosecdef AND proconfig @> ARRAY['search_path=""'])
   FROM pg_proc
   WHERE oid IN (
     'public.business_is_scrubbed_tombstone(uuid)'::regprocedure,
     'public.scrub_deleted_business_child_pii(uuid)'::regprocedure,
     'public.scrub_account_deletion_child_pii()'::regprocedure,
     'public.keep_scrubbed_registration_events_blank()'::regprocedure,
     'public.keep_scrubbed_risk_review_events_blank()'::regprocedure,
     'public.keep_scrubbed_rejection_archive_blank()'::regprocedure,
     'public.refuse_rows_for_scrubbed_business()'::regprocedure,
     'public.list_scrubbed_business_logo_folders(integer)'::regprocedure
   )),
  'every new function is a definer with a fixed empty search path'
);
SELECT ok(
  (SELECT bool_and(NOT prosecdef AND provolatile = 'i'
                   AND proconfig @> ARRAY['search_path=""'])
   FROM pg_proc
   WHERE oid IN (
     'public.scrubbed_registration_event_payload(text, text, jsonb)'::regprocedure,
     'public.scrubbed_risk_review_event_payload(jsonb)'::regprocedure
   )),
  'the payload rules are pure functions with a fixed empty search path'
);

SELECT ok(
  pg_get_triggerdef((
    SELECT oid FROM pg_trigger
    WHERE tgrelid = 'public.businesses'::regclass
      AND tgname = 'scrub_child_pii_on_business_cleanup'
      AND NOT tgisinternal
  )) LIKE '%AFTER UPDATE OF owner_id ON public.businesses%',
  'the scrub runs after the owner is cleared from a business'
);
SELECT ok(
  pg_get_triggerdef((
    SELECT oid FROM pg_trigger
    WHERE tgrelid = 'public.telnyx_registration_events'::regclass
      AND tgname = 'keep_scrubbed_registration_events_blank'
      AND NOT tgisinternal
  )) LIKE '%BEFORE INSERT OR UPDATE OF raw_payload, rejection_reason, status ON public.telnyx_registration_events%',
  'carrier audit rows are checked before they are written'
);
SELECT is(
  (SELECT jsonb_object_agg(
     tgrelid::regclass::text,
     regexp_replace(pg_get_triggerdef(oid), '^CREATE TRIGGER \S+ (.*) ON .*$', '\1')
   )
   FROM pg_trigger
   WHERE NOT tgisinternal
     AND tgname IN (
       'keep_scrubbed_risk_review_events_blank',
       'keep_scrubbed_rejection_archive_blank',
       'refuse_rows_for_scrubbed_business'
     )),
  jsonb_build_object(
    'a2p_risk_review_events', 'BEFORE INSERT OR UPDATE OF message, findings, raw_payload',
    'rejected_brands', 'BEFORE INSERT OR UPDATE OF rejection_reason',
    'rejected_campaigns', 'BEFORE INSERT OR UPDATE OF rejection_reason',
    'call_forwarding_attempts', 'BEFORE INSERT',
    'knowledge_gaps', 'BEFORE INSERT'
  ),
  'every other scrubbed table checks late rows before they are written'
);

-- ---------------------------------------------------------------------------
-- What a carrier audit row may keep after the scrub
-- ---------------------------------------------------------------------------
SELECT is(
  public.scrubbed_registration_event_payload(
    'phone_number_order_create_intent', 'started',
    '{"version":1,"phoneNumber":"+15555550150","requestedBy":"jane@example.test"}'),
  '{"version":1,"phoneNumber":"+15555550150"}'::jsonb,
  'an unresolved number order keeps its version and requested number only'
);
SELECT is(
  public.scrubbed_registration_event_payload(
    'phone_number_order_create_intent', 'started',
    '{"version":"Jane Doe","phoneNumber":"+15555550150"}'),
  '{"phoneNumber":"+15555550150"}'::jsonb,
  'a version that is not a number is not kept'
);
SELECT ok(
  bool_and(public.scrubbed_registration_event_payload(event_type, status, payload) IS NULL),
  'every other carrier audit payload is dropped whole'
)
FROM (VALUES
  ('phone_number_order_create_intent', 'resolved',  '{"version":1,"phoneNumber":"+15555550150"}'::jsonb),
  ('phone_number_order_create_intent', 'abandoned', '{"version":1,"phoneNumber":"+15555550150"}'::jsonb),
  ('phone_number_order_create_intent', 'rejected',  '{"version":1,"phoneNumber":"+15555550150"}'::jsonb),
  ('phone_number_order_create_intent', 'started',   '{"version":1,"phoneNumber":"Jane Doe"}'::jsonb),
  ('phone_number_order_create_intent', 'started',   '{"version":1,"phoneNumber":15555550150}'::jsonb),
  ('phone_number_order_create_intent', 'started',   '{"version":1}'::jsonb),
  ('phone_number_order_create_intent', 'started',   '["+15555550150"]'::jsonb),
  ('phone_number_order_create_intent', 'started',   NULL::jsonb),
  ('messaging_profile_create_intent',  'started',   '{"version":1,"phoneNumber":"+15555550150"}'::jsonb),
  ('voice_application_create_intent',  'started',   '{"version":1}'::jsonb),
  ('brand_created',                    'pending',   '{"companyName":"Jane Doe Plumbing LLC"}'::jsonb)
) AS sample(event_type, status, payload);

-- ---------------------------------------------------------------------------
-- Live and grace-period accounts are never touched
-- ---------------------------------------------------------------------------
SELECT is(pg_temp.snapshot('target'), pg_temp.seeded(), 'fixture holds the leftover-prone rows');

UPDATE public.businesses
SET deleted_at = now() - interval '1 day',
    deletion_scheduled_for = now() + interval '59 days'
WHERE id = pg_temp.b('grace');

SELECT ok(NOT public.business_is_scrubbed_tombstone(pg_temp.b('live')), 'a live account is not a tombstone');
SELECT ok(NOT public.business_is_scrubbed_tombstone(pg_temp.b('grace')), 'an account in its grace period is not a tombstone');
SELECT ok(NOT public.business_is_scrubbed_tombstone(gen_random_uuid()), 'an unknown account is not a tombstone');
SELECT is(pg_temp.logo_folders(), '{}'::text[], 'no live or grace-period account is listed for logo removal');

SELECT lives_ok(
  $$SELECT public.scrub_deleted_business_child_pii(pg_temp.b('live'))$$,
  'the scrub can be asked about a live account'
);
SELECT is(pg_temp.snapshot('live'), pg_temp.seeded(), 'a direct scrub call changes nothing on a live account');
SELECT lives_ok(
  $$SELECT public.scrub_deleted_business_child_pii(pg_temp.b('grace'))$$,
  'the scrub can be asked about a grace-period account'
);
SELECT is(pg_temp.snapshot('grace'), pg_temp.seeded(), 'a direct scrub call changes nothing during the grace period');

-- ---------------------------------------------------------------------------
-- The real permanent deletion scrubs every covered table
-- ---------------------------------------------------------------------------
UPDATE public.businesses
SET deleted_at = now() - interval '61 days',
    deletion_scheduled_for = now() - interval '1 day'
WHERE id = pg_temp.b('target');

SELECT is(
  public.cleanup_expired_business(pg_temp.b('target')),
  pg_temp.o('target'),
  'the real cleanup still completes and returns the owner to delete'
);
SELECT ok(public.business_is_scrubbed_tombstone(pg_temp.b('target')), 'the cleaned account is a scrubbed tombstone');
SELECT is(pg_temp.snapshot('target'), pg_temp.scrubbed(), 'permanent deletion removes the leftover personal data');

SELECT is(pg_temp.logo_folders(), ARRAY['target'], 'only the scrubbed account is listed for logo removal, once');
SELECT is(
  (SELECT count(*) FROM storage.objects
   WHERE bucket_id = 'widget-logos'
     AND name LIKE pg_temp.b('target') || '/%'),
  2::bigint,
  'the listing only reads: the stored files are still there'
);
-- Called the way the app calls it: as the server role, which has no direct
-- business with the storage tables' owner.
SELECT set_config('child_pii.target', pg_temp.b('target')::text, true) IS NOT NULL
  AS remembered \gset
SET LOCAL ROLE service_role;
DO $as_server$
BEGIN
  PERFORM set_config(
    'child_pii.server_listing',
    (SELECT count(*)::text
     FROM public.list_scrubbed_business_logo_folders(500) AS listed
     WHERE listed.business_id = current_setting('child_pii.target')::uuid),
    true
  );
END;
$as_server$;
RESET ROLE;
SELECT is(
  current_setting('child_pii.server_listing'), '1',
  'the server role gets the scrubbed account from the listing'
);
SELECT is(
  (SELECT count(*)
   FROM unnest(ARRAY[0, -5, NULL]::integer[]) AS asked(row_limit)
   CROSS JOIN LATERAL public.list_scrubbed_business_logo_folders(asked.row_limit)),
  0::bigint,
  'a missing, zero or negative limit lists nothing'
);

SELECT is(
  (SELECT jsonb_agg(
     jsonb_build_array(event_type, telnyx_resource_type, telnyx_resource_id, status)
     ORDER BY event_type
   )
   FROM public.telnyx_registration_events
   WHERE business_id = pg_temp.b('target')),
  jsonb_build_array(
    jsonb_build_array('brand_created', 'brand', 'brand-target', 'pending'),
    jsonb_build_array('brand_status_webhook', 'brand', 'brand-target', 'rejected'),
    jsonb_build_array('campaign_assigned', 'campaign', 'campaign-target', 'approved'),
    jsonb_build_array('messaging_profile_create_intent', 'messaging_profile', NULL, 'started'),
    jsonb_build_array('phone_number_order_create_intent', 'phone_number', NULL, 'started')
  ),
  'carrier audit rows keep their type, provider resource and status'
);
SELECT is(
  (SELECT jsonb_object_agg(event_type, raw_payload)
   FROM public.telnyx_registration_events
   WHERE business_id = pg_temp.b('target') AND raw_payload IS NOT NULL),
  jsonb_build_object(
    'phone_number_order_create_intent',
    '{"version":1,"phoneNumber":"+15555550150"}'::jsonb
  ),
  'the only payload left is the unresolved number order, reduced to version and number'
);

SELECT is(
  (SELECT jsonb_agg(
     jsonb_build_array(event_type, status, input_hash, raw_payload)
     ORDER BY event_type
   )
   FROM public.a2p_risk_review_events
   WHERE business_id = pg_temp.b('target')),
  jsonb_build_array(
    jsonb_build_array('admin_override', 'admin_approved', 'hash-target',
      jsonb_build_object('reviewedBy', 'staff@example.test')),
    jsonb_build_array('review_email_sent', 'pending_review', 'hash-target', NULL),
    jsonb_build_array('screening_completed', 'pending_review', 'hash-target', NULL)
  ),
  'risk-review rows keep their type, status and reviewer only'
);

SELECT is(
  (SELECT jsonb_build_array(telnyx_brand_id, telnyx_deleted, deletion_error)
   FROM public.rejected_brands WHERE business_id = pg_temp.b('target')),
  jsonb_build_array('old-brand-target', false, 'brand busy'),
  'an archived brand keeps what is needed to release it at the provider'
);
SELECT is(
  (SELECT jsonb_build_array(telnyx_campaign_id, telnyx_deactivated)
   FROM public.rejected_campaigns WHERE business_id = pg_temp.b('target')),
  jsonb_build_array('old-campaign-target', true),
  'an archived campaign keeps its provider id and outcome'
);

SELECT is(pg_temp.snapshot('live'), pg_temp.seeded(), 'another live account is untouched by the deletion');
SELECT is(pg_temp.snapshot('grace'), pg_temp.seeded(), 'a grace-period account is untouched by the deletion');

-- Safe to repeat.
SELECT lives_ok(
  $$SELECT public.scrub_deleted_business_child_pii(pg_temp.b('target'))$$,
  'the scrub can run again on a tombstone'
);
SELECT is(pg_temp.snapshot('target'), pg_temp.scrubbed(), 'a repeat scrub changes nothing');

-- ---------------------------------------------------------------------------
-- Later carrier audit rows for a scrubbed account stay blank
-- ---------------------------------------------------------------------------
INSERT INTO public.telnyx_registration_events(
  business_id, event_type, telnyx_resource_type, telnyx_resource_id, status,
  rejection_reason, raw_payload
) VALUES (
  pg_temp.b('target'), 'brand_released', 'brand', 'brand-target', 'succeeded',
  'Jane Doe Plumbing LLC removed', '{"companyName":"Jane Doe Plumbing LLC"}'
);
SELECT is(
  (SELECT jsonb_build_array(telnyx_resource_id, status, rejection_reason, raw_payload)
   FROM public.telnyx_registration_events
   WHERE business_id = pg_temp.b('target') AND event_type = 'brand_released'),
  jsonb_build_array('brand-target', 'succeeded', NULL, NULL),
  'a late carrier row for a tombstone is stored without body or rejection text'
);

UPDATE public.telnyx_registration_events
SET raw_payload = '{"companyName":"Jane Doe Plumbing LLC"}',
    rejection_reason = 'Jane Doe',
    status = 'failed'
WHERE business_id = pg_temp.b('target') AND event_type = 'brand_released';
SELECT is(
  (SELECT jsonb_build_array(status, rejection_reason, raw_payload)
   FROM public.telnyx_registration_events
   WHERE business_id = pg_temp.b('target') AND event_type = 'brand_released'),
  jsonb_build_array('failed', NULL, NULL),
  'a late update keeps its status change but still cannot add personal text'
);

-- ---------------------------------------------------------------------------
-- Late rows in the other scrubbed tables
-- ---------------------------------------------------------------------------
INSERT INTO public.a2p_risk_review_events(
  business_id, event_type, status, input_hash, message, findings, raw_payload
) VALUES (
  pg_temp.b('target'), 'admin_approved', 'admin_approved', 'late-hash',
  'Approved for Jane Doe', '[{"code":"identity","detail":"Jane Doe"}]',
  '{"reviewedBy":"staff@example.test","note":"Spoke to Jane Doe","acknowledgeFeeRisk":true}'
);
SELECT is(
  (SELECT jsonb_build_array(status, input_hash, message, findings, raw_payload)
   FROM public.a2p_risk_review_events
   WHERE business_id = pg_temp.b('target') AND input_hash = 'late-hash'),
  jsonb_build_array('admin_approved', 'late-hash', NULL, NULL,
    jsonb_build_object('reviewedBy', 'staff@example.test')),
  'a late risk-review row for a tombstone keeps its status and reviewer only'
);
UPDATE public.a2p_risk_review_events
SET message = 'Jane Doe', raw_payload = '{"note":"Jane Doe"}'
WHERE business_id = pg_temp.b('target') AND input_hash = 'late-hash';
SELECT is(
  (SELECT jsonb_build_array(message, raw_payload)
   FROM public.a2p_risk_review_events
   WHERE business_id = pg_temp.b('target') AND input_hash = 'late-hash'),
  jsonb_build_array(NULL, NULL),
  'a late risk-review update cannot add personal text either'
);

INSERT INTO public.rejected_brands(business_id, telnyx_brand_id, rejection_reason, deletion_error)
VALUES (pg_temp.b('target'), 'late-brand-target', 'Jane Doe Plumbing LLC rejected', 'brand busy');
INSERT INTO public.rejected_campaigns(business_id, telnyx_campaign_id, rejection_reason, deactivation_error)
VALUES (pg_temp.b('target'), 'late-campaign-target', 'Sample message names Jane Doe', 'ready');
UPDATE public.rejected_brands
SET rejection_reason = 'Jane Doe', telnyx_deleted = true
WHERE business_id = pg_temp.b('target') AND telnyx_brand_id = 'old-brand-target';
UPDATE public.rejected_campaigns
SET rejection_reason = 'Jane Doe'
WHERE business_id = pg_temp.b('target') AND telnyx_campaign_id = 'old-campaign-target';
SELECT is(
  (SELECT jsonb_agg(
     jsonb_build_array(telnyx_brand_id, rejection_reason, telnyx_deleted, deletion_error)
     ORDER BY telnyx_brand_id)
   FROM public.rejected_brands WHERE business_id = pg_temp.b('target')),
  jsonb_build_array(
    jsonb_build_array('late-brand-target', NULL, false, 'brand busy'),
    jsonb_build_array('old-brand-target', NULL, true, 'brand busy')
  ),
  'late brand archive writes for a tombstone keep provider facts and no carrier text'
);
SELECT is(
  (SELECT jsonb_agg(
     jsonb_build_array(telnyx_campaign_id, rejection_reason, deactivation_error)
     ORDER BY telnyx_campaign_id)
   FROM public.rejected_campaigns WHERE business_id = pg_temp.b('target')),
  jsonb_build_array(
    jsonb_build_array('late-campaign-target', NULL, 'ready'),
    jsonb_build_array('old-campaign-target', NULL, NULL)
  ),
  'late campaign archive writes for a tombstone keep provider facts and no carrier text'
);

SELECT throws_ok(
  $$INSERT INTO public.call_forwarding_attempts(
      business_id, inbound_call_control_id, call_session_id,
      caller_phone, forward_to_number, status
    ) VALUES (
      pg_temp.b('target'), 'cc-late', 'cs-late',
      '+15555550103', '+15555550199', 'dialing'
    )$$,
  '23514',
  NULL,
  'a late forwarding attempt for a tombstone is refused'
);
SELECT throws_ok(
  $$INSERT INTO public.knowledge_gaps(business_id, question_text, ai_response_text, channel)
    VALUES (pg_temp.b('target'), 'Is Jane Doe in today?', 'I am not sure.', 'sms')$$,
  '23514',
  NULL,
  'a late knowledge gap for a tombstone is refused'
);
SELECT is(
  (pg_temp.snapshot('target') -> 'forwarding_rows')::int
    + (pg_temp.snapshot('target') -> 'gap_rows')::int,
  0,
  'the refused rows were not stored'
);

-- The same writes on a live account are stored in full.
INSERT INTO public.a2p_risk_review_events(
  business_id, event_type, status, input_hash, message, findings, raw_payload
) VALUES (
  pg_temp.b('live'), 'admin_approved', 'admin_approved', 'late-hash',
  'Approved for Jane Doe', '[{"code":"identity"}]',
  '{"reviewedBy":"staff@example.test","note":"Spoke to Jane Doe"}'
);
INSERT INTO public.rejected_brands(business_id, telnyx_brand_id, rejection_reason)
VALUES (pg_temp.b('live'), 'late-brand-live', 'Legal name mismatch');
INSERT INTO public.rejected_campaigns(business_id, telnyx_campaign_id, rejection_reason)
VALUES (pg_temp.b('live'), 'late-campaign-live', 'Sample message unclear');
INSERT INTO public.call_forwarding_attempts(
  business_id, inbound_call_control_id, call_session_id,
  caller_phone, forward_to_number, status
) VALUES (
  pg_temp.b('live'), 'cc-live-late', 'cs-live-late',
  '+15555550103', '+15555550199', 'dialing'
);
INSERT INTO public.knowledge_gaps(business_id, question_text, ai_response_text, channel)
VALUES (pg_temp.b('live'), 'Do you open on Sundays?', 'I am not sure.', 'sms');
SELECT is(
  pg_temp.snapshot('live')
    - 'event_rows' - 'event_payloads' - 'event_reasons',
  jsonb_build_object(
    'forwarding_rows', 3, 'gap_rows', 3,
    'risk_rows', 4, 'risk_text', 3, 'risk_payloads', 3,
    'brand_rows', 2, 'brand_reasons', 2,
    'campaign_rows', 2, 'campaign_reasons', 2
  ),
  'a live account still stores all of these rows in full'
);
SELECT is(
  (SELECT raw_payload FROM public.a2p_risk_review_events
   WHERE business_id = pg_temp.b('live') AND input_hash = 'late-hash'),
  '{"reviewedBy":"staff@example.test","note":"Spoke to Jane Doe"}'::jsonb,
  'a live account keeps the reviewer''s note'
);

-- Settling the unresolved number order drops the number it was holding.
UPDATE public.telnyx_registration_events
SET status = 'abandoned'
WHERE business_id = pg_temp.b('target')
  AND event_type = 'phone_number_order_create_intent'
  AND status = 'started';
SELECT is(
  (SELECT jsonb_build_array(status, rejection_reason, raw_payload)
   FROM public.telnyx_registration_events
   WHERE business_id = pg_temp.b('target')
     AND event_type = 'phone_number_order_create_intent'),
  jsonb_build_array('abandoned', NULL, NULL),
  'a settled number order on a tombstone no longer holds the number'
);

-- A new unresolved number order written for a tombstone is reduced on the
-- way in, and stays readable by the code that settles it.
INSERT INTO public.telnyx_registration_events(
  business_id, event_type, telnyx_resource_type, status, raw_payload
) VALUES (
  pg_temp.b('target'), 'phone_number_order_create_intent', 'phone_number',
  'started', '{"version":1,"phoneNumber":"+15555550151","note":"Jane Doe"}'
);
SELECT is(
  (SELECT raw_payload FROM public.telnyx_registration_events
   WHERE business_id = pg_temp.b('target')
     AND event_type = 'phone_number_order_create_intent'
     AND status = 'started'),
  '{"version":1,"phoneNumber":"+15555550151"}'::jsonb,
  'a late unresolved number order for a tombstone keeps version and number only'
);
UPDATE public.telnyx_registration_events
SET status = 'resolved'
WHERE business_id = pg_temp.b('target')
  AND event_type = 'phone_number_order_create_intent'
  AND status = 'started';

INSERT INTO public.telnyx_registration_events(
  business_id, event_type, telnyx_resource_type, telnyx_resource_id, status,
  rejection_reason, raw_payload
) VALUES (
  pg_temp.b('live'), 'brand_status_webhook', 'brand', 'brand-live-late', 'rejected',
  'Needs a matching legal name', '{"displayName":"Live business"}'
);
SELECT is(
  (SELECT jsonb_build_array(rejection_reason, raw_payload)
   FROM public.telnyx_registration_events
   WHERE business_id = pg_temp.b('live')
     AND telnyx_resource_id = 'brand-live-late'),
  jsonb_build_array('Needs a matching legal name', jsonb_build_object('displayName', 'Live business')),
  'a live account keeps full carrier audit detail'
);
UPDATE public.telnyx_registration_events
SET rejection_reason = 'Retry refused; staff alerted'
WHERE business_id = pg_temp.b('live')
  AND event_type = 'messaging_profile_create_intent';
SELECT is(
  (SELECT rejection_reason FROM public.telnyx_registration_events
   WHERE business_id = pg_temp.b('live')
     AND event_type = 'messaging_profile_create_intent'),
  'Retry refused; staff alerted',
  'a live account can still stamp an unresolved create intent'
);
UPDATE public.telnyx_registration_events
SET status = 'resolved'
WHERE business_id = pg_temp.b('live')
  AND event_type = 'phone_number_order_create_intent';
SELECT is(
  (SELECT raw_payload FROM public.telnyx_registration_events
   WHERE business_id = pg_temp.b('live')
     AND event_type = 'phone_number_order_create_intent'),
  '{"version":1,"phoneNumber":"+15555550150","requestedBy":"jane@example.test"}'::jsonb,
  'a live account keeps its whole number-order payload when the order is settled'
);

-- ---------------------------------------------------------------------------
-- Accounts scrubbed before this migration are repaired by the catch-up
-- ---------------------------------------------------------------------------
-- Reproduce the old behaviour: permanent deletion without the new trigger.
ALTER TABLE public.businesses DISABLE TRIGGER scrub_child_pii_on_business_cleanup;
UPDATE public.businesses
SET deleted_at = now() - interval '61 days',
    deletion_scheduled_for = now() - interval '1 day'
WHERE id = pg_temp.b('legacy');
SELECT is(
  public.cleanup_expired_business(pg_temp.b('legacy')),
  pg_temp.o('legacy'),
  'the cleanup completes without the new trigger, as it did before'
);
ALTER TABLE public.businesses ENABLE TRIGGER scrub_child_pii_on_business_cleanup;
SELECT is(pg_temp.snapshot('legacy'), pg_temp.seeded(), 'before this migration a permanent deletion left all of this behind');
SELECT is(
  pg_temp.logo_folders(), ARRAY['legacy', 'target'],
  'an account scrubbed before this migration is listed for logo removal too'
);

CREATE TEMP TABLE before_catch_up AS
SELECT label, pg_temp.snapshot(label) AS picture
FROM unnest(ARRAY['target', 'live', 'grace']) AS label;
SELECT is(
  pg_temp.snapshot('target')
    - 'event_rows' - 'risk_rows' - 'risk_payloads' - 'brand_rows' - 'campaign_rows',
  jsonb_build_object(
    'forwarding_rows', 0, 'gap_rows', 0,
    'event_payloads', 0, 'event_reasons', 0,
    'risk_text', 0, 'brand_reasons', 0, 'campaign_reasons', 0
  ),
  'after every late write the tombstone still holds no personal text'
);

-- The same loop the migration runs once.
DO $catch_up$
DECLARE
  v_business_id uuid;
BEGIN
  FOR v_business_id IN
    SELECT business.id
    FROM public.businesses AS business
    WHERE business.deleted_at IS NOT NULL
      AND business.owner_id IS NULL
      AND (
        business.cleanup_pii_scrubbed_at IS NOT NULL
        OR business.name = '[deleted]'
      )
    ORDER BY business.id
  LOOP
    PERFORM public.scrub_deleted_business_child_pii(v_business_id);
  END LOOP;
END;
$catch_up$;

SELECT is(pg_temp.snapshot('legacy'), pg_temp.scrubbed(), 'the catch-up repairs an account scrubbed before this migration');
SELECT is(
  pg_temp.snapshot('target'),
  (SELECT picture FROM before_catch_up WHERE label = 'target'),
  'the catch-up leaves an already repaired tombstone as it was'
);
SELECT is(
  pg_temp.snapshot('live'),
  (SELECT picture FROM before_catch_up WHERE label = 'live'),
  'the catch-up does not touch a live account'
);
SELECT is(pg_temp.snapshot('grace'), pg_temp.seeded(), 'the catch-up does not touch a grace-period account');

SELECT * FROM finish();
ROLLBACK;
