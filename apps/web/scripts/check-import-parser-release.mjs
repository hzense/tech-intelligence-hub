import console from 'node:console';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { assertImportRole } from '../../../packages/database/src/import-role.mjs';
import { importTransitionEligibilitySql } from '../../../packages/database/src/import-store.mjs';
import { importParserVersion } from '../../../packages/ingestion/src/import-parser-source.mjs';
import { importParserPredecessor } from '../../../packages/ingestion/src/import-parser-transition.mjs';

// Print only the stage selected by this script. An upstream exception may contain credentials.
class ReleaseCheckError extends Error {}

export async function inspectImportParserQueue(client, version, predecessor = null) {
  const { rows } = await client.query(
    `WITH previous_work AS (
       SELECT b.owner_id, CASE WHEN ${importTransitionEligibilitySql('$2')}
         THEN 'compatible_queued' ELSE i.status END AS kind
       FROM public.import_batches b JOIN public.import_items i ON i.batch_id=b.id
       WHERE b.deleted_at IS NULL AND NOT b.cancelled
         AND b.configuration->>'parserVersion' IS DISTINCT FROM $1
         AND i.status IN ('awaiting_upload','queued','running')
       UNION ALL
       SELECT b.owner_id, 'active_lease' AS kind
       FROM public.import_attempts a JOIN public.import_items i ON i.id=a.item_id
         JOIN public.import_batches b ON b.id=i.batch_id
       WHERE a.parser_version IS DISTINCT FROM $1 AND a.lease_until>now()
         AND a.status IN ('running','unknown','cancelled')
     )
     SELECT count(DISTINCT owner_id)::int AS owners,
       count(*) FILTER (WHERE kind='awaiting_upload')::int AS awaiting_upload,
       count(*) FILTER (WHERE kind='queued')::int AS queued,
       count(*) FILTER (WHERE kind='compatible_queued')::int AS compatible_queued,
       count(*) FILTER (WHERE kind='running')::int AS running,
       count(*) FILTER (WHERE kind='active_lease')::int AS active_leases
     FROM previous_work`,
    [version, predecessor],
  );
  return rows[0];
}

export async function checkImportParserRelease(
  env,
  createClient = (options) => new pg.Client(options),
) {
  if (env.HZENSE_IMPORT_PARSER_RELEASE_CHECK !== '1' || env.VERCEL_ENV !== 'production')
    return { status: 'skipped' };
  if (env.VERCEL !== '1' || env.HZENSE_LOCAL_DEVELOPMENT === '1')
    throw new ReleaseCheckError('import_parser_release_configuration_invalid');
  const { diagnoseCloudImportDatabase } = await import('../lib/import-config.ts').catch(() => {
    throw new ReleaseCheckError('import_parser_release_dependencies_unavailable');
  });
  if (!env.HZENSE_IMPORT_PARSER_SNAPSHOT_ID?.trim() || diagnoseCloudImportDatabase(env).length)
    throw new ReleaseCheckError('import_parser_release_configuration_invalid');
  const version = importParserVersion(env.HZENSE_IMPORT_PARSER_SNAPSHOT_ID);
  let predecessor;
  try {
    predecessor = importParserPredecessor(env.HZENSE_IMPORT_PARSER_TRANSITION, version);
    if (env.HZENSE_IMPORT_PARSER_TRANSITION && !predecessor) throw new Error();
  } catch {
    throw new ReleaseCheckError('import_parser_release_configuration_invalid');
  }
  const client = createClient({
    connectionString: env.HZENSE_IMPORT_DATABASE_URL,
    connectionTimeoutMillis: 3500,
    query_timeout: 6000,
    enableChannelBinding: true,
    application_name: 'hzense-import-parser-release-check',
  });
  // Disconnecting aborts a failed read-only transaction. No data leaves this
  // transaction apart from aggregate counts, including for hidden workloads.
  let stage = 'connection';
  try {
    // pg may also emit a background socket error between queries. Report only fixed codes.
    client.on?.('error', () => {});
    await client.connect();
    stage = 'transaction';
    await client.query('BEGIN READ ONLY');
    await client.query('SET LOCAL search_path=pg_catalog,pg_temp');
    await client.query("SET LOCAL statement_timeout='5s'");
    stage = 'role_check';
    await assertImportRole(client);
    stage = 'queue_check';
    const counts = await inspectImportParserQueue(client, version, predecessor);
    await client.query('COMMIT');
    const blocked =
      counts.awaiting_upload > 0 ||
      counts.queued > 0 ||
      counts.running > 0 ||
      counts.active_leases > 0;
    return { status: blocked ? 'blocked' : 'ready', counts };
  } catch {
    throw new ReleaseCheckError(`import_parser_release_${stage}_unavailable`);
  } finally {
    await client.end().catch(() => undefined);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const report = await checkImportParserRelease(process.env);
    if (report.status !== 'skipped') console.info(JSON.stringify(report));
    if (report.status === 'blocked') process.exitCode = 1;
  } catch (error) {
    console.error(
      error instanceof ReleaseCheckError
        ? error.message
        : 'import_parser_release_check_unavailable',
    );
    process.exitCode = 1;
  }
}
