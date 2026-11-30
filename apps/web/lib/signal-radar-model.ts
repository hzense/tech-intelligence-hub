import {
  editorialBasis,
  type SignalEntry,
  type SignalRelations,
} from './public-signal-reader-core.ts';
import type { ExplorationTopic, PublicEntitySummary } from './public-exploration-core.ts';
import { buildRadarTaxonomy } from './radar-taxonomy.ts';
import {
  publicSignalParticipants,
  signalPublication,
  toUnifiedSignal,
} from './unified-signal-core.ts';
import { groupRadarEvents, type RadarReportSource } from './radar-evidence.ts';
import { resourceMedia, resourceProfile, type ResourceMedia } from './resource-presentation.ts';

export const radarRankingVersion = 'radar-events-and-sources-v3';
export const radarTrendVersion = 'radar-monthly-events-v3';

const compareId = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);
const version = (entry: SignalEntry) => entry.publication_revision ?? entry.public_version ?? 0;
const publicationPriority = (entry: SignalEntry) =>
  signalPublication(entry).state === 'published' ? 1 : 0;

export interface RadarSignal {
  signal: SignalEntry;
  domainIds: string[];
  importance: number | null;
}

export interface RadarDomainObservation {
  id: string;
  name: string;
  totalCount: number;
  recentCount: number;
  previousCount: number;
  monthlyCounts: number[];
  latestAt: string | null;
  signalIds: string[];
}

export interface RadarSubtopicObservation {
  id: string;
  name: string;
  domainId: string;
  domainName: string;
  totalCount: number;
  recentCount: number;
  signalIds: string[];
}

export interface RadarCategoryObservation {
  id: string;
  name: string;
  parentId: string;
  domainId: string;
  depth: number;
  totalCount: number;
  recentCount: number;
  signalIds: string[];
}

export interface RadarResourceObservation {
  id: string;
  name: string;
  type: 'person' | 'company' | 'institution';
  /** Distinct events in the trailing 30 days, not a composite industry score. */
  recentCount: number;
  totalCount: number;
  signalIds: string[];
  /** Public, sourced profile/media only; presence does not establish technical leadership. */
  summary?: string;
  profileSourceUrl?: string;
  media?: ResourceMedia;
}

export interface RadarSignalIndexEntry {
  id: string;
  title: string;
  summary: string;
  occurredAt: string;
  domainIds: string[];
  reportSources?: RadarReportSource[];
  /** Excerpt of an existing public Signal analysis, never private provider reasoning. */
  analysis?: string;
  analysisTruncated?: boolean;
}

function publicAnalysisExcerpt(value: string | undefined) {
  const analysis = value?.trim();
  if (!analysis || /<\/?(?:think|analysis|reasoning)\b/i.test(analysis)) return {};
  const characters = [...analysis];
  return {
    analysis: characters.slice(0, 1000).join(''),
    ...(characters.length > 1000 ? { analysisTruncated: true } : {}),
  };
}

/** Associate resources once per observed event, including historical members of each group. */
export function buildRadarResources(
  index: readonly Pick<RadarSignalIndexEntry, 'id' | 'occurredAt'>[],
  membersFor: (eventId: string) => readonly SignalRelations[],
  entities: readonly Pick<PublicEntitySummary, 'id' | 'name' | 'type' | 'profile'>[],
  start: string,
): RadarResourceObservation[] {
  const recentStart = Date.parse(start);
  const resources: RadarResourceObservation[] = entities.flatMap((entity) => {
    if (entity.type !== 'person' && entity.type !== 'company' && entity.type !== 'institution')
      return [];
    const profile = resourceProfile(entity);
    const media = resourceMedia(entity.id);
    return [
      {
        id: entity.id,
        name: entity.name,
        type: entity.type,
        totalCount: 0,
        recentCount: 0,
        signalIds: [],
        ...(profile ? { summary: profile.introduction, profileSourceUrl: profile.sourceUrl } : {}),
        ...(media ? { media } : {}),
      },
    ];
  });
  const resourceMap = new Map(resources.map((resource) => [resource.id, resource]));
  for (const event of index) {
    const occurred = Date.parse(event.occurredAt);
    const resourceIds = new Set(
      membersFor(event.id).flatMap((member) => {
        if (!editorialBasis(member) && member.public_version === undefined) return member.entities;
        const { people, organizations } = publicSignalParticipants(member);
        return [...people, ...organizations].map((participant) => participant.id);
      }),
    );
    for (const id of resourceIds) {
      if (id === null) continue;
      const resource = resourceMap.get(id);
      if (!resource) continue;
      resource.totalCount++;
      if (occurred >= recentStart) resource.recentCount++;
      resource.signalIds.push(event.id);
    }
  }
  return resources
    .filter((resource) => resource.totalCount > 0)
    .sort(
      (left, right) =>
        right.recentCount - left.recentCount ||
        right.totalCount - left.totalCount ||
        compareId(left.id, right.id),
    );
}

/**
 * One projection of every signal supplied by the configured public reader.
 * The reader is responsible for public eligibility; Seed review status is not
 * treated as a publication grant. Counts describe the observed sample only.
 */
export function buildSignalRadar(
  signals: readonly SignalEntry[],
  topics: readonly ExplorationTopic[],
  {
    now = new Date(),
    entities = [],
  }: {
    now?: Date;
    entities?: readonly Pick<PublicEntitySummary, 'id' | 'name' | 'type' | 'profile'>[];
  } = {},
) {
  const asOf = now.getTime();
  if (!Number.isFinite(asOf)) throw new Error('Invalid radar cutoff');
  const { events, exclusions } = groupRadarEvents(signals, asOf, publicationPriority, version);
  const eligible = events.map(({ representative }) => representative);
  const eventById = new Map(events.map((event) => [event.representative.id, event]));

  const { domainsBySignal, ...taxonomy } = buildRadarTaxonomy(events, topics, now);
  const signalIndex: RadarSignalIndexEntry[] = eligible.map((signal) => {
    const { reportSources } = eventById.get(signal.id)!;
    return {
      ...(reportSources.length ? { reportSources } : {}),
      id: signal.id,
      title: signal.title,
      summary: signal.summary,
      occurredAt: signal.occurred_at,
      domainIds: domainsBySignal.get(signal.id) ?? [],
      ...publicAnalysisExcerpt(signal.analysis),
    };
  });

  const observedResources = buildRadarResources(
    signalIndex,
    (id) => eventById.get(id)!.members,
    entities,
    taxonomy.recentStart,
  );
  const topResources = observedResources.slice(0, 5);
  const latestSignals: RadarSignal[] = eligible.slice(0, 10).map((signal) => {
    const importance = toUnifiedSignal(signal).assessment?.importance;
    return {
      signal,
      domainIds: domainsBySignal.get(signal.id) ?? [],
      importance:
        typeof importance === 'number' &&
        Number.isInteger(importance) &&
        importance >= 1 &&
        importance <= 5
          ? importance
          : null,
    };
  });
  return {
    ...taxonomy,
    rankingVersion: radarRankingVersion,
    trendVersion: radarTrendVersion,
    totalCount: eligible.length,
    topResources,
    resources: observedResources,
    signalIndex,
    latestSignals,
    exclusions,
  };
}

export type SignalRadarModel = ReturnType<typeof buildSignalRadar>;
