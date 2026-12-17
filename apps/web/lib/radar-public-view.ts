import { createHash } from 'node:crypto';
import { buildRadarAssessment, type RadarAssessment } from './radar-assessment.ts';
import { buildRadarHotspots, type RadarHotspot } from './radar-hotspots.ts';
import { radarEvidenceCounts } from './radar-evidence.ts';
import { radarReplay } from './radar-trend.ts';
import { filterRadarWindow, type RadarExplorerData, type RadarTimeRange } from './radar-window.ts';
import type { RadarSignalIndexEntry } from './signal-radar-model.ts';

export const defaultRadarRange: RadarTimeRange = { kind: 'days', days: 30 };
const signalsPerPage = 8;

export type RadarTopicSummary = Pick<
  RadarHotspot,
  'id' | 'name' | 'recentCount' | 'previousCount' | 'trend'
> & {
  counts: number[];
  frames: [cumulative: number, latest: number, previous: number][];
};
export interface RadarPair {
  a: string;
  b: string;
  count: number;
}
export interface RadarScope {
  withTopic?: string;
  frame?: number;
  frameStart?: string;
}
export type RadarPeriod = Pick<
  ReturnType<typeof filterRadarWindow>,
  | 'asOf'
  | 'rangeStart'
  | 'rangeEnd'
  | 'rangeLabel'
  | 'previousLabel'
  | 'recentCount'
  | 'totalCount'
  | 'reportCount'
  | 'sourceCount'
>;
export interface RadarSummary {
  period: RadarPeriod;
  words: RadarTopicSummary[];
  links: RadarPair[];
  sharedCount: number;
}
export type RadarDetailHotspot = Omit<RadarHotspot, 'signalIds' | 'resources'> & {
  resources: Omit<RadarHotspot['resources'][number], 'signalIds'>[];
};
export type RadarDetailAssessment = Omit<RadarAssessment, 'themes'> & {
  themes: Omit<RadarAssessment['themes'][number], 'signalIds'>[];
};
export interface RadarDetail {
  period: RadarPeriod;
  hotspot: RadarDetailHotspot | null;
  assessment: RadarDetailAssessment | null;
  signalCount: number;
  revision: string;
  signals: RadarSignalIndexEntry[];
  next: RadarCursor | null;
  intersection?: { name: string; reportCount: number; sourceCount: number };
}
export type RadarContinuation = Pick<RadarDetail, 'signals' | 'revision' | 'next'> & {
  append: true;
};

export function radarSelectionRevision(
  source: RadarExplorerData,
  range: RadarTimeRange,
  topic: string | null,
  scope: RadarScope = {},
) {
  if (!source.publicRevision) return null;
  return createHash('sha256')
    .update(
      JSON.stringify([
        source.publicRevision,
        source.asOf,
        range,
        topic,
        scope.withTopic,
        scope.frame,
        scope.frameStart,
      ]),
    )
    .digest('hex');
}

export interface RadarCursor {
  at: string;
  id: string;
  revision: string;
}

function period(window: ReturnType<typeof filterRadarWindow>): RadarPeriod {
  const {
    asOf,
    rangeStart,
    rangeEnd,
    rangeLabel,
    previousLabel,
    recentCount,
    totalCount,
    reportCount,
    sourceCount,
  } = window;
  return {
    asOf,
    rangeStart,
    rangeEnd,
    rangeLabel,
    previousLabel,
    recentCount,
    totalCount,
    reportCount,
    sourceCount,
  };
}

export function radarSummary(source: RadarExplorerData, range = defaultRadarRange): RadarSummary {
  const window = filterRadarWindow(source, range);
  const { ends, span } = radarReplay(window);
  const times = new Map(
    window.signalIndex.map((event) => [event.id, Date.parse(event.occurredAt)]),
  );
  const memberships = new Map<string, string[]>();
  const words = buildRadarHotspots(source, window).map(
    ({ id, name, recentCount, previousCount, trend, series, signalIds }): RadarTopicSummary => {
      const frames: RadarTopicSummary['frames'] = ends.map(() => [0, 0, 0]);
      for (const event of signalIds) {
        const topics = memberships.get(event) ?? [];
        topics.push(id);
        memberships.set(event, topics);
        const at = times.get(event)!;
        ends.forEach((end, index) => {
          if (at >= end) return;
          const frame = frames[index]!;
          frame[0]++;
          if (at >= end - span) frame[1]++;
          else if (at >= end - span * 2) frame[2]++;
        });
      }
      return {
        id,
        name,
        recentCount,
        previousCount,
        trend,
        counts: series.map((point) => point.count),
        frames,
      };
    },
  );
  const pairs = new Map<string, RadarPair>();
  let sharedCount = 0;
  // An event with three tags contributes to three pairs but only one shared event.
  for (const topics of memberships.values()) {
    if (topics.length < 2) continue;
    sharedCount++;
    for (const [index, a] of topics.entries()) {
      for (const b of topics.slice(index + 1)) {
        const key = a + ':' + b;
        const pair = pairs.get(key) ?? { a, b, count: 0 };
        pair.count++;
        pairs.set(key, pair);
      }
    }
  }
  return {
    period: period(window),
    words,
    links: [...pairs.values()].sort((a, b) => b.count - a.count),
    sharedCount,
  };
}

/** Keyset continuation also works if the last event on the prior page was withdrawn. */
export function radarDetail(
  source: RadarExplorerData,
  range: RadarTimeRange,
  topic: string | null,
  after: RadarCursor | null = null,
  scope: RadarScope = {},
): RadarDetail | RadarContinuation | null {
  let window = filterRadarWindow(source, range);
  if (scope.frame !== undefined) {
    const cutoff = radarReplay(window).ends[scope.frame];
    if (cutoff === undefined || (range.kind === 'all' && scope.frameStart !== window.rangeStart))
      return null;
    window = filterRadarWindow(source, range, cutoff);
  }
  const detailSource = scope.frame === undefined ? source : { ...source, asOf: window.rangeEnd };
  const hotspot = topic === null ? null : buildRadarHotspots(detailSource, window, topic)[0];
  if (hotspot === undefined) return null;
  const peer = scope.withTopic
    ? buildRadarHotspots(detailSource, window, scope.withTopic)[0]
    : null;
  if (scope.withTopic && (!peer || !hotspot || peer.id === hotspot.id)) return null;
  const peerIds = peer ? new Set(peer.signalIds) : null;
  const ids = hotspot
    ? new Set(hotspot.signalIds.filter((id) => !peerIds || peerIds.has(id)))
    : null;
  if (ids?.size === 0) return null;
  const selected = ids ? window.signalIndex.filter((row) => ids.has(row.id)) : window.signalIndex;
  const detailPeriod = period(window);
  const intersection =
    peer && hotspot
      ? { name: hotspot.name + ' × ' + peer.name, ...radarEvidenceCounts(selected) }
      : null;
  let detailHotspot: RadarDetailHotspot | null = null;
  if (hotspot && !intersection) {
    const { signalIds, resources, ...metadata } = hotspot;
    void signalIds;
    detailHotspot = {
      ...metadata,
      resources: resources.map(({ signalIds: linkedIds, ...resource }) => {
        void linkedIds;
        return resource;
      }),
    };
  }
  // A continuation must discard previously rendered pages when evidence changes.
  let revision = radarSelectionRevision(source, range, topic, scope);
  if (!revision) {
    // The legacy reader has no catalog revision. A resource or trend correction
    // changes the open detail even when every current event is identical.
    const stamp = createHash('sha256').update(
      JSON.stringify([
        range,
        topic,
        scope.withTopic,
        scope.frame,
        scope.frameStart,
        detailPeriod,
        detailHotspot,
        intersection,
      ]),
    );
    for (const row of selected) stamp.update(JSON.stringify(row)).update('\n');
    revision = stamp.digest('hex');
  }
  const append = after !== null && after.revision === revision;
  const timestamp = after ? Date.parse(after.at) : 0;
  const page: RadarSignalIndexEntry[] = [];
  for (const row of selected) {
    const time = Date.parse(row.occurredAt);
    if (append && (time > timestamp || (time === timestamp && row.id <= after.id))) continue;
    page.push(row);
    if (page.length > signalsPerPage) break;
  }
  const signals = page.slice(0, signalsPerPage);
  const last = signals.at(-1);
  const next =
    page.length > signals.length && last
      ? { at: new Date(last.occurredAt).toISOString(), id: last.id, revision }
      : null;
  if (append) return { append: true, revision, signals, next };
  const assessment = hotspot && !intersection ? buildRadarAssessment(hotspot, selected) : null;
  return {
    period: detailPeriod,
    ...(intersection ? { intersection } : {}),
    hotspot: detailHotspot,
    assessment: assessment && {
      ...assessment,
      themes: assessment.themes.map(({ id, label, count }) => ({ id, label, count })),
    },
    signalCount: selected.length,
    revision,
    signals,
    next,
  };
}
