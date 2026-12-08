import assert from 'node:assert/strict';
import test from 'node:test';
import { openRouterOptions, portableJsonSchema } from '../lib/ai-model-compatibility.ts';
import { generationCandidateJsonSchema } from '../../../packages/ingestion/src/signal-generation-contract.mjs';
const { Response } = globalThis;
const url = 'https://openrouter.ai/api/v1';
const parameters = ['max_tokens', 'response_format', 'structured_outputs', 'reasoning'];
const models = [
  ['openai/gpt-6-astra', ['low', 'medium', 'high'], true, 'low'],
  ['anthropic/claude-fable-5.1', ['low', 'medium', 'high'], true, 'low'],
  ['google/gemini-3.8-flash', ['minimal', 'low', 'medium', 'high'], true, 'minimal'],
  ['deepseek/deepseek-v4.1-flash', ['high', 'max'], false, undefined],
  ['qwen/qwen3.8-max-0902', ['high', 'xhigh'], true, 'high'],
  ['z-ai/glm-5.3', ['max', 'high', 'low'], true, 'low'],
  ['z-ai/glm-5.2', ['xhigh', 'high'], false, undefined],
  ['moonshotai/kimi-k3', ['max', 'high', 'low'], false, undefined],
  ['moonshotai/kimi-k2.6', undefined, false, undefined],
];
for (const [id, efforts, mandatory, expected] of models) {
  test(`catalog-driven options: ${id}`, async () => {
    let calls = 0;
    const options = await openRouterOptions(
      url,
      id,
      async (target) => {
        calls++;
        assert.equal(target, `${url}/models`);
        return Response.json({
          data: [
            {
              id,
              supported_parameters: parameters,
              reasoning: { supported_efforts: efforts, mandatory },
            },
          ],
        });
      },
      'structured',
    );
    assert.equal(calls, 1);
    assert.equal(options.provider.require_parameters, true);
    assert.equal(options.reasoning.exclude, true);
    assert.equal(options.reasoning.effort, expected);
    if (!expected) assert.equal(options.reasoning.enabled, false);
  });
}
test('unknown, unsupported and malformed catalogs fail closed; no fallback requests', async () => {
  for (const data of [
    [],
    [{ id: 'model', supported_parameters: ['max_tokens', 'response_format'] }],
    [{ id: 'model' }],
  ]) {
    let calls = 0;
    await assert.rejects(
      openRouterOptions(
        url,
        'model',
        async () => {
          calls++;
          return Response.json({ data });
        },
        'structured',
      ),
    );
    assert.equal(calls, 1);
  }
});
test('known provider context and completion limits reject incompatible budgets', async () => {
  for (const top_provider of [
    { context_length: 128000, max_completion_tokens: 65536 },
    { context_length: 200000, max_completion_tokens: 32768 },
  ]) {
    await assert.rejects(
      openRouterOptions(
        url,
        'model',
        async () =>
          Response.json({
            data: [{ id: 'model', supported_parameters: parameters, top_provider }],
          }),
        'structured',
        { inputTokens: 100000, outputTokens: 50000 },
      ),
      { code: 'capability_failed' },
    );
  }
  const options = await openRouterOptions(
    url,
    'model',
    async () =>
      Response.json({
        data: [
          {
            id: 'model',
            supported_parameters: parameters,
            top_provider: { context_length: 200000, max_completion_tokens: 65536 },
            reasoning: { mandatory: false, supported_efforts: ['high'] },
          },
        ],
      }),
    'structured',
    { inputTokens: 100000, outputTokens: 50000 },
  );
  assert.deepEqual(options.reasoning, { exclude: true, enabled: false });
});

test('provider-default report budgets use the catalog capacity without requesting an output size', async () => {
  const model = { id: 'report', supported_parameters: ['structured_outputs', 'response_format'] };
  for (const [limits, expected] of [
    [{ context_length: 128000, top_provider: { max_completion_tokens: 64000 } }, 128000],
    [{ context_length: 32000, top_provider: { max_completion_tokens: 64000 } }, 32000],
    [{ context_length: 32000, top_provider: { context_length: 0 } }, 32000],
    [{ max_model_len: 32000, max_output_tokens: 16000 }, 16000],
    [{ max_completion_tokens: 64000 }, 64000],
  ]) {
    let queries = 0;
    const observed = [];
    const options = await openRouterOptions(
      url,
      'report',
      async () => {
        queries++;
        return Response.json({ data: [{ ...model, ...limits }] });
      },
      'structured',
      {
        inputTokens: 12000,
        outputTokens: 'provider-default',
        checkOutputBudget: (capacity) => observed.push(capacity),
      },
    );
    assert.equal(queries, 1);
    assert.deepEqual(observed, [expected]);
    assert.deepEqual(options, {
      provider: { require_parameters: true },
      reasoning: { exclude: true },
    });
  }
  await assert.rejects(
    openRouterOptions(
      url,
      'report',
      async () => Response.json({ data: [{ ...model, context_length: 100000 }] }),
      'structured',
      {
        inputTokens: 2000,
        outputTokens: 'provider-default',
        checkOutputBudget() {
          throw new Error('budget_exceeded');
        },
      },
    ),
    { message: 'budget_exceeded' },
  );
});

test('report budgets refine a broad model window using all advertised endpoints', async () => {
  const id = 'vendor/report-v1';
  const invoke = async (window, endpoints, observed) => {
    const calls = [];
    try {
      return await openRouterOptions(
        url,
        id,
        async (target) => {
          calls.push(target);
          if (target === `${url}/models`)
            return Response.json({
              data: [{ id, context_length: window, supported_parameters: parameters }],
            });
          assert.equal(target, `${url}/models/${id}/endpoints`);
          return Response.json({ data: { id, endpoints } });
        },
        'structured',
        {
          inputTokens: 2000,
          outputTokens: 'provider-default',
          checkOutputBudget(capacity) {
            observed.push(capacity);
            if (capacity > 65536) throw new Error('budget_exceeded');
          },
        },
      );
    } finally {
      assert.equal(calls.length, 2);
    }
  };
  const endpoints = [
    { max_completion_tokens: 8192, context_length: 1_000_000 },
    { max_completion_tokens: 65536, context_length: 32000 },
    { max_completion_tokens: 64000 },
  ];
  for (const window of [null, 1_000_000]) {
    const observed = [];
    const options = await invoke(window, endpoints, observed);
    assert.deepEqual(observed, window ? [window, 64000] : [64000]);
    assert.deepEqual(options, {
      provider: { require_parameters: true },
      reasoning: { exclude: true },
    });
  }
  for (const [window, entries, reason] of [
    [1_000_000, [...endpoints, { max_completion_tokens: 100000 }], 'budget_exceeded'],
    [1_000_000, [...endpoints, {}], 'budget_exceeded'],
    [null, [...endpoints, {}], 'insight_model_capacity_unknown'],
    [null, [], 'insight_model_capacity_unknown'],
    [1_000_000, [{ ...endpoints[0], model_id: 'other/model' }], 'budget_exceeded'],
  ])
    await assert.rejects(invoke(window, entries, []), { message: reason });
});

test('other providers never receive OpenRouter metadata requests or options', async () => {
  assert.equal(
    await openRouterOptions(
      'https://example.com/v1',
      'model',
      async () => {
        assert.fail('must not fetch');
      },
      'structured',
    ),
    undefined,
  );
});
test('portable schema removes provider-specific constraints without mutating business contract', () => {
  const before = JSON.stringify(generationCandidateJsonSchema);
  const portable = portableJsonSchema(generationCandidateJsonSchema);
  function visit(node) {
    for (const key of [
      'minLength',
      'maxLength',
      'minItems',
      'maxItems',
      'uniqueItems',
      'format',
      'pattern',
      'const',
    ])
      assert.equal(Object.hasOwn(node, key), false);
    if (node.type === 'object') {
      assert.equal(node.additionalProperties, false);
      assert.deepEqual([...node.required].sort(), Object.keys(node.properties).sort());
      Object.values(node.properties).forEach(visit);
    }
    if (node.items) visit(node.items);
    if (node.anyOf) node.anyOf.forEach(visit);
  }
  visit(portable);
  assert.match(portable.properties.candidates.items.properties.summary.description, /500/);
  assert.equal(JSON.stringify(generationCandidateJsonSchema), before);
});
