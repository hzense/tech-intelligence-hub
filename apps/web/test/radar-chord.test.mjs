import assert from 'node:assert/strict';
import test from 'node:test';
import { layoutRadarChord } from '../lib/radar-chord.ts';

const topics = Array.from({ length: 12 }, (_, i) => ({
  id: 'topic-' + i,
  name: '方向' + i,
  recentCount: 20,
}));
const link = (a, b, count) => ({ a: topics[a].id, b: topics[b].id, count });
const width = ({ start, end }) => end - start;

test('only represented pairs create ribbons, with a consistent width at both endpoints', () => {
  const links = [link(0, 1, 3), link(2, 0, 9), link(1, 2, 2), link(0, 4, 8)];
  const { groups, ribbons } = layoutRadarChord(topics.slice(0, 4), links);
  assert.equal(groups.length, 4);
  assert.equal(ribbons.length, 3);
  const unit = width(ribbons[0].left.spans.get('topic-1')) / 3;
  assert.ok(unit > 0);
  for (const { pair, left, right } of ribbons) {
    assert.ok(Math.abs(width(left.spans.get(pair.b)) - unit * pair.count) < 1e-10);
    assert.ok(Math.abs(width(right.spans.get(pair.a)) - unit * pair.count) < 1e-10);
  }
  assert.equal(groups.find((g) => g.topic.id === 'topic-3').spans.size, 0);
});

test('dense and skewed intersections stay within disjoint perimeter sectors', () => {
  const pairs = topics.flatMap((_, i) =>
    topics.flatMap((_, j) => (i < j ? [link(i, j, i === 0 && j === 1 ? 10_000 : 1)] : [])),
  );
  const { groups, ribbons } = layoutRadarChord(topics, pairs);
  assert.equal(ribbons.length, 66);
  for (const band of ribbons) assert.doesNotMatch(band.path, /NaN|Infinity|undefined/);
  for (const [i, group] of groups.entries()) {
    const next = groups[i + 1]?.sector.start ?? groups[0].sector.start + 2 * Math.PI;
    assert.ok(group.sector.end < next);
    let cursor = group.sector.start;
    assert.equal(group.spans.size, 11);
    for (const span of group.spans.values()) {
      assert.ok(span.start >= cursor - 1e-10);
      assert.ok(span.end > span.start && span.end <= group.sector.end + 1e-10);
      cursor = span.end;
    }
  }
});

test('a topic with no valid intersection remains selectable without fabricated links', () => {
  assert.deepEqual(layoutRadarChord([], []), { groups: [], ribbons: [] });
  const { groups, ribbons } = layoutRadarChord(topics.slice(0, 1), [link(0, 0, 5), link(0, 1, 3)]);
  assert.equal(groups.length, 1);
  assert.equal(width(groups[0].arc), 0);
  assert.deepEqual(ribbons, []);
});
