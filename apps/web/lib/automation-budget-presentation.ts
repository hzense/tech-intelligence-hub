import { validInsightBudgetCalculation } from '../../../packages/database/src/automation-budget-calculation.mjs';

export function formatBudgetMicrousd(microusd: number) {
  const digits = String(microusd).padStart(7, '0');
  return `$${digits.slice(0, -6)}.${digits.slice(-6)}`;
}

/** Render only a complete, internally consistent budget snapshot from task details. */
export function automationBudgetItems(
  value: unknown,
  kind: 'source_collection' | 'topic_insight',
  errorCode?: string | null,
): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  const field = (key: string): unknown => Object.getOwnPropertyDescriptor(value, key)?.value;
  if (field('version') !== 1) return [];
  const keys = [
    'estimatedMicrousd',
    'batchLimitMicrousd',
    'dailyLimitMicrousd',
    'dailyUsedMicrousd',
    'dailyRemainingMicrousd',
  ] as const;
  const values = keys.map(field);
  if (
    !values.every(
      (entry): entry is number =>
        typeof entry === 'number' && Number.isSafeInteger(entry) && entry >= 0,
    )
  )
    return [];
  const [estimated, batch, daily, used, remaining] = values as [
    number,
    number,
    number,
    number,
    number,
  ];
  if (
    (kind === 'source_collection' && estimated === 0) ||
    batch < 1 ||
    batch > daily ||
    daily > 50_000_000 ||
    remaining !== Math.max(0, daily - used)
  )
    return [];
  const items = [
    `本次${kind === 'topic_insight' ? '专题' : '采集'}预估：${formatBudgetMicrousd(estimated)}`,
    `单次预算上限：${formatBudgetMicrousd(batch)}`,
    `当日预算上限：${formatBudgetMicrousd(daily)}`,
    `当时已记账或占用：${formatBudgetMicrousd(used)}`,
    `当时可用余额：${formatBudgetMicrousd(remaining)}`,
  ];
  if (kind === 'topic_insight') {
    if (errorCode === 'insight_batch_budget_exceeded' && estimated > batch)
      items.push(`超出单次上限：${formatBudgetMicrousd(estimated - batch)}`);
    if (
      errorCode === 'insight_daily_budget_exceeded' &&
      estimated > remaining &&
      estimated <= batch
    )
      items.push(`当日余额缺口：${formatBudgetMicrousd(estimated - remaining)}`);
    const calculation = field('calculation');
    if (validInsightBudgetCalculation(calculation, estimated)) {
      items.push(
        `估算输入：${calculation.inputTokens.toLocaleString('en-US')} tokens × ${formatBudgetMicrousd(calculation.inputPriceMicrousdPerMillion)} / 百万 tokens`,
        calculation.outputTokens === 0 && calculation.outputPriceMicrousdPerMillion === 0
          ? '输出费用：$0.000000（连接配置的输出单价为零）'
          : `输出容量：${calculation.outputTokens.toLocaleString('en-US')} tokens × ${formatBudgetMicrousd(calculation.outputPriceMicrousdPerMillion)} / 百万 tokens`,
        `每次请求费用：${formatBudgetMicrousd(calculation.requestFeeMicrousd)}`,
      );
    }
  }
  return items;
}
