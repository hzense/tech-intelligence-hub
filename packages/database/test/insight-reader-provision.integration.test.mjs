import { readFile } from 'node:fs/promises';
import process from 'node:process';
import { URL } from 'node:url';
import pg from 'pg';
import { expect, test } from 'vitest';
import { validateConnectionTarget } from '../src/connection-policy.mjs';
import { assertAutomationRole } from '../src/automation-role.mjs';

const adminUrl = process.env.MIGRATION_TEST_ADMIN_URL;
if (adminUrl) validateConnectionTarget({ connectionString: adminUrl, profile: 'local-test' });
const sql = (name) => readFile(new URL(`../../../db/${name}.sql`, import.meta.url), 'utf8');

test.skipIf(!adminUrl)(
  'provisions only the public insight reader when the automation admin already exists',
  async () => {
    if (process.env.RUNTIME_READER_TEST_ISOLATED_CLUSTER !== '1')
      throw new Error('Disposable cluster required');
    const clients = [];
    const databases = [];
    const roles = [];
    const ambient = [];
    const password = 'insight-reader-isolated-fixture';
    const connect = async (database, user) => {
      const url = new URL(adminUrl);
      url.pathname = `/${database}`;
      if (user) {
        url.username = user;
        url.password = password;
      }
      const client = new pg.Client({ connectionString: url.href });
      await client.connect();
      clients.push(client);
      return client;
    };
    const admin = await connect('postgres');
    const create = await sql('roles/create_insight_reader');
    const configure = await sql('roles/configure_insight_reader');
    try {
      expect(
        (
          await admin.query(
            "SELECT datname FROM pg_database WHERE datallowconn AND datname NOT IN ('template1','postgres')",
          )
        ).rows,
      ).toEqual([]);
      expect(
        (
          await admin.query(
            "SELECT rolname FROM pg_roles WHERE rolname IN ('neondb_owner','hzense_migrator','hzense_insight_reader','hzense_automation_admin')",
          )
        ).rows,
      ).toEqual([]);
      for (const db of ['template1', 'postgres']) {
        const privileges = (
          await admin.query(
            "SELECT a.privilege_type FROM pg_database d CROSS JOIN LATERAL aclexplode(COALESCE(d.datacl,acldefault('d',d.datdba))) a WHERE d.datname=$1 AND a.grantee=0",
            [db],
          )
        ).rows.map((r) => r.privilege_type);
        ambient.push([db, privileges]);
        await admin.query(`REVOKE ALL ON DATABASE ${db} FROM PUBLIC`);
      }
      for (const [name, options] of [
        ['neondb_owner', 'CREATEROLE'],
        ['hzense_migrator', 'NOCREATEROLE'],
        ['hzense_automation_admin', 'NOINHERIT CONNECTION LIMIT 2'],
      ]) {
        await admin.query(`CREATE ROLE ${name} LOGIN ${options} PASSWORD '${password}'`);
        roles.push(name);
      }
      for (const [name, owner] of [
        ['neondb', 'neondb_owner'],
        ['hzense', 'hzense_migrator'],
      ]) {
        await admin.query(`CREATE DATABASE ${name} OWNER ${owner} TEMPLATE template0`);
        databases.push(name);
        await admin.query(`REVOKE ALL ON DATABASE ${name} FROM PUBLIC`);
      }
      const creator = await connect('neondb', 'neondb_owner');
      const owner = await connect('hzense', 'hzense_migrator');
      await owner.query('REVOKE ALL ON SCHEMA public FROM PUBLIC');
      await owner.query('CREATE TABLE public.hzense_schema_migrations (name text PRIMARY KEY)');
      await owner.query(await sql('migrations/0026_automation_tasks'));
      await owner.query(
        "INSERT INTO public.hzense_schema_migrations VALUES('0026_automation_tasks.sql')",
      );
      // Existing admin may already have grants. They must survive both transactions verbatim.
      await owner.query('GRANT SELECT(id) ON public.automation_runs TO hzense_automation_admin');
      const adminAcl = async () =>
        (
          await owner.query(
            "SELECT attacl::text FROM pg_attribute WHERE attrelid='public.automation_runs'::regclass AND attname='id'",
          )
        ).rows;
      const initial = await adminAcl();
      if (
        (await admin.query('SELECT pg_get_userbyid(10) AS bootstrap')).rows[0].bootstrap ===
        'cloud_admin'
      ) {
        await creator.query(create);
      } else {
        // Vanilla CI has a different mandatory creator-edge grantor from Neon.
        // Verify that this fails closed. Use the same CREATE declaration under the
        // fixture superuser to exercise the exact, separately authenticated grant script.
        await expect(creator.query(create)).rejects.toThrow('Unexpected insight reader membership');
        await creator.query('ROLLBACK');
        expect(
          (await admin.query("SELECT 1 FROM pg_roles WHERE rolname='hzense_insight_reader'"))
            .rowCount,
        ).toBe(0);
        await admin.query(create.match(/^CREATE ROLE hzense_insight_reader [^;]+;/m)[0]);
      }
      roles.push('hzense_insight_reader');
      await expect(creator.query(create)).rejects.toThrow('Insight reader already exists');
      await creator.query('ROLLBACK');
      await admin.query(`ALTER ROLE hzense_insight_reader PASSWORD '${password}'`);
      await owner.query('ALTER VIEW public.published_topic_insights RESET (security_barrier)');
      await expect(owner.query(configure)).rejects.toThrow('Unexpected published insight view');
      await owner.query('ROLLBACK');
      await owner.query('ALTER VIEW public.published_topic_insights SET (security_barrier=true)');
      const { definition } = (
        await owner.query(
          "SELECT pg_get_viewdef('public.published_topic_insights'::regclass) AS definition",
        )
      ).rows[0];
      await owner.query(
        'CREATE OR REPLACE VIEW public.published_topic_insights WITH (security_barrier=true) AS SELECT id,result,published_at FROM public.automation_runs',
      );
      await expect(owner.query(configure)).rejects.toThrow('Unexpected published insight view');
      await owner.query('ROLLBACK');
      await owner.query(
        `CREATE OR REPLACE VIEW public.published_topic_insights WITH (security_barrier=true) AS ${definition}`,
      );
      await owner.query('GRANT SELECT(id) ON public.automation_runs TO PUBLIC');
      await expect(owner.query(configure)).rejects.toThrow('Unsafe ambient');
      await owner.query('ROLLBACK');
      await owner.query('REVOKE SELECT(id) ON public.automation_runs FROM PUBLIC');
      await owner.query(configure);
      await expect(owner.query(configure)).rejects.toThrow(
        'Expected an empty, restricted insight reader',
      );
      await owner.query('ROLLBACK');
      const reader = await connect('hzense', 'hzense_insight_reader');
      await assertAutomationRole(reader, 'reader');
      await expect(reader.query('SELECT result FROM public.automation_runs')).rejects.toMatchObject(
        { code: '42501' },
      );
      await expect(
        reader.query('UPDATE public.automation_configs SET enabled=false'),
      ).rejects.toMatchObject({ code: '42501' });
      const config = (
        await owner.query(
          "INSERT INTO public.automation_configs(id,owner_id,revision,config,enabled) VALUES(gen_random_uuid(),'fixture',1,'{}',false) RETURNING id",
        )
      ).rows[0].id;
      await owner.query(
        `INSERT INTO public.automation_runs(id,config_id,owner_id,config_revision,snapshot,slot,trigger,status,phase,result,publication_status)
      SELECT gen_random_uuid(),$1,'fixture',1,'{"kind":"topic_insight"}',s,'manual','completed','completed',jsonb_build_object('label',s),s
      FROM unnest(ARRAY['private','published','withdrawn']) s`,
        [config],
      );
      expect(
        (await reader.query('SELECT result FROM public.published_topic_insights')).rows,
      ).toEqual([{ result: { label: 'published' } }]);
      expect(await adminAcl()).toEqual(initial);
    } finally {
      for (const client of clients.slice(1).reverse()) await client.end();
      for (const name of databases.reverse()) await admin.query(`DROP DATABASE ${name}`);
      for (const name of roles.reverse()) await admin.query(`DROP ROLE ${name}`);
      for (const [db, privileges] of ambient)
        if (privileges.length)
          await admin.query(`GRANT ${privileges.join(',')} ON DATABASE ${db} TO PUBLIC`);
      await admin.end();
    }
  },
  30_000,
);
