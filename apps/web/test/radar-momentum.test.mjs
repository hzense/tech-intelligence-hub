import assert from 'node:assert/strict';
import test from 'node:test';
import { layoutMomentum } from '../lib/radar-momentum.ts';

const topic = (id, frames) => ({ id, name: '技术方向 ' + id, frames });

test('momentum uses cumulative events and segment deltas with stable axes and no future points', () => {
  const topics = [
    topic('a', [
      [3, 2, 1],
      [4, 1, 2],
      [40, 36, 1],
    ]),
    topic('b', [
      [0, 0, 0],
      [1, 1, 0],
      [2, 1, 1],
    ]),
  ];
  const [early, mid, end] = [0, 1, 2].map((frame) => layoutMomentum(topics, frame, 4, 610));
  assert.deepEqual(early.xTicks, end.xTicks);
  assert.deepEqual(early.yTicks, end.yTicks);
  assert.equal(early.labels.length, 1);
  assert.equal(early.labels[0].trail.length, 1);
  assert.equal(mid.labels[0].count, 4);
  assert.equal(mid.labels[0].change, -1);
  assert.equal(mid.labels[0].x, mid.split);
  assert.ok(mid.labels[0].y > mid.zero);
  assert.ok(mid.labels[1].y < mid.zero);
  assert.equal(end.labels[1].y, end.zero);
  assert.deepEqual(mid.labels[0].trail, end.labels[0].trail.slice(0, 2));
  assert.equal(mid.labels[1].trail.length, 1);
  assert.deepEqual(layoutMomentum([], 0, 1, 230).labels, []);
});

test('a late high-volume topic does not move a stationary point during replay', () => {
  const steady = topic('steady', [
    [3, 0, 0],
    [3, 0, 0],
  ]);
  const all = [
    steady,
    topic('late', [
      [0, 0, 0],
      [40, 40, 0],
    ]),
  ];
  const early = layoutMomentum([steady], 0, 16, 610, all);
  const late = layoutMomentum(all, 1, 16, 610, all);
  assert.deepEqual(early.xTicks, late.xTicks);
  assert.deepEqual(early.yTicks, late.yTicks);
  assert.deepEqual(early.marks, [late.marks[0]]);
  assert.equal(early.labels.length, 1);
});

function assertReadable({ width, height, labels, marks }, count) {
  assert.equal(labels.length, count);
  for (const [i, { box }] of labels.entries()) {
    assert.ok(box);
    assert.ok(box.left >= 0 && box.top >= 24);
    assert.ok(box.left + box.width <= width && box.top + box.height <= height - 24);
    for (const { box: other } of labels.slice(i + 1)) {
      assert.ok(
        box.left + box.width <= other.left ||
          other.left + other.width <= box.left ||
          box.top + box.height <= other.top ||
          other.top + other.height <= box.top,
      );
    }
    for (const mark of marks) {
      assert.ok(
        mark.x + 10 <= box.left ||
          mark.x - 10 >= box.left + box.width ||
          mark.y + 10 <= box.top ||
          mark.y - 10 >= box.top + box.height,
      );
    }
  }
}

test('coincident topics share their true position and retain distinct selectable labels', () => {
  for (const width of [230, 315, 510, 765]) {
    const count = width < 510 ? 8 : 12;
    const topics = Array.from({ length: count }, (_, i) => ({
      ...topic(String(i), [[1, 1, 1]]),
      name: '超长的测试方向名称'.repeat(6) + i,
    }));
    const layout = layoutMomentum(topics, 0, 1, width);
    assert.equal(layout.marks.length, 1);
    assert.deepEqual(
      layout.marks[0].ids,
      topics.map((t) => t.id),
    );
    assertReadable(layout, count);
  }
});

test('dense clusters and outliers do not cover dots, axis titles or each other', () => {
  for (const width of [224, 344, 560, 800]) {
    const count = width < 510 ? 8 : 12;
    const topics = Array.from({ length: count }, (_, i) =>
      topic(String(i), [[i === 0 ? 10000 : i, i % 3, i % 2]]),
    );
    const result = layoutMomentum(topics, 0, 3, width);
    assertReadable(result, count);
    assert.deepEqual(layoutMomentum(topics, 0, 3, width), result);
  }
});
