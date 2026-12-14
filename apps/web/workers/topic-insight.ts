import { readFile, unlink } from 'node:fs/promises';
import { automationPool } from '../lib/server/automation-store-access';
import {
  beginTopicInsightExecution,
  readAutomationRun,
} from '../../../packages/database/src/automation-store.mjs';
import { executeTopicInsight } from '../lib/server/topic-insight-executor';
import { TopicInsightProviderError } from '../lib/topic-insight-provider';
import { settleTopicInsightRun } from '../lib/topic-insight-settlement';

async function main() {
  const path = '/vercel/sandbox/task.json';
  const { owner, id, env } = JSON.parse(await readFile(path, 'utf8'));
  await unlink(path);
  Object.assign(process.env, env);
  const run = await readAutomationRun({ pool: automationPool, owner, id });
  if (run.status !== 'running' || run.snapshot.kind !== 'topic_insight' || !run.lease_token) return;
  try {
    const admitted = await beginTopicInsightExecution({
      pool: automationPool,
      owner,
      id,
      token: run.lease_token,
    });
    if (admitted === false) return;
  } catch (error) {
    if (error instanceof Error && error.message === 'stale_attempt') return;
    throw error;
  }
  let completion: Awaited<ReturnType<typeof executeTopicInsight>> | undefined;
  try {
    completion = await executeTopicInsight(owner, run);
    await settleTopicInsightRun({
      pool: automationPool,
      owner,
      id,
      token: run.lease_token,
      phase: 'ready_for_review',
      result: { ...completion.result },
      status: 'completed',
      costMicrousd: completion.costMicrousd,
      costSource: completion.costSource,
    });
  } catch (error) {
    const provider = !completion && error instanceof TopicInsightProviderError ? error : null;
    const code =
      error instanceof Error && /^[a-z][a-z0-9_]{0,79}$/.test(error.message)
        ? error.message
        : 'outcome_unknown';
    if (
      !completion &&
      ['stale_attempt', 'insight_batch_budget_exceeded', 'insight_daily_budget_exceeded'].includes(
        code,
      )
    )
      return;
    const preflightRefusal =
      !completion &&
      [
        'insight_topic_not_leaf',
        'insight_topic_not_tracked',
        'insight_insufficient_evidence',
        'insight_no_new_evidence',
        'insight_evidence_unavailable',
        'insight_input_too_large',
        'budget_exceeded',
        'invalid_insight_configuration',
      ].includes(code);
    const receipt = provider?.providerCostMicrousd ?? undefined;
    let costSource: 'reserve' | 'provider' | 'estimate' = 'reserve';
    let costMicrousd: number | undefined;
    if (receipt !== undefined && Number.isSafeInteger(receipt) && receipt >= 0) {
      costSource = 'provider';
      costMicrousd = receipt;
    } else if (receipt === undefined && (preflightRefusal || provider?.requestSent === false)) {
      costSource = 'estimate';
      costMicrousd = 0;
    }
    await settleTopicInsightRun({
      pool: automationPool,
      owner,
      id,
      token: run.lease_token,
      phase: 'failed',
      result: {
        ...completion?.result,
        ...(provider ? { providerDiagnostic: provider.diagnostic } : {}),
        ...(receipt !== undefined ? { providerCostMicrousd: receipt } : {}),
      },
      status: costMicrousd === undefined ? 'unknown' : 'failed',
      errorCode: provider?.diagnostic.code ?? code,
      costMicrousd: completion?.costMicrousd ?? costMicrousd,
      costSource: completion?.costSource ?? costSource,
    }).catch(() => undefined);
  }
}
main().then(
  () => process.exit(0),
  () => process.exit(1),
);
