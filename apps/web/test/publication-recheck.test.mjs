import test from 'node:test';
import assert from 'node:assert/strict';
import { automationStableId } from '../../../packages/database/src/automation-contract.mjs';
import { recheckRecentPublications } from '../lib/publication-recheck.ts';
import { publishPage } from '../lib/publication-batch.ts';

const uuid = (n) => `11111111-2222-4333-8444-${String(n).padStart(12, '0')}`;
const owner = 'synthetic-recheck-owner';
const tick = uuid(200);
const parent = uuid(201);
function fixture() {
  const sourceUrl = 'https://example.com/source';
  const runs = Array.from({ length: 8 }, (_, n) => ({
    id: automationStableId({ runId: parent, itemId: uuid(n), kind: 'generation' }),
    item_id: uuid(n),
    indexes: [0],
    policy: {
      mode: 'automatic',
      policy: 'auto-publication-v1',
      sourceUrls: [sourceUrl],
      collection: {
        runId: parent,
        windowStart: '2026-12-19T00:00:00.000Z',
        windowEnd: '2026-12-21T00:00:00.000Z',
        sourceUrl,
        discoveredPublishedAt: '2026-12-20',
      },
    },
  }));
  const state = {
    enabled: true,
    receipts: [{ id: parent, children: runs.map((r) => r.id) }],
    runs,
    actions: new Map(),
    published: [],
    connections: 0,
  };
  const pool = (read) => ({
    async connect() {
      assert.equal(state.connections++, 0);
      return {
        async query(sql, args) {
          return { rows: read(sql, args) };
        },
        release() {
          state.connections--;
        },
      };
    },
  });
  const deps = {
    enabled: () => state.enabled,
    automation: pool((sql, args) => {
      assert.deepEqual(args, [owner, tick]);
      assert.match(sql, /cfg.revision=tick.config_revision/);
      assert.match(sql, /prior.config_revision=tick.config_revision/);
      assert.match(sql, /prior.trigger='scheduled'/);
      assert.match(sql, /prior.status='completed'/);
      assert.match(sql, /cfg.enabled AND cfg.deleted_at IS NULL/);
      assert.match(sql, /LIMIT 2/);
      return state.receipts;
    }),
    generation: pool((sql, [who, ids]) => {
      assert.equal(who, owner);
      assert.match(sql, /deleted_at IS NULL AND status='completed'/);
      assert.doesNotMatch(sql, /SELECT \*/i);
      return runs.filter((r) => ids.includes(r.id));
    }),
    editorial: pool((sql, args) => {
      if (sql.includes('has_column_privilege')) return [{ available: true }];
      assert.equal(args[0], owner);
      return args[1].flatMap((id) => {
        const action = state.actions.get(id);
        if (action === 'missing') return [];
        if (!action)
          return [
            { run_id: id, candidate_index: null, revision: null, action: null, public_id: null },
          ];
        return [
          {
            run_id: id,
            candidate_index: 0,
            revision: 1,
            action,
            publication_basis: 'manual_confirmation',
            public_id: action === 'publish' ? 'editorial-' + 'a'.repeat(32) : null,
          },
        ];
      });
    }),
    async publish(who, id, indexes) {
      assert.equal(state.connections, 0);
      assert.equal(who, owner);
      state.published.push([id, indexes]);
      return {
        state: 'processed',
        candidates: indexes.map((index) => ({ index, status: 'published', reasons: [] })),
      };
    },
  };
  return { state, deps, run: () => recheckRecentPublications(owner, tick, deps) };
}

test('rechecks only the unedited candidates of bound automatic tasks and caps work per tick', async () => {
  const { state, run } = fixture();
  const ids = state.runs.map((r) => r.id);
  for (const [i, action] of ['draft', 'publish', 'withdraw', 'missing'].entries())
    state.actions.set(ids[i], action);
  state.runs[1].indexes = [0, 1];
  assert.deepEqual(await run(), { checked: 3, published: 3, blocked: 0, failed: 0 });
  assert.deepEqual(state.published, [
    [ids[1], [1]],
    [ids[4], [0]],
    [ids[5], [0]],
  ]);
  assert.equal(state.connections, 0);
});

test('rejects manual, unbound, mismatched and malformed generation receipts', async () => {
  const { state, run } = fixture();
  state.runs[0].policy.mode = 'manual';
  delete state.runs[1].policy.collection;
  state.runs[2].policy.collection.runId = uuid(88);
  state.runs[3].item_id = uuid(99);
  state.runs[4].indexes = [-1, 5, null, '3'];
  state.runs[5].indexes = null;
  state.receipts[0].children.length = 6;
  assert.equal((await run()).checked, 0);
  state.receipts = [];
  assert.equal((await run()).checked, 0);
  assert.deepEqual(state.published, []);
});

test('a disabled or revised collection stops the batch before the next write', async () => {
  const { state, deps, run } = fixture();
  const publish = deps.publish;
  deps.publish = async (...args) => {
    state.receipts = [];
    return publish(...args);
  };
  assert.deepEqual(await run(), { checked: 1, published: 1, blocked: 0, failed: 0 });
  assert.equal(state.published.length, 1);
});

test('no work if disabled, no blind retry on uncertain writes, and stop if switch turns off', async () => {
  const { state, deps, run } = fixture();
  state.enabled = false;
  assert.equal((await run()).checked, 0);
  state.enabled = true;
  let calls = 0;
  deps.publish = async () => {
    if (++calls === 1) throw Error('unknown');
    state.enabled = false;
    return {
      state: 'processed',
      candidates: [{ index: 0, status: 'needs_attention', reasons: ['check'] }],
    };
  };
  assert.deepEqual(await run(), { checked: 2, published: 0, blocked: 1, failed: 1 });
  assert.equal(calls, 2);
});

test('batch freezes scope, skips drafts, gives per-candidate results and never assumes a missing receipt was published', async () => {
  const row = (n, index = 0, status = 'unpublished') => ({
    runId: uuid(n),
    index,
    title: '测试',
    status,
  });
  const page = [row(0), row(0, 1, 'draft'), row(0, 2), row(1), row(2), row(3)];
  const calls = [],
    updates = [];
  const result = await publishPage(
    page,
    async (id, indexes) => {
      calls.push([id, indexes]);
      if (id === uuid(0)) {
        page.push(row(4));
        return {
          state: 'processed',
          candidates: [
            { index: 2, status: 'needs_attention', reasons: ['组织'] },
            { index: 0, status: 'published', reasons: [] },
          ],
        };
      }
      if (id === uuid(1)) throw Error('provider secret');
      if (id === uuid(2)) return { state: 'ineligible', candidates: [] };
      return { state: 'processed', candidates: [] };
    },
    (snapshot) => updates.push(snapshot.length),
  );
  assert.deepEqual(calls, [
    [uuid(0), [0, 2]],
    [uuid(1), [0]],
    [uuid(2), [0]],
    [uuid(3), [0]],
  ]);
  assert.deepEqual(updates, [2, 3, 4, 5]);
  assert.deepEqual(
    result.map((r) => r.state),
    ['published', 'held', 'unknown', 'held', 'unknown'],
  );
  assert.equal(result[1].reason, '组织');
  assert.doesNotMatch(JSON.stringify(result), /provider secret/);
});
