import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import type { SeedEntity } from '@hzense/content';
import { isExcludedPublicPerson } from '@hzense/ingestion/person-resource-policy';
import {
  editorialBasis,
  type SignalRelations,
  type SignalEntry,
  type PublicSignalPerson,
} from './public-signal-reader-core.ts';
import { publicSignalParticipants, toUnifiedSignal } from './unified-signal-core.ts';
import { createTopicDomainResolver } from './topic-domain.ts';

export const signalPageSize = 12;
export type ExplorationParams = Record<string, string | string[] | undefined>;
export interface ExplorationTopic {
  id: string;
  name: string;
  parentId: string | null;
}
export interface SignalFilters {
  archive: boolean;
  q: string;
  keyword: string;
  from: string;
  to: string;
  domain: string;
  topic: string;
  person: string;
  organization: string;
  view: 'list' | 'timeline' | 'domain';
  cursor: string;
  invalid: boolean;
}

/** Eligibility is granted by the public readers, never inferred from Seed status. */
export function isCurrentSignal(
  entry: Pick<SignalRelations, 'public_version' | 'publication_basis'>,
): boolean {
  return editorialBasis(entry) || entry.public_version !== undefined;
}

function first(params: ExplorationParams, key: string): string {
  const value = params[key];
  return (Array.isArray(value) ? value[0] : value)?.trim() ?? '';
}
function validDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function parseSignalFilters(params: ExplorationParams): SignalFilters {
  const from = first(params, 'from');
  const to = first(params, 'to');
  const view = first(params, 'view');
  const filters: SignalFilters = {
    archive: first(params, 'archive') === '1',
    q: first(params, 'q').slice(0, 120),
    keyword: first(params, 'keyword').slice(0, 120),
    from,
    to,
    domain: first(params, 'domain').slice(0, 200),
    topic: first(params, 'topic').slice(0, 200),
    person: first(params, 'person').slice(0, 200),
    organization: first(params, 'organization').slice(0, 200),
    view: view === 'timeline' || view === 'domain' ? view : 'list',
    cursor: first(params, 'cursor').slice(0, 4000),
    invalid: Boolean(
      (from && !validDate(from)) || (to && !validDate(to)) || (from && to && from > to),
    ),
  };
  return filters;
}

export function signalDomainIds(entry: SignalEntry, topics: readonly ExplorationTopic[]): string[] {
  return createTopicDomainResolver(topics)(entry.topics);
}

function normalized(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase('zh-CN');
}

/** A name filter is not an entity ID and cannot be used as a resource URL. */
export function signalNameFilterKey(name: string): string {
  return `name:${createHash('sha256').update(normalized(name).trim()).digest('hex')}`;
}

export function nameOnlySignalFilters(
  signals: readonly SignalEntry[],
  kind: 'person' | 'organization',
): { id: string; name: string }[] {
  const names = new Map<string, string>();
  for (const signal of signals) {
    const unified = toUnifiedSignal(signal);
    const rows = kind === 'person' ? unified.people : unified.organizations;
    for (const row of rows) {
      if (row.id !== null) continue;
      const key = signalNameFilterKey(row.name);
      if (!names.has(key)) names.set(key, row.name);
    }
  }
  return [...names].map(([id, name]) => ({ id, name }));
}

function filterKey(filters: SignalFilters): string {
  return JSON.stringify([
    filters.archive,
    filters.q,
    filters.keyword,
    filters.from,
    filters.to,
    filters.domain,
    filters.topic,
    filters.person,
    filters.organization,
  ]);
}

export function selectSignals(
  signals: readonly SignalEntry[],
  filters: SignalFilters,
  topics: readonly ExplorationTopic[],
  seedEntities: readonly SeedEntity[] = [],
) {
  const entities = new Map(
    seedEntities
      .filter((entity) => entity.type !== 'person' || !isExcludedPublicPerson(entity))
      .map((entity) => [entity.id, entity]),
  );
  const topicNames = new Map(topics.map((topic) => [topic.id, topic.name]));
  const resolveDomains = filters.domain ? createTopicDomainResolver(topics) : undefined;
  const scope = signals.filter((entry) =>
    filters.archive ? !isCurrentSignal(entry) : isCurrentSignal(entry),
  );
  const matched = filters.invalid
    ? []
    : scope
        .filter((entry) => {
          const day = entry.occurred_at.slice(0, 10);
          if ((filters.from && day < filters.from) || (filters.to && day > filters.to))
            return false;
          if (resolveDomains && !resolveDomains(entry.topics).includes(filters.domain))
            return false;
          if (filters.topic && !entry.topics.includes(filters.topic)) return false;
          const unified = toUnifiedSignal(entry);
          const people =
            isCurrentSignal(entry) && entry.public_people !== undefined
              ? unified.people
              : entry.entities
                  .filter((id) => entities.get(id)?.type === 'person')
                  .map((id) => ({ id, name: entities.get(id)?.name ?? id, eventRole: '' }));
          const organizations =
            isCurrentSignal(entry) && entry.public_organizations !== undefined
              ? unified.organizations
              : entry.entities
                  .filter((id) => ['company', 'institution'].includes(entities.get(id)?.type ?? ''))
                  .map((id) => ({ id, name: entities.get(id)?.name ?? id, eventRole: '' }));
          if (
            filters.person &&
            !people.some((person) =>
              filters.person.startsWith('name:')
                ? person.id === null && signalNameFilterKey(person.name) === filters.person
                : person.id === filters.person,
            )
          )
            return false;
          if (
            filters.organization &&
            !organizations.some((organization) =>
              filters.organization.startsWith('name:')
                ? organization.id === null &&
                  signalNameFilterKey(organization.name) === filters.organization
                : organization.id === filters.organization,
            )
          )
            return false;
          const text = normalized(
            [
              entry.title,
              entry.summary,
              entry.analysis ?? '',
              ...unified.people.map((person) => person.name),
              ...(entry.public_organizations ?? []).map((organization) => organization.name),
              ...entry.topics.map((id) => topicNames.get(id) ?? id),
              ...entry.entities.map((id) => entities.get(id)?.name ?? ''),
            ].join(' '),
          );
          return [filters.q, filters.keyword].every((value) =>
            normalized(value)
              .split(/\s+/)
              .filter(Boolean)
              .every((term) => text.includes(term)),
          );
        })
        .sort(
          (left, right) =>
            right.occurred_at.localeCompare(left.occurred_at) || left.id.localeCompare(right.id),
        );
  let remaining = matched;
  let invalidCursor = false;
  if (filters.cursor) {
    try {
      const cursor = JSON.parse(Buffer.from(filters.cursor, 'base64url').toString('utf8'));
      if (
        cursor.key !== filterKey(filters) ||
        typeof cursor.date !== 'string' ||
        typeof cursor.id !== 'string'
      )
        throw new Error('Invalid cursor');
      // Keyset pagination still works when the previous anchor was withdrawn.
      remaining = matched.filter(
        (entry) =>
          entry.occurred_at < cursor.date ||
          (entry.occurred_at === cursor.date && entry.id > cursor.id),
      );
    } catch {
      invalidCursor = true;
      remaining = [];
    }
  }
  const entries = remaining.slice(0, signalPageSize);
  const last = entries.at(-1);
  const nextCursor =
    remaining.length > signalPageSize && last
      ? Buffer.from(
          JSON.stringify({ key: filterKey(filters), date: last.occurred_at, id: last.id }),
        ).toString('base64url')
      : undefined;
  return {
    entries,
    total: matched.length,
    scopeCount: scope.length,
    nextCursor,
    invalidCursor,
    matched,
  };
}

export function signalFilterHref(
  filters: SignalFilters,
  changes: Record<string, string | undefined> = {},
): string {
  const params = new URLSearchParams();
  for (const key of [
    'q',
    'keyword',
    'from',
    'to',
    'domain',
    'topic',
    'person',
    'organization',
    'view',
    'cursor',
  ] as const) {
    if (filters[key] && !(key === 'view' && filters[key] === 'list')) params.set(key, filters[key]);
  }
  if (filters.archive) params.set('archive', '1');
  for (const [key, value] of Object.entries(changes)) {
    if (value) params.set(key, value);
    else params.delete(key);
  }
  return `/signals${params.size ? `?${params.toString()}` : ''}`;
}

export interface PublicEntitySummary<T extends SignalRelations = SignalEntry> {
  id: string;
  name: string;
  type: SeedEntity['type'];
  signals: T[];
  recentCount: number;
  latestAt?: string;
  relatedPeople: PublicSignalPerson[];
  relatedOrganizations: PublicSignalPerson[];
  profile?: { introduction: string; sourceUrl: string; sourceUrls: string[] };
}

export const recentResourceWindowMs = 30 * 86_400_000;

/** Shared event references are co-occurrence, not evidence of employment. */
export function buildPublicEntityDirectory<T extends SignalRelations>(
  signals: readonly T[],
  seedEntities: readonly SeedEntity[] = [],
  now = new Date(),
  { includeCooccurrences = true } = {},
): PublicEntitySummary<T>[] {
  const directory = new Map<string, PublicEntitySummary<T>>();
  // A historical registry may omit a person's office. Do not restore an identity
  // that a current/legacy Signal explicitly classifies outside the person scope.
  const excludedPersonIds = new Set(
    signals.flatMap((signal) =>
      (signal.public_people ?? [])
        .filter((person) => isExcludedPublicPerson(person))
        .map((person) => person.id),
    ),
  );
  const add = (id: string, name: string, type: SeedEntity['type']) => {
    if (type === 'person' && (excludedPersonIds.has(id) || isExcludedPublicPerson({ id, name })))
      return;
    if (!directory.has(id))
      directory.set(id, {
        id,
        name,
        type,
        signals: [],
        recentCount: 0,
        relatedPeople: [],
        relatedOrganizations: [],
      });
    return directory.get(id)!;
  };
  // Public names win over historical registry names; identity is ID, never display name.
  const sorted = [...signals].sort(
    (a, b) => b.occurred_at.localeCompare(a.occurred_at) || a.id.localeCompare(b.id),
  );
  // Profile versions come only from current published revisions. Prefer the most
  // recently published supplied introduction; withdrawing it reveals the prior
  // still-public version and never exposes an unpublished draft.
  for (const signal of [...signals]
    .filter(isCurrentSignal)
    .sort((a, b) => b.captured_at.localeCompare(a.captured_at) || a.id.localeCompare(b.id))) {
    for (const resource of signal.public_resources ?? []) {
      const entity = add(resource.id, resource.name, resource.type);
      if (entity && !entity.profile && resource.introduction && resource.source_urls[0]) {
        entity.profile = {
          introduction: resource.introduction,
          sourceUrl: resource.source_urls[0],
          sourceUrls: resource.source_urls,
        };
      }
    }
  }
  for (const signal of sorted) {
    const unified = publicSignalParticipants(signal);
    for (const person of unified.people)
      if (person.id !== null) add(person.id, person.name, 'person');
    for (const organization of unified.organizations)
      if (organization.id !== null) add(organization.id, organization.name, 'institution');
  }
  for (const entity of seedEntities) {
    if (entity.status !== 'active') continue;
    if (
      entity.type === 'person' &&
      (excludedPersonIds.has(entity.id) || isExcludedPublicPerson(entity))
    ) {
      directory.delete(entity.id);
      continue;
    }
    const existing = directory.get(entity.id);
    if (existing) {
      // Public signals supply the current display name; the registry knows whether
      // an organization is a company, institution, or another concrete type.
      existing.type = entity.type;
    } else {
      add(entity.id, entity.name, entity.type);
    }
  }
  const cutoff = now.getTime() - recentResourceWindowMs;
  const linkedSignals = new Map<string, Set<string>>();
  for (const signal of sorted) {
    const participants = publicSignalParticipants(signal);
    const ids = new Set(
      isCurrentSignal(signal)
        ? [...participants.people, ...participants.organizations]
            .map((entry) => entry.id)
            .filter((id): id is string => id !== null)
        : signal.entities,
    );
    for (const id of ids) {
      const entity = directory.get(id);
      if (!entity) continue;
      const linked = linkedSignals.get(id) ?? new Set();
      if (linked.has(signal.id)) continue;
      linked.add(signal.id);
      linkedSignals.set(id, linked);
      entity.signals.push(signal);
      entity.latestAt ??= signal.occurred_at;
      const time = new Date(signal.occurred_at).getTime();
      if (time >= cutoff && time <= now.getTime()) entity.recentCount += 1;
      if (!includeCooccurrences) continue;
      for (const person of participants.people) {
        if (
          person.id !== null &&
          !isExcludedPublicPerson(person) &&
          !excludedPersonIds.has(person.id) &&
          person.id !== id &&
          !entity.relatedPeople.some((item) => item.id === person.id)
        )
          entity.relatedPeople.push({
            id: person.id,
            name: person.name,
            event_role: person.eventRole,
          });
      }
      for (const organization of participants.organizations) {
        if (
          organization.id !== null &&
          organization.id !== id &&
          !entity.relatedOrganizations.some((item) => item.id === organization.id)
        )
          entity.relatedOrganizations.push({
            id: organization.id,
            name: organization.name,
            event_role: organization.eventRole,
          });
      }
    }
  }
  return [...directory.values()].sort(
    (a, b) =>
      b.recentCount - a.recentCount ||
      (b.latestAt ?? '').localeCompare(a.latestAt ?? '') ||
      a.id.localeCompare(b.id),
  );
}
