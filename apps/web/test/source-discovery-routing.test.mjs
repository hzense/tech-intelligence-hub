import assert from 'node:assert/strict';
import test from 'node:test';
import { AiProbeError, createPinnedAiFetch } from '../lib/ai-provider-transport.ts';
import { discoveryToolChoice } from '../lib/source-discovery-routing.ts';
import { discoveryOutputTokens } from '../lib/source-discovery-core.ts';
import { discoveryInputTokens } from '../lib/source-discovery-plan.ts';

const { AbortController, Response } = globalThis;
const baseUrl = 'https://openrouter.ai/api/v1';
const model = 'vendor/model-1.0:free';
const catalogUrl = `${baseUrl}/models/${model}/endpoints`;
const route = {
  model_id: model,
  supports_tool_choice: { auto: true, required: true },
  supported_parameters: [
    'tools',
    'tool_choice',
    'response_format',
    'structured_outputs',
    'max_tokens',
  ],
  context_length: discoveryInputTokens + discoveryOutputTokens,
  max_prompt_tokens: discoveryInputTokens,
  max_completion_tokens: discoveryOutputTokens,
  status: 0,
};
const catalog = (endpoints, id = model) => Response.json({ data: { id, endpoints } });
const choice = (...endpoints) =>
  discoveryToolChoice(baseUrl, model, async () => catalog(endpoints));

test('discovery requires search only when one endpoint supports the entire request', async () => {
  const noTools = {
    ...route,
    supported_parameters: ['max_tokens', 'structured_outputs', 'response_format'],
  };
  const noSchema = { ...route, supported_parameters: ['max_tokens', 'tools', 'tool_choice'] };
  assert.equal(await choice(noTools, noSchema), 'auto');
  assert.equal(await choice(null, noTools, route, noSchema), 'required');
  assert.equal(
    await choice({ ...route, max_prompt_tokens: null, max_completion_tokens: null }),
    'required',
  );
  for (const field of route.supported_parameters)
    assert.equal(
      await choice({
        ...route,
        supported_parameters: route.supported_parameters.filter((item) => item !== field),
      }),
      'auto',
    );
  for (const override of [
    { model_id: 'other/model' },
    { supports_tool_choice: undefined },
    { supports_tool_choice: { required: 'true' } },
    { supports_tool_choice: { auto: true, required: false } },
    { context_length: route.context_length - 1 },
    { max_prompt_tokens: discoveryInputTokens - 1 },
    { max_completion_tokens: discoveryOutputTokens - 1 },
    { max_completion_tokens: '4096' },
    { status: -1 },
    { service_tier: 'priority' },
  ])
    assert.equal(await choice({ ...route, ...override }), 'auto');
});

test('unavailable or contradictory endpoint metadata retains automatic tool choice', async () => {
  for (const transport of [
    async () => catalog([route], 'other/model'),
    async () => catalog(null),
    async () => catalog([]),
    async () => Response.json(null),
    async () => new Response('invalid json'),
    async () => new Response(null, { status: 404 }),
    async () => {
      throw new AiProbeError('network_error');
    },
  ])
    assert.equal(await discoveryToolChoice(baseUrl, model, transport), 'auto');
  let calls = 0;
  for (const [url, id] of [
    [baseUrl, '../keys'],
    [baseUrl, 'no-author'],
    ['https://example.com/api/v1', model],
  ])
    assert.equal(
      await discoveryToolChoice(url, id, async () => {
        calls++;
        return catalog([route]);
      }),
      'auto',
    );
  assert.equal(calls, 0);
});

test('endpoint authorization and rate-limit failures are propagated without losing the receipt', async () => {
  for (const status of [401, 402, 403, 429]) {
    const refusal = new AiProbeError('provider_rejected', status, { rejectionConfirmed: true });
    await assert.rejects(
      discoveryToolChoice(baseUrl, model, async () => {
        throw refusal;
      }),
      (error) => error === refusal,
    );
    await assert.rejects(
      discoveryToolChoice(baseUrl, model, async () => new Response(null, { status })),
      { httpStatus: status },
    );
  }
});

test('discovery transport pins a single OpenRouter catalog GET and retains the 32 KiB request bound', async () => {
  const apiKey = 'routing-fixture';
  let resolutions = 0;
  const requests = [];
  const create = (override = {}) =>
    createPinnedAiFetch(
      {
        apiKey,
        baseUrl,
        allowedHosts: ['openrouter.ai', 'example.com'],
        signal: new AbortController().signal,
        requestPurpose: 'source-discovery',
        discoveryModelId: model,
        ...override,
      },
      {
        resolve: async () => {
          resolutions++;
          return [{ address: '8.8.8.8', family: 4 }];
        },
        request: async ({ url, method }) => {
          requests.push([url.href, method]);
          return catalog([route]);
        },
      },
    );
  const transport = create();
  for (const requestPurpose of [
    undefined,
    'probe',
    'topic-insight',
    'signal-generation',
    'candidate-enrichment',
  ])
    await assert.rejects(create({ requestPurpose })(catalogUrl), { code: 'blocked_target' });
  for (const [client, path, init] of [
    [create({ discoveryModelId: undefined, topicInsightModelId: model }), catalogUrl],
    [
      create({ baseUrl: 'https://example.com/api/v1' }),
      catalogUrl.replace('openrouter.ai', 'example.com'),
    ],
    [create({ baseUrl: 'https://openrouter.ai/other' }), catalogUrl.replace('api/v1', 'other')],
    [
      create({ discoveryModelId: `vendor/${apiKey}` }),
      `${baseUrl}/models/vendor/${apiKey}/endpoints`,
    ],
    [transport, `${catalogUrl}?key=secret`],
    [transport, catalogUrl.replace(model, 'other/model')],
    [transport, catalogUrl.replace(model, `x/../${model}`)],
    [transport, catalogUrl, { method: 'POST' }],
    [transport, catalogUrl, { method: 'GET', body: 'x' }],
  ])
    await assert.rejects(client(path, init), { code: 'blocked_target' });
  const post = (size) =>
    transport(`${baseUrl}/chat/completions`, { method: 'POST', body: 'x'.repeat(size) });
  await assert.rejects(post(32_769), { code: 'invalid_configuration' });
  assert.equal(resolutions, 0);
  assert.equal(await discoveryToolChoice(`${baseUrl}/`, model, transport), 'required');
  await post(32_768);
  assert.deepEqual(requests, [
    [catalogUrl, 'GET'],
    [`${baseUrl}/chat/completions`, 'POST'],
  ]);
});
