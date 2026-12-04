-- The admin account list stopped at the newest 75 accounts, so older
-- customers dropped off the list and out of the totals at the top of /admin.
-- Raise the cap to 2000. The function body is otherwise left exactly as it
-- is in the database today (same approach as migration 057), so nothing else
-- about the snapshot can drift.

BEGIN;

DO $admin_account_list_cap$
DECLARE
  v_definition text;
  v_old_cap constant text := 'LIMIT 75;';
  v_new_cap constant text := 'LIMIT 2000;';
  v_occurrences integer;
BEGIN
  v_definition := pg_get_functiondef(
    'public.list_admin_business_health_v2(uuid,text,text,uuid,text,text)'
      ::regprocedure
  );
  v_occurrences :=
    (length(v_definition) - length(replace(v_definition, v_old_cap, '')))
    / length(v_old_cap);

  IF v_occurrences <> 1 THEN
    RAISE EXCEPTION
      'admin_account_list_cap_drift: expected 1 "LIMIT 75;", found %',
      v_occurrences
      USING ERRCODE = '55000';
  END IF;

  EXECUTE replace(v_definition, v_old_cap, v_new_cap);
END;
$admin_account_list_cap$;

COMMENT ON FUNCTION public.list_admin_business_health_v2(
  uuid, text, text, uuid, text, text
) IS
  'Versioned administrator health snapshot. Returns up to 2000 accounts, newest first, after filters are applied.';

COMMIT;
