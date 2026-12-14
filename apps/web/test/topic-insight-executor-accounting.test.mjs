import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createRequire } from 'node:module';
import process from 'node:process';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';
import { build } from 'esbuild';
import { generationCost } from '../lib/signal-generation-core.ts';
import {
  createInsightSnapshot,
  insightInput,
  insightResponseSchema,
  selectInsightSignals,
  prepareInsightCandidates,
} from '../lib/topic-insight-core.ts';
import { estimateGenerationTokens } from '../../../packages/ingestion/src/signal-generation-contract.mjs';

const { Response } = globalThis;
const key = '__topicInsightAccounting';
const owner = 'local:accounting';
const id = '11111111-1111-4111-8111-111111111111';
const token = '22222222-2222-4222-8222-222222222222';

async function compile({ realTopics = false } = {}) {
  const executor = new URL('../lib/server/topic-insight-executor.ts', import.meta.url);
  const provider = fileURLToPath(new URL('../lib/topic-insight-provider.ts', import.meta.url));
  const modules = {
    'server-only': '',
    './insight-topics': `export async function readTrackedInsightTopics(){return globalThis.${key}.leaves};export async function assertTrackedInsightTopics(){if(globalThis.${key}.rejectTopics)throw Error('insight_topic_not_leaf')}`,
    './runtime-reader': `export async function readRuntimeLeafTopics(){return globalThis.${key}.leaves}`,
    '../lib/server/insight-topics': 'export async function assertTrackedInsightTopics(){}',
    './admin-ai': `export async function aiStageAccess(){globalThis.${key}.accesses++;return globalThis.${key}.access}`,
    '../admin-ai-core':
      'export const readAiBackendConfiguration=()=>({allowedHosts:["example.com"]});',
    './task-public-signals': `export async function readTaskPublicSignals(){const f=globalThis.${key};f.signalReads++;return f.signals}`,
    '../topic-insight-core': `export const prepareInsightCandidates=(...args)=>globalThis.${key}.prepareInsightCandidates(...args);export const insightResponseSchema=(...args)=>globalThis.${key}.insightResponseSchema(...args);export const createInsightSnapshot=(...args)=>globalThis.${key}.createInsightSnapshot(...args);
      export function selectInsightSignals(signals,ids,end){const f=globalThis.${key};f.selectionSignals=signals;return f.useRealSelection?f.selectInsightSignals(signals,ids,end):{signals:f.signals,windowStart:'2026-10-01',windowEnd:'2026-10-29'};}`,
    '../topic-insight-provider': `export {TopicInsightProviderError} from ${JSON.stringify(provider)};
      export const insightSystemPrompt=()=> 'synthetic rules';
      export async function invokeTopicInsight(input){const f=globalThis.${key};f.providerInput=input;await input.authorizeBudget(128000,f.quote);f.calls++;return f.generated;}`,
    '../../../../packages/ingestion/src/signal-generation-contract.mjs':
      'export const estimateGenerationTokens=()=>100;',
    '../signal-generation-core': `export const generationCost=(...args)=>globalThis.${key}.generationCost(...args);`,
    './automation-limits': 'export const automationLimits=()=>({batch:1000000,daily:2000000});',
    '../../../../packages/database/src/automation-store.mjs': `
    export async function readTopicInsightHistory({owner,topicIds}){
      const f=globalThis.${key};f.historyQuery={owner,topicIds};
      if(f.historyUnavailable) throw Error('unavailable');
      return f.history??[];
    }
    export async function authorizeTopicInsightBudget({estimateMicrousd,calculation}) {
      const f=globalThis.${key};
      f.budgetReceipt={estimateMicrousd,calculation};
      if (f.denyBudget) {
        f.run.status='failed';f.run.phase='insight_failed';f.run.error_code='insight_batch_budget_exceeded';f.run.charged_microusd=0;f.run.lease_token=null;
        throw Error(f.run.error_code);
      }
      f.run.reserved_microusd=estimateMicrousd;return {estimatedMicrousd:estimateMicrousd};
    }`,
    './automation-store-access': `export const automationPool={};export async function freezeAutomationInputs(_owner,_id,_token,snapshot){globalThis.${key}.run.frozen_inputs=snapshot;}`,
    '../lib/local-development':
      'export const isLocalRealAutomationEnabled=()=>true,isLocalAutomationSchedulerEnabled=()=>false;',
    '../lib/server/automation-store-access': 'export const automationPool={};',
    '../lib/topic-insight-provider': `export {TopicInsightProviderError} from ${JSON.stringify(provider)};`,
    '../../../packages/database/src/automation-store.mjs': `
      export async function readAutomationRun(){return structuredClone(globalThis.${key}.run)}
      export async function beginTopicInsightExecution(){const f=globalThis.${key};if(f.run.phase!=='preparing')throw Error('stale_attempt');f.run.phase='preparing_topic';}
      export async function updateAutomationRun(args){const f=globalThis.${key};f.update=args;
        f.run={...f.run,status:args.status,result:args.result,phase:args.phase,
          charged_microusd:args.costMicrousd??f.run.reserved_microusd,cost_source:args.costSource,lease_token:null};
        return structuredClone(f.run);}
    `,
  };
  const output = await build({
    stdin: {
      contents: `export {runLocalTopicInsightStep} from ${JSON.stringify(fileURLToPath(new URL('../workflows/local-topic-insight.ts', import.meta.url)))};
        export {createInsightInvoker} from ${JSON.stringify(provider)};`,
      resolveDir: fileURLToPath(new URL('.', executor)),
      loader: 'ts',
    },
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    plugins: [
      {
        name: 'isolated-accounting',
        setup(builder) {
          builder.onResolve({ filter: /.*/ }, ({ path, importer }) => {
            if (path === provider) return { path: provider };
            if (realTopics && path === './insight-topics')
              return {
                path: fileURLToPath(new URL('../lib/server/insight-topics.ts', import.meta.url)),
              };
            if (path === '../lib/server/topic-insight-executor')
              return { path: fileURLToPath(executor) };
            // Only the executor/workflow dependencies are mocked. The diagnostic
            // error class and its validation are bundled from the actual provider.
            if (importer === provider) return undefined;
            if (Object.hasOwn(modules, path)) return { path, namespace: 'fixture' };
            return undefined;
          });
          builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path }) => ({
            contents: modules[path],
            loader: 'ts',
          }));
        },
      },
    ],
  });
  const module = { exports: {} };
  new Function('require', 'module', 'exports', output.outputFiles[0].text)(
    createRequire(import.meta.url),
    module,
    module.exports,
  );
  return module.exports;
}

function fixture(generated) {
  return (globalThis[key] = {
    generationCost,
    calls: 0,
    accesses: 0,
    signalReads: 0,
    createInsightSnapshot,
    selectInsightSignals,
    prepareInsightCandidates,
    insightResponseSchema,
    leaves: [
      { id: 'topic-ai', parentId: 'topic-parent' },
      { id: 'topic-security', parentId: 'topic-parent' },
      { id: 'topic-root', parentId: null },
    ],
    signals: [
      { id: 'a', topics: ['topic-ai'] },
      { id: 'b', topics: ['topic-ai'] },
    ],
    access: {
      profile: {
        stages: { analyze: { model_id: 'vendor/model', max_output_tokens: 512, prompt: '' } },
      },
      connection: {
        id: '33333333-3333-4333-8333-333333333333',
        revision: 1,
        base_url: 'https://api.example.com/v1',
        settings: {
          input_price_microusd_per_million: 1000000,
          output_price_microusd_per_million: 2000000,
        },
      },
      apiKey: 'synthetic-not-used',
    },
    generated: {
      report: { title: 'Already validated report' },
      inputTokens: 10,
      outputTokens: 2,
      providerCostMicrousd: null,
      ...generated,
    },
    run: {
      id,
      owner_id: owner,
      status: 'running',
      phase: 'preparing',
      trigger: 'manual',
      lease_token: token,
      reserved_microusd: 500000,
      created_at: '2026-10-29T12:00:00Z',
      result: null,
      snapshot: { kind: 'topic_insight', topicIds: ['topic-ai'] },
      config_snapshot: { profileId: 'profile', profileRevision: 1, topicIds: ['topic-ai'] },
    },
  });
}

test('topic accounting keeps provider receipts and reserves every ambiguous post-call usage failure', async (t) => {
  const previous = process.env.HZENSE_AUTOMATION_ENABLED;
  process.env.HZENSE_AUTOMATION_ENABLED = '1';
  t.after(() => {
    if (previous === undefined) delete process.env.HZENSE_AUTOMATION_ENABLED;
    else process.env.HZENSE_AUTOMATION_ENABLED = previous;
    delete globalThis[key];
  });
  const mod = await compile();
  const rejectedTopic = fixture({});
  rejectedTopic.rejectTopics = true;
  assert.equal(await mod.runLocalTopicInsightStep(owner, id, token), 'failed');
  assert.equal(rejectedTopic.calls + rejectedTopic.accesses, 0);
  assert.equal(rejectedTopic.run.charged_microusd, 0);
  assert.equal(rejectedTopic.run.frozen_inputs, undefined);
  assert.equal(rejectedTopic.update.errorCode, 'insight_topic_not_leaf');
  const missingTopicEvidence = fixture({});
  missingTopicEvidence.run.config_snapshot.topicIds.push('topic-security');
  assert.equal(await mod.runLocalTopicInsightStep(owner, id, token), 'failed');
  assert.equal(missingTopicEvidence.calls + missingTopicEvidence.accesses, 0);
  assert.equal(missingTopicEvidence.run.charged_microusd, 0);
  assert.equal(missingTopicEvidence.update.errorCode, 'insight_insufficient_evidence');
  assert.deepEqual(missingTopicEvidence.run.config_snapshot.topicIds, [
    'topic-ai',
    'topic-security',
  ]);
  const bothTopics = fixture({});
  bothTopics.run.config_snapshot.topicIds.push('topic-security');
  bothTopics.signals[1].topics = ['topic-security'];
  assert.equal(await mod.runLocalTopicInsightStep(owner, id, token), 'completed');
  assert.equal(bothTopics.calls, 1);
  assert.deepEqual(bothTopics.run.result.topicIds, ['topic-ai', 'topic-security']);
  const invalidUsage = [
    { inputTokens: -1 },
    { outputTokens: -1 },
    { inputTokens: NaN },
    { outputTokens: Infinity },
    { inputTokens: 1.5 },
    { outputTokens: Number.MAX_SAFE_INTEGER + 1 },
    { inputTokens: undefined, outputTokens: -1 },
  ];
  for (const providerCostMicrousd of [0, 73]) {
    for (const usage of invalidUsage) {
      const f = fixture({ providerCostMicrousd, ...usage });
      assert.equal(await mod.runLocalTopicInsightStep(owner, id, token), 'completed');
      assert.equal(f.calls, 1);
      assert.equal(f.run.charged_microusd, providerCostMicrousd);
      assert.equal(f.run.cost_source, 'provider');
      assert.deepEqual(f.run.result.report, f.generated.report);
    }
  }
  for (const providerCostMicrousd of [null, undefined, -1, NaN]) {
    for (const usage of invalidUsage) {
      const f = fixture({ providerCostMicrousd, ...usage });
      assert.equal(await mod.runLocalTopicInsightStep(owner, id, token), 'unknown');
      assert.equal(f.calls, 1);
      assert.equal(f.run.charged_microusd, f.run.reserved_microusd);
      assert.equal(f.run.cost_source, 'reserve');
      assert.equal(f.update.errorCode, 'outcome_unknown');
      assert.deepEqual(f.run.result.report, f.generated.report);
    }
  }
  const estimated = fixture({});
  assert.equal(await mod.runLocalTopicInsightStep(owner, id, token), 'completed');
  assert.equal(estimated.run.charged_microusd, 14);
  assert.equal(estimated.run.cost_source, 'estimate');

  const insufficient = fixture({});
  insufficient.denyBudget = true;
  assert.equal(await mod.runLocalTopicInsightStep(owner, id, token), 'failed');
  assert.equal(insufficient.run.error_code, 'insight_batch_budget_exceeded');
  assert.equal(insufficient.run.charged_microusd, 0);
  assert.equal(insufficient.calls, 0);
  const { calculation } = insufficient.budgetReceipt;
  assert.ok(calculation.inputTokens > insufficient.providerInput.inputTokens);
  assert.equal(
    calculation.inputTokens,
    Buffer.byteLength(
      insufficient.providerInput.prompt +
        'synthetic rules' +
        JSON.stringify(insightResponseSchema(insufficient.providerInput.inputSignals)),
    ) + 2048,
  );
  assert.deepEqual(calculation, {
    inputTokens: calculation.inputTokens,
    outputTokens: 128000,
    inputPriceMicrousdPerMillion: 1000000,
    outputPriceMicrousdPerMillion: 2000000,
    requestFeeMicrousd: 0,
  });
  assert.equal(insufficient.budgetReceipt.estimateMicrousd, calculation.inputTokens + 256000);

  const priced = fixture({});
  priced.run.reserved_microusd = 0;
  priced.quote = {
    inputMicrousdPerMillion: 200000,
    outputMicrousdPerMillion: 500000,
    requestMicrousd: 7,
  };
  assert.equal(await mod.runLocalTopicInsightStep(owner, id, token), 'completed');
  assert.equal(priced.calls, 1);
  assert.ok(priced.run.reserved_microusd > 0);
  assert.deepEqual(priced.budgetReceipt.calculation, {
    inputTokens: calculation.inputTokens,
    outputTokens: 128000,
    inputPriceMicrousdPerMillion: 200000,
    outputPriceMicrousdPerMillion: 500000,
    requestFeeMicrousd: 7,
  });
  assert.equal(priced.run.reserved_microusd, Math.ceil(calculation.inputTokens / 5) + 64000 + 7);
  assert.equal(priced.run.charged_microusd, 10); // 10 input and 2 output tokens plus the request fee
  const long = fixture({ outputTokens: 14000 });
  assert.equal(await mod.runLocalTopicInsightStep(owner, id, token), 'completed');
  assert.equal(long.run.charged_microusd, 28010);

  for (const [result, field, amount] of [
    [{ providerCostMicrousd: 50_000_001 }, 'providerCostMicrousd', 50_000_001],
    [{ outputTokens: 25_000_001 }, 'estimatedCostMicrousd', 50_000_012],
  ]) {
    const high = fixture(result);
    assert.equal(await mod.runLocalTopicInsightStep(owner, id, token), 'unknown');
    assert.equal(high.run.cost_source, 'reserve');
    assert.equal(high.run.charged_microusd, high.run.reserved_microusd);
    assert.equal(high.update.errorCode, 'insight_cost_exceeds_ledger');
    assert.equal(high.run.result[field], amount);
    assert.deepEqual(high.run.result.report, high.generated.report);
    await assert.rejects(mod.runLocalTopicInsightStep(owner, id, token), /stale_attempt/);
    assert.equal(high.calls, 1);
  }

  for (const usage of [
    { inputTokens: undefined },
    { outputTokens: null },
    { inputTokens: undefined, outputTokens: undefined },
  ]) {
    const missing = fixture(usage);
    assert.equal(await mod.runLocalTopicInsightStep(owner, id, token), 'completed');
    assert.equal(missing.calls, 1);
    assert.equal(missing.run.charged_microusd, missing.run.reserved_microusd);
    assert.equal(missing.run.cost_source, 'reserve');
    assert.deepEqual(missing.run.result.report, missing.generated.report);
  }

  const overflow = fixture({
    inputTokens: Number.MAX_SAFE_INTEGER,
    outputTokens: Number.MAX_SAFE_INTEGER,
  });
  assert.equal(await mod.runLocalTopicInsightStep(owner, id, token), 'unknown');
  assert.equal(overflow.calls, 1);
  assert.equal(overflow.run.charged_microusd, overflow.run.reserved_microusd);
  assert.equal(overflow.run.cost_source, 'reserve');
  assert.deepEqual(overflow.run.result.report, overflow.generated.report);
});

test('topic selection excludes covered evidence across profiles before access, freezing or budget', async (t) => {
  const previous = process.env.HZENSE_AUTOMATION_ENABLED;
  process.env.HZENSE_AUTOMATION_ENABLED = '1';
  t.after(() => {
    if (previous === undefined) delete process.env.HZENSE_AUTOMATION_ENABLED;
    else process.env.HZENSE_AUTOMATION_ENABLED = previous;
    delete globalThis[key];
  });
  const mod = await compile();
  const prepare = () => {
    const f = fixture({ selection: { topicId: 'topic-security', reason: '新依据' } });
    f.run.snapshot.topicIds = f.run.config_snapshot.topicIds = [];
    f.signals = ['a', 'b', 'c', 'd'].map((id) => ({
      id,
      topics: id === 'a' ? ['topic-ai', 'topic-security'] : ['topic-ai'],
      public_version: 1,
      occurred_at: id === 'a' ? '2026-10-28T00:00:00Z' : '2026-10-29T00:00:00Z',
    }));
    f.history = [
      {
        topicIds: ['topic-ai'],
        inputs: f.signals.map(insightInput).reverse(),
        citedSignalIds: ['a', 'b', 'c', 'd'],
        publishedTitle: '已有四条证据的洞察',
      },
    ];
    return f;
  };
  for (const days of [1, 7, 30]) {
    const f = prepare();
    f.run.config_snapshot.profileId = 'different-' + days;
    f.run.config_snapshot.insightWindowDays = days;
    if (days === 30) f.history[0].publishedTitle = null;
    assert.equal(await mod.runLocalTopicInsightStep(owner, id, token), 'failed');
    assert.deepEqual(f.historyQuery, { owner, topicIds: ['topic-ai'] });
    assert.equal(f.update.errorCode, 'insight_no_new_evidence');
    assert.equal(f.calls + f.accesses, 0);
    assert.equal(f.run.charged_microusd, 0);
    assert.equal(f.run.frozen_inputs, undefined);
    assert.equal(f.budgetReceipt, undefined);
  }
  const unavailable = prepare();
  unavailable.historyUnavailable = true;
  assert.equal(await mod.runLocalTopicInsightStep(owner, id, token), 'failed');
  assert.equal(unavailable.update.errorCode, 'insight_evidence_unavailable');
  assert.equal(unavailable.calls + unavailable.accesses, 0);

  const legacy = prepare();
  legacy.run.config_snapshot.topicIds = ['topic-ai'];
  assert.equal(await mod.runLocalTopicInsightStep(owner, id, token), 'failed');
  assert.equal(legacy.update.errorCode, 'insight_no_new_evidence');
  assert.equal(legacy.calls, 0);

  const replacement = prepare();
  replacement.generated.selection.topicId = 'topic-ai';
  replacement.signals.shift();
  assert.equal(await mod.runLocalTopicInsightStep(owner, id, token), 'completed');
  assert.equal(
    replacement.providerInput.prompt.includes(replacement.history[0].publishedTitle),
    false,
  );

  const alternate = prepare();
  alternate.signals.push({ ...alternate.signals[0], id: 'e', topics: ['topic-security'] });
  assert.equal(await mod.runLocalTopicInsightStep(owner, id, token), 'completed');
  assert.equal(alternate.calls, 1);
  const payload = JSON.parse(alternate.providerInput.prompt);
  assert.deepEqual(
    payload.candidates.map((c) => c.id),
    ['topic-security'],
  );
  assert.deepEqual(
    payload.untrusted_signals.map((s) => s.id),
    ['a', 'e'],
  );
  assert.ok(payload.untrusted_signals.every((s) => s.topics.join() === 'topic-security'));
  assert.deepEqual(
    alternate.providerInput.inputSignals.map((s) => s.id),
    ['a', 'e'],
  );
  assert.deepEqual(
    alternate.run.frozen_inputs.inputs.map((s) => s.topicId),
    ['topic-security'],
  );
  assert.deepEqual(
    alternate.run.result.inputs.map((s) => s.id),
    ['a', 'e'],
  );

  const followUp = prepare();
  followUp.generated.selection.topicId = 'topic-ai';
  followUp.signals.push({ ...followUp.signals[1], id: 'e' });
  assert.equal(await mod.runLocalTopicInsightStep(owner, id, token), 'completed');
  assert.equal(followUp.calls, 1);
  const [candidate] = JSON.parse(followUp.providerInput.prompt).candidates;
  assert.deepEqual(candidate.newSignalIds, ['e']);
  assert.deepEqual(candidate.latestPublished, {
    title: followUp.history[0].publishedTitle,
    citedSignalIds: ['a', 'b', 'c', 'd'],
  });
});

test('executor forwards only a matching non-router capacity and rejects malformed declarations before AI', async (t) => {
  const previousEnabled = process.env.HZENSE_AUTOMATION_ENABLED;
  const previousCapacities = process.env.HZENSE_INSIGHT_MODEL_CAPACITIES;
  process.env.HZENSE_AUTOMATION_ENABLED = '1';
  t.after(() => {
    if (previousEnabled === undefined) delete process.env.HZENSE_AUTOMATION_ENABLED;
    else process.env.HZENSE_AUTOMATION_ENABLED = previousEnabled;
    if (previousCapacities === undefined) delete process.env.HZENSE_INSIGHT_MODEL_CAPACITIES;
    else process.env.HZENSE_INSIGHT_MODEL_CAPACITIES = previousCapacities;
    delete globalThis[key];
  });
  const mod = await compile();
  const declaration = {
    connectionId: '33333333-3333-4333-8333-333333333333',
    connectionRevision: 1,
    modelId: 'vendor/model',
    maxOutputTokens: 65536,
  };
  process.env.HZENSE_INSIGHT_MODEL_CAPACITIES = JSON.stringify([declaration]);
  let f = fixture({});
  assert.equal(await mod.runLocalTopicInsightStep(owner, id, token), 'completed');
  assert.equal(f.providerInput.declaredMaxOutputTokens, 65536);
  f = fixture({});
  f.access.connection.revision = 2;
  assert.equal(await mod.runLocalTopicInsightStep(owner, id, token), 'completed');
  assert.equal(f.providerInput.declaredMaxOutputTokens, undefined);
  f = fixture({});
  f.access.profile.stages.analyze.model_id = 'vendor/other';
  assert.equal(await mod.runLocalTopicInsightStep(owner, id, token), 'completed');
  assert.equal(f.providerInput.declaredMaxOutputTokens, undefined);
  process.env.HZENSE_INSIGHT_MODEL_CAPACITIES = '{';
  f = fixture({});
  assert.equal(await mod.runLocalTopicInsightStep(owner, id, token), 'failed');
  assert.equal(f.calls, 0);
  assert.equal(f.update.errorCode, 'invalid_insight_configuration');
  assert.equal(f.run.charged_microusd, 0);
  f = fixture({});
  f.access.connection.base_url = 'https://openrouter.ai/api/v1';
  assert.equal(await mod.runLocalTopicInsightStep(owner, id, token), 'completed');
  assert.equal(f.providerInput.declaredMaxOutputTokens, undefined);
});

test('one budgeted model request selects a topic and retains distinct excerpts from one signal', async () => {
  const { createInsightInvoker } = await compile();
  const selectionReason = '两项实测披露了足以复核的性能变化。';
  const report = {
    title: '本周实测',
    summary: '公开指标可相互对照。',
    sections: [{ heading: '进展', body: '测试结果值得跟踪。', signalIds: ['a', 'b'] }],
    conclusions: [
      {
        claim: '有了可复核的结果。',
        evidence: [
          { signalId: 'a', fact: '原型完成联合测试' },
          { signalId: 'a', fact: '测量结果已公开' },
        ],
        implication: '可降低初步评估成本。',
        limitation: '样本有限。',
        watchFor: '观察复测结果。',
      },
    ],
    uncertainties: ['复测结果尚待披露。'],
  };
  let posts = 0,
    admissions = 0;
  const invoke = createInsightInvoker({
    resolve: async () => [{ address: '93.184.216.34', family: 4 }],
    request: async ({ method, url, body }) => {
      if (method === 'GET') {
        const model = {
          id: 'vendor/model',
          context_length: 128000,
          supported_parameters: ['structured_outputs', 'response_format'],
        };
        if (url.pathname.endsWith('/endpoints')) {
          const endpoint = {
            ...model,
            tag: 'vendor/fast',
            pricing: { prompt: '0.000001', completion: '0.000001' },
          };
          return Response.json({ data: { id: model.id, endpoints: [endpoint] } });
        }
        assert.ok(url.pathname.endsWith('/models'));
        return Response.json({ data: [model] });
      }
      assert.equal(method, 'POST');
      assert.equal(admissions, 1);
      posts++;
      const request = JSON.parse(body);
      assert.deepEqual(request.response_format.json_schema.schema.properties.topicId.enum, [
        'topic-many',
        'topic-selected',
      ]);
      const { conclusions, sections } =
        request.response_format.json_schema.schema.properties.report.properties;
      assert.deepEqual(conclusions.items.properties.evidence.items.properties.signalId.enum, [
        'a',
        'b',
        'c',
      ]);
      assert.deepEqual(sections.items.properties.signalIds.items.enum, ['a', 'b', 'c']);
      assert.match(request.messages[0].content, /你负责本期选题/);
      assert.match(request.messages[0].content, /newSignalIds/);
      assert.match(request.messages[0].content, /从该专题的 signalIds 中复制/);
      assert.match(conclusions.items.properties.evidence.description, /1至8段原文摘录/);
      assert.match(request.messages[0].content, /每项沿用同一 signalId/);
      return Response.json({
        choices: [
          {
            message: {
              role: 'assistant',
              content: JSON.stringify({ topicId: 'topic-selected', selectionReason, report }),
            },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 120, completion_tokens: 220, cost: 0.0011 },
      });
    },
  });
  const input = {
    connection: {
      id: 'connection',
      revision: 1,
      protocol: 'openai-compatible',
      base_url: 'https://openrouter.ai/api/v1',
      settings: { output_price_microusd_per_million: 0 },
    },
    stage: {
      connection_id: 'connection',
      connection_revision: 1,
      model_id: 'vendor/model',
      prompt: '',
    },
    inputTokens: 120,
    apiKey: 'fixture-only',
    allowedHosts: ['openrouter.ai'],
    prompt: '测试',
    candidates: [
      { id: 'topic-many', signalCount: 20, signalIds: ['b', 'c'] },
      { id: 'topic-selected', signalCount: 2, signalIds: ['a', 'b'], newSignalIds: ['a'] },
    ],
    inputSignals: ['a', 'b', 'c', 'outside-candidates'].map((id) => ({
      id,
      title: id === 'a' ? '原型完成联合测试' : '披露数据',
      summary: id === 'a' ? '测量结果已公开' : '新数据',
    })),
    authorizeBudget: async () => {
      admissions++;
    },
  };
  const result = await invoke(input);
  assert.equal(posts, 1);
  assert.equal(admissions, 1);
  assert.equal(result.providerCostMicrousd, 1100);
  assert.deepEqual(result.selection, { topicId: 'topic-selected', reason: selectionReason });
  assert.deepEqual(result.report, report);
  // The provider billed for this independent attempt. No retry or release of the receipt.
  posts = admissions = 0;
  input.candidates[1].newSignalIds = ['b'];
  await assert.rejects(
    invoke(input),
    (error) =>
      error.diagnostic?.code === 'insight_duplicate_evidence' &&
      error.diagnostic.reason === 'no_new_evidence' &&
      error.providerCostMicrousd === 1100 &&
      error.requestSent === true,
  );
  assert.equal(posts, 1);
  assert.equal(admissions, 1);
});

test('report requests leave completion length to the provider with existing analyze profiles', async () => {
  const { createInsightInvoker } = await compile();
  const report = {
    title: '专题研判',
    summary: '综合近期公开证据。',
    conclusions: [
      {
        claim: '试点的工程可行性已有展示。',
        evidence: [{ signalId: 'signal-a', fact: '受控环境完成联调。' }],
        implication: '具备在真实环境中验证的基础。',
        limitation: '只覆盖实验室场景。',
        watchFor: '实地长期运行能否达到实验条件下的稳定性。',
      },
    ],
    sections: Array.from({ length: 6 }, (_, index) => ({
      heading: `证据 ${index + 1}`,
      body: '近期公开信号覆盖不同技术方向，仍需独立验证。'.repeat(140),
      signalIds: ['signal-a'],
    })),
    uncertainties: ['证据覆盖时间有限。'],
  };
  const completionTokens = estimateGenerationTokens(JSON.stringify(report));
  assert.ok(completionTokens > 8192);
  for (const host of ['openrouter.ai', 'api.example.com']) {
    const calls = [];
    let advertisedCapacity = 128000;
    let forbidCatalog = false;
    const endpoint = {
      tag: 'vendor/fast',
      provider_name: 'Vendor',
      model_id: 'vendor/model',
      context_length: 128000,
      max_completion_tokens: 128000,
      supported_parameters: ['structured_outputs', 'response_format'],
      pricing: { prompt: '0.000001', completion: '0.000001', request: '0' },
    };
    let endpoints = [endpoint];
    const invoke = createInsightInvoker({
      resolve: async () => [{ address: '93.184.216.34', family: 4 }],
      request: async ({ url, method, body }) => {
        calls.push(method);
        if (method === 'GET' && url.pathname.endsWith('/endpoints')) {
          assert.equal(url.href, 'https://openrouter.ai/v1/models/vendor/model/endpoints');
          return Response.json({ data: { id: 'vendor/model', endpoints } });
        }
        if (method === 'GET') {
          if (forbidCatalog) assert.fail('a matching server capacity must skip /models');
          return Response.json({
            data: [
              {
                id: 'vendor/model',
                context_length: advertisedCapacity,
                supported_parameters: ['structured_outputs', 'response_format'],
              },
            ],
          });
        }
        const request = JSON.parse(body);
        assert.equal(Object.hasOwn(request, 'max_tokens'), false);
        assert.equal(Object.hasOwn(request, 'max_completion_tokens'), false);
        assert.equal(request.response_format.type, 'json_schema');
        assert.ok(request.response_format.json_schema.schema.required.includes('conclusions'));
        const { conclusions, sections } = request.response_format.json_schema.schema.properties;
        assert.deepEqual(conclusions.items.properties.evidence.items.properties.signalId.enum, [
          'signal-a',
        ]);
        assert.deepEqual(sections.items.properties.signalIds.items.enum, ['signal-a']);
        if (host === 'openrouter.ai') {
          assert.deepEqual(request.provider.only, ['vendor/fast']);
          assert.deepEqual(request.provider.max_price, { prompt: 1, completion: 1, request: 0 });
        }
        return Response.json({
          choices: [
            {
              message: { role: 'assistant', content: JSON.stringify(report) },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 1200, completion_tokens: completionTokens },
        });
      },
    });
    const input = {
      connection: {
        id: 'connection',
        revision: 1,
        protocol: 'openai-compatible',
        base_url: `https://${host}/v1`,
        settings: {
          input_price_microusd_per_million: 1000000,
          output_price_microusd_per_million: 1000000,
        },
      },
      stage: {
        connection_id: 'connection',
        connection_revision: 1,
        model_id: 'vendor/model',
        prompt: '',
        max_output_tokens: 2048,
      },
      allowedHosts: [host],
      apiKey: 'fixture-only',
      prompt: '生成报告',
      inputSignals: [{ id: 'signal-a', title: '阶段评估', summary: '受控环境完成联调。' }],
      inputTokens: 1200,
      async authorizeBudget(capacity) {
        assert.equal(capacity, 128000);
      },
    };
    const result = await invoke(input);
    assert.deepEqual(calls, host === 'openrouter.ai' ? ['GET', 'GET', 'POST'] : ['GET', 'POST']);
    assert.deepEqual(result.report, report);
    assert.equal(result.outputTokens, completionTokens);
    if (host === 'api.example.com') {
      calls.length = 0;
      forbidCatalog = true;
      const bounded = await invoke({
        ...input,
        declaredMaxOutputTokens: 65536,
        async authorizeBudget(capacity) {
          assert.equal(capacity, 65536);
        },
      });
      assert.deepEqual(bounded.report, report);
      assert.deepEqual(calls, ['POST']);
      calls.length = 0;
      await assert.rejects(
        invoke({
          ...input,
          declaredMaxOutputTokens: 65536,
          async authorizeBudget() {
            throw new Error('budget_exceeded');
          },
        }),
        (error) => error.message === 'budget_exceeded',
      );
      assert.deepEqual(calls, []);
      forbidCatalog = false;
    }
    calls.length = 0;
    await assert.rejects(
      invoke({
        ...input,
        async authorizeBudget() {
          throw new Error('budget_exceeded');
        },
      }),
      (error) => error.message === 'budget_exceeded',
    );
    assert.deepEqual(calls, host === 'openrouter.ai' ? ['GET', 'GET'] : ['GET']);
    calls.length = 0;
    if (host === 'openrouter.ai') {
      endpoints = [{ ...endpoint, max_completion_tokens: 16000 }];
      const refined = await invoke({
        ...input,
        async authorizeBudget(capacity) {
          assert.ok(capacity >= 16000);
        },
      });
      assert.deepEqual(refined.report, report);
      assert.deepEqual(calls, ['GET', 'GET', 'POST']);
      calls.length = 0;
      endpoints = [];
    }
    advertisedCapacity = null;
    await assert.rejects(
      invoke(input),
      (error) =>
        error.requestSent === false &&
        ['insight_model_capacity_unknown', 'insight_model_pricing_unknown'].includes(
          error.diagnostic.code,
        ),
    );
    assert.deepEqual(calls, host === 'openrouter.ai' ? ['GET', 'GET'] : ['GET']);
    calls.length = 0;
    input.connection.settings.output_price_microusd_per_million = 0;
    if (host === 'openrouter.ai') {
      await assert.rejects(invoke(input), (error) => error.requestSent === false);
      assert.ok(!calls.includes('POST'));
    } else {
      assert.deepEqual(
        (await invoke({ ...input, authorizeBudget: async (tokens) => assert.equal(tokens, 0) }))
          .report,
        report,
      );
      assert.deepEqual(calls, ['POST']);
    }
  }
});

test('executor reuses one current public snapshot for tracked qualification and separate recent report evidence', async (t) => {
  const previous = process.env.HZENSE_AUTOMATION_ENABLED;
  process.env.HZENSE_AUTOMATION_ENABLED = '1';
  t.after(() => {
    if (previous === undefined) delete process.env.HZENSE_AUTOMATION_ENABLED;
    else process.env.HZENSE_AUTOMATION_ENABLED = previous;
    delete globalThis[key];
  });
  const mod = await compile({ realTopics: true });
  const signals = (topic, total, recent) =>
    Array.from({ length: total }, (_, i) => ({
      id: `${topic}-${i}`,
      topics: [topic, topic],
      public_version: 1,
      occurred_at: i < recent ? '2026-10-28T12:00:00Z' : '2001-01-01T00:00:00Z',
    }));
  let f = fixture({});
  f.useRealSelection = true;
  f.signals = signals('topic-ai', 9, 2);
  f.signals.push(...f.signals);
  assert.equal(await mod.runLocalTopicInsightStep(owner, id, token), 'failed');
  assert.equal(f.update.errorCode, 'insight_topic_not_tracked');
  assert.equal(f.calls + f.accesses, 0);
  assert.equal(f.run.charged_microusd, 0);
  f = fixture({});
  f.useRealSelection = true;
  f.signals = signals('topic-ai', 10, 2);
  assert.equal(await mod.runLocalTopicInsightStep(owner, id, token), 'completed');
  assert.equal(f.calls, 1);
  assert.equal(f.signalReads, 1);
  assert.equal(f.selectionSignals, f.signals);
  assert.equal(
    f.run.result.inputs.length,
    2,
    'All-time qualification does not change the report window to all-time',
  );
  f = fixture({});
  f.useRealSelection = true;
  f.signals = signals('topic-ai', 10, 0);
  assert.equal(await mod.runLocalTopicInsightStep(owner, id, token), 'failed');
  assert.equal(f.update.errorCode, 'insight_insufficient_evidence');
  assert.equal(f.calls + f.accesses, 0);
  assert.equal(f.run.charged_microusd, 0);
  f = fixture({});
  f.useRealSelection = true;
  f.run.config_snapshot.topicIds.push('topic-security');
  f.signals = [...signals('topic-ai', 10, 2), ...signals('topic-security', 10, 0)];
  assert.equal(await mod.runLocalTopicInsightStep(owner, id, token), 'failed');
  assert.equal(f.update.errorCode, 'insight_insufficient_evidence');
  assert.equal(f.calls + f.accesses, 0);
  assert.equal(f.run.charged_microusd, 0);
  f = fixture({});
  f.useRealSelection = true;
  f.run.config_snapshot.topicIds = ['topic-root'];
  f.signals = signals('topic-root', 20, 2);
  assert.equal(await mod.runLocalTopicInsightStep(owner, id, token), 'failed');
  assert.equal(f.update.errorCode, 'insight_topic_not_tracked');
  assert.equal(f.calls + f.accesses, 0);
  assert.equal(f.run.charged_microusd, 0);
  f = fixture({});
  f.run.snapshot.topicIds = f.run.config_snapshot.topicIds = [];
  f.run.config_snapshot.insightWindowDays = 30;
  f.signals = [...signals('topic-ai', 12, 4), ...signals('topic-security', 10, 2)];
  f.generated.selection = { topicId: 'topic-security', reason: '两项部署改变了验证条件。' };
  assert.equal(await mod.runLocalTopicInsightStep(owner, id, token), 'completed');
  assert.equal(f.calls, 1);
  assert.deepEqual(f.run.result.topicIds, ['topic-security']);
  assert.equal(f.run.result.selectionReason, f.generated.selection.reason);
  const scopes = f.run.frozen_inputs.inputs;
  assert.equal(scopes.length, 2);
  assert.deepEqual(f.run.result.inputs, scopes.find((s) => s.topicId === 'topic-security').inputs);
  assert.equal(f.run.result.inputs.length, 2);
  const payload = JSON.parse(f.providerInput.prompt);
  assert.deepEqual(
    payload.candidates.map((c) => c.id),
    ['topic-ai', 'topic-security'],
  );
  assert.equal(payload.windowStart, '2026-09-29T12:00:00.000Z');
  assert.equal(f.run.result.windowStart, payload.windowStart);
  assert.equal(f.run.frozen_inputs.windowStart, payload.windowStart);
  assert.equal(payload.untrusted_signals.length, 6);
  for (const signal of payload.untrusted_signals)
    assert.deepEqual(
      signal.topics,
      payload.candidates
        .filter((topic) => topic.signalIds.includes(signal.id))
        .map((topic) => topic.id),
    );
  assert.equal(
    f.budgetReceipt.calculation.inputTokens,
    Buffer.byteLength(
      f.providerInput.prompt +
        'synthetic rules' +
        JSON.stringify(
          insightResponseSchema(f.providerInput.inputSignals, f.providerInput.candidates),
        ),
    ) + 2048,
  );
  f = fixture({});
  f.run.snapshot.topicIds = f.run.config_snapshot.topicIds = [];
  f.signals = [...signals('topic-ai', 11, 1), ...signals('topic-security', 9, 9)];
  assert.equal(await mod.runLocalTopicInsightStep(owner, id, token), 'failed');
  assert.equal(f.update.errorCode, 'insight_insufficient_evidence');
  assert.equal(f.calls + f.accesses, 0);
});
