import type { RadarPair, RadarTopicSummary } from './radar-public-view.ts';

const turn = 2 * Math.PI;
type Span = { start: number; end: number };

export function chordPoint(angle: number, radius: number) {
  return { x: radius * Math.cos(angle), y: radius * Math.sin(angle) };
}

function point(angle: number, radius: number) {
  const { x, y } = chordPoint(angle, radius);
  return `${x.toFixed(3)},${y.toFixed(3)}`;
}

export function chordArc({ start, end }: Span, radius: number) {
  return `M${point(start, radius)} A${radius},${radius} 0 0 1 ${point(end, radius)}`;
}

function ribbon(left: Span, right: Span) {
  const radius = 190;
  const curve = (start: number, end: number) =>
    `C${point(start, 72)} ${point(end, 72)} ${point(end, radius)}`;
  return [
    chordArc(left, radius),
    curve(left.end, right.start),
    `A${radius},${radius} 0 0 1 ${point(right.end, radius)}`,
    curve(right.end, left.start),
    'Z',
  ].join(' ');
}

/** Keep both endpoints on the same scale, even while highlighting one topic. */
export function layoutRadarChord(
  topics: readonly Pick<RadarTopicSummary, 'id' | 'name' | 'recentCount'>[],
  links: readonly RadarPair[],
) {
  const ids = new Set(topics.map((topic) => topic.id));
  const pairs = links.filter(
    ({ a, b, count }) =>
      a !== b && ids.has(a) && ids.has(b) && Number.isSafeInteger(count) && count > 0,
  );
  // Alternate ranks between semicircles to separate the busiest topics.
  const ordered = [
    ...topics.filter((_, i) => i % 2 === 0),
    ...topics.filter((_, i) => i % 2 === 1),
  ];
  const step = turn / Math.max(2, ordered.length);
  const sector = step * 0.9;
  const angles = new Map(ordered.map(({ id }, index) => [id, index * step]));
  const nodes = ordered.map((topic, index) => {
    const angle = angles.get(topic.id)!;
    const neighbors = pairs.filter(({ a, b }) => a === topic.id || b === topic.id);
    // This sum sizes the arc only. One event can belong to more than one pair.
    const weight = neighbors.reduce((total, pair) => total + pair.count, 0);
    return { topic, index, angle, neighbors, weight };
  });
  const scale = Math.min(sector, Math.PI / 3) / Math.max(1, ...nodes.map((node) => node.weight));
  const groups = nodes.map(({ topic, index, angle, neighbors, weight }) => {
    const start = angle - (weight * scale) / 2;
    const spans = new Map<string, Span>();
    const other = (pair: RadarPair) => (pair.a === topic.id ? pair.b : pair.a);
    const distance = (pair: RadarPair) => (angles.get(other(pair))! - angle + turn) % turn;
    let cursor = start;
    // Reverse the cyclic order of the far ends so adjacent ribbons do not cross.
    for (const pair of neighbors.sort((a, b) => distance(b) - distance(a))) {
      spans.set(other(pair), { start: cursor, end: cursor + pair.count * scale });
      cursor += pair.count * scale;
    }
    return {
      topic,
      index,
      angle,
      spans,
      arc: { start, end: cursor },
      sector: { start: angle - sector / 2, end: angle + sector / 2 },
    };
  });
  const byId = new Map(groups.map((group) => [group.topic.id, group]));
  const ribbons = pairs.map((pair) => {
    const left = byId.get(pair.a)!;
    const right = byId.get(pair.b)!;
    return { pair, left, right, path: ribbon(left.spans.get(pair.b)!, right.spans.get(pair.a)!) };
  });
  return { groups, ribbons };
}
