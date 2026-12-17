import assert from 'node:assert/strict';
import test from 'node:test';
import { layoutRadarTreemap } from '../lib/radar-treemap.ts';

const fixture = (counts) => counts.map((recentCount, id) => ({ id, recentCount }));
const epsilon = 1e-6;

function assertLayout(topics, width, height = 480) {
  const { tiles, compact } = layoutRadarTreemap(topics, width, height);
  const visible = tiles.map((tile) => tile.topic);
  assert.deepEqual(
    [...visible, ...compact],
    [...topics].sort((a, b) => b.recentCount - a.recentCount),
  );
  const total = visible.reduce((n, topic) => n + topic.recentCount, 0);
  for (const [i, tile] of tiles.entries()) {
    assert.ok(tile.width >= 84 && tile.height >= 76);
    assert.ok(tile.x >= 0 && tile.x + tile.width <= width + epsilon);
    assert.ok(tile.y >= 0 && tile.y + tile.height <= height + epsilon);
    const expected = (tile.topic.recentCount / total) * width * height;
    assert.ok(Math.abs(tile.width * tile.height - expected) < epsilon);
    for (const other of tiles.slice(i + 1)) {
      assert.ok(
        tile.x + tile.width <= other.x + epsilon ||
          other.x + other.width <= tile.x + epsilon ||
          tile.y + tile.height <= other.y + epsilon ||
          other.y + other.height <= tile.y + epsilon,
      );
    }
  }
  return { tiles, compact };
}

test('treemap uses event counts for area, preserves ties and does not mutate the source', () => {
  const topics = fixture([3, 5, 6, 3, 6, 4, 5, 4, 3, 4, 5, 6]);
  const initial = topics.map((topic) => ({ ...topic }));
  for (const width of [600, 720, 850]) {
    const layout = assertLayout(topics, width);
    assert.equal(layout.tiles.length, 12);
    assert.deepEqual(layout, layoutRadarTreemap(topics, width, 480));
  }
  assert.deepEqual(topics, initial);
});

test('small topics remain selectable without overstating their share or displacing the map', () => {
  for (const width of [260, 320, 375, 640, 750]) {
    const topics = fixture([36, 36, 33, 27, 16, 13, 11, 1]);
    const { tiles, compact } = assertLayout(topics, width);
    assert.ok(tiles.length >= 4);
    assert.equal(compact.at(-1), topics.at(-1));
    const outlier = assertLayout(fixture([1, 1000000, 5, 2]), width);
    assert.equal(outlier.tiles.length, 1);
    assert.equal(outlier.compact.length, 3);
  }
});

test('zero events never produce a tile or a compact fallback', () => {
  assert.deepEqual(layoutRadarTreemap(fixture([0, 0]), 600, 480), { tiles: [], compact: [] });
  const layout = layoutRadarTreemap(fixture([0, 1]), 320, 480);
  assert.deepEqual(layout.tiles, [
    { topic: { id: 1, recentCount: 1 }, x: 0, y: 0, width: 320, height: 480 },
  ]);
  assert.deepEqual(layout.compact, []);
});

test('a long externally supplied name gets its own button without hiding other tiles', () => {
  const topics = fixture([3, 2, 1]);
  topics[0].name = '研发'.repeat(250);
  const layout = layoutRadarTreemap(topics, 280, 480);
  assert.deepEqual(layout.compact, [topics[0]]);
  assert.deepEqual(
    layout.tiles.map((tile) => tile.topic),
    topics.slice(1),
  );
});
