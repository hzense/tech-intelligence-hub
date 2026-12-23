import assert from 'node:assert/strict';
import test from 'node:test';
import {
  compareSignalKeys,
  decodeSignalCursor,
  legacySignalPage,
  signalStreamPageSize,
} from '../lib/public-list-pagination.ts';
import {
  createUnifiedSignalReader,
  unifiedPublicListQuery,
  unifiedPublicStatusQuery,
  unifiedReadBatchSize,
} from '../lib/unified-signal-reader-core.ts';

const date = '2026-11-29';
const content = {
  title: '处理器发布',
  summary: '厂商公布新一代处理器。',
  type: 'product',
  occurred_at: date,
  captured_at: date,
  people: [],
  organizations: [],
  related_entities: [],
  topics: [],
  sources: [],
  importance: 3,
  novelty: 0.5,
  confidence: 0.9,
};
const row = (i) => ({
  signal_id: 'signal-' + String(i).padStart(5, '0'),
  origin: 'legacy_seed',
  version: 1,
  publication_basis: 'legacy_import',
  content,
  recorded_at: date,
});

test('resource reads bound unique IDs and share readiness only inside one snapshot', async () => {
  const rows = Array.from({ length: unifiedReadBatchSize + 1 }, (_, i) => row(i));
  const ids = rows.map((r) => r.signal_id);
  const sizes = [];
  let checks = 0;
  let ready = true;
  const client = {
    async query(sql, [batch]) {
      if (sql === unifiedPublicStatusQuery) {
        checks++;
        return { rows: [{ ready }] };
      }
      if (sql.includes(' AS revision')) return { rows: [{ revision: 'a'.repeat(64) }] };
      assert.match(sql, /u\.signal_id = ANY\(\$1::text\[\]\)/);
      sizes.push(batch.length);
      return { rows: rows.filter((entry) => batch.includes(entry.signal_id)) };
    },
  };
  const reader = createUnifiedSignalReader(client, { repeatableRead: true });
  assert.equal(await reader.resourceRevision(), 'a'.repeat(64));
  assert.deepEqual([...(await reader.byIds([...ids, ids[0]])).keys()], ids);
  assert.deepEqual(sizes, [unifiedReadBatchSize, 1]);
  assert.equal(checks, 1);
  const outside = createUnifiedSignalReader(client);
  await outside.resourceRevision();
  ready = false;
  await assert.rejects(outside.byIds(ids), /unavailable/);
  await assert.rejects(
    createUnifiedSignalReader(client, { repeatableRead: true }).resourceRevision(),
    /unavailable/,
  );
  assert.equal(checks, 4);
});

test('resource reads reject malformed revisions, invalid IDs, duplicates and unexpected rows', async () => {
  let rows = [{ revision: '' }];
  const reader = createUnifiedSignalReader({
    async query(sql) {
      return { rows: sql === unifiedPublicStatusQuery ? [{ ready: true }] : rows };
    },
  });
  await assert.rejects(reader.resourceRevision(), /unavailable/);
  rows = [];
  await assert.rejects(reader.byIds(['bad id']), /unavailable/);
  rows = [row(0), row(0)];
  await assert.rejects(reader.byIds([row(0).signal_id]), /unavailable/);
  rows = [row(1)];
  await assert.rejects(reader.byIds([row(0).signal_id]), /unavailable/);
});

for (const count of [10_001, 50_000]) {
  test(`the unified reader covers ${count} published IDs with bounded pages, including identical dates`, async () => {
    const rows = Array.from({ length: count }, (_, i) => row(i));
    const queries = new Set();
    const reader = createUnifiedSignalReader({
      async query(sql, [limit, key, id]) {
        if (sql === unifiedPublicStatusQuery) return { rows: [{ ready: true }] };
        queries.add(sql);
        const directory = sql.includes(' AS source_urls');
        const anchor = sql === unifiedPublicListQuery || directory ? key : id;
        const offset = anchor ? Number(anchor.slice(7)) + 1 : 0;
        if (sql === unifiedPublicListQuery || directory) {
          assert.equal(limit, unifiedReadBatchSize);
          assert.match(sql, /u\.signal_id COLLATE "C" > \$2/);
        } else {
          assert.equal(limit, signalStreamPageSize + 1);
          assert.match(sql, /ORDER BY .* DESC, u\.signal_id COLLATE "C" LIMIT \$1/);
          assert.equal(key, anchor ? '2026-11-29T00:00:00.000Z' : null);
        }
        const window = rows.slice(offset, offset + limit);
        return {
          rows: directory
            ? window.map((row) => ({
                signal_id: row.signal_id,
                occurred_at: content.occurred_at,
                title: content.title,
                source_urls: [],
                topic_ids: [],
              }))
            : window,
        };
      },
    });
    const ids = [];
    let cursor;
    do {
      const page = await reader.page(decodeSignalCursor(cursor));
      ids.push(...page.entries.map((entry) => entry.id));
      cursor = page.nextCursor;
    } while (cursor);
    assert.deepEqual(
      ids,
      rows.map((entry) => entry.signal_id),
    );
    assert.deepEqual(
      (await reader.list()).map((entry) => entry.id),
      ids,
    );
    assert.deepEqual(
      (await reader.sourceDirectory()).map((entry) => entry.id),
      ids,
    );
    assert.equal(queries.size, 3);
  });
}

test('the chronological cursor survives a withdrawn anchor and new arrivals', () => {
  const rows = Array.from({ length: 26 }, (_, i) => ({
    id: row(i).signal_id,
    occurred_at: i === 25 ? '2026-11-28' : i % 2 === 0 ? date : date + 'T00:00:00.000Z',
  }));
  const first = legacySignalPage(rows.toReversed());
  const anchor = decodeSignalCursor(first.nextCursor);
  assert.ok(anchor);
  const current = [
    { id: 'latest', occurred_at: '2026-11-30' },
    ...rows.filter((r) => r.id !== anchor.id),
  ];
  const second = legacySignalPage(current, anchor);
  assert.deepEqual(second.entries, rows.toSorted(compareSignalKeys).slice(24));
  assert.equal(second.nextCursor, undefined);
  for (const cursor of [[], '', 'not-json', 'x'.repeat(361)])
    assert.throws(() => decodeSignalCursor(cursor), RangeError);
});
