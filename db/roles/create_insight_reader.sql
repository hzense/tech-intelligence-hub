-- Neon main / neondb, signed in as neondb_owner. Creates only the report reader.
-- Grant access in hzense using configure_insight_reader.sql before setting its password privately.
BEGIN;
SET LOCAL search_path = pg_catalog, pg_temp;
SET LOCAL statement_timeout = '20s';
-- Retain only Neon's mandatory ADMIN-only creator management edge.
SET LOCAL createrole_self_grant = '';
DO $guard$
BEGIN
  IF current_database() <> 'neondb' OR session_user <> 'neondb_owner' OR current_user <> session_user
    OR NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = current_database() AND pg_get_userbyid(datdba) = current_user)
    OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND rolcreaterole AND NOT rolsuper)
  THEN RAISE EXCEPTION 'Expected authenticated neondb owner on the reviewed Neon main branch'; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hzense_insight_reader')
  THEN RAISE EXCEPTION 'Insight reader already exists; stop without replacing privileges or credentials'; END IF;
END;
$guard$;
CREATE ROLE hzense_insight_reader LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 2 PASSWORD NULL;
DO $verify_creator$
DECLARE target oid := 'hzense_insight_reader'::regrole;
BEGIN
  IF (SELECT count(*) FROM pg_auth_members WHERE member = target OR roleid = target) <> 1
    OR EXISTS (SELECT 1 FROM pg_auth_members m WHERE (m.member = target OR m.roleid = target)
      AND (m.roleid = target AND pg_get_userbyid(m.member) = 'neondb_owner'
        AND pg_get_userbyid(m.grantor) = 'cloud_admin' AND m.admin_option
        AND NOT m.inherit_option AND NOT m.set_option) IS NOT TRUE)
  THEN RAISE EXCEPTION 'Unexpected insight reader membership; role creation rolled back'; END IF;
END;
$verify_creator$;
COMMIT;
