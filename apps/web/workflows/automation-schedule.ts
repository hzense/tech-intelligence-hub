import { getStepMetadata } from 'workflow';
import { readScheduledPage, prepareScheduledRun } from '../lib/server/automation-schedule';
import { dispatchAutomationRun } from '../lib/server/automation';
import type {
  ScheduledConfig,
  ScheduleCursor,
} from '../../../packages/database/src/automation-store.mjs';

type Page = Awaited<ReturnType<typeof readScheduledPage>>;

async function readPage(cutoff: string, cursor: ScheduleCursor) {
  'use step';
  return readScheduledPage(cutoff, cursor);
}

async function prepare(plan: ScheduledConfig, cutoff: string) {
  'use step';
  try {
    return await prepareScheduledRun(plan, cutoff, getStepMetadata().stepId);
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
    if (code === 'invalid_request' || code === 'request_id_conflict')
      return { outcome: code } as const;
    // Transient storage/commit errors may safely replay the same slot.
    throw error;
  }
}

async function dispatch(owner: string, id: string) {
  'use step';
  try {
    await dispatchAutomationRun(owner, id);
    return 'dispatched';
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
    const reasons = [
      'automatic_publication_unavailable',
      'profile_not_ready',
      'execution_disabled',
      'not_configured',
      'not_found',
      'revision_conflict',
      'database_unavailable',
      'discovery_connection_unsupported',
      'discovery_topic_invalid',
      'insight_topic_not_leaf',
      'insight_topic_not_tracked',
    ];
    return typeof code === 'string' && reasons.includes(code) ? code : 'dispatch_unknown';
  }
}
dispatch.maxRetries = 0;

async function processConfig(plan: ScheduledConfig, cutoff: string) {
  try {
    const task = await prepare(plan, cutoff);
    if (task.outcome !== 'queued') return task.outcome;
    return await dispatch(task.owner, task.id);
  } catch {
    // A failed step for one configuration must not cancel its siblings or later pages.
    return 'step_failed';
  }
}

export async function automationScheduleWorkflow(cutoff: string, firstPage: Page) {
  'use workflow';
  let page = firstPage;
  const summary = {
    batches: 0,
    examined: 0,
    dispatched: 0,
    failed: 0,
    outcomes: {} as Record<string, number>,
  };
  while (page.configs.length) {
    summary.batches++;
    // The production automation role has two connections. Dispatch in order
    // so the scheduler leaves capacity for the child workflow to claim its run.
    for (const plan of page.configs) {
      const outcome = await processConfig(plan, cutoff);
      summary.examined++;
      summary.outcomes[outcome] = (summary.outcomes[outcome] ?? 0) + 1;
      if (outcome === 'dispatched') summary.dispatched++;
      else if (!['changed', 'expired', 'active', 'replayed', 'not_ready'].includes(outcome))
        summary.failed++;
    }
    if (!page.next) break;
    page = await readPage(cutoff, page.next);
  }
  if (summary.failed) throw new Error(`automation_schedule_partial: ${JSON.stringify(summary)}`);
  return summary;
}
