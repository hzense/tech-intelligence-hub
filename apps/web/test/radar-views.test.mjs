import assert from 'node:assert/strict';
import test from 'node:test';
import { URLSearchParams } from 'node:url';
import { buildRadarOverview } from '../lib/radar-overview.ts';
import { defaultRadarRange as range, radarSummary, radarDetail } from '../lib/radar-public-view.ts';
import { radarRequestParams, parseRadarRequest, RadarRequestError } from '../lib/radar-request.ts';
import { radarReplay, displayTrend } from '../lib/radar-trend.ts';

const day = 86_400_000;
const start = Date.parse('2026-03-01T00:00:00.000Z');
const iso = (days, offset = 0) => new Date(start + days * day + offset).toISOString();
const now = new Date(iso(30));
const topics = [
  { id: 'parent', name: '父类', parentId: null },
  { id: 'a', name: '方向甲', parentId: 'parent' },
  { id: 'b', name: '方向乙', parentId: null },
  { id: 'c', name: '方向丙', parentId: null },
];
const model = (rows) => buildRadarOverview(rows, topics, now).model;
const event = (id, when, tags = ['a']) => ({
  id,
  title: '公开事件 ' + id,
  summary: '研究进展 ' + id,
  occurred_at: when,
  topics: tags,
  source_url: 'https://example.org/reports/' + id,
  priority: 1,
  version: 1,
});

test('replay keeps both comparison segments inside each range and caps the number of frames', () => {
  for (const [days, span] of [
    [0.5, 0.25],
    [1, 0.5],
    [2, 1],
    [7, 2],
    [14, 7],
    [30, 7],
    [365, 7],
  ]) {
    const replay = radarReplay({ rangeStart: iso(0), rangeEnd: iso(days) });
    assert.equal(replay.span, span * day);
    assert.equal(replay.weekly, span === 7);
    assert.equal(replay.ends.at(-1), start + days * day);
    assert.ok(replay.ends[0] - 2 * replay.span >= start);
    assert.ok(replay.ends.length <= 16);
    assert.ok(replay.ends.every((end, i) => !i || end > replay.ends[i - 1]));
  }
});

test('all-time replay refuses a shifted time axis after the earliest event is withdrawn', () => {
  const remaining = [event('middle', iso(10)), event('last', iso(29))];
  const source = model([event('anchor', iso(0)), ...remaining]);
  const all = { kind: 'all' };
  const selection = { topic: 'a', frame: 0, frameStart: iso(0), after: null };
  const params = radarRequestParams(all, now.toISOString(), selection);
  assert.deepEqual(parseRadarRequest(params, now).selection, selection);
  assert.equal(radarDetail(source, all, 'a', null, selection).signalCount, 2);
  assert.equal(radarDetail(model(remaining), all, 'a', null, selection), null);
  params.delete('frameStart');
  assert.throws(() => parseRadarRequest(params, now), RadarRequestError);
});

test('a single UTC day compares half-open halves and rejects non-existent replay frames', () => {
  const source = model(
    [iso(0, -1), iso(0), iso(0.5, -1), iso(0.5), iso(1)].map((t, i) => event('r' + i, t)),
  );
  const custom = { kind: 'custom', startDate: '2026-03-01', endDate: '2026-03-01' };
  const [topic] = radarSummary(source, custom).words;
  assert.deepEqual(topic.frames, [[3, 1, 2]]);
  assert.equal(topic.previousCount, 1);
  assert.equal(displayTrend(topic, false).delta, 2);
  assert.equal(radarDetail(source, custom, 'a', null, { frame: 1 }), null);
});

test('a frame and its drill-down use the same cutoff, even at exact segment boundaries', () => {
  const events = [
    iso(-1),
    iso(0),
    iso(7, -1),
    iso(7),
    iso(14, -1),
    iso(14),
    iso(16),
    iso(17),
    iso(21),
    iso(23),
    iso(30, -1),
    iso(30),
  ].map((t, i) => event('r' + i, t));
  const source = model([...events, event('later', iso(29), ['b'])]);
  const summary = radarSummary(source);
  const topic = summary.words.find((w) => w.id === 'a');
  assert.equal(
    topic.counts.reduce((sum, n) => sum + n, 0),
    10,
  );
  assert.deepEqual(topic.frames[0], [4, 2, 2]);
  assert.deepEqual(topic.frames.at(-1), [10, 2, 3]);
  assert.equal(displayTrend(topic, true).state, 'falling');
  assert.equal(displayTrend(topic, false).state, 'rising');
  assert.equal(
    displayTrend(
      summary.words.find((w) => w.id === 'b'),
      true,
    ).state,
    'insufficient',
  );
  assert.equal(
    displayTrend(radarSummary(source, { kind: 'all' }).words[0], false).state,
    'unavailable',
  );
  assert.equal(radarDetail(source, range, 'b', null, { frame: 0 }), null);
  const { ends } = radarReplay(summary.period);
  for (const [frame, end] of ends.entries()) {
    const current = events.filter(
      (row) => Date.parse(row.occurred_at) >= start && Date.parse(row.occurred_at) < end,
    );
    const last = current.filter((row) => Date.parse(row.occurred_at) >= end - 7 * day);
    const previous = current.filter(
      (row) =>
        Date.parse(row.occurred_at) >= end - 14 * day &&
        Date.parse(row.occurred_at) < end - 7 * day,
    );
    assert.deepEqual(topic.frames[frame], [current.length, last.length, previous.length]);
    const detail = radarDetail(source, range, 'a', null, { frame });
    assert.equal(detail.signalCount, current.length);
    assert.equal(detail.hotspot.reportCount, current.length);
    assert.equal(Date.parse(detail.period.rangeEnd), end);
    assert.ok(
      [...detail.signals, ...detail.assessment.milestones].every(
        (item) => Date.parse(item.occurredAt) < end,
      ),
    );
  }
});

test('three directions form three pairs but shared counts deduplicate reports and skip inherited tags', () => {
  const primary = event('main', iso(4), ['parent', 'a', 'a', 'b']);
  const copy = {
    ...primary,
    id: 'second',
    topics: ['c'],
    source_url: 'https://example.net/reports/other',
  };
  const rest = [
    event('pair', iso(6), ['b', 'a']),
    event('root', iso(10), ['parent']),
    event('old', iso(-1), ['b', 'c']),
  ];
  const source = model([primary, copy, ...rest]);
  const summary = radarSummary(source);
  assert.equal(summary.period.recentCount, 3);
  assert.equal(summary.sharedCount, 2);
  assert.deepEqual(summary.links.map(({ a, b, count }) => [a, b].sort().join('') + count).sort(), [
    'ab2',
    'ac1',
    'bc1',
  ]);
  assert.equal(summary.words.find((w) => w.id === 'parent').recentCount, 1);
  const pair = radarDetail(source, range, 'c', null, { withTopic: 'a' });
  assert.deepEqual(pair.intersection, { name: '方向丙 × 方向甲', reportCount: 2, sourceCount: 2 });
  assert.deepEqual(
    pair.signals.map((row) => row.id),
    ['main'],
  );
  assert.equal(pair.assessment, null);
  assert.equal(pair.hotspot, null);
  assert.equal(radarDetail(source, range, 'parent', null, { withTopic: 'a' }), null);
  const withdrawn = model([primary, ...rest]);
  assert.equal(radarSummary(withdrawn).links.length, 1);
  assert.equal(radarDetail(withdrawn, range, 'c', null, { withTopic: 'a' }), null);
  assert.equal(radarSummary(model(rest)).sharedCount, 1);
});

test('intersection and frame continuations reset across scope or withdrawal for either reader', () => {
  const rows = Array.from({ length: 10 }, (_, i) => event('s' + i, iso(1), ['a', 'b', 'c']));
  for (const legacy of [false, true]) {
    const snapshot = (entries) =>
      legacy ? { ...model(entries), publicRevision: undefined } : model(entries);
    const source = snapshot(rows);
    const scope = { withTopic: 'b' };
    const page = radarDetail(source, range, 'a', null, scope);
    assert.equal(page.signalCount, 10);
    assert.equal(page.signals.length, 8);
    const more = radarDetail(source, range, 'a', page.next, scope);
    assert.equal(more.append, true);
    assert.deepEqual(
      more.signals.map((row) => row.id),
      ['s8', 's9'],
    );
    assert.equal(more.next, null);
    const replay = radarDetail(source, range, 'a', page.next, { frame: 0 });
    assert.notEqual(replay.revision, page.revision);
    assert.notEqual(
      radarDetail(source, range, 'a', replay.next, { frame: 1 }).revision,
      replay.revision,
    );
    assert.notEqual(
      radarDetail(source, range, 'a', page.next, { withTopic: 'c' }).revision,
      page.revision,
    );
    const reset = radarDetail(snapshot(rows.slice(1)), range, 'a', page.next, scope);
    assert.notEqual(reset.revision, page.revision);
    assert.equal(reset.signalCount, 9);
    assert.equal(reset.signals[0].id, 's1');
  }
});

test('request scope round-trips with pagination and rejects ambiguous or invalid selections', () => {
  const after = { at: iso(7), id: 'event-2', revision: 'a'.repeat(64) };
  for (const selection of [
    { topic: 'a', withTopic: 'b', after },
    { topic: 'a', frame: 0, after },
    { topic: null, frame: 15, after: null },
  ]) {
    const query = radarRequestParams(range, now.toISOString(), selection);
    assert.deepEqual(parseRadarRequest(query, now).selection, selection);
  }
  for (const args of [
    'frame=0',
    'withTopic=b',
    'view=detail&withTopic=b',
    'view=detail&topic=a&withTopic=a',
    'view=detail&topic=a&withTopic=b&frame=0',
    'view=detail&topic=a&withTopic=bad%20id',
    ...['', '01', '16', '-1', '1.5', 'NaN'].map((value) => 'view=detail&frame=' + value),
  ]) {
    const query = radarRequestParams(range, now.toISOString());
    for (const [key, value] of new URLSearchParams(args)) query.set(key, value);
    assert.throws(() => parseRadarRequest(query, now), RadarRequestError, args);
  }
});
