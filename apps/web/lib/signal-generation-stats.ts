import type { PoolClient } from 'pg';
import { automaticPublicationPolicy } from './automatic-publication.ts';
import { publicationQuoteDate } from '../../../packages/ingestion/src/source-publication-date.mjs';

export type PublicationDay = { date: string; count: number };

export interface SignalGenerationStats {
  tasks: number;
  completed: number;
  failed: number;
  candidates: number;
  todayCandidates: number;
  publication: {
    pending: number;
    expired: number;
    published: number;
    withdrawn: number;
    days: PublicationDay[];
  } | null;
}

type ReadPool = { connect(): Promise<Pick<PoolClient, 'query' | 'release'>> };

async function readRows<T extends Record<string, unknown>>(
  pool: ReadPool,
  sql: string,
  values: unknown[],
) {
  const client = await pool.connect();
  try {
    const { rows } = await client.query<T>(sql, values);
    client.release();
    return rows;
  } catch (error) {
    client.release(true);
    throw error;
  }
}

const acceptedCandidate = `c->>'classification' = 'private' AND c->>'status' = 'needs_review'
  AND c->'index' IN ('0'::jsonb,'1'::jsonb,'2'::jsonb,'3'::jsonb,'4'::jsonb)`;

type Expiry = { date: string; start: string; end: string };
type CandidateKey = [runId: string, index: number];

// A read-only archive. Only inspect untouched originals. For a list we have a
// map of recorded revisions to exclude; for totals and task history the caller
// already knows exactly which candidate IDs have no editorial action.
export async function readCollectionExpiries(
  owner: string,
  generationPool: ReadPool,
  scope: { recorded: string } | { untouched: CandidateKey[] },
) {
  const expiry: Record<string, Expiry> = {};
  const selected: Record<string, Record<string, boolean>> = {};
  if ('untouched' in scope) {
    if (!scope.untouched.length) return expiry;
    for (const [runId, index] of scope.untouched) (selected[runId] ??= {})[index] = true;
  }
  // SQL prefilters out in-window dates, but never casts an untrusted date.
  // Read only the pinned publication policy and date citations, never source
  // documents, claim text, model configuration or an entire generation result.
  const possible = await readRows<{
    id: string;
    idx: number;
    policy: unknown;
    date: string;
    evidence: unknown;
  }>(
    generationPool,
    `
    SELECT g.id, (c->'index')::int AS idx, policy, c->>'event_date' AS date,
      c->'event_date_evidence' AS evidence
    FROM jsonb_each($2::jsonb) AS batch(id, states)
    JOIN public.signal_generation_runs g ON g.id=batch.id::uuid AND g.owner_id=$1
      AND g.status='completed' AND g.deleted_at IS NULL
    CROSS JOIN LATERAL (
      SELECT c, count(*) OVER (PARTITION BY c->'index') AS occurrences
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(g.result->'candidates')='array'
        THEN g.result->'candidates' ELSE '[]'::jsonb END) AS c
      WHERE ${acceptedCandidate} AND (batch.states ? (c->>'index'))=$3::boolean
    ) candidates
    CROSS JOIN LATERAL (SELECT g.snapshot->'publication' AS policy) p
    WHERE g.result->>'classification'='private' AND occurrences=1
      AND c->>'date_basis'='source_published'
      AND jsonb_typeof(c->'event_date_evidence')='array'
      AND c->>'event_date' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
      AND (c->>'event_date' < left(policy#>>'{collection,windowStart}',10)
        OR c->>'event_date' > left(policy#>>'{collection,windowEnd}',10))`,
    [owner, 'recorded' in scope ? scope.recorded : selected, 'untouched' in scope],
  );
  for (const row of possible) {
    const window = automaticPublicationPolicy(row.policy)?.collection;
    if (
      !window ||
      !Array.isArray(row.evidence) ||
      !row.evidence.length ||
      !row.evidence.every(
        (ref) =>
          typeof ref?.fragment_id === 'string' &&
          ref.fragment_id.trim() &&
          publicationQuoteDate(ref.quote) === row.date,
      )
    )
      continue;
    const start = window.windowStart.slice(0, 10),
      end = window.windowEnd.slice(0, 10);
    if (row.date < start || row.date > end)
      expiry[row.id + '/' + row.idx] = { date: row.date, start, end };
  }
  return expiry;
}

// The two existing roles can read different tables. Only accepted candidate
// identities travel between the two reads, never source documents or results.
const generated = `
  WITH runs AS MATERIALIZED (
    SELECT id, status, finished_at, CASE WHEN status = 'completed'
      AND result->>'classification' = 'private'
      AND jsonb_typeof(result->'candidates') = 'array'
      THEN ARRAY(
        SELECT DISTINCT (c->'index')::int
        FROM jsonb_array_elements(result->'candidates') AS c
        WHERE ${acceptedCandidate}
      ) ELSE '{}'::int[] END AS indexes
    FROM public.signal_generation_runs
    WHERE owner_id = $1 AND deleted_at IS NULL
  )
  SELECT count(*)::int AS tasks,
    (count(*) FILTER (WHERE status = 'completed'))::int AS completed,
    (count(*) FILTER (WHERE status = 'failed'))::int AS failed,
    coalesce(sum(cardinality(indexes)), 0)::int AS candidates,
    coalesce(sum(cardinality(indexes)) FILTER (WHERE
      (finished_at AT TIME ZONE 'Europe/Berlin')::date =
      (CURRENT_TIMESTAMP AT TIME ZONE 'Europe/Berlin')::date), 0)::int AS "todayCandidates",
    (jsonb_object_agg(id, indexes) FILTER (WHERE cardinality(indexes) > 0))::text AS identities,
    ARRAY(SELECT to_char((CURRENT_TIMESTAMP AT TIME ZONE 'Europe/Berlin')::date - offset_days, 'YYYY-MM-DD')
          FROM generate_series(29, 0, -1) AS offset_days ORDER BY offset_days DESC) AS dates
  FROM runs`;

const publication = `
  WITH accepted AS (
    SELECT g.id, idx::int AS candidate_index
    FROM jsonb_each($2::jsonb) AS batch(id, indexes)
    JOIN public.signal_generation_runs g ON g.id = batch.id::uuid
      AND g.owner_id = $1 AND g.status = 'completed' AND g.deleted_at IS NULL
    CROSS JOIN LATERAL jsonb_array_elements_text(batch.indexes) AS idx
  ), classified AS MATERIALIZED (
    SELECT a.id, a.candidate_index, history.action, (history.first_publish AT TIME ZONE 'Europe/Berlin')::date AS first_day
    FROM accepted a
    LEFT JOIN LATERAL (
      SELECT r.action, min(r.created_at) FILTER (WHERE r.action = 'publish') OVER () AS first_publish
      FROM public.editorial_signal_revisions r
      WHERE r.owner_id = $1 AND r.run_id = a.id AND r.candidate_index = a.candidate_index
      ORDER BY r.revision DESC LIMIT 1
    ) AS history ON true
  )
  SELECT count(*)::int AS matched,
    coalesce(jsonb_agg(jsonb_build_array(id,candidate_index)) FILTER (WHERE action IS NULL), '[]') AS untouched,
    (count(*) FILTER (WHERE action = 'publish'))::int AS published,
    (count(*) FILTER (WHERE action = 'withdraw'))::int AS withdrawn,
    (count(*) FILTER (WHERE action IS NULL OR action = 'draft'))::int AS pending,
    ARRAY(SELECT count(h.first_day)::int FROM unnest($3::date[]) AS d(day)
          LEFT JOIN classified h ON h.first_day = d.day GROUP BY d.day ORDER BY d.day) AS totals
  FROM classified`;

export async function readSignalGenerationStats(
  owner: string,
  generationPool: ReadPool,
  editorialPool: ReadPool,
): Promise<SignalGenerationStats | null> {
  type GenerationRow = Omit<SignalGenerationStats, 'publication'> & {
    identities: string | null;
    dates: string[];
  };
  const [row] = await readRows<GenerationRow>(generationPool, generated, [owner]).catch(() => []);
  if (!row) return null;
  const { identities, dates, ...stats } = row;
  if (stats.candidates === 0)
    return {
      ...stats,
      publication: {
        pending: 0,
        expired: 0,
        published: 0,
        withdrawn: 0,
        days: dates.map((date) => ({ date, count: 0 })),
      },
    };

  type PublicationRow = Omit<
    NonNullable<SignalGenerationStats['publication']>,
    'days' | 'expired'
  > & {
    untouched: CandidateKey[];
    matched: number;
    totals: number[];
  };
  const [counts] = await readRows<PublicationRow>(editorialPool, publication, [
    owner,
    identities,
    dates,
  ]).catch(() => []);
  // If a task was removed between the reads, do not classify it as pending.
  if (!counts || counts.matched !== stats.candidates || counts.totals.length !== dates.length)
    return { ...stats, publication: null };
  const { pending, published, withdrawn, totals } = counts;
  const archive = await readCollectionExpiries(owner, generationPool, {
    untouched: counts.untouched,
  }).catch(() => null);
  if (!archive) return { ...stats, publication: null };
  const expired = Object.keys(archive).length;
  const days = dates.map((date, index) => ({ date, count: totals[index]! }));
  return {
    ...stats,
    publication: { pending: pending - expired, expired, published, withdrawn, days },
  };
}

// The editorial role sees revisions and run ownership, but not generated results.
// Include runs without revisions so that a missing or newly created run is never
// mistaken for a verified unpublished candidate in the second read.
const editorialRunStates = `
  SELECT jsonb_object_agg(g.id, coalesce(r.states, '{}'::jsonb))::text AS states
  FROM public.signal_generation_runs g
  LEFT JOIN LATERAL (
    SELECT jsonb_object_agg(candidate_index, jsonb_build_object(
      'action', action, 'title', CASE WHEN $2::boolean AND action = 'draft' THEN content->>'title' END
    )) AS states FROM (
      SELECT DISTINCT ON (candidate_index) candidate_index, action, content
      FROM public.editorial_signal_revisions
      WHERE owner_id = $1 AND run_id = g.id
      ORDER BY candidate_index, revision DESC
    ) latest
  ) r ON true
  WHERE g.owner_id = $1 AND g.status = 'completed' AND g.deleted_at IS NULL`;

const pendingCandidates = `
  SELECT g.id AS "runId", candidate.idx AS "index", g.finished_at,
    coalesce(nullif(btrim(rev->>'title'), ''), candidate.title) AS title,
    CASE WHEN expiry IS NOT NULL THEN 'expired' ELSE coalesce(rev->>'action', 'unpublished') END AS status,
    expiry
  FROM jsonb_each($2::jsonb) AS batch(id, states)
  JOIN public.signal_generation_runs g ON g.id = batch.id::uuid AND g.owner_id = $1
    AND g.status = 'completed' AND g.deleted_at IS NULL
  CROSS JOIN LATERAL (
    SELECT DISTINCT ON (c->'index') (c->'index')::int AS idx, c->>'title' AS title
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(g.result->'candidates') = 'array'
      THEN g.result->'candidates' ELSE '[]'::jsonb END) WITH ORDINALITY AS items(c, position)
    WHERE ${acceptedCandidate}
    ORDER BY c->'index', position
  ) candidate
  CROSS JOIN LATERAL (SELECT batch.states->(candidate.idx::text) AS rev) editorial
  CROSS JOIN LATERAL (
    SELECT CASE WHEN rev IS NULL THEN $3::jsonb -> (g.id::text || '/' || candidate.idx::text) END AS expiry
  ) archive
  WHERE g.result->>'classification' = 'private' AND (rev IS NULL OR rev->>'action' = 'draft')`;

const newestFirst = 'finished_at DESC NULLS LAST, "runId" DESC, "index"';
const pendingPage = `
  WITH pending AS MATERIALIZED (${pendingCandidates}), visible AS (
    SELECT * FROM pending WHERE (status='expired')=$4 ORDER BY ${newestFirst} LIMIT $5 OFFSET $6
  )
  SELECT (SELECT count(*)::int FROM pending WHERE status<>'expired') AS total,
    (SELECT count(*)::int FROM pending WHERE status='expired') AS expired,
    coalesce(jsonb_agg((CASE WHEN expiry IS NULL THEN to_jsonb(visible)-'expiry'
      ELSE to_jsonb(visible) END)-'finished_at' ORDER BY ${newestFirst}), '[]') AS candidates
  FROM visible`;

export type UnpublishedCandidate = {
  runId: string;
  index: number;
  title: string | null;
  status: 'unpublished' | 'draft' | 'expired';
  expiry?: Expiry;
};

export const unpublishedPageSize = 25;

export async function readUnpublishedCandidates(
  owner: string,
  generationPool: ReadPool,
  editorialPool: ReadPool,
  page?: number,
  view: 'pending' | 'expired' = 'pending',
) {
  const [snapshot] = await readRows<{ states: string | null }>(editorialPool, editorialRunStates, [
    owner,
    page !== undefined,
  ]);
  if (!snapshot) throw new Error('publication_state_unavailable');
  if (!snapshot.states) return { candidates: [], total: 0, expired: 0 };
  const archive = await readCollectionExpiries(owner, generationPool, {
    recorded: snapshot.states,
  });
  // Both badges and the selected page use one editorial snapshot.
  const [result] = await readRows<{
    candidates: UnpublishedCandidate[];
    total: number;
    expired: number;
  }>(
    generationPool,
    page === undefined
      ? `SELECT count(*) FILTER (WHERE status<>'expired')::int AS total,
        count(*) FILTER (WHERE status='expired')::int AS expired,'[]'::json AS candidates FROM (${pendingCandidates}) pending`
      : pendingPage,
    page === undefined
      ? [owner, snapshot.states, archive]
      : [
          owner,
          snapshot.states,
          archive,
          view === 'expired',
          unpublishedPageSize,
          (page - 1) * unpublishedPageSize,
        ],
  );
  if (!result) throw new Error('publication_state_unavailable');
  return result;
}
