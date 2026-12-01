import { randomUUID } from 'node:crypto';
import { importRoleColumns } from './import-role-columns.mjs';
import { importParserPredecessor } from '../../ingestion/src/import-parser-transition.mjs';
import { readImportFetchDiagnostic } from '../../ingestion/src/import-fetch-diagnostic.mjs';
// Match the pinned ACL projection: future columns must not leak or break reads.
const selectColumns = (table, alias = '') =>
  importRoleColumns[table].SELECT.map((column) => `${alias}${column}`).join(',');
import {
  ImportTaskError,
  importFail,
  importUuid,
  importOwner,
  parseImportCreate,
  parseImportOutput,
  importBatchStatus,
} from '../../ingestion/src/import-task-contract.mjs';

async function transaction(pool, operation, readOnly = false) {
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
    const result = await operation(client);
    committing = true;
    await client.query('COMMIT');
    return result;
  } catch (error) {
    discard = error;
    await client?.query('ROLLBACK').catch(() => undefined);
    if (committing) throw new ImportTaskError('commit_unknown');
    throw error instanceof ImportTaskError ? error : new ImportTaskError('database_unavailable');
  } finally {
    client?.release(discard);
  }
}
async function audit(client, batch, item, event) {
  await client.query(
    'INSERT INTO public.import_audit(id,batch_id,item_id,event) VALUES($1,$2,$3,$4)',
    [randomUUID(), batch, item, event],
  );
}
async function batch(client, id, owner, lock = false) {
  const row = (
    await client.query(
      `SELECT ${selectColumns('import_batches')} FROM public.import_batches WHERE id=$1 AND owner_id=$2${lock ? ' FOR UPDATE' : ''}`,
      [importUuid(id), importOwner(owner)],
    )
  ).rows[0];
  if (!row) importFail('not_found');
  return row;
}
async function item(client, batchId, id) {
  const row = (
    await client.query(
      `SELECT ${selectColumns('import_items')} FROM public.import_items WHERE id=$1 AND batch_id=$2 FOR UPDATE`,
      [importUuid(id), batchId],
    )
  ).rows[0];
  if (!row) importFail('not_found');
  return row;
}
// Rank each owner's completed outputs once, rather than scanning all previous
// outputs for every item. JSONB equality preserves exact fragment semantics.
const canonicalItems = (ownerParameter) => `canonical_items AS MATERIALIZED (
  SELECT i.id,
    first_value(i.id) OVER identical AS canonical_id,
    first_value(i.batch_id) OVER identical AS canonical_batch_id
  FROM public.import_items i
  JOIN public.import_batches b ON b.id=i.batch_id
  JOIN public.import_outputs o ON o.item_id=i.id AND o.fence=i.fence
  WHERE b.owner_id=${ownerParameter} AND b.deleted_at IS NULL AND NOT b.cancelled
    AND i.status='completed'
  WINDOW identical AS (PARTITION BY o.content->'fragments' ORDER BY i.created_at,i.id)
)`;
// The existing attempt error_code text stores this bounded internal suffix so
// failed fetches retain diagnostics without a schema/ACL migration. Public store
// reads always normalize it back to fetch_failed plus a whitelisted diagnostic.
function publicImportItem(row) {
  if (typeof row.error_code !== 'string' || !row.error_code.startsWith('fetch_failed:')) return row;
  const match = /^fetch_failed:(http_status:[1-5][0-9]{2}|dns|timeout|encoding|network)$/.exec(
    row.error_code,
  );
  const diagnostic = match
    ? readImportFetchDiagnostic({
        reason: match[1].split(':')[0],
        status: Number(match[1].split(':')[1]),
      })
    : undefined;
  return {
    ...row,
    error_code: 'fetch_failed',
    ...(diagnostic ? { fetch_diagnostic: diagnostic } : {}),
  };
}
async function details(client, rows, owner) {
  if (!rows.length) return [];
  const items = (
    await client.query(
      `WITH ${canonicalItems('$2')}
      SELECT ${selectColumns('import_items', 'i.')}, d.sha256,d.byte_size,d.format, a.error_code,a.lease_until,
        NULLIF(c.canonical_id,i.id) AS duplicate_of,
        CASE WHEN c.canonical_id<>i.id THEN c.canonical_batch_id END AS duplicate_batch_id
      FROM public.import_items i LEFT JOIN public.import_documents d ON d.item_id=i.id
      LEFT JOIN public.import_attempts a ON a.item_id=i.id AND a.fence=i.fence
      LEFT JOIN canonical_items c ON c.id=i.id
      WHERE i.batch_id=ANY($1::uuid[]) ORDER BY i.position`,
      [rows.map((row) => row.id), owner],
    )
  ).rows;
  const byBatch = new Map();
  for (const item of items) {
    if (!byBatch.has(item.batch_id)) byBatch.set(item.batch_id, []);
    byBatch.get(item.batch_id).push(publicImportItem(item));
  }
  return rows.map((row) => {
    const items = byBatch.get(row.id) ?? [];
    return { ...row, status: importBatchStatus(row, items), items };
  });
}
async function detail(client, row) {
  return (await details(client, [row], row.owner_id))[0];
}
// Labels are retained for saved generation history even after an import is hidden.
// Owner scope and the explicit item IDs prevent exposing another owner's labels.
export async function getImportItemLabels({ pool, owner, itemIds }) {
  importOwner(owner);
  if (!Array.isArray(itemIds) || itemIds.length > 100) importFail();
  const ids = [...new Set(itemIds.map(importUuid))];
  if (!ids.length) return [];
  return transaction(
    pool,
    async (client) =>
      (
        await client.query(
          `SELECT i.id, i.declaration->>'name' AS name, i.declaration->>'url' AS url
     FROM public.import_items i JOIN public.import_batches b ON b.id=i.batch_id
     WHERE b.owner_id=$1 AND i.id=ANY($2::uuid[])`,
          [owner, ids],
        )
      ).rows,
    true,
  );
}
export async function createImportBatch({ pool, owner, request, capabilities, configuration }) {
  importOwner(owner);
  if (
    !configuration ||
    typeof configuration !== 'object' ||
    Array.isArray(configuration) ||
    Object.keys(configuration).some(
      (key) => !['parserVersion', 'batchLimitMicrousd'].includes(key),
    ) ||
    typeof configuration.parserVersion !== 'string' ||
    configuration.parserVersion.match(/^[a-zA-Z0-9._/-]{1,100}$/)?.[0] !==
      configuration.parserVersion
  )
    importFail('invalid_configuration');
  money(configuration.batchLimitMicrousd);
  const parsed = parseImportCreate(request, capabilities);
  const snapshot = {
    parserVersion: configuration.parserVersion,
    batchLimitMicrousd: configuration.batchLimitMicrousd,
    capabilities: {
      parsers: [...(capabilities?.parsers ?? [])],
      ocr: capabilities?.ocr === true,
      urlFetch: capabilities?.urlFetch === true,
    },
  };
  return transaction(pool, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
      `import:create:${owner}`,
    ]);
    const old = (
      await client.query(
        `SELECT ${selectColumns('import_batches')} FROM public.import_batches WHERE id=$1`,
        [parsed.id],
      )
    ).rows[0];
    if (old) {
      if (old.owner_id !== owner || old.fingerprint !== parsed.fingerprint)
        importFail('request_id_conflict');
      if (old.deleted_at) importFail('task_deleted');
      return detail(client, old);
    }
    const count = (
      await client.query(
        "SELECT count(*)::integer AS n FROM public.import_batches WHERE owner_id=$1 AND created_at>=date_trunc('day',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'",
        [owner],
      )
    ).rows[0].n;
    if (count >= 100) importFail('daily_batch_limit');
    const row = (
      await client.query(
        `INSERT INTO public.import_batches(id,owner_id,fingerprint,intent,configuration) VALUES($1,$2,$3,$4,$5::jsonb) RETURNING ${selectColumns('import_batches')}`,
        [parsed.id, owner, parsed.fingerprint, parsed.intent, JSON.stringify(snapshot)],
      )
    ).rows[0];
    for (const [position, value] of parsed.items.entries()) {
      await client.query(
        'INSERT INTO public.import_items(id,batch_id,position,kind,declaration,status) VALUES($1,$2,$3,$4,$5::jsonb,$6)',
        [
          randomUUID(),
          parsed.id,
          position,
          value.kind,
          JSON.stringify(value.declaration),
          value.kind === 'file' ? 'awaiting_upload' : 'queued',
        ],
      );
    }
    await audit(client, parsed.id, null, 'created');
    return detail(client, row);
  });
}
export async function getImportBatch({ pool, owner, id }) {
  return transaction(pool, async (client) => detail(client, await batch(client, id, owner)), true);
}
export async function listImportBatches({ pool, owner, before, view = 'all' }) {
  importOwner(owner);
  if (!['all', 'current', 'history', 'sources'].includes(view)) importFail();
  return transaction(
    pool,
    async (client) => {
      const cursor = before === undefined ? null : await batch(client, before, owner);
      const rows = (
        await client.query(
          `WITH ${canonicalItems('$1')}
           SELECT ${selectColumns('import_batches', 'b.')} FROM public.import_batches b
           WHERE b.owner_id=$1 AND b.deleted_at IS NULL
           AND ($3::text='all' OR ($3::text='sources' AND NOT b.cancelled AND EXISTS (
             SELECT 1 FROM public.import_items source_item
             JOIN canonical_items c ON c.id=source_item.id AND c.canonical_id=source_item.id
             WHERE source_item.batch_id=b.id
           )) OR ($3::text IN ('current','history') AND
             (b.cancelled OR NOT EXISTS (
               SELECT 1 FROM public.import_items i WHERE i.batch_id=b.id AND i.status<>'completed'
             )) = ($3::text='history')))
           AND ($2::uuid IS NULL OR (b.created_at,b.id)<(SELECT c.created_at,c.id FROM public.import_batches c WHERE c.id=$2::uuid AND c.owner_id=$1))
           ORDER BY b.created_at DESC,b.id DESC LIMIT 50`,
          [owner, cursor?.id ?? null, view],
        )
      ).rows;
      return details(client, rows, owner);
    },
    true,
  );
}
/** Trusted storage adapter only: never expose these facts as a browser POST payload. */
export async function confirmImportDocument({ pool, owner, batchId, itemId, document, fence }) {
  if (
    !document ||
    typeof document.object_key !== 'string' ||
    document.object_key !== `imports/${batchId}/${itemId}` ||
    typeof document.object_version !== 'string' ||
    !document.object_version ||
    document.object_version.length > 200 ||
    typeof document.sha256 !== 'string' ||
    document.sha256.length !== 64 ||
    !/^[a-f0-9]{64}$/.test(document.sha256) ||
    !Number.isInteger(document.byte_size) ||
    document.byte_size < 1 ||
    document.byte_size > 26214400 ||
    !['pdf', 'docx', 'markdown', 'text', 'html', 'csv', 'xlsx', 'png', 'jpeg'].includes(
      document.format,
    )
  )
    importFail('invalid_document');
  return transaction(pool, async (client) => {
    const b = await batch(client, batchId, owner, true);
    const i = await item(client, b.id, itemId);
    if (b.cancelled || b.deleted_at) importFail('cancelled');
    if (i.kind === 'url') {
      if (i.status !== 'running' || i.fence !== fence) importFail('stale_attempt');
      await liveAttempt(client, i);
    }
    const old = (
      await client.query(
        `SELECT ${selectColumns('import_documents')} FROM public.import_documents WHERE item_id=$1`,
        [i.id],
      )
    ).rows[0];
    if (old) {
      if (
        ['object_key', 'object_version', 'sha256', 'byte_size', 'format'].some(
          (key) => old[key] !== document[key],
        )
      )
        importFail('document_conflict', 'receipt_mismatch');
      return { item_id: i.id, received: true };
    }
    if (i.kind === 'file') {
      if (i.status !== 'awaiting_upload') importFail('document_conflict', 'item_state_mismatch');
      if (i.declaration.size !== document.byte_size)
        importFail('document_conflict', 'declared_size_mismatch');
      if (i.declaration.format !== document.format)
        importFail('document_conflict', 'declared_format_mismatch');
    }
    const bytes = (
      await client.query(
        'SELECT COALESCE(sum(d.byte_size),0)::text AS n FROM public.import_documents d JOIN public.import_items i ON i.id=d.item_id WHERE i.batch_id=$1',
        [b.id],
      )
    ).rows[0].n;
    if (BigInt(bytes) + BigInt(document.byte_size) > 209715200n) importFail('limit_exceeded');
    await client.query(
      'INSERT INTO public.import_documents(item_id,object_key,object_version,sha256,byte_size,format,metadata) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb)',
      [
        i.id,
        document.object_key,
        document.object_version,
        document.sha256,
        document.byte_size,
        document.format,
        JSON.stringify({ verified_by: 'storage-adapter-v1' }),
      ],
    );
    if (i.kind === 'file')
      await client.query("UPDATE public.import_items SET status='queued' WHERE id=$1", [i.id]);
    await audit(client, b.id, i.id, 'received');
    return { item_id: i.id, received: true };
  });
}
async function liveAttempt(client, i) {
  const attempt = (
    await client.query(
      `SELECT ${selectColumns('import_attempts')},lease_until>now() AS live FROM public.import_attempts WHERE item_id=$1 AND fence=$2 FOR UPDATE`,
      [i.id, i.fence],
    )
  ).rows[0];
  if (!attempt || attempt.status !== 'running' || !attempt.live) importFail('stale_attempt');
  return attempt;
}
function money(value) {
  if (!Number.isSafeInteger(value) || value < 0) importFail('invalid_budget');
  return value;
}
// Preserve the historical reservation, but a confirmed pre-processing missing
// original consumes neither the settled daily budget nor the batch budget.
const attemptBudgetSQL =
  "CASE WHEN a.status='failed' AND a.error_code='source_unavailable' AND a.charged_microusd=0 THEN 0 ELSE greatest(a.reserved_microusd,a.charged_microusd) END";
// The queue, the locked claim, and the release preflight all use this predicate.
export function importTransitionEligibilitySql(parameter) {
  if (typeof parameter !== 'string' || parameter.match(/^\$[1-9][0-9]*$/)?.[0] !== parameter)
    throw new Error('invalid_query_parameter');
  return `(b.configuration->>'parserVersion'=${parameter} AND NOT b.cancelled AND b.deleted_at IS NULL
    AND i.kind='url' AND i.status='queued' AND i.fence=0
    AND NOT EXISTS (SELECT 1 FROM public.import_attempts prior WHERE prior.item_id=i.id)
    AND NOT EXISTS (SELECT 1 FROM public.import_documents doc WHERE doc.item_id=i.id))`;
}

// Invalid optional settings never widen the worker's original exact-version rule.
// The deployment preflight separately reports malformed settings as configuration errors.
function runtimePredecessor(parserTransition, parserVersion) {
  try {
    return importParserPredecessor(parserTransition, parserVersion);
  } catch {
    return null;
  }
}
/** One short transaction per claim. No network/parse work while holding locks. */
export async function claimImportItem({
  pool,
  owner,
  batchId,
  itemId,
  parserVersion,
  parserTransition,
  reserveMicrousd = 0,
  dailyLimitMicrousd = 0,
  firstUrlAttemptOnly = false,
}) {
  if (
    typeof parserVersion !== 'string' ||
    parserVersion.match(/^[a-zA-Z0-9._/-]{1,100}$/)?.[0] !== parserVersion
  )
    importFail('invalid_parser');
  [reserveMicrousd, dailyLimitMicrousd].forEach(money);
  return transaction(pool, async (client) => {
    const b = await batch(client, batchId, owner, true),
      i = await item(client, b.id, itemId);
    if (b.cancelled || b.deleted_at) importFail('cancelled');
    if (i.status !== 'queued' || i.fence >= 5) importFail('not_claimable');
    // Check under the existing row locks. An explicit retry can put a previously
    // attempted URL back in queued state between recovery lookup and claim.
    if (firstUrlAttemptOnly && (i.kind !== 'url' || i.fence !== 0 || b.intent !== 'preview'))
      importFail('not_claimable');
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('import:worker-capacity',0))",
    );
    const active = (
      await client.query(
        "SELECT count(*)::integer AS n FROM public.import_attempts WHERE status IN ('running','cancelled','unknown') AND lease_until>now()",
      )
    ).rows[0].n;
    if (active >= 1) importFail('worker_busy');
    if (b.configuration.parserVersion !== parserVersion) {
      const previous = runtimePredecessor(parserTransition, parserVersion);
      if (!previous || b.configuration.parserVersion !== previous)
        importFail('configuration_conflict');
      // Both the owner-scoped batch and its item are locked. Never rebind or edit the batch.
      const eligible = await client.query(
        `SELECT 1 FROM public.import_items i JOIN public.import_batches b ON b.id=i.batch_id
         WHERE b.id=$1 AND i.id=$2 AND ${importTransitionEligibilitySql('$3')}`,
        [b.id, i.id, previous],
      );
      if (!eligible.rows.length) importFail('configuration_conflict');
    }
    const batchLimitMicrousd = money(b.configuration.batchLimitMicrousd);
    const total = (
      await client.query(
        `SELECT COALESCE(sum(${attemptBudgetSQL}),0)::text AS n FROM public.import_attempts a JOIN public.import_items i ON i.id=a.item_id WHERE i.batch_id=$1`,
        [b.id],
      )
    ).rows[0].n;
    if (BigInt(total) + BigInt(reserveMicrousd) > BigInt(batchLimitMicrousd))
      importFail('budget_exceeded');
    const day = (await client.query("SELECT (now() AT TIME ZONE 'UTC')::date::text AS day")).rows[0]
      .day;
    await client.query(
      'INSERT INTO public.import_daily_usage(day) VALUES($1) ON CONFLICT DO NOTHING',
      [day],
    );
    const reserved = await client.query(
      'UPDATE public.import_daily_usage SET reserved_microusd=reserved_microusd+$2 WHERE day=$1 AND reserved_microusd+charged_microusd+$2<=$3 RETURNING day',
      [day, reserveMicrousd, dailyLimitMicrousd],
    );
    if (!reserved.rows.length) importFail('budget_exceeded');
    const next = i.fence + 1;
    await client.query("UPDATE public.import_items SET status='running',fence=$2 WHERE id=$1", [
      i.id,
      next,
    ]);
    const attempt = (
      await client.query(
        // Seven minutes cover the 240s request lifetime plus a late-created 120s Sandbox.
        `INSERT INTO public.import_attempts(item_id,fence,parser_version,status,lease_until,budget_day,reserved_microusd) VALUES($1,$2,$3,'running',now()+interval '7 minutes',$4,$5) RETURNING ${selectColumns('import_attempts')}`,
        [i.id, next, parserVersion, day, reserveMicrousd],
      )
    ).rows[0];
    const document =
      (
        await client.query(
          `SELECT ${selectColumns('import_documents')} FROM public.import_documents WHERE item_id=$1`,
          [i.id],
        )
      ).rows[0] ?? null;
    if (i.kind === 'file' && !document) importFail('document_missing');
    await audit(client, b.id, i.id, 'claimed');
    return { item: { ...i, fence: next }, attempt, document };
  });
}
export async function finishImportAttempt({
  pool,
  owner,
  batchId,
  itemId,
  fence,
  outcome,
  output,
  chargedMicrousd = 0,
  errorCode = null,
  fetchDiagnostic: suppliedFetchDiagnostic,
}) {
  money(chargedMicrousd);
  if (
    !['completed', 'failed', 'unknown'].includes(outcome) ||
    !Number.isSafeInteger(fence) ||
    fence < 1 ||
    (errorCode !== null &&
      ![
        'parse_failed',
        'fetch_failed',
        'unsupported_content',
        'limit_exceeded',
        'worker_unavailable',
        'outcome_unknown',
        'ocr_required',
        'source_unavailable',
      ].includes(errorCode))
  )
    importFail();
  const diagnostic = readImportFetchDiagnostic(suppliedFetchDiagnostic);
  if (
    suppliedFetchDiagnostic !== undefined &&
    (!diagnostic || outcome !== 'failed' || errorCode !== 'fetch_failed')
  )
    importFail();
  const storedErrorCode = diagnostic
    ? `fetch_failed:${diagnostic.reason}${diagnostic.reason === 'http_status' ? `:${diagnostic.status}` : ''}`
    : errorCode;
  const content = outcome === 'completed' ? parseImportOutput(output) : null;
  return transaction(pool, async (client) => {
    const b = await batch(client, batchId, owner, true),
      i = await item(client, b.id, itemId);
    if (b.cancelled || i.status !== 'running' || i.fence !== fence) importFail('stale_attempt');
    const a = await liveAttempt(client, i);
    // Unknown outcomes keep at least the reserved charge and require reconciliation.
    const charge =
      outcome === 'failed' && errorCode === 'source_unavailable' && chargedMicrousd === 0
        ? 0n
        : BigInt(chargedMicrousd) > BigInt(a.reserved_microusd)
          ? BigInt(chargedMicrousd)
          : BigInt(a.reserved_microusd);
    await client.query(
      'UPDATE public.import_daily_usage SET reserved_microusd=reserved_microusd-$2,charged_microusd=charged_microusd+$3 WHERE day=$1',
      [a.budget_day, a.reserved_microusd, charge.toString()],
    );
    if (content)
      await client.query(
        'INSERT INTO public.import_outputs(item_id,fence,content) VALUES($1,$2,$3::jsonb)',
        [i.id, fence, JSON.stringify(content)],
      );
    await client.query(
      'UPDATE public.import_attempts SET status=$3,error_code=$4,charged_microusd=$5,finished_at=now() WHERE item_id=$1 AND fence=$2',
      [i.id, fence, outcome, storedErrorCode, charge.toString()],
    );
    await client.query('UPDATE public.import_items SET status=$2 WHERE id=$1', [i.id, outcome]);
    await audit(client, b.id, i.id, outcome);
    return {
      item_id: i.id,
      status: outcome,
      ...(errorCode ? { error_code: errorCode } : {}),
      ...(diagnostic ? { fetch_diagnostic: diagnostic } : {}),
    };
  });
}

/** Service-only queue metadata; never exposed through an unauthenticated API. */
export async function getImportQueue({
  pool,
  parserVersion,
  parserTransition,
  reserveMicrousd = 0,
}) {
  if (typeof parserVersion !== 'string' || !/^[a-zA-Z0-9._/-]{1,100}$/.test(parserVersion))
    importFail('invalid_parser');
  money(reserveMicrousd);
  return transaction(
    pool,
    async (client) =>
      (
        await client.query(
          `SELECT b.owner_id AS owner,b.id AS "batchId",i.id AS "itemId",i.status
    FROM public.import_items i JOIN public.import_batches b ON b.id=i.batch_id
    WHERE NOT b.cancelled AND ((i.status='queued' AND (b.configuration->>'parserVersion'=$1 OR ${importTransitionEligibilitySql('$3')}) AND i.fence<5
      AND (SELECT COALESCE(sum(${attemptBudgetSQL}),0) FROM public.import_attempts a JOIN public.import_items x ON x.id=a.item_id WHERE x.batch_id=b.id)+$2::bigint<=(b.configuration->>'batchLimitMicrousd')::bigint)
      OR (i.status='running' AND EXISTS (
      SELECT 1 FROM public.import_attempts a WHERE a.item_id=i.id AND a.fence=i.fence AND a.lease_until<=now())))
    ORDER BY CASE WHEN i.status='running' THEN 0 ELSE 1 END,i.created_at,i.id LIMIT 10`,
          [parserVersion, reserveMicrousd, runtimePredecessor(parserTransition, parserVersion)],
        )
      ).rows,
    true,
  );
}
export async function getImportOutput({ pool, owner, batchId, itemId }) {
  return transaction(
    pool,
    async (client) => {
      const b = await batch(client, batchId, owner);
      if (b.deleted_at) importFail('not_found');
      const row = (
        await client.query(
          `SELECT o.content FROM public.import_outputs o JOIN public.import_items i ON i.id=o.item_id
      WHERE i.batch_id=$1 AND i.id=$2 AND i.status='completed' AND i.fence=o.fence`,
          [batchId, importUuid(itemId)],
        )
      ).rows[0];
      if (!row) importFail('not_found');
      return row.content;
    },
    true,
  );
}
export async function cancelImportBatch({ pool, owner, id }) {
  return transaction(pool, async (client) => {
    const b = await batch(client, id, owner, true);
    if (!b.cancelled) {
      await client.query('UPDATE public.import_batches SET cancelled=true WHERE id=$1', [id]);
      // A running external operation may still incur cost: retain reservations.
      await client.query(
        "UPDATE public.import_attempts a SET status='cancelled',finished_at=now() FROM public.import_items i WHERE i.batch_id=$1 AND a.item_id=i.id AND a.fence=i.fence AND a.status='running'",
        [id],
      );
      await client.query(
        "UPDATE public.import_items SET status='cancelled',fence=fence+1 WHERE batch_id=$1 AND status IN ('awaiting_upload','queued','running')",
        [id],
      );
      await audit(client, id, null, 'cancelled');
    }
    return detail(client, { ...b, cancelled: true });
  });
}
export async function retryImportItem({ pool, owner, batchId, itemId }) {
  return transaction(pool, async (client) => {
    const b = await batch(client, batchId, owner, true),
      i = await item(client, b.id, itemId);
    if (b.cancelled || i.status !== 'failed' || i.fence >= 5 || i.kind !== 'url')
      importFail('retry_not_allowed');
    // The service snapshot is only an early rejection. Recheck under the same
    // batch/item locks used by document confirmation and worker completion.
    const received = await client.query(
      'SELECT item_id FROM public.import_documents WHERE item_id=$1',
      [i.id],
    );
    if (received.rows.length) importFail('retry_not_allowed');
    const previous = (
      await client.query(
        'SELECT error_code FROM public.import_attempts WHERE item_id=$1 AND fence=$2',
        [i.id, i.fence],
      )
    ).rows[0];
    if (previous?.error_code === 'source_unavailable') importFail('retry_not_allowed');
    await client.query("UPDATE public.import_items SET status='queued' WHERE id=$1", [i.id]);
    await audit(client, b.id, i.id, 'retried');
    return { item_id: i.id, status: 'queued' };
  });
}

/** Expiration is explicit and fenced. Paid/unknown work is never blindly retried. */
export async function expireImportAttempt({ pool, owner, batchId, itemId }) {
  return transaction(pool, async (client) => {
    const b = await batch(client, batchId, owner, true),
      i = await item(client, b.id, itemId);
    if (b.cancelled || i.status !== 'running') return { changed: false };
    const a = (
      await client.query(
        `SELECT ${selectColumns('import_attempts')},lease_until<=now() AS expired FROM public.import_attempts WHERE item_id=$1 AND fence=$2 FOR UPDATE`,
        [i.id, i.fence],
      )
    ).rows[0];
    if (!a?.expired) return { changed: false };
    const outcome = BigInt(a.reserved_microusd) === 0n ? 'failed' : 'unknown';
    await client.query(
      'UPDATE public.import_attempts SET status=$3,error_code=$4,finished_at=now() WHERE item_id=$1 AND fence=$2',
      [i.id, i.fence, outcome, 'outcome_unknown'],
    );
    await client.query('UPDATE public.import_items SET status=$2 WHERE id=$1', [i.id, outcome]);
    await audit(client, b.id, i.id, outcome);
    return { changed: true, status: outcome };
  });
}

export async function deleteImportBatch({ pool, owner, id }) {
  return transaction(pool, async (client) => {
    const b = await batch(client, id, owner, true);
    if (b.deleted_at) return detail(client, b);
    const active = await client.query(
      `SELECT 1 FROM public.import_items i
       LEFT JOIN public.import_attempts a ON a.item_id=i.id
       WHERE i.batch_id=$1 AND (i.status IN ('running','unknown') OR
         (a.status IN ('running','cancelled','unknown') AND a.lease_until>clock_timestamp())) LIMIT 1`,
      [id],
    );
    if (active.rows.length) importFail('task_active');
    await client.query(
      "UPDATE public.import_items SET status='cancelled',fence=fence+1 WHERE batch_id=$1 AND status IN ('awaiting_upload','queued')",
      [id],
    );
    const row = (
      await client.query(
        `UPDATE public.import_batches SET cancelled=true,deleted_at=clock_timestamp() WHERE id=$1 RETURNING ${selectColumns('import_batches')}`,
        [id],
      )
    ).rows[0];
    // Existing audit vocabulary and original cleanup remain unchanged.
    await audit(client, id, null, 'cancelled');
    return detail(client, row);
  });
}
