import { randomUUID } from 'node:crypto';
import { defaultInsightWindowDays, insightWindowDays } from './insight-window.mjs';
import { validInsightBudgetCalculation } from './automation-budget-calculation.mjs';
import { automationConfigDeletionAvailable } from './automation-role.mjs';
import {
  AutomationError,
  automationFail as fail,
  automationUuid,
  automationText,
  automationExact,
  normalizeAutomationConfig,
  automationSlot,
  nextAutomationTime,
  automationStableId,
} from './automation-contract.mjs';
export { AutomationError } from './automation-contract.mjs';
export class AutomationBudgetError extends AutomationError {
  constructor(code, budget) {
    super(code);
    this.name = 'AutomationBudgetError';
    this.budget = budget;
  }
}
const configColumns = 'id,owner_id,revision,config,enabled,next_run_at,created_at,updated_at';
async function configShape(client) {
  const canDelete = await automationConfigDeletionAvailable(client);
  return {
    canDelete,
    columns: canDelete ? `${configColumns},deleted_at` : configColumns,
    active: canDelete ? ' AND deleted_at IS NULL' : '',
  };
}
const runColumns =
  'id,config_id,owner_id,config_revision,snapshot,slot,trigger,status,phase,result,frozen_inputs,error_code,lease_token,lease_until,budget_day,reserved_microusd,charged_microusd,cost_source,publication_status,published_at,created_at,started_at,finished_at';
// Dashboard polling must not transfer worker snapshots or complete report/source
// results. Project small public metadata in PostgreSQL, before network transfer.
const publicRunColumns = `id,status,phase,error_code,created_at,finished_at,
  charged_microusd,cost_source,publication_status,
  CASE WHEN snapshot->>'kind'='topic_insight' AND status='failed' AND error_code='budget_exceeded'
    AND result #>> '{providerDiagnostic,code}'='budget_exceeded' AND reserved_microusd BETWEEN 1 AND 50000000
    THEN to_jsonb(reserved_microusd) END AS reserved_microusd,
  jsonb_build_object('name',snapshot->'name','kind',snapshot->'kind',
    'publicationMode',CASE WHEN snapshot->>'publicationMode'='automatic'
      AND snapshot->>'kind'='source_collection' THEN 'automatic' ELSE 'manual' END)
    || CASE WHEN snapshot @> '{"kind":"source_collection","publicationMode":"automatic","autoVerify":true}'
      THEN '{"autoVerify":true}'::jsonb ELSE '{}'::jsonb END AS snapshot`;
// Match the bounded, first-valid-receipt-per-item presentation reader. Only
// scalar counts leave PostgreSQL; raw diagnostics remain detail-only.
const sourceReceiptCount = (phase, code) => `(
  SELECT count(*) FROM (
    SELECT DISTINCT ON (receipt->>'itemId') receipt
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(result->'sourceFailures')='array'
      THEN result->'sourceFailures' ELSE '[]'::jsonb END) WITH ORDINALITY AS receipts(receipt,position)
    WHERE position<=24 AND jsonb_typeof(receipt->'itemId')='string'
      AND length(receipt->>'itemId')=36
      AND receipt->>'itemId' ~ '^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$'
      AND ((receipt->>'phase'='create_candidate' AND receipt->>'code' IN
        ('duplicate_source','source_unavailable','cancelled','profile_not_ready','revision_conflict',
         'capability_failed','invalid_configuration','invalid_snapshot','invalid_request',
         'budget_exceeded','task_deleted','request_id_conflict','not_configured','database_unavailable'))
        OR (receipt->>'phase'='import_source' AND receipt->>'code' IN
        ('fetch_failed','parse_failed','unsupported_content','limit_exceeded','ocr_required',
         'source_unavailable','cancelled','import_failed','outcome_unknown')))
    ORDER BY receipt->>'itemId',position
  ) valid WHERE receipt->>'phase'='${phase}' AND receipt->>'code'='${code}'
)`;
const runSummaryResult = `CASE WHEN result IS NULL THEN NULL ELSE jsonb_build_object(
  'generationIds',COALESCE((
    SELECT jsonb_agg(ids.value ORDER BY ids.first_seen) FROM (
      SELECT value,min(ordinality) AS first_seen
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(result->'generationIds')='array'
        THEN result->'generationIds' ELSE '[]'::jsonb END) WITH ORDINALITY
      WHERE jsonb_typeof(value)='string'
        AND value #>> '{}' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      GROUP BY value ORDER BY first_seen LIMIT 8
    ) ids
  ),'[]'::jsonb),
  'failed',CASE WHEN result->'failed' IN (SELECT to_jsonb(n) FROM generate_series(0,24) n)
    THEN result->'failed' ELSE NULL END,
  'skipped',CASE WHEN result->'skipped' IN (SELECT to_jsonb(n) FROM generate_series(0,24) n)
    THEN result->'skipped' ELSE NULL END,
  'unknown',CASE WHEN result->'unknown' IN (SELECT to_jsonb(n) FROM generate_series(0,24) n)
    THEN result->'unknown'
    WHEN jsonb_typeof(result->'sourceFailures')='array'
      THEN to_jsonb(${sourceReceiptCount('import_source', 'outcome_unknown')}) ELSE NULL END,
  'duplicateSourceCount',${sourceReceiptCount('create_candidate', 'duplicate_source')},
  'discoveryRejection',CASE WHEN jsonb_typeof(result->'discoveryRejection')='object'
    AND result->'discoveryRejection'->'version'='1'::jsonb
    AND result->'discoveryRejection'->>'accounting'='request_rejected'
    AND result->'discoveryRejection'->'httpStatus' IN
      ('400'::jsonb,'401'::jsonb,'402'::jsonb,'403'::jsonb,'404'::jsonb,'405'::jsonb,
       '413'::jsonb,'415'::jsonb,'422'::jsonb,'429'::jsonb)
    THEN jsonb_build_object('version',1,'accounting','request_rejected',
      'httpStatus',result->'discoveryRejection'->'httpStatus') ELSE NULL END,
  'discovery',CASE WHEN jsonb_typeof(result->'discovery')='object' THEN jsonb_build_object(
    'articleCount',CASE WHEN jsonb_typeof(result->'discovery'->'articles')='array'
      THEN jsonb_array_length(result->'discovery'->'articles') ELSE NULL END,
    'duplicates',CASE WHEN jsonb_typeof(result->'discovery'->'duplicates')='number'
      THEN result->'discovery'->'duplicates' ELSE NULL END,
    'rejected',CASE WHEN jsonb_typeof(result->'discovery'->'rejected')='number'
      THEN result->'discovery'->'rejected' ELSE NULL END
  ) ELSE NULL END
) END AS result`;
const publicRunDto = (row) => ({ ...row, charged_microusd: Number(row.charged_microusd) });
const dto = (row) =>
  row
    ? {
        ...row,
        config_snapshot: row.snapshot,
        reserved_microusd: Number(row.reserved_microusd),
        charged_microusd: Number(row.charged_microusd),
      }
    : null;
// A source run can have an unknown downstream import/dispatch outcome even when
// its one fenced discovery call has a settled provider receipt. That uncertainty
// must not reserve discovery money again; imports/generation have separate ledgers.
// Keep the conservative reservation for every live or financially unknown run.
// JSONB equality avoids unsafe casts and accepts only the exact integer charge.
export const settledUnknownDiscoverySql = `status='unknown'
    AND phase IN ('source_failed','candidate_tasks_queued')
    AND snapshot->>'kind'='source_collection'
    AND jsonb_typeof(snapshot->'discovery')='object'
    AND lease_token IS NULL AND lease_until IS NULL AND finished_at IS NOT NULL
    AND cost_source='provider'
    AND result->>'discoveryCostSource'='provider'
    AND jsonb_typeof(result->'discoveryCostMicrousd')='number'
    AND charged_microusd>=0
    AND result->'discoveryCostMicrousd'=to_jsonb(charged_microusd)`;
const automationBudgetUsageSql = `SELECT COALESCE(sum(CASE
  WHEN ${settledUnknownDiscoverySql} THEN charged_microusd
  WHEN status IN ('running','unknown')
  THEN greatest(reserved_microusd,charged_microusd)
  ELSE charged_microusd END),0) AS used
  FROM public.automation_runs
  WHERE budget_day=$1::date AND ($2::uuid IS NULL OR id<>$2::uuid)`;
async function budgetDay(client) {
  const day = (
    await client.query(
      "SELECT to_char((clock_timestamp() AT TIME ZONE 'UTC')::date,'YYYY-MM-DD') AS budget_day",
    )
  ).rows[0]?.budget_day;
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) fail('database_unavailable');
  return day;
}
async function budgetUsage(client, day, excludeId = null) {
  const value = (await client.query(automationBudgetUsageSql, [day, excludeId])).rows[0]?.used;
  if (value === null || value === undefined) fail('database_unavailable');
  const used = Number(value);
  if (!Number.isSafeInteger(used) || used < 0) fail('database_unavailable');
  return used;
}
async function transaction(pool, work) {
  let client,
    committing = false;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    await client.query('SET LOCAL search_path=pg_catalog,pg_temp');
    await client.query("SET LOCAL lock_timeout='5s'");
    await client.query("SET LOCAL statement_timeout='15s'");
    await client.query("SET LOCAL idle_in_transaction_session_timeout='20s'");
    const result = await work(client);
    committing = true;
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client?.query('ROLLBACK').catch(() => {});
    if (error instanceof AutomationError) throw error;
    fail(committing ? 'commit_unknown' : 'database_unavailable');
  } finally {
    client?.release();
  }
}
const lock = (client, id) =>
  client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`automation:${id}`]);
export async function saveAutomationConfig({ pool, owner, request }) {
  owner = automationText(owner);
  automationExact(request, ['id', 'expectedRevision', 'config', 'consent']);
  const id = automationUuid(request.id),
    config = normalizeAutomationConfig(request.config);
  if (
    request.consent !== true ||
    !Number.isSafeInteger(request.expectedRevision) ||
    request.expectedRevision < 0
  )
    fail();
  // Enabling a schedule never runs it immediately. The first slot is the next UTC day/week.
  const nextRun = config.enabled ? nextAutomationTime(config.frequency, new Date()) : null;
  return transaction(pool, async (client) => {
    await lock(client, `owner:${owner}`);
    await lock(client, id);
    const shape = await configShape(client);
    const existing = (
      await client.query(`SELECT ${shape.columns} FROM public.automation_configs WHERE id=$1`, [id])
    ).rows[0];
    if (existing && (existing.owner_id !== owner || existing.deleted_at)) fail('not_found');
    if ((existing?.revision ?? 0) !== request.expectedRevision) fail('revision_conflict');
    if (!existing) {
      const count = (
        await client.query(
          `SELECT count(*)::integer AS count FROM public.automation_configs WHERE owner_id=$1${shape.active}`,
          [owner],
        )
      ).rows[0].count;
      if (count >= 50) fail('config_limit');
      return (
        await client.query(
          `INSERT INTO public.automation_configs(id,owner_id,revision,config,enabled,next_run_at) VALUES($1,$2,1,$3::jsonb,$4,$5::timestamptz) RETURNING ${shape.columns}`,
          [id, owner, JSON.stringify(config), config.enabled, nextRun],
        )
      ).rows[0];
    }
    return (
      await client.query(
        `UPDATE public.automation_configs SET revision=revision+1,config=$3::jsonb,enabled=$4,next_run_at=$5::timestamptz,updated_at=clock_timestamp() WHERE id=$1 AND owner_id=$2${shape.active} RETURNING ${shape.columns}`,
        [id, owner, JSON.stringify(config), config.enabled, nextRun],
      )
    ).rows[0];
  });
}
export async function deleteAutomationConfig({ pool, owner, request }) {
  owner = automationText(owner);
  automationExact(request, ['id', 'expectedRevision', 'consent']);
  const id = automationUuid(request.id);
  if (
    request.consent !== true ||
    !Number.isSafeInteger(request.expectedRevision) ||
    request.expectedRevision < 1
  )
    fail();
  return transaction(pool, async (client) => {
    await lock(client, `owner:${owner}`);
    await lock(client, id);
    const shape = await configShape(client);
    if (!shape.canDelete) fail('config_deletion_unavailable');
    const existing = (
      await client.query(
        `SELECT ${shape.columns} FROM public.automation_configs WHERE id=$1 AND owner_id=$2 FOR UPDATE`,
        [id, owner],
      )
    ).rows[0];
    if (!existing) fail('not_found');
    if (existing.deleted_at) {
      if (existing.revision !== request.expectedRevision + 1) fail('revision_conflict');
      return { id: existing.id, revision: existing.revision, deleted_at: existing.deleted_at };
    }
    if (existing.revision !== request.expectedRevision) fail('revision_conflict');
    // Finished, lease-free unknown outcomes remain in history for reconciliation;
    // hiding their configuration must not rewrite their status, results or costs.
    // Unfinished unknowns and even malformed/stale leases still block deletion.
    // Enqueue and scheduler use the same config lock, so no new task can race this check.
    if (
      (
        await client.query(
          "SELECT 1 FROM public.automation_runs WHERE config_id=$1 AND (status IN ('queued','running') OR (status='unknown' AND finished_at IS NULL) OR lease_token IS NOT NULL OR lease_until IS NOT NULL) LIMIT 1",
          [id],
        )
      ).rows.length
    )
      fail('config_in_use');
    return (
      await client.query(
        "UPDATE public.automation_configs SET deleted_at=clock_timestamp(),enabled=false,config=jsonb_set(config,'{enabled}','false'::jsonb),next_run_at=NULL,revision=revision+1,updated_at=clock_timestamp() WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL RETURNING id,revision,deleted_at",
        [id, owner],
      )
    ).rows[0];
  });
}
export async function readAutomationDashboard({ pool, owner, includeSchedule = false }) {
  owner = automationText(owner);
  return transaction(pool, async (client) => {
    const shape = await configShape(client);
    return {
      configDeletionAvailable: shape.canDelete,
      ...(includeSchedule
        ? {
            schedule: (
              await client.query(
                `WITH due AS (
           SELECT config->>'kind' AS kind, count(*)::int AS waiting,
             extract(epoch FROM now()-min(next_run_at))::int AS "oldestWaitSeconds"
           FROM public.automation_configs
           WHERE owner_id=$1 AND enabled AND next_run_at<=now()${shape.active} GROUP BY 1
         ), skipped AS (
           SELECT snapshot->>'kind' AS kind, count(*)::int AS "budgetSkippedToday"
           FROM public.automation_runs
           WHERE owner_id=$1 AND trigger='scheduled' AND status='failed'
             AND error_code IN ('budget_exceeded','discovery_daily_budget_exceeded','discovery_batch_budget_exceeded','insight_daily_budget_exceeded','insight_batch_budget_exceeded')
             AND finished_at>=date_trunc('day',now(),'UTC') GROUP BY 1
         ) SELECT kind, coalesce(waiting,0) AS waiting, coalesce("oldestWaitSeconds",0) AS "oldestWaitSeconds",
             coalesce("budgetSkippedToday",0) AS "budgetSkippedToday"
           FROM due FULL JOIN skipped USING (kind)`,
                [owner],
              )
            ).rows,
          }
        : {}),
      configs: (
        await client.query(
          `SELECT ${shape.columns} FROM public.automation_configs WHERE owner_id=$1${shape.active} ORDER BY created_at DESC LIMIT 50`,
          [owner],
        )
      ).rows,
      runs: (
        await client.query(
          `SELECT ${publicRunColumns},${runSummaryResult},
            CASE WHEN status='failed' AND snapshot->>'kind'='topic_insight' THEN
              jsonb_path_query_first(COALESCE(frozen_inputs->'insightBudget',result->'insightBudget'),
                'strict $ ? (@.version == 1).estimatedMicrousd ? (@.type() == "number" && @ >= 0 && @ <= 9007199254740991 && @ == @.floor())',
                '{}'::jsonb,true)
            END AS insight_estimated_microusd
           FROM public.automation_runs WHERE owner_id=$1 ORDER BY created_at DESC LIMIT 100`,
          [owner],
        )
      ).rows.map(publicRunDto),
    };
  });
}
/** Owner-scoped parent receipts for a page of import batches. The two service
 * roles do not have access to each other's tables. */
export async function readRecoverableAutomationImportBatches({ pool, owner, batchIds }) {
  owner = automationText(owner);
  if (!Array.isArray(batchIds) || batchIds.length > 50) fail();
  const ids = [...new Set(batchIds.map(automationUuid))];
  if (!ids.length) return [];
  return transaction(pool, async (client) => {
    const { rows } = await client.query(
      `SELECT r.id AS "runId", ref.batch_id AS "batchId", ref.item_id AS "itemId",
        ref.primary_id AS "primaryId", ref.attempt
       FROM public.automation_runs r
       CROSS JOIN LATERAL (
         SELECT COALESCE(r.result->>'batchId',left(encode(sha256(convert_to(
           '{"runId":"' || r.id::text || '","kind":"import"}','UTF8')),'hex'),32)::uuid::text)
           AS batch_id, NULL::text AS item_id, NULL::text AS primary_id, NULL::int AS attempt
         UNION ALL
         SELECT f->>'batchId', f->>'itemId', f->>'primaryItemId',
           (row_number() OVER (PARTITION BY f->>'primaryItemId' ORDER BY ord)-1)::int
         FROM jsonb_array_elements(CASE WHEN jsonb_typeof(r.result->'sourceFallbacks')='array'
           THEN r.result->'sourceFallbacks' ELSE '[]'::jsonb END) WITH ORDINALITY AS receipts(f,ord)
       ) ref
       WHERE r.owner_id=$1 AND r.snapshot->>'kind'='source_collection'
         AND r.status IN ('completed','failed','unknown') AND r.finished_at IS NOT NULL
         AND r.lease_token IS NULL AND r.lease_until IS NULL AND ref.batch_id=ANY($2::text[])`,
      [owner, ids],
    );
    // Recompute each identity with the same function as the creator. Fallbacks
    // are pinned before batch creation, so a missing itemId can still identify
    // that single-URL batch after loss of the create acknowledgement.
    return rows.flatMap(({ runId, batchId, itemId, primaryId, attempt }) => {
      const expected =
        attempt === null
          ? automationStableId({ runId, kind: 'import' })
          : automationStableId({ runId, itemId: primaryId, kind: 'import_fallback', attempt });
      return expected === batchId ? [{ runId, batchId, itemId }] : [];
    });
  });
}
export async function readAutomationRunDetail({ pool, owner, id }) {
  owner = automationText(owner);
  id = automationUuid(id);
  return transaction(pool, async (client) => {
    const row = (
      await client.query(
        `SELECT ${publicRunColumns}, CASE
          WHEN snapshot->>'kind'='topic_insight' AND jsonb_typeof(frozen_inputs->'insightBudget')='object'
          THEN COALESCE(result,'{}'::jsonb)||jsonb_build_object('insightBudget',frozen_inputs->'insightBudget')
          ELSE result END AS result FROM public.automation_runs WHERE id=$1 AND owner_id=$2`,
        [id, owner],
      )
    ).rows[0];
    if (!row) fail('not_found');
    return publicRunDto(row);
  });
}
// Existing saved schedules adopt the weekly edition on their next run. Persisted runs keep
// their original snapshot for replay, publication and accounting.
function nextRunConfig(config) {
  const validated = normalizeAutomationConfig(config);
  return validated.kind === 'topic_insight' && validated.topicIds.length
    ? { ...validated, frequency: 'weekly', topicIds: [] }
    : config;
}
async function enqueue(client, config, { id, slot, trigger }) {
  const existing = (
    await client.query(
      `SELECT ${runColumns} FROM public.automation_runs WHERE id=$1 OR (config_id=$2 AND slot=$3)`,
      [id, config.id, slot],
    )
  ).rows[0];
  if (existing) {
    if (
      existing.owner_id !== config.owner_id ||
      existing.config_id !== config.id ||
      existing.slot !== slot
    )
      fail('request_id_conflict');
    return { run: dto(existing), created: false };
  }
  if (config.config.kind === 'topic_insight' && config.config.frequency !== 'manual') {
    const { frequency, insightWindowDays = defaultInsightWindowDays } = config.config;
    const weekly = frequency === 'weekly';
    const period = weekly ? 'week' : 'day';
    // Keep the existing lock across manual and scheduled creation, including rolling deployments.
    await lock(client, 'weekly-insight');
    const taken = await client.query(
      `SELECT 1 FROM public.automation_runs
       WHERE snapshot->>'kind'='topic_insight'
         AND (CASE WHEN snapshot->'topicIds' <> '[]'::jsonb THEN 'weekly' ELSE snapshot->>'frequency' END)=$1
         AND COALESCE(snapshot->'insightWindowDays',to_jsonb($3::int))=to_jsonb($2::int)
         AND created_at >= (date_trunc('${period}', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')
         AND created_at < ((date_trunc('${period}', now() AT TIME ZONE 'UTC') + interval '1 ${period}') AT TIME ZONE 'UTC')
         AND status IN ('queued','running','completed','unknown') LIMIT 1`,
      [frequency, insightWindowDays, defaultInsightWindowDays],
    );
    if (taken.rows.length)
      fail(weekly ? 'insight_week_already_taken' : 'insight_day_already_taken');
  }
  await client.query(
    "UPDATE public.automation_runs SET status='unknown',phase='outcome_unknown',error_code='outcome_unknown',finished_at=clock_timestamp(),lease_token=NULL,lease_until=NULL WHERE config_id=$1 AND ((status='running' AND lease_until<clock_timestamp()) OR (status='queued' AND created_at<clock_timestamp()-interval '2 hours'))",
    [config.id],
  );
  if (
    (
      await client.query(
        "SELECT 1 FROM public.automation_runs WHERE config_id=$1 AND status IN ('queued','running') LIMIT 1",
        [config.id],
      )
    ).rows.length
  )
    fail('task_active');
  const run = (
    await client.query(
      `INSERT INTO public.automation_runs(id,config_id,owner_id,config_revision,snapshot,slot,trigger,status,phase) VALUES($1,$2,$3,$4,$5::jsonb,$6,$7,'queued','queued') RETURNING ${runColumns}`,
      [
        id,
        config.id,
        config.owner_id,
        config.revision,
        JSON.stringify(config.config),
        slot,
        trigger,
      ],
    )
  ).rows[0];
  return { run: dto(run), created: true };
}
export async function enqueueAutomation({ pool, owner, request, beforeEnqueue }) {
  owner = automationText(owner);
  automationExact(request, ['configId', 'expectedRevision', 'requestId', 'consent']);
  automationUuid(request.configId);
  automationUuid(request.requestId);
  if (
    request.consent !== true ||
    !Number.isSafeInteger(request.expectedRevision) ||
    request.expectedRevision < 1
  )
    fail();
  if (beforeEnqueue !== undefined && typeof beforeEnqueue !== 'function') fail();
  return transaction(pool, async (client) => {
    await lock(client, request.configId);
    const shape = await configShape(client);
    const config = (
      await client.query(
        `SELECT ${shape.columns} FROM public.automation_configs WHERE id=$1 AND owner_id=$2${shape.active}`,
        [request.configId, owner],
      )
    ).rows[0];
    if (!config) fail('not_found');
    // A lost response can be replayed even after the configuration was edited.
    const old = (
      await client.query(`SELECT ${runColumns} FROM public.automation_runs WHERE id=$1`, [
        request.requestId,
      ])
    ).rows[0];
    if (old) {
      if (
        old.owner_id !== owner ||
        old.config_id !== config.id ||
        old.config_revision !== request.expectedRevision ||
        old.trigger !== 'manual'
      )
        fail('request_id_conflict');
      return { run: dto(old), created: false };
    }
    if (config.revision !== request.expectedRevision) fail('revision_conflict');
    // Server-owned admission only, after an existing request has been replayed.
    // Configuration/readiness changes must not change old request semantics.
    config.config = nextRunConfig(config.config);
    if (beforeEnqueue) await beforeEnqueue(normalizeAutomationConfig(config.config));
    return enqueue(client, config, {
      id: request.requestId,
      slot: `manual:${request.requestId}`,
      trigger: 'manual',
    });
  });
}
async function scheduleLockedConfig(client, config, scheduledFor, plannedRunId) {
  if (config.config.frequency === 'manual') return { outcome: 'changed' };
  config.config = nextRunConfig(config.config);
  const frequency = config.config.frequency;
  const slot = automationSlot(frequency, scheduledFor);
  const id = plannedRunId ?? automationStableId({ configId: config.id, slot });
  let result;
  try {
    const { run, created } = await enqueue(client, config, { id, slot, trigger: 'scheduled' });
    result = { outcome: created ? 'created' : 'replayed', run };
  } catch (error) {
    if (['insight_week_already_taken', 'insight_day_already_taken'].includes(error.code))
      result = { outcome: 'replayed' };
    else if (error.code === 'task_active') result = { outcome: 'active' };
    else throw error;
  }
  await client.query('UPDATE public.automation_configs SET next_run_at=$2 WHERE id=$1', [
    config.id,
    nextAutomationTime(frequency, scheduledFor),
  ]);
  return result;
}

// The cursor advances even past an unavailable or malformed configuration. New
// schedules are outside this tick's fixed cutoff; each read moves at most five.
export async function readDueAutomationPage({ pool, cutoff, cursor = null }) {
  if (cursor) automationUuid(cursor.id);
  return transaction(pool, async (client) => {
    const shape = await configShape(client);
    const { rows } = await client.query(
      `SELECT id,revision,next_run_at::text AS "dueAt" FROM public.automation_configs
         WHERE enabled AND next_run_at<=$1${shape.active}
           AND ($2::timestamptz IS NULL OR (next_run_at,id)>($2::timestamptz,$3::uuid))
         ORDER BY next_run_at,id LIMIT 6`,
      [cutoff, cursor?.dueAt ?? null, cursor?.id ?? null],
    );
    const configs = rows.slice(0, 5).map(({ id, revision }) => ({ id, revision }));
    // Keep Postgres' original timestamp precision across a page boundary.
    const next = rows.length > 5 ? { dueAt: rows[4].dueAt, id: rows[4].id } : null;
    return { configs, next };
  });
}

export async function enqueuePlannedAutomation({
  pool,
  plan,
  cutoff,
  kinds,
  allowAutomaticPublication,
  preparationId,
}) {
  automationText(preparationId);
  return transaction(pool, async (client) => {
    await lock(client, plan.id);
    const shape = await configShape(client);
    const config = (
      await client.query(
        `SELECT ${shape.columns},clock_timestamp() AS now FROM public.automation_configs
         WHERE id=$1 AND enabled AND revision=$2${shape.active} FOR UPDATE`,
        [plan.id, plan.revision],
      )
    ).rows[0];
    if (!config || config.config.frequency === 'manual') return { outcome: 'changed' };
    if (
      !kinds.includes(config.config.kind) ||
      (config.config.publicationMode === 'automatic' && !allowAutomaticPublication)
    )
      return { outcome: 'not_ready' };
    const frequency = nextRunConfig(config.config).frequency;
    const slot = automationSlot(frequency, cutoff);
    // All schedulers share UNIQUE(config_id,slot); only the durable preparation
    // step that inserted the row can resume its hand-off after a lost commit ack.
    const plannedRunId = automationStableId({ configId: plan.id, slot, preparationId });
    // Missed historical periods coalesce into the latest period. Never spend
    // tomorrow's budget on a stale continuation after midnight/week rollover.
    if (slot !== automationSlot(frequency, config.now)) return { outcome: 'expired' };
    if (!config.next_run_at || new Date(config.next_run_at).getTime() > Date.parse(cutoff)) {
      const run = (
        await client.query(
          `SELECT id,owner_id,status FROM public.automation_runs
         WHERE config_id=$1 AND slot=$2 AND config_revision=$3 AND trigger='scheduled'`,
          [plan.id, slot, plan.revision],
        )
      ).rows[0];
      return run?.id === plannedRunId && run.status === 'queued'
        ? { outcome: 'queued', owner: run.owner_id, id: run.id }
        : { outcome: run ? 'replayed' : 'changed' };
    }
    const { outcome, run } = await scheduleLockedConfig(client, config, cutoff, plannedRunId);
    return run?.id === plannedRunId && run.status === 'queued'
      ? { outcome: 'queued', owner: run.owner_id, id: run.id }
      : { outcome };
  });
}
export async function enqueueDueAutomations({
  pool,
  limit = 5,
  kinds,
  allowAutomaticPublication = false,
}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 5) fail();
  if (typeof allowAutomaticPublication !== 'boolean') fail();
  if (
    kinds !== undefined &&
    (!Array.isArray(kinds) ||
      kinds.length > 2 ||
      new Set(kinds).size !== kinds.length ||
      Array.from(kinds).some((kind) => !['source_collection', 'topic_insight'].includes(kind)))
  )
    fail();
  // Missing service dependencies leave due schedules untouched. Filter before
  // LIMIT as well as under the per-config lock, so one kind cannot starve another.
  if (kinds?.length === 0) return [];
  const allowedKinds = kinds === undefined ? undefined : [...kinds];
  const kindFilter = allowedKinds ? " AND config->>'kind'=ANY($2::text[])" : '';
  // Do not enqueue or advance an automatic schedule while its publication
  // capability is off. Apply before LIMIT and again under the config lock.
  const publicationFilter = allowAutomaticPublication
    ? ''
    : " AND config->>'publicationMode' IS DISTINCT FROM 'automatic'";
  return transaction(pool, async (client) => {
    await lock(client, 'scheduler');
    const shape = await configShape(client);
    const configs = (
      await client.query(
        `SELECT ${shape.columns} FROM public.automation_configs WHERE enabled AND next_run_at<=clock_timestamp()${shape.active}${kindFilter}${publicationFilter} ORDER BY next_run_at,id LIMIT $1`,
        allowedKinds ? [limit, allowedKinds] : [limit],
      )
    ).rows;
    const result = [];
    // Acquire the whole page in config order before taking any shared edition lock.
    for (const candidate of configs) await lock(client, candidate.id);
    for (const candidate of configs) {
      const config = (
        await client.query(
          `SELECT ${shape.columns} FROM public.automation_configs WHERE id=$1 AND enabled AND next_run_at<=clock_timestamp()${shape.active}${kindFilter}${publicationFilter} FOR UPDATE`,
          allowedKinds ? [candidate.id, allowedKinds] : [candidate.id],
        )
      ).rows[0];
      if (!config) continue;
      const now = (await client.query('SELECT clock_timestamp() AS now')).rows[0].now;
      const scheduled = await scheduleLockedConfig(client, config, now);
      if (scheduled.run)
        result.push({ run: scheduled.run, created: scheduled.outcome === 'created' });
    }
    return result;
  });
}
export async function claimAutomationRun({ pool, owner, id, limits }) {
  owner = automationText(owner);
  automationUuid(id);
  return transaction(pool, async (client) => {
    await lock(client, 'budget-global');
    const run = (
      await client.query(
        `SELECT ${runColumns} FROM public.automation_runs WHERE id=$1 AND owner_id=$2 FOR UPDATE`,
        [id, owner],
      )
    ).rows[0];
    if (!run) fail('not_found');
    if (run.status !== 'queued') return null;
    const shape = await configShape(client);
    const config = (
      await client.query(
        `SELECT revision,enabled FROM public.automation_configs WHERE id=$1 AND owner_id=$2${shape.active}`,
        [run.config_id, owner],
      )
    ).rows[0];
    if (
      !config ||
      (run.trigger === 'scheduled' && (!config.enabled || config.revision !== run.config_revision))
    ) {
      await client.query(
        "UPDATE public.automation_runs SET status='cancelled',phase='configuration_changed',finished_at=clock_timestamp() WHERE id=$1",
        [id],
      );
      return null;
    }
    const day = await budgetDay(client);
    if (run.trigger === 'scheduled' && run.slot !== automationSlot(run.snapshot.frequency, day)) {
      await client.query(
        "UPDATE public.automation_runs SET status='cancelled',phase='schedule_expired',error_code='schedule_expired',finished_at=clock_timestamp() WHERE id=$1",
        [id],
      );
      return null;
    }
    // Paid admission happens after the model and inputs are resolved. Merely
    // starting preparation never consumes the shared daily budget.
    if (run.snapshot.kind === 'topic_insight' && !validBudgetLimits(limits)) {
      await client.query(
        "UPDATE public.automation_runs SET status='failed',phase='not_configured',error_code='not_configured',finished_at=clock_timestamp() WHERE id=$1 AND owner_id=$2 AND status='queued'",
        [id, owner],
      );
      return null;
    }
    return dto(
      (
        await client.query(
          `UPDATE public.automation_runs SET status='running',phase='preparing',lease_token=$2,lease_until=clock_timestamp()+interval '2 hours',started_at=clock_timestamp(),budget_day=$4::date,reserved_microusd=$3 WHERE id=$1 RETURNING ${runColumns}`,
          [id, randomUUID(), 0, day],
        )
      ).rows[0],
    );
  });
}
export async function readAutomationRun({ pool, owner, id }) {
  automationText(owner);
  automationUuid(id);
  return transaction(pool, async (client) => {
    const row = (
      await client.query(
        `SELECT ${runColumns} FROM public.automation_runs WHERE id=$1 AND owner_id=$2`,
        [id, owner],
      )
    ).rows[0];
    if (!row) fail('not_found');
    return dto(row);
  });
}
/** Atomic one-way paid-call fence, including duplicate workflow starts/replays. */
export async function beginSourceDiscovery({
  pool,
  owner,
  id,
  token,
  estimateMicrousd,
  limits,
  requestReceipt,
}) {
  if (
    requestReceipt !== undefined &&
    (!requestReceipt ||
      Object.keys(requestReceipt).some((key) => !['skillVersion', 'sites'].includes(key)) ||
      typeof requestReceipt.skillVersion !== 'string' ||
      !/^[a-f0-9]{64}$/.test(requestReceipt.skillVersion) ||
      !Array.isArray(requestReceipt.sites) ||
      requestReceipt.sites.length > 36 ||
      requestReceipt.sites.some(
        (site) => typeof site !== 'string' || site.length > 253 || !/^[a-z0-9.-]+$/i.test(site),
      ))
  )
    fail('invalid_request');
  return reserveAutomationBudget(
    { pool, owner, id, token, estimateMicrousd, limits },
    'discovery',
    requestReceipt,
  );
}

function validBudgetLimits(limits) {
  return (
    limits &&
    ['batch', 'daily'].every(
      (key) => Number.isSafeInteger(limits[key]) && limits[key] >= 1 && limits[key] <= 50000000,
    ) &&
    limits.batch <= limits.daily
  );
}

/** One paid request per frozen report attempt. Zero is valid for free models. */
export async function authorizeTopicInsightBudget(input) {
  if (
    input.calculation !== undefined &&
    !validInsightBudgetCalculation(input.calculation, input.estimateMicrousd)
  )
    fail('invalid_request');
  return reserveAutomationBudget(input, 'insight');
}

async function reserveAutomationBudget(
  { pool, owner, id, token, estimateMicrousd, limits, calculation },
  kind,
  requestReceipt,
) {
  owner = automationText(owner);
  automationUuid(id);
  automationUuid(token);
  const insight = kind === 'insight';
  if (!Number.isSafeInteger(estimateMicrousd) || estimateMicrousd < (insight ? 0 : 1))
    fail('invalid_request');
  if (!validBudgetLimits(limits)) fail('not_configured');
  const phase = insight ? 'analyzing' : 'preparing';
  const eligibility = insight
    ? "snapshot->>'kind'='topic_insight' AND jsonb_typeof(frozen_inputs->'inputs')='array' AND frozen_inputs->'inputs'<>'[]'::jsonb"
    : "snapshot->>'kind'='source_collection' AND jsonb_typeof(snapshot->'discovery')='object'";
  // phase and eligibility are internal constants, independent of task data.
  const active = `id=$1 AND owner_id=$2 AND lease_token=$3 AND status='running' AND phase='${phase}' AND lease_until>clock_timestamp()`;
  const outcome = await transaction(pool, async (client) => {
    await lock(client, 'budget-global');
    const row = (
      await client.query(
        `SELECT id FROM public.automation_runs WHERE ${active} AND ${eligibility} AND charged_microusd=0 AND cost_source IS NULL FOR UPDATE`,
        [id, owner, token],
      )
    ).rows[0];
    if (!row) fail('stale_attempt');
    // Capture the UTC day once after acquiring both locks. The same value is
    // used for usage and reservation even if the wall clock crosses midnight.
    const day = await budgetDay(client);
    // A pre-upgrade preparing task may hold a fixed reservation. Replace that
    // reservation, rather than counting both its old and current estimates.
    const used = await budgetUsage(client, day, id);
    const budget = {
      version: 1,
      estimatedMicrousd: estimateMicrousd,
      batchLimitMicrousd: limits.batch,
      dailyLimitMicrousd: limits.daily,
      dailyUsedMicrousd: used,
      dailyRemainingMicrousd: Math.max(0, limits.daily - used),
      ...(insight && calculation !== undefined ? { calculation } : {}),
    };
    const errorCode =
      estimateMicrousd > limits.batch
        ? `${kind}_batch_budget_exceeded`
        : estimateMicrousd > budget.dailyRemainingMicrousd
          ? `${kind}_daily_budget_exceeded`
          : null;
    if (errorCode) {
      // Refusal and its zero-charge receipt are one transaction. A competing
      // worker cannot cross the paid fence between refusal and settlement.
      const rejected = (
        await client.query(
          `UPDATE public.automation_runs SET status='failed',phase='${kind}_failed',error_code=$4,charged_microusd=0,cost_source='estimate',${insight ? 'reserved_microusd=0,' : ''}result=COALESCE(result,'{}'::jsonb)||jsonb_build_object('${kind}Budget',$5::jsonb),finished_at=clock_timestamp(),lease_token=NULL,lease_until=NULL WHERE ${active} RETURNING id`,
          [id, owner, token, errorCode, JSON.stringify(budget)],
        )
      ).rows[0];
      if (!rejected) fail('stale_attempt');
      return { budget, errorCode };
    }
    // The published report view exposes result. Keep its approved budget in
    // private frozen_inputs so replacing the result during settlement preserves it.
    const saveReceipt = insight
      ? 'frozen_inputs=frozen_inputs || $6::jsonb'
      : "result=CASE WHEN $6::jsonb IS NULL THEN result ELSE COALESCE(result,'{}'::jsonb)||$6::jsonb END";
    const admitted = (
      await client.query(
        `UPDATE public.automation_runs SET phase='${insight ? 'generating_topic' : 'discovering'}',budget_day=$4::date,reserved_microusd=$5,${saveReceipt} WHERE ${active} RETURNING id`,
        [
          id,
          owner,
          token,
          day,
          estimateMicrousd,
          insight
            ? JSON.stringify({ insightBudget: budget })
            : requestReceipt
              ? JSON.stringify({ discoveryRequest: requestReceipt })
              : null,
        ],
      )
    ).rows[0];
    if (!admitted) fail('stale_attempt');
    return { budget, errorCode: null };
  });
  // Only a confirmed COMMIT may produce a typed budget refusal. Ambiguous
  // commits remain commit_unknown and must not be overwritten as zero charge.
  if (outcome.errorCode) throw new AutomationBudgetError(outcome.errorCode, outcome.budget);
  return outcome.budget;
}
// One signal may support multiple excerpts and appear in both parts of a report.
// Count it once; a frozen but unused input is not a citation.
const insightCitationIdsSql = `(
  SELECT COALESCE(jsonb_agg(DISTINCT value),'[]'::jsonb)
  FROM jsonb_array_elements(
    jsonb_path_query_array(result,'$.report.sections[*].signalIds[*]') ||
    jsonb_path_query_array(result,'$.report.conclusions[*].evidence[*].signalId')
  )
  WHERE jsonb_typeof(value)='string' AND value<>'""'::jsonb
)`;

/** Match across configurations and models without disclosing other owners' drafts. */
export async function readTopicInsightHistory({ pool, owner, topicIds }) {
  owner = automationText(owner);
  if (!Array.isArray(topicIds)) fail();
  if (!topicIds.length) return [];
  const topics = topicIds.map((id) => automationText(id, 100));
  return transaction(pool, async (client) => {
    const { rows } = await client.query(
      `SELECT result->'topicIds' AS "topicIds",result->'inputs' AS inputs,
         ${insightCitationIdsSql} AS "citedSignalIds",
         CASE WHEN publication_status='published' THEN result #>> '{report,title}' END AS "publishedTitle"
       FROM public.automation_runs
       WHERE snapshot->>'kind'='topic_insight' AND result->>'kind'='topic_insight'
         AND status='completed' AND finished_at>=statement_timestamp()-make_interval(days=>$3)
         AND (publication_status='published' OR (owner_id=$1 AND publication_status IS DISTINCT FROM 'withdrawn'))
         AND jsonb_typeof(result->'inputs')='array' AND jsonb_typeof(result->'topicIds')='array'
         AND result->'topicIds' ?| $2::text[]
       ORDER BY finished_at DESC,id`,
      [owner, topics, Math.max(...insightWindowDays)],
    );
    return rows;
  });
}

/** Atomic one-way admission before selecting inputs or making a paid insight call. */
export async function beginTopicInsightExecution({ pool, owner, id, token }) {
  owner = automationText(owner);
  automationUuid(id);
  automationUuid(token);
  return transaction(pool, async (client) => {
    // Take the lock before checking other configurations. Once committed, the
    // active lease covers the history read and model call without holding a DB lock.
    await lock(client, `topic-insight-execution:${owner}`);
    const busy =
      (
        await client.query(
          `SELECT 1 FROM public.automation_runs
         WHERE owner_id=$1 AND id<>$2 AND snapshot->>'kind'='topic_insight'
           AND status='running' AND phase<>'preparing'
           AND lease_token IS NOT NULL AND lease_until>clock_timestamp() LIMIT 1`,
          [owner, id],
        )
      ).rows.length > 0;
    const changes = busy
      ? `status='failed',phase='failed',error_code='insight_generation_busy',
         reserved_microusd=0,charged_microusd=0,cost_source='estimate',
         finished_at=clock_timestamp(),lease_token=NULL,lease_until=NULL`
      : "phase='preparing_topic'";
    const row = (
      await client.query(
        `UPDATE public.automation_runs SET ${changes}
         WHERE id=$1 AND owner_id=$2 AND lease_token=$3 AND status='running' AND phase='preparing'
           AND lease_until>clock_timestamp() AND snapshot->>'kind'='topic_insight'
           AND frozen_inputs IS NULL RETURNING id`,
        [id, owner, token],
      )
    ).rows[0];
    if (!row) fail('stale_attempt');
    if (busy) return false;
  });
}
/** A queued fallback covers both its actual source and the original event URL.
 * Failed/discovered-only sources remain retryable; only valid generation receipts count. */
export async function readCollectedSourceUrls({ pool, owner }) {
  automationText(owner);
  return transaction(pool, async (client) => {
    const rows = (
      await client.query(
        `SELECT DISTINCT source.value #>> '{}' AS url
         FROM public.automation_runs
         CROSS JOIN LATERAL jsonb_array_elements(
           CASE WHEN jsonb_typeof(result->'queuedSources')='array'
             THEN result->'queuedSources' ELSE '[]'::jsonb END
         ) AS entry
         CROSS JOIN LATERAL (VALUES (entry->'url'),(entry->'originalUrl')) AS source(value)
         WHERE owner_id=$1 AND snapshot->>'kind'='source_collection'
           AND jsonb_typeof(entry->'generationId')='string'
           AND entry->>'generationId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           AND jsonb_typeof(source.value)='string'
           AND length(btrim(source.value #>> '{}')) BETWEEN 1 AND 2048
         ORDER BY url`,
        [owner],
      )
    ).rows;
    return rows.map((row) => row.url);
  });
}
export async function updateAutomationRun({
  pool,
  owner,
  id,
  token,
  phase,
  result,
  status = 'running',
  errorCode = null,
  costMicrousd,
  costSource,
  expectedPhase,
  expectedResult,
}) {
  automationText(owner);
  automationUuid(id);
  automationUuid(token);
  automationText(phase, 60);
  if (expectedPhase !== undefined) expectedPhase = automationText(expectedPhase, 60);
  if (
    !['running', 'completed', 'failed', 'unknown', 'cancelled'].includes(status) ||
    (errorCode !== null && !/^[a-z][a-z0-9_]{0,79}$/.test(errorCode))
  )
    fail();
  if (
    !result ||
    typeof result !== 'object' ||
    Array.isArray(result) ||
    JSON.stringify(result).length > 100000
  )
    fail();
  if (
    costMicrousd !== undefined &&
    (!Number.isSafeInteger(costMicrousd) || costMicrousd < 0 || costMicrousd > 50000000)
  )
    fail();
  if (costSource !== undefined && !['provider', 'estimate', 'reserve'].includes(costSource)) fail();
  return transaction(pool, async (client) => {
    // PostgreSQL JSONB can reorder object keys during storage. Compare inside
    // the row lock using JSONB equality; evidence values and array order must
    // still match exactly, and missing inputs never satisfy the fence.
    const previous = (
      await client.query(
        `SELECT snapshot, CASE WHEN frozen_inputs->>'selectionMode'='ai' THEN
            frozen_inputs->'windowStart'=$4::jsonb->'windowStart' AND frozen_inputs->'windowEnd'=$4::jsonb->'windowEnd'
            AND EXISTS (SELECT 1 FROM jsonb_array_elements(frozen_inputs->'inputs') AS choice
              WHERE jsonb_build_array(choice->'topicId')=$4::jsonb->'topicIds' AND choice->'inputs'=$4::jsonb->'inputs')
          ELSE frozen_inputs->'inputs'=$4::jsonb->'inputs' END AS inputs_match
          FROM public.automation_runs WHERE id=$1 AND owner_id=$2 AND lease_token=$3 AND status='running'
          AND ($5::text IS NULL OR phase=$5) AND ($6::jsonb IS NULL OR result=$6::jsonb) FOR UPDATE`,
        [
          id,
          owner,
          token,
          JSON.stringify(result),
          expectedPhase ?? null,
          expectedResult === undefined ? null : JSON.stringify(expectedResult),
        ],
      )
    ).rows[0];
    if (!previous) fail('stale_attempt');
    if (
      status === 'completed' &&
      previous.snapshot.kind === 'topic_insight' &&
      previous.inputs_match !== true
    )
      fail('inputs_mismatch');
    const row = (
      await client.query(
        `UPDATE public.automation_runs SET phase=$4,result=CASE WHEN $6='completed' AND snapshot->>'kind'='topic_insight' THEN $5::jsonb - 'insightBudget' ELSE $5::jsonb END,status=$6,error_code=$7,charged_microusd=CASE WHEN $6='running' THEN charged_microusd ELSE COALESCE($8,reserved_microusd) END,cost_source=CASE WHEN $6='running' THEN cost_source ELSE COALESCE($9,'reserve') END,finished_at=CASE WHEN $6='running' THEN NULL ELSE clock_timestamp() END,lease_token=CASE WHEN $6='running' THEN lease_token ELSE NULL END,lease_until=CASE WHEN $6='running' THEN lease_until ELSE NULL END WHERE id=$1 AND owner_id=$2 AND lease_token=$3 AND status='running' AND lease_until>clock_timestamp() AND ($10::text IS NULL OR phase=$10) RETURNING ${runColumns}`,
        [
          id,
          owner,
          token,
          phase,
          JSON.stringify(result),
          status,
          errorCode,
          costMicrousd ?? null,
          costSource ?? null,
          expectedPhase ?? null,
        ],
      )
    ).rows[0];
    if (!row) fail('stale_attempt');
    return dto(row);
  });
}
export async function freezeAutomationInputs({ pool, owner, id, token, snapshot }) {
  automationText(owner);
  automationUuid(id);
  automationUuid(token);
  if (
    !snapshot ||
    typeof snapshot !== 'object' ||
    !Array.isArray(snapshot.inputs) ||
    !snapshot.inputs.length ||
    JSON.stringify(snapshot).length > 1000000
  )
    fail();
  return transaction(pool, async (client) => {
    const row = (
      await client.query(
        `UPDATE public.automation_runs SET frozen_inputs=$4::jsonb,phase='analyzing' WHERE id=$1 AND owner_id=$2 AND lease_token=$3 AND status='running' AND lease_until>clock_timestamp() AND snapshot->>'kind'='topic_insight' AND ((phase IN ('preparing','preparing_topic') AND frozen_inputs IS NULL) OR (phase='analyzing' AND frozen_inputs=$4::jsonb)) RETURNING id`,
        [id, owner, token, JSON.stringify(snapshot)],
      )
    ).rows[0];
    if (!row) fail('stale_attempt');
  });
}
export async function publishAutomationInsight({ pool, owner, id, confirm, overlapConfirmation }) {
  automationText(owner);
  automationUuid(id);
  if (typeof confirm !== 'boolean') fail();
  if (overlapConfirmation !== undefined) {
    if (!confirm) fail();
    automationUuid(overlapConfirmation);
  }
  return transaction(pool, async (client) => {
    // Take the lock before reading so two confirmations cannot both see an empty history.
    await lock(client, 'topic-insight-publication');
    if (confirm) {
      // Compare distinct citations against each report separately. A short subset of
      // an older report is still a repeat, even if the older report was much longer.
      const { rows } = await client.query(
        `WITH candidate AS (
           SELECT result->'topicIds' AS topics, ${insightCitationIdsSql} AS cited
           FROM public.automation_runs
           WHERE id=$1 AND owner_id=$2 AND status='completed' AND publication_status<>'published'
             AND snapshot->>'kind'='topic_insight' AND result->>'kind'='topic_insight'
           FOR UPDATE
         ), published AS MATERIALIZED (
           SELECT id, ${insightCitationIdsSql} AS cited
           FROM public.automation_runs
           WHERE id<>$1 AND status='completed' AND publication_status='published'
             AND snapshot->>'kind'='topic_insight' AND result->>'kind'='topic_insight'
             AND result->'topicIds' ?| ARRAY(SELECT jsonb_array_elements_text(topics) FROM candidate)
         )
         SELECT published.id FROM candidate CROSS JOIN published
         WHERE jsonb_array_length(candidate.cited)>0 AND
           5 * (SELECT count(*) FROM jsonb_array_elements_text(candidate.cited) AS signal(id)
                WHERE published.cited ? signal.id) >= 4 * jsonb_array_length(candidate.cited)
         ORDER BY published.id`,
        [id, owner],
      );
      if (rows.length) {
        // A confirmation applies only to this report and this set of conflicts.
        const key = automationStableId([id, ...rows.map((entry) => entry.id)]);
        if (key !== overlapConfirmation)
          throw Object.assign(new AutomationError('insight_publication_overlap'), {
            overlapConfirmation: key,
          });
      }
    }
    const row = (
      await client.query(
        `UPDATE public.automation_runs SET publication_status=$3,published_at=CASE WHEN $3='published' THEN COALESCE(published_at,clock_timestamp()) ELSE published_at END WHERE id=$1 AND owner_id=$2 AND status='completed' AND snapshot->>'kind'='topic_insight' AND result->>'kind'='topic_insight' RETURNING ${runColumns}`,
        [id, owner, confirm ? 'published' : 'withdrawn'],
      )
    ).rows[0];
    if (!row) fail('not_found');
    return dto(row);
  });
}
export async function failAutomationDispatch({ pool, owner, id, preStartReason }) {
  automationText(owner);
  automationUuid(id);
  if (preStartReason !== undefined) {
    if (
      ![
        'execution_disabled',
        'profile_not_ready',
        'not_configured',
        'revision_conflict',
        'not_found',
        'database_unavailable',
        'discovery_connection_unsupported',
        'discovery_topic_invalid',
        'insight_topic_not_leaf',
        'insight_topic_not_tracked',
      ].includes(preStartReason)
    )
      fail('invalid_request');
    return transaction(pool, (client) =>
      client.query(
        `UPDATE public.automation_runs SET status='failed', phase='admission_failed', error_code=$3,
       finished_at=clock_timestamp() WHERE id=$1 AND owner_id=$2 AND status='queued' AND phase='queued'`,
        [id, owner, preStartReason],
      ),
    );
  }
  return transaction(pool, (client) =>
    client.query(
      "UPDATE public.automation_runs SET status='unknown',phase='dispatch_unknown',error_code='dispatch_unknown',finished_at=clock_timestamp() WHERE id=$1 AND owner_id=$2 AND status='queued'",
      [id, owner],
    ),
  );
}
/** A known capability refusal before claim is not an unknown paid outcome. */
export async function rejectAutomaticPublicationBeforeClaim({ pool, owner, id }) {
  owner = automationText(owner);
  automationUuid(id);
  return transaction(pool, async (client) => {
    const result = await client.query(
      `UPDATE public.automation_runs SET status='failed',
        phase='automatic_publication_unavailable',error_code='automatic_publication_unavailable',
        finished_at=clock_timestamp()
      WHERE id=$1 AND owner_id=$2 AND status='queued' AND phase='queued'
        AND snapshot->>'kind'='source_collection' AND snapshot->>'publicationMode'='automatic'
        AND started_at IS NULL AND finished_at IS NULL
        AND lease_token IS NULL AND lease_until IS NULL
        AND budget_day IS NULL AND reserved_microusd=0 AND charged_microusd=0 AND cost_source IS NULL
        AND result IS NULL AND frozen_inputs IS NULL
        AND publication_status='private' AND published_at IS NULL
      RETURNING id`,
      [id, owner],
    );
    return result.rows.length === 1;
  });
}
/** A stale topic scope is rejected before dispatch/claim, with no paid attempt. */
export async function rejectInsightTopicsBeforeClaim({
  pool,
  owner,
  id,
  errorCode = 'insight_topic_not_leaf',
}) {
  owner = automationText(owner);
  automationUuid(id);
  if (!['insight_topic_not_leaf', 'insight_topic_not_tracked'].includes(errorCode)) fail();
  return transaction(pool, async (client) => {
    const result = await client.query(
      `UPDATE public.automation_runs SET status='failed',
        phase=$3,error_code=$3,
        charged_microusd=0,cost_source='estimate',finished_at=clock_timestamp()
      WHERE id=$1 AND owner_id=$2 AND status='queued' AND phase='queued'
        AND snapshot->>'kind'='topic_insight'
        AND started_at IS NULL AND finished_at IS NULL
        AND lease_token IS NULL AND lease_until IS NULL
        AND budget_day IS NULL AND reserved_microusd=0 AND charged_microusd=0 AND cost_source IS NULL
        AND result IS NULL AND frozen_inputs IS NULL
        AND publication_status='private' AND published_at IS NULL
      RETURNING id`,
      [id, owner, errorCode],
    );
    return result.rows.length === 1;
  });
}
