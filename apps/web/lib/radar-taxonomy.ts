import type { ExplorationTopic } from './public-exploration-core.ts';
import type {
  RadarDomainObservation,
  RadarSubtopicObservation,
  RadarCategoryObservation,
} from './signal-radar-model.ts';
import { createTopicDomainResolver } from './topic-domain.ts';

const day = 86_400_000;
const recentDays = 30;
const compareId = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);
const monthKey = (timestamp: number) => new Date(timestamp).toISOString().slice(0, 7);

export function buildRadarTaxonomy(
  events: readonly {
    representative: { id: string; occurred_at: string };
    topicIds: readonly string[];
  }[],
  topics: readonly ExplorationTopic[],
  now: Date,
) {
  const asOf = now.getTime();
  if (!Number.isFinite(asOf)) throw new Error('Invalid radar cutoff');
  const recentStart = asOf - recentDays * day;
  const previousStart = recentStart - recentDays * day;
  const months = Array.from({ length: 6 }, (_, index) => {
    const at = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (5 - index), 1);
    const date = new Date(at);
    return {
      key: monthKey(at),
      label: `${date.getUTCFullYear()}/${String(date.getUTCMonth() + 1).padStart(2, '0')}`,
    };
  });
  const monthIndex = new Map(months.map((month, index) => [month.key, index]));

  const domains: RadarDomainObservation[] = topics
    .filter((topic) => topic.parentId === null)
    .map((topic) => ({
      id: topic.id,
      name: topic.name,
      totalCount: 0,
      recentCount: 0,
      previousCount: 0,
      monthlyCounts: months.map(() => 0),
      latestAt: null,
      signalIds: [],
    }));
  const domainMap = new Map(domains.map((domain) => [domain.id, domain]));
  const resolveDomains = createTopicDomainResolver(topics);
  const topicMap = new Map(topics.map((topic) => [topic.id, topic]));
  // Keep the full taxonomy path: an event tagged at depth three contributes
  // once to each ancestor category, but never twice through sibling tags.
  const topicPaths = new Map<string, ExplorationTopic[]>();
  for (const topic of topics) {
    const path: ExplorationTopic[] = [];
    const visited = new Set<string>();
    let current: ExplorationTopic | undefined = topic;
    while (current && !visited.has(current.id)) {
      path.push(current);
      visited.add(current.id);
      if (current.parentId === null) break;
      current = topicMap.get(current.parentId);
    }
    if (current?.parentId === null && domainMap.has(current.id)) {
      topicPaths.set(topic.id, path.reverse());
    }
  }
  const categories: RadarCategoryObservation[] = topics.flatMap((topic) => {
    const path = topicPaths.get(topic.id);
    return topic.parentId && path && path.length > 1
      ? [
          {
            id: topic.id,
            name: topic.name,
            parentId: topic.parentId,
            domainId: path[0]!.id,
            depth: path.length - 1,
            totalCount: 0,
            recentCount: 0,
            signalIds: [],
          },
        ]
      : [];
  });
  const categoryMap = new Map(categories.map((category) => [category.id, category]));
  const subtopics: RadarSubtopicObservation[] = topics.flatMap((topic) => {
    const domain = topic.parentId ? domainMap.get(topic.parentId) : undefined;
    return domain
      ? [
          {
            id: topic.id,
            name: topic.name,
            domainId: domain.id,
            domainName: domain.name,
            totalCount: 0,
            recentCount: 0,
            signalIds: [],
          },
        ]
      : [];
  });
  const subtopicMap = new Map(subtopics.map((topic) => [topic.id, topic]));
  const domainsBySignal = new Map<string, string[]>();
  let unmappedCount = 0;
  let recentCount = 0;
  let previousCount = 0;
  let earliestAt: string | null = null;
  let latestAt: string | null = null;
  for (const { representative: entry, topicIds: eventTopics } of events) {
    const occurred = Date.parse(entry.occurred_at);
    const occurredAt = new Date(occurred).toISOString();
    if (earliestAt === null || occurredAt < earliestAt) earliestAt = occurredAt;
    if (latestAt === null || occurredAt > latestAt) latestAt = occurredAt;
    const ids = resolveDomains(eventTopics);
    domainsBySignal.set(entry.id, ids);
    const categoryIds = new Set<string>();
    for (const id of eventTopics) {
      for (const topic of topicPaths.get(id)?.slice(1) ?? []) categoryIds.add(topic.id);
    }
    for (const id of categoryIds) {
      const category = categoryMap.get(id);
      if (category) {
        category.totalCount++;
        if (occurred >= recentStart) category.recentCount++;
        category.signalIds.push(entry.id);
      }
      const subtopic = subtopicMap.get(id);
      if (!subtopic) continue;
      subtopic.totalCount++;
      if (occurred >= recentStart) subtopic.recentCount++;
      subtopic.signalIds.push(entry.id);
    }
    if (!ids.length) unmappedCount++;
    if (occurred >= recentStart) recentCount++;
    else if (occurred >= previousStart) previousCount++;
    const index = monthIndex.get(monthKey(occurred));
    for (const id of ids) {
      const domain = domainMap.get(id);
      if (!domain) continue;
      domain.totalCount++;
      domain.signalIds.push(entry.id);
      if (occurred >= recentStart) domain.recentCount++;
      else if (occurred >= previousStart) domain.previousCount++;
      if (index !== undefined) domain.monthlyCounts[index] = (domain.monthlyCounts[index] ?? 0) + 1;
      if (domain.latestAt === null || occurredAt > domain.latestAt) domain.latestAt = occurredAt;
    }
  }
  // The taxonomy defines possible directions; the public radar only shows
  // directions actually represented by an eligible Signal. Older events still
  // count, even when the trailing 30-day window is quiet.
  const observedDomains = domains.filter((domain) => domain.totalCount > 0);
  const observedSubtopics = subtopics.filter((subtopic) => subtopic.totalCount > 0);
  const observedCategories = categories.filter((category) => category.totalCount > 0);
  const focusDomains = [...observedDomains].sort(
    (left, right) =>
      right.recentCount - left.recentCount ||
      right.totalCount - left.totalCount ||
      compareId(left.id, right.id),
  );
  observedSubtopics.sort(
    (left, right) =>
      right.totalCount - left.totalCount ||
      right.recentCount - left.recentCount ||
      compareId(left.id, right.id),
  );
  observedCategories.sort(
    (left, right) =>
      compareId(left.domainId, right.domainId) ||
      left.depth - right.depth ||
      right.recentCount - left.recentCount ||
      right.totalCount - left.totalCount ||
      compareId(left.id, right.id),
  );
  return {
    asOf: now.toISOString(),
    recentStart: new Date(recentStart).toISOString(),
    previousStart: new Date(previousStart).toISOString(),
    months,
    recentCount,
    previousCount,
    earliestAt,
    latestAt,
    observedDomainCount: observedDomains.length,
    domains: observedDomains,
    focusDomains,
    subtopics: observedSubtopics,
    categories: observedCategories,
    unmappedCount,
    domainsBySignal,
  };
}
