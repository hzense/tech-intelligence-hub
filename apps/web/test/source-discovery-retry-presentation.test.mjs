import test from 'node:test';
import assert from 'node:assert/strict';
import {
  discoveryDiagnosticItems,
  discoverySearchMessage,
  readDiscoveryDiagnostics,
} from '../lib/source-discovery-diagnostics.ts';

const receipt = (requests, limit) =>
  readDiscoveryDiagnostics(
    {
      usage: { server_tool_use: { web_search_requests: requests } },
    },
    limit,
  );
const first = {
  reason: 'missing_evidence',
  firstSearchCountStatus: 'missing',
  firstResponseId: 'gen-1790970220-EfGh01234567',
  firstCostMicrousd: 15000,
  firstAnnotationCount: 0,
};

test('discovery distinguishes explicit zero from missing counts, including historical records', () => {
  assert.match(discoverySearchMessage(receipt(0), true), /未执行联网搜索/);
  assert.match(discoverySearchMessage(receipt(undefined), true), /无法确认是否执行搜索/);
  assert.equal(discoverySearchMessage(receipt(undefined), false), null);
  assert.equal(receipt(3).searchCountStatus, 'confirmed');
  assert.match(discoveryDiagnosticItems(receipt(3)).join(' '), /上限 3 次/);
  assert.equal(receipt(3, 2).searchCountStatus, 'exceeded');
  assert.equal(receipt(2, 1).searchCountStatus, 'exceeded');
  assert.match(
    discoveryDiagnosticItems({ ...receipt(2, 2), toolChoice: 'auto' }).join(' '),
    /上限 2 次/,
  );
});

test('a skipped lookup explains the exact guard without claiming a second call', () => {
  for (const [outcome, reason] of [
    ['skipped_budget', '剩余预算不足'],
    ['skipped_lease', '任务执行权限已失效'],
    ['skipped_timeout', '剩余执行时间不足'],
    ['skipped_cost', '首轮费用无法确认'],
  ]) {
    const row = {
      ...receipt(undefined),
      toolChoice: 'auto',
      fallback: { ...first, outcome, firstCostMicrousd: outcome === 'skipped_cost' ? null : 15000 },
    };
    const message = discoverySearchMessage(row, true);
    assert.ok(message.includes(reason));
    assert.match(message, /未补搜.*勿重复调用/);
    assert.equal(message.includes('$0.015000'), outcome !== 'skipped_cost');
    assert.doesNotMatch(discoveryDiagnosticItems(row).join(' '), /Exa/);
  }
});

test('fallback reports the initial HTTP rejection separately from the pre-search receipt', () => {
  const row = {
    ...receipt(1, 1),
    toolChoice: 'required',
    fallback: {
      reason: 'unsupported_tool_choice',
      outcome: 'confirmed',
      httpStatus: 400,
      firstCostMicrousd: 0,
    },
  };
  assert.match(
    discoverySearchMessage(row, false),
    /强制搜索请求被拒绝.*Exa.*已确认联网.*\$0\.000000/,
  );
  assert.match(
    discoveryDiagnosticItems(row).join(' '),
    /强制搜索.*首轮 HTTP 状态：400.*Exa 预搜索回执.*上限 1 次/,
  );
});

test('fallback presentation never echoes arbitrary provider fields or treats them as receipt data', () => {
  const privateValue = 'must-not-display';
  const fallback = {
    ...first,
    outcome: 'failed',
    firstResponseId: privateValue,
    firstCostMicrousd: -1,
    firstAnnotationCount: privateValue,
    httpStatus: privateValue,
    message: privateValue,
  };
  const row = { ...receipt(undefined), toolChoice: privateValue, fallback };
  assert.doesNotMatch(
    discoveryDiagnosticItems(row).join(' '),
    /must-not-display|首轮响应|首轮引用|HTTP|首轮搜索方式/,
  );
  assert.doesNotMatch(discoverySearchMessage(row, true), /must-not-display|\$/);
  for (const extra of [
    { reason: '__proto__' },
    { outcome: 'toString' },
    { outcome: privateValue },
  ]) {
    const bad = { ...row, fallback: { ...fallback, ...extra } };
    assert.equal(discoverySearchMessage(bad, false), null);
    assert.doesNotMatch(discoveryDiagnosticItems(bad).join(' '), /Exa|must-not-display/);
  }
  assert.equal(readDiscoveryDiagnostics({ fallback }).fallback, undefined);
});
