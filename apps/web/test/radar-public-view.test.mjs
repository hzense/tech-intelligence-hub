import { URLSearchParams } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { buildRadarOverview } from '../lib/radar-overview.ts';
import { buildSignalRadar } from '../lib/signal-radar-model.ts';
import { defaultRadarRange, radarDetail, radarSummary } from '../lib/radar-public-view.ts';
import { parseRadarRequest, radarRequestParams } from '../lib/radar-request.ts';

const now = new Date('2026-11-30T12:00:00.000Z');
const topics = [
  { id: 'systems', name: '系统', parentId: null },
  { id: 'compute', name: '计算', parentId: 'systems' },
  { id: 'chips', name: '芯片', parentId: 'compute' },
];
function fixture(i) {
  return {
    id: 'event-' + String(i).padStart(5, '0'),
    title: '公开记录 ' + i,
    summary: '用于核对分页的摘要 ' + i,
    type: 'product',
    topics: ['chips'],
    occurred_at: '2026-11-26T01:00:00.000Z',
    captured_at: '2026-11-27T01:00:00Z',
    source_id: 'lab',
    source_url: 'https://example.org/reports/' + i,
    importance: 1,
    confidence: 0.8,
    novelty: 1,
    entities: [],
    public_organizations: [{ id: 'lab', name: '实验室', event_role: '发布方' }],
    priority: 0,
    version: 0,
  };
}

test('lightweight summary matches the detailed authority and does not grow with the number of signal texts', () => {
  const records = Array.from({ length: 10001 }, (_, i) => fixture(i));
  const sample = records.slice(0, 21);
  const light = (rows) => buildRadarOverview(rows, topics, now).model;
  for (const range of [
    defaultRadarRange,
    { kind: 'all' },
    { kind: 'custom', startDate: '2026-11-25', endDate: '2026-11-27' },
  ])
    assert.deepEqual(
      radarSummary(light(sample), range),
      radarSummary(buildSignalRadar(sample, topics, { now }), range),
    );
  const overview = radarSummary(light(records));
  assert.equal(overview.words[0].recentCount, 10001);
  assert.equal(overview.period.reportCount, 10001);
  assert.equal(overview.period.sourceCount, 1);
  const payload = JSON.stringify(overview);
  assert.ok(Buffer.byteLength(payload) < 1000);
  assert.doesNotMatch(payload, /公开记录|实验室|example\.org|event-\d|signalIndex|signalIds/);
});

test('legacy radar resets open detail when a resource or previous period changes without revising visible signals', () => {
  const records = Array.from({ length: 10 }, (_, i) => ({ ...fixture(i), entities: ['alice'] }));
  const entities = [{ id: 'alice', name: 'Alice', type: 'person' }];
  const detail = (rows, after) =>
    radarDetail(
      buildSignalRadar(rows, topics, { now, entities }),
      defaultRadarRange,
      'chips',
      after,
    );
  const first = detail(records);
  assert.ok(first.next);
  assert.deepEqual(
    first.hotspot.resources.map((resource) => resource.name),
    ['Alice'],
  );
  assert.equal(detail(records, first.next).append, true);

  const corrected = detail(
    records.map((row) => ({ ...row, entities: [] })),
    first.next,
  );
  assert.notEqual(corrected.revision, first.revision);
  assert.deepEqual(corrected.hotspot.resources, []);
  assert.deepEqual(corrected.signals, first.signals);

  const prior = { ...fixture(20), occurred_at: '2026-10-12T09:00:00.000Z' };
  const historical = detail([...records, prior], first.next);
  assert.notEqual(historical.revision, first.revision);
  assert.equal(historical.hotspot.previousCount, 1);
  assert.deepEqual(historical.signals, first.signals);
});

test('bounded detail pages discard stale continuations after withdrawal and never expose removed evidence', () => {
  const records = Array.from({ length: 20 }, (_, i) => fixture(i));
  const model = (rows) => buildRadarOverview(rows, topics, now).model;
  const first = radarDetail(model(records), defaultRadarRange, 'chips');
  assert.equal(first.signals.length, 8);
  assert.doesNotMatch(JSON.stringify(first.hotspot), /signalIds/);
  assert.doesNotMatch(JSON.stringify(first.assessment), /signalIds/);
  const second = radarDetail(model(records), defaultRadarRange, 'chips', first.next);
  assert.equal(second.signals[0].id, records[8].id);
  const revised = radarDetail(model(records.slice(1)), defaultRadarRange, 'chips', first.next);
  assert.notEqual(revised.revision, first.revision);
  assert.equal(revised.signals[0].id, records[1].id);
  assert.equal(revised.signalCount, 19);
  assert.ok(!JSON.stringify(revised).includes(records[0].id));
  assert.equal(radarDetail(model([]), defaultRadarRange, 'chips'), null);
  const params = radarRequestParams(defaultRadarRange, now.toISOString(), {
    topic: 'chips',
    after: first.next,
  });
  assert.deepEqual(parseRadarRequest(params, now).selection, { topic: 'chips', after: first.next });
  for (const [key, value] of [
    ['topic', 'invalid id'],
    ['afterAt', 'yesterday'],
    ['days', '900'],
    ['revision', 'invalid'],
  ]) {
    const invalid = new URLSearchParams(params);
    invalid.set(key, value);
    assert.throws(() => parseRadarRequest(invalid, now));
  }
});
