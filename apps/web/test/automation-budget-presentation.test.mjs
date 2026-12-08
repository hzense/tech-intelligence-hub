import assert from 'node:assert/strict';
import test from 'node:test';
import { automationBudgetItems } from '../lib/automation-budget-presentation.ts';

const discoveryBudgetItems = (value) => automationBudgetItems(value, 'source_collection');

const snapshot = {
  version: 1,
  estimatedMicrousd: 1_871_000,
  batchLimitMicrousd: 5_000_000,
  dailyLimitMicrousd: 10_000_000,
  dailyUsedMicrousd: 8_500_000,
  dailyRemainingMicrousd: 1_500_000,
};

test('discovery budget displays the estimate, limits and historical remaining balance precisely', () => {
  assert.deepEqual(discoveryBudgetItems(snapshot), [
    '本次采集预估：$1.871000',
    '单次预算上限：$5.000000',
    '当日预算上限：$10.000000',
    '当时已记账或占用：$8.500000',
    '当时可用余额：$1.500000',
  ]);
  assert.equal(
    discoveryBudgetItems({ ...snapshot, estimatedMicrousd: 5_000_001 })[0],
    '本次采集预估：$5.000001',
  );
  assert.equal(
    discoveryBudgetItems({
      ...snapshot,
      dailyUsedMicrousd: 10_500_000,
      dailyRemainingMicrousd: 0,
    }).at(-1),
    '当时可用余额：$0.000000',
  );
});

test('missing, future or malformed budget receipts are not treated as a zero-dollar estimate', () => {
  for (const value of [
    undefined,
    null,
    [],
    {},
    { ...snapshot, version: 2 },
    { ...snapshot, estimatedMicrousd: 0 },
    { ...snapshot, batchLimitMicrousd: 0 },
    { ...snapshot, batchLimitMicrousd: 11_000_000 },
    { ...snapshot, dailyLimitMicrousd: 50_000_001 },
    { ...snapshot, dailyRemainingMicrousd: 1_500_001 },
    Object.create(snapshot),
  ])
    assert.deepEqual(discoveryBudgetItems(value), []);
  for (const key of Object.keys(snapshot).filter((key) => key !== 'version')) {
    for (const value of [undefined, '100', -1, 0.1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])
      assert.deepEqual(discoveryBudgetItems({ ...snapshot, [key]: value }), []);
  }
});

test('budget rendering does not expose additional diagnostic fields or evaluate getters', () => {
  const privateValue = 'must-not-display-private-data';
  assert.equal(
    discoveryBudgetItems({ ...snapshot, rawOutput: privateValue })
      .join()
      .includes(privateValue),
    false,
  );
  const receipt = { ...snapshot };
  Object.defineProperty(receipt, 'estimatedMicrousd', {
    get() {
      throw new Error('must not read accessor');
    },
  });
  assert.deepEqual(discoveryBudgetItems(receipt), []);
});

test('topic budgets admit an explicitly measured zero estimate and require a complete receipt', () => {
  const zeroEstimate = { ...snapshot, estimatedMicrousd: 0 };
  assert.deepEqual(automationBudgetItems(zeroEstimate, 'topic_insight'), [
    '本次专题预估：$0.000000',
    ...discoveryBudgetItems(snapshot).slice(1),
  ]);
  assert.deepEqual(automationBudgetItems(undefined, 'topic_insight'), []);
  assert.deepEqual(automationBudgetItems({ ...zeroEstimate, version: 2 }, 'topic_insight'), []);
  assert.deepEqual(
    automationBudgetItems({ ...zeroEstimate, dailyUsedMicrousd: -1 }, 'topic_insight'),
    [],
  );
});

test('a topic budget refusal shows the shortfall against the limit that actually stopped the task', () => {
  const overBoth = { ...snapshot, estimatedMicrousd: 5_000_001 };
  assert.equal(
    automationBudgetItems(overBoth, 'topic_insight', 'insight_batch_budget_exceeded').at(-1),
    '超出单次上限：$0.000001',
  );
  assert.equal(
    automationBudgetItems(snapshot, 'topic_insight', 'insight_daily_budget_exceeded').at(-1),
    '当日余额缺口：$0.371000',
  );
  // A dated estimate may accompany unrelated errors after the paid request.
  for (const [receipt, code] of [
    [overBoth, 'insight_provider_timeout'],
    [snapshot, 'budget_exceeded'],
    [overBoth, 'insight_daily_budget_exceeded'],
    [snapshot, 'insight_batch_budget_exceeded'],
  ])
    assert.doesNotMatch(automationBudgetItems(receipt, 'topic_insight', code).join(), /缺口|超出/);
});

test('the private topic estimate displays the recorded input, output capacity, rates and request fee', () => {
  const calculation = {
    inputTokens: 100_000,
    outputTokens: 384_000,
    inputPriceMicrousdPerMillion: 20_000,
    outputPriceMicrousdPerMillion: 200_000,
    requestFeeMicrousd: 1,
  };
  const receipt = { ...snapshot, estimatedMicrousd: 78_801, calculation };
  assert.deepEqual(automationBudgetItems(receipt, 'topic_insight').slice(-3), [
    '估算输入：100,000 tokens × $0.020000 / 百万 tokens',
    '输出容量：384,000 tokens × $0.200000 / 百万 tokens',
    '每次请求费用：$0.000001',
  ]);
  const totalOnly = automationBudgetItems({ ...receipt, calculation: null }, 'topic_insight');
  for (const invalid of [{ ...calculation, outputTokens: 1 }, { inputTokens: 1 }, 'bad value'])
    assert.deepEqual(
      automationBudgetItems({ ...receipt, calculation: invalid }, 'topic_insight'),
      totalOnly,
    );
  assert.equal(discoveryBudgetItems(receipt).length, 5);
  const freeOutput = automationBudgetItems(
    {
      ...receipt,
      estimatedMicrousd: 2_001,
      calculation: { ...calculation, outputTokens: 0, outputPriceMicrousdPerMillion: 0 },
    },
    'topic_insight',
  );
  assert.ok(freeOutput.includes('输出费用：$0.000000（连接配置的输出单价为零）'));
  assert.doesNotMatch(freeOutput.join(), /输出容量：0 tokens/);
});
