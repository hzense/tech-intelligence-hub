import { createHash } from 'node:crypto';
import { buildRadarAssessment, type RadarAssessment } from './radar-assessment.ts';
import { buildRadarHotspots, type RadarHotspot } from './radar-hotspots.ts';
import { filterRadarWindow, type RadarExplorerData, type RadarTimeRange } from './radar-window.ts';
import type { RadarSignalIndexEntry } from './signal-radar-model.ts';

export const defaultRadarRange: RadarTimeRange = { kind: 'days', days: 30 };
const signalsPerPage = 8;

export type RadarCloudWord = Pick<
  RadarHotspot,
  'id' | 'name' | 'recentCount' | 'previousCount' | 'trend'
>;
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
  words: RadarCloudWord[];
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
}
export type RadarContinuation = Pick<RadarDetail, 'signals' | 'revision' | 'next'> & {
  append: true;
};

export function radarSelectionRevision(
  source: RadarExplorerData,
  range: RadarTimeRange,
  topic: string | null,
) {
  if (!source.publicRevision) return null;
  return createHash('sha256')
    .update(JSON.stringify([source.publicRevision, source.asOf, range, topic]))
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
  return {
    period: period(window),
    words: buildRadarHotspots(source, window).map(
      ({ id, name, recentCount, previousCount, trend }) => ({
        id,
        name,
        recentCount,
        previousCount,
        trend,
      }),
    ),
  };
}

/** Keyset continuation also works if the last event on the prior page was withdrawn. */
export function radarDetail(
  source: RadarExplorerData,
  range: RadarTimeRange,
  topic: string | null,
  after: RadarCursor | null = null,
): RadarDetail | RadarContinuation | null {
  const window = filterRadarWindow(source, range);
  const hotspot = topic === null ? null : buildRadarHotspots(source, window, topic)[0];
  if (hotspot === undefined) return null;
  const ids = hotspot ? new Set(hotspot.signalIds) : null;
  const selected = ids ? window.signalIndex.filter((row) => ids.has(row.id)) : window.signalIndex;
  const detailPeriod = period(window);
  let detailHotspot: RadarDetailHotspot | null = null;
  if (hotspot) {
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
  let revision = radarSelectionRevision(source, range, topic);
  if (!revision) {
    // The legacy reader has no catalog revision. A resource or trend correction
    // changes the open detail even when every current event is identical.
    const stamp = createHash('sha256').update(
      JSON.stringify([range, topic, detailPeriod, detailHotspot]),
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
  const assessment = hotspot ? buildRadarAssessment(hotspot, selected) : null;
  return {
    period: detailPeriod,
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
