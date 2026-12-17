type Topic = { recentCount: number; name?: string };
type Box = { x: number; y: number; width: number; height: number };

/** Split near half the total weight, always cutting the longer edge. */
function divide<T extends Topic>(topics: T[], box: Box): (Box & { topic: T })[] {
  if (topics.length === 0) return [];
  if (topics.length === 1) return [{ ...box, topic: topics[0]! }];
  const total = topics.reduce((sum, topic) => sum + topic.recentCount, 0);
  let split = 1;
  let left = topics[0]!.recentCount;
  while (split < topics.length - 1) {
    const next = left + topics[split]!.recentCount;
    if (Math.abs(total / 2 - next) >= Math.abs(total / 2 - left)) break;
    left = next;
    split++;
  }
  const edge = box.width >= box.height ? 'width' : 'height';
  const axis = edge === 'width' ? 'x' : 'y';
  const size = box[edge] * (left / total);
  return [
    ...divide(topics.slice(0, split), { ...box, [edge]: size }),
    ...divide(topics.slice(split), {
      ...box,
      [axis]: box[axis] + size,
      [edge]: box[edge] - size,
    }),
  ];
}

// Reserve two lines for standard labels. Longer names use 12px text and
// additional rows instead of the sparkline.
function fits({ width, height, topic }: Box & { topic: Topic }) {
  const capacity = Math.floor((width - 16) / 12) * Math.floor((height - 46) / 15);
  return width >= 84 && height >= 76 && [...(topic.name ?? '')].length <= capacity;
}

/** Keep the map proportional. List small topics separately instead of inflating their area. */
export function layoutRadarTreemap<T extends Topic>(
  topics: readonly T[],
  width: number,
  height: number,
) {
  const ranked = topics
    .filter((topic) => Number.isSafeInteger(topic.recentCount) && topic.recentCount > 0)
    .sort((a, b) => b.recentCount - a.recentCount);
  const box = { x: 0, y: 0, width, height };
  const mapped = ranked.slice();
  let tiles = divide(mapped, box);
  while (tiles.length) {
    let index = tiles.length - 1;
    while (index >= 0 && fits(tiles[index]!)) index--;
    if (index < 0) break;
    mapped.splice(index, 1);
    tiles = divide(mapped, box);
  }
  return { tiles, compact: ranked.filter((topic) => !mapped.includes(topic)) };
}
