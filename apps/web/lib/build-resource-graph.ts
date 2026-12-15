import type { SeedRelation } from '@hzense/content';
import type { ExplorationTopic, PublicEntitySummary } from './public-exploration-core.ts';
import type { SignalRelations } from './public-signal-reader-core.ts';
import { radarTopicLabel } from './radar-topic-labels.ts';
import {
  formatRelationType,
  resourceHref,
  resourceIntroduction,
  resourceMedia,
} from './resource-presentation.ts';
import { createTopicDomainResolver } from './topic-domain.ts';
import type {
  ResourceGraph,
  ResourceGraphResource,
  ResourceGraphSignal,
} from './resource-graph.ts';

/** Reuse the directory's identity decisions, including its legacy and current-public rules. */
export function buildResourceGraph(
  entities: readonly PublicEntitySummary<SignalRelations & { title?: string }>[],
  topics: readonly ExplorationTopic[],
  registeredRelations: readonly SeedRelation[] = [],
): ResourceGraph {
  const resources: ResourceGraphResource[] = [];
  const signals = new Map<string, { eventTime: number; entry: ResourceGraphSignal }>();
  const domainCounts = new Map<string, number>();
  const resolveDomains = createTopicDomainResolver(topics);

  for (const entity of entities) {
    if (entity.type !== 'company' && entity.type !== 'institution' && entity.type !== 'person')
      continue;

    // Keep signal memberships once, even when many resources share the same signal.
    const seen = new Set<string>();
    for (const signal of entity.signals) {
      if (seen.has(signal.id)) continue;
      seen.add(signal.id);
      let entry = signals.get(signal.id)?.entry;
      if (!entry) {
        const domainIds = resolveDomains(signal.topics);
        for (const id of domainIds) domainCounts.set(id, (domainCounts.get(id) ?? 0) + 1);
        entry = {
          id: signal.id,
          date: signal.occurred_at.slice(0, 10),
          ...(signal.title ? { title: signal.title } : {}),
          resourceIds: [],
          domainIds,
        };
        // Keep sub-day ordering without sending another timestamp to the browser.
        signals.set(signal.id, { eventTime: Date.parse(signal.occurred_at), entry });
      }
      entry.resourceIds.push(entity.id);
    }

    const media = resourceMedia(entity.id);
    resources.push({
      id: entity.id,
      name: entity.name,
      type: entity.type,
      href: resourceHref(entity),
      introduction: resourceIntroduction(entity),
      ...(media ? { media } : {}),
      recentCount: entity.recentCount,
      signalCount: seen.size,
    });
  }

  const domains = topics
    .filter((topic) => domainCounts.has(topic.id))
    .map((topic) => ({
      id: topic.id,
      name: radarTopicLabel(topic.id, topic.name),
      signalCount: domainCounts.get(topic.id)!,
    }))
    .sort((a, b) => b.signalCount - a.signalCount || a.id.localeCompare(b.id));
  const visible = new Set(resources.map((resource) => resource.id));
  const relations = registeredRelations
    .filter(({ source, target }) => source !== target && visible.has(source) && visible.has(target))
    .map(({ id, source, target, relation_type }) => ({
      id,
      source,
      target,
      label: formatRelationType(relation_type),
    }));
  return {
    resources,
    domains,
    relations,
    signals: [...signals.values()]
      .sort((a, b) => b.eventTime - a.eventTime || a.entry.id.localeCompare(b.entry.id))
      .map(({ entry }) => entry),
  };
}
