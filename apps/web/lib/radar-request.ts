import type { RadarCursor, RadarScope } from './radar-public-view.ts';
import type { RadarTimeRange } from './radar-window.ts';

export type RadarSelection = RadarScope & { topic: string | null; after?: RadarCursor | null };

export function radarRequestParams(
  range: RadarTimeRange,
  asOf: string,
  selection?: RadarSelection,
) {
  const query = new URLSearchParams({ range: range.kind, asOf });
  if (range.kind === 'days') query.set('days', String(range.days));
  if (range.kind === 'custom') {
    query.set('from', range.startDate);
    query.set('to', range.endDate);
  }
  if (selection) {
    query.set('view', 'detail');
    if (selection.topic !== null) query.set('topic', selection.topic);
    if (selection.withTopic) query.set('withTopic', selection.withTopic);
    if (selection.frame !== undefined) query.set('frame', String(selection.frame));
    if (selection.frameStart) query.set('frameStart', selection.frameStart);
    if (selection.after) {
      query.set('afterAt', selection.after.at);
      query.set('afterId', selection.after.id);
      query.set('revision', selection.after.revision);
    }
  }
  return query;
}

export class RadarRequestError extends Error {}

export function parseRadarRequest(query: URLSearchParams, now = new Date()) {
  const invalid = () => {
    throw new RadarRequestError('雷达查询参数无效。');
  };
  const iso = (value: string) => {
    const ms = Date.parse(value);
    return Number.isFinite(ms) && new Date(ms).toISOString() === value;
  };
  const asOf = query.get('asOf');
  if (!asOf || !iso(asOf) || Date.parse(asOf) > now.getTime()) return invalid();
  let range: RadarTimeRange;
  switch (query.get('range')) {
    case 'days': {
      const days = Number(query.get('days'));
      if (![7, 30, 90, 180, 365].includes(days)) return invalid();
      range = { kind: 'days', days };
      break;
    }
    case 'all':
      range = { kind: 'all' };
      break;
    case 'custom': {
      const startDate = query.get('from') ?? '';
      const endDate = query.get('to') ?? '';
      if (
        ![startDate, endDate].every(
          (value) => /^\d{4}-\d{2}-\d{2}$/.test(value) && iso(value + 'T00:00:00.000Z'),
        )
      )
        return invalid();
      if (startDate > endDate) throw new RadarRequestError('开始日期不能晚于结束日期。');
      if (endDate > asOf.slice(0, 10))
        throw new RadarRequestError('结束日期不能晚于当前数据日期。');
      range = { kind: 'custom', startDate, endDate };
      break;
    }
    default:
      return invalid();
  }
  const view = query.get('view');
  const topic = query.get('topic');
  const withTopic = query.get('withTopic');
  const frame = query.get('frame');
  const frameStart = query.get('frameStart');
  const afterAt = query.get('afterAt');
  const afterId = query.get('afterId');
  const revision = query.get('revision');
  const id = (value: string) => /^[a-z0-9][a-z0-9-]{0,199}$/.test(value);
  if (
    (view !== null && view !== 'detail') ||
    (!view && (topic !== null || afterAt !== null || afterId !== null)) ||
    (topic !== null && !id(topic)) ||
    (withTopic !== null && (!topic || !id(withTopic) || topic === withTopic || frame !== null)) ||
    (frame !== null && (view !== 'detail' || !/^(?:[0-9]|1[0-5])$/.test(frame))) ||
    (range.kind === 'all' && frame !== null) !== (frameStart !== null) ||
    (frameStart !== null && !iso(frameStart)) ||
    (afterAt === null) !== (afterId === null) ||
    (afterAt !== null && !iso(afterAt)) ||
    (afterId !== null && !id(afterId))
  )
    return invalid();
  if (
    (revision === null) !== (afterId === null) ||
    (revision !== null && !/^[0-9a-f]{64}$/.test(revision))
  )
    return invalid();
  return {
    range,
    asOf: new Date(asOf),
    selection:
      view === 'detail'
        ? {
            topic,
            ...(withTopic !== null ? { withTopic } : {}),
            ...(frame !== null ? { frame: Number(frame) } : {}),
            ...(frameStart !== null ? { frameStart } : {}),
            after: afterAt && afterId && revision ? { at: afterAt, id: afterId, revision } : null,
          }
        : null,
  };
}
