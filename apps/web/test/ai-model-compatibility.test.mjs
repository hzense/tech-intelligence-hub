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

test('unlimited reports authorize one verified route quote and enforce its price on the wire', async () => {
  const id = 'deepseek/deepseek-v4.1-flash';
  const base = {
    tag: 'alpha',
    model_id: id,
    context_length: 1_048_576,
    max_completion_tokens: 393216,
    supported_parameters: parameters,
    pricing: {
      prompt: '0.0000000498',
      completion: '0.0000001992',
      input_cache_read: '0.000000000996',
    },
  };
  const calls = [];
  const auth = [];
  const endpoints = [
    base,
    { ...base, tag: 'alpha/region', pricing: { prompt: '-1', completion: '-1' } },
    { ...base, tag: 'cheap', supported_parameters: ['max_tokens'] },
    { ...base, tag: 'backup/fp8' },
    { ...base, tag: 'baidu/fp8' },
    { ...base, tag: 'premium', pricing: { prompt: '0.000003', completion: '0.00001' } },
  ];
  const invoke = async (rows, authorizeBudget) =>
    openRouterOptions(
      url,
      id,
      async (dest) => {
        calls.push(dest);
        if (dest.endsWith('/models'))
          return Response.json({
            data: [
              {
                id,
                context_length: 1_048_576,
                supported_parameters: parameters,
                reasoning: { mandatory: false },
              },
            ],
          });
        assert.equal(dest, `${url}/models/${id}/endpoints`);
        return Response.json({ data: { id, endpoints: rows } });
      },
      'structured',
      { inputTokens: 9500, outputTokens: 'provider-default', authorizeBudget },
    );
  const options = await invoke(endpoints, async (...args) => {
    auth.push(args);
  });
  assert.equal(calls.length, 2);
  assert.deepEqual(auth, [
    [
      393216,
      { inputMicrousdPerMillion: 49_800, outputMicrousdPerMillion: 199_200, requestMicrousd: 0 },
    ],
  ]);
  assert.deepEqual(options, {
    provider: {
      require_parameters: true,
      only: ['backup/fp8', 'baidu/fp8'],
      max_price: { prompt: 0.0498, completion: 0.1992, request: 0 },
    },
    reasoning: { exclude: true, enabled: false },
  });
  const parent = { ...base, tag: 'deepinfra/fp4', model_id: undefined, uptime_last_30m: null };
  const tier = {
    ...base,
    tag: 'deepinfra/fp4/flex',
    service_tier: 'flex',
    max_completion_tokens: 500000,
    pricing: {
      prompt: '1e-7',
      completion: '2e-7',
      internal_reasoning: '3e-7',
      input_audio_cache: '0.01',
    },
  };
  const scoped = await invoke([parent, tier], async (capacity, price) => {
    assert.equal(capacity, 500000);
    assert.deepEqual(price, {
      inputMicrousdPerMillion: 100000,
      outputMicrousdPerMillion: 300000,
      requestMicrousd: 0,
    });
  });
  assert.deepEqual(scoped.provider, {
    require_parameters: true,
    only: ['deepinfra/fp4'],
    max_price: { prompt: 0.1, completion: 0.3, request: 0 },
  });
  const denied = new Error('insight_daily_budget_exceeded');
  let denials = 0;
  await assert.rejects(
    invoke(endpoints, async () => {
      denials++;
      throw denied;
    }),
    denied,
  );
  assert.equal(denials, 1);
  for (const rows of [
    [],
    [{}, base],
    [{ ...base, model_id: 'wrong' }],
    [{ ...base, pricing: { prompt: '0' } }],
    [{ ...base, pricing: { ...base.pricing, unrecognized_charge: '10' } }],
    [{ ...base, pricing: { ...base.pricing, overrides: [{ completion: -1 }] } }],
    [{ ...base, context_length: 1000 }],
    [{ ...base, max_prompt_tokens: 1000 }],
  ]) {
    await assert.rejects(
      invoke(rows, () => assert.fail('invalid quotes cannot reserve funds')),
      { message: 'insight_model_pricing_unknown' },
    );
  }
  const tiered = await invoke(
    [
      {
        ...base,
        pricing: {
          prompt: '0.000001',
          completion: '0.000002',
          request: '0.0000021',
          overrides: [
            {
              utc_start: 0,
              utc_end: 600,
              prompt: '0.000002',
              input_cache_write_1h: '0.000003',
              completion: '0.0000050000001',
            },
          ],
        },
      },
    ],
    async (capacity, rates) => {
      assert.equal(capacity, 393216);
      assert.deepEqual(rates, {
        inputMicrousdPerMillion: 3_000_000,
        outputMicrousdPerMillion: 5_000_001,
        requestMicrousd: 3,
      });
    },
  );
  assert.deepEqual(tiered.provider.max_price, {
    prompt: 3,
    completion: 5.000001,
    request: 0.000003,
  });
});

test('other compatible gateways authorize the declared catalog capacity once with configured pricing', async () => {
  const seen = [];
  const options = await openRouterOptions(
    'https://example.com/v1',
    'some-model',
    async () =>
      Response.json({
        data: [{ id: 'some-model', context_length: 128000, max_output_tokens: 32000 }],
      }),
    'structured',
    {
      inputTokens: 1500,
      outputTokens: 'provider-default',
      authorizeBudget: async (...args) => {
        seen.push(args);
      },
    },
  );
  assert.equal(options, undefined);
  assert.deepEqual(seen, [[32000]]);
});
