import type { RadarObservation } from './radar-overview.ts';
import {
  compareSignalKeys,
  signalStreamPage,
  signalStreamPageSize,
  type SignalStreamAnchor,
} from './public-list-pagination.ts';
import {
  assertUnifiedSignalContent,
  assertUnifiedSignalRelations,
  type UnifiedSignalRelations,
  unifiedSignalId,
  assertUnifiedSignalSourceRow,
} from '../../../packages/database/src/unified-signal-contract.mjs';
import type { SourceDirectorySignal } from './source-directory';
import {
  PublicSignalReaderError,
  publicSignalMaximumEntries,
  type SignalEntry,
  type SignalRelations,
  type PublicSignalQueryClient,
} from './public-signal-reader-core.ts';

// Date policy is an additive field of the editorial source record. The unified
// storage envelope remains unchanged; only matching published revisions may
// contribute this public metadata, using the reader's existing view permissions.
const unifiedPublicProjection = `SELECT u.signal_id,u.version,u.origin,u.publication_basis,u.content,u.recorded_at,
e.content->>'dateBasis' AS date_basis
FROM public.unified_public_signals u
LEFT JOIN public.editorial_public_signals e ON u.origin='ai_generation'
AND e.signal_id=u.signal_id AND e.revision=u.version`;
export const unifiedReadBatchSize = 256;
const byIdBatch = 'WHERE u.signal_id COLLATE "C" > $2 ORDER BY u.signal_id COLLATE "C" LIMIT $1';
export const unifiedPublicListQuery = `${unifiedPublicProjection} ${byIdBatch}`;
const signalTime = "((u.content->>'occurred_at')::timestamp AT TIME ZONE 'UTC')";
const unifiedPublicPageQuery = `${unifiedPublicProjection}
WHERE $2::timestamptz IS NULL OR ${signalTime} < $2::timestamptz
  OR (${signalTime} = $2::timestamptz AND u.signal_id COLLATE "C" > $3)
ORDER BY ${signalTime} DESC, u.signal_id COLLATE "C" LIMIT $1`;
const unifiedResourceRelationsQuery = (
  includeTitles: boolean,
) => `SELECT u.signal_id, u.origin, u.publication_basis, u.recorded_at,
  ${includeTitles ? "u.content->>'title' AS title," : ''}
  jsonb_build_object('occurred_at', u.content->'occurred_at', 'captured_at', u.content->'captured_at',
    'people', u.content->'people', 'organizations', u.content->'organizations',
    'topics', u.content->'topics', 'related_entities', u.content->'related_entities') AS relations
FROM public.unified_public_signals u ${byIdBatch}`;
// The JavaScript identity resolver applies Unicode NFKC, trim and case folding.
// SQL can prefilter plain ASCII names exactly; pass non-ASCII or unusual names
// through the same JS resolver to preserve alias and ambiguity semantics.
const unifiedIdentityMatchesQuery = `SELECT u.signal_id, matches.identities
FROM public.unified_public_signals u
CROSS JOIN LATERAL (
  SELECT jsonb_agg(jsonb_build_object('id', item->>'id', 'type', item->>'kind', 'name', item->>'name')) AS identities
  FROM jsonb_array_elements((u.content->'people') || (u.content->'organizations')) AS resource(item)
  WHERE item->>'id' IS NOT NULL AND item->>'kind' IN ('person','company','institution')
    AND ((item->>'name') COLLATE "C" !~ '^[ -~]+$'
      OR lower(trim(item->>'name') COLLATE "C") = ANY($3::text[]))
) matches WHERE matches.identities IS NOT NULL AND u.signal_id COLLATE "C" > $2
ORDER BY u.signal_id COLLATE "C" LIMIT $1`;
export const unifiedPublicByIdQuery = `${unifiedPublicProjection} WHERE u.signal_id = $1 LIMIT 2`;
const unifiedPublicByIdsQuery = `${unifiedPublicProjection} WHERE u.signal_id = ANY($1::text[])`;
// Migration 0007 seals each committed (id, version). Hash the complete, ordered
// visible set, not just its size or latest publication. No content/TOAST read.
const resourceRevisionQuery = `SELECT encode(sha256(convert_to(COALESCE(
  json_agg(json_build_array(u.signal_id, u.version) ORDER BY u.signal_id COLLATE "C")::text,
  '[]'), 'UTF8')), 'hex') AS revision FROM public.unified_public_signals u`;
export const unifiedPublicProbeQuery = `${unifiedPublicProjection} LIMIT 1`;
export const unifiedPublicStatusQuery = 'SELECT ready FROM public.unified_public_status';
const sourceDirectoryFields = `u.signal_id, u.content->>'title' AS title,
  u.content->>'occurred_at' AS occurred_at,
  CASE WHEN jsonb_typeof(u.content->'sources') = 'array' THEN
    ARRAY(SELECT item->>'url' FROM jsonb_array_elements(u.content->'sources') AS src(item))
  END AS source_urls,
  CASE WHEN jsonb_typeof(u.content->'topics') = 'array' THEN
    ARRAY(SELECT item->>'id' FROM jsonb_array_elements(u.content->'topics') AS topic(item))
  END AS topic_ids`;
const unifiedSourceDirectoryQuery = `SELECT ${sourceDirectoryFields} FROM public.unified_public_signals u ${byIdBatch}`;

// Event identity needs the headline, abstract, source URLs and organization names.
// Public profiles, scores and people are read only when opening a specific hotspot.
const radarObservationsQuery = `SELECT ${sourceDirectoryFields}, u.content->>'summary' AS summary,
  u.origin, u.publication_basis, u.version,
  ARRAY(SELECT org->>'name' FROM jsonb_array_elements(u.content->'organizations') org) AS organizations
FROM public.unified_public_signals u ${byIdBatch}`;

function mapRadarObservations(rows: unknown[]): RadarObservation[] {
  return rows.map((value) => {
    const { summary, origin, publication_basis, version, organizations, ...source } =
      value as Record<string, unknown>;
    const row = assertUnifiedSignalSourceRow(source);
    const editorial =
      origin === 'ai_generation' &&
      (publication_basis === 'manual_confirmation' || publication_basis === 'automatic_checks');
    if (
      (!editorial && !(origin === 'legacy_seed' && publication_basis === 'legacy_import')) ||
      typeof summary !== 'string' ||
      !summary.trim() ||
      !Number.isSafeInteger(version) ||
      Number(version) < 1 ||
      !Array.isArray(organizations) ||
      !organizations.every((name) => typeof name === 'string' && name.trim())
    )
      throw new PublicSignalReaderError();
    return {
      id: row.signal_id,
      title: row.title,
      summary,
      occurred_at: row.occurred_at,
      topics: row.topic_ids,
      priority: editorial ? 1 : 0,
      version: Number(version),
      public_organizations: organizations.map((name: string) => ({ name })),
      public_sources: row.source_urls.map((url) => ({ url })),
      source_url: row.source_urls[0] ?? '',
    };
  });
}

function mapSourceDirectoryRows(rows: unknown[]): SourceDirectorySignal[] {
  if (rows.length > publicSignalMaximumEntries) throw new PublicSignalReaderError();
  const seen = new Set<string>();
  return rows.map((value) => {
    const {
      signal_id: id,
      title,
      occurred_at,
      source_urls,
      topic_ids,
    } = assertUnifiedSignalSourceRow(value);
    if (seen.has(id)) throw new PublicSignalReaderError();
    seen.add(id);
    return {
      id,
      title,
      date: occurred_at.slice(0, 10),
      sources: source_urls.map((url) => ({ url })),
      topicIds: topic_ids,
    };
  });
}

function projectRelations(
  c: UnifiedSignalRelations,
  row: Record<string, unknown>,
  editorial: boolean,
) {
  const participants = (items: typeof c.people, kind: string) =>
    items.map((p: (typeof c.people)[number], i: number) => ({
      id: p.id ?? `${kind}-${i}`,
      name: p.name,
      event_role: p.event_role ?? '',
      ...(p.id ? { canonical_entity_id: p.id } : {}),
    }));
  const people = participants(c.people, 'person');
  const organizations = participants(c.organizations, 'organization');
  const resources = [...c.people, ...c.organizations]
    .filter(
      (p: (typeof c.people)[number]) =>
        p.id && ['person', 'company', 'institution'].includes(p.kind ?? ''),
    )
    .map((p: (typeof c.people)[number]) => ({
      id: p.id!,
      name: p.name,
      type: p.kind as 'person' | 'company' | 'institution',
      introduction: p.introduction,
      source_urls: p.source_urls,
    }));
  const date = (value: unknown, preserve = false) => {
    if (!(value instanceof Date) && typeof value !== 'string') throw new PublicSignalReaderError();
    const parsed = new Date(value);
    if (!Number.isFinite(parsed.getTime())) throw new PublicSignalReaderError();
    return preserve && typeof value === 'string' ? value : parsed.toISOString();
  };
  return {
    occurred_at: date(c.occurred_at, !editorial),
    captured_at: editorial ? date(row.recorded_at) : date(c.captured_at, true),
    topics: c.topics.map((t: (typeof c.topics)[number]) => t.id),
    entities: [...c.people, ...c.organizations, ...c.related_entities].flatMap(
      (p: { id: string | null }) => (p.id ? [p.id] : []),
    ),
    public_people: people,
    public_organizations: organizations,
    // Presence means reviewed identities to the entity-link projector. Older
    // name-only editorial revisions must still resolve unique catalog names;
    // an empty array would incorrectly bypass that read-only projection.
    ...(!editorial || resources.length ? { public_resources: resources } : {}),
  };
}

function editorialPublicationBasis(row: Record<string, unknown>) {
  if (row.origin === 'legacy_seed' && row.publication_basis === 'legacy_import') return undefined;
  if (
    row.origin === 'ai_generation' &&
    (row.publication_basis === 'manual_confirmation' ||
      row.publication_basis === 'automatic_checks')
  )
    return row.publication_basis;
  throw new PublicSignalReaderError();
}

function mapResourceRelations(rows: unknown[]): (SignalRelations & { title?: string })[] {
  return rows.map((value) => {
    const row = value as Record<string, unknown>;
    const id = unifiedSignalId(row.signal_id);
    const basis = editorialPublicationBasis(row);
    return {
      id,
      ...(typeof row.title === 'string' ? { title: row.title } : {}),
      ...projectRelations(assertUnifiedSignalRelations(row.relations), row, basis !== undefined),
      ...(basis ? { publication_basis: basis } : {}),
    };
  });
}

export function mapUnifiedSignalRows(rows: unknown[]): SignalEntry[] {
  if (!Array.isArray(rows) || rows.length > publicSignalMaximumEntries)
    throw new PublicSignalReaderError();
  const seen = new Set<string>();
  return rows
    .map((value) => {
      const row = value as Record<string, unknown>;
      if (
        !row ||
        typeof row.signal_id !== 'string' ||
        !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(row.signal_id) ||
        seen.has(row.signal_id) ||
        !Number.isSafeInteger(row.version) ||
        Number(row.version) < 1
      )
        throw new PublicSignalReaderError();
      seen.add(row.signal_id);
      const basis = editorialPublicationBasis(row);
      const editorial = basis !== undefined;
      if (
        row.date_basis !== undefined &&
        row.date_basis !== null &&
        (!editorial || row.date_basis !== 'source_published')
      )
        throw new PublicSignalReaderError();
      const c = assertUnifiedSignalContent(row.content, { historical: true });
      const sources = c.sources.map((s: (typeof c.sources)[number], i: number) => ({
        id: s.id ?? `source-${i}`,
        name: s.name ?? new URL(s.url).hostname,
        url: s.url,
      }));
      const common = {
        id: row.signal_id,
        title: c.title,
        summary: c.summary,
        status: 'accepted' as const,
        ...projectRelations(c, row, editorial),
        ...(row.date_basis === 'source_published'
          ? { date_basis: 'source_published' as const }
          : {}),
        source_id: sources[0]?.id ?? '',
        source_url: sources[0]?.url ?? '',
        public_sources: sources,
        public_topics: c.topics,
        ...(editorial
          ? { publication_revision: Number(row.version) }
          : { legacy_related_entities: c.related_entities }),
      };
      if (editorial)
        return {
          ...common,
          publication_basis: basis,
          type: c.type ?? 'editorial',
        } as SignalEntry;
      if (c.type === null || c.importance === null || c.confidence === null || c.novelty === null)
        throw new PublicSignalReaderError();
      return {
        ...common,
        type: c.type,
        importance: c.importance,
        confidence: c.confidence,
        novelty: c.novelty,
      } as SignalEntry;
    })
    .sort(compareSignalKeys);
}
export function createUnifiedSignalReader(
  client: PublicSignalQueryClient,
  { repeatableRead = false } = {},
) {
  // Only a reader scoped to one repeatable-read transaction may reuse readiness.
  let snapshotReady = false;
  async function guarded<T>(operation: () => Promise<T>) {
    try {
      return await operation();
    } catch {
      throw new PublicSignalReaderError();
    }
  }
  async function ready() {
    if (snapshotReady) return;
    const status = (await client.query(unifiedPublicStatusQuery, [])).rows;
    if (status.length !== 1 || (status[0] as { ready?: unknown })?.ready !== true)
      throw new PublicSignalReaderError();
    snapshotReady = repeatableRead;
  }
  async function read<T>(sql: string, parameters: unknown[], mapRows: (rows: unknown[]) => T) {
    return guarded(async () => {
      await ready();
      return mapRows((await client.query(sql, parameters)).rows);
    });
  }
  async function readBatches<T>(
    sql: string,
    mapRows: (rows: unknown[]) => T[],
    parameters: unknown[] = [],
  ) {
    let anchor = '';
    const output: T[] = [];
    await ready();
    for (;;) {
      const { rows } = await client.query(sql, [unifiedReadBatchSize, anchor, ...parameters]);
      if (rows.length > unifiedReadBatchSize) throw new PublicSignalReaderError();
      for (const value of rows) {
        const id = (value as { signal_id?: unknown })?.signal_id;
        if (typeof id !== 'string' || id <= anchor) throw new PublicSignalReaderError();
        anchor = id;
      }
      for (const entry of mapRows(rows)) output.push(entry);
      if (rows.length < unifiedReadBatchSize) return output;
    }
  }
  return {
    async list() {
      return (await guarded(() => readBatches(unifiedPublicListQuery, mapUnifiedSignalRows))).sort(
        compareSignalKeys,
      );
    },
    async page(anchor?: SignalStreamAnchor) {
      const limit = signalStreamPageSize + 1;
      return read(
        unifiedPublicPageQuery,
        [limit, anchor?.date ?? null, anchor?.id ?? ''],
        (rows) => {
          if (rows.length > limit) throw new PublicSignalReaderError();
          return signalStreamPage(mapUnifiedSignalRows(rows));
        },
      );
    },
    async matchingIdentities(names: string[]) {
      const requested = new Set(
        names.map((name) => name.normalize('NFKC').trim().toLocaleLowerCase('en-US')),
      );
      if (!requested.size) return [];
      return guarded(() =>
        readBatches(
          unifiedIdentityMatchesQuery,
          (rows) =>
            rows.flatMap((value) => {
              const identities = (value as { identities?: unknown }).identities;
              if (!Array.isArray(identities)) throw new PublicSignalReaderError();
              return identities.flatMap((item) => {
                const id = unifiedSignalId(item.id);
                if (
                  typeof item.name !== 'string' ||
                  !['person', 'company', 'institution'].includes(item.type)
                )
                  throw new PublicSignalReaderError();
                if (!requested.has(item.name.normalize('NFKC').trim().toLocaleLowerCase('en-US')))
                  return [];
                return [
                  { id, name: item.name as string, type: item.type as string, status: 'active' },
                ];
              });
            }),
          [[...requested]],
        ),
      );
    },
    async resourceRelations({ includeTitles = false } = {}) {
      return guarded(() =>
        readBatches(unifiedResourceRelationsQuery(includeTitles), mapResourceRelations),
      );
    },
    async resourceRevision() {
      return read(resourceRevisionQuery, [], (rows) => {
        const revision = (rows[0] as { revision?: unknown })?.revision;
        if (rows.length !== 1 || typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision))
          throw new PublicSignalReaderError();
        return revision;
      });
    },
    async byIds(ids: Iterable<string>) {
      return guarded(async () => {
        const requested = [...new Set(ids)].map(unifiedSignalId);
        const found = new Map<string, SignalEntry>();
        await ready();
        for (let i = 0; i < requested.length; i += unifiedReadBatchSize) {
          const batch = requested.slice(i, i + unifiedReadBatchSize);
          const { rows } = await client.query(unifiedPublicByIdsQuery, [batch]);
          const expected = new Set(batch);
          for (const signal of mapUnifiedSignalRows(rows)) {
            if (!expected.delete(signal.id)) throw new PublicSignalReaderError();
            found.set(signal.id, signal);
          }
        }
        return found;
      });
    },
    async radarObservations() {
      return guarded(() => readBatches(radarObservationsQuery, mapRadarObservations));
    },
    async sourceDirectory() {
      return guarded(() => readBatches(unifiedSourceDirectoryQuery, mapSourceDirectoryRows));
    },
    async byId(id: string): Promise<SignalEntry | undefined> {
      if (typeof id !== 'string' || id.length > 200 || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(id))
        return undefined;
      const rows = await read(unifiedPublicByIdQuery, [id], mapUnifiedSignalRows);
      if (rows.length > 1 || (rows.length === 1 && rows[0]!.id !== id))
        throw new PublicSignalReaderError();
      return rows[0];
    },
    async probe(): Promise<void> {
      const rows = await read(unifiedPublicProbeQuery, [], mapUnifiedSignalRows);
      if (rows.length > 1) throw new PublicSignalReaderError();
    },
  };
}
