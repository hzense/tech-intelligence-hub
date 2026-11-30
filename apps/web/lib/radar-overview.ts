import { createHash } from 'node:crypto';
import { groupRadarEvents, type RadarEventInput } from './radar-evidence.ts';
import { buildRadarTaxonomy } from './radar-taxonomy.ts';
import type { ExplorationTopic } from './public-exploration-core.ts';
import type { RadarExplorerData } from './radar-window.ts';

export interface RadarObservation extends RadarEventInput {
  priority: number;
  version: number;
}

export function buildRadarOverview(
  rows: RadarObservation[],
  topics: readonly ExplorationTopic[],
  now: Date,
) {
  const { events } = groupRadarEvents(
    rows,
    now.getTime(),
    (row) => row.priority,
    (row) => (row.priority ? row.version : 0),
  );
  const { domainsBySignal, ...taxonomy } = buildRadarTaxonomy(events, topics, now);
  // The public view binds content and relations to an immutable version. Include
  // the whole catalog: withdrawing another event can also withdraw a person's profile.
  const stamp = createHash('sha256').update(JSON.stringify(topics));
  for (const row of rows) stamp.update(JSON.stringify([row.id, row.version, row.priority]));
  for (const event of events)
    stamp.update(JSON.stringify(event.members.map((member) => member.id)));
  const model: RadarExplorerData = {
    publicRevision: stamp.digest('hex'),
    ...taxonomy,
    totalCount: events.length,
    resources: [],
    signalIndex: events.map(({ representative, reportSources }) => ({
      id: representative.id,
      title: representative.title,
      summary: representative.summary,
      occurredAt: representative.occurred_at,
      domainIds: domainsBySignal.get(representative.id) ?? [],
      reportSources,
    })),
  };
  return {
    model,
    membersById: new Map(
      events.map((event) => [event.representative.id, event.members.map((member) => member.id)]),
    ),
  };
}
