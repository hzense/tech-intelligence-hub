import assert from 'node:assert/strict';
import test from 'node:test';
import { checkImportParserRelease } from '../scripts/check-import-parser-release.mjs';
import { importParserVersion } from '../../../packages/ingestion/src/import-parser-source.mjs';

const host = 'ep-fixture-pooler.us-east-1.aws.neon.tech';
const environment = {
  VERCEL: '1',
  VERCEL_ENV: 'production',
  HZENSE_IMPORT_PARSER_RELEASE_CHECK: '1',
  HZENSE_IMPORT_DATABASE_URL: `postgresql://hzense_import_admin:fixture-password@${host}:5432/hzense?sslmode=verify-full&channel_binding=prefer`,
  HZENSE_RUNTIME_EXPECTED_HOST: host,
  HZENSE_RUNTIME_EXPECTED_PORT: '5432',
  HZENSE_RUNTIME_EXPECTED_NAME: 'hzense',
  HZENSE_IMPORT_PARSER_SNAPSHOT_ID: 'snap_fixture',
};
const target = importParserVersion(environment.HZENSE_IMPORT_PARSER_SNAPSHOT_ID);
const previous = 'isolated-v1/' + 'a'.repeat(32);
const empty = {
  owners: 0,
  awaiting_upload: 0,
  queued: 0,
  compatible_queued: 0,
  running: 0,
  active_leases: 0,
};
const noConnection = () => {
  throw Error('unexpected connection');
};

test('ordinary CI, Vercel Preview and local builds never open the database', async () => {
  for (const env of [
    {},
    { ...environment, HZENSE_IMPORT_PARSER_RELEASE_CHECK: '0' },
    { ...environment, VERCEL_ENV: 'preview' },
  ]) {
    assert.deepEqual(await checkImportParserRelease(env, noConnection), { status: 'skipped' });
  }
});
test('bad snapshot, role, host, port, database or TLS is rejected before connect', async () => {
  for (const overrides of [
    { VERCEL: undefined },
    { HZENSE_LOCAL_DEVELOPMENT: '1' },
    { HZENSE_IMPORT_PARSER_SNAPSHOT_ID: '' },
    { HZENSE_IMPORT_PARSER_TRANSITION: 'example-private-value' },
    { HZENSE_IMPORT_PARSER_TRANSITION: `${target}->${target}` },
    { HZENSE_IMPORT_PARSER_TRANSITION: `${previous}->isolated-v1/${'b'.repeat(32)}` },
    { HZENSE_IMPORT_PARSER_TRANSITION: `${previous.slice(0, -1)}->${target}` },
    {
      HZENSE_IMPORT_DATABASE_URL: environment.HZENSE_IMPORT_DATABASE_URL.replace(
        'hzense_import_admin',
        'hzense_migrator',
      ),
    },
    { HZENSE_RUNTIME_EXPECTED_HOST: 'other-pooler.neon.tech' },
    { HZENSE_RUNTIME_EXPECTED_PORT: '5433' },
    { HZENSE_RUNTIME_EXPECTED_NAME: 'other' },
    { NODE_TLS_REJECT_UNAUTHORIZED: '0' },
    {
      HZENSE_IMPORT_DATABASE_URL: environment.HZENSE_IMPORT_DATABASE_URL.replace(
        'verify-full',
        'require',
      ),
    },
  ])
    await assert.rejects(
      checkImportParserRelease({ ...environment, ...overrides }, noConnection),
      /^Error: import_parser_release_configuration_invalid$/,
    );
});
test('release uses the checked runtime version and emits only queue counts under a read-only transaction', async () => {
  for (const [status, counts, predecessor] of [
    ['ready', empty, null],
    ['blocked', { ...empty, owners: 2, queued: 3, running: 1, active_leases: 1 }, null],
    ['ready', { ...empty, owners: 2, compatible_queued: 81 }, previous],
    ['blocked', { ...empty, owners: 2, compatible_queued: 81, active_leases: 1 }, previous],
  ]) {
    const calls = [];
    let closed = false;
    const fake = () => ({
      connect: async () => {},
      query: async (sql, args) => {
        calls.push(sql);
        if (sql.startsWith('WITH allowed(')) return { rows: [{ safe: true }] };
        if (args) {
          assert.deepEqual(args, [target, predecessor]);
          return { rows: [counts] };
        }
        return { rows: [] };
      },
      end: async () => {
        closed = true;
      },
    });
    const env = predecessor
      ? { ...environment, HZENSE_IMPORT_PARSER_TRANSITION: `${predecessor}->${target}` }
      : environment;
    assert.deepEqual(await checkImportParserRelease(env, fake), {
      status,
      counts,
    });
    assert.equal(calls[0], 'BEGIN READ ONLY');
    assert.ok(calls.some((s) => s.includes('statement_timeout')));
    assert.equal(calls.at(-1), 'COMMIT');
    assert.ok(closed);
  }
});
test('a failed role assertion closes the connection and only returns a fixed error', async () => {
  let closed = false;
  await assert.rejects(
    checkImportParserRelease(environment, () => ({
      connect: async () => {},
      query: async (sql) => {
        if (sql.startsWith('WITH allowed(')) throw Error(environment.HZENSE_IMPORT_DATABASE_URL);
        return { rows: [] };
      },
      end: async () => {
        closed = true;
      },
    })),
    /^Error: import_parser_release_role_check_unavailable$/,
  );
  assert.ok(closed);
});
