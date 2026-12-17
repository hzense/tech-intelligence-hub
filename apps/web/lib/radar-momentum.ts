import type { RadarTopicSummary } from './radar-public-view.ts';

type Topic = Pick<RadarTopicSummary, 'id' | 'name' | 'frames'>;
type Box = { left: number; top: number; width: number; height: number };
type Point = { x: number; y: number };

// Keep both axes fixed during replay. Counts are integers even for sparse ranges.
function step(size: number) {
  const power = 10 ** Math.floor(Math.log10(Math.max(1, size)));
  return power * ([1, 2, 5, 10].find((factor) => power * factor >= size) ?? 10);
}

const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(n, max));
const gap = 3;

/** Search edges of free rectangles, keeping labels near their actual data point. */
function place(point: Point, width: number, height: number, field: Box, blocked: Box[]) {
  const xs = [point.x - width / 2, field.left, field.left + field.width - width];
  const ys = [point.y - height / 2, field.top, field.top + field.height - height];
  for (const box of blocked) {
    xs.push(box.left - width - gap, box.left + box.width + gap);
    ys.push(box.top - height - gap, box.top + box.height + gap);
  }
  let cost = Infinity;
  let best: Box | undefined;
  for (const top of ys) {
    if (top < field.top || top + height > field.top + field.height) continue;
    const row = blocked.filter((b) => top < b.top + b.height + gap && top + height + gap > b.top);
    for (const left of xs) {
      if (left < field.left || left + width > field.left + field.width) continue;
      const dx = point.x - clamp(point.x, left, left + width);
      const dy = point.y - clamp(point.y, top, top + height);
      const score =
        dx * dx +
        dy * dy +
        0.02 * (point.x - left - width / 2) ** 2 +
        0.1 * (point.y - top - height / 2) ** 2;
      if (
        score >= cost ||
        row.some((b) => left < b.left + b.width + gap && left + width + gap > b.left)
      )
        continue;
      cost = score;
      best = { left, top, width, height };
    }
  }
  return best;
}

export function layoutMomentum(
  topics: Topic[],
  frame: number,
  threshold: number,
  width: number,
  allTopics: Topic[] = topics,
) {
  const compact = width < 510;
  const height = compact ? 400 : 376;
  // The visible ranking changes on each frame. Keep both scales tied to the
  // complete time range so entering or leaving the ranking never moves a point.
  const frames = allTopics.flatMap((topic) => topic.frames);
  const changes = frames.map(([, current, previous]) => current - previous);
  const max = Math.max(1, threshold, ...frames.map(([count]) => count));
  const xStep = step(max / (compact ? 4 : 7));
  const limit = Math.ceil(max / xStep) * xStep;
  const yStep = step(Math.max(1, ...changes.map(Math.abs)) / 3);
  const upper = Math.ceil(Math.max(1, ...changes) / yStep) * yStep;
  const lower = Math.floor(Math.min(-1, ...changes) / yStep) * yStep;
  const x = (n: number) => 12 + (n / limit) * (width - 24);
  const y = (n: number) => 32 + ((upper - n) / (upper - lower)) * (height - 64);
  const xs = Array.from({ length: limit / xStep + 1 }, (_, i) => i * xStep);
  const ys = Array.from({ length: (upper - lower) / yStep + 1 }, (_, i) => lower + i * yStep);
  const split = x(threshold);
  const xTicks = [...xs.filter((n) => Math.abs(x(n) - split) >= 34), threshold]
    .sort((a, b) => a - b)
    .map((n) => ({ value: n, x: x(n) }));
  const yTicks = ys.map((n) => ({ value: n, y: y(n) }));

  const points = topics.flatMap(({ id, name, frames }) => {
    const latest = frames[frame];
    if (!latest || !latest[0]) return [];
    const [count, current, previous] = latest;
    const change = current - previous;
    const trail = frames
      .slice(0, frame + 1)
      .filter(([n]) => n > 0)
      .map(([n, a, b]) => ({ x: x(n), y: y(a - b) }));
    return [{ id, name, count, change, x: x(count), y: y(change), trail }];
  });
  // Coincident topics share one click target on the axes, but each retains its
  // own focusable label. Offsetting a dot would change its apparent count.
  const marks: (Point & { change: number; ids: string[] })[] = [];
  for (const p of points) {
    const same = marks.find((m) => m.x === p.x && m.y === p.y);
    if (same) same.ids.push(p.id);
    else marks.push({ x: p.x, y: p.y, change: p.change, ids: [p.id] });
  }
  const blocked: Box[] = marks.map((p) => ({
    left: Math.round(p.x) - 10,
    top: Math.round(p.y) - 10,
    width: 20,
    height: 20,
  }));
  const field = { left: 2, top: 24, width: width - 4, height: height - 48 };
  const labels = points.map((p) => {
    const em = Array.from(p.name).reduce((w, c) => w + (c.charCodeAt(0) > 127 ? 1 : 0.72), 0);
    const preferred = Math.ceil(em * (compact ? 12 : 13)) + 12;
    const size = clamp(preferred, 44, Math.min(154, Math.floor(width * 0.46)));
    const box = place(p, size, 26, field, blocked);
    if (!box) return { ...p, box: null, leader: null };
    blocked.push(box);
    const leader = {
      x: clamp(p.x, box.left, box.left + box.width),
      y: clamp(p.y, box.top, box.top + box.height),
    };
    return { ...p, box, leader };
  });
  return { width, height, split, zero: y(0), xTicks, yTicks, labels, marks };
}
