import { updateAutomationRun } from '../../../packages/database/src/automation-store.mjs';

type TopicUpdate = Omit<Parameters<typeof updateAutomationRun>[0], 'costMicrousd'> & {
  costMicrousd?: number | undefined;
};

/** Preserve the private result even when a charge cannot be written to the automation ledger. */
export function settleTopicInsightRun({ costMicrousd, ...update }: TopicUpdate) {
  if (costMicrousd !== undefined && costMicrousd > 50_000_000) {
    const field =
      update.costSource === 'provider' ? 'providerCostMicrousd' : 'estimatedCostMicrousd';
    return updateAutomationRun({
      ...update,
      result: { ...update.result, [field]: costMicrousd },
      phase: 'outcome_unknown',
      status: 'unknown',
      errorCode: 'insight_cost_exceeds_ledger',
      costSource: 'reserve',
    });
  }
  if (costMicrousd === undefined && update.status === 'completed') {
    return updateAutomationRun({
      ...update,
      phase: 'outcome_unknown',
      status: 'unknown',
      errorCode: 'outcome_unknown',
      costSource: 'reserve',
    });
  }
  return updateAutomationRun({
    ...update,
    ...(costMicrousd !== undefined ? { costMicrousd } : {}),
  });
}
