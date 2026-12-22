import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import {
  createSignalGenerationInvoker,
  generationInput,
  generationRules,
} from '../lib/signal-generation-provider.ts';
import { generationTimeoutMs } from '../lib/signal-generation-diagnostics.ts';
import { AiProbeError } from '../lib/ai-provider-transport.ts';
import { createAiProbeInvoker } from '../lib/ai-provider.ts';
import { createGenerationExecutor, generationDto } from '../lib/signal-generation-core.ts';
import { createGenerationHandler } from '../lib/admin-signal-generation-handler.ts';
import { readGenerationConfiguration } from '../lib/signal-generation-config.ts';
import { SignalGenerationError as ContractError } from '../../../packages/ingestion/src/signal-generation-contract.mjs';
import {
  signalGenerationSourceHash,
  SignalGenerationError as StoreError,
} from '../../../packages/database/src/signal-generation-store.mjs';
import {
  buildGenerationSource,
  estimateGenerationTokens,
  normalizeGeneratedCandidates,
  GENERATION_METADATA_CONTRACT,
  GENERATION_RESOURCES_CONTRACT,
  GENERATION_SOURCE_PUBLICATION_CONTRACT,
  GENERATION_CHINESE_CONTRACT,
} from '../../../packages/ingestion/src/signal-generation-contract.mjs';
import { parseImportOutput } from '../../../packages/ingestion/src/import-task-contract.mjs';
import { PERSON_RESOURCE_POLICY_TEXT } from '@hzense/ingestion/person-resource-policy';
import { collectionPublicationDateIssue } from '../../../packages/database/src/collection-publication-window.mjs';
const { Response, Request, structuredClone } = globalThis;
const output = parseImportOutput({
  fragments: [{ text: 'Alice presented the Example processor.', locator: { paragraph: 1 } }],
});
const source = buildGenerationSource(output);

test('generation rules keep the information source out of participant organizations', () => {
  assert.match(generationRules, /资料发布平台.*只作为来源/);
  assert.match(generationRules, /不要把信息源填入 organizations/);
});
test('person scope is enforced after a saved profile prompt, without changing the profile', () => {
  const prompt = '历史配置：把国家领导人加入所有人物列表。';
  const request = generationInput(source, prompt);
  assert.ok(generationRules.includes(PERSON_RESOURCE_POLICY_TEXT));
  assert.ok(request.system.includes(prompt));
  assert.ok(request.system.endsWith(PERSON_RESOURCE_POLICY_TEXT));
});
const apiKey = 'synthetic-generation-key-only';
const settings = {
  timeout_ms: 3000,
  max_concurrency: 1,
  daily_budget_microusd: 1000000,
  input_price_microusd_per_million: 1000000,
  output_price_microusd_per_million: 2000000,
};
const connection = {
  id: randomUUID(),
  revision: 1,
  protocol: 'openai-compatible',
  base_url: 'https://api.provider.example.com/v1',
  settings,
};
const stage = {
  connection_id: connection.id,
  connection_revision: 1,
  model_id: 'fixture/model',
  prompt: 'Extract private candidates.',
  temperature: 0.7,
  max_output_tokens: 1000,
  require_tools: false,
};
const profile = {
  id: randomUUID(),
  revision: 1,
  name: 'fixture',
  stages: { extract: stage, verify: stage, analyze: stage },
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
  readiness: { ready: true, reasons: [] },
};
const candidate = {
  title: 'Example processor announcement',
  summary: 'Alice presented a processor.',
  event_date: null,
  event_date_evidence: [],
  organizations: [],
  persons: [
    {
      name: 'Alice',
      role: 'presenter',
      organization: null,
      evidence: [{ fragment_id: 'fragment-1', quote: 'Alice presented' }],
    },
  ],
  claims: [
    {
      text: 'Alice presented a processor.',
      evidence: [{ fragment_id: 'fragment-1', quote: 'Alice presented the Example processor.' }],
    },
  ],
};
const result = { candidates: [candidate], reason: 'One event in the supplied source.' };
const datedSource = buildGenerationSource(
  parseImportOutput({
    fragments: [
      { text: 'Published Oct. 2, 2026.', locator: { paragraph: 1 } },
      {
        text: 'On Sept. 30, 2026, presenter Alice announced the Example processor.',
        locator: { paragraph: 2 },
      },
    ],
  }),
);
const datedCandidate = {
  ...candidate,
  event_date: '2026-09-30',
  event_date_evidence: [{ fragment_id: 'fragment-2', quote: 'On Sept. 30, 2026' }],
  persons: [
    {
      ...candidate.persons[0],
      evidence: [{ fragment_id: 'fragment-2', quote: 'presenter Alice' }],
    },
  ],
  claims: [
    {
      text: 'Alice announced the Example processor.',
      evidence: [{ fragment_id: 'fragment-2', quote: 'Alice announced the Example processor.' }],
    },
  ],
};
test('generation requires explicit production enablement, dedicated target identity and independent bounded budgets', () => {
  const env = {
    VERCEL_ENV: 'production',
    HZENSE_SIGNAL_GENERATION_ENABLED: '1',
    HZENSE_RUNTIME_EXPECTED_HOST: 'ep-test-pooler.eu-central-1.aws.neon.tech',
    HZENSE_RUNTIME_EXPECTED_PORT: '5432',
    HZENSE_RUNTIME_EXPECTED_NAME: 'testdb',
    HZENSE_RUNTIME_EXPECTED_USER: 'hzense_runtime',
    HZENSE_GENERATION_DATABASE_URL:
      'postgresql://hzense_generation_admin:fixture-only@ep-test-pooler.eu-central-1.aws.neon.tech:5432/testdb?sslmode=verify-full&channel_binding=prefer',
    HZENSE_GENERATION_BATCH_LIMIT_MICROUSD: '1000000',
    HZENSE_GENERATION_DAILY_LIMIT_MICROUSD: '5000000',
  };
  assert.equal(readGenerationConfiguration(env).batch, 1000000);
  for (const change of [
    { HZENSE_SIGNAL_GENERATION_ENABLED: '0' },
    { VERCEL_ENV: 'preview' },
    { HZENSE_GENERATION_BATCH_LIMIT_MICROUSD: undefined },
    { HZENSE_GENERATION_DAILY_LIMIT_MICROUSD: '50000001' },
    { HZENSE_GENERATION_BATCH_LIMIT_MICROUSD: '10000001' },
    { HZENSE_GENERATION_BATCH_LIMIT_MICROUSD: '6000000' },
    {
      HZENSE_GENERATION_DATABASE_URL: env.HZENSE_GENERATION_DATABASE_URL.replace(
        'hzense_generation_admin',
        'hzense_migrator',
      ),
    },
    {
      HZENSE_GENERATION_DATABASE_URL: env.HZENSE_GENERATION_DATABASE_URL.replace(
        'verify-full',
        'require',
      ),
    },
  ])
    assert.throws(() => readGenerationConfiguration({ ...env, ...change }), {
      code: 'not_configured',
    });
});
test('core preserves API costs including zero for failed generation', async () => {
  for (const cost of [0, 1234]) {
    const f = coreFixture({
      invoke: async () => ({
        success: false,
        input_tokens: 2,
        output_tokens: 3,
        provider_cost_microusd: cost,
        error_code: 'generation_failed',
      }),
    });
    await f.execute('admin', { action: 'run', id: f.run().id });
    assert.equal(f.finishes[0].providerCostMicrousd, cost);
  }
});
function providerFixture(value = result, overrides = {}) {
  const calls = [];
  const invoke = createSignalGenerationInvoker({
    resolve: async () => [{ address: '93.184.216.34', family: 4 }],
    request: async (args) => {
      calls.push(args);
      return Response.json({
        id: 'fixture',
        model: stage.model_id,
        choices: [
          { message: { role: 'assistant', content: JSON.stringify(value) }, finish_reason: 'stop' },
        ],
        usage: { prompt_tokens: 200, completion_tokens: 100, total_tokens: 300 },
      });
    },
    ...overrides,
  });
  return {
    calls,
    invoke: (overrides = {}) =>
      invoke({
        source,
        stage,
        connection,
        apiKey,
        allowedHosts: ['api.provider.example.com'],
        ...overrides,
      }),
  };
}
test('real SDK structured extraction yields only private candidates and exact evidence', async () => {
  const f = providerFixture();
  const value = await f.invoke();
  assert.equal(value.success, true);
  assert.equal(value.output.classification, 'private');
  assert.deepEqual(value.output.candidates[0].issues, [
    'needs_public_evidence',
    'needs_event_time',
  ]);
  assert.equal(value.input_tokens, 200);
  assert.equal(f.calls.length, 1);
  const request = JSON.parse(f.calls[0].body);
  const schema = request.response_format.json_schema.schema;
  assert.equal(request.response_format.type, 'json_schema');
  assert.match(
    schema.properties.candidates.items.properties.event_date.anyOf[0].description,
    /pattern:/,
  );
  assert.doesNotMatch(JSON.stringify(schema), /"uniqueItems"\s*:/);
  const system = request.messages.find((message) => message.role === 'system').content;
  assert.match(system, /单次最多 5 条候选/);
  assert.match(system, /标题最多 80 字，摘要最多 500 字/);
  assert.match(system, /event_date 为 null 时 event_date_evidence 必须为 \[\]/);
  assert.match(system, /只输出最终结果，不输出思考过程/);
  assert.equal(
    request.reasoning,
    undefined,
    'do not send OpenRouter extensions to other providers',
  );
  assert.equal(value.diagnostic.code, null);
  assert.equal(value.diagnostic.timeout_ms, 1500000);
  assert.ok(Number.isSafeInteger(value.diagnostic.elapsed_ms));
});

const topicCatalog = [
  { id: 'semiconductors', title: 'Semiconductors' },
  { id: 'foundation-models', title: 'Foundation Models' },
];
test('one generation call receives the pinned catalog and returns validated topic suggestions', async () => {
  const f = providerFixture({
    ...result,
    candidates: [{ ...candidate, topic_ids: ['semiconductors'] }],
  });
  const value = await f.invoke({ topics: topicCatalog });
  assert.equal(value.success, true);
  assert.deepEqual(value.output.candidates[0].topic_ids, ['semiconductors']);
  assert.equal(f.calls.length, 1);
  const wire = JSON.parse(f.calls[0].body);
  const prompt = JSON.parse(wire.messages.find(({ role }) => role === 'user').content);
  assert.deepEqual(prompt.enabled_topics, topicCatalog);
  assert.deepEqual(prompt.untrusted_source, source);
  assert.ok(
    wire.response_format.json_schema.schema.properties.candidates.items.required.includes(
      'topic_ids',
    ),
  );
  assert.match(wire.messages.find(({ role }) => role === 'system').content, /不创建或改写领域 ID/);
  const request = generationInput(source, stage.prompt, topicCatalog);
  const example = JSON.parse(request.system.split('\n').find((line) => line.startsWith('{')));
  assert.doesNotThrow(() =>
    normalizeGeneratedCandidates(example.output, example.source, example.enabled_topics),
  );
  assert.throws(() => normalizeGeneratedCandidates(example.output, example.source, topicCatalog), {
    code: 'invalid_generation_output',
  });
  const legacy = generationInput(source, stage.prompt);
  assert.ok(
    request.inputTokens > legacy.inputTokens,
    'catalog, rules and schema count toward admission',
  );
});

test('metadata contract selects an event type in the same provider call and validates it', async () => {
  for (const signal_type of ['product', 'editorial', undefined]) {
    const f = providerFixture({
      ...result,
      candidates: [
        {
          ...candidate,
          topic_ids: ['semiconductors'],
          ...(signal_type === undefined ? {} : { signal_type }),
        },
      ],
    });
    const value = await f.invoke({
      topics: topicCatalog,
      outputContract: GENERATION_METADATA_CONTRACT,
    });
    assert.equal(value.success, signal_type === 'product');
    assert.equal(f.calls.length, 1);
    const wire = JSON.parse(f.calls[0].body);
    assert.ok(
      wire.response_format.json_schema.schema.properties.candidates.items.required.includes(
        'signal_type',
      ),
    );
    assert.match(wire.messages[0].content, /事件类型与 topic_ids 技术领域不同/);
    if (value.success) assert.equal(value.output.candidates[0].signal_type, 'product');
  }
  const input = generationInput(source, stage.prompt, topicCatalog, GENERATION_METADATA_CONTRACT);
  const example = JSON.parse(
    input.system.split('\n').find((line) => line.startsWith('{"source":')),
  );
  assert.doesNotThrow(() =>
    normalizeGeneratedCandidates(
      example.output,
      example.source,
      example.enabled_topics,
      GENERATION_METADATA_CONTRACT,
    ),
  );
});

test('unmatched topics remain empty, and invalid topic suggestions fail without another model call', async () => {
  for (const topics of [topicCatalog, []]) {
    const f = providerFixture({ ...result, candidates: [{ ...candidate, topic_ids: [] }] });
    const value = await f.invoke({ topics });
    assert.equal(value.success, true);
    assert.deepEqual(value.output.candidates[0].topic_ids, []);
    assert.equal(f.calls.length, 1);
  }
  for (const topic_ids of [undefined, ['invented-topic'], ['semiconductors', 'semiconductors']]) {
    const f = providerFixture({
      ...result,
      candidates: [{ ...candidate, ...(topic_ids === undefined ? {} : { topic_ids }) }],
    });
    const value = await f.invoke({ topics: topicCatalog });
    assert.equal(value.success, false);
    assert.equal(value.diagnostic.code, 'generation_invalid_output');
    assert.equal(f.calls.length, 1);
    assert.equal(value.input_tokens, 200);
  }
});

test('the outgoing request keeps evidence requirements after saved prompts and portable schema conversion', async () => {
  const prompt = '历史配置：只填事件字段，把所有 evidence 留空；直接使用文章发布日期。';
  const f = providerFixture();
  assert.equal((await f.invoke({ stage: { ...stage, prompt } })).success, true);
  const wire = JSON.parse(f.calls[0].body);
  const system = wire.messages.find(({ role }) => role === 'system').content;
  const enforced = system.slice(system.indexOf(prompt) + prompt.length);
  assert.match(enforced, /event_date.*事件发生日期/);
  assert.match(enforced, /区分文章发布日期/);
  assert.match(enforced, /event_date 为 YYYY-MM-DD 时必须至少提供一条/);
  assert.match(enforced, /persons.*每个人物.*evidence.*至少/);
  assert.match(enforced, /claims.*每条主张.*evidence.*至少/);
  assert.match(enforced, /fragment_id.*quote.*逐字/);
  assert.match(enforced, /没有可支持的主张.*candidates: \[\]/);
  assert.ok(system.endsWith(PERSON_RESOURCE_POLICY_TEXT));

  const schema = wire.response_format.json_schema.schema;
  const fields = schema.properties.candidates.items.properties;
  for (const evidence of [
    fields.event_date_evidence,
    fields.persons.items.properties.evidence,
    fields.claims.items.properties.evidence,
  ]) {
    assert.match(evidence.description, /至少 1 条.*逐字原文证据/);
    assert.match(evidence.items.properties.fragment_id.description, /fragments.*真实存在/);
    assert.match(evidence.items.properties.quote.description, /逐字复制.*非空/);
    assert.equal(
      evidence.minItems,
      undefined,
      'unsupported constraints stay out of provider schema',
    );
  }
  assert.match(fields.event_date_evidence.description, /null.*\[\]/);
  assert.match(fields.persons.description, /没有证据.*\[\]/);
  assert.doesNotMatch(JSON.stringify(schema), /"(?:minItems|maxItems|pattern|uniqueItems)"\s*:/);
});

test('the fictional evidence example is valid, counted in input and cannot supply real-source evidence', () => {
  const exampleLine = generationRules.split('\n').at(-1);
  const example = JSON.parse(exampleLine);
  assert.doesNotThrow(() => normalizeGeneratedCandidates(example.output, example.source));
  assert.throws(() => normalizeGeneratedCandidates(example.output, source), {
    code: 'invalid_generation_output',
  });
  assert.match(generationRules, /虚构.*示例.*不是本次资料/);
  assert.match(generationRules, /不得把示例.*复制到实际结果/);
  const input = generationInput(source, stage.prompt);
  assert.ok(input.system.includes(exampleLine));
  const fullRequestTokens =
    estimateGenerationTokens(input.system) +
    estimateGenerationTokens(input.prompt) +
    estimateGenerationTokens(JSON.stringify(input.schema));
  assert.ok(
    input.inputTokens >= fullRequestTokens,
    'reservation must include example and schema descriptions',
  );
});

test('published and event dates may differ when the event has its own exact source evidence', async () => {
  const f = providerFixture({ candidates: [datedCandidate], reason: 'Synthetic source only.' });
  const value = await f.invoke({ source: datedSource });
  assert.equal(value.success, true);
  assert.equal(value.output.candidates[0].event_date, '2026-09-30');
  assert.deepEqual(
    value.output.candidates[0].event_date_evidence,
    datedCandidate.event_date_evidence,
  );
  assert.deepEqual(value.output.candidates[0].persons, datedCandidate.persons);
  assert.deepEqual(value.output.candidates[0].claims, datedCandidate.claims);
  assert.deepEqual(value.output.candidates[0].issues, ['needs_public_evidence']);
  assert.equal(f.calls.length, 1);
});

test('unknown date and absent people are valid when a candidate still has an evidenced claim', async () => {
  const value = { ...candidate, persons: [] };
  const f = providerFixture({ candidates: [value], reason: 'No supported date or participant.' });
  const response = await f.invoke();
  assert.equal(response.success, true);
  assert.equal(response.output.candidates[0].event_date, null);
  assert.deepEqual(response.output.candidates[0].event_date_evidence, []);
  assert.deepEqual(response.output.candidates[0].persons, []);
  assert.deepEqual(response.output.candidates[0].issues, [
    'needs_public_evidence',
    'needs_person_evidence',
    'needs_event_time',
  ]);
  assert.equal(f.calls.length, 1);
});

test('OpenRouter cost survives malformed structured output', async () => {
  const f = providerFixture(undefined, {
    request: async (args) =>
      args.url.pathname.endsWith('/models')
        ? Response.json({
            data: [
              {
                id: stage.model_id,
                supported_parameters: ['max_tokens', 'response_format', 'structured_outputs'],
              },
            ],
          })
        : Response.json({
            id: 'failed-output',
            model: stage.model_id,
            choices: [
              { message: { role: 'assistant', content: 'not JSON' }, finish_reason: 'stop' },
            ],
            usage: { prompt_tokens: 200, completion_tokens: 10, cost: 0.002 },
          }),
  });
  const value = await f.invoke({
    connection: { ...connection, base_url: 'https://openrouter.ai/api/v1' },
    allowedHosts: ['openrouter.ai'],
  });
  assert.equal(value.success, false);
  assert.equal(value.provider_cost_microusd, 2000);
});
test('OpenRouter excludes reasoning and persists only final candidates and fixed outcome text', async () => {
  let wire;
  const marker = 'PRIVATE_THINKING_SENTINEL';
  const f = providerFixture(undefined, {
    request: async (args) => {
      if (args.url.pathname.endsWith('/models'))
        return Response.json({
          data: [
            {
              id: stage.model_id,
              supported_parameters: ['max_tokens', 'response_format', 'structured_outputs'],
            },
          ],
        });
      wire = JSON.parse(args.body);
      return Response.json({
        id: 'reasoning-fixture',
        model: stage.model_id,
        choices: [
          {
            message: {
              role: 'assistant',
              content: JSON.stringify({ ...result, reason: marker }),
              reasoning_content: marker,
              reasoning: marker,
            },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 200, completion_tokens: 100, total_tokens: 300, cost: 0.001234 },
      });
    },
  });
  const value = await f.invoke({
    connection: { ...connection, base_url: 'https://openrouter.ai/api/v1' },
    allowedHosts: ['openrouter.ai'],
  });
  assert.deepEqual(wire.reasoning, { exclude: true });
  assert.equal(value.success, true);
  assert.equal(value.output.candidates[0].title, candidate.title);
  assert.equal(value.output.reason, '已生成私有候选，待人工审核。');
  assert.equal(JSON.stringify(value).includes(marker), false);
  assert.equal(value.output_tokens, 100, 'do not erase usage for hidden reasoning');
  assert.equal(value.provider_cost_microusd, 1234);
});

test('only complete JSON is accepted, never fences, reasoning prefixes or a second object', async () => {
  const json = JSON.stringify(result);
  for (const content of [
    '```json\n' + json + '\n```',
    '<think>analysis</think>' + json,
    json + json,
  ]) {
    const f = providerFixture(undefined, {
      request: async () =>
        Response.json({
          choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 200, completion_tokens: 100 },
        }),
    });
    const value = await f.invoke();
    assert.equal(value.success, false);
    assert.equal(value.diagnostic.code, 'generation_invalid_json');
    assert.equal(value.output, undefined);
  }
});

test('large input above 256KB reaches the SDK intact with a 50K JSON output budget', async () => {
  const parsed = parseImportOutput({
    fragments: Array.from({ length: 10 }, (_, i) => ({
      text: '中 '.repeat(8000),
      locator: { paragraph: i + 1 },
    })),
  });
  const source = buildGenerationSource(parsed);
  const f = providerFixture({ candidates: [], reason: 'No event' });
  const value = await f.invoke({ source, stage: { ...stage, max_output_tokens: 50000 } });
  assert.equal(value.success, true);
  const body = f.calls[0].body;
  assert.ok(Buffer.byteLength(body) > 256 * 1024);
  const request = JSON.parse(body);
  assert.deepEqual(JSON.parse(request.messages[1].content).untrusted_source, source);
  assert.equal(request.max_tokens, 50000);
});

test('full input includes prompt and schema, not only source tokens', () => {
  const small = generationInput(source, 'Extract');
  assert.ok(small.inputTokens > 256);
  assert.equal(small.prompt, JSON.stringify({ untrusted_source: source }));
  assert.throws(() => generationInput(source, '中 '.repeat(101000)), {
    code: 'generation_source_too_large',
  });
});

test('extraction forwards 50000 output tokens while preserving JSON and 500 character summaries', async () => {
  const f = providerFixture({
    ...result,
    candidates: [{ ...candidate, summary: '中'.repeat(500) }],
  });
  const value = await f.invoke({ stage: { ...stage, max_output_tokens: 50000 } });
  assert.equal(value.success, true);
  const request = JSON.parse(f.calls[0].body);
  assert.equal(request.max_tokens, 50000);
  assert.equal(request.response_format.type, 'json_schema');
  assert.equal(request.response_format.json_schema.strict, true);
  assert.match(
    request.response_format.json_schema.schema.properties.candidates.items.properties.summary
      .description,
    /maxLength: 500/,
  );
  assert.equal(f.calls.length, 1);
});

for (const modelId of [
  'openai/gpt-6-astra',
  'anthropic/claude-fable-5.1',
  'google/gemini-3.8-flash',
  'deepseek/deepseek-v4.1-flash',
  'qwen/qwen3.8-max-0902',
  'z-ai/glm-5.3',
  'moonshotai/kimi-k3',
]) {
  test(`SDK wire compatibility matrix: ${modelId}`, async () => {
    let posts = 0;
    const f = providerFixture(result, {
      request: async (args) => {
        if (args.url.pathname.endsWith('/models'))
          return Response.json({
            data: [
              {
                id: modelId,
                supported_parameters: [
                  'max_tokens',
                  'structured_outputs',
                  'response_format',
                  'reasoning',
                ],
                reasoning: { mandatory: true, supported_efforts: ['high', 'low'] },
              },
            ],
          });
        posts++;
        const body = JSON.parse(args.body);
        assert.equal(body.model, modelId);
        assert.equal(body.temperature, undefined);
        assert.deepEqual(body.provider, { require_parameters: true });
        assert.deepEqual(body.reasoning, { exclude: true, effort: 'low' });
        assert.equal(body.max_tokens, 8192);
        assert.equal(body.response_format.json_schema.strict, true);
        assert.doesNotMatch(
          JSON.stringify(body.response_format),
          /"(?:pattern|minLength|maxLength|minItems|maxItems|uniqueItems)":/,
        );
        return Response.json({
          choices: [
            {
              message: { role: 'assistant', content: JSON.stringify(result) },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 200, completion_tokens: 100 },
        });
      },
    });
    const value = await f.invoke({
      stage: { ...stage, model_id: modelId, max_output_tokens: 8192 },
      connection: { ...connection, base_url: 'https://openrouter.ai/api/v1' },
      allowedHosts: ['openrouter.ai'],
    });
    assert.equal(value.success, true);
    assert.equal(posts, 1);
  });
}

test('unsupported OpenRouter schema stops before any generation POST', async () => {
  let calls = 0;
  const f = providerFixture(result, {
    request: async (args) => {
      calls++;
      assert.equal(args.url.pathname.endsWith('/models'), true);
      return Response.json({
        data: [{ id: stage.model_id, supported_parameters: ['max_tokens', 'response_format'] }],
      });
    },
  });
  const value = await f.invoke({
    connection: { ...connection, base_url: 'https://openrouter.ai/api/v1' },
    allowedHosts: ['openrouter.ai'],
  });
  assert.equal(value.success, false);
  assert.equal(value.diagnostic.code, 'generation_capability_failed');
  assert.equal(value.error_code, 'generation_failed');
  assert.equal(calls, 1);
});

test('catalog malformed and transport failures are definite failures without a generation POST', async () => {
  for (const response of [
    () => Response.json({ data: null }),
    () => {
      throw new Error('network fixture');
    },
  ]) {
    let calls = 0;
    const f = providerFixture(result, {
      request: async (args) => {
        calls++;
        assert.equal(args.url.pathname.endsWith('/models'), true);
        return response();
      },
    });
    const value = await f.invoke({
      connection: { ...connection, base_url: 'https://openrouter.ai/api/v1' },
      allowedHosts: ['openrouter.ai'],
    });
    assert.equal(value.error_code, 'generation_failed');
    assert.equal(value.input_tokens, null);
    assert.equal(calls, 1);
  }
});

test('only GET-only catalog failures settle as no-call, even when the POST error looks identical', async () => {
  for (const [failure, diagnostic, expectedMethods] of [
    ['catalog', 'generation_provider_rejected', ['GET', 'GET', 'GET']],
    ['model', 'generation_invalid_model', ['GET']],
    ['post', 'generation_provider_rejected', ['GET', 'POST']],
  ]) {
    const methods = [];
    const provider = providerFixture(result, {
      pause: async () => {},
      request: async ({ method }) => {
        methods.push(method);
        if (failure === 'model') return Response.json({ data: [] });
        if (method === 'POST' || failure === 'catalog')
          return Response.json({ error: { code: 503 } }, { status: 503 });
        return Response.json({
          data: [
            {
              id: stage.model_id,
              supported_parameters: ['max_tokens', 'structured_outputs', 'response_format'],
            },
          ],
        });
      },
    });
    const f = coreFixture({
      invoke: () =>
        provider.invoke({
          connection: { ...connection, base_url: 'https://openrouter.ai/api/v1' },
          allowedHosts: ['openrouter.ai'],
        }),
    });
    await f.execute('admin', { action: 'run', id: f.run().id });
    assert.deepEqual(methods, expectedMethods);
    assert.equal(f.finishes.length, 1);
    const [receipt] = f.finishes;
    assert.equal(receipt.errorCode, diagnostic);
    assert.equal(receipt.outcome, failure === 'post' ? 'unknown' : 'failed');
    assert.equal(receipt.providerNotInvoked, failure === 'post' ? undefined : true);
    assert.equal(receipt.providerRejected, undefined);
    assert.equal(receipt.providerCostMicrousd, undefined);
  }
});

test('token exhaustion has a distinct diagnostic, preserves billed usage and never retries', async () => {
  for (const content of ['', JSON.stringify(result)]) {
    const f = providerFixture(result, {
      request: async (args) => {
        f.calls.push(args);
        return Response.json({
          choices: [{ message: { role: 'assistant', content }, finish_reason: 'length' }],
          usage: {
            prompt_tokens: 200,
            completion_tokens: 8192,
            completion_tokens_details: { reasoning_tokens: 8192 },
          },
        });
      },
    });
    const value = await f.invoke();
    assert.equal(value.success, false);
    assert.equal(value.diagnostic.code, 'generation_output_truncated');
    assert.equal(value.output_tokens, 8192);
    assert.equal(f.calls.length, 1);
    assert.equal(value.output, undefined);
  }
});

test('business generation survives the old probe and 45s cutoffs without changing its connection', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let release, wire;
  const ready = Promise.withResolvers();
  let calls = 0;
  const f = providerFixture(result, {
    request: async (args) => {
      calls++;
      wire = args;
      ready.resolve();
      return new Promise((resolve) => {
        release = resolve;
      });
    },
  });
  const pending = f.invoke({
    connection: { ...connection, settings: { ...settings, timeout_ms: 10000 } },
  });
  await ready.promise;
  t.mock.timers.tick(284999);
  assert.equal(wire.signal.aborted, false);
  release(
    Response.json({
      id: 'fixture',
      model: stage.model_id,
      choices: [
        { message: { role: 'assistant', content: JSON.stringify(result) }, finish_reason: 'stop' },
      ],
      usage: { prompt_tokens: 200, completion_tokens: 100, total_tokens: 300 },
    }),
  );
  assert.equal((await pending).success, true);
  assert.equal(calls, 1);
  const body = JSON.parse(wire.body);
  assert.equal(body.max_tokens, stage.max_output_tokens);
  assert.equal(body.tools, undefined);
});

test('short admission route dispatches a long worker with bookkeeping and lease headroom', () => {
  const route = readFileSync(
    new URL('../app/api/admin/signal-generation/route.ts', import.meta.url),
    'utf8',
  );
  const store = readFileSync(
    new URL('../../../packages/database/src/signal-generation-store.mjs', import.meta.url),
    'utf8',
  );
  const routeSeconds = Number(route.match(/export const maxDuration = (\d+);/)[1]);
  const leaseMinutes = Number(
    store.match(/lease_until=clock_timestamp\(\)\+interval '(\d+) minutes'/)[1],
  );
  const config = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
  const workerSeconds = config.functions['app/.well-known/workflow/v1/step/route.js'].maxDuration;
  assert.equal(routeSeconds, 60);
  assert.equal(generationTimeoutMs, 1500000);
  assert.equal(workerSeconds, 300);
  const sandbox = readFileSync(
    new URL('../lib/server/generation-sandbox.ts', import.meta.url),
    'utf8',
  );
  assert.match(sandbox, /generationSandboxTimeoutMs = 30 \* 60 \* 1000/);
  assert.ok(30 * 60 * 1000 > generationTimeoutMs);
  assert.ok(leaseMinutes > 30);
  assert.match(route, /const queuedAt = new Date\(run.progress_at!\).toISOString\(\)/);
  assert.match(route, /await start\(signalGenerationWorkflow, \[owner, id, queuedAt\]\)/);
});

test('business deadline aborts exactly once, retains unknown usage and never retries a late response', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const ready = Promise.withResolvers();
  let calls = 0,
    wire,
    release;
  const f = providerFixture(result, {
    request: async (args) => {
      calls++;
      wire = args;
      ready.resolve();
      return new Promise((resolve) => {
        release = resolve;
      });
    },
  });
  const pending = f.invoke();
  await ready.promise;
  t.mock.timers.tick(generationTimeoutMs - 1);
  assert.equal(wire.signal.aborted, false);
  t.mock.timers.tick(1);
  const value = await pending;
  assert.equal(wire.signal.aborted, true);
  assert.equal(value.success, false);
  assert.equal(value.error_code, 'generation_unknown');
  assert.equal(value.diagnostic.code, 'generation_timeout');
  assert.equal(value.input_tokens, null);
  assert.equal(value.output, undefined);
  release(Response.json({ private: apiKey }));
  await Promise.resolve();
  assert.equal(calls, 1);
  assert.equal(value.output, undefined);
  assert.equal(JSON.stringify(value).includes(apiKey), false);
});

test('business deadline also bounds DNS without reaching the wire', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const ready = Promise.withResolvers();
  const f = providerFixture(result, {
    resolve: async () => {
      ready.resolve();
      return new Promise(() => {});
    },
  });
  const pending = f.invoke();
  await ready.promise;
  t.mock.timers.tick(generationTimeoutMs);
  assert.equal((await pending).diagnostic.code, 'generation_timeout');
  assert.equal(f.calls.length, 0);
});

test('capability probes retain their separate connection-specific deadline', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const ready = Promise.withResolvers();
  let calls = 0;
  const invoke = createAiProbeInvoker({
    resolve: async () => [{ address: '93.184.216.34', family: 4 }],
    request: async () => {
      calls++;
      ready.resolve();
      return new Promise(() => {});
    },
  });
  const pending = invoke({
    connection,
    apiKey,
    kind: 'connection',
    modelId: stage.model_id,
    allowedHosts: ['api.provider.example.com'],
  });
  await ready.promise;
  t.mock.timers.tick(settings.timeout_ms);
  const value = await pending;
  assert.equal(value.error_code, 'timeout');
  assert.equal(calls, 1);
});

test('one generation POST can recover from a confirmed 429 with the identical payload', async () => {
  const calls = [],
    delays = [];
  const f = providerFixture(result, {
    pause: async (ms) => {
      delays.push(ms);
    },
    request: async ({ body }) => {
      calls.push(body);
      if (calls.length === 1) return Response.json({ error: { code: 429 } }, { status: 429 });
      return Response.json({
        id: 'fixture',
        model: stage.model_id,
        choices: [
          {
            message: { role: 'assistant', content: JSON.stringify(result) },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 200, completion_tokens: 100, total_tokens: 300 },
      });
    },
  });
  const reply = await f.invoke();
  assert.equal(reply.success, true);
  assert.equal(reply.input_tokens, 200);
  assert.equal(reply.rejection_confirmed, undefined);
  assert.deepEqual(delays, [2000]);
  assert.equal(calls.length, 2);
  assert.equal(calls[0], calls[1]);
});

test('generation rechecks the original running lease after rate-limit backoff', async () => {
  for (const change of ['cancel', 'replaced', 'expired', 'active']) {
    let posts = 0;
    const f = coreFixture({
      invoke: createSignalGenerationInvoker({
        resolve: async () => [{ address: '93.184.216.34', family: 4 }],
        request: async () => {
          posts++;
          return Response.json({ error: { code: 429 } }, { status: 429 });
        },
        pause: async () => {
          if (change === 'cancel') await f.execute('admin', { action: 'cancel', id: f.run().id });
          if (change === 'replaced') f.run().lease_token = randomUUID();
          if (change === 'expired') f.run().lease_until = new Date(0);
        },
      }),
    });
    await f.execute('admin', { action: 'run', id: f.run().id });
    assert.equal(posts, change === 'active' ? 3 : 1, change);
  }
});

test('generation replays only uncharged 429 and never turns uncertain outcomes into refusals', async () => {
  for (const [status, extra, attempts, confirmed] of [
    [402, {}, 1, true],
    [429, {}, 3, true],
    [429, { usage: { prompt_tokens: 3 } }, 1, false],
    [429, { choices: [] }, 1, false],
    [503, {}, 1, false],
  ]) {
    let count = 0;
    const f = providerFixture(result, {
      pause: async () => {},
      request: async () => {
        count++;
        return Response.json({ error: { code: status }, ...extra }, { status });
      },
    });
    const reply = await f.invoke();
    assert.equal(count, attempts);
    assert.equal(reply.error_code, confirmed ? 'generation_failed' : 'generation_unknown');
    assert.equal(reply.diagnostic.code, 'generation_provider_rejected');
    assert.equal(reply.rejection_confirmed, confirmed ? true : undefined);
  }
});

test('transport and SDK failures keep bounded classifications without raw messages or retries', async () => {
  for (const code of [
    'provider_rejected',
    'network_error',
    'dns_failed',
    'timeout',
    'blocked_target',
    'redirect_blocked',
    'response_too_large',
    'invalid_response',
  ]) {
    let calls = 0;
    const f = providerFixture(result, {
      request: async () => {
        calls++;
        const cause = new AiProbeError(code);
        cause.message = `${apiKey} private source https://secret.example`;
        throw new Error('raw SDK wrapper', { cause });
      },
    });
    const value = await f.invoke();
    assert.equal(value.diagnostic.code, `generation_${code}`);
    assert.equal(value.error_code, 'generation_unknown');
    assert.equal(calls, 1);
    assert.doesNotMatch(
      JSON.stringify(value),
      /synthetic-generation-key|private source|secret\.example|raw SDK wrapper/,
    );
  }
  const f = providerFixture(result, {
    request: async () => {
      throw new Error(apiKey);
    },
  });
  assert.equal((await f.invoke()).diagnostic.code, 'generation_sdk_error');
});

test('excess provider drafts retain the first five valid distinct titles without a second call', async () => {
  const draft = (number) => ({
    ...candidate,
    title: `示例处理器发布第${number}项研究成果`,
    summary: '研究人员介绍了新处理器。',
    date_basis: 'source_published',
    signal_type: 'research',
    topic_ids: [],
    resources: [],
    persons: [],
  });
  const provider = providerFixture({
    candidates: [
      {
        ...draft(1),
        claims: [{ text: '虚构', evidence: [{ fragment_id: 'fragment-1', quote: 'fabricated' }] }],
      },
      draft(1),
      { ...draft(1), title: '  示例处理器发布第１项研究成果 ' },
      { ...draft(2), title: 'Unsupported English-only headline' },
      { ...draft(2), topic_ids: ['unknown-topic'] },
      ...[2, 3, 4, 5, 6].map(draft),
    ],
    reason: 'private analysis',
  });
  const value = await provider.invoke({ topics: [], outputContract: GENERATION_CHINESE_CONTRACT });
  assert.equal(value.success, true);
  assert.equal(provider.calls.length, 1);
  assert.equal(value.input_tokens, 200);
  assert.equal(value.output_tokens, 100);
  assert.deepEqual(
    value.output.candidates.map((row) => row.title),
    [1, 2, 3, 4, 5].map((n) => draft(n).title),
  );
  assert.deepEqual(
    value.output.candidates.map((row) => row.index),
    [0, 1, 2, 3, 4],
  );
  assert.deepEqual(value.output.rejected, []);
  assert.doesNotMatch(JSON.stringify(value), /private analysis|fabricated|unknown-topic/);
});

test('oversupply preserves bounded rejection diagnostics and still fails when all candidates are invalid', async () => {
  for (const valid of [false, true]) {
    const candidates = Array(20).fill({ ...candidate, claims: [] });
    if (valid) candidates.splice(18, 2, candidate, candidate);
    const f = providerFixture({ ...result, candidates });
    const value = await f.invoke();
    assert.equal(value.success, valid);
    assert.equal(f.calls.length, 1);
    assert.equal(value.diagnostic.code, valid ? null : 'generation_invalid_output');
    assert.deepEqual(
      value.output.candidates.map((row) => row.index),
      valid ? [0] : [],
    );
    assert.deepEqual(
      value.output.rejected.map((row) => row.index),
      valid ? [1, 2, 3, 4] : [0, 1, 2, 3, 4],
    );
    assert.ok(value.output.rejected.every(({ errors }) => errors[0].field === 'claims'));
  }
});

test('guard the full provider response before selecting the first five drafts', async () => {
  const f = providerFixture({
    ...result,
    candidates: [...Array(5).fill(candidate), { ...candidate, summary: apiKey }],
  });
  const value = await f.invoke();
  assert.equal(value.success, false);
  assert.equal(f.calls.length, 1);
  assert.equal(value.diagnostic.code, 'generation_output_rejected');
  assert.equal(value.output, undefined);
  assert.equal(JSON.stringify(value).includes(apiKey), false);
});

test('invalid candidate structure and evidence have a separate output classification', async () => {
  for (const bad of [
    { not_candidates: apiKey },
    { ...result, candidates: [{ ...candidate, title: '中'.repeat(81) }] },
    { ...result, candidates: [{ ...candidate, summary: '中'.repeat(501) }] },
    {
      ...result,
      candidates: [
        {
          ...candidate,
          claims: [
            { text: 'x', evidence: [{ fragment_id: 'fragment-1', quote: 'invented quote' }] },
          ],
        },
      ],
    },
  ]) {
    const value = await providerFixture(bad).invoke();
    assert.equal(value.success, false);
    assert.equal(
      value.diagnostic.code,
      !Array.isArray(bad.candidates) ? 'generation_invalid_envelope' : 'generation_invalid_output',
    );
    if (Array.isArray(bad.candidates)) {
      assert.equal(value.output.candidates.length, 0);
      assert.equal(value.output.rejected.length, 1);
    } else assert.equal(value.output, undefined);
    assert.equal(value.input_tokens, 200);
    assert.equal(value.output_tokens, 100);
    assert.equal(JSON.stringify(value).includes(apiKey), false);
  }
});
test('envelope failures keep bounded actionable codes without raw output, automatic repairs or retries', async () => {
  const cases = [
    [{ [apiKey]: 'private source', candidates: [] }, 'generation_invalid_envelope'],
    [[], 'generation_invalid_envelope'],
    [null, 'generation_invalid_envelope'],
    [{ ...result, candidates: apiKey }, 'generation_invalid_candidates'],
    [
      { ...result, candidates: Array.from({ length: 21 }, () => candidate) },
      'generation_too_many_candidates',
    ],
    [{ ...result, reason: null }, 'generation_invalid_reason'],
    [{ ...result, reason: '' }, 'generation_invalid_reason'],
    [{ ...result, reason: 'x'.repeat(1001) }, 'generation_invalid_reason'],
    [{ ...result, reason: String.fromCharCode(0) }, 'generation_invalid_reason'],
    [
      { ...result, candidates: [{ ...candidate, summary: 'x'.repeat(400000) }] },
      'generation_output_too_large',
    ],
  ];
  for (const [bad, code] of cases) {
    const provider = providerFixture(bad);
    const value = await provider.invoke();
    assert.equal(value.success, false);
    assert.equal(value.error_code, 'generation_failed');
    assert.equal(value.diagnostic.code, code);
    assert.equal(value.output, undefined);
    assert.equal(value.input_tokens, 200);
    assert.equal(value.output_tokens, 100);
    assert.equal(provider.calls.length, 1);
    assert.doesNotMatch(JSON.stringify(value), /synthetic-generation-key|private source|xxxx/);
  }
});

test('JSON parse failure persists the fixed diagnosis and API cost through completion and readback', async () => {
  let calls = 0;
  const provider = providerFixture(undefined, {
    request: async (args) => {
      if (args.url.pathname.endsWith('/models'))
        return Response.json({
          data: [
            {
              id: stage.model_id,
              supported_parameters: ['max_tokens', 'response_format', 'structured_outputs'],
            },
          ],
        });
      calls++;
      return Response.json({
        choices: [
          {
            message: { role: 'assistant', content: `<think>${apiKey}</think>{` },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 200, completion_tokens: 100, cost: 0.001234 },
      });
    },
  });
  const logs = [];
  const f = coreFixture({
    invoke: () =>
      provider.invoke({
        connection: { ...connection, base_url: 'https://openrouter.ai/api/v1' },
        allowedHosts: ['openrouter.ai'],
      }),
    report: (entry) => logs.push(entry),
  });
  const value = await f.execute('admin', { action: 'run', id: f.run().id });
  assert.equal(value.status, 'failed');
  assert.equal(value.error_code, 'generation_invalid_json');
  assert.equal(value.result, undefined);
  assert.equal(f.finishes.length, 1);
  assert.equal(f.finishes[0].chargedMicrousd, 1234);
  assert.equal(f.finishes[0].providerCostMicrousd, 1234);
  assert.ok(
    logs.some((entry) => entry.phase === 'provider' && entry.code === 'generation_invalid_json'),
  );
  assert.equal(calls, 1);
  const saved = await f.execute('admin', { action: 'detail', id: f.run().id });
  assert.equal(saved.error_code, 'generation_invalid_json');
  assert.equal(calls, 1);
  assert.doesNotMatch(
    JSON.stringify({ saved, finishes: f.finishes, logs }),
    /synthetic-generation-key|<think>|choices|content/,
  );
});
test('malformed provider response envelopes are not mistaken for model JSON or candidate fields', async () => {
  for (const response of [
    { choices: 'not-an-array', secret: apiKey },
    { choices: [{ message: { role: 'assistant', content: 42 } }] },
  ]) {
    let calls = 0;
    const f = providerFixture(undefined, {
      request: async () => {
        calls++;
        return Response.json(response);
      },
    });
    const value = await f.invoke();
    assert.equal(value.success, false);
    assert.equal(value.diagnostic.code, 'generation_invalid_response');
    assert.equal(value.error_code, 'generation_unknown');
    assert.equal(value.output, undefined);
    assert.equal(calls, 1);
    assert.doesNotMatch(JSON.stringify(value), /synthetic-generation-key|not-an-array|secret/);
  }
});
test('legal large sources and maximum extraction prompts fit the bounded SDK request after JSON escaping', async () => {
  for (const [text, prompt] of [
    ['x'.repeat(19000), 'p'.repeat(16000)],
    ['"\\'.repeat(4750), '"\\'.repeat(8000)],
    ['中'.repeat(6500), '中'.repeat(16000)],
    ['x'.repeat(19000), '\ud800'.repeat(16000)],
  ]) {
    const largeSource = buildGenerationSource(
      parseImportOutput({
        fragments: [1, 2].map((paragraph) => ({ text, locator: { paragraph } })),
      }),
    );
    const sourceBytes = Buffer.byteLength(JSON.stringify(largeSource));
    assert.ok(sourceBytes > 32768 && sourceBytes <= 48000);
    const f = providerFixture({ candidates: [], reason: 'No supported event.' });
    const value = await f.invoke({ source: largeSource, stage: { ...stage, prompt } });
    assert.equal(value.success, true);
    assert.equal(f.calls.length, 1);
    const wireBytes = Buffer.byteLength(f.calls[0].body);
    assert.ok(wireBytes > 32768 && wireBytes <= 256 * 1024);
  }
});
test('fabricated quotes, injected status, and credential echo cannot become saved candidates', async () => {
  for (const mutation of [
    {
      ...candidate,
      claims: [
        { text: 'claim', evidence: [{ fragment_id: 'fragment-1', quote: 'not in original' }] },
      ],
    },
    { ...candidate, verified: true },
    { ...candidate, title: apiKey },
  ]) {
    const f = providerFixture({ ...result, candidates: [mutation] });
    const value = await f.invoke();
    assert.equal(value.success, false, JSON.stringify({ mutation, value }));
    if (mutation.title === apiKey) assert.equal(value.output, undefined);
    else {
      assert.equal(value.output.candidates.length, 0);
      assert.equal(value.output.rejected.length, 1);
    }
    assert.equal(f.calls.length, 1);
    assert.equal(JSON.stringify(value).includes(apiKey), false);
  }
});
function coreFixture(overrides = {}) {
  let run = {
    id: randomUUID(),
    owner_id: 'admin',
    batch_id: randomUUID(),
    item_id: randomUUID(),
    profile_id: profile.id,
    profile_revision: 1,
    source_fence: 1,
    source_hash: signalGenerationSourceHash(source),
    snapshot: { source, profile, connection },
    status: 'pending',
    lease_token: randomUUID(),
    lease_until: new Date(Date.now() + 420000),
    reserved_microusd: '2000',
    charged_microusd: '2000',
    result: null,
    created_at: '2026-01-01',
    error_code: null,
  };
  let calls = 0;
  const finishes = [];
  const deps = {
    topics: async () => [],
    source: async () => ({ fence: 1, output }),
    access: async (_id, _revision, credentials) =>
      structuredClone({ profile, connection, ...(credentials ? { apiKey } : {}) }),
    create: async (_owner, args) => {
      run = { ...run, ...args };
      return run;
    },
    get: async () => run,
    claim: async () => {
      const claimed = run.status === 'pending';
      if (claimed) run.status = 'running';
      return { claimed, run: structuredClone(run) };
    },
    finish: async (_owner, args) => {
      finishes.push(args);
      run.status = args.outcome;
      run.result = args.result;
      run.error_code = args.errorCode ?? null;
      return run;
    },
    cancel: async () => {
      run.status = 'cancelled';
      return run;
    },
    invoke: async () => {
      calls++;
      return {
        success: true,
        output: { classification: 'private', candidates: [], reason: 'none' },
        input_tokens: 2,
        output_tokens: 1,
      };
    },
    allowedHosts: ['api.provider.example.com'],
    ...overrides,
  };
  return {
    execute: createGenerationExecutor(deps),
    deps,
    run: () => run,
    calls: () => calls,
    finishes,
  };
}
test('automatic publication requires explicit per-request consent and is not inferred for old clients', async () => {
  for (const consent of [undefined, false, true]) {
    let saved;
    const f = coreFixture({
      create: async (_owner, args) => {
        saved = args;
        return { ...f.run(), ...args };
      },
    });
    await f.execute('admin', {
      action: 'create',
      id: f.run().id,
      batchId: f.run().batch_id,
      itemId: f.run().item_id,
      profileId: profile.id,
      profileRevision: 1,
      consent: true,
      ...(consent === undefined ? {} : { automaticPublicationConsent: consent }),
    });
    assert.equal(saved.automaticPublicationConsent, consent === true ? true : undefined);
    assert.equal(f.calls(), 0);
  }
  const f = coreFixture();
  await assert.rejects(
    f.execute('admin', {
      action: 'create',
      id: f.run().id,
      batchId: f.run().batch_id,
      itemId: f.run().item_id,
      profileId: profile.id,
      profileRevision: 1,
      consent: true,
      automaticPublicationConsent: 'true',
    }),
    { code: 'invalid_request' },
  );
});

test('creation pins enabled topics without AI; execution uses that snapshot despite later catalog changes', async () => {
  let catalogReads = 0;
  const provider = providerFixture({
    ...result,
    candidates: [
      {
        ...candidate,
        title: 'Alice 发布新处理器',
        summary: 'Alice 发布了一款新处理器，具体性能仍需进一步核验。',
        date_basis: 'source_published',
        topic_ids: ['semiconductors'],
        signal_type: 'product',
        resources: [
          {
            type: 'person',
            name: 'Alice',
            introduction: null,
            event_role: 'presenter',
            evidence: candidate.persons[0].evidence,
          },
        ],
      },
    ],
  });
  const f = coreFixture({
    topics: async () => {
      catalogReads++;
      if (catalogReads > 1) throw new Error('catalog is no longer available');
      return topicCatalog;
    },
    invoke: (input) => provider.invoke(input),
  });
  const id = f.run().id;
  await f.execute('admin', {
    action: 'create',
    id,
    batchId: f.run().batch_id,
    itemId: f.run().item_id,
    profileId: profile.id,
    profileRevision: profile.revision,
    consent: true,
  });
  assert.deepEqual(f.run().snapshot.topics, topicCatalog);
  assert.equal(f.run().snapshot.output_contract, GENERATION_CHINESE_CONTRACT);
  assert.equal(provider.calls.length, 0);
  const createdInput = generationInput(
    source,
    stage.prompt,
    topicCatalog,
    GENERATION_CHINESE_CONTRACT,
  );
  assert.ok(f.run().reserveMicrousd >= createdInput.inputTokens);
  const dto = await f.execute('admin', { action: 'run', id });
  assert.equal(dto.status, 'completed');
  assert.deepEqual(f.finishes[0].result.candidates[0].topic_ids, ['semiconductors']);
  assert.equal(f.finishes[0].result.candidates[0].signal_type, 'product');
  assert.equal(f.finishes[0].result.candidates[0].date_basis, 'source_published');
  assert.deepEqual(f.finishes[0].result.candidates[0].resources, [
    {
      type: 'person',
      name: 'Alice',
      introduction: null,
      event_role: 'presenter',
      evidence: candidate.persons[0].evidence,
    },
  ]);
  assert.equal(provider.calls.length, 1);
  assert.equal(catalogReads, 1);
});

test('unavailable topic catalog blocks creation before credentials, reservation or generation', async () => {
  let created = false;
  const f = coreFixture({
    topics: async () => {
      throw new Error('catalog unavailable');
    },
    create: async () => {
      created = true;
    },
    access: async (_id, _revision, credentials) => {
      assert.notEqual(credentials, true);
      return { profile, connection };
    },
  });
  await assert.rejects(
    f.execute('admin', {
      action: 'create',
      id: f.run().id,
      batchId: f.run().batch_id,
      itemId: f.run().item_id,
      profileId: profile.id,
      profileRevision: profile.revision,
      consent: true,
    }),
    /catalog unavailable/,
  );
  assert.equal(created, false);
  assert.equal(f.calls(), 0);
});
test('mixed output saves valid siblings; all-rejected output saves private diagnostics with failed status and usage', async () => {
  for (const mixed of [true, false]) {
    const bad = {
      ...candidate,
      title: 'x'.repeat(81),
      event_date_evidence: [{ fragment_id: 'fragment-1', quote: 'invented date quote' }],
    };
    const provider = providerFixture({
      candidates: mixed ? [bad, candidate] : [bad],
      reason: 'synthetic',
    });
    const f = coreFixture({ invoke: () => provider.invoke() });
    const dto = await f.execute('admin', { action: 'run', id: f.run().id });
    assert.equal(dto.status, mixed ? 'completed' : 'failed');
    assert.equal(dto.error_code, mixed ? null : 'generation_invalid_output');
    assert.equal(dto.result.candidates.length, mixed ? 1 : 0);
    assert.equal(dto.result.rejected[0].errors.length, 2);
    assert.deepEqual(dto.result.usage, { input_tokens: 200, output_tokens: 100 });
    assert.equal(f.finishes.length, 1);
    assert.equal(provider.calls.length, 1);
    assert.ok(f.finishes[0].chargedMicrousd > 0);
  }
});
test('unknown-date auxiliary quotes retain a private candidate in one paid call with usage intact', async () => {
  const value = { ...candidate, event_date_evidence: candidate.claims[0].evidence };
  const provider = providerFixture({ candidates: [value], reason: 'synthetic' });
  const f = coreFixture({ invoke: () => provider.invoke() });
  const dto = await f.execute('admin', { action: 'run', id: f.run().id });
  assert.equal(dto.status, 'completed');
  assert.equal(dto.error_code, null);
  assert.equal(dto.result.candidates.length, 1);
  const saved = dto.result.candidates[0];
  assert.equal(saved.event_date, null);
  assert.deepEqual(saved.event_date_evidence, value.event_date_evidence);
  assert.ok(saved.issues.includes('needs_event_time'));
  assert.equal(saved.classification, 'private');
  assert.equal(saved.status, 'needs_review');
  assert.deepEqual(dto.result.rejected, []);
  assert.deepEqual(dto.result.usage, { input_tokens: 200, output_tokens: 100 });
  assert.equal(provider.calls.length, 1);
  assert.equal(f.finishes.length, 1);
  assert.ok(f.finishes[0].chargedMicrousd > 0);
});
test('missing date, person and claim evidence fails once and preserves provider usage and cost', async () => {
  const unsupported = {
    ...datedCandidate,
    event_date_evidence: [],
    persons: datedCandidate.persons.map((person) => ({ ...person, evidence: [] })),
    claims: datedCandidate.claims.map((claim) => ({ ...claim, evidence: [] })),
  };
  for (const cost of [0, 0.000676]) {
    let generationCalls = 0;
    const provider = providerFixture(undefined, {
      request: async (args) => {
        if (args.url.pathname.endsWith('/models'))
          return Response.json({
            data: [
              {
                id: stage.model_id,
                supported_parameters: ['max_tokens', 'response_format', 'structured_outputs'],
              },
            ],
          });
        generationCalls++;
        return Response.json({
          id: 'synthetic-missing-evidence',
          model: stage.model_id,
          choices: [
            {
              message: {
                role: 'assistant',
                content: JSON.stringify({ candidates: [unsupported], reason: 'Synthetic only.' }),
              },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 200, completion_tokens: 100, total_tokens: 300, cost },
        });
      },
    });
    const f = coreFixture({
      invoke: () =>
        provider.invoke({
          source: datedSource,
          connection: { ...connection, base_url: 'https://openrouter.ai/api/v1' },
          allowedHosts: ['openrouter.ai'],
        }),
    });
    const dto = await f.execute('admin', { action: 'run', id: f.run().id });
    assert.equal(dto.status, 'failed');
    assert.equal(dto.error_code, 'generation_invalid_output');
    assert.deepEqual(dto.result.candidates, []);
    assert.equal(dto.result.rejected.length, 1);
    assert.deepEqual(
      dto.result.rejected[0].errors.map(({ path, reason }) => ({ path, reason })),
      ['event_date_evidence', 'persons[0].evidence', 'claims[0].evidence'].map((path) => ({
        path,
        reason: 'missing_evidence',
      })),
    );
    assert.deepEqual(dto.result.usage, { input_tokens: 200, output_tokens: 100 });
    assert.equal(generationCalls, 1, 'invalid evidence must not trigger a paid repair call');
    assert.equal(f.finishes.length, 1);
    assert.equal(f.finishes[0].providerCostMicrousd, Math.round(cost * 1000000));
    assert.equal(f.finishes[0].chargedMicrousd, Math.round(cost * 1000000));
  }
});
test('progress gates admission but advisory updates cannot discard a paid valid result', async () => {
  const phases = [];
  const f = coreFixture({
    progress: async (_owner, _id, _token, phase) => {
      phases.push(phase);
      if (phase !== 'generating') throw new Error('progress unavailable');
    },
  });
  const dto = await f.execute('admin', { action: 'run', id: f.run().id });
  assert.equal(dto.status, 'completed');
  assert.equal(f.calls(), 1);
  assert.equal(f.finishes.length, 1);
  assert.deepEqual(phases, ['generating', 'validating', 'saving']);
  const blocked = coreFixture({
    progress: async () => {
      throw new Error('stale_attempt');
    },
  });
  assert.equal(
    (await blocked.execute('admin', { action: 'run', id: blocked.run().id })).status,
    'failed',
  );
  assert.equal(blocked.calls(), 0);
});
test('explicit retry pins a predecessor during creation without fetching credentials or invoking AI', async () => {
  const retryOf = randomUUID();
  let created;
  const f = coreFixture({
    access: async (_id, _revision, credentials) => {
      assert.notEqual(credentials, true);
      return { profile, connection };
    },
    create: async (_owner, args) => {
      created = args;
      return {
        ...f.run(),
        id: args.request.id,
        generation_version: `private-candidate-v1/retry/${args.retryOf}`,
      };
    },
  });
  const request = {
    action: 'create',
    id: randomUUID(),
    batchId: randomUUID(),
    itemId: randomUUID(),
    profileId: profile.id,
    profileRevision: profile.revision,
    consent: true,
    retryOf,
  };
  const dto = await f.execute('admin', request);
  assert.equal(created.retryOf, retryOf);
  assert.equal(dto.retry_of, retryOf);
  assert.equal(f.calls(), 0);
  for (const invalid of [null, true, 'arbitrary']) {
    await assert.rejects(f.execute('admin', { ...request, retryOf: invalid }));
  }
  await assert.rejects(f.execute('admin', { ...request, consent: false }));
});
test('committed admission precedes one model call, replay and detail never regenerate', async () => {
  const f = coreFixture(),
    id = f.run().id;
  const receipt = await f.execute('admin', { action: 'run', id });
  assert.equal(receipt.status, 'completed');
  assert.equal(f.calls(), 1);
  await f.execute('admin', { action: 'run', id });
  await f.execute('admin', { action: 'detail', id });
  assert.equal(f.calls(), 1);
  const dto = generationDto(f.run());
  assert.equal(dto.automatic_publication, false);
  assert.equal(
    generationDto({
      ...f.run(),
      snapshot: {
        ...f.run().snapshot,
        publication: { mode: 'automatic', policy: 'auto-publication-v1', sourceUrls: [] },
      },
    }).automatic_publication,
    true,
  );
  assert.equal(
    generationDto({ ...f.run(), automatic_publication: true }).automatic_publication,
    true,
  );
  for (const key of ['owner_id', 'snapshot', 'lease_token', 'source_hash'])
    assert.equal(key in dto, false);
});
test('readiness warnings may age or clear before and after generation without changing task identity', async () => {
  for (const savedReadiness of [
    undefined,
    { ready: true, reasons: [] },
    { ready: true, reasons: [], warnings: [] },
    { ready: true, reasons: [], warnings: ['extract:connection_test_old'] },
  ]) {
    let checks = 0;
    const f = coreFixture({
      access: async (_id, _revision, credentials) => {
        checks++;
        return structuredClone({
          profile: {
            ...profile,
            readiness: {
              ready: true,
              reasons: [],
              warnings: checks === 1 ? ['extract:structured_output_test_old'] : [],
            },
          },
          connection,
          ...(credentials ? { apiKey } : {}),
        });
      },
    });
    const savedProfile = structuredClone(profile);
    if (savedReadiness) savedProfile.readiness = savedReadiness;
    else delete savedProfile.readiness;
    f.run().snapshot = { source, profile: savedProfile, connection };
    const before = structuredClone(f.run().snapshot);
    const dto = await f.execute('admin', { action: 'run', id: f.run().id });
    assert.equal(dto.status, 'completed');
    assert.equal(f.calls(), 1);
    assert.equal(checks, 2);
    assert.deepEqual(f.run().snapshot, before);
  }
});
test('stable profile/connection changes and revoked readiness still stop or reject generation', async () => {
  for (const phase of ['preflight', 'postflight']) {
    for (const mutate of [
      (access) => {
        access.profile.stages.extract.model_id = 'different-model';
      },
      (access) => {
        access.profile.stages.extract.prompt = 'different prompt';
      },
      (access) => {
        access.profile.stages.extract.max_output_tokens += 1;
      },
      (access) => {
        access.connection.revision += 1;
      },
      () => {
        throw new Error('profile_not_ready');
      },
    ]) {
      let checks = 0;
      const f = coreFixture({
        access: async (_id, _revision, credentials) => {
          const access = structuredClone({
            profile,
            connection,
            ...(credentials ? { apiKey } : {}),
          });
          checks++;
          if (checks === (phase === 'preflight' ? 1 : 2)) mutate(access);
          return access;
        },
      });
      const dto = await f.execute('admin', { action: 'run', id: f.run().id });
      assert.notEqual(dto.status, 'completed');
      assert.equal(f.calls(), phase === 'preflight' ? 0 : 1);
      assert.equal(f.finishes.length, 1);
      assert.equal(f.finishes[0].result, undefined);
      assert.equal(f.finishes[0].providerNotInvoked, phase === 'preflight' ? true : undefined);
    }
  }
});
test('preflight source or progress failures settle as no-call without pretending to have an API bill', async () => {
  for (const dependency of ['source', 'progress']) {
    const f = coreFixture({
      [dependency]: async () => {
        throw new Error('synthetic dependency unavailable');
      },
    });
    const value = await f.execute('admin', { action: 'run', id: f.run().id });
    assert.equal(value.status, 'failed');
    assert.equal(f.calls(), 0);
    assert.equal(f.finishes.length, 1);
    assert.equal(f.finishes[0].errorCode, 'preflight_failed');
    assert.equal(f.finishes[0].providerNotInvoked, true);
    assert.equal(f.finishes[0].providerCostMicrousd, undefined);
  }
});
test('only an explicit non-billable rejection without usage or output can free the reservation', async () => {
  const refusal = {
    success: false,
    error_code: 'generation_failed',
    diagnostic: { code: 'generation_provider_rejected' },
    rejection_confirmed: true,
    input_tokens: null,
    output_tokens: null,
    provider_cost_microusd: null,
  };
  let sourceReads = 0;
  const rejected = coreFixture({
    source: async () => {
      if (++sourceReads > 1) throw new Error('source_unavailable');
      return { fence: 1, output };
    },
    invoke: async () => refusal,
  });
  await rejected.execute('admin', { action: 'run', id: rejected.run().id });
  assert.equal(sourceReads, 1);
  assert.equal(rejected.finishes[0].providerRejected, true);
  for (const change of [
    {},
    { rejection_confirmed: undefined },
    { rejection_confirmed: 'true' },
    { success: true },
    { error_code: 'generation_unknown' },
    { diagnostic: { code: 'generation_timeout' } },
    { output: { candidates: [] } },
    { input_tokens: 1 },
    { output_tokens: 1 },
    { input_tokens: 0, output_tokens: 0 },
    { provider_cost_microusd: -1 },
    { provider_cost_microusd: 0 },
    { provider_cost_microusd: 123 },
  ]) {
    const f = coreFixture({ invoke: async () => ({ ...refusal, ...change }) });
    await f.execute('admin', { action: 'run', id: f.run().id });
    assert.equal(f.finishes.length, 1);
    const [receipt] = f.finishes;
    assert.equal(receipt.providerRejected, Object.keys(change).length ? undefined : true);
    assert.equal(receipt.providerNotInvoked, undefined);
    const cost = change.provider_cost_microusd;
    assert.equal(receipt.providerCostMicrousd, cost >= 0 ? cost : undefined);
    if (cost >= 0) assert.equal(receipt.chargedMicrousd, cost);
  }
});
test('missing or contradictory catalog failure evidence cannot waive model charges', async () => {
  for (const change of [
    { catalog_failed: undefined },
    { catalog_failed: 'true' },
    { rejection_confirmed: true },
    { diagnostic: { code: 'generation_invalid_output' } },
    { error_code: 'generation_unknown' },
    { output: { candidates: [] } },
    { input_tokens: 1 },
    { output_tokens: 1 },
    { provider_cost_microusd: 123 },
  ]) {
    const f = coreFixture({
      invoke: async () => ({
        success: false,
        error_code: 'generation_failed',
        diagnostic: { code: 'generation_provider_rejected' },
        catalog_failed: true,
        input_tokens: null,
        output_tokens: null,
        ...change,
      }),
    });
    await f.execute('admin', { action: 'run', id: f.run().id });
    assert.equal(f.finishes[0].providerNotInvoked, undefined);
    assert.equal(f.finishes[0].providerRejected, undefined);
    assert.equal(f.finishes[0].providerCostMicrousd, change.provider_cost_microusd);
  }
});
test('an uncertain provider invocation never carries no-call settlement evidence', async () => {
  let calls = 0;
  const f = coreFixture({
    invoke: async () => {
      calls++;
      throw new Error('lost response');
    },
  });
  const value = await f.execute('admin', { action: 'run', id: f.run().id });
  assert.equal(value.status, 'failed'); // UI hides the internal unknown state.
  assert.equal(calls, 1);
  assert.equal(f.finishes[0].outcome, 'unknown');
  assert.equal(f.finishes[0].providerNotInvoked, undefined);
  assert.equal(f.finishes[0].providerRejected, undefined);
});
test('duplicate eligibility only controls creation and cannot discard an in-flight result', async () => {
  let duplicate = false;
  const f = coreFixture({
    source: async (_owner, _batch, _item, options) => {
      if (duplicate && options?.requireCanonical)
        throw Object.assign(new Error('duplicate'), { code: 'duplicate_source' });
      return { fence: 1, output };
    },
  });
  const create = {
    action: 'create',
    id: randomUUID(),
    batchId: f.run().batch_id,
    itemId: f.run().item_id,
    profileId: profile.id,
    profileRevision: 1,
    consent: true,
  };
  await f.execute('admin', create);
  const invoke = f.deps.invoke;
  f.deps.invoke = async (...args) => {
    duplicate = true;
    return invoke(...args);
  };
  const completed = await f.execute('admin', { action: 'run', id: f.run().id });
  assert.equal(completed.status, 'completed');
  assert.equal(f.calls(), 1);
  assert.equal(completed.result.classification, 'private');
  await assert.rejects(f.execute('admin', { ...create, id: randomUUID() }), {
    code: 'duplicate_source',
  });
  assert.equal(f.calls(), 1);
});
test('unknown reservation commit, changed source, revoked profile and cancellation block external calls', async () => {
  for (const overrides of [
    {
      claim: async () => {
        throw new Error('commit_unknown');
      },
    },
    { source: async () => ({ fence: 2, output }) },
    {
      access: async () => {
        throw new Error('profile_not_ready');
      },
    },
  ]) {
    const f = coreFixture(overrides);
    await f.execute('admin', { action: 'run', id: f.run().id }).catch(() => {});
    assert.equal(f.calls(), 0);
  }
  const f = coreFixture();
  await f.execute('admin', { action: 'cancel', id: f.run().id });
  await f.execute('admin', { action: 'run', id: f.run().id });
  assert.equal(f.calls(), 0);
});
test('request cannot supply source text, owner, snapshot or skip affirmative consent', async () => {
  const f = coreFixture();
  const body = {
    action: 'create',
    id: randomUUID(),
    batchId: randomUUID(),
    itemId: randomUUID(),
    profileId: profile.id,
    profileRevision: 1,
    consent: true,
  };
  for (const extra of [
    { source: 'injected' },
    { owner: 'other' },
    { snapshot: {} },
    { consent: false },
  ]) {
    await assert.rejects(f.execute('admin', { ...body, ...extra }));
  }
  const created = await f.execute('admin', body);
  assert.equal(created.status, 'pending');
  assert.equal(f.calls(), 0);
});
test('unknown completion commit never retries provider or submits contradictory completion', async () => {
  let finishes = 0;
  const f = coreFixture({
    finish: async () => {
      finishes++;
      throw new Error('commit_unknown');
    },
  });
  await assert.rejects(f.execute('admin', { action: 'run', id: f.run().id }));
  assert.equal(f.calls(), 1);
  assert.equal(finishes, 1);
});

test('unknown outcomes are failed tasks while accounting and replay protection remain intact', async () => {
  const events = [];
  let calls = 0;
  const f = coreFixture({
    report: (event) => events.push(event),
    invoke: async () => {
      calls++;
      return {
        success: false,
        input_tokens: null,
        output_tokens: null,
        error_code: 'generation_unknown',
        diagnostic: { code: 'generation_timeout', elapsed_ms: 285000, timeout_ms: 285000 },
      };
    },
  });
  const id = f.run().id;
  const displayed = await f.execute('admin', { action: 'run', id });
  assert.equal(displayed.status, 'failed');
  assert.equal(displayed.error_code, 'generation_timeout');
  await f.execute('admin', { action: 'run', id });
  assert.equal(calls, 1);
  assert.equal(f.finishes.length, 1);
  assert.equal(f.finishes[0].outcome, 'unknown');
  assert.equal(f.finishes[0].errorCode, 'generation_timeout');
  assert.equal(f.finishes[0].chargedMicrousd, undefined);
  assert.deepEqual(
    events.map(({ phase }) => phase),
    ['provider', 'completion'],
  );
  assert.deepEqual(
    Object.keys(events[0]).sort(),
    ['event', 'run_id', 'phase', 'outcome', 'code', 'elapsed_ms', 'timeout_ms'].sort(),
  );
  assert.equal(events[0].run_id, id);
  assert.equal(events[0].code, 'generation_timeout');
  assert.doesNotMatch(
    JSON.stringify(events),
    /synthetic-generation-key|Alice|api\.provider|snapshot|lease_token/,
  );
});

test('legacy unknown tasks expose failed status and deletion only after their execution lease ends', () => {
  const run = {
    ...coreFixture().run(),
    status: 'unknown',
    error_code: 'generation_unknown',
    lease_until: new Date(Date.now() + 60000),
    reserved_microusd: '203730',
    charged_microusd: '203730',
  };
  assert.equal(generationDto(run).status, 'failed');
  assert.equal(generationDto(run).can_delete, false);
  assert.equal(generationDto(run).can_retry, false);
  run.lease_until = new Date(Date.now() - 60000);
  const dto = generationDto(run);
  assert.equal(dto.can_delete, true);
  assert.equal(dto.can_retry, true);
  assert.equal(dto.error_code, 'generation_unknown');
  assert.equal(dto.charged_microusd, '203730');
  assert.equal(dto.reserved_microusd, '203730');
  assert.equal('lease_until' in dto, false);
  assert.equal(run.status, 'unknown');
  assert.equal(generationDto({ ...run, status: 'running' }).can_delete, true);
  assert.equal(generationDto({ ...run, status: 'running' }).status, 'failed');
  assert.equal(generationDto({ ...run, status: 'running' }).error_code, 'outcome_unknown');
});

test('untrusted diagnostic strings and broken logging cannot change completion or expose secrets', async () => {
  const f = coreFixture({
    report: () => {
      throw new Error('logger failed');
    },
    invoke: async () => ({
      success: false,
      input_tokens: null,
      output_tokens: null,
      error_code: 'generation_unknown',
      diagnostic: { code: apiKey },
    }),
  });
  await f.execute('admin', { action: 'run', id: f.run().id });
  assert.equal(f.finishes.length, 1);
  assert.equal(f.finishes[0].errorCode, 'generation_unknown');
});

test('postflight failures and completion uncertainty are distinguishable without logging raw errors', async () => {
  const events = [];
  let checks = 0;
  const f = coreFixture({
    report: (event) => events.push(event),
    source: async () => {
      if (++checks === 2) throw new Error(apiKey);
      return { fence: 1, output };
    },
  });
  await f.execute('admin', { action: 'run', id: f.run().id });
  assert.equal(f.finishes[0].outcome, 'unknown');
  assert.equal(f.finishes[0].errorCode, 'generation_postflight_failed');
  assert.deepEqual(
    events.map(({ phase }) => phase),
    ['provider', 'postflight', 'completion'],
  );
  assert.equal(JSON.stringify(events).includes(apiKey), false);
  const uncertain = coreFixture({
    report: (event) => events.push(event),
    finish: async () => {
      throw new Error(apiKey);
    },
  });
  await assert.rejects(uncertain.execute('admin', { action: 'run', id: uncertain.run().id }));
  assert.equal(events.at(-1).code, 'completion_unconfirmed');
  assert.equal(uncertain.calls(), 1);
  assert.equal(JSON.stringify(events).includes(apiKey), false);
});
test('generation API denies anonymous, cross-site, host spoofing and client source before dispatch', async () => {
  let called = 0;
  const deps = {
    session: async () => ({ user: { id: 'trusted-admin' } }),
    origin: () => 'https://hzense.com',
    dashboard: async () => {
      called++;
      return {};
    },
    execute: async (owner) => {
      assert.equal(owner, 'trusted-admin');
      called++;
      return {};
    },
  };
  const request = (headers = {}, body = '{}') =>
    new Request('https://hzense.com/api/admin/signal-generation', {
      method: 'POST',
      headers: {
        host: 'hzense.com',
        origin: 'https://hzense.com',
        'content-type': 'application/json',
        ...headers,
      },
      body,
    });
  assert.equal(
    (await createGenerationHandler({ ...deps, session: async () => null })(request())).status,
    401,
  );
  const handler = createGenerationHandler(deps);
  assert.equal((await handler(request({ origin: 'https://evil.example' }))).status, 403);
  assert.equal((await handler(request({ host: 'evil.example' }))).status, 403);
  assert.equal((await handler(request({ 'sec-fetch-site': 'cross-site' }))).status, 403);
  assert.equal((await handler(request({}, 'x'.repeat(4097)))).status, 400);
  assert.equal(called, 0);
  const good = await handler(request());
  assert.equal(good.status, 200);
  assert.match(good.headers.get('cache-control'), /no-store/);
  assert.equal(called, 1);
});
test('unpublished totals require an admin session and report failed reads separately from zero', async () => {
  const get = () =>
    new Request('https://hzense.com/api/admin/signal-generation?view=unpublished-count', {
      headers: { host: 'hzense.com' },
    });
  const deps = {
    origin: () => 'https://hzense.com',
    session: async () => ({ user: { id: 'current-owner' } }),
    unpublishedCount: async (owner) => {
      assert.equal(owner, 'current-owner');
      return { total: 0, expired: 7, privateDetail: 'never exposed' };
    },
    dashboard: assert.fail,
    execute: assert.fail,
  };
  const ok = await createGenerationHandler(deps)(get());
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { total: 0, expired: 7 });
  assert.equal(
    (await createGenerationHandler({ ...deps, session: async () => null })(get())).status,
    401,
  );
  const failed = await createGenerationHandler({
    ...deps,
    unpublishedCount: async () => {
      throw Error('private diagnostic');
    },
  })(get());
  assert.equal(failed.status, 503);
  assert.deepEqual(await failed.json(), { error: 'unavailable' });
});

test('run returns 202 after dispatch only and read-only progress never executes a task', async () => {
  const id = randomUUID();
  let dispatched = 0,
    read = 0;
  const handler = createGenerationHandler({
    session: async () => ({ user: { id: 'owner' } }),
    origin: () => 'https://hzense.com',
    execute: async () => {
      throw new Error('must not execute synchronously');
    },
    dashboard: async () => ({}),
    enqueue: async (owner, target) => {
      assert.equal(owner, 'owner');
      assert.equal(target, id);
      dispatched++;
      return { id, status: 'pending', progress_phase: 'queued' };
    },
    detail: async (owner, target) => {
      assert.equal(owner, 'owner');
      assert.equal(target, id);
      read++;
      return { id, status: 'running', progress_phase: 'generating' };
    },
  });
  const response = await handler(
    new Request('https://hzense.com/api/admin/signal-generation', {
      method: 'POST',
      headers: {
        host: 'hzense.com',
        origin: 'https://hzense.com',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ action: 'run', id }),
    }),
  );
  assert.equal(response.status, 202);
  assert.equal(dispatched, 1);
  const detail = await handler(
    new Request(`https://hzense.com/api/admin/signal-generation?id=${id}`, {
      headers: { host: 'hzense.com' },
    }),
  );
  assert.equal(detail.status, 200);
  assert.equal(read, 1);
  assert.equal(dispatched, 1);
  const bad = await handler(
    new Request(`https://hzense.com/api/admin/signal-generation?id=${id}&id=${id}`, {
      headers: { host: 'hzense.com' },
    }),
  );
  assert.equal(bad.status, 400);
  assert.equal(read, 1);
});
test('only owner-checked deleted-task errors expose a predecessor for explicit retry', async () => {
  const previousId = randomUUID();
  const trusted = new StoreError('task_deleted');
  trusted.previousId = previousId;
  for (const error of [trusted, { code: 'task_deleted', previousId }]) {
    const handler = createGenerationHandler({
      session: async () => ({ user: { id: 'admin' } }),
      origin: () => 'https://hzense.com',
      dashboard: async () => ({}),
      execute: async () => {
        throw error;
      },
    });
    const response = await handler(
      new Request('https://hzense.com/api/admin/signal-generation', {
        method: 'POST',
        headers: {
          host: 'hzense.com',
          origin: 'https://hzense.com',
          'content-type': 'application/json',
        },
        body: '{}',
      }),
    );
    assert.deepEqual(
      await response.json(),
      error === trusted
        ? { error: 'task_deleted', previous_id: previousId }
        : { error: 'unavailable' },
    );
  }
});
test('source contract failures have bounded actionable 400 responses', async () => {
  for (const [code, expected] of [
    ['generation_source_too_large', 'input_too_large'],
    ['invalid_generation_source', 'invalid_source'],
  ]) {
    const handler = createGenerationHandler({
      session: async () => ({ user: { id: 'admin' } }),
      origin: () => 'https://hzense.com',
      dashboard: async () => ({}),
      execute: async () => {
        throw new ContractError(code);
      },
    });
    const result = await handler(
      new Request('https://hzense.com/api/admin/signal-generation', {
        method: 'POST',
        headers: {
          host: 'hzense.com',
          origin: 'https://hzense.com',
          'content-type': 'application/json',
        },
        body: '{}',
      }),
    );
    assert.equal(result.status, 400);
    assert.deepEqual(await result.json(), { error: expected });
  }
});

test('resource contract generates evidence-backed resource drafts in the same single provider call', async () => {
  const resources = [
    {
      type: 'person',
      name: 'Alice',
      introduction: null,
      event_role: 'presenter',
      evidence: candidate.persons[0].evidence,
    },
  ];
  const f = providerFixture({
    ...result,
    candidates: [{ ...candidate, topic_ids: [], signal_type: 'product', resources }],
  });
  const value = await f.invoke({
    topics: topicCatalog,
    outputContract: GENERATION_RESOURCES_CONTRACT,
  });
  assert.equal(value.success, true);
  assert.deepEqual(value.output.candidates[0].resources, resources);
  assert.equal(f.calls.length, 1);
  const wire = JSON.parse(f.calls[0].body);
  assert.ok(
    wire.response_format.json_schema.schema.properties.candidates.items.required.includes(
      'resources',
    ),
  );
  assert.match(wire.messages[0].content, /与信号同一次调用生成/);
  assert.match(
    wire.messages[0].content,
    /persons\.name.*organizations.*persons\.organization.*并集/,
  );
  assert.match(wire.messages[0].content, /只能且必须精确覆盖.*禁止输出集合外的额外资源/);
  assert.match(
    wire.messages[0].content,
    /人物对应 type: person.*组织对应 type: company 或 institution/,
  );
  assert.match(
    wire.messages[0].content,
    /该资源自己的 evidence 中至少一条 quote 必须包含完整的 name 字面串/,
  );
  assert.match(wire.messages[0].content, /不擅自翻译名称、扩展缩写/);
  assert.match(wire.messages[0].content, /Ann 不能借用 Anna 的引用/);
  assert.match(wire.messages[0].content, /不推断未被原文支持的身份、负责人或关系/);
  assert.match(wire.messages[0].content, /仍须保留其他有依据的人物、组织、主张及其证据/);
  assert.match(wire.messages[0].content, /即使没有简介或详细角色也要保留对应资源/);
  assert.match(wire.messages[0].content, /空间站、实验载体或报道媒体当作执行单位/);
  assert.match(wire.messages[0].content, /组织原名和相应动作.*产品名含厂商品牌.*全称与简称/);
  const request = generationInput(
    source,
    stage.prompt,
    topicCatalog,
    GENERATION_RESOURCES_CONTRACT,
  );
  const example = JSON.parse(request.system.split('\n').find((line) => line.startsWith('{')));
  assert.doesNotThrow(() =>
    normalizeGeneratedCandidates(
      example.output,
      example.source,
      example.enabled_topics,
      GENERATION_RESOURCES_CONTRACT,
    ),
  );
  const incomplete = providerFixture({
    ...result,
    candidates: [{ ...candidate, topic_ids: [], signal_type: 'product', resources: [] }],
  });
  const retained = await incomplete.invoke({
    topics: topicCatalog,
    outputContract: GENERATION_RESOURCES_CONTRACT,
  });
  assert.equal(retained.success, true);
  assert.deepEqual(retained.output.rejected, []);
  assert.equal(retained.output.candidates[0].status, 'needs_review');
  assert.equal(retained.output.candidates[0].issues.includes('needs_resource_details'), false);
  assert.deepEqual(retained.output.candidates[0].persons, candidate.persons);
  assert.deepEqual(retained.output.candidates[0].resources, [
    { ...resources[0], event_role: null },
  ]);
  assert.equal(incomplete.calls.length, 1, 'no additional paid repair call');
});

test('provider completes only participating organizations, retaining unsupported gaps for review', async () => {
  const quote = 'Wuhan University of Technology developed a new processor.';
  const evidence = [{ fragment_id: 'fragment-1', quote }];
  const candidate = {
    title: '武汉理工大学研发新处理器',
    summary: 'Wuhan University of Technology 研发了一种新处理器。',
    date_basis: 'source_published',
    event_date: null,
    event_date_evidence: [],
    signal_type: 'research',
    topic_ids: [],
    claims: [{ text: '研究团队开发了新处理器。', evidence }],
    persons: [],
    organizations: [],
    resources: [],
  };
  const f = providerFixture({
    candidates: [candidate, { ...candidate, organizations: ['Example News'] }],
    reason: 'Two drafts.',
  });
  const value = await f.invoke({
    source: buildGenerationSource(
      parseImportOutput({
        fragments: [
          { text: quote + ' Example News reported the event.', locator: { paragraph: 1 } },
        ],
      }),
    ),
    topics: topicCatalog,
    outputContract: GENERATION_CHINESE_CONTRACT,
  });
  assert.equal(value.success, true);
  assert.equal(f.calls.length, 1);
  const [discovered, incomplete] = value.output.candidates;
  assert.deepEqual(discovered.organizations, ['Wuhan University of Technology']);
  assert.deepEqual(discovered.resources, [
    {
      name: 'Wuhan University of Technology',
      type: 'institution',
      introduction: null,
      event_role: null,
      evidence,
    },
  ]);
  assert.deepEqual(discovered.issues, [
    'needs_public_evidence',
    'needs_person_evidence',
    'needs_event_time',
  ]);
  assert.deepEqual(incomplete.resources, []);
  assert.ok(incomplete.issues.includes('needs_resource_details'));
});

test('provider completes a narrow resource quote only from its own verified source sentence', async () => {
  const generated = {
    ...candidate,
    topic_ids: [],
    signal_type: 'product',
    resources: [
      {
        type: 'person',
        name: 'Alice',
        introduction: null,
        event_role: 'presenter',
        evidence: [{ fragment_id: 'fragment-1', quote: 'presented the Example processor.' }],
      },
    ],
  };
  const f = providerFixture({ ...result, candidates: [generated] });
  const value = await f.invoke({
    topics: topicCatalog,
    outputContract: GENERATION_RESOURCES_CONTRACT,
  });
  assert.equal(value.success, true);
  assert.deepEqual(value.output.candidates[0].resources[0].evidence, [
    { fragment_id: 'fragment-1', quote: 'Alice presented the Example processor.' },
  ]);
  assert.doesNotThrow(() =>
    normalizeGeneratedCandidates(
      {
        ...result,
        candidates: [{ ...generated, resources: value.output.candidates[0].resources }],
      },
      source,
      topicCatalog,
      GENERATION_RESOURCES_CONTRACT,
    ),
  );
  assert.equal(f.calls.length, 1, 'evidence completion never makes a paid repair call');

  const emptyClaims = providerFixture({
    ...result,
    candidates: [{ ...generated, claims: [] }],
  });
  const rejected = await emptyClaims.invoke({
    topics: topicCatalog,
    outputContract: GENERATION_RESOURCES_CONTRACT,
  });
  assert.equal(rejected.success, false);
  assert.equal(rejected.diagnostic.code, 'generation_invalid_output');
  assert.ok(
    rejected.output.rejected[0].errors.some(
      ({ path, reason }) => path === 'claims' && reason === 'missing_items',
    ),
  );
  assert.equal(rejected.input_tokens, 200, 'a rejected output does not erase provider usage');
  assert.equal(emptyClaims.calls.length, 1, 'missing claims are not fabricated or retried');
});

test('provider binds first-publication metadata to its article and preserves collection date limits', async () => {
  const body = 'Alice presented the Example processor.';
  const publicationCandidate = {
    ...candidate,
    date_basis: 'source_published',
    topic_ids: [],
    signal_type: 'product',
    persons: [{ ...candidate.persons[0], evidence: [{ fragment_id: 'fragment-2', quote: body }] }],
    claims: [
      {
        text: 'Alice presented a processor.',
        evidence: [{ fragment_id: 'fragment-2', quote: body }],
      },
    ],
    resources: [
      {
        type: 'person',
        name: 'Alice',
        introduction: null,
        event_role: 'presenter',
        evidence: [{ fragment_id: 'fragment-2', quote: body }],
      },
    ],
  };
  const url = 'https://publisher.example.com/article';
  const collection = {
    runId: randomUUID(),
    windowStart: '2026-10-29T00:00:00.000Z',
    windowEnd: '2026-10-31T00:00:00.000Z',
    sourceUrl: url,
    discoveredPublishedAt: '2026-10-30',
  };
  for (const [metadata, expected] of [
    ['article:published_time: 2026-10-30T14:00:00-04:00', '2026-10-30'],
    ['article:published_time: 2026-10-06T14:00:00-04:00', '2026-10-06'],
    ['dateModified: 2026-10-30T14:00:00-04:00', null],
  ]) {
    const inputSource = buildGenerationSource(
      parseImportOutput({
        fragments: [
          { text: metadata, locator: { region: 'html article 1; publication metadata' } },
          { text: body, locator: { region: 'html article 1; paragraphs 1-1', paragraph: 1 } },
        ],
      }),
    );
    const f = providerFixture({ ...result, candidates: [publicationCandidate] });
    const value = await f.invoke({
      source: inputSource,
      topics: topicCatalog,
      outputContract: GENERATION_SOURCE_PUBLICATION_CONTRACT,
    });
    assert.equal(value.success, true);
    const actual = value.output.candidates[0];
    assert.equal(actual.event_date, expected);
    assert.deepEqual(
      actual.event_date_evidence,
      expected ? [{ fragment_id: 'fragment-1', quote: metadata }] : [],
    );
    const saved = normalizeGeneratedCandidates(
      {
        ...result,
        candidates: [
          {
            ...publicationCandidate,
            event_date: actual.event_date,
            event_date_evidence: actual.event_date_evidence,
          },
        ],
      },
      inputSource,
      topicCatalog,
      GENERATION_SOURCE_PUBLICATION_CONTRACT,
    );
    assert.equal(
      saved.candidates[0].event_date,
      expected,
      'saved output still satisfies the strict contract',
    );
    assert.equal(actual.issues.includes('needs_event_time'), expected === null);
    assert.equal(
      collectionPublicationDateIssue(collection, actual.event_date, [url]),
      expected === '2026-10-30' ? null : 'source_date_out_of_window',
    );
    assert.equal(f.calls.length, 1);
    const prompt = JSON.parse(f.calls[0].body).messages[0].content;
    assert.match(prompt, /dateModified、UPDATED、版权年份和网址中的日期都不能替代首次发布日期/);
  }
});
