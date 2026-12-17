import type { RadarHotspot } from './radar-hotspots.ts';
import type { RadarPeriod, RadarTopicSummary } from './radar-public-view.ts';

const day = 86_400_000;

export function radarTrend(current: number, previous: number | null): RadarHotspot['trend'] {
  if (previous === null) return { state: 'unavailable', label: '仅展示历史', delta: null };
  const delta = current - previous;
  if (current + previous < 4) return { state: 'insufficient', label: '样本较少', delta };
  if (previous === 0) return { state: 'new', label: '新收录', delta };
  if (delta > 0) return { state: 'rising', label: '升温', delta };
  if (delta < 0) return { state: 'falling', label: '降温', delta };
  return { state: 'steady', label: '平稳', delta };
}

export function displayTrend(topic: RadarTopicSummary, weekly: boolean) {
  const last = topic.frames.at(-1);
  return weekly && last ? radarTrend(last[1], last[2]) : topic.trend;
}

/** At most sixteen cutoffs. Both comparison intervals stay inside the chosen window. */
export function radarReplay(period: Pick<RadarPeriod, 'rangeStart' | 'rangeEnd'>) {
  const start = Date.parse(period.rangeStart);
  const end = Date.parse(period.rangeEnd);
  const duration = end - start;
  const span =
    duration >= 14 * day
      ? 7 * day
      : duration >= 3 * day
        ? Math.floor(duration / (3 * day)) * day
        : Math.floor(duration / 2);
  const steps = Math.min(15, Math.floor((duration - span * 2) / day));
  const ends = Array.from(
    { length: steps + 1 },
    (_, i) =>
      end -
      (steps
        ? Math.floor(((steps - i) * Math.floor((duration - 2 * span) / day)) / steps) * day
        : 0),
  );
  return {
    span,
    ends,
    weekly: span === 7 * day,
    label: span % day === 0 && span > 0 ? span / day + ' 天' : '半段',
  };
}
