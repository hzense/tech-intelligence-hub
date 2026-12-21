import { createHash, randomUUID } from 'node:crypto';
import console from 'node:console';
import { Buffer } from 'node:buffer';
import { URL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { generationBudgetSql } from './generation-budget.mjs';
import { parseCollectionPublicationWindow } from './collection-publication-window.mjs';
import {
  assessGeneratedCandidates,
  normalizeGenerationTopics,
  GENERATION_METADATA_CONTRACT,
  GENERATION_RESOURCES_CONTRACT,
  GENERATION_SOURCE_PUBLICATION_CONTRACT,
  GENERATION_EVENT_TYPES_CONTRACT,
  GENERATION_CHINESE_CONTRACT,
  hasGenerationResources,
  REJECTED_CANDIDATES_REASON,
} from '../../ingestion/src/signal-generation-contract.mjs';
import { isGenerationValidationDetail } from '../../ingestion/src/signal-generation-validation-diagnostics.mjs';

// Private, preview-only generation receipts. This role cannot access imports,
// provider keys, Signal tables, verification attestations or publication state.
const columns = `id,owner_id,batch_id,item_id,source_fence,source_hash,profile_id,profile_revision,
 generation_version,fingerprint,snapshot,configuration,status,lease_token,lease_until,budget_day,
 reserved_microusd,charged_microusd,result,error_code,created_at,finished_at,deleted_at,
 progress_phase,progress_at,started_at`;
const legacyColumns = columns.replace(
  'progress_phase,progress_at,started_at',
  'NULL::text AS progress_phase,NULL::timestamptz AS progress_at,NULL::timestamptz AS started_at',
);
// Explicit display projection: candidate bodies are needed for review, but the
// input snapshot and internal settings are only needed by execution/evidence.
const displayFields = [
  'id',
  'batch_id',
  'item_id',
  'profile_id',
  'profile_revision',
  'generation_version',
  'status',
  'lease_until',
  'reserved_microusd',
  'charged_microusd',
  'result',
  'error_code',
  'created_at',
  'finished_at',
  'deleted_at',
  'progress_phase',
  'progress_at',
  'started_at',
  'automatic_publication',
];
const automaticPublicationProjection =
  "COALESCE(snapshot#>>'{publication,mode}'='automatic' AND snapshot#>>'{publication,policy}'='auto-publication-v1',false) AS automatic_publication";
const displayColumns = displayFields
  .map((field) => (field === 'automatic_publication' ? automaticPublicationProjection : field))
  .join(',');
const legacyDisplayColumns = displayColumns.replace(
  'progress_phase,progress_at,started_at',
  'NULL::text AS progress_phase,NULL::timestamptz AS progress_at,NULL::timestamptz AS started_at',
);
const displayRow = (row) =>
  Object.fromEntries(
    displayFields.map((field) => [
      field,
      field === 'automatic_publication' ? row[field] === true : row[field],
    ]),
  );
const errorCodes = new Set([
  'published_candidate_delete_forbidden',
  'task_deleted',
  'task_active',
  'invalid_request',
  'invalid_snapshot',
  'invalid_configuration',
  'invalid_result',
  'not_found',
  'request_id_conflict',
  'worker_busy',
  'budget_exceeded',
  'stale_attempt',
  'database_unavailable',
  'commit_unknown',
]);
export class SignalGenerationError extends Error {
  constructor(code) {
    super(errorCodes.has(code) ? code : 'invalid_request');
    this.name = 'SignalGenerationError';
    this.code = this.message;
  }
}
const fail = (code = 'invalid_request') => {
  throw new SignalGenerationError(code);
};
function uuid(value) {
  if (typeof value !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value))
    fail();
  return value;
}
function ownerId(value) {
  if (
    typeof value !== 'string' ||
    !value ||
    value.length > 200 ||
    [...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
  )
    fail();
  return value;
}
function integer(value, min = 0) {
  if (!Number.isSafeInteger(value) || value < min) fail('invalid_configuration');
  return value;
}
function object(value, fields, code = 'invalid_request') {
  if (
    !value ||
    Object.getPrototypeOf(value) !== Object.prototype ||
    Object.keys(value).length !== fields.length ||
    Object.keys(value).some((key) => !fields.includes(key))
  )
    fail(code);
  return value;
}
function canonical(value, code = 'invalid_snapshot', depth = 0) {
  if (depth > 30) fail(code);
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map((v) => canonical(v, code, depth + 1));
  if (!value || Object.getPrototypeOf(value) !== Object.prototype) fail(code);
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (
      [
        '__proto__',
        'constructor',
        'prototype',
        'api_key',
        'apiKey',
        'encrypted_key',
        'authorization',
      ].includes(key)
    )
      fail(code);
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) fail(code);
    out[key] = canonical(descriptor.value, code, depth + 1);
  }
  return out;
}
function bounded(value, limit, code) {
  const out = canonical(value, code);
  if (Buffer.byteLength(JSON.stringify(out), 'utf8') > limit) fail(code);
  return out;
}
// Persisted v1 diagnostics are server-owned metadata, not a free-form output channel.
function validateAssessedResult(result, outcome) {
  const invalid = () => fail('invalid_result');
  const shape = (value, fields) => object(value, fields, 'invalid_result');
  shape(result, [
    'classification',
    'validation_version',
    'candidates',
    'rejected',
    'reason',
    'usage',
  ]);
  if (
    result.classification !== 'private' ||
    result.validation_version !== 1 ||
    typeof result.reason !== 'string' ||
    !result.reason.trim() ||
    [...result.reason].length > 1000 ||
    !Array.isArray(result.candidates) ||
    !Array.isArray(result.rejected) ||
    result.candidates.length + result.rejected.length > 5
  )
    invalid();
  shape(result.usage, ['input_tokens', 'output_tokens']);
  for (const value of Object.values(result.usage))
    if (value !== null && (!Number.isSafeInteger(value) || value < 0)) invalid();
  const indexes = new Set();
  const index = (value) => {
    if (!Number.isSafeInteger(value) || value < 0 || value >= 5 || indexes.has(value)) invalid();
    indexes.add(value);
  };
  for (const candidate of result.candidates) {
    shape(candidate, [
      'index',
      'classification',
      'status',
      'issues',
      'title',
      'summary',
      'event_date',
      'event_date_evidence',
      'persons',
      'organizations',
      'claims',
      ...(Object.hasOwn(candidate, 'topic_ids') ? ['topic_ids'] : []),
      ...(Object.hasOwn(candidate, 'signal_type') ? ['signal_type'] : []),
      ...(Object.hasOwn(candidate, 'resources') ? ['resources'] : []),
      ...(Object.hasOwn(candidate, 'date_basis') ? ['date_basis'] : []),
    ]);
    index(candidate.index);
    if (candidate.classification !== 'private' || candidate.status !== 'needs_review') invalid();
  }
  const codes = {
    candidate: ['invalid_candidate_shape'],
    title: ['title_too_long', 'invalid_field'],
    summary: ['summary_too_long', 'invalid_field'],
    event_date: ['invalid_event_date'],
    event_date_evidence: ['unknown_date_has_evidence', 'invalid_evidence'],
    persons: ['invalid_field'],
    organizations: ['invalid_field'],
    claims: ['invalid_field'],
    topic_ids: ['invalid_field'],
    signal_type: ['invalid_field'],
    resources: ['invalid_field'],
  };
  for (const rejected of result.rejected) {
    shape(rejected, ['index', 'classification', 'status', 'errors']);
    index(rejected.index);
    if (
      rejected.classification !== 'private' ||
      rejected.status !== 'rejected' ||
      !Array.isArray(rejected.errors) ||
      !rejected.errors.length ||
      rejected.errors.length > Object.keys(codes).length
    )
      invalid();
    const fields = new Set();
    for (const error of rejected.errors) {
      const detailed = error && (Object.hasOwn(error, 'path') || Object.hasOwn(error, 'reason'));
      shape(error, detailed ? ['field', 'code', 'path', 'reason'] : ['field', 'code']);
      if (
        typeof error.field !== 'string' ||
        typeof error.code !== 'string' ||
        !Object.hasOwn(codes, error.field) ||
        !codes[error.field].includes(error.code) ||
        fields.has(error.field) ||
        (detailed && !isGenerationValidationDetail(error.field, error.path, error.reason))
      )
        invalid();
      fields.add(error.field);
    }
    if (fields.has('candidate') && fields.size !== 1) invalid();
  }
  for (let i = 0; i < indexes.size; i++) if (!indexes.has(i)) invalid();
  const allRejected = result.rejected.length > 0 && result.candidates.length === 0;
  if ((outcome === 'failed') !== allRejected) invalid();
  if (result.rejected.length && result.reason !== REJECTED_CANDIDATES_REASON) invalid();
}
function validateSavedCandidates(result, snapshot) {
  // Reuse the same full structural, Unicode, date and exact-quotation contract,
  // binding accepted candidates to the immutable, owner-checked task snapshot.
  try {
    const topics = Object.hasOwn(snapshot, 'topics')
      ? normalizeGenerationTopics(snapshot.topics)
      : undefined;
    const outputContract = snapshot.output_contract;
    if (
      outputContract !== undefined &&
      ![
        GENERATION_METADATA_CONTRACT,
        GENERATION_RESOURCES_CONTRACT,
        GENERATION_SOURCE_PUBLICATION_CONTRACT,
        GENERATION_EVENT_TYPES_CONTRACT,
        GENERATION_CHINESE_CONTRACT,
      ].includes(outputContract)
    )
      fail('invalid_result');
    if (
      outputContract === undefined &&
      result.rejected?.some(({ errors }) => errors.some(({ field }) => field === 'signal_type'))
    )
      fail('invalid_result');
    if (
      !hasGenerationResources(outputContract) &&
      result.rejected?.some(({ errors }) => errors.some(({ field }) => field === 'resources'))
    )
      fail('invalid_result');
    if (
      topics === undefined &&
      result.rejected?.some(({ errors }) => errors.some(({ field }) => field === 'topic_ids'))
    )
      fail('invalid_result');
    for (const candidate of result.candidates) {
      const { index, classification, status, issues, ...input } = candidate;
      if (Object.hasOwn(input, 'topic_ids') && topics === undefined) fail('invalid_result');
      const assessed = assessGeneratedCandidates(
        { candidates: [input], reason: result.reason },
        snapshot.source,
        topics,
        outputContract,
      );
      if (assessed.candidates.length !== 1 || assessed.rejected.length) fail('invalid_result');
      const normalized = assessed.candidates[0];
      if (
        !isDeepStrictEqual(
          { ...normalized, index },
          { ...input, index, classification, status, issues },
        )
      )
        fail('invalid_result');
    }
  } catch {
    fail('invalid_result');
  }
}
const digest = (value) =>
  createHash('sha256')
    .update(JSON.stringify(canonical(value)))
    .digest('hex');
export const signalGenerationSourceHash = (source) => digest(source);
// Readiness is a live admission decision, not immutable model configuration.
// Keep it in saved snapshots for audit, but never use it as task identity.
export function signalGenerationProfileIdentity(profile) {
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) return profile;
  const identity = { ...profile };
  delete identity.readiness;
  return identity;
}
function generationFingerprint(identity, omitEstimate = false) {
  const configuration = { ...identity.configuration };
  if (omitEstimate) delete configuration.reserveMicrousd;
  return digest({
    ...identity,
    configuration,
    snapshot: {
      ...identity.snapshot,
      profile: signalGenerationProfileIdentity(identity.snapshot.profile),
    },
  });
}
function matchesGenerationIdentity(row, parsed) {
  const identity = {
    owner: row.owner_id,
    batchId: row.batch_id,
    itemId: row.item_id,
    sourceFence: row.source_fence,
    sourceHash: row.source_hash,
    profileId: row.profile_id,
    profileRevision: row.profile_revision,
    snapshot: row.snapshot,
    configuration: row.configuration,
  };
  const normalized = generationFingerprint(identity);
  // The first admission pins the output contract, catalog and token estimate.
  // Replays after an upgrade or catalog sync must reuse the original receipt,
  // without changing its inputs or authorizing another AI call.
  const generatedInputsChanged =
    !isDeepStrictEqual(identity.snapshot.topics, parsed.identity.snapshot.topics) ||
    identity.snapshot.output_contract !== parsed.identity.snapshot.output_contract ||
    !isDeepStrictEqual(identity.snapshot.publication, parsed.identity.snapshot.publication);
  let replayIdentity = parsed.identity;
  if (generatedInputsChanged) {
    const snapshot = { ...parsed.identity.snapshot };
    if (Object.hasOwn(identity.snapshot, 'topics')) snapshot.topics = identity.snapshot.topics;
    else delete snapshot.topics;
    if (Object.hasOwn(identity.snapshot, 'output_contract'))
      snapshot.output_contract = identity.snapshot.output_contract;
    else delete snapshot.output_contract;
    if (Object.hasOwn(identity.snapshot, 'publication'))
      snapshot.publication = identity.snapshot.publication;
    else delete snapshot.publication;
    replayIdentity = {
      ...parsed.identity,
      snapshot,
      configuration: {
        ...parsed.identity.configuration,
        reserveMicrousd: identity.configuration.reserveMicrousd,
      },
    };
  }
  // Accept old hashes only when they still authenticate the complete saved
  // snapshot. Compare normalized identities without rewriting historical rows.
  const matches =
    (row.fingerprint === normalized || row.fingerprint === digest(identity)) &&
    (normalized === generationFingerprint(replayIdentity) ||
      // A deleted receipt is never reused or executed here: it only returns
      // task_deleted. Server-derived estimates may change with framing rules;
      // require every other input and both budget ceilings to match exactly.
      (row.deleted_at &&
        generationFingerprint(identity, true) === generationFingerprint(replayIdentity, true)));
  if (!matches) {
    const fields = Object.keys(identity).filter((key) => {
      if (key === 'snapshot' || key === 'configuration') return false;
      return !isDeepStrictEqual(identity[key], parsed.identity[key]);
    });
    for (const key of [
      'source',
      'profile',
      'connection',
      'topics',
      'output_contract',
      'publication',
    ]) {
      const normalize = key === 'profile' ? signalGenerationProfileIdentity : (value) => value;
      if (
        !isDeepStrictEqual(
          normalize(identity.snapshot[key]),
          normalize(parsed.identity.snapshot[key]),
        )
      )
        fields.push(`snapshot.${key}`);
    }
    for (const key of ['version', 'batchLimitMicrousd', 'dailyLimitMicrousd', 'reserveMicrousd']) {
      if (key === 'reserveMicrousd' && row.deleted_at) continue;
      if (identity.configuration[key] !== parsed.configuration[key])
        fields.push(`configuration.${key}`);
    }
    // Fixed field names and booleans only. Never log values, hashes, source text,
    // account identifiers, credentials, request bodies or historical snapshots.
    console.warn(
      JSON.stringify({
        event: 'signal_generation_identity_conflict',
        stored_fingerprint_valid:
          row.fingerprint === normalized || row.fingerprint === digest(identity),
        deleted: Boolean(row.deleted_at),
        fields,
      }),
    );
  }
  return matches;
}
function inputs(owner, request, snapshot, configuration) {
  ownerId(owner);
  object(request, [
    'id',
    'batchId',
    'itemId',
    'sourceFence',
    'sourceHash',
    'profileId',
    'profileRevision',
  ]);
  for (const key of ['id', 'batchId', 'itemId', 'profileId']) uuid(request[key]);
  integer(request.sourceFence, 1);
  integer(request.profileRevision, 1);
  if (typeof request.sourceHash !== 'string' || !/^[a-f0-9]{64}$/.test(request.sourceHash)) fail();
  object(
    snapshot,
    [
      'source',
      'profile',
      'connection',
      ...(snapshot && Object.hasOwn(snapshot, 'topics') ? ['topics'] : []),
      ...(snapshot && Object.hasOwn(snapshot, 'output_contract') ? ['output_contract'] : []),
      ...(snapshot && Object.hasOwn(snapshot, 'publication') ? ['publication'] : []),
    ],
    'invalid_snapshot',
  );
  const safe = bounded(snapshot, 1200000, 'invalid_snapshot');
  if (Object.hasOwn(safe, 'publication')) {
    object(
      safe.publication,
      [
        'mode',
        'policy',
        'sourceUrls',
        ...(Object.hasOwn(safe.publication ?? {}, 'collection') ? ['collection'] : []),
      ],
      'invalid_snapshot',
    );
    if (
      safe.publication.mode !== 'automatic' ||
      safe.publication.policy !== 'auto-publication-v1' ||
      !Array.isArray(safe.publication.sourceUrls) ||
      safe.publication.sourceUrls.length > 30 ||
      new Set(safe.publication.sourceUrls).size !== safe.publication.sourceUrls.length
    )
      fail('invalid_snapshot');
    for (const value of safe.publication.sourceUrls) {
      try {
        const url = new URL(value);
        if (
          typeof value !== 'string' ||
          value.length > 2048 ||
          url.protocol !== 'https:' ||
          url.username ||
          url.password ||
          url.hash
        )
          fail('invalid_snapshot');
      } catch {
        fail('invalid_snapshot');
      }
    }
    if (Object.hasOwn(safe.publication, 'collection')) {
      const collection = parseCollectionPublicationWindow(safe.publication.collection);
      if (!collection || !safe.publication.sourceUrls.includes(collection.sourceUrl))
        fail('invalid_snapshot');
    }
  }
  if (
    Object.hasOwn(safe, 'output_contract') &&
    (![
      GENERATION_METADATA_CONTRACT,
      GENERATION_RESOURCES_CONTRACT,
      GENERATION_SOURCE_PUBLICATION_CONTRACT,
      GENERATION_EVENT_TYPES_CONTRACT,
      GENERATION_CHINESE_CONTRACT,
    ].includes(safe.output_contract) ||
      !Object.hasOwn(safe, 'topics'))
  )
    fail('invalid_snapshot');
  if (Object.hasOwn(safe, 'topics')) {
    try {
      safe.topics = normalizeGenerationTopics(safe.topics);
    } catch {
      fail('invalid_snapshot');
    }
  }
  if (
    safe.source?.classification !== 'private' ||
    digest(safe.source) !== request.sourceHash ||
    safe.profile?.id !== request.profileId ||
    safe.profile.revision !== request.profileRevision ||
    safe.profile.stages?.extract?.connection_id !== safe.connection?.id ||
    safe.profile.stages?.extract?.connection_revision !== safe.connection?.revision
  )
    fail('invalid_snapshot');
  object(
    safe.connection,
    ['id', 'revision', 'protocol', 'base_url', 'settings'],
    'invalid_snapshot',
  );
  object(
    configuration,
    ['version', 'batchLimitMicrousd', 'dailyLimitMicrousd', 'reserveMicrousd'],
    'invalid_configuration',
  );
  if (
    typeof configuration.version !== 'string' ||
    !/^[a-zA-Z0-9._/-]{1,100}$/.test(configuration.version)
  )
    fail('invalid_configuration');
  for (const key of ['batchLimitMicrousd', 'dailyLimitMicrousd', 'reserveMicrousd'])
    integer(configuration[key], 1);
  if (
    configuration.reserveMicrousd > configuration.batchLimitMicrousd ||
    configuration.reserveMicrousd > configuration.dailyLimitMicrousd
  )
    fail('invalid_configuration');
  const config = canonical(configuration);
  const identity = { owner, ...request, snapshot: safe, configuration: config };
  delete identity.id;
  return {
    identity,
    snapshot: safe,
    configuration: config,
    fingerprint: generationFingerprint(identity),
  };
}
async function transaction(pool, work, readOnly = false) {
  let client,
    committing = false,
    discard;
  try {
    client = await pool.connect();
    await client.query(readOnly ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN');
    await client.query('SET LOCAL search_path=pg_catalog,pg_temp');
    await client.query("SET LOCAL statement_timeout='15s'");
    await client.query("SET LOCAL lock_timeout='5s'");
    await client.query("SET LOCAL idle_in_transaction_session_timeout='15s'");
    const result = await work(client);
    committing = true;
    await client.query('COMMIT');
    return result;
  } catch (error) {
    discard = error;
    await client?.query('ROLLBACK').catch(() => undefined);
    if (committing && !readOnly) fail('commit_unknown');
    if (error?.code === '55000' && error.message === 'published_candidate_delete_forbidden')
      fail('published_candidate_delete_forbidden');
    throw error instanceof SignalGenerationError
      ? error
      : new SignalGenerationError('database_unavailable');
  } finally {
    client?.release(discard);
  }
}
async function run(client, owner, id, locking = false, legacyReadOnly = false) {
  const row = (
    await client.query(
      `SELECT ${legacyReadOnly ? legacyColumns : columns} FROM public.signal_generation_runs WHERE id=$1 AND owner_id=$2${locking ? ' FOR UPDATE' : ''}`,
      [uuid(id), ownerId(owner)],
    )
  ).rows[0];
  if (!row) fail('not_found');
  return row;
}
export async function createSignalGeneration({
  pool,
  owner,
  request,
  snapshot,
  configuration,
  retryOf,
}) {
  if (retryOf !== undefined) {
    uuid(retryOf);
    if (retryOf === request.id) fail('request_id_conflict');
    // Each explicitly selected predecessor gets one attempt namespace. The
    // existing unique index deduplicates concurrent/new-UUID submissions for it.
    configuration = { ...configuration, version: `${configuration.version}/retry/${retryOf}` };
  }
  const parsed = inputs(owner, request, snapshot, configuration);
  return transaction(pool, async (client) => {
    // One owner lock makes UUID replay and semantic (different UUID) replay atomic.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
      `generation:create:${owner}`,
    ]);
    if (retryOf !== undefined) {
      await expireRunning(client, owner, { id: retryOf });
      const parent = await run(client, owner, retryOf, true);
      if (
        parent.batch_id !== request.batchId ||
        parent.item_id !== request.itemId ||
        parent.source_fence !== request.sourceFence ||
        parent.source_hash !== request.sourceHash ||
        parent.profile_id !== request.profileId ||
        parent.profile_revision !== request.profileRevision
      )
        fail('request_id_conflict');
      // An explicitly retried collection cannot shed or widen its original
      // date window while retaining automatic-publication consent.
      if (
        Object.hasOwn(parent.snapshot.publication ?? {}, 'collection') &&
        parsed.snapshot.publication &&
        !isDeepStrictEqual(
          parent.snapshot.publication.collection,
          parsed.snapshot.publication.collection,
        )
      )
        fail('request_id_conflict');
      const active = (
        await client.query('SELECT $1::timestamptz>clock_timestamp() AS active', [
          parent.lease_until,
        ])
      ).rows[0].active;
      if (!['completed', 'failed', 'unknown', 'cancelled'].includes(parent.status) || active)
        fail('task_active');
    }
    const old = (
      await client.query(`SELECT ${columns} FROM public.signal_generation_runs WHERE id=$1`, [
        request.id,
      ])
    ).rows[0];
    if (old) {
      if (old.owner_id !== owner || !matchesGenerationIdentity(old, parsed))
        fail('request_id_conflict');
      if (old.deleted_at) {
        const error = new SignalGenerationError('task_deleted');
        error.previousId = old.id;
        throw error;
      }
      return old;
    }
    const previous = (
      await client.query(
        `SELECT ${columns} FROM public.signal_generation_runs
      WHERE owner_id=$1 AND item_id=$2 AND source_fence=$3 AND source_hash=$4 AND profile_id=$5 AND profile_revision=$6 AND generation_version=$7
      AND NOT (status = 'cancelled' AND lease_token IS NULL AND lease_until IS NULL AND budget_day IS NULL AND reserved_microusd = 0 AND charged_microusd = 0)`,
        [
          owner,
          request.itemId,
          request.sourceFence,
          request.sourceHash,
          request.profileId,
          request.profileRevision,
          configuration.version,
        ],
      )
    ).rows[0];
    if (previous) {
      if (!matchesGenerationIdentity(previous, parsed)) fail('request_id_conflict');
      if (previous.deleted_at) {
        const error = new SignalGenerationError('task_deleted');
        error.previousId = previous.id;
        throw error;
      }
      return previous;
    }
    return (
      await client.query(
        `INSERT INTO public.signal_generation_runs
      (id,owner_id,batch_id,item_id,source_fence,source_hash,profile_id,profile_revision,generation_version,fingerprint,snapshot,configuration)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12::jsonb) RETURNING ${columns}`,
        [
          request.id,
          owner,
          request.batchId,
          request.itemId,
          request.sourceFence,
          request.sourceHash,
          request.profileId,
          request.profileRevision,
          configuration.version,
          parsed.fingerprint,
          JSON.stringify(parsed.snapshot),
          JSON.stringify(parsed.configuration),
        ],
      )
    ).rows[0];
  });
}
export async function getSignalGeneration({
  pool,
  owner,
  id,
  readOnly = false,
  legacyReadOnly = false,
}) {
  if (legacyReadOnly && !readOnly) fail('invalid_request');
  ownerId(owner);
  uuid(id);
  return transaction(
    pool,
    async (client) => {
      if (!readOnly) await expireRunning(client, owner, { id });
      const row = await run(client, owner, id, false, legacyReadOnly);
      if (row.deleted_at) fail('not_found');
      return row;
    },
    readOnly,
  );
}
/** Saved task display; only derives a policy boolean in SQL, never returns snapshots or changes state. */
export async function getSignalGenerationDisplay({ pool, owner, id, legacyReadOnly = false }) {
  ownerId(owner);
  uuid(id);
  return transaction(
    pool,
    async (client) => {
      const row = (
        await client.query(
          `SELECT ${legacyReadOnly ? legacyDisplayColumns : displayColumns}
      FROM public.signal_generation_runs WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL`,
          [id, owner],
        )
      ).rows[0];
      if (!row || row.deleted_at) fail('not_found');
      return displayRow(row);
    },
    true,
  );
}

/** Initial/manual history display. Progress polling uses the smaller reader below. */
export async function listSignalGenerationDisplays({
  pool,
  owner,
  batchId,
  itemId,
  legacyReadOnly = false,
}) {
  ownerId(owner);
  if (batchId !== undefined) uuid(batchId);
  if (itemId !== undefined) uuid(itemId);
  return transaction(
    pool,
    async (client) =>
      (
        await client.query(
          `SELECT ${legacyReadOnly ? legacyDisplayColumns : displayColumns}
      FROM public.signal_generation_runs
      WHERE owner_id=$1 AND deleted_at IS NULL AND ($2::uuid IS NULL OR batch_id=$2) AND ($3::uuid IS NULL OR item_id=$3)
      ORDER BY created_at DESC,id DESC LIMIT 50`,
          [owner, batchId ?? null, itemId ?? null],
        )
      ).rows.map(displayRow),
    true,
  );
}

/** Poll progress without transferring source snapshots, settings or candidate results. */
export async function readSignalGenerationProgress({ pool, owner, ids, legacyReadOnly = false }) {
  ownerId(owner);
  if (!Array.isArray(ids) || !ids.length || ids.length > 50) fail();
  const requestedIds = [...new Set(Array.from(ids, uuid))];
  return transaction(
    pool,
    async (client) => {
      const rows = (
        await client.query(
          `SELECT id,status,error_code,lease_until,
      ${legacyReadOnly ? 'NULL::text AS progress_phase,NULL::timestamptz AS progress_at,NULL::timestamptz AS started_at' : 'progress_phase,progress_at,started_at'},
      finished_at,created_at,reserved_microusd,charged_microusd
      FROM public.signal_generation_runs
      WHERE owner_id=$1 AND id=ANY($2::uuid[]) AND deleted_at IS NULL`,
          [owner, requestedIds],
        )
      ).rows;
      const byId = new Map(rows.map((row) => [row.id, row]));
      // Missing, foreign and deleted receipts are indistinguishable. Do not
      // let a partial response make a client mistake a missing task for done.
      if (
        rows.length !== requestedIds.length ||
        byId.size !== requestedIds.length ||
        requestedIds.some((id) => !byId.has(id))
      )
        fail('not_found');
      return requestedIds.map((id) => {
        const row = byId.get(id);
        return {
          id: row.id,
          status: row.status,
          error_code: row.error_code,
          lease_until: row.lease_until,
          progress_phase: row.progress_phase ?? null,
          progress_at: row.progress_at ?? null,
          started_at: row.started_at ?? null,
          finished_at: row.finished_at,
          created_at: row.created_at,
          reserved_microusd: row.reserved_microusd,
          charged_microusd: row.charged_microusd,
        };
      });
    },
    true,
  );
}
async function expireRunning(client, owner, { id, batchId, itemId } = {}) {
  // A query may recover a lost worker, but must never admit another provider call.
  // Keep its lease and full reservation; a late completion remains fenced out.
  await client.query(
    `UPDATE public.signal_generation_runs
    SET status='unknown',error_code='outcome_unknown',finished_at=clock_timestamp()
    WHERE owner_id=$1 AND deleted_at IS NULL AND ($2::uuid IS NULL OR id=$2)
    AND ($3::uuid IS NULL OR batch_id=$3) AND ($4::uuid IS NULL OR item_id=$4)
    AND status='running' AND lease_until<=clock_timestamp()`,
    [owner, id ?? null, batchId ?? null, itemId ?? null],
  );
}
async function candidateEnrichmentLedgerAvailable(client) {
  return (
    (
      await client.query(`SELECT has_column_privilege(current_user,
      to_regclass('public.candidate_enrichment_runs'),'charged_microusd','SELECT') AS available`)
    ).rows[0]?.available === true
  );
}
// Trusted server-only mode, never an HTTP field. Production omits this option
// and retains the complete shared ledger. Local simulation must not spend the
// real provider's budget (including retained/deleted/unknown task reservations).
function localBudgetFilter(mode, alias = 'r') {
  if (mode === undefined) return null;
  if (!['local-mock', 'local-real'].includes(mode)) fail('invalid_configuration');
  const mock = `${alias}.generation_version ~ '^local-simulation-v1(/retry/[0-9a-f-]{36})?$'`;
  return mode === 'local-mock' ? mock : `NOT (${mock})`;
}
export async function getSignalGenerationDailyUsage({ pool, owner, budgetMode }) {
  ownerId(owner);
  const localFilter = localBudgetFilter(budgetMode);
  return transaction(
    pool,
    async (client) => {
      const enrichment = await candidateEnrichmentLedgerAvailable(client);
      return (
        await client.query(
          localFilter
            ? `WITH today AS (
      SELECT (statement_timestamp() AT TIME ZONE 'UTC')::date AS day
    ) SELECT today.day::text AS day,
      COALESCE(sum(r.charged_microusd),0)::text AS charged_microusd,
      COALESCE(sum(${generationBudgetSql('r')}),0)::text AS budget_used_microusd
      FROM today LEFT JOIN public.signal_generation_runs r
        ON r.budget_day=today.day AND r.owner_id=$1 AND ${localFilter}
      GROUP BY today.day`
            : enrichment
              ? `WITH today AS (
      SELECT (statement_timestamp() AT TIME ZONE 'UTC')::date AS day
    ), ledger AS (
      SELECT owner_id,budget_day,status,charged_microusd,reserved_microusd FROM public.signal_generation_runs
      UNION ALL
      SELECT owner_id,budget_day,status,charged_microusd,reserved_microusd FROM public.candidate_enrichment_runs
    ) SELECT today.day::text AS day,
      COALESCE(sum(r.charged_microusd),0)::text AS charged_microusd,
      COALESCE(sum(${generationBudgetSql('r')}),0)::text AS budget_used_microusd
      FROM today LEFT JOIN ledger r ON r.budget_day=today.day AND r.owner_id=$1
      GROUP BY today.day`
              : `WITH today AS (
      SELECT (statement_timestamp() AT TIME ZONE 'UTC')::date AS day
    ) SELECT today.day::text AS day,
      COALESCE(sum(r.charged_microusd),0)::text AS charged_microusd,
      COALESCE(sum(${generationBudgetSql('r')}),0)::text AS budget_used_microusd
      FROM today LEFT JOIN public.signal_generation_runs r
        ON r.budget_day=today.day AND r.owner_id=$1
      GROUP BY today.day`,
          [owner],
        )
      ).rows[0];
    },
    true,
  );
}

export async function listSignalGenerations({
  pool,
  owner,
  batchId,
  itemId,
  readOnly = false,
  legacyReadOnly = false,
}) {
  if (legacyReadOnly && !readOnly) fail('invalid_request');
  ownerId(owner);
  if (batchId !== undefined) uuid(batchId);
  if (itemId !== undefined) uuid(itemId);
  return transaction(
    pool,
    async (client) => {
      if (!readOnly) await expireRunning(client, owner, { batchId, itemId });
      return (
        await client.query(
          `SELECT ${legacyReadOnly ? legacyColumns : columns} FROM public.signal_generation_runs
    WHERE owner_id=$1 AND deleted_at IS NULL AND ($2::uuid IS NULL OR batch_id=$2) AND ($3::uuid IS NULL OR item_id=$3)
    ORDER BY created_at DESC,id DESC LIMIT 50`,
          [owner, batchId ?? null, itemId ?? null],
        )
      ).rows;
    },
    readOnly,
  );
}

/** Read linked task receipts without expiring leases or exposing private candidate content. */
export async function readSignalGenerationSummaries({ pool, owner, ids, legacyReadOnly = false }) {
  ownerId(owner);
  if (!Array.isArray(ids) || ids.length > 800) fail();
  const requestedIds = [...new Set(Array.from(ids, uuid))];
  if (!requestedIds.length) return [];
  return transaction(
    pool,
    async (client) => {
      const rows = (
        await client.query(
          `SELECT id,status,${legacyReadOnly ? 'NULL::text AS progress_phase' : 'progress_phase'},lease_until,
      CASE WHEN status='completed' AND jsonb_typeof(result->'candidates')='array'
        THEN jsonb_array_length(result->'candidates') ELSE NULL END AS candidate_count
      FROM public.signal_generation_runs
      WHERE owner_id=$1 AND id=ANY($2::uuid[]) AND deleted_at IS NULL`,
          [owner, requestedIds],
        )
      ).rows;
      const now = Date.now();
      return rows.map((row) => {
        const leaseUntil =
          row.lease_until === null ? Number.NaN : new Date(row.lease_until).getTime();
        const status =
          row.status === 'running' && (!Number.isFinite(leaseUntil) || leaseUntil <= now)
            ? 'unknown'
            : row.status;
        return {
          id: row.id,
          status,
          progress_phase: row.progress_phase ?? null,
          candidate_count:
            status === 'completed' &&
            Number.isSafeInteger(row.candidate_count) &&
            row.candidate_count >= 0
              ? row.candidate_count
              : null,
        };
      });
    },
    true,
  );
}
function validateQueueFence(owner, id, queuedAt) {
  uuid(id);
  ownerId(owner);
  if (
    typeof queuedAt !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(queuedAt) ||
    !Number.isFinite(Date.parse(queuedAt)) ||
    new Date(queuedAt).toISOString() !== queuedAt
  )
    fail();
}

async function generationCapacity(client) {
  const enrichment = await candidateEnrichmentLedgerAvailable(client);
  const active = (
    await client.query(
      enrichment
        ? `SELECT
          (SELECT count(*) FROM public.signal_generation_runs WHERE status IN ('running','unknown','cancelled') AND lease_until>clock_timestamp()) +
          (SELECT count(*) FROM public.candidate_enrichment_runs WHERE status IN ('running','unknown') AND lease_until>clock_timestamp()) AS n`
        : `SELECT count(*)::integer AS n FROM public.signal_generation_runs
      WHERE status IN ('running','unknown','cancelled') AND lease_until>clock_timestamp()`,
    )
  ).rows[0];
  return { enrichment, busy: active.n > 0 };
}

/** Advisory only. The worker must still claim the dispatch and budget under the lock. */
export async function readSignalGenerationQueueState({ pool, owner, id, queuedAt }) {
  validateQueueFence(owner, id, queuedAt);
  return transaction(
    pool,
    async (client) => {
      const current = await client.query(
        `SELECT 1 FROM public.signal_generation_runs
        WHERE id=$1 AND owner_id=$2 AND status='pending' AND deleted_at IS NULL
          AND progress_phase='queued' AND progress_at=$3::timestamptz`,
        [id, owner, queuedAt],
      );
      if (!current.rows.length) return 'stale';
      return (await generationCapacity(client)).busy ? 'busy' : 'ready';
    },
    true,
  );
}

export async function claimSignalGeneration({
  pool,
  owner,
  id,
  currentLimits,
  queuedAt,
  budgetMode,
}) {
  const localFilter = localBudgetFilter(budgetMode);
  object(currentLimits, ['batchLimitMicrousd', 'dailyLimitMicrousd'], 'invalid_configuration');
  integer(currentLimits.batchLimitMicrousd);
  integer(currentLimits.dailyLimitMicrousd);
  return transaction(pool, async (client) => {
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('generation:capacity-and-budget',0))",
    );
    let row = await run(client, owner, id, true);
    if (row.deleted_at) fail('not_found');
    if (row.status === 'running') {
      row =
        (
          await client.query(
            `UPDATE public.signal_generation_runs SET status='unknown',error_code='outcome_unknown',finished_at=clock_timestamp()
        WHERE id=$1 AND lease_until<=clock_timestamp() RETURNING ${columns}`,
            [id],
          )
        ).rows[0] ?? row;
    }
    if (row.status !== 'pending') return { claimed: false, run: row };
    // Queue timestamps are millisecond-precision, strictly increasing dispatch
    // fences. Once queued, only that dispatch may claim the task atomically.
    if (row.progress_phase === 'queued' || queuedAt !== undefined) {
      const current = (
        await client.query(`SELECT $1::timestamptz = $2::timestamptz AS current`, [
          row.progress_at,
          queuedAt ?? null,
        ])
      ).rows[0].current;
      if (row.progress_phase !== 'queued' || !current) return { claimed: false, run: row };
    }
    const { enrichment, busy } = await generationCapacity(client);
    if (busy) fail('worker_busy');
    const day = (
      await client.query("SELECT (clock_timestamp() AT TIME ZONE 'UTC')::date::text AS day")
    ).rows[0].day;
    // AI reservations are a separate ledger, not a claim about parser/provider bills.
    const usage = (
      await client.query(
        localFilter
          ? `SELECT
      COALESCE(sum(${generationBudgetSql('r')}) FILTER (WHERE r.budget_day=$1::date),0)::text AS daily,
      COALESCE(sum(${generationBudgetSql('r')}) FILTER (WHERE r.batch_id=$2),0)::text AS batch
      FROM public.signal_generation_runs r WHERE ${localFilter}`
          : enrichment
            ? `SELECT
      (SELECT COALESCE(sum(${generationBudgetSql('')}),0) FROM public.signal_generation_runs WHERE budget_day=$1::date) +
      (SELECT COALESCE(sum(${generationBudgetSql('')}),0) FROM public.candidate_enrichment_runs WHERE budget_day=$1::date) AS daily,
      (SELECT COALESCE(sum(${generationBudgetSql('')}),0) FROM public.signal_generation_runs WHERE batch_id=$2) +
      (SELECT COALESCE(sum(${generationBudgetSql('e')}),0) FROM public.candidate_enrichment_runs e JOIN public.signal_generation_runs g ON g.id=e.run_id WHERE g.batch_id=$2) AS batch`
            : `SELECT
      COALESCE(sum(${generationBudgetSql('')}) FILTER (WHERE budget_day=$1::date),0)::text AS daily,
      COALESCE(sum(${generationBudgetSql('')}) FILTER (WHERE batch_id=$2),0)::text AS batch
      FROM public.signal_generation_runs`,
        [day, row.batch_id],
      )
    ).rows[0];
    const reserve = BigInt(row.configuration.reserveMicrousd);
    if (
      BigInt(usage.daily) + reserve >
        BigInt(Math.min(row.configuration.dailyLimitMicrousd, currentLimits.dailyLimitMicrousd)) ||
      BigInt(usage.batch) + reserve >
        BigInt(Math.min(row.configuration.batchLimitMicrousd, currentLimits.batchLimitMicrousd))
    )
      fail('budget_exceeded');
    row = (
      await client.query(
        `UPDATE public.signal_generation_runs SET status='running',lease_token=$2,
      lease_until=clock_timestamp()+interval '32 minutes',budget_day=$3,reserved_microusd=$4,
      progress_phase='preparing',progress_at=clock_timestamp(),started_at=clock_timestamp()
      WHERE id=$1 AND status='pending' RETURNING ${columns}`,
        [id, randomUUID(), day, reserve.toString()],
      )
    ).rows[0];
    return { claimed: true, run: row };
  });
}
// Catalog GET failures can share a diagnostic with a failed generation POST.
// The executor must also supply explicit evidence that no model call started.
export function isGenerationCatalogFailureCode(code) {
  return [
    'generation_timeout',
    'generation_provider_rejected',
    'generation_network_error',
    'generation_dns_failed',
    'generation_blocked_target',
    'generation_redirect_blocked',
    'generation_response_too_large',
    'generation_invalid_response',
    'generation_invalid_model',
    'generation_capability_failed',
    'generation_sdk_error',
  ].includes(code);
}
export async function finishSignalGeneration({
  pool,
  owner,
  id,
  token,
  outcome,
  result,
  chargedMicrousd = 0,
  providerCostMicrousd,
  providerNotInvoked,
  providerRejected,
  errorCode = null,
}) {
  uuid(token);
  integer(chargedMicrousd);
  if (providerCostMicrousd !== undefined) integer(providerCostMicrousd);
  // Trusted executor evidence, never a client-supplied billing override. Do not
  // infer this from a zero estimate, an error message or an expired lease.
  const release = providerNotInvoked !== undefined || providerRejected !== undefined;
  if (release) {
    const noCall =
      providerNotInvoked === true &&
      providerRejected === undefined &&
      (errorCode === 'preflight_failed' || isGenerationCatalogFailureCode(errorCode));
    const refused =
      providerRejected === true &&
      providerNotInvoked === undefined &&
      errorCode === 'generation_provider_rejected';
    if (
      (!noCall && !refused) ||
      outcome !== 'failed' ||
      chargedMicrousd !== 0 ||
      providerCostMicrousd !== undefined ||
      result !== undefined
    )
      fail();
  }
  if (
    !['completed', 'failed', 'unknown'].includes(outcome) ||
    (errorCode !== null &&
      (typeof errorCode !== 'string' || !/^[a-z][a-z0-9_]{0,79}$/.test(errorCode)))
  )
    fail();
  const retainRejected =
    outcome === 'failed' && errorCode === 'generation_invalid_output' && result !== undefined;
  const safeResult =
    outcome === 'completed' || retainRejected ? bounded(result, 512000, 'invalid_result') : null;
  if ((outcome === 'completed' || retainRejected) && safeResult?.classification !== 'private')
    fail('invalid_result');
  if (
    safeResult &&
    (retainRejected ||
      Object.hasOwn(safeResult, 'validation_version') ||
      Object.hasOwn(safeResult, 'rejected'))
  )
    validateAssessedResult(safeResult, outcome);
  return transaction(pool, async (client) => {
    const row = await run(client, owner, id, true);
    if (row.lease_token !== token) fail('stale_attempt');
    if (
      safeResult &&
      (Object.hasOwn(row.snapshot ?? {}, 'topics') ||
        Object.hasOwn(row.snapshot ?? {}, 'output_contract') ||
        (Array.isArray(safeResult.candidates) &&
          safeResult.candidates.some(
            (candidate) =>
              candidate &&
              (Object.hasOwn(candidate, 'topic_ids') ||
                Object.hasOwn(candidate, 'signal_type') ||
                Object.hasOwn(candidate, 'resources')),
          ))) &&
      safeResult.validation_version !== 1
    )
      fail('invalid_result');
    if (safeResult?.validation_version === 1) validateSavedCandidates(safeResult, row.snapshot);
    if (row.status !== 'running') {
      if (
        row.status === outcome &&
        JSON.stringify(canonical(row.result)) === JSON.stringify(safeResult) &&
        row.error_code === errorCode
      )
        return row;
      fail('stale_attempt');
    }
    const live = (
      await client.query('SELECT $1::timestamptz>clock_timestamp() AS live', [row.lease_until])
    ).rows[0].live;
    if (!live) fail('stale_attempt');
    const charged = release
      ? 0n
      : providerCostMicrousd !== undefined
        ? BigInt(providerCostMicrousd)
        : BigInt(chargedMicrousd) > BigInt(row.reserved_microusd)
          ? BigInt(chargedMicrousd)
          : BigInt(row.reserved_microusd);
    return (
      await client.query(
        `UPDATE public.signal_generation_runs SET status=$2,result=$3::jsonb,
      error_code=$4,charged_microusd=$5,finished_at=clock_timestamp() WHERE id=$1 RETURNING ${columns}`,
        [
          id,
          outcome,
          safeResult === null ? null : JSON.stringify(safeResult),
          errorCode,
          charged.toString(),
        ],
      )
    ).rows[0];
  });
}
export async function cancelSignalGeneration({ pool, owner, id }) {
  return transaction(pool, async (client) => {
    const row = await run(client, owner, id, true);
    if (!['pending', 'running'].includes(row.status)) return row;
    // Keep the original lease and reservation: the external call may still finish.
    return (
      await client.query(
        `UPDATE public.signal_generation_runs SET status='cancelled',finished_at=clock_timestamp()
      WHERE id=$1 RETURNING ${columns}`,
        [id],
      )
    ).rows[0];
  });
}

export async function deleteSignalGeneration({ pool, owner, id }) {
  return transaction(pool, async (client) => {
    uuid(id);
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [id]);
    await expireRunning(client, owner, { id });
    const row = await run(client, owner, id, true);
    if (row.deleted_at) return { id: row.id, deleted: true };
    const active = (
      await client.query('SELECT $1::timestamptz>clock_timestamp() AS active', [row.lease_until])
    ).rows[0].active;
    // Unknown outcomes are handled as failed tasks once the original execution
    // lease ends. Soft deletion preserves the uncertainty, budget and dedup key.
    if (row.status === 'running' || (['unknown', 'cancelled'].includes(row.status) && active))
      fail('task_active');
    await client.query(
      `UPDATE public.signal_generation_runs
      SET deleted_at=clock_timestamp(),status=CASE WHEN status='pending' THEN 'cancelled' ELSE status END,
      finished_at=COALESCE(finished_at,clock_timestamp()) WHERE id=$1`,
      [id],
    );
    return { id: row.id, deleted: true };
  });
}

export async function queueSignalGeneration({ pool, owner, id }) {
  return transaction(pool, async (client) => {
    const row = await run(client, owner, id, true);
    if (row.deleted_at) fail('not_found');
    if (row.status !== 'pending') return row;
    return (
      await client.query(
        `UPDATE public.signal_generation_runs
      SET progress_phase='queued',progress_at=greatest(
        date_trunc('milliseconds',clock_timestamp()),
        date_trunc('milliseconds',progress_at)+interval '1 millisecond')
      WHERE id=$1 RETURNING ${columns}`,
        [id],
      )
    ).rows[0];
  });
}

// The same committed attempt owns progress and completion. A late/stale worker
// cannot move a terminal task or overwrite another attempt's progress.
export async function updateSignalGenerationProgress({ pool, owner, id, token, phase }) {
  uuid(token);
  const phases = ['preparing', 'generating', 'validating', 'saving'];
  if (!phases.includes(phase) || phase === 'preparing') fail();
  return transaction(pool, async (client) => {
    const row = await run(client, owner, id, true);
    if (
      row.deleted_at ||
      row.status !== 'running' ||
      row.lease_token !== token ||
      phases.indexOf(phase) < phases.indexOf(row.progress_phase)
    )
      fail('stale_attempt');
    const result = await client.query(
      `UPDATE public.signal_generation_runs
      SET progress_phase=$3,progress_at=clock_timestamp()
      WHERE id=$1 AND lease_token=$2 AND lease_until>clock_timestamp() RETURNING id`,
      [id, token, phase],
    );
    if (!result.rows.length) fail('stale_attempt');
  });
}

export async function failQueuedSignalGeneration({ pool, owner, id, queuedAt, errorCode }) {
  if (errorCode !== undefined && errorCode !== 'budget_exceeded') fail();
  return transaction(pool, async (client) => {
    await run(client, owner, id, true);
    await client.query(
      `UPDATE public.signal_generation_runs SET status='failed',
      error_code=$3,finished_at=clock_timestamp()
      WHERE id=$1 AND status='pending' AND deleted_at IS NULL
        AND progress_phase='queued' AND progress_at=$2::timestamptz
        AND started_at IS NULL AND lease_token IS NULL AND lease_until IS NULL AND budget_day IS NULL
        AND reserved_microusd=0 AND charged_microusd=0`,
      [id, queuedAt ?? null, errorCode ?? 'generation_dispatch_failed'],
    );
  });
}

/** Explicitly end one never-claimed dispatch without changing any execution or accounting data. */
export async function resolveQueuedSignalGeneration({ pool, owner, id, queuedAt }) {
  validateQueueFence(owner, id, queuedAt);
  return transaction(pool, async (client) => {
    // Compare the dispatch fence in PostgreSQL, without losing timestamp precision
    // when pg decodes progress_at as a JavaScript Date. The row lock serializes
    // this decision with claims, requeues, cancellation and completion.
    const locked = (
      await client.query(
        `SELECT ${columns},progress_at=$3::timestamptz AS queued_matches
      FROM public.signal_generation_runs WHERE id=$1 AND owner_id=$2 FOR UPDATE`,
        [id, owner, queuedAt],
      )
    ).rows[0];
    if (!locked || locked.deleted_at) fail('not_found');
    const { queued_matches: matches, ...row } = locked;
    if (!matches) fail('stale_attempt');
    if (
      row.status === 'running' ||
      row.started_at !== null ||
      row.lease_token !== null ||
      row.lease_until !== null ||
      row.budget_day !== null ||
      row.reserved_microusd !== '0' ||
      row.charged_microusd !== '0'
    )
      fail('task_active');
    if (row.progress_phase !== 'queued') fail('stale_attempt');
    if (
      row.status === 'failed' &&
      ['generation_dispatch_failed', 'budget_exceeded'].includes(row.error_code)
    )
      return row;
    if (row.status !== 'pending') fail('stale_attempt');
    const resolved = (
      await client.query(
        `UPDATE public.signal_generation_runs
      SET status='failed',error_code='generation_dispatch_failed',finished_at=clock_timestamp()
      WHERE id=$1 AND owner_id=$2 AND status='pending' AND deleted_at IS NULL
        AND progress_phase='queued' AND progress_at=$3::timestamptz
        AND started_at IS NULL AND lease_token IS NULL AND lease_until IS NULL AND budget_day IS NULL
        AND reserved_microusd=0 AND charged_microusd=0 RETURNING ${columns}`,
        [id, owner, queuedAt],
      )
    ).rows[0];
    if (!resolved) fail('stale_attempt');
    return resolved;
  });
}
