import { isDeepStrictEqual } from 'node:util';
import { sleep } from 'workflow';
import { automationLimits } from '../lib/server/automation';
import { automationPool } from '../lib/server/automation-store-access';
import { assertTrackedInsightTopics } from '../lib/server/insight-topics';
import * as store from '../../../packages/database/src/automation-store.mjs';
import { automationStableId } from '../../../packages/database/src/automation-contract.mjs';
import { executeImportAdmin, runImportItem } from '../lib/server/import-service';
import { importAdmissionCode } from '../lib/import-admission';
import {
  executeGeneration,
  failQueuedGeneration,
  queueGeneration,
} from '../lib/server/signal-generation';
import { start } from 'workflow/api';
import { signalGenerationWorkflow } from './signal-generation';
import { localSignalGenerationWorkflow } from './local-signal-generation';
import { recheckPublicationStep } from './publication-recheck';
import { runLocalTopicInsightStep } from './local-topic-insight';
import {
  isLocalAutomationSchedulerEnabled,
  isLocalRealAutomationEnabled,
} from '../lib/local-development';
import { automaticPublicationAvailable } from '../lib/automatic-publication';
import { discoverSources } from '../lib/server/source-discovery';
import {
  appendAutomationSourceFailure,
  appendAutomationImportFailure,
  automationSourceFailureCode,
  readAutomationSourceFailures,
  type AutomationSourceFailureCode,
} from '../lib/automation-source-failures';
import {
  canTrySourceFallback,
  readAutomationSourceFallbacks,
  sourceFallbackLimit,
  sourceFallbackUrls,
  type AutomationSourceFallback,
} from '../lib/automation-source-fallbacks';
import {
  startTopicInsightSandbox,
  pollTopicInsightSandbox,
  stopTopicInsightSandbox,
  type TopicInsightSandboxHandle,
} from '../lib/server/topic-insight-sandbox';

type SourceItem = {
  id: string;
  status: string;
  kind: string;
  url: string;
  error_code?: string | null;
  fetch_diagnostic?: unknown;
};
type SourceBatch = { id: string; items: SourceItem[] };
type GenerationDispatch = { id: string; queuedAt: string };
type QueuedSource = { url: string; originalUrl?: string; generationId: string; queuedAt: string };

// Share the waiting allowance across primary and fallback sources. Thirty
// minutes of durable waits leave room for parsing within the two-hour run lease.
const importBusyWaitLimit = 60;

/** Called only from steps: a local marker must never fall back to cloud execution. */
function assertLocalAutomationExecution(kind?: 'source_collection' | 'topic_insight') {
  if (process.env.HZENSE_LOCAL_DEVELOPMENT !== '1') return false;
  if (
    !isLocalRealAutomationEnabled() ||
    (kind !== undefined && !['source_collection', 'topic_insight'].includes(kind))
  )
    throw new Error('execution_disabled');
  return true;
}

function assertLocalAutomationRun(
  run: Pick<store.AutomationRun, 'snapshot' | 'trigger'>,
  expectedKind?: 'source_collection' | 'topic_insight',
) {
  if (expectedKind && run.snapshot.kind !== expectedKind) throw new Error('execution_disabled');
  if (
    assertLocalAutomationExecution(run.snapshot.kind) &&
    run.trigger !== 'manual' &&
    !(run.trigger === 'scheduled' && isLocalAutomationSchedulerEnabled())
  )
    throw new Error('execution_disabled');
  // The saved run snapshot is the only consent source, including workflow
  // resumption. Changing a configuration or global flag cannot upgrade it.
  if (
    run.snapshot.kind === 'source_collection' &&
    run.snapshot.publicationMode === 'automatic' &&
    !automaticPublicationAvailable(process.env)
  )
    throw new store.AutomationError('automatic_publication_unavailable');
}

export async function automationWorkflow(owner: string, id: string) {
  'use workflow';
  const run = await claim(owner, id);
  if (!run) return 'already_started_or_finished';
  if (run.kind === 'topic_insight') {
    if (run.local) return runLocalTopicInsightStep(owner, id, run.lease_token!);
    let handle: TopicInsightSandboxHandle | 'dispatch_unconfirmed' | null;
    try {
      handle = await startTopicWorker(owner, id);
    } catch {
      return reconcileTopic(owner, id, 'launch_unconfirmed');
    }
    if (!handle) return 'already_started_or_finished';
    if (handle === 'dispatch_unconfirmed')
      return reconcileTopic(owner, id, 'observation_unconfirmed');
    for (let poll = 0; poll < 60; poll++) {
      await sleep('30s');
      let state;
      try {
        state = await pollTopicWorker(handle);
      } catch {
        // A failed observation can coincide with a live, already paid worker.
        continue;
      }
      if (state !== 'running') {
        await stopTopicWorker(handle);
        return reconcileTopic(owner, id, 'exited');
      }
    }
    return reconcileTopic(owner, id, 'observation_unconfirmed');
  }
  let sourceBatch: SourceBatch | undefined;
  let visited = 0;
  try {
    const urls = await findSources(owner, run.id);
    if (urls === null) return 'already_started_or_finished';
    if (!urls.length) {
      await finishSourceRun(owner, run.id, run.lease_token!, {
        generationIds: [],
        queuedSources: [],
        failed: 0,
        skipped: 0,
        unknown: 0,
      });
      return 'no_new_sources';
    }
    const batch = await createSourceBatch(owner, run.id, urls);
    sourceBatch = batch;
    const generationIds: string[] = [];
    const generationDispatches: GenerationDispatch[] = [];
    const queuedSources: QueuedSource[] = [];
    let failed = 0;
    let skipped = 0;
    let unknown = 0;
    let importBusyWaits = 0;
    let dispatchUnconfirmed = false;
    let dispatchError: unknown;
    try {
      for (const item of batch.items) {
        visited++;
        if (item.kind !== 'url') continue;
        let selectedItem = item;
        let selectedBatchId = batch.id;
        let status = selectedItem.status;
        for (let attempt = 0; attempt <= sourceFallbackLimit; attempt++) {
          if (status !== 'completed') {
            status = await importSourceItem(
              owner,
              selectedBatchId,
              selectedItem.id,
              run.id,
              importBusyWaits < importBusyWaitLimit,
            );
            while (status === 'busy') {
              importBusyWaits++;
              await sleep('30s');
              status = await importSourceItem(
                owner,
                selectedBatchId,
                selectedItem.id,
                run.id,
                importBusyWaits < importBusyWaitLimit,
              );
            }
          }
          // Admission refusals did not fetch a source. Only a confirmed fetch
          // failure may select a different URL; unknown outcomes never retry.
          if (status !== 'failed' || attempt === sourceFallbackLimit) break;
          const fallback = await createFallbackSourceBatch(
            owner,
            run.id,
            batch.id,
            item.id,
            item.url,
            attempt,
          );
          if (!fallback) break;
          selectedBatchId = fallback.id;
          selectedItem = fallback.items[0]!;
          status = selectedItem.status;
        }
        if (status !== 'completed') {
          if (status === 'unknown') unknown++;
          else failed++;
          continue;
        }
        const generation = await createPrivateGeneration(
          owner,
          run.id,
          selectedBatchId,
          selectedItem.id,
        );
        if (generation === 'duplicate_source') skipped++;
        else if (generation) {
          generationIds.push(generation.id);
          generationDispatches.push(generation);
          queuedSources.push({
            url: selectedItem.url,
            ...(selectedItem.id !== item.id ? { originalUrl: item.url } : {}),
            generationId: generation.id,
            queuedAt: generation.queuedAt,
          });
          await markSourceDispatch(owner, run.id, run.lease_token!, {
            batchId: batch.id,
            generationIds,
            queuedSources,
            failed,
            skipped,
            unknown,
          });
        } else failed++;
      }
      await markSourceDispatch(owner, run.id, run.lease_token!, {
        batchId: batch.id,
        generationIds,
        queuedSources,
        failed,
        skipped,
        unknown,
      });
    } finally {
      // A later source or receipt write can fail after earlier tasks were queued.
      // Dispatch each confirmed queue receipt exactly once before leaving this run;
      // never retry the uncertain source or erase its pinned request ID.
      for (const generation of generationDispatches) {
        try {
          if (!(await dispatchGeneration(owner, run.id, generation))) failed++;
        } catch (error) {
          // A failed cleanup must remain visible, but it must not strand the
          // other queue receipts that this run has already persisted.
          failed++;
          if (!dispatchUnconfirmed) dispatchError = error;
          dispatchUnconfirmed = true;
        }
      }
    }
    await markSourceDispatch(owner, run.id, run.lease_token!, {
      batchId: batch.id,
      generationIds,
      queuedSources,
      failed,
      skipped,
      unknown,
    });
    if (dispatchUnconfirmed) throw dispatchError;
    const status = await finishSourceRun(owner, run.id, run.lease_token!, {
      batchId: batch.id,
      generationIds,
      queuedSources,
      failed,
      skipped,
      unknown,
    });
    return status === 'unknown' ? 'outcome_unknown' : status;
  } catch {
    const status = await failSourceRun(owner, run.id, run.lease_token!);
    // The current item may already have performed an external operation. Hand off
    // only the untouched tail of this original batch, after its parent settles.
    if (sourceBatch) {
      for (const item of sourceBatch.items.slice(visited)) {
        if (item.kind !== 'url' || item.status !== 'queued') continue;
        if (!(await resumeUnvisitedImport(owner, run.id, sourceBatch.id, item.id))) break;
      }
    }
    return status;
  } finally {
    // The collection and its billing are already settled. Never turn a
    // publication outage into another discovery or generation attempt.
    if (run.recheck) {
      try {
        await recheckPublicationStep(owner, run.id);
      } catch {
        // The isolated step records the failure. A later schedule can try again.
      }
    }
  }
}

async function resumeUnvisitedImport(
  owner: string,
  runId: string,
  batchId: string,
  itemId: string,
) {
  'use step';
  try {
    const run = await store.readAutomationRun({ pool: automationPool, owner, id: runId });
    assertLocalAutomationRun(run, 'source_collection');
    if (
      run.status !== 'unknown' ||
      run.phase !== 'source_failed' ||
      !run.finished_at ||
      run.lease_token ||
      run.lease_until ||
      run.result?.batchId !== batchId
    )
      return false;
    const result = await runImportItem(owner, batchId, itemId, true);
    return result.status === 'completed' || result.status === 'failed';
  } catch (error) {
    // Another worker/admin can win the same first claim. A busy worker, budget
    // refusal or unconfirmed operation leaves the remaining items for the console.
    if (error instanceof Error && 'code' in error && error.code === 'not_claimable') return true;
    console.warn('automation_import_recovery_deferred', { runId, batchId, itemId });
    return false;
  }
}
resumeUnvisitedImport.maxRetries = 0;

async function claim(owner: string, id: string) {
  'use step';
  const local = assertLocalAutomationExecution();
  // Reject unavailable automatic publication or unsupported local tasks before
  // reserving money. This reads the immutable run, not its current configuration.
  const pending = await store.readAutomationRun({ pool: automationPool, owner, id });
  if (['completed', 'failed', 'unknown', 'cancelled'].includes(pending.status)) return null;
  try {
    assertLocalAutomationRun(pending);
    if (pending.snapshot.kind === 'topic_insight' && pending.snapshot.topicIds?.length !== 0)
      await assertTrackedInsightTopics(pending.snapshot.topicIds);
  } catch (error) {
    if (
      error instanceof store.AutomationError &&
      (error.code === 'insight_topic_not_leaf' || error.code === 'insight_topic_not_tracked')
    )
      await store.rejectInsightTopicsBeforeClaim({
        pool: automationPool,
        owner,
        id,
        errorCode: error.code,
      });
    if (
      error instanceof store.AutomationError &&
      error.code === 'automatic_publication_unavailable'
    )
      await store.rejectAutomaticPublicationBeforeClaim({ pool: automationPool, owner, id });
    throw error;
  }
  const run = await store.claimAutomationRun({
    pool: automationPool,
    owner,
    id,
    limits: automationLimits(),
  });
  return run
    ? {
        id: run.id,
        kind: run.snapshot.kind,
        lease_token: run.lease_token,
        local,
        recheck:
          run.trigger === 'scheduled' &&
          run.snapshot.kind === 'source_collection' &&
          run.snapshot.publicationMode === 'automatic' &&
          !!run.snapshot.discovery,
      }
    : null;
}
claim.maxRetries = 0;
async function findSources(owner: string, id: string) {
  'use step';
  assertLocalAutomationExecution('source_collection');
  // A resumed workflow may reuse its completed claim step. Recheck the saved
  // policy and execution capability before crossing the paid discovery fence.
  const run = await store.readAutomationRun({ pool: automationPool, owner, id });
  assertLocalAutomationRun(run, 'source_collection');
  try {
    return await discoverSources(owner, id);
  } catch (error) {
    // Handle a lost fence/CAS inside the step. Workflow wraps thrown errors,
    // while a null result survives serialization and cannot trigger cleanup of
    // another execution's state and budget reservation.
    if (error instanceof Error && error.message === 'stale_attempt') return null;
    throw error;
  }
}
findSources.maxRetries = 0;
async function createSourceBatch(
  owner: string,
  runId: string,
  urls: string[],
): Promise<SourceBatch> {
  'use step';
  assertLocalAutomationExecution('source_collection');
  const run = await store.readAutomationRun({ pool: automationPool, owner, id: runId });
  assertLocalAutomationRun(run, 'source_collection');
  if (run.status !== 'running' || run.snapshot.kind !== 'source_collection')
    throw new Error('stale_attempt');
  const batch = (await executeImportAdmin(owner, 'POST', {
    action: 'create',
    request: {
      id: automationStableId({ runId, kind: 'import' }),
      intent: 'preview',
      manifest: { files: [], urlLines: urls.join('\n') },
    },
  })) as SourceBatch;
  await store.updateAutomationRun({
    pool: automationPool,
    owner,
    id: runId,
    token: run.lease_token!,
    phase: 'importing_sources',
    result: { ...run.result, batchId: batch.id },
  });
  return {
    id: batch.id,
    items: batch.items.map((item: { id: string; status: string; kind: string }, index) => ({
      id: item.id,
      status: item.status,
      kind: item.kind,
      url: urls[index]!,
    })),
  };
}
createSourceBatch.maxRetries = 0;
async function createFallbackSourceBatch(
  owner: string,
  runId: string,
  primaryBatchId: string,
  primaryItemId: string,
  primaryUrl: string,
  attempt: number,
): Promise<SourceBatch | null> {
  'use step';
  assertLocalAutomationExecution('source_collection');
  const run = await store.readAutomationRun({ pool: automationPool, owner, id: runId });
  assertLocalAutomationRun(run, 'source_collection');
  if (
    run.status !== 'running' ||
    run.result?.batchId !== primaryBatchId ||
    !Number.isInteger(attempt) ||
    attempt < 0 ||
    attempt >= sourceFallbackLimit
  )
    throw new Error('stale_attempt');
  const receipts = readAutomationSourceFallbacks(run.result?.sourceFallbacks);
  const prior = receipts.filter((entry) => entry.primaryItemId === primaryItemId);
  // A previous unacknowledged create is not an invitation to try another URL.
  if (prior.length !== attempt) throw new Error('source_outcome_unknown');
  const failedItemId = attempt === 0 ? primaryItemId : prior[attempt - 1]?.itemId;
  if (!failedItemId) throw new Error('source_outcome_unknown');
  const failure = readAutomationSourceFailures(run.result?.sourceFailures).find(
    (entry) => entry.itemId === failedItemId,
  );
  if (!canTrySourceFallback(failure)) return null;
  const url = sourceFallbackUrls(run.result?.discovery, primaryUrl)[attempt];
  if (!url || receipts.some((entry) => entry.url === url)) return null;
  const batchId = automationStableId({
    runId,
    itemId: primaryItemId,
    kind: 'import_fallback',
    attempt,
  });
  const receipt = { primaryItemId, originalUrl: primaryUrl, batchId, url };
  // Pin provenance and deterministic identity BEFORE the import commit boundary.
  // A lost acknowledgement leaves a read-only reconciliation trail, never a new search.
  const sourceFallbacks: AutomationSourceFallback[] = [...receipts, receipt];
  await store.updateAutomationRun({
    pool: automationPool,
    owner,
    id: runId,
    token: run.lease_token!,
    phase: 'importing_sources',
    result: { ...run.result, sourceFallbacks },
  });
  const batch = (await executeImportAdmin(owner, 'POST', {
    action: 'create',
    request: { id: batchId, intent: 'preview', manifest: { files: [], urlLines: url } },
  })) as SourceBatch;
  if (batch.id !== batchId || batch.items.length !== 1 || batch.items[0]?.kind !== 'url')
    throw new Error('source_outcome_unknown');
  const item = batch.items[0]!;
  sourceFallbacks[sourceFallbacks.length - 1] = { ...receipt, itemId: item.id };
  await store.updateAutomationRun({
    pool: automationPool,
    owner,
    id: runId,
    token: run.lease_token!,
    phase: 'importing_sources',
    result: { ...run.result, sourceFallbacks },
  });
  console.info('automation_source_fallback', {
    runId,
    primaryItemId,
    batchId,
    itemId: item.id,
    attempt,
  });
  return { id: batchId, items: [{ id: item.id, status: item.status, kind: item.kind, url }] };
}
createFallbackSourceBatch.maxRetries = 0;
async function importSourceItem(
  owner: string,
  batchId: string,
  itemId: string,
  runId: string,
  allowBusyRetry: boolean,
) {
  'use step';
  assertLocalAutomationExecution('source_collection');
  // Durable waits may resume after a switch or run state changed. Recheck the
  // original consent before attempting another claim, even for local execution.
  const current = await store.readAutomationRun({ pool: automationPool, owner, id: runId });
  assertLocalAutomationRun(current, 'source_collection');
  const leaseUntil = current.lease_until ? new Date(current.lease_until).getTime() : NaN;
  const belongsToRun =
    current.result?.batchId === batchId ||
    readAutomationSourceFallbacks(current.result?.sourceFallbacks).some(
      (entry) => entry.batchId === batchId && entry.itemId === itemId,
    );
  if (
    current.status !== 'running' ||
    !current.lease_token ||
    !Number.isFinite(leaseUntil) ||
    leaseUntil <= Date.now() ||
    !belongsToRun
  )
    throw new Error('stale_attempt');
  let outcome: Pick<SourceItem, 'status' | 'error_code' | 'fetch_diagnostic'> | undefined;
  let admission: ReturnType<typeof importAdmissionCode> = null;
  try {
    const result = (await runImportItem(owner, batchId, itemId)) as unknown as NonNullable<
      typeof outcome
    >;
    if (['completed', 'failed', 'cancelled', 'unknown'].includes(result.status)) outcome = result;
  } catch (error) {
    admission = importAdmissionCode(error);
    // A thrown transport/commit error is not proof that the item failed. Read
    // back its durable result once; do not retry a fetch, parser or AI call.
  }
  if (!outcome) {
    const batch = (await executeImportAdmin(owner, 'POST', {
      action: 'detail',
      batchId,
    })) as SourceBatch;
    const item = batch.items.find((row) => row.id === itemId);
    if (!item) throw new Error('source_outcome_unknown');
    if (['completed', 'failed', 'cancelled', 'unknown'].includes(item.status)) outcome = item;
    else if (item.status === 'queued' && admission) {
      // This marker can only originate before the worker owns a lease. The
      // readback also rules out a different worker having started this item.
      if (admission === 'worker_busy' && allowBusyRetry) {
        console.info('automation_import_waiting', { runId, batchId, itemId });
        return 'busy';
      }
      outcome = {
        status: admission === 'cancelled' ? 'cancelled' : 'blocked',
        error_code: admission,
      };
    } else outcome = { status: 'unknown' };
  }
  if (runId && outcome.status !== 'completed') {
    // Persist a sanitized receipt, including uncertainty. A lost receipt write stops
    // reconciliation; it must never trigger another fetch or paid search.
    const run = await store.readAutomationRun({ pool: automationPool, owner, id: runId });
    assertLocalAutomationRun(run, 'source_collection');
    const fallbackBatch = readAutomationSourceFallbacks(run.result?.sourceFallbacks).some(
      (entry) => entry.batchId === batchId && entry.itemId === itemId,
    );
    if (run.status !== 'running' || (run.result?.batchId !== batchId && !fallbackBatch))
      throw new Error('stale_attempt');
    await store.updateAutomationRun({
      pool: automationPool,
      owner,
      id: runId,
      token: run.lease_token!,
      phase: 'importing_sources',
      result: {
        ...run.result,
        sourceFailures: appendAutomationImportFailure(run.result?.sourceFailures, itemId, outcome),
      },
    });
  }
  return outcome.status;
}
importSourceItem.maxRetries = 0;
async function createPrivateGeneration(
  owner: string,
  runId: string,
  batchId: string,
  itemId: string,
): Promise<GenerationDispatch | 'duplicate_source' | null> {
  'use step';
  assertLocalAutomationExecution('source_collection');
  const run = await store.readAutomationRun({ pool: automationPool, owner, id: runId });
  assertLocalAutomationRun(run, 'source_collection');
  if (
    run.status !== 'running' ||
    run.snapshot.kind !== 'source_collection' ||
    !run.snapshot.profileId ||
    !run.snapshot.profileRevision
  )
    throw new Error('stale_attempt');
  const id = automationStableId({ runId, itemId, kind: 'generation' });
  const generationIds = Array.isArray(run.result?.generationIds)
    ? run.result.generationIds.filter((value): value is string => typeof value === 'string')
    : [];
  // Pin the stable request ID before crossing either database commit boundary.
  // A lost create/queue acknowledgement must remain reconcilable; it must not
  // disappear into the ordinary per-source failed count or cause a fresh task.
  await store.updateAutomationRun({
    pool: automationPool,
    owner,
    id: runId,
    token: run.lease_token!,
    phase: 'creating_candidates',
    result: {
      ...run.result,
      generationIds: [...new Set([...generationIds, id])],
    },
  });
  let created;
  let refusalCode: AutomationSourceFailureCode | null = null;
  try {
    created = await executeGeneration(
      owner,
      {
        action: 'create',
        id,
        batchId,
        itemId,
        profileId: run.snapshot.profileId,
        profileRevision: run.snapshot.profileRevision,
        consent: true,
        // Only the immutable collection snapshot authorizes publication; absent
        // (historical) and manual modes stay private even if the global flag is on.
        automaticPublicationConsent: run.snapshot.publicationMode === 'automatic',
      },
      undefined,
      // This argument is internal workflow context, not part of the browser body.
      // Keep the original snapshot and selected discovery receipts across delays.
      run.snapshot.publicationMode === 'automatic' && run.snapshot.discovery ? run : undefined,
    );
  } catch (error) {
    // Only explicit, pre-commit refusals can be counted as a failed source.
    // Unrecognized failures (including commit_unknown) retain the request ID
    // and stop the run for read-only reconciliation, without retrying creation.
    refusalCode = automationSourceFailureCode(
      error && typeof error === 'object' && 'code' in error ? error.code : null,
    );
    if (!refusalCode) throw new Error('generation_creation_unconfirmed');
  }
  if (!created || created.id !== id) {
    // Semantic deduplication may return a separately created task. Do not
    // commandeer/requeue that task or claim that our stable ID was persisted.
    await store.updateAutomationRun({
      pool: automationPool,
      owner,
      id: runId,
      token: run.lease_token!,
      phase: 'creating_candidates',
      result: {
        ...run.result,
        ...(refusalCode || created
          ? {
              sourceFailures: appendAutomationSourceFailure(
                run.result?.sourceFailures,
                itemId,
                refusalCode ?? 'duplicate_source',
              ),
            }
          : {}),
      },
    });
    return refusalCode === 'duplicate_source' || created ? 'duplicate_source' : null;
  }
  const queued = await queueGeneration(owner, id);
  const progressAt = queued.progress_at;
  // The millisecond-precision queue receipt is the worker admission fence.
  // Never synthesize it or requeue just because dispatch was not acknowledged.
  if (
    queued.status !== 'pending' ||
    queued.progress_phase !== 'queued' ||
    !(typeof progressAt === 'string' || progressAt instanceof Date) ||
    !Number.isFinite(new Date(progressAt).getTime())
  )
    throw new Error('generation_queue_unconfirmed');
  return { id, queuedAt: new Date(progressAt).toISOString() };
}
createPrivateGeneration.maxRetries = 0;
async function finishSourceRun(
  owner: string,
  id: string,
  token: string,
  result: {
    batchId?: string;
    generationIds: string[];
    queuedSources: QueuedSource[];
    failed: number;
    skipped: number;
    unknown?: number;
  },
) {
  'use step';
  const run = await store.readAutomationRun({ pool: automationPool, owner, id });
  const status = result.unknown
    ? 'unknown'
    : result.failed && !result.generationIds.length
      ? 'failed'
      : 'completed';
  await store.updateAutomationRun({
    pool: automationPool,
    owner,
    id,
    token,
    phase: result.generationIds.length
      ? 'candidate_tasks_queued'
      : result.failed || result.unknown
        ? 'source_failed'
        : 'no_new_sources',
    result: { ...run.result, ...result },
    status,
    ...(result.unknown ? { errorCode: 'outcome_unknown' } : {}),
    costMicrousd: Number(run.result?.discoveryCostMicrousd ?? 0),
    costSource: run.result?.discoveryCostSource === 'provider' ? 'provider' : 'estimate',
  });
  return status;
}
finishSourceRun.maxRetries = 0;
function isCheckpointStorageError(error: unknown) {
  return (
    error instanceof store.AutomationError &&
    ['commit_unknown', 'database_unavailable'].includes(error.code)
  );
}
async function markSourceDispatch(
  owner: string,
  id: string,
  token: string,
  result: {
    batchId: string;
    generationIds: string[];
    queuedSources: QueuedSource[];
    failed: number;
    skipped: number;
    unknown: number;
  },
) {
  'use step';
  const target = { pool: automationPool, owner, id };
  const run = await store.readAutomationRun(target).catch((error: unknown) => {
    if (!isCheckpointStorageError(error)) throw error;
    return store.readAutomationRun(target);
  });
  if (
    run.status !== 'running' ||
    run.lease_token !== token ||
    run.result?.batchId !== result.batchId
  )
    throw new store.AutomationError('stale_attempt');
  const checkpoint = {
    ...target,
    token,
    expectedPhase: run.phase,
    expectedResult: run.result,
    phase: 'dispatching_candidates',
    result: { ...run.result, ...result },
  };
  // Only this database checkpoint is replayable. Keep the original precondition
  // for the retry, so a late write cannot replace a newer progress receipt.
  for (let attempt = 1; ; attempt++) {
    try {
      await store.updateAutomationRun(checkpoint);
      return;
    } catch (error) {
      if (!isCheckpointStorageError(error)) throw error;
      const saved = await store.readAutomationRun(target);
      if (saved.status !== 'running' || saved.lease_token !== token) throw error;
      if (saved.phase === checkpoint.phase && isDeepStrictEqual(saved.result, checkpoint.result))
        return;
      if (
        attempt === 2 ||
        saved.phase !== run.phase ||
        !isDeepStrictEqual(saved.result, run.result)
      )
        throw error;
    }
  }
}
markSourceDispatch.maxRetries = 0;
async function failSourceRun(owner: string, id: string, token: string) {
  'use step';
  // A dispatch can have succeeded even when its acknowledgement was lost. Keep
  // the saved batch and generation IDs for reconciliation; never create a new
  // batch merely because the workflow outcome is unknown.
  const run = await store.readAutomationRun({ pool: automationPool, owner, id });
  if (run.status !== 'running') return run.status === 'unknown' ? 'outcome_unknown' : run.status;
  if (run.lease_token !== token) return 'observation_unconfirmed';
  try {
    await store.updateAutomationRun({
      pool: automationPool,
      owner,
      id,
      token,
      phase: 'source_failed',
      result:
        run.result && typeof run.result === 'object' && !Array.isArray(run.result)
          ? run.result
          : {},
      status: 'unknown',
      errorCode: 'outcome_unknown',
      ...(typeof run.result?.discoveryCostMicrousd === 'number'
        ? {
            costMicrousd: run.result.discoveryCostMicrousd,
            costSource:
              run.result.discoveryCostSource === 'provider'
                ? ('provider' as const)
                : ('estimate' as const),
          }
        : {}),
    });
    return 'outcome_unknown';
  } catch {
    // A lost write acknowledgement may hide a committed terminal status.
    const saved = await store.readAutomationRun({ pool: automationPool, owner, id });
    if (saved.status === 'running') return 'observation_unconfirmed';
    return saved.status === 'unknown' ? 'outcome_unknown' : saved.status;
  }
}
failSourceRun.maxRetries = 0;
async function dispatchGeneration(owner: string, runId: string, generation: GenerationDispatch) {
  'use step';
  try {
    assertLocalAutomationExecution('source_collection');
    const run = await store.readAutomationRun({ pool: automationPool, owner, id: runId });
    assertLocalAutomationRun(run, 'source_collection');
    const args: [string, string, string, true?] = [owner, generation.id, generation.queuedAt];
    if (
      run.snapshot.discovery &&
      run.snapshot.publicationMode === 'automatic' &&
      run.snapshot.autoVerify === true
    )
      args.push(true);
    if (assertLocalAutomationExecution('source_collection'))
      await start(localSignalGenerationWorkflow, args);
    else await start(signalGenerationWorkflow, args);
    return true;
  } catch (error) {
    // A lost acknowledgement may hide an accepted workflow. Only fail this
    // exact pending queue receipt; a claimed worker or newer queue is untouched.
    // Never retry start(), including when the fenced cleanup itself fails.
    await failQueuedGeneration(owner, generation.id, generation.queuedAt).catch(() => {
      throw error;
    });
    return false;
  }
}
dispatchGeneration.maxRetries = 0;
async function startTopicWorker(owner: string, id: string) {
  'use step';
  if (assertLocalAutomationExecution('topic_insight')) throw new Error('execution_disabled');
  return startTopicInsightSandbox(owner, id);
}
startTopicWorker.maxRetries = 0;
async function pollTopicWorker(handle: TopicInsightSandboxHandle) {
  'use step';
  if (assertLocalAutomationExecution('topic_insight')) throw new Error('execution_disabled');
  return pollTopicInsightSandbox(handle);
}
pollTopicWorker.maxRetries = 3;
async function stopTopicWorker(handle: TopicInsightSandboxHandle) {
  'use step';
  if (assertLocalAutomationExecution('topic_insight')) throw new Error('execution_disabled');
  await stopTopicInsightSandbox(handle).catch(() => undefined);
}
stopTopicWorker.maxRetries = 0;
async function reconcileTopic(
  owner: string,
  id: string,
  observation: 'launch_unconfirmed' | 'exited' | 'observation_unconfirmed',
) {
  'use step';
  const run = await store.readAutomationRun({ pool: automationPool, owner, id });
  if (run.status === 'running' && run.lease_token) {
    if (
      observation === 'observation_unconfirmed' ||
      (observation === 'launch_unconfirmed' && run.phase !== 'preparing')
    )
      return 'observation_unconfirmed';
    // On a lost launch acknowledgement only release a job that has not crossed
    // its database start fence. The worker may still save its paid result.
    try {
      await store.updateAutomationRun({
        pool: automationPool,
        owner,
        id,
        token: run.lease_token,
        ...(observation === 'launch_unconfirmed' ? { expectedPhase: 'preparing' } : {}),
        phase: 'outcome_unknown',
        result: run.result ?? {},
        status: 'unknown',
        errorCode: 'outcome_unknown',
      });
    } catch (error) {
      if (!(error instanceof store.AutomationError) || error.code !== 'stale_attempt') throw error;
      const saved = await store.readAutomationRun({ pool: automationPool, owner, id });
      return saved.status === 'running' ? 'observation_unconfirmed' : saved.status;
    }
    return 'outcome_unknown';
  }
  return run.status;
}
reconcileTopic.maxRetries = 0;
