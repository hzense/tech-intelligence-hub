import 'server-only';
import process from 'node:process';
import { cache } from 'react';
import { getInsightEntries } from '../content-runtime.ts';
import { getPublicExploration } from '../public-exploration-runtime.ts';
import { getPublicResourceIndex, getUnifiedResourceCatalog } from '../public-list-runtime.ts';
import { PublicSignalReaderError } from '../public-signal-reader-core.ts';
import { relatedResourceReports } from '../resource-presentation.ts';
import { getSourceRegistryAndTaxonomy } from '../seed-runtime.ts';
import { unifiedSignalEnabled } from '../unified-signal-mode.ts';
import { getRelatedPublishedTopicInsights } from './automation-insights.ts';
import { visibleTopicInsights } from './topic-insights.ts';
import { withUnifiedPublicSnapshot } from './unified-signals.ts';

async function unifiedDetail(id: string) {
  const catalog = await getUnifiedResourceCatalog();
  return withUnifiedPublicSnapshot(async (reader) => {
    const index = await getPublicResourceIndex(reader, catalog);
    const entry = index.byId.get(id);
    if (!entry) return null;
    const ids = entry.signals.map((signal) => signal.id);
    // Reports have independent visibility and may use evidence from other entities.
    const reports = await getRelatedPublishedTopicInsights(ids);
    const wanted = new Set(ids);
    for (const { result } of reports) {
      const inputs = (result as { inputs?: unknown } | null)?.inputs;
      if (!Array.isArray(inputs) || inputs.length > 100) continue;
      for (const input of inputs) {
        if (typeof input?.id === 'string' && index.relationsById.has(input.id))
          wanted.add(input.id);
      }
    }
    const current = await reader.byIds(wanted);
    const signals = ids.map((signalId) => {
      const signal = current.get(signalId);
      if (!signal) throw new PublicSignalReaderError();
      return index.project(signal);
    });
    // Validate report digests with original, unprojected participants.
    return { entity: { ...entry, signals }, evidence: [...current.values()], reports };
  });
}

async function legacyDetail(id: string) {
  const data = await getPublicExploration();
  const entity = data.entities.find((entry) => entry.id === id);
  return entity ? { entity, evidence: data.signals, reports: undefined } : null;
}

export const getPublicResourceDetail = cache(async function getPublicResourceDetail(id: string) {
  const data = await (unifiedSignalEnabled(process.env) ? unifiedDetail(id) : legacyDetail(id));
  if (!data) return null;
  const [topicReports, fileReports, { taxonomy }] = await Promise.all([
    visibleTopicInsights(data.evidence, data.reports),
    getInsightEntries(),
    getSourceRegistryAndTaxonomy(),
  ]);
  return {
    entity: data.entity,
    topicNames: new Map(taxonomy.topics.map((topic) => [topic.id, topic.name])),
    reports: relatedResourceReports(data.entity, topicReports, fileReports),
  };
});
