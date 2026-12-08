-- Neon main / hzense, signed in directly as the database owner. The reader must
-- be a fresh login. A duplicate run stops before changing already-issued grants.
BEGIN;
SET LOCAL search_path = pg_catalog, pg_temp;
SET LOCAL statement_timeout = '20s';
DO $guard$
DECLARE reader pg_roles%ROWTYPE;
BEGIN
  IF NOT pg_try_advisory_xact_lock(1215921955, 1298498925)
  THEN RAISE EXCEPTION 'Migration lock busy'; END IF;
  IF current_database() <> 'hzense' OR session_user <> current_user OR
     current_user <> (SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname=current_database())
  THEN RAISE EXCEPTION 'Authenticated hzense database owner required'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.hzense_schema_migrations WHERE name='0026_automation_tasks.sql')
  THEN RAISE EXCEPTION 'Verified migration 0026 required'; END IF;
  SELECT * INTO STRICT reader FROM pg_roles WHERE rolname='hzense_insight_reader';
  IF NOT reader.rolcanlogin OR reader.rolinherit OR reader.rolsuper OR reader.rolcreatedb OR reader.rolcreaterole
    OR reader.rolreplication OR reader.rolbypassrls OR reader.rolconnlimit<>2 OR reader.rolconfig IS NOT NULL
    OR EXISTS (SELECT 1 FROM pg_db_role_setting WHERE setrole=reader.oid)
    OR EXISTS (SELECT 1 FROM pg_shdepend WHERE refclassid='pg_authid'::regclass AND refobjid=reader.oid AND deptype IN ('o','a'))
    OR EXISTS (SELECT 1 FROM pg_auth_members m WHERE (m.member=reader.oid OR m.roleid=reader.oid) AND
      (m.roleid=reader.oid AND pg_get_userbyid(m.member)='neondb_owner' AND pg_get_userbyid(m.grantor)='cloud_admin'
       AND m.admin_option AND NOT m.inherit_option AND NOT m.set_option) IS NOT TRUE)
  THEN RAISE EXCEPTION 'Expected an empty, restricted insight reader'; END IF;
  IF has_database_privilege(reader.oid,current_database(),'CREATE,TEMPORARY')
    OR EXISTS (SELECT 1 FROM pg_namespace n WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema'
      AND (has_schema_privilege(reader.oid,n.oid,'CREATE,USAGE WITH GRANT OPTION') OR
        (n.nspname<>'public' AND has_schema_privilege(reader.oid,n.oid,'USAGE'))))
    OR EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema' AND c.relkind IN ('r','p','v','m','f','S')
      AND CASE WHEN c.relkind='S' THEN has_sequence_privilege(reader.oid,c.oid,'SELECT,UPDATE,USAGE') ELSE
        has_table_privilege(reader.oid,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
        OR has_any_column_privilege(reader.oid,c.oid,'SELECT,INSERT,UPDATE,REFERENCES') END)
  THEN RAISE EXCEPTION 'Unsafe ambient database, schema or relation privileges'; END IF;
END;
$guard$;
-- Compare deparsed views on this PostgreSQL version. Matching column names alone
-- would also accept a view that returned private or withdrawn reports.
CREATE TEMP VIEW expected_published_insights AS
  SELECT id,result,published_at FROM public.automation_runs
  WHERE status='completed' AND publication_status='published' AND snapshot->>'kind'='topic_insight';
DO $view$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_class c WHERE c.oid=to_regclass('public.published_topic_insights')
    AND c.relkind='v' AND c.relowner=current_user::regrole AND c.reloptions=ARRAY['security_barrier=true']
    AND pg_get_viewdef(c.oid)=pg_get_viewdef('pg_temp.expected_published_insights'::regclass))
  THEN RAISE EXCEPTION 'Unexpected published insight view'; END IF;
END;
$view$;
DROP VIEW pg_temp.expected_published_insights;
GRANT CONNECT ON DATABASE hzense TO hzense_insight_reader;
GRANT USAGE ON SCHEMA public TO hzense_insight_reader;
GRANT SELECT (id,result,published_at) ON public.published_topic_insights TO hzense_insight_reader;
DO $verify$
DECLARE reader oid := 'hzense_insight_reader'::regrole;
BEGIN
  IF NOT has_database_privilege(reader,current_database(),'CONNECT') OR NOT has_schema_privilege(reader,'public','USAGE')
    OR (SELECT array_agg(col.attname::text ORDER BY col.attname) FROM pg_attribute col
      CROSS JOIN LATERAL aclexplode(col.attacl) acl WHERE col.attrelid='public.published_topic_insights'::regclass
      AND acl.grantee=reader AND acl.privilege_type='SELECT' AND NOT acl.is_grantable) IS DISTINCT FROM ARRAY['id','published_at','result']
  THEN RAISE EXCEPTION 'Insight reader grants incomplete'; END IF;
END;
$verify$;
COMMIT;
