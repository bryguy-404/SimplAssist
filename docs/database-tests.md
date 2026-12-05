# Running the database tests

The database tests (pgTAP files in `supabase/tests/database`) run against a real local Postgres. Run them on a **throwaway copy** of the local Supabase setup, never on the shared one.

## Why `npm run test:db:local` is switched off

`npm run test:db:local` now prints a short notice and stops. It used to run `scripts/test-database-local.mjs`, which:

- wipes and rebuilds the shared local database (`supabase_db_SimplAssist`, port 54322) that other work on this computer depends on, and
- no longer works: it only recognises migrations named `NNN_...`, so it stops once it meets the timestamp-named ones.

`scripts/test-database-local.mjs` is still in the repo and still does this if it is run directly with `node`. Do not run it.

## The safe way: a throwaway stack

This takes about three minutes. The throwaway stack runs on its own Docker network, so it cannot reach the shared database even by mistake.

Do not stop or reset any other local Supabase stack while you do this (SimplAssist, SimplAssistVoice, SimplAssistReviews and the `ada-*` ones are usually running).

### 1. Make a scratch copy

From the repo (or worktree) folder whose tests you want to run:

```bash
SCRATCH="$(mktemp -d)"
```

```bash
cp -R supabase "$SCRATCH/supabase"
```

```bash
cd "$SCRATCH"
```

### 2. Give the copy its own name and ports

Any unused name and port block works. This example uses `sa-dbtest` and ports 5832x.

```bash
sed -i '' 's/^project_id = "SimplAssist"/project_id = "sa-dbtest"/' supabase/config.toml
```

```bash
sed -i '' -E 's/(port = )543([0-9]{2})$/\1583\2/' supabase/config.toml
```

Check both changes took, and that nothing is already listening on the new database port (the second command should print nothing):

```bash
grep -nE '^project_id|port = ' supabase/config.toml
```

```bash
lsof -iTCP:58322 -sTCP:LISTEN
```

### 3. Start the database with the first eight migrations only

Migration `009` needs the `pg_cron` extension, which a brand-new local database does not have yet. A normal start fails there and removes the container, so hold the later migrations back first.

```bash
mkdir held && for f in supabase/migrations/*; do case "$(basename "$f")" in 00[1-8]_*) ;; *) mv "$f" held/ ;; esac; done
```

```bash
npx --yes supabase@2.115.0 db start
```

### 4. Prepare the database, then apply the rest

The container is named after the project id from step 2.

```bash
DB=supabase_db_sa-dbtest
```

Old migrations rely on tables being reachable by the API roles by default, and on `pg_cron`:

```bash
docker exec --env PGPASSWORD=postgres "$DB" psql -X -v ON_ERROR_STOP=1 -U postgres -d postgres -c "ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role; ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated, service_role; ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;"
```

```bash
docker exec --env PGPASSWORD=postgres "$DB" psql -X -v ON_ERROR_STOP=1 -U supabase_admin -d postgres -c "CREATE EXTENSION IF NOT EXISTS pg_cron;"
```

Put the held migrations back and apply them:

```bash
mv held/* supabase/migrations/ && rmdir held
```

```bash
npx --yes supabase@2.115.0 migration up --local
```

### 5. Mark the database as disposable

The concurrency tests refuse to run unless the database says it is disposable:

```bash
docker exec --env PGPASSWORD=postgres "$DB" psql -X -v ON_ERROR_STOP=1 -U supabase_admin -d postgres -c "ALTER ROLE postgres IN DATABASE postgres SET simplassist.disposable_test_database = 'on';"
```

### 6. Point the concurrency tests at the throwaway database

The `*_concurrency.test.sql` files open a second connection to a container by name, and that name is written as the shared one. Change it in the scratch copy only:

```bash
grep -rl 'supabase_db_SimplAssist' supabase/tests/database | xargs sed -i '' "s/supabase_db_SimplAssist/$DB/g"
```

If you skip this, those files simply fail to connect. They cannot reach the shared database from here.

### 7. Run the tests

Everything:

```bash
npx --yes supabase@2.115.0 test db supabase/tests/database --local
```

One file:

```bash
npx --yes supabase@2.115.0 test db supabase/tests/database/account_deletion_child_pii.test.sql --local
```

### 8. Remove the throwaway stack

Run this from the scratch folder, so it stops the scratch stack and nothing else:

```bash
npx --yes supabase@2.115.0 stop --no-backup
```

Confirm only your stack went away (the shared `supabase_db_SimplAssist` should still be listed):

```bash
docker ps --format '{{.Names}}' | grep supabase_db
```

## Re-testing a migration you edited

A stack that already applied the old version of a migration will not apply it again. Either start a fresh throwaway stack, or undo the old version by hand in `psql` (drop the functions, triggers or columns it added) and feed the edited file in:

```bash
docker exec -i --env PGPASSWORD=postgres "$DB" psql -X -v ON_ERROR_STOP=1 -U postgres -d postgres < supabase/migrations/THE_FILE.sql
```

Run it twice to prove the file is safe to re-run.

## Fixture notes

- `voice_pilot_settings` only accepts business `ea848911-ef72-44a6-8cf3-c47b3959be26`.
- A business with `billing_mode` other than `stripe` needs `partner_plan` set.
- New tables get no automatic grants on production. The default-privilege step above hides a missing `GRANT` locally, so check every new table's migration has explicit grants.
