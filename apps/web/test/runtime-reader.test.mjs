import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { URL } from 'node:url';
import { databaseSearchQuery, databaseSearchHealthQuery } from '@hzense/search/database';
import { SearchQueryError } from '@hzense/search/ranking';

import {
  createLazyRuntimeTopicReader,
  createRuntimeReaderHealthHandler,
  readRuntimeReaderConfig,
  runtimeHealthDurationLimitMs,
  runtimeTopicLimit,
  runtimeTopicQuery,
  runtimeLeafTopicQuery,
  runtimeLeafTopicMaximum,
} from '../lib/runtime-reader-core.ts';

const pooledHost = 'ep-runtime-reader-pooler.us-east-1.aws.neon.tech';
const databaseSecret = 'not-a-real-password';

function runtimeEnvironment(overrides = {}) {
  return {
    HZENSE_RUNTIME_DATABASE_URL:
      `postgresql://hzense_runtime:${databaseSecret}@${pooledHost}:5432/hzense` +
      '?sslmode=verify-full&channel_binding=prefer',
    HZENSE_RUNTIME_EXPECTED_HOST: pooledHost,
    HZENSE_RUNTIME_EXPECTED_NAME: 'hzense',
    HZENSE_RUNTIME_EXPECTED_PORT: '5432',
    HZENSE_RUNTIME_EXPECTED_USER: 'hzense_runtime',
    VERCEL_ENV: 'production',
    ...overrides,
  };
}

function topic(overrides = {}) {
  return {
    id: 'ai-agents',
    parentId: null,
    runtimeEnabled: true,
    status: 'watching',
    title: 'AI Agents',
    ...overrides,
  };
}

function assertRuntimeError(code) {
  return (error) => {
    assert.equal(error?.name, 'RuntimeReaderError');
    assert.equal(error?.code, code);
    assert.equal(error?.message, 'Runtime reader is unavailable');
    return true;
  };
}

test('accepts only the reviewed production pooled target and fixed runtime role', () => {
  const config = readRuntimeReaderConfig(runtimeEnvironment());

  assert.equal(config.host, pooledHost);
  assert.equal(config.port, 5432);
  assert.equal(config.database, 'hzense');
  assert.equal(config.user, 'hzense_runtime');
  assert.match(config.connectionString, /^postgresql:\/\//);
});

test('fails closed outside Vercel Production without reading a generic database URL', () => {
  assert.throws(
    () =>
      readRuntimeReaderConfig({
        DATABASE_URL:
          `postgresql://hzense_runtime:${databaseSecret}@${pooledHost}:5432/hzense` +
          '?sslmode=verify-full',
        VERCEL_ENV: 'preview',
      }),
    assertRuntimeError('not_production'),
  );

  assert.throws(
    () =>
      readRuntimeReaderConfig({ DATABASE_URL: 'postgresql://ignored', VERCEL_ENV: 'production' }),
    assertRuntimeError('missing_configuration'),
  );
});

test('requires verify-full TLS, channel-binding preference, and no named Node TLS bypass', () => {
  assert.throws(
    () =>
      readRuntimeReaderConfig(
        runtimeEnvironment({
          HZENSE_RUNTIME_DATABASE_URL:
            `postgresql://hzense_runtime:${databaseSecret}@${pooledHost}:5432/hzense` +
            '?sslmode=require',
        }),
      ),
    assertRuntimeError('tls_required'),
  );
  assert.throws(
    () =>
      readRuntimeReaderConfig(
        runtimeEnvironment({
          HZENSE_RUNTIME_DATABASE_URL:
            `postgresql://hzense_runtime:${databaseSecret}@${pooledHost}:5432/hzense` +
            '?sslmode=verify-full',
        }),
      ),
    assertRuntimeError('tls_required'),
  );
  assert.throws(
    () => readRuntimeReaderConfig(runtimeEnvironment({ NODE_TLS_REJECT_UNAUTHORIZED: '0' })),
    assertRuntimeError('tls_required'),
  );

  assert.throws(
    () =>
      readRuntimeReaderConfig(
        runtimeEnvironment({
          HZENSE_RUNTIME_DATABASE_URL:
            `postgresql://hzense_runtime:${databaseSecret}@${pooledHost}:5432/hzense` +
            '?sslmode=verify-full&channel_binding=require',
        }),
      ),
    assertRuntimeError('tls_required'),
  );
});

test('rejects direct endpoints, implicit ports, target drift, and non-runtime roles', () => {
  const directHost = 'ep-runtime-reader.us-east-1.aws.neon.tech';
  assert.throws(
    () =>
      readRuntimeReaderConfig(
        runtimeEnvironment({
          HZENSE_RUNTIME_DATABASE_URL:
            `postgresql://hzense_runtime:${databaseSecret}@${directHost}:5432/hzense` +
            '?sslmode=verify-full&channel_binding=prefer',
          HZENSE_RUNTIME_EXPECTED_HOST: directHost,
        }),
      ),
    assertRuntimeError('pooled_endpoint_required'),
  );
  assert.throws(
    () =>
      readRuntimeReaderConfig(
        runtimeEnvironment({
          HZENSE_RUNTIME_DATABASE_URL:
            `postgresql://hzense_runtime:${databaseSecret}@${pooledHost}/hzense` +
            '?sslmode=verify-full&channel_binding=prefer',
        }),
      ),
    assertRuntimeError('target_mismatch'),
  );
  assert.throws(
    () =>
      readRuntimeReaderConfig(
        runtimeEnvironment({ HZENSE_RUNTIME_EXPECTED_NAME: 'another_database' }),
      ),
    assertRuntimeError('target_mismatch'),
  );
  assert.throws(
    () =>
      readRuntimeReaderConfig(runtimeEnvironment({ HZENSE_RUNTIME_EXPECTED_USER: 'neondb_owner' })),
    assertRuntimeError('runtime_role_required'),
  );
  assert.throws(
    () =>
      readRuntimeReaderConfig(
        runtimeEnvironment({
          HZENSE_RUNTIME_DATABASE_URL:
            `postgresql://hzense_runtime:${databaseSecret}@runtime-pooler.example.com:5432/hzense` +
            '?sslmode=verify-full&channel_binding=prefer',
          HZENSE_RUNTIME_EXPECTED_HOST: 'runtime-pooler.example.com',
        }),
      ),
    assertRuntimeError('pooled_endpoint_required'),
  );
});

test('creates one lazy pg-compatible pool and always uses the fixed parameterized query', async () => {
  const createdOptions = [];
  const queries = [];
  const reader = createLazyRuntimeTopicReader({
    createPool(options) {
      createdOptions.push(options);
      return {
        idleCount: 1,
        totalCount: 1,
        waitingCount: 0,
        async query(queryText, values) {
          queries.push({ queryText, values });
          return { rows: [topic()] };
        },
      };
    },
    environment: () => runtimeEnvironment(),
  });

  assert.equal(reader.hasPool(), false);
  assert.deepEqual(reader.poolStats(), { idle: 0, total: 0, waiting: 0 });

  assert.deepEqual(await reader.readTopics(2), [topic()]);
  assert.deepEqual(await reader.readTopics(50), [topic()]);

  assert.equal(reader.hasPool(), true);
  assert.equal(createdOptions.length, 1);
  assert.equal(createdOptions[0].max, 1);
  assert.equal(createdOptions[0].allowExitOnIdle, true);
  assert.equal(createdOptions[0].application_name, 'hzense-web-runtime');
  assert.equal(createdOptions[0].enableChannelBinding, true);
  assert.equal(createdOptions[0].query_timeout, 3_000);
  assert.equal('statement_timeout' in createdOptions[0], false);
  assert.equal('ssl' in createdOptions[0], false);
  assert.deepEqual(reader.poolStats(), { idle: 1, total: 1, waiting: 0 });
  assert.deepEqual(queries, [
    { queryText: runtimeTopicQuery, values: [2] },
    { queryText: runtimeTopicQuery, values: [50] },
  ]);
  assert.match(runtimeTopicQuery, /WHERE runtime_enabled IS TRUE/);
  assert.match(runtimeTopicQuery, /FROM ONLY public\.topics/);
  assert.match(runtimeTopicQuery, /ORDER BY id/);
  assert.match(runtimeTopicQuery, /LIMIT \$1::integer$/);
  assert.doesNotMatch(runtimeTopicQuery, /metadata/i);
});

test('enforces the Topic query limit before creating a pool', async () => {
  for (const value of [0, -1, 51, 1.5, Number.NaN, '1']) {
    assert.throws(() => runtimeTopicLimit(value), assertRuntimeError('invalid_limit'));
  }
  assert.equal(runtimeTopicLimit(1), 1);
  assert.equal(runtimeTopicLimit(50), 50);

  let poolCreations = 0;
  const reader = createLazyRuntimeTopicReader({
    createPool() {
      poolCreations += 1;
      throw new Error('must not create a pool');
    },
    environment: () => runtimeEnvironment(),
  });
  await assert.rejects(reader.readTopics(51), assertRuntimeError('invalid_limit'));
  assert.equal(poolCreations, 0);
});

test('reads the complete selectable leaf catalog beyond 50 and refuses overflow or malformed rows', async () => {
  const rows = Array.from({ length: 75 }, (_, index) => topic({ id: `topic-${index}` }));
  const queries = [];
  const reader = createLazyRuntimeTopicReader({
    environment: () => runtimeEnvironment(),
    createPool: () => ({
      idleCount: 1,
      totalCount: 1,
      waitingCount: 0,
      query: async (sql, values) => {
        queries.push({ sql, values });
        return { rows };
      },
    }),
  });
  assert.deepEqual(await reader.readLeafTopics(), rows);
  assert.deepEqual(queries, [{ sql: runtimeLeafTopicQuery, values: [1001] }]);
  assert.match(
    runtimeLeafTopicQuery,
    /NOT EXISTS \(SELECT 1 FROM public\.topics AS child WHERE child\.parent_id=topic\.id\)/,
  );
  for (const invalid of [
    [topic({ status: 'archived' })],
    [topic({ runtimeEnabled: false })],
    [topic(), topic()],
    Array.from({ length: runtimeLeafTopicMaximum + 1 }, (_, index) =>
      topic({ id: `topic-${index}` }),
    ),
  ]) {
    rows.splice(0, rows.length, ...invalid);
    await assert.rejects(reader.readLeafTopics(), assertRuntimeError('invalid_result'));
  }
});

test('uses the same lazy one-connection pool for fixed parameterized database search', async () => {
  const queries = [];
  const reader = createLazyRuntimeTopicReader({
    createPool() {
      return {
        idleCount: 1,
        totalCount: 1,
        waitingCount: 0,
        async query(queryText, values) {
          queries.push({ queryText, values });
          return {
            rows: [
              {
                id: 'example',
                type: 'insight',
                title: 'AI 安全',
                summary: '摘要',
                href: '/insights/example',
                date: '2026-09-04',
                keywords: 'ai',
                body: '',
                score: 8,
              },
            ],
          };
        },
      };
    },
    environment: () => runtimeEnvironment(),
  });

  assert.deepEqual(await reader.search('  ＡＩ  安全 ', 'insight'), [
    {
      id: 'example',
      type: 'insight',
      title: 'AI 安全',
      summary: '摘要',
      href: '/insights/example',
      date: '2026-09-04',
      keywords: 'ai',
      body: '',
      score: 8,
    },
  ]);
  assert.deepEqual(queries, [
    {
      queryText: databaseSearchQuery,
      values: ['ai 安全', ['ai', '安全'], 'insight'],
    },
  ]);
  assert.equal(reader.poolStats().total, 1);
  assert.deepEqual(await reader.search(''), []);
  await assert.rejects(reader.search('x'.repeat(121)), SearchQueryError);
  assert.equal(queries.length, 1);
});

test('database health probes search through the existing bounded pool and fails on missing data or ACL', async () => {
  for (const scenario of ['ok', 'empty', 'permission', 'missing-table', 'timeout']) {
    let pools = 0;
    const queries = [];
    const logs = [];
    const reader = createLazyRuntimeTopicReader({
      environment: () => runtimeEnvironment(),
      createPool: (options) => {
        pools++;
        assert.equal(options.max, 1);
        return {
          idleCount: 1,
          totalCount: 1,
          waitingCount: 0,
          async query(sql, values) {
            queries.push(sql);
            if (sql === runtimeTopicQuery) return { rows: [topic()] };
            assert.equal(sql, databaseSearchHealthQuery);
            assert.deepEqual(values, []);
            if (scenario === 'empty') return { rows: [] };
            if (scenario !== 'ok')
              throw Object.assign(new Error('sensitive search failure'), {
                code: { permission: '42501', 'missing-table': '42P01', timeout: '57014' }[scenario],
              });
            return { rows: [{ source_id: 'example' }] };
          },
        };
      },
    });
    const handler = createRuntimeReaderHealthHandler({
      searchMode: () => 'database',
      probeSearch: reader.probeSearch,
      readTopics: reader.readTopics,
      poolStats: reader.poolStats,
      log: (record) => logs.push(record),
    });
    const response = await handler();
    assert.equal(response.status, scenario === 'ok' ? 200 : 503);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(JSON.parse(await response.text()), {
      status: scenario === 'ok' ? 'ok' : 'unavailable',
    });
    assert.deepEqual(queries, [runtimeTopicQuery, databaseSearchHealthQuery]);
    assert.equal(pools, 1);
    if (scenario === 'empty') assert.equal(logs[0].error_code, 'empty_search_projection');
    if (scenario === 'permission') assert.equal(logs[0].sqlstate, '42501');
    assert.doesNotMatch(JSON.stringify(logs), /sensitive search failure/);
  }
});

test('in-process and shadow health do not require a search rollout', async () => {
  for (const mode of ['in-process', 'shadow']) {
    const handler = createRuntimeReaderHealthHandler({
      searchMode: () => mode,
      probeSearch: async () => assert.fail('inactive dependency was probed'),
      readTopics: async () => [topic()],
      poolStats: () => ({ idle: 1, total: 1, waiting: 0 }),
      log: () => {},
    });
    assert.equal((await handler()).status, 200);
  }
});

test('health returns only status ok, disables caching, and emits a bounded safe log', async () => {
  const logs = [];
  const clockValues = [100, 125];
  const handler = createRuntimeReaderHealthHandler({
    clock: () => clockValues.shift(),
    log: (record) => logs.push(record),
    poolStats: () => ({ idle: 1, total: 1, waiting: 0 }),
    readTopics: async (limit) => {
      assert.equal(limit, 1);
      return [topic()];
    },
  });

  const response = await handler({
    headers: {
      get: (name) => (name.toLowerCase() === 'x-vercel-id' ? 'iad1::unit-test' : null),
    },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('retry-after'), null);
  assert.equal(await response.text(), '{"status":"ok"}');
  assert.deepEqual(logs, [
    {
      duration_ms: 25,
      event: 'runtime_reader_health',
      outcome: 'ok',
      pool_idle: 1,
      pool_total: 1,
      pool_waiting: 0,
      request_id: 'iad1::unit-test',
    },
  ]);
});

test('health returns a generic 503 and never logs database error details or secrets', async () => {
  const leakedSecret = `postgresql://hzense_runtime:${databaseSecret}@${pooledHost}:5432/hzense`;
  const databaseError = Object.assign(new Error(`connection failed: ${leakedSecret}`), {
    code: '28P01',
    connectionString: leakedSecret,
  });
  const logs = [];
  const handler = createRuntimeReaderHealthHandler({
    clock: () => 200,
    log: (record) => logs.push(record),
    poolStats: () => ({ idle: 0, total: 1, waiting: 1 }),
    readTopics: async () => {
      throw databaseError;
    },
  });

  const response = await handler();
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('retry-after'), '5');
  assert.equal(await response.text(), '{"status":"unavailable"}');
  assert.deepEqual(logs, [
    {
      duration_ms: 0,
      error_code: 'query_failed',
      event: 'runtime_reader_health',
      outcome: 'unavailable',
      pool_idle: 0,
      pool_total: 1,
      pool_waiting: 1,
      sqlstate: '28P01',
    },
  ]);
  const serializedLog = JSON.stringify(logs);
  assert.doesNotMatch(serializedLog, /not-a-real-password/);
  assert.doesNotMatch(serializedLog, /neon\.tech/);
  assert.doesNotMatch(serializedLog, /connection failed/);
});

test('health treats an empty runtime projection as unavailable', async () => {
  const logs = [];
  const handler = createRuntimeReaderHealthHandler({
    log: (record) => logs.push(record),
    poolStats: () => ({ idle: 1, total: 1, waiting: 0 }),
    readTopics: async () => [],
  });

  const response = await handler();
  assert.equal(response.status, 503);
  assert.equal(await response.text(), '{"status":"unavailable"}');
  assert.equal(logs[0].error_code, 'empty_projection');
});

test('health logs local pool pressure without using it as the public availability signal', async () => {
  const logs = [];
  const handler = createRuntimeReaderHealthHandler({
    clock: () => 0,
    log: (record) => logs.push(record),
    poolStats: () => ({ idle: 0, total: 2, waiting: 3 }),
    readTopics: async () => [topic()],
  });

  const response = await handler();
  assert.equal(response.status, 200);
  assert.equal(await response.text(), '{"status":"ok"}');
  assert.deepEqual(logs, [
    {
      duration_ms: 0,
      event: 'runtime_reader_health',
      outcome: 'ok',
      pool_idle: 0,
      pool_total: 2,
      pool_waiting: 3,
    },
  ]);
});

test('health fails closed when total duration reaches five seconds', async () => {
  const logs = [];
  const clockValues = [0, runtimeHealthDurationLimitMs];
  const handler = createRuntimeReaderHealthHandler({
    clock: () => clockValues.shift(),
    log: (record) => logs.push(record),
    poolStats: () => ({ idle: 1, total: 1, waiting: 0 }),
    readTopics: async () => [topic()],
  });

  const response = await handler();
  assert.equal(response.status, 503);
  assert.equal(await response.text(), '{"status":"unavailable"}');
  assert.equal(logs[0].duration_ms, runtimeHealthDurationLimitMs);
  assert.equal(logs[0].error_code, 'health_duration_exceeded');
});

test('health safely classifies PostgreSQL capacity and query cancellation SQLSTATEs', async (t) => {
  for (const { sqlstate, expectedCode } of [
    { sqlstate: '53300', expectedCode: 'connection_capacity' },
    { sqlstate: '57014', expectedCode: 'query_cancelled' },
  ]) {
    await t.test(sqlstate, async () => {
      const logs = [];
      const databaseError = Object.assign(new Error('sensitive database detail'), {
        code: sqlstate,
      });
      const handler = createRuntimeReaderHealthHandler({
        clock: () => 0,
        log: (record) => logs.push(record),
        poolStats: () => ({ idle: 0, total: 0, waiting: 0 }),
        readTopics: async () => {
          throw databaseError;
        },
      });

      const response = await handler();
      assert.equal(response.status, 503);
      assert.equal(await response.text(), '{"status":"unavailable"}');
      assert.deepEqual(logs, [
        {
          duration_ms: 0,
          error_code: expectedCode,
          event: 'runtime_reader_health',
          outcome: 'unavailable',
          pool_idle: 0,
          pool_total: 0,
          pool_waiting: 0,
          sqlstate,
        },
      ]);
      assert.doesNotMatch(JSON.stringify(logs), /sensitive database detail/);
    });
  }
});

test('pg client query_timeout ordinary Error remains query_failed and returns generic 503', async () => {
  const logs = [];
  const handler = createRuntimeReaderHealthHandler({
    clock: () => 0,
    log: (record) => logs.push(record),
    poolStats: () => ({ idle: 0, total: 1, waiting: 0 }),
    readTopics: async () => {
      throw new Error('Query read timeout');
    },
  });

  const response = await handler();
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('retry-after'), '5');
  assert.equal(await response.text(), '{"status":"unavailable"}');
  assert.equal(logs[0].error_code, 'query_failed');
  assert.equal(logs[0].sqlstate, undefined);
  assert.doesNotMatch(JSON.stringify(logs), /Query read timeout/);
});

test('route and server module preserve the Node-only, request-time deployment boundary', async () => {
  const routeSource = await readFile(
    new URL('../app/api/health/database/route.ts', import.meta.url),
    'utf8',
  );
  const serverSource = await readFile(
    new URL('../lib/server/runtime-reader.ts', import.meta.url),
    'utf8',
  );
  const vercelConfig = JSON.parse(
    await readFile(new URL('../vercel.json', import.meta.url), 'utf8'),
  );

  assert.match(routeSource, /export const runtime = 'nodejs'/);
  assert.match(routeSource, /export const dynamic = 'force-dynamic'/);
  assert.match(routeSource, /export const maxDuration = 10/);
  assert.doesNotMatch(routeSource, /preferredRegion/);
  assert.match(routeSource, /console\.error\(serialized\)/);
  assert.doesNotMatch(routeSource, /console\.warn/);
  assert.deepEqual(vercelConfig, {
    $schema: 'https://openapi.vercel.sh/vercel.json',
    buildCommand:
      'turbo run build --filter=@hzense/search && node scripts/check-import-parser-release.mjs && turbo run build',
    regions: ['iad1'],
    functions: { 'app/.well-known/workflow/v1/step/route.js': { maxDuration: 300 } },
    crons: [{ path: '/api/cron/automation', schedule: '0 1 * * *' }],
  });
  assert.match(serverSource, /import 'server-only'/);
  assert.match(serverSource, /new Pool\(options\)/);
  assert.match(serverSource, /classifyRuntimeReaderError/);
  assert.match(serverSource, /console\.error\(JSON\.stringify\(record\)\)/);
  assert.doesNotMatch(serverSource, /console\.warn/);
  assert.doesNotMatch(serverSource, /DATABASE_DIRECT_URL|DATABASE_URL|NEXT_PUBLIC_/);
});
