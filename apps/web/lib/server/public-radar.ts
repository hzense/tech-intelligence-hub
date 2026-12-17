import 'server-only';
import process from 'node:process';
import { getPublicExploration } from '../public-exploration-runtime';
import { buildPublicEntityDirectory } from '../public-exploration-core';
import { projectEditorialEntityLinks } from '../editorial-entity-links';
import { buildRadarResources, buildSignalRadar } from '../signal-radar-model';
import { buildRadarHotspots } from '../radar-hotspots';
import { radarSelectionRevision, type RadarCursor, type RadarScope } from '../radar-public-view';
import { buildRadarOverview } from '../radar-overview';
import { filterRadarWindow, type RadarTimeRange, type RadarExplorerData } from '../radar-window';
import { getResourceEntries, getSourceRegistryAndTaxonomy } from '../seed-runtime';
import { unifiedSignalEnabled } from '../unified-signal-mode';
import { withUnifiedRadarSnapshot } from './unified-signals';

export async function getPublicRadarModel(
  now: Date,
  range: RadarTimeRange,
  topic: string | null = null,
  after?: RadarCursor | null,
  scope: RadarScope = {},
): Promise<RadarExplorerData> {
  if (!unifiedSignalEnabled(process.env)) {
    const data = await getPublicExploration();
    return buildSignalRadar(data.signals, data.taxonomy.topics, {
      now,
      entities: topic ? data.entities : [],
    });
  }
  const { taxonomy } = await getSourceRegistryAndTaxonomy();
  return withUnifiedRadarSnapshot(async (reader) => {
    const { model, membersById } = buildRadarOverview(
      await reader.radarObservations(),
      taxonomy.topics,
      now,
    );
    if (!topic || (after && after.revision === radarSelectionRevision(model, range, topic, scope)))
      return model;
    const hotspot = buildRadarHotspots(model, filterRadarWindow(model, range), topic)[0];
    if (!hotspot) return model;
    const catalog = await getResourceEntries();
    // Preserve name-only identity resolution and profile choices across the public catalog.
    const relations = projectEditorialEntityLinks(await reader.resourceRelations(), catalog);
    const entities = buildPublicEntityDirectory(relations, catalog, now, {
      includeCooccurrences: false,
    });
    const byId = new Map(relations.map((row) => [row.id, row]));
    const resources = buildRadarResources(
      model.signalIndex,
      (id) => {
        const memberIds = membersById.get(id);
        if (!memberIds) throw new Error('Incomplete public radar snapshot');
        return memberIds.map((memberId) => {
          const relation = byId.get(memberId);
          if (!relation) throw new Error('Incomplete public radar snapshot');
          return relation;
        });
      },
      entities,
      model.recentStart,
    );
    return { ...model, resources };
  });
}
