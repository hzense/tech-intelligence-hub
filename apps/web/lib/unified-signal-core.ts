import {
  editorialBasis,
  isEditorialSignal,
  type SignalRelations,
  type SignalEntry,
} from './public-signal-reader-core.ts';
import { isExcludedPublicPerson } from '@hzense/ingestion/person-resource-policy';
import type { SignalEventType } from '@hzense/ingestion/signal-types';
import { resolveSignalEventType } from './signal-event-type.ts';

/** The public contract is independent of the historical storage path. */
export interface UnifiedSignal {
  id: string;
  title: string;
  summary: string;
  /** Event category; absent when the publication path did not classify it. */
  type: SignalEventType | null;
  occurredAt: string;
  dateBasis?: 'source_published';
  capturedAt: string;
  publication: {
    basis: 'legacy_seed' | 'source_evidence' | 'manual_confirmation' | 'automatic_checks';
    state: 'archive' | 'published';
    version: number | null;
    revision: number | null;
  };
  assessment: {
    importance: number;
    /** Credibility of the reported news; not a forecast probability. */
    confidence: number;
    novelty: number;
  } | null;
  people: { id: string | null; name: string; eventRole: string }[];
  organizations: { id: string | null; name: string; eventRole: string }[];
  /** Preserve historical non-participant entity references; never recast them as people. */
  relatedEntities: { id: string; name: string; type: string }[];
  topics: { id: string; title: string }[];
  sources: { id: string; name: string; url: string }[];
}

export function signalPublication(entry: SignalEntry): UnifiedSignal['publication'] {
  const editorial = isEditorialSignal(entry);
  const current = editorial || entry.public_version !== undefined;
  return {
    basis: editorial ? entry.publication_basis : current ? 'source_evidence' : 'legacy_seed',
    state: current ? 'published' : 'archive',
    version: entry.public_version ?? null,
    revision: entry.publication_revision ?? null,
  };
}

export function publicSignalParticipants(
  entry: Pick<SignalRelations, 'publication_basis' | 'public_people' | 'public_organizations'>,
) {
  const editorial = editorialBasis(entry);
  const participants = (rows: NonNullable<SignalEntry['public_people']>) =>
    rows.map((row) => ({
      // Positional editorial IDs are display-only. Only an explicit catalog
      // match may turn a published name into a link to an existing identity.
      id: editorial ? (row.canonical_entity_id ?? null) : row.id,
      name: row.name,
      eventRole: row.event_role,
    }));
  return {
    people: participants(
      (entry.public_people ?? []).filter((person) => !isExcludedPublicPerson(person)),
    ),
    organizations: participants(entry.public_organizations ?? []),
  };
}

export function toUnifiedSignal(entry: SignalEntry): UnifiedSignal {
  const publication = signalPublication(entry);
  const assessment = isEditorialSignal(entry)
    ? null
    : {
        importance: entry.importance,
        confidence: entry.confidence,
        novelty: entry.novelty,
      };
  return {
    id: entry.id,
    title: entry.title,
    summary: entry.summary,
    // Historical domain-based types remain in storage, not in the event taxonomy.
    type: resolveSignalEventType(entry),
    occurredAt: entry.occurred_at,
    ...(entry.date_basis === undefined ? {} : { dateBasis: entry.date_basis }),
    capturedAt: entry.captured_at,
    publication,
    assessment,
    ...publicSignalParticipants(entry),
    relatedEntities:
      publication.basis === 'legacy_seed' ? (entry.legacy_related_entities ?? []) : [],
    topics: entry.public_topics ?? entry.topics.map((id) => ({ id, title: id })),
    sources:
      entry.public_sources ??
      (entry.source_url
        ? [{ id: entry.source_id, name: entry.source_id, url: entry.source_url }]
        : []),
  };
}
