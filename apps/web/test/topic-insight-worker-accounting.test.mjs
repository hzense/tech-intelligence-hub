import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';
import { build } from 'esbuild';

const key = '__topicWorkerAccounting';

async function compile() {
  const modules = {
    'node:fs/promises': `export async function readFile(){return JSON.stringify({owner:'owner',id:'run',env:{}})} export async function unlink(){}`,
    '../lib/server/automation-store-access': 'export const automationPool={};',
    '../../../packages/database/src/automation-store.mjs': `
      export async function beginTopicInsightExecution(){const f=globalThis.${key};if(f.fenceError)throw Error(f.fenceError);if(f.busy)return false;}
      export async function readAutomationRun(){return {status:'running',snapshot:{kind:'topic_insight'},lease_token:'lease'}}
      export async function updateAutomationRun(args){const f=globalThis.${key};f.updates.push(args);if(args.status==='completed'&&f.commitError)throw Error(f.commitError);}`,
    '../lib/server/topic-insight-executor': `
      import { TopicInsightProviderError } from '../lib/topic-insight-provider';
      export async function executeTopicInsight(){
        const f=globalThis.${key};f.executions++;
        if(f.providerError)throw new TopicInsightProviderError(...f.providerError);
        if(f.executionError)throw Error(f.executionError);
        return {result:{report:{title:'report'}},costMicrousd:73,costSource:'provider',...f.completion};
      }`,
  };
  const output = await build({
    entryPoints: [fileURLToPath(new URL('../workers/topic-insight.ts', import.meta.url))],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    plugins: [
      {
        name: 'worker-no-effects',
        setup(builder) {
          builder.onResolve({ filter: /.*/ }, ({ path }) =>
            Object.hasOwn(modules, path) ? { path, namespace: 'fixture' } : undefined,
          );
          builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path }) => ({
            contents: modules[path],
            loader: 'js',
            resolveDir: fileURLToPath(new URL('../workers/', import.meta.url)),
          }));
        },
      },
    ],
  });
  return async (patch = {}) => {
    const state = (globalThis[key] = { updates: [], executions: 0, ...patch });
    await new Promise((resolve, reject) => {
      const process = {
        env: {},
        exit(code) {
          if (code === 0) resolve();
          else reject(Error(`Worker exit ${code}`));
        },
      };
      const module = { exports: {} };
      new Function('require', 'module', 'exports', 'process', output.outputFiles[0].text)(
        createRequire(import.meta.url),
        module,
        module.exports,
        process,
      );
    });
    return state;
  };
}

test('cloud insight worker charges zero for explicit scope/evidence refusal and preserves ambiguous post-call reserve', async (t) => {
  t.after(() => delete globalThis[key]);
  const run = await compile();
  for (const executionError of [
    'budget_exceeded',
    'insight_topic_not_leaf',
    'insight_topic_not_tracked',
    'insight_insufficient_evidence',
    'insight_no_new_evidence',
  ]) {
    const f = await run({ executionError });
    assert.equal(f.executions, 1);
    assert.equal(f.updates.length, 1);
    assert.equal(f.updates[0].status, 'failed');
    assert.equal(f.updates[0].errorCode, executionError);
    assert.equal(f.updates[0].costMicrousd, 0);
    assert.equal(f.updates[0].costSource, 'estimate');
  }
  for (const commitError of [
    'budget_exceeded',
    'database_unavailable',
    'insight_topic_not_leaf',
    'insight_topic_not_tracked',
    'insight_insufficient_evidence',
    'insight_no_new_evidence',
  ]) {
    const f = await run({ commitError });
    assert.equal(f.updates.length, 2);
    assert.equal(f.updates[0].costMicrousd, 73);
    assert.equal(f.updates[0].costSource, 'provider');
    assert.equal(f.updates[1].status, 'unknown');
    assert.equal(f.updates[1].costSource, 'provider');
    assert.equal(f.updates[1].costMicrousd, 73);
    assert.deepEqual(f.updates[1].result.report, { title: 'report' });
    assert.equal(f.executions, 1);
  }
  const duplicate = await run({ fenceError: 'stale_attempt' });
  assert.equal(duplicate.executions, 0);
  assert.deepEqual(duplicate.updates, []);
  const busy = await run({ busy: true });
  assert.equal(busy.executions, 0);
  assert.deepEqual(busy.updates, []);
  for (const executionError of [
    'stale_attempt',
    'insight_batch_budget_exceeded',
    'insight_daily_budget_exceeded',
  ]) {
    assert.deepEqual((await run({ executionError })).updates, []);
  }
  const unknown = await run({ executionError: 'database_unavailable' });
  assert.equal(unknown.updates[0].status, 'unknown');
  assert.equal(unknown.updates[0].costSource, 'reserve');
});

test('a report rejected for reusing old citations keeps the provider charge or reserve', async (t) => {
  t.after(() => delete globalThis[key]);
  const run = await compile();
  const diagnostic = { code: 'insight_duplicate_evidence' };
  for (const receipt of [73, null]) {
    const f = await run({ providerError: [receipt, true, diagnostic] });
    assert.equal(f.executions, 1);
    assert.equal(f.updates.length, 1);
    const [update] = f.updates;
    assert.equal(update.status, receipt === null ? 'unknown' : 'failed');
    assert.equal(update.errorCode, diagnostic.code);
    assert.equal(update.costSource, receipt === null ? 'reserve' : 'provider');
    assert.equal(update.costMicrousd, receipt ?? undefined);
    assert.deepEqual(update.result.providerDiagnostic, diagnostic);
    assert.equal(update.result.report, undefined);
  }
});

test('cloud insight worker preserves truncated-response diagnostics and reconciles only known costs', async (t) => {
  t.after(() => delete globalThis[key]);
  const run = await compile();
  const diagnostic = {
    code: 'insight_output_truncated',
    finishReason: 'length',
    generationId: 'gen-123456-abcdef',
  };
  for (const [receipt, expectedStatus, expectedSource] of [
    [189, 'failed', 'provider'],
    [0, 'failed', 'provider'],
    [null, 'unknown', 'reserve'],
    [50_000_001, 'unknown', 'reserve'],
  ]) {
    const f = await run({
      providerError: [receipt, true, { ...diagnostic, rawResponse: 'private fixture' }],
    });
    assert.equal(f.executions, 1);
    assert.equal(f.updates.length, 1);
    const [update] = f.updates;
    assert.equal(update.status, expectedStatus);
    assert.equal(
      update.errorCode,
      receipt > 50_000_000 ? 'insight_cost_exceeds_ledger' : diagnostic.code,
    );
    assert.equal(update.costSource, expectedSource);
    if (expectedSource === 'provider') assert.equal(update.costMicrousd, receipt);
    else assert.equal(Object.hasOwn(update, 'costMicrousd'), false);
    assert.deepEqual(update.result, {
      providerDiagnostic: diagnostic,
      ...(receipt !== null ? { providerCostMicrousd: receipt } : {}),
    });
  }
  const refused = await run({
    providerError: [null, false, { code: 'insight_provider_failed' }],
  });
  assert.equal(refused.updates[0].costMicrousd, 0);
  assert.equal(refused.updates[0].costSource, 'estimate');
  assert.equal(refused.updates[0].status, 'failed');
});

test('cloud insight worker preserves reports and unposted charges above the ledger limit', async (t) => {
  t.after(() => delete globalThis[key]);
  const run = await compile();
  for (const [costSource, field] of [
    ['provider', 'providerCostMicrousd'],
    ['estimate', 'estimatedCostMicrousd'],
  ]) {
    const { executions, updates } = await run({
      completion: { costMicrousd: 50_000_001, costSource },
    });
    assert.equal(executions, 1);
    assert.equal(updates.length, 1);
    assert.equal(updates[0].status, 'unknown');
    assert.equal(updates[0].errorCode, 'insight_cost_exceeds_ledger');
    assert.equal(updates[0].costSource, 'reserve');
    assert.equal(Object.hasOwn(updates[0], 'costMicrousd'), false);
    assert.equal(updates[0].result[field], 50_000_001);
    assert.deepEqual(updates[0].result.report, { title: 'report' });
  }
  const { updates } = await run({ completion: { costMicrousd: 50_000_000 } });
  assert.equal(updates[0].status, 'completed');
  assert.equal(updates[0].costMicrousd, 50_000_000);
});
