import assert from 'node:assert/strict';
import test from 'node:test';
import { Buffer } from 'node:buffer';
import { URL } from 'node:url';
import { build } from 'esbuild';

test('unified operations share one validated connection, but recheck ACL and readiness on every call', async () => {
  const state = {
    pools: 0,
    readerUrl: 'synthetic-local-reader',
    connects: 0,
    checks: 0,
    requestConnections: 0,
    releases: [],
    queries: [],
    ready: true,
    aclValid: true,
    queryFails: false,
  };
  globalThis.__unifiedReaderTest = state;
  try {
    const modules = {
      'server-only': 'export {};',
      'next/server':
        'export async function connection() { globalThis.__unifiedReaderTest.requestConnections++; }',
      '../local-development': 'export function isLocalDevelopment() { return true; }',
      '../editorial-signal-reader-core': `
        export function editorialReaderConnectionString() { return globalThis.__unifiedReaderTest.readerUrl; }
        export function createEditorialSignalReader() { throw new Error('wrong reader'); }
      `,
      '../../../../packages/database/src/editorial-signal-role.mjs': `
        export async function assertEditorialRole(client, role) {
          const state = globalThis.__unifiedReaderTest;
          state.checks++;
          if (role !== 'reader' || !state.aclValid) throw new Error('private ACL detail');
          client.checked = true;
        }
      `,
      pg: `export default { Pool: class {
        constructor() { globalThis.__unifiedReaderTest.pools++; }
        on() {}
        async connect() {
          const state = globalThis.__unifiedReaderTest;
          const id = ++state.connects;
          return {
            checked: false,
            async query(sql, parameters) {
              if (!this.checked) throw new Error('query before ACL validation');
              state.queries.push({ id, sql, parameters });
              if (state.queryFails) throw new Error('private timeout detail');
              return { rows: sql.includes('unified_public_status') ? [{ ready: state.ready }] : [] };
            },
            release(discard) { state.releases.push(discard); },
          };
        }
      } };`,
    };
    const bundled = await build({
      entryPoints: [new URL('../lib/server/unified-signals.ts', import.meta.url).pathname],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'node',
      plugins: [
        {
          name: 'isolate-unified-reader',
          setup(plugin) {
            plugin.onResolve({ filter: /.*/ }, (args) =>
              modules[args.path] === undefined
                ? undefined
                : { path: args.path, namespace: 'fixture' },
            );
            plugin.onLoad({ filter: /.*/, namespace: 'fixture' }, (args) => ({
              contents: modules[args.path],
              loader: 'js',
            }));
          },
        },
      ],
    });
    const url = `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`;
    const api = await import(url);
    assert.deepEqual(await api.getUnifiedSignals(), []);
    assert.equal(await api.getUnifiedSignalById('missing-public-id'), undefined);
    await api.probeUnifiedSignals();
    assert.deepEqual(await api.readUnifiedSignalsForTask(), []);
    assert.equal(state.connects, 4);
    assert.equal(state.checks, 4, 'one fresh ACL check per operation, not per SQL');
    assert.equal(state.requestConnections, 2, 'background reads require no Next request context');
    const queriesFor = (id) => state.queries.filter((query) => query.id === id);
    for (const id of [1, 4]) {
      const queries = queriesFor(id);
      assert.equal(queries.length, 4);
      assert.equal(queries[0].sql, 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      assert.match(queries[1].sql, /unified_public_status/);
      assert.match(queries[2].sql, /ORDER BY u.signal_id COLLATE "C" LIMIT/);
      assert.equal(queries[3].sql, 'COMMIT');
    }
    const detail = queriesFor(2);
    assert.equal(detail.length, 2);
    assert.match(detail[1].sql, /WHERE u.signal_id = \$1 LIMIT 2/);
    assert.deepEqual(detail[1].parameters, ['missing-public-id']);
    const probe = queriesFor(3);
    assert.equal(probe.length, 2);
    assert.match(probe[1].sql, /LIMIT 1$/);
    const successfulQueries = state.queries.length;
    assert.deepEqual(state.releases, [false, false, false, false]);

    const publicFailure = {
      name: 'PublicSignalReaderError',
      message: 'Public signals are unavailable',
    };
    state.aclValid = false;
    await assert.rejects(api.getUnifiedSignals(), publicFailure);
    assert.equal(state.queries.length, successfulQueries, 'ACL drift blocks any content query');
    assert.equal(state.checks, 5);
    assert.equal(state.releases.at(-1), true);
    state.aclValid = true;
    state.ready = false;
    await assert.rejects(api.getUnifiedSignalById('missing-public-id'), publicFailure);
    assert.equal(
      state.queries.length,
      successfulQueries + 1,
      'readiness drift blocks content query',
    );
    state.ready = true;
    state.queryFails = true;
    await assert.rejects(api.probeUnifiedSignals(), publicFailure);
    assert.equal(state.releases.at(-1), true, 'timed-out client is discarded');
    state.queryFails = false;
    await api.probeUnifiedSignals();
    assert.equal(state.releases.at(-1), false, 'failures are not cached');
    const secondRoute = await import(url + '#radar');
    const checksBefore = state.checks;
    await secondRoute.probeUnifiedSignals();
    assert.equal(state.pools, 1, 'separate Next dev route bundles reuse the same local pool');
    assert.equal(state.checks, checksBefore + 1, 'shared connections still require ACL checks');
    state.readerUrl = 'unexpected-reader';
    await assert.rejects(secondRoute.probeUnifiedSignals(), publicFailure);
    assert.equal(state.pools, 1, 'a changed connection string cannot silently redirect reads');
  } finally {
    delete globalThis[Symbol.for('hzense.local.editorial-reader.v1')];
    delete globalThis.__unifiedReaderTest;
  }
});
