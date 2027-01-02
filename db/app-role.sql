-- Gives the app its own Postgres role, one that row-level security applies to, on Azure Database for PostgreSQL
-- Flexible Server. The server admin there has BYPASSRLS, so while the app connects as the admin, every policy is
-- ignored (the app's own user_id = app_user_id() filters still keep users apart; this puts the second layer back).
--
-- Run it as the server admin, once per database (docs/SETUP-AZURE.md section 13):
--   psql "host=<server>.postgres.database.azure.com port=5432 dbname=bceditor_staging user=bcadmin sslmode=require" \
--        -v app_password='<new password>' -f db/app-role.sql
--   ...then the same with dbname=bceditor_prod
--
-- It:
--   1. creates the role bc_app (LOGIN, no BYPASSRLS, no superuser), or sets its password if it exists;
--   2. lets the admin act as it (GRANT ... WITH SET TRUE), which changing an object's owner needs;
--   3. lets it connect to this database and create tables in the public schema (migrations run as the app);
--   4. makes it the owner of every table, sequence, view, function and type in public that the admin owns, so
--      migrations keep working and FORCE ROW LEVEL SECURITY applies to it;
--   5. checks: as bc_app, with no user set, a user-data table shows no rows.
-- Nothing is deleted and no data changes. Running it again is harmless.

\set ON_ERROR_STOP on
\if :{?app_password}
\else
  \echo 'Give the new role a password: psql ... -v app_password=''...'' -f db/app-role.sql'
  \quit
\endif
\if :{?app_role}
\else
  \set app_role bc_app
\endif

-- 1. the role
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB', :'app_role', :'app_password')
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'app_role') \gexec
SELECT format('ALTER ROLE %I WITH LOGIN PASSWORD %L', :'app_role', :'app_password') \gexec

-- 2. the admin may act as it (to hand it ownership)
SELECT format('GRANT %I TO %I WITH SET TRUE', :'app_role', current_user) \gexec

-- 3. this database and its public schema
SELECT format('GRANT CONNECT, TEMPORARY ON DATABASE %I TO %I', current_database(), :'app_role') \gexec
SELECT format('GRANT USAGE, CREATE ON SCHEMA public TO %I', :'app_role') \gexec

-- 4. ownership of everything the admin made in public
SELECT set_config('bc.app_role', :'app_role', false);
DO $$
DECLARE
  target text := current_setting('bc.app_role');
  r record;
BEGIN
  FOR r IN
    SELECT c.relname, c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'S') AND c.relowner = current_user::regrole
       -- sequences that belong to a table column move with their table
       AND NOT (c.relkind = 'S' AND EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype IN ('a', 'i')))
  LOOP
    EXECUTE format('ALTER %s public.%I OWNER TO %I',
      CASE r.relkind WHEN 'S' THEN 'SEQUENCE' WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW' ELSE 'TABLE' END,
      r.relname, target);
  END LOOP;
  FOR r IN
    SELECT p.oid::regprocedure AS sig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.proowner = current_user::regrole
  LOOP
    EXECUTE format('ALTER ROUTINE %s OWNER TO %I', r.sig, target);
  END LOOP;
  FOR r IN
    SELECT t.typname FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
     WHERE n.nspname = 'public' AND t.typtype IN ('e', 'd', 'c') AND t.typowner = current_user::regrole
       AND NOT EXISTS (SELECT 1 FROM pg_class c WHERE c.reltype = t.oid)
  LOOP
    EXECUTE format('ALTER TYPE public.%I OWNER TO %I', r.typname, target);
  END LOOP;
END $$;

-- 5. check
\echo
\echo 'Tables in public by owner (everything should now be owned by the app role):'
SELECT pg_get_userbyid(relowner) AS owner, count(*) AS tables FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname = 'public' AND relkind IN ('r', 'p') GROUP BY 1;
SELECT rolname AS app_role, rolbypassrls AS skips_row_level_security, rolsuper AS superuser FROM pg_roles WHERE rolname = :'app_role';
SELECT format('SET ROLE %I', :'app_role') \gexec
\echo 'As the app role with no user set, category_sets should show 0 rows:'
SELECT count(*) AS category_sets_rows_visible FROM category_sets;
RESET ROLE;
\echo
\echo 'Done. Next: point the app and its jobs at this role (docs/SETUP-AZURE.md section 13).'
