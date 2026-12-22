import 'server-only';
import { automationLimits } from './automation-limits';
export { automationLimits } from './automation-limits';
import * as store from '../../../../packages/database/src/automation-store.mjs';
import {
  normalizeAutomationConfig,
  type AutomationConfig,
} from '../../../../packages/database/src/automation-contract.mjs';
import {
  assertInsightPublicationReader,
  automationDatabaseConfiguration,
  automationStorageConfiguration,
  automationConfigPool,
  automationPool,
} from './automation-store-access';
import { aiStageAccess, generationAiAccess, validateLocalAiProfileReference } from './admin-ai';
import { isLocalAutomationSchedulerEnabled, isLocalDevelopment } from '../local-development';
import { automaticPublicationAvailable } from '../automatic-publication';
import { importsConfigured } from './import-service';
import { generationConfigured, generationSummaries } from './signal-generation';
import { currentInsight } from '../topic-insight-core';
import { assertTrackedInsightTopics, readTrackedInsightTopics } from './insight-topics';
import { readTaskPublicSignals } from './task-public-signals';
import { getTopicEntries } from '../content-runtime';
import { assertDiscoveryConnection } from '../source-discovery-provider';
import {
  automationGenerationIds,
  summarizeAutomationGenerations,
} from '../automation-generation-status';
export type {
  AutomationRun,
  SaveAutomationRequest,
  TriggerAutomationRequest,
  DeleteAutomationRequest,
} from '../../../../packages/database/src/automation-store.mjs';
export { freezeAutomationInputs } from './automation-store-access';
export function automationConfigured() {
  try {
    automationDatabaseConfiguration();
    return true;
  } catch {
    return false;
  }
}
export function automationStorageConfigured() {
  try {
    automationStorageConfiguration();
    return true;
  } catch {
    return false;
  }
}
export function automationExecutionConfigured(kind: AutomationConfig['kind']) {
  return automationExecutionReadiness(kind).ready;
}
export function automationExecutionReadiness(kind: AutomationConfig['kind']) {
  // Pure configuration checks only. Never expose values, connect to a database,
  // resolve an AI profile or invoke a paid service while rendering diagnostics.
  const check = (key: string, inspect: () => unknown) => {
    try {
      return { key, ready: inspect() !== false };
    } catch {
      return { key, ready: false };
    }
  };
  const checks = [
    check('storage', automationStorageConfigured),
    check('execution', automationConfigured),
    check('budget', () => automationLimits()),
    ...(kind === 'source_collection'
      ? [check('import', importsConfigured), check('generation', generationConfigured)]
      : []),
  ];
  return { ready: checks.every(({ ready }) => ready), checks };
}
function assertExecutionConfiguration(kind: AutomationConfig['kind']) {
  const readiness = automationExecutionReadiness(kind);
  if (!readiness.checks.find(({ key }) => key === 'execution')?.ready)
    throw new store.AutomationError('execution_disabled');
  if (!readiness.ready) throw new store.AutomationError('not_configured');
}
function assertPublicationConfiguration(config: AutomationConfig) {
  if (
    config.kind === 'source_collection' &&
    config.publicationMode === 'automatic' &&
    !automaticPublicationAvailable(process.env)
  )
    throw new store.AutomationError('automatic_publication_unavailable');
}
export async function automationDashboard(owner: string) {
  const state = await store.readAutomationDashboard({
    pool: automationConfigPool,
    owner,
    includeSchedule: true,
  });
  const generationIds = [
    ...new Set(
      state.runs.flatMap((run) =>
        run.snapshot.kind === 'source_collection' ? automationGenerationIds(run.result) : [],
      ),
    ),
  ];
  // Preserve task/accounting reads even if ancillary generation history is down.
  // Null is unavailable evidence; it must not become an empty success result.
  const summaries = generationIds.length
    ? await generationSummaries(owner, generationIds).catch(() => null)
    : [];
  return {
    automaticPublicationAvailable: automaticPublicationAvailable(process.env),
    localSchedulingAvailable: isLocalAutomationSchedulerEnabled(),
    ...(state.schedule ? { schedule: state.schedule } : {}),
    configDeletionAvailable: state.configDeletionAvailable,
    configs: state.configs.map(
      ({ id, revision, config, enabled, next_run_at, created_at, updated_at }) => ({
        id,
        revision,
        config,
        enabled,
        next_run_at,
        created_at,
        updated_at,
      }),
    ),
    runs: state.runs.map(
      ({
        id,
        snapshot,
        status,
        phase,
        result,
        error_code,
        created_at,
        finished_at,
        charged_microusd,
        cost_source,
        publication_status,
      }) => ({
        id,
        snapshot,
        status,
        phase,
        result,
        error_code,
        created_at,
        finished_at,
        charged_microusd,
        cost_source,
        publication_status,
        ...(snapshot.kind === 'source_collection'
          ? { generationProgress: summarizeAutomationGenerations(result, summaries) }
          : {}),
      }),
    ),
  };
}
export async function automationRunDetail(owner: string, id: string) {
  // Inspecting a result needs storage access, not enabled execution or AI calls.
  return store.readAutomationRunDetail({ pool: automationConfigPool, owner, id });
}
export async function saveAutomation(owner: string, request: store.SaveAutomationRequest) {
  const config = normalizeAutomationConfig(request.config);
  if (config.kind === 'topic_insight') {
    // Turning off this exact saved schedule is always available without the
    // topic catalog or AI profile. Its owner/revision are rechecked on write.
    if (config.enabled === false && request.expectedRevision > 0) {
      const state = await store.readAutomationDashboard({ pool: automationConfigPool, owner });
      const previous = state.configs.find((row) => row.id === request.id);
      if (
        previous?.owner_id === owner &&
        previous.revision === request.expectedRevision &&
        previous.enabled === true &&
        previous.config.enabled === true &&
        JSON.stringify(normalizeAutomationConfig({ ...previous.config, enabled: false })) ===
          JSON.stringify(config)
      )
        return store.saveAutomationConfig({
          pool: automationConfigPool,
          owner,
          request: { ...request, config },
        });
    }
    if (config.topicIds.length) await assertTrackedInsightTopics(config.topicIds);
    else if (!(await readTrackedInsightTopics()).length)
      throw new store.AutomationError('insight_topic_not_tracked');
    // Preserve the effective cadence of a legacy, explicitly scoped draft.
    if (config.topicIds.length) config.frequency = 'weekly';
    config.topicIds = [];
  }
  // Both local task kinds require explicit scheduler opt-in; saving does not run them.
  if (
    process.env.HZENSE_LOCAL_DEVELOPMENT === '1' &&
    config.enabled &&
    !isLocalAutomationSchedulerEnabled()
  )
    throw new store.AutomationError('execution_disabled');
  if (
    process.env.HZENSE_LOCAL_DEVELOPMENT === '1' &&
    config.enabled &&
    config.frequency === 'manual'
  )
    throw new store.AutomationError('invalid_request');
  // Saving an inactive configuration neither enables execution nor needs its
  // budgets/import/generation services. Enabling a schedule remains protected.
  if (config.enabled) {
    assertExecutionConfiguration(config.kind);
    assertPublicationConfiguration(config);
  }
  if (isLocalDevelopment() && !config.enabled) {
    try {
      await validateLocalAiProfileReference(config.profileId!, config.profileRevision!);
    } catch (error) {
      const code = (error as { code?: unknown })?.code;
      throw new store.AutomationError(
        typeof code === 'string' && ['not_found', 'revision_conflict'].includes(code)
          ? code
          : 'database_unavailable',
      );
    }
    if (config.kind === 'source_collection') {
      const topics = new Set((await getTopicEntries()).map((entry) => entry.frontMatter.id));
      if (config.topicIds.some((id) => !topics.has(id)))
        throw new store.AutomationError('discovery_topic_invalid');
    }
  } else await assertProfileAdmission(config);
  return store.saveAutomationConfig({
    pool: automationConfigPool,
    owner,
    request: { ...request, config },
  });
}
export async function deleteAutomation(owner: string, request: store.DeleteAutomationRequest) {
  // Removing a schedule must not depend on paid execution or a ready AI profile.
  return store.deleteAutomationConfig({ pool: automationConfigPool, owner, request });
}
async function validateAutomationProfile(config: AutomationConfig) {
  if (config.kind === 'source_collection') {
    await generationAiAccess(config.profileId!, config.profileRevision!, false);
    if (config.discovery) {
      const access = await aiStageAccess(
        config.profileId!,
        config.profileRevision!,
        'analyze',
        false,
      );
      try {
        assertDiscoveryConnection(access);
      } catch {
        throw new store.AutomationError('discovery_connection_unsupported');
      }
      const topics = new Set((await getTopicEntries()).map((entry) => entry.frontMatter.id));
      if (config.topicIds.some((id) => !topics.has(id)))
        throw new store.AutomationError('discovery_topic_invalid');
    }
  } else {
    if (config.topicIds.length) await assertTrackedInsightTopics(config.topicIds);
    await aiStageAccess(config.profileId!, config.profileRevision!, 'analyze', false);
  }
}
async function assertProfileAdmission(config: AutomationConfig) {
  try {
    await validateAutomationProfile(config);
  } catch (error) {
    throw admissionFailure(error);
  }
}
function admissionFailure(error: unknown) {
  // Save and enqueue must expose only fixed AutomationError codes to the
  // HTTP handler. Never reflect provider/DB exception messages.
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  const profileUnavailable = ['capability_failed', 'connection_unavailable', 'invalid_model'];
  const publicCodes = [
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
  ];
  return new store.AutomationError(
    typeof code === 'string' && publicCodes.includes(code)
      ? code
      : typeof code === 'string' && profileUnavailable.includes(code)
        ? 'profile_not_ready'
        : 'database_unavailable',
  );
}
export async function dispatchAutomationRun(owner: string, id: string) {
  let startAttempted = false;
  try {
    const run = await store.readAutomationRun({ pool: automationPool, owner, id });
    assertExecutionConfiguration(run.snapshot.kind);
    assertPublicationConfiguration(run.snapshot);
    await validateAutomationProfile(run.snapshot);
    const [{ start }, { automationWorkflow }] = await Promise.all([
      import('workflow/api'),
      import('../../workflows/automation'),
    ]);
    startAttempted = true;
    await start(automationWorkflow, [owner, id]);
  } catch (error) {
    if (
      error instanceof store.AutomationError &&
      (error.code === 'insight_topic_not_leaf' || error.code === 'insight_topic_not_tracked')
    ) {
      await store.rejectInsightTopicsBeforeClaim({
        pool: automationPool,
        owner,
        id,
        errorCode: error.code,
      });
      throw error;
    }
    if (
      error instanceof store.AutomationError &&
      error.code === 'automatic_publication_unavailable'
    ) {
      // This is a definite refusal before start(), not an uncertain dispatch.
      // The store's queued-only guard preserves any concurrently claimed work.
      await store.rejectAutomaticPublicationBeforeClaim({ pool: automationPool, owner, id });
      throw error;
    }
    if (!startAttempted) {
      const failure = admissionFailure(error);
      await store.failAutomationDispatch({
        pool: automationPool,
        owner,
        id,
        preStartReason: failure.code,
      });
      throw failure;
    }
    await store.failAutomationDispatch({ pool: automationPool, owner, id }).catch(() => undefined);
    throw new store.AutomationError('dispatch_unknown');
  }
}
export async function triggerAutomation(owner: string, request: store.TriggerAutomationRequest) {
  if (!automationConfigured()) throw new store.AutomationError('execution_disabled');
  const result = await store.enqueueAutomation({
    pool: automationPool,
    owner,
    request,
    beforeEnqueue: async (config) => {
      assertExecutionConfiguration(config.kind);
      assertPublicationConfiguration(config);
      await assertProfileAdmission(config);
    },
  });
  if (result.created) await dispatchAutomationRun(owner, result.run.id);
  return result;
}
export async function dispatchDueAutomations() {
  const local = process.env.HZENSE_LOCAL_DEVELOPMENT === '1';
  if (local && !isLocalAutomationSchedulerEnabled()) return { dispatched: 0, failed: 0 };
  const availableKinds: AutomationConfig['kind'][] = ['source_collection', 'topic_insight'];
  const kinds = availableKinds.filter(automationExecutionConfigured);
  if (!kinds.length) return { dispatched: 0, failed: 0 };
  const tasks = await store.enqueueDueAutomations({
    pool: automationPool,
    kinds,
    allowAutomaticPublication: automaticPublicationAvailable(process.env),
  });
  let dispatched = 0,
    failed = 0;
  for (const task of tasks)
    if (task.created) {
      try {
        await dispatchAutomationRun(task.run.owner_id, task.run.id);
        dispatched++;
      } catch {
        failed++;
      }
    }
  return { dispatched, failed };
}
export async function publishAutomationInsight(
  owner: string,
  id: string,
  confirm: boolean,
  overlapConfirmation?: string,
) {
  const local = process.env.HZENSE_LOCAL_DEVELOPMENT === '1';
  if (local && !isLocalDevelopment()) throw new store.AutomationError('execution_disabled');
  const pool = local ? automationConfigPool : automationPool;
  if (confirm) {
    const run = await store.readAutomationRun({ pool, owner, id });
    await assertInsightPublicationReader();
    const signals = await readTaskPublicSignals();
    await assertTrackedInsightTopics(
      Array.isArray(run.result?.topicIds) ? run.result.topicIds : [],
      signals,
    );
    const validated = currentInsight(run.result, signals);
    if (!validated) throw new store.AutomationError('insight_stale');
    const inputIds = new Set(validated.inputs.map((input) => input.id));
    if (
      validated.topicIds.some(
        (topicId) =>
          !signals.some((signal) => inputIds.has(signal.id) && signal.topics.includes(topicId)),
      )
    )
      throw new store.AutomationError('insight_insufficient_evidence');
  }
  return store.publishAutomationInsight({
    pool,
    owner,
    id,
    confirm,
    ...(overlapConfirmation !== undefined && { overlapConfirmation }),
  });
}
