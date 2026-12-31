import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { discoveryRules, discoverySkillVersion } from '@hzense/content/source-discovery-skill';
import { normalizeAutomationConfig } from '../../../packages/database/src/automation-contract.mjs';
import {
  discoveryWindow,
  discoveryUrl,
  discoveryTopics,
  parseDiscoveryResponse,
} from '../lib/source-discovery-core.ts';
import {
  createDiscoveryInvoker,
  discoveryEstimate,
  DiscoveryFailure,
} from '../lib/source-discovery-provider.ts';
import { AiProbeError } from '../lib/ai-provider-transport.ts';
import {
  readDiscoveryDiagnostics,
  discoveryDiagnosticItems,
} from '../lib/source-discovery-diagnostics.ts';

const id = '11111111-1111-4111-8111-111111111111';
const config = {
  name: 'AI news',
  kind: 'source_collection',
  enabled: false,
  frequency: 'daily',
  sourceUrls: [],
  topicIds: ['topic-ai'],
  profileId: id,
  profileRevision: 1,
  discovery: { keywords: [], lookbackDays: 2, maxSources: 5 },
};
const window = discoveryWindow(config, '2026-09-30T01:00:00Z');
const article = (url = 'https://example.com/news', publishedAt = '2026-09-29') => ({
  url,
  title: '原始技术发布',
  publishedAt,
});
const envelope = (articles = [article()], annotations = articles.map((a) => a.url)) => ({
  choices: [
    {
      finish_reason: 'stop',
      message: {
        content: JSON.stringify({ articles }),
        annotations: annotations.map((url) => ({ type: 'url_citation', url_citation: { url } })),
      },
    },
  ],
  usage: { cost: 0.025, server_tool_use: { web_search_requests: 1 } },
});
test('discovery config permits no topic filter; insight and legacy contracts remain intact', () => {
  assert.deepEqual(normalizeAutomationConfig(config), config);
  assert.deepEqual(normalizeAutomationConfig({ ...config, topicIds: [] }).topicIds, []);
  const legacy = { ...config };
  delete legacy.discovery;
  assert.equal(
    normalizeAutomationConfig({ ...legacy, sourceUrls: ['https://example.com'] }).discovery,
    undefined,
  );
  for (const patch of [
    { topicIds: Array.from({ length: 6 }, (_, i) => `topic-${i}`) },
    { sourceUrls: ['https://example.com'] },
    { profileId: null },
    { insightWindowDays: 30 },
    { kind: 'topic_insight' },
    { discovery: { ...config.discovery, maxSources: 9 } },
    { discovery: { ...config.discovery, lookbackDays: 0 } },
    { discovery: { ...config.discovery, keywords: [''] } },
    { discovery: { ...config.discovery, keywords: ['a', 'a'] } },
    { discovery: { ...config.discovery, arbitraryInstruction: 'publish' } },
  ])
    assert.throws(() => normalizeAutomationConfig({ ...config, ...patch }));
  const insight = {
    ...legacy,
    kind: 'topic_insight',
    topicIds: [],
    frequency: 'daily',
    insightWindowDays: 30,
  };
  assert.deepEqual(normalizeAutomationConfig(insight), insight);
  assert.throws(() =>
    normalizeAutomationConfig({ ...insight, frequency: 'manual', enabled: true }),
  );
});
test('unspecified topics use every taxonomy root; explicit filters do not silently broaden', () => {
  const catalog = [
    { id: 'topic-ai', name: '人工智能', parentId: null },
    { id: 'topic-agents', name: '智能体', parentId: 'topic-ai' },
    { id: 'topic-chips', name: '半导体', parentId: null },
  ];
  assert.deepEqual(discoveryTopics([], catalog), [
    { id: 'topic-ai', name: '人工智能' },
    { id: 'topic-chips', name: '半导体' },
  ]);
  assert.deepEqual(discoveryTopics(['topic-agents'], catalog), [
    { id: 'topic-agents', name: '智能体' },
  ]);
  assert.throws(() => discoveryTopics(['unknown'], catalog), /discovery_topic_invalid/);
  assert.throws(() => discoveryTopics([], []), /discovery_topic_invalid/);
});
test('only cited public recent originals survive; tracking variants and existing URLs deduplicate', () => {
  const articles = [
    article(),
    article('https://example.com/news?utm_source=x'),
    article('https://example.com/invented'),
    article('http://127.0.0.1/'),
    article('https://example.com/old', '2026-08-01'),
    article('https://example.com/future', '2026-10-01'),
  ];
  const result = parseDiscoveryResponse(
    envelope(
      articles,
      articles.filter((a) => !a.url.includes('invented')).map((a) => a.url),
    ),
    config,
    window,
    [],
  );
  assert.deepEqual(result.articles, [article()]);
  assert.equal(result.searchEvidence, 'search_count');
  assert.equal(result.rejected, 4);
  assert.equal(result.duplicates, 1);
  assert.equal(
    parseDiscoveryResponse(envelope(), config, window, ['https://example.com/news']).articles
      .length,
    0,
  );
  assert.equal(discoveryUrl('https://user:secret@example.com/'), null);
});
test('same-search alternatives retain source metadata without changing the event count', () => {
  const first = article('https://partner.example.com/news');
  const second = article('https://reporter.example.com/news');
  const rows = [{ ...article(), alternatives: [first, second] }];
  const result = parseDiscoveryResponse(
    envelope(rows, [article().url, first.url, second.url]),
    config,
    window,
    [],
  );
  assert.deepEqual(result.articles, rows);
  assert.equal(result.articles.length, 1);
  assert.equal(result.rejected, 0);
  assert.deepEqual(result.alternativeValidation, {
    version: 1,
    returnedCount: 2,
    acceptedCount: 2,
    rejections: [],
  });
  const legacy = parseDiscoveryResponse(envelope(), config, window, []);
  assert.deepEqual(legacy.articles, [article()]);
  assert.equal(Object.hasOwn(legacy, 'alternativeValidation'), false);
});
test('invalid alternatives are individually discarded without losing valid main sources', () => {
  const valid = article('https://partner.example.com/news');
  for (const [invalid, reason] of [
    [null, 'invalid_article'],
    [article('http://127.0.0.1/private'), 'invalid_url'],
    [article('https://private:password@example.com/news'), 'invalid_url'],
    [article('https://example.com/uncited'), 'uncited_url'],
    [{ ...valid, title: 'private\u0000title' }, 'invalid_title'],
    [{ ...valid, publishedAt: 'private-date' }, 'invalid_date_format'],
    [article(valid.url, '2026-02-30'), 'invalid_date'],
    [article(valid.url, '2026-08-01'), 'date_out_of_window'],
    [article(valid.url, '2026-10-01'), 'date_out_of_window'],
    [{ ...valid, alternatives: [] }, 'unexpected_fields'],
    [{ ...valid, privateText: 'private-body' }, 'unexpected_fields'],
  ]) {
    const rows = [{ ...article(), alternatives: [invalid, valid] }];
    const result = parseDiscoveryResponse(
      envelope(rows, [article().url, valid.url]),
      config,
      window,
      [],
    );
    assert.deepEqual(result.articles, [{ ...article(), alternatives: [valid] }]);
    assert.equal(result.rejected, 0);
    assert.deepEqual(result.alternativeValidation, {
      version: 1,
      returnedCount: 2,
      acceptedCount: 1,
      rejections: [{ index: 0, alternativeIndex: 0, reasons: [reason] }],
    });
    assert.equal(JSON.stringify(result).includes('private'), false);
  }
});
test('malformed and excessive alternative collections are bounded and leave main sources usable', () => {
  for (const [alternatives, reason, returnedCount] of [
    [null, 'invalid_alternatives', 0],
    ['private-value', 'invalid_alternatives', 0],
    [{ private: 'value' }, 'invalid_alternatives', 0],
    [Array(3).fill(article()), 'too_many_alternatives', 3],
    [Array(100).fill({ private: 'value' }), 'too_many_alternatives', 100],
  ]) {
    const result = parseDiscoveryResponse(
      envelope([{ ...article(), alternatives }]),
      config,
      window,
      [],
    );
    assert.deepEqual(result.articles, [{ ...article(), alternatives: [] }]);
    assert.deepEqual(result.alternativeValidation, {
      version: 1,
      returnedCount,
      acceptedCount: 0,
      rejections: [{ index: 0, alternativeIndex: null, reasons: [reason] }],
    });
    assert.equal(JSON.stringify(result).includes('private'), false);
  }
});
test('alternatives cannot consume primary URLs, known URLs, or another event alternative', () => {
  const second = article('https://example.com/second');
  const third = article('https://example.com/third');
  const fallback = article('https://partner.example.com/news');
  const known = article('https://example.com/known?utm_source=x');
  const rows = [
    { ...article(), alternatives: [second, fallback] },
    { ...second, alternatives: [fallback, known] },
    { ...third, alternatives: [article(), article(`${fallback.url}?utm_source=x`)] },
  ];
  const result = parseDiscoveryResponse(
    envelope(rows, [...rows.map((row) => row.url), fallback.url, known.url]),
    config,
    window,
    ['https://example.com/known'],
  );
  assert.deepEqual(result.articles, [
    { ...article(), alternatives: [fallback] },
    { ...second, alternatives: [] },
    { ...third, alternatives: [] },
  ]);
  assert.equal(result.rejected, 0);
  assert.equal(result.duplicates, 0);
  assert.deepEqual(result.alternativeValidation, {
    version: 1,
    returnedCount: 6,
    acceptedCount: 1,
    rejections: [
      [0, 0],
      [1, 0],
      [1, 1],
      [2, 0],
      [2, 1],
    ].map(([index, alternativeIndex]) => ({
      index,
      alternativeIndex,
      reasons: ['duplicate_url'],
    })),
  });
});
test('primary priority also applies beyond maxSources and to rejected primary metadata', () => {
  const second = article('https://example.com/second');
  const third = article('https://example.com/third', '2026-08-01');
  const rows = [{ ...article(), alternatives: [second, article(third.url)] }, second, third];
  const result = parseDiscoveryResponse(
    envelope(rows),
    { ...config, discovery: { ...config.discovery, maxSources: 1 } },
    window,
    [],
  );
  assert.deepEqual(result.articles, [{ ...article(), alternatives: [] }]);
  assert.equal(result.rejected, 1);
  assert.equal(result.alternativeValidation.acceptedCount, 0);
  assert.equal(result.alternativeValidation.rejections.length, 2);
});
test('article validation records each rejection rule without dependent or invented reasons', () => {
  const cases = [
    [null, 'invalid_article'],
    [[], 'invalid_article'],
    ['private article', 'invalid_article'],
    [article('http://127.0.0.1/private'), 'invalid_url'],
    [article('https://example.com/uncited'), 'uncited_url'],
    [{ ...article(), privateField: 'private value' }, 'unexpected_fields'],
    ...[undefined, null, '', '  ', 'a'.repeat(301), 'private\u0000title', 'private\u200btitle'].map(
      (title) => [{ ...article(), title }, 'invalid_title'],
    ),
    ...[undefined, null, '2026/09/29', '2026-09-29T00:00:00Z'].map((publishedAt) => [
      { ...article(), publishedAt },
      'invalid_date_format',
    ]),
    ...['2026-02-30', '2026-13-01'].map((date) => [article(article().url, date), 'invalid_date']),
    ...['2026-08-01', '2026-10-01'].map((date) => [
      article(article().url, date),
      'date_out_of_window',
    ]),
  ];
  for (const [row, reason] of cases) {
    const result = parseDiscoveryResponse(envelope([row], [article().url]), config, window, []);
    assert.deepEqual(result.articles, []);
    assert.equal(result.rejected, 1);
    assert.deepEqual(result.validation, {
      version: 1,
      returnedCount: 1,
      validCitationCount: 1,
      rejections: [{ index: 0, reasons: [reason] }],
      reasonCounts: { [reason]: 1 },
    });
  }
});
test('independent rejection reasons are counted once per article and never retain provider fields', () => {
  const rows = [
    {
      url: 'https://private-user:private-password@example.com/private-source',
      title: 'private-title\u0000',
      publishedAt: 'private-date',
      'private-extra-key': 'private-extra-value',
    },
    {
      url: 'https://example.com/private-uncited',
      title: ' ',
      publishedAt: '2026-08-01',
    },
  ];
  const result = parseDiscoveryResponse(envelope(rows, []), config, window, []);
  assert.equal(result.rejected, 2);
  assert.deepEqual(result.validation, {
    version: 1,
    returnedCount: 2,
    validCitationCount: 0,
    rejections: [
      {
        index: 0,
        reasons: ['invalid_url', 'unexpected_fields', 'invalid_title', 'invalid_date_format'],
      },
      { index: 1, reasons: ['uncited_url', 'invalid_title', 'date_out_of_window'] },
    ],
    reasonCounts: {
      invalid_url: 1,
      unexpected_fields: 1,
      invalid_title: 2,
      invalid_date_format: 1,
      uncited_url: 1,
      date_out_of_window: 1,
    },
  });
  assert.equal(JSON.stringify(result).includes('private'), false);
});
test('all eight rejected articles retain bounded zero-based diagnostics', () => {
  const rows = Array.from({ length: 8 }, (_, index) =>
    article(`https://example.com/old-${index}`, '2026-08-01'),
  );
  const result = parseDiscoveryResponse(envelope(rows), config, window, []);
  assert.deepEqual(result.articles, []);
  assert.equal(result.rejected, 8);
  assert.equal(result.duplicates, 0);
  assert.deepEqual(result.validation, {
    version: 1,
    returnedCount: 8,
    validCitationCount: 8,
    rejections: rows.map((_, index) => ({ index, reasons: ['date_out_of_window'] })),
    reasonCounts: { date_out_of_window: 8 },
  });
});
test('validation distinguishes rejected articles from duplicates and counts unique safe citations', () => {
  const rows = [
    article(),
    article('https://example.com/news?utm_source=duplicate'),
    article('https://example.com/known'),
    article('https://example.com/uncited'),
    article('https://example.com/second'),
  ];
  const body = envelope(rows, [
    article().url,
    `${article().url}?utm_source=citation#fragment`,
    'https://example.com/known',
    'https://example.com/second',
    'http://127.0.0.1/private',
  ]);
  body.choices[0].message.annotations.push(null, {
    type: 'other',
    url_citation: { url: 'https://example.com/untrusted' },
  });
  const result = parseDiscoveryResponse(body, config, window, ['https://example.com/known']);
  assert.deepEqual(result.articles, [article(), article('https://example.com/second')]);
  assert.equal(result.duplicates, 2);
  assert.equal(result.rejected, 1);
  assert.deepEqual(result.validation, {
    version: 1,
    returnedCount: 5,
    validCitationCount: 3,
    rejections: [{ index: 3, reasons: ['uncited_url'] }],
    reasonCounts: { uncited_url: 1 },
  });
});
test('valid and empty responses have explicit validation receipts without rejection records', () => {
  for (const rows of [[], [article()]]) {
    const result = parseDiscoveryResponse(envelope(rows), config, window, []);
    assert.deepEqual(result.articles, rows);
    assert.equal(result.rejected, 0);
    assert.deepEqual(result.validation, {
      version: 1,
      returnedCount: rows.length,
      validCitationCount: rows.length,
      rejections: [],
      reasonCounts: {},
    });
  }
  const result = parseDiscoveryResponse(envelope(), config, window, [article().url]);
  assert.deepEqual(result.articles, []);
  assert.equal(result.duplicates, 1);
  assert.deepEqual(result.validation.rejections, []);
  assert.deepEqual(result.validation.reasonCounts, {});
});
test('no actual search, missing citations, malformed JSON and truncated outputs do not invent sources', () => {
  const noSearch = envelope();
  noSearch.usage.server_tool_use.web_search_requests = 0;
  assert.throws(() => parseDiscoveryResponse(noSearch, config, window, []), /search_unconfirmed/);
  assert.equal(
    parseDiscoveryResponse(envelope([article()], []), config, window, []).articles.length,
    0,
  );
  const malformed = envelope();
  malformed.choices[0].message.content = '<think>reason</think>';
  assert.throws(() => parseDiscoveryResponse(malformed, config, window, []), /invalid_output/);
  const truncated = envelope();
  truncated.choices[0].finish_reason = 'length';
  assert.throws(() => parseDiscoveryResponse(truncated, config, window, []), /output_truncated/);
  assert.deepEqual(parseDiscoveryResponse(envelope([]), config, window, []).articles, []);
});

const access = {
  apiKey: 'synthetic-test-secret',
  connection: {
    id,
    revision: 1,
    protocol: 'openai-compatible',
    base_url: 'https://openrouter.ai/api/v1',
    settings: {
      input_price_microusd_per_million: 1000000,
      output_price_microusd_per_million: 2000000,
    },
  },
  profile: {
    stages: { analyze: { connection_id: id, connection_revision: 1, model_id: 'test/model' } },
  },
};
const discoveryParameters = [
  'max_tokens',
  'tools',
  'tool_choice',
  'response_format',
  'structured_outputs',
];
function harness(
  response = envelope(),
  parameters = discoveryParameters,
  model = {},
  required = false,
) {
  const calls = [];
  const waits = [];
  let fenced = false;
  const invoke = createDiscoveryInvoker({
    pause: async (ms) => {
      waits.push(ms);
    },
    resolve: async () => [{ address: '8.8.8.8', family: 4 }],
    request: async (request) => {
      calls.push(request);
      if (request.method === 'GET' && request.url.pathname.endsWith('/endpoints')) {
        assert.equal(request.url.pathname, '/api/v1/models/test/model/endpoints');
        return globalThis.Response.json({
          data: {
            id: 'test/model',
            endpoints: [
              { supported_parameters: parameters, supports_tool_choice: { required, auto: true } },
            ],
          },
        });
      }
      if (request.method === 'GET')
        return globalThis.Response.json({
          data: [
            {
              id: 'test/model',
              supported_parameters: parameters,
              context_length: 128000,
              ...model,
            },
          ],
        });
      assert.equal(fenced, true, 'paid request must follow persisted fence');
      if (response instanceof Error) throw response;
      if (response instanceof globalThis.Response) return response;
      if (typeof response === 'function') return response(request);
      return globalThis.Response.json(response);
    },
  });
  return {
    calls,
    waits,
    run: (patch = {}) =>
      invoke({
        access,
        config,
        now: window.windowEnd,
        topics: [{ id: 'topic-ai', name: '人工智能' }],
        registeredSources: [],
        knownUrls: [],
        allowedHosts: ['openrouter.ai'],
        beforeCall: async () => {
          assert.equal(fenced, false);
          fenced = true;
        },
        ...patch,
      }),
  };
}
test('provider uses one bounded server-tool request with no credential or reasoning in receipts', async () => {
  const h = harness();
  const result = await h.run();
  assert.equal(h.calls.length, 3);
  const body = JSON.parse(h.calls[2].body);
  assert.equal(body.tools[0].type, 'openrouter:web_search');
  assert.equal(body.tools[0].parameters.engine, 'exa');
  assert.equal(body.tools[0].parameters.max_uses, 2);
  assert.equal(body.max_tool_calls, 2);
  assert.equal(body.tool_choice, 'auto');
  assert.deepEqual(body.plugins, [{ id: 'response-healing' }]);
  assert.equal(body.stream, false);
  assert.equal(body.response_format.type, 'json_schema');
  assert.equal(body.response_format.json_schema.strict, true);
  const schema = body.response_format.json_schema.schema;
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, ['articles']);
  assert.equal(schema.properties.articles.type, 'array');
  assert.equal(schema.properties.articles.items.additionalProperties, false);
  assert.deepEqual(schema.properties.articles.items.required, [
    'url',
    'title',
    'publishedAt',
    'alternatives',
  ]);
  const alternatives = schema.properties.articles.items.properties.alternatives;
  assert.equal(alternatives.type, 'array');
  assert.equal(alternatives.items.additionalProperties, false);
  assert.deepEqual(alternatives.items.required, ['url', 'title', 'publishedAt']);
  assert.match(alternatives.description, /maxItems: 2/);
  assert.equal(body.tools[0].parameters.max_results, 8);
  assert.equal(body.tools[0].parameters.max_total_results, 16);
  assert.equal(body.provider.require_parameters, true);
  assert.equal(body.max_tokens, 4096);
  assert.equal(body.messages[0].content, discoveryRules);
  assert.match(discoveryRules, /第一步必须调用 .web_search/);
  const plan = JSON.parse(body.messages[1].content);
  assert.equal(plan.maxSearches, body.max_tool_calls);
  assert.match(plan.task, /先调用 web_search/);
  assert.equal(body.tools.length, 1);
  assert.equal(body.reasoning.exclude, true);
  assert.equal(
    body.messages.some((m) => m.content.includes('人工智能')),
    true,
  );
  assert.equal(JSON.stringify(result).includes(access.apiKey), false);
  assert.equal(result.costMicrousd, 25000);
  assert.equal(result.costSource, 'provider');
});
test('registered sources guide discovery while a cited original from another site remains eligible', async () => {
  const openWebArticle = article('https://independent.org/research/paper');
  const listedArticle = article('https://lab.org/news/announcement');
  const h = harness(envelope([listedArticle, openWebArticle], [openWebArticle.url]));
  const registeredSources = [{ name: 'Research lab', hosts: ['lab.org'] }];
  const { result } = await h.run({ registeredSources });
  const request = JSON.parse(h.calls.find((call) => call.method === 'POST').body);
  assert.deepEqual(JSON.parse(request.messages[1].content).registeredSources, registeredSources);
  assert.deepEqual(result.articles, [openWebArticle]);
  assert.equal(result.rejected, 1, 'registration cannot replace the search citation');
});
test('fits ranked source hints into the serialized byte budget without dropping existing public exclusions', async () => {
  const publicKnownUrls = Array.from(
    { length: 40 },
    (_, i) => 'https://public.org/' + 'a'.repeat(77) + i,
  );
  const registeredSources = Array.from({ length: 12 }, (_, i) => ({
    name: '来源'.repeat(170) + i,
    hosts: ['registry' + i + '.org'],
  }));
  const h = harness();
  const { requestReceipt } = await h.run({ registeredSources, publicKnownUrls });
  const sent = h.calls.find((call) => call.method === 'POST').body;
  const user = JSON.parse(JSON.parse(sent).messages[1].content);
  assert.ok(Buffer.byteLength(sent) <= 16_000);
  assert.deepEqual(user.excludedSourceUrls, publicKnownUrls);
  assert.ok(
    user.registeredSources.length > 0 && user.registeredSources.length < registeredSources.length,
  );
  assert.deepEqual(
    user.registeredSources,
    registeredSources.slice(0, user.registeredSources.length),
  );
  assert.deepEqual(requestReceipt, {
    skillVersion: discoverySkillVersion,
    sites: user.registeredSources.flatMap((source) => source.hosts),
  });
});
test('requests cover every topic and expose only explicitly public exclusions; private history still deduplicates locally', async () => {
  const privateUrl = 'https://example.com/private-unpublished-source';
  const publicUrl = 'https://example.com/published-source';
  const topics = Array.from({ length: 7 }, (_, index) => ({
    id: `topic-${index}`,
    name: `科技领域 ${index}`,
  }));
  const h = harness(envelope([article(privateUrl), article()]));
  const receipt = await h.run({
    topics,
    knownUrls: [privateUrl, 'https://example.com/owner-only-import'],
    publicKnownUrls: [
      publicUrl,
      'https://example.com/published-source?token=private-exclusion-token',
      'https://example.com/published-source#private-exclusion-fragment',
      'https://private-user:private-password@example.com/published-source',
    ],
  });
  const posts = h.calls.filter((call) => call.method === 'POST');
  assert.equal(posts.length, 1);
  const body = JSON.parse(posts[0].body);
  const input = JSON.parse(body.messages.find((message) => message.role === 'user').content);
  assert.deepEqual(input.excludedSourceUrls, [publicUrl]);
  assert.ok(input.searchPlan.length > 0 && input.searchPlan.length <= 3);
  assert.deepEqual(
    input.searchPlan.flatMap((group) => group.topics).sort((a, b) => a.id.localeCompare(b.id)),
    topics,
  );
  for (const privateValue of [
    'private-unpublished-source',
    'owner-only-import',
    'private-exclusion-token',
    'private-exclusion-fragment',
    'private-user',
    'private-password',
  ])
    assert.equal(posts[0].body.includes(privateValue), false);
  assert.deepEqual(receipt.result.articles, [article()]);
  assert.equal(receipt.result.duplicates, 1);
});
test('private known URLs never become outbound exclusions when public history is absent', async () => {
  const h = harness();
  await h.run({ knownUrls: ['https://example.com/private-owner-import'] });
  const post = h.calls.find((call) => call.method === 'POST');
  const input = JSON.parse(
    JSON.parse(post.body).messages.find((message) => message.role === 'user').content,
  );
  assert.deepEqual(input.excludedSourceUrls, []);
  assert.equal(post.body.includes('private-owner-import'), false);
});
test('bounded oversupply is validated and capped without another paid call', async () => {
  const rows = Array.from({ length: 24 }, (_, index) =>
    article(`https://example.com/article-${index}`),
  );
  const expanded = { ...config, discovery: { ...config.discovery, maxSources: 8 } };
  const citations = rows.map((row) => row.url);
  const valid = harness(envelope(rows.slice(0, 8), citations));
  const receipt = await valid.run({ config: expanded });
  assert.deepEqual(receipt.result.articles, rows.slice(0, 8));
  assert.equal(receipt.result.validation.validCitationCount, 24);
  const oversupply = harness(envelope(rows, citations));
  const capped = await oversupply.run({ config: expanded });
  assert.deepEqual(capped.result.articles, rows.slice(0, 8));
  assert.equal(capped.result.validation.returnedCount, 24);
  assert.equal(capped.result.validation.selectedCount, 8);
  assert.equal(capped.result.validation.deferredCount, 16);
  assert.equal(capped.costMicrousd, 25000);
  assert.equal(oversupply.calls.filter((call) => call.method === 'POST').length, 1);
  const overflow = harness(
    envelope([...rows, article('https://example.com/over-limit')], citations),
  );
  await assert.rejects(overflow.run({ config: expanded }), (error) => {
    assert.equal(error.code, 'discovery_invalid_output');
    assert.equal(error.called, true);
    assert.equal(error.costMicrousd, 25000);
    assert.equal(error.diagnostics.outputIssue, 'too_many_candidates');
    return true;
  });
  assert.equal(overflow.calls.filter((call) => call.method === 'POST').length, 1);
});
test('discovery capacity checks reserve 120000 input tokens and 4096 output tokens before the paid fence', async () => {
  const supported = harness(envelope(), discoveryParameters, { context_length: 124096 });
  await supported.run();
  assert.equal(supported.calls.filter((call) => call.method === 'POST').length, 1);
  for (const model of [
    { context_length: 124095 },
    { context_length: 128000, top_provider: { context_length: 124095 } },
    { context_length: 128000, top_provider: { max_completion_tokens: 4095 } },
  ]) {
    const h = harness(envelope(), discoveryParameters, model);
    await assert.rejects(
      h.run({
        beforeCall: async () => assert.fail('incompatible model must not consume the fence'),
      }),
      (error) => error.code === 'capability_failed' && error.called === false,
    );
    assert.equal(h.calls.length, 1, 'only the read-only model catalog is requested');
    assert.equal(h.calls[0].method, 'GET');
  }
});
test('oversized serialized discovery input fails before catalog access, reservation or paid request', async () => {
  const h = harness();
  await assert.rejects(
    h.run({
      topics: [{ id: 'topic-oversized', name: '科'.repeat(4000) }],
      beforeCall: async () => assert.fail('oversized input must not consume the fence'),
    }),
    (error) => {
      assert.ok(error instanceof DiscoveryFailure);
      assert.equal(error.code, 'discovery_input_too_large');
      assert.equal(error.called, false);
      assert.equal(error.costMicrousd, null);
      return true;
    },
  );
  assert.deepEqual(h.calls, []);
});
test('healing-enabled requests still fail closed on unrepaired JSON and retain safe billed receipts', async () => {
  // Stub the provider response; this does not simulate the external healing algorithm.
  const response = envelope(
    [],
    Array.from({ length: 8 }, (_, index) => `https://private.invalid/source-${index}`),
  );
  response.id = 'gen-1792882802-AbCd01234567';
  response.usage = { cost: 0.008127 };
  response.choices[0].message.content = `private malformed provider answer ${access.apiKey}`;
  response.choices[0].message.reasoning = 'private provider reasoning';
  const h = harness(response);
  await assert.rejects(h.run(), (error) => {
    assert.ok(error instanceof DiscoveryFailure);
    assert.equal(error.code, 'discovery_invalid_output');
    assert.equal(error.called, true);
    assert.equal(error.costMicrousd, 8127);
    assert.equal(error.rejectedHttpStatus, undefined);
    assert.deepEqual(error.diagnostics, {
      toolChoice: 'auto',
      version: 1,
      responseId: response.id,
      searchRequests: null,
      searchCountStatus: 'missing',
      finishReason: 'stop',
      choiceCount: 1,
      annotationCount: 8,
      providerError: false,
      providerErrorCode: null,
      outputFormat: 'invalid',
      outputIssue: 'invalid_json',
    });
    const saved = JSON.stringify(error);
    for (const privateValue of [
      access.apiKey,
      'private malformed',
      'private provider',
      'private.invalid',
    ])
      assert.equal(saved.includes(privateValue), false);
    return true;
  });
  const posts = h.calls.filter((call) => call.method === 'POST');
  assert.equal(posts.length, 1, 'malformed output must not trigger a second paid request');
  assert.equal(h.calls.length, 3, 'two catalog checks and one paid request');
  assert.deepEqual(JSON.parse(posts[0].body).plugins, [{ id: 'response-healing' }]);
});
test('valid JSON returned with healing enabled still passes citation and publication-date checks', async () => {
  // Already-valid provider JSON is checked locally; no plugin repair behavior is mocked.
  const rows = [
    article(),
    article('https://example.com/uncited'),
    article('https://example.com/old', '2026-08-01'),
    article('https://example.com/impossible-date', '2026-02-30'),
  ];
  const response = envelope(
    rows,
    rows.filter((row) => !row.url.endsWith('uncited')).map((row) => row.url),
  );
  response.usage = { cost: 0.008127 };
  const h = harness(response);
  const receipt = await h.run();
  assert.deepEqual(receipt.result.articles, [article()]);
  assert.equal(receipt.result.rejected, 3);
  assert.deepEqual(receipt.result.validation.reasonCounts, {
    uncited_url: 1,
    date_out_of_window: 1,
    invalid_date: 1,
  });
  assert.equal(receipt.result.searchEvidence, 'provider_url_citations');
  assert.equal(receipt.result.searchRequests, null);
  assert.equal(receipt.diagnostics.outputIssue, null);
  assert.equal(receipt.costMicrousd, 8127);
  assert.equal(receipt.costSource, 'provider');
  const posts = h.calls.filter((call) => call.method === 'POST');
  assert.equal(posts.length, 1);
  assert.deepEqual(JSON.parse(posts[0].body).plugins, [{ id: 'response-healing' }]);
});
test('auto-only provider routes succeed on one POST instead of rejecting required tool choice', async () => {
  for (const searchEvidence of ['search_count', 'provider_url_citations']) {
    const response = envelope();
    if (searchEvidence === 'provider_url_citations') delete response.usage.server_tool_use;
    const h = harness((request) => {
      const body = JSON.parse(request.body);
      if (body.tool_choice === 'required')
        return globalThis.Response.json(
          { error: { code: 404, message: 'No endpoints support required tool choice' } },
          { status: 404 },
        );
      assert.equal(body.tool_choice, 'auto');
      assert.equal(body.provider.require_parameters, true);
      assert.equal(body.response_format.json_schema.strict, true);
      return globalThis.Response.json(response);
    });
    const receipt = await h.run();
    assert.deepEqual(receipt.result.articles, [article()]);
    assert.equal(receipt.result.searchEvidence, searchEvidence);
    assert.equal(receipt.costMicrousd, 25000);
    assert.equal(receipt.costSource, 'provider');
    assert.equal(h.calls.length, 3, 'two catalog checks followed by one paid request');
    assert.equal(h.calls.filter((call) => call.method === 'POST').length, 1);
  }
});
test('without lease authorization an ungrounded response is rejected without another call or loss of costs', async () => {
  for (const [searchCount, citations] of [
    [undefined, []],
    [0, []],
    [0, [article().url]],
  ]) {
    const response = envelope([article()], citations);
    if (searchCount === undefined) delete response.usage.server_tool_use;
    else response.usage.server_tool_use.web_search_requests = searchCount;
    const h = harness(response);
    await assert.rejects(h.run(), (error) => {
      assert.ok(error instanceof DiscoveryFailure);
      assert.equal(error.code, 'discovery_search_unconfirmed');
      assert.equal(error.called, true);
      assert.equal(error.costMicrousd, 25000);
      assert.equal(error.rejectedHttpStatus, undefined);
      assert.equal(
        error.diagnostics.searchCountStatus,
        searchCount === undefined ? 'missing' : 'zero',
      );
      return true;
    });
    assert.equal(JSON.parse(h.calls[2].body).tool_choice, 'auto');
    assert.equal(h.calls.length, 3, 'two catalog checks and one paid attempt; no auto retry');
    assert.equal(h.calls.filter((call) => call.method === 'POST').length, 1);
  }
});
test('provider accepts same-response alternatives without extra search or inference calls', async () => {
  const alternate = article('https://partner.example.com/news');
  const rows = [{ ...article(), alternatives: [alternate] }];
  const h = harness(envelope(rows, [article().url, alternate.url]));
  const result = await h.run();
  assert.deepEqual(result.result.articles, rows);
  assert.equal(h.calls.filter((call) => call.method === 'POST').length, 1);
  assert.equal(JSON.parse(h.calls[2].body).max_tokens, 4096);
  assert.equal(result.costMicrousd, 25000);
});
test('all-rejected provider results retain validation and cost without another paid request', async () => {
  const rows = Array.from({ length: 8 }, (_, index) =>
    article(`https://example.com/old-${index}`, '2026-08-01'),
  );
  const body = envelope(rows);
  delete body.usage.server_tool_use;
  const h = harness(body);
  const receipt = await h.run();
  assert.deepEqual(receipt.result.articles, []);
  assert.equal(receipt.result.rejected, 8);
  assert.deepEqual(receipt.result.validation.reasonCounts, { date_out_of_window: 8 });
  assert.equal(receipt.result.validation.rejections.length, 8);
  assert.equal(receipt.result.searchEvidence, 'provider_url_citations');
  assert.equal(receipt.costMicrousd, 25000);
  assert.equal(receipt.costSource, 'provider');
  assert.equal(h.calls.filter((call) => call.method === 'POST').length, 1);
});
test('cost receipt survives invalid output; missing cost uses bounded estimate', async () => {
  const bad = envelope();
  bad.choices[0].message.content = 'bad json';
  await assert.rejects(harness(bad).run(), (error) => error.called && error.costMicrousd === 25000);
  const missing = envelope();
  delete missing.usage.cost;
  const result = await harness(missing).run();
  assert.equal(result.costMicrousd, discoveryEstimate(access));
  assert.equal(result.costSource, 'estimate');
});
test('fallback estimate covers four 120000-token input passes, four 4096-token outputs and three searches', () => {
  // Fixture prices are $1/M input and $2/M output; total estimated reservation is $0.533768.
  assert.equal(discoveryEstimate(access), 533768);
});
test('unsupported model and duplicate fence never call AI; network failure never retries', async () => {
  for (const missing of discoveryParameters) {
    const unsupported = harness(
      envelope(),
      discoveryParameters.filter((p) => p !== missing),
    );
    await assert.rejects(
      unsupported.run({ beforeCall: async () => assert.fail('must reject before paid fence') }),
      (error) => !error.called && error.code === 'capability_failed',
    );
    assert.equal(unsupported.calls.length, 1);
  }
  const duplicate = harness();
  await assert.rejects(
    duplicate.run({
      beforeCall: async () => {
        throw new Error('stale_attempt');
      },
    }),
    /stale_attempt/,
  );
  assert.equal(duplicate.calls.length, 2);
  const failed = harness(new Error('network_error'));
  await assert.rejects(failed.run(), (error) => error.called && error.costMicrousd === null);
  assert.equal(failed.calls.length, 3);
});

test('explicit HTTP request rejections retain safe refusal evidence without fabricating a provider cost', async () => {
  for (const status of [400, 401, 402, 403, 404, 405, 413, 415, 422, 429]) {
    const h = harness(() =>
      globalThis.Response.json(
        { error: { code: status, message: `private rejection ${access.apiKey}` } },
        { status },
      ),
    );
    await assert.rejects(h.run(), (error) => {
      assert.ok(error instanceof DiscoveryFailure);
      assert.equal(error.code, 'provider_rejected');
      assert.equal(error.called, true);
      assert.equal(error.costMicrousd, null, 'policy zero is not a provider cost receipt');
      assert.equal(error.rejectedHttpStatus, status);
      assert.equal(error.diagnostics, undefined);
      assert.equal(JSON.stringify(error).includes(access.apiKey), false);
      assert.equal(JSON.stringify(error).includes('private rejection'), false);
      return true;
    });
    assert.equal(h.calls.filter((call) => call.method === 'POST').length, status === 429 ? 3 : 1);
    assert.deepEqual(h.waits, status === 429 ? [2000, 6000] : []);
  }
});

test('confirmed rate limits back off inside one search reservation then settle one response', async () => {
  let n = 0;
  const h = harness(() =>
    ++n <= 2
      ? globalThis.Response.json(
          { error: { code: 429 } },
          { status: 429, headers: { 'retry-after': '3' } },
        )
      : globalThis.Response.json(envelope()),
  );
  const receipt = await h.run();
  assert.equal(receipt.costMicrousd, 25000);
  assert.deepEqual(h.waits, [3000, 6000]);
  assert.deepEqual(
    h.calls.map((x) => x.method),
    ['GET', 'GET', 'POST', 'POST', 'POST'],
  );
  assert.equal(new Set(h.calls.slice(2).map((x) => x.body)).size, 1);
});

test('a stale or unreadable discovery lease stops retries without losing the last refusal', async () => {
  for (const canRetry of [
    async () => false,
    async () => {
      throw new Error('unavailable');
    },
  ]) {
    const h = harness(() => globalThis.Response.json({ error: { code: 429 } }, { status: 429 }));
    await assert.rejects(h.run({ canRetry }), (error) => error.rejectedHttpStatus === 429);
    assert.deepEqual(h.waits, [2000]);
    assert.equal(h.calls.length, 3);
  }
});

test('charged or uncertain rate limits cannot replay or release discovery funds', async () => {
  for (const [body, cost] of [
    [{ error: { code: 429 }, usage: { cost: 0.001 } }, 1000],
    [{ error: { code: 429 }, usage: { prompt_tokens: 2 } }, null],
    [{ error: { code: 429 }, choices: [] }, null],
    [{ error: { code: 429, usage: { prompt_tokens: 2 } } }, null],
    [{ error: { code: 429, metadata: { cost: 1 } } }, null],
    [{ error: { code: 429 }, metadata: { usage: { cost: 0.01 } } }, null],
    [{ error: 'busy', metadata: { output_tokens: 31 } }, null],
    [{ error: { code: 429 }, metadata: [{ choices: [] }] }, null],
    [{ error: { code: 402, message: 'insufficient credits' } }, null],
    [{ error: { code: '402', message: 'payment required' } }, null],
    [{ error: { code: 'insufficient_quota', message: 'quota exceeded' } }, null],
    [{ error: { code: 429 }, output_tokens: 10 }, null],
    [{ error: { code: 429 }, usage: { cost: 'unknown' } }, null],
    ['private gateway response', null],
  ]) {
    const h = harness(
      typeof body === 'string'
        ? new globalThis.Response(body, { status: 429 })
        : globalThis.Response.json(body, { status: 429 }),
    );
    await assert.rejects(
      h.run(),
      (error) =>
        error.called &&
        error.code === 'provider_rejected' &&
        error.costMicrousd === cost &&
        error.rejectedHttpStatus === undefined,
    );
    assert.equal(h.calls.length, 3);
    assert.deepEqual(h.waits, []);
  }
});

test('long or invalid retry hints suppress retry, retaining the confirmed refusal', async () => {
  for (const retry of ['16', 'invalid', '-60', new Date(Date.now() + 60000).toUTCString()]) {
    const h = harness(
      globalThis.Response.json(
        { error: { code: 429 } },
        { status: 429, headers: { 'retry-after': retry } },
      ),
    );
    await assert.rejects(h.run(), (error) => error.rejectedHttpStatus === 429);
    assert.deepEqual(h.waits, []);
  }
});

test('atomic budget refusals survive the adapter without a paid request or retry', async () => {
  for (const code of ['discovery_batch_budget_exceeded', 'discovery_daily_budget_exceeded']) {
    const h = harness();
    await assert.rejects(
      h.run({
        beforeCall: async () => {
          throw new Error(code);
        },
      }),
      (error) => error.code === code && error.called === false && error.costMicrousd === null,
    );
    assert.deepEqual(
      h.calls.map((call) => call.method),
      ['GET', 'GET'],
    );
  }
});

test('timeouts, server failures and untyped rejection errors keep unknown accounting without retries', async () => {
  for (const failure of [
    ...[408, 500, 502, 503, 504].map((status) => new globalThis.Response('private', { status })),
    new AiProbeError('timeout'),
    new AiProbeError('network_error'),
    new AiProbeError('provider_rejected'),
    new AiProbeError('provider_rejected', '429'),
    Object.assign(new Error('provider_rejected'), { httpStatus: 429 }),
  ]) {
    const h = harness(failure);
    await assert.rejects(h.run(), (error) => {
      assert.equal(error.called, true);
      assert.equal(error.costMicrousd, null);
      assert.equal(error.rejectedHttpStatus, undefined);
      return true;
    });
    assert.equal(h.calls.filter((call) => call.method === 'POST').length, 1);
  }
});

test('refusal evidence is normalized and never overrides an explicit provider cost', () => {
  for (const status of [undefined, '429', 200, 408, 500, 429.5, NaN, Infinity])
    assert.equal(
      new DiscoveryFailure('provider_rejected', true, null, undefined, status).rejectedHttpStatus,
      undefined,
    );
  assert.equal(
    new DiscoveryFailure('provider_rejected', true, null, undefined, 429).rejectedHttpStatus,
    429,
  );
  for (const cost of [0, 25000])
    assert.equal(
      new DiscoveryFailure('provider_rejected', true, cost, undefined, 429).rejectedHttpStatus,
      undefined,
    );
  assert.equal(
    new DiscoveryFailure('timeout', true, null, undefined, 429).rejectedHttpStatus,
    undefined,
  );
});

test('HTTP-200 provider error envelopes are not pre-execution refusals and preserve returned cost', async () => {
  for (const cost of [0, 0.01, undefined]) {
    const h = harness({
      error: { code: 429, message: 'private provider message' },
      usage: { cost },
    });
    await assert.rejects(h.run(), (error) => {
      assert.equal(error.code, 'discovery_provider_error');
      assert.equal(error.called, true);
      assert.equal(error.costMicrousd, cost === undefined ? null : Math.round(cost * 1_000_000));
      assert.equal(error.rejectedHttpStatus, undefined);
      assert.equal(JSON.stringify(error).includes('private provider message'), false);
      return true;
    });
    assert.equal(h.calls.filter((call) => call.method === 'POST').length, 1);
  }
});

test('malformed, zero and over-limit search receipts still fail even with valid citations', () => {
  for (const [value, status, saved] of [
    [null, 'invalid', null],
    ['1', 'invalid', null],
    [{ secret: 'private' }, 'invalid', null],
    [true, 'invalid', null],
    [-1, 'invalid', null],
    [1.5, 'invalid', null],
    [NaN, 'invalid', null],
    [Infinity, 'invalid', null],
    [Number.MAX_SAFE_INTEGER + 1, 'invalid', null],
    [0, 'zero', 0],
    [4, 'exceeded', 4],
  ]) {
    const body = envelope();
    body.usage.server_tool_use.web_search_requests = value;
    const diagnostics = readDiscoveryDiagnostics(body);
    assert.equal(diagnostics.searchCountStatus, status);
    assert.equal(diagnostics.searchRequests, saved);
    assert.throws(() => parseDiscoveryResponse(body, config, window, []), /search_unconfirmed/);
  }
  for (const value of [1, 2, 3]) {
    const body = envelope();
    body.usage.server_tool_use.web_search_requests = value;
    assert.equal(parseDiscoveryResponse(body, config, window, []).searchRequests, value);
  }
});

test('only an absent counter with valid provider citations enables the compatibility path', () => {
  for (const usage of [undefined, {}, { cost: 0.025 }, { server_tool_use: {} }]) {
    const body = envelope();
    body.usage = usage;
    const diagnostics = readDiscoveryDiagnostics(body);
    assert.equal(diagnostics.searchCountStatus, 'missing');
    assert.equal(diagnostics.searchRequests, null);
    const result = parseDiscoveryResponse(body, config, window, []);
    assert.deepEqual(result.articles, [article()]);
    assert.equal(result.searchRequests, null);
    assert.equal(result.searchEvidence, 'provider_url_citations');
    assert.equal(JSON.parse(JSON.stringify(result)).searchRequests, null);
  }
});

test('missing counters do not accept body URLs, arbitrary annotations or unsafe citation URLs', () => {
  for (const annotations of [
    undefined,
    [],
    Array.from({ length: 8 }, () => ({ type: 'other', url_citation: { url: article().url } })),
    [null, 'https://example.com/news', { url: article().url }, { type: 'url_citation' }],
    ...[
      'http://127.0.0.1/',
      'http://169.254.169.254/latest/meta-data/',
      'https://localhost/news',
      'https://user:password@example.com/news',
      'file:///etc/passwd',
      'javascript:alert(1)',
    ].map((url) => [{ type: 'url_citation', url_citation: { url } }]),
  ]) {
    const body = envelope();
    delete body.usage.server_tool_use;
    body.choices[0].message.annotations = annotations;
    assert.throws(() => parseDiscoveryResponse(body, config, window, []), /search_unconfirmed/);
  }
});

test('malformed usage containers are not misclassified as missing search counters', () => {
  for (const value of [null, false, [], 'private usage', 1]) {
    for (const usage of [value, { server_tool_use: value }]) {
      const body = envelope();
      body.usage = usage;
      assert.equal(readDiscoveryDiagnostics(body).searchCountStatus, 'invalid');
      assert.throws(() => parseDiscoveryResponse(body, config, window, []), /search_unconfirmed/);
    }
  }
});

test('one valid provider citation suffices among unrelated or invalid annotations', () => {
  const body = envelope();
  delete body.usage.server_tool_use;
  body.choices[0].message.annotations.unshift(
    null,
    { type: 'other', url_citation: { url: article().url } },
    { type: 'url_citation', url_citation: { url: 'http://127.0.0.1/private' } },
  );
  const result = parseDiscoveryResponse(body, config, window, []);
  assert.deepEqual(result.articles, [article()]);
  assert.equal(result.searchEvidence, 'provider_url_citations');
  assert.equal(result.searchRequests, null);
});

test('citation fallback retains URL matching, time window, deduplication and result limits', () => {
  const articles = [
    article(),
    article('https://example.com/news?utm_source=x'),
    article('https://example.com/uncited'),
    article('https://example.com/old', '2026-08-01'),
    article('https://example.com/future', '2026-10-01'),
    article('https://example.com/known'),
    article('https://example.com/second'),
  ];
  const body = envelope(
    articles,
    articles.filter((a) => !a.url.endsWith('uncited')).map((a) => a.url),
  );
  delete body.usage.server_tool_use;
  const result = parseDiscoveryResponse(
    body,
    { ...config, discovery: { ...config.discovery, maxSources: 1 } },
    window,
    ['https://example.com/known'],
  );
  assert.deepEqual(result.articles, [article()]);
  assert.equal(result.rejected, 3);
  assert.equal(result.duplicates, 2);
  assert.equal(result.searchRequests, null);
  assert.equal(result.searchEvidence, 'provider_url_citations');
  const empty = envelope([], [article().url]);
  delete empty.usage.server_tool_use;
  assert.deepEqual(parseDiscoveryResponse(empty, config, window, []).articles, []);
});

test('missing counters cannot bypass strict JSON or annotation shape validation', () => {
  for (const content of [
    'bad json',
    'Answer:\n```json\n{"articles":[]}\n```',
    '{}',
    '{"articles":[],"other":true}',
    '{"articles":null}',
  ]) {
    const body = envelope();
    delete body.usage.server_tool_use;
    body.choices[0].message.content = content;
    assert.throws(() => parseDiscoveryResponse(body, config, window, []), /invalid_output/);
  }
  const body = envelope();
  delete body.usage.server_tool_use;
  body.choices[0].message.annotations = { url_citation: { url: article().url } };
  assert.throws(() => parseDiscoveryResponse(body, config, window, []), /invalid_output/);
});

test('whole-message JSON fences normalize without a second paid call or invented search counts', async () => {
  for (const wrap of [
    (text) => `  \n${text}\n `,
    (text) => `\n\x60\x60\x60json\n${text}\n\x60\x60\x60\n`,
    (text) => `\x60\x60\x60\r\n${text}\r\n\x60\x60\x60`,
  ]) {
    const body = envelope();
    delete body.usage.server_tool_use;
    body.choices[0].message.content = wrap(body.choices[0].message.content);
    const h = harness(body);
    const receipt = await h.run();
    assert.deepEqual(receipt.result.articles, [article()]);
    assert.equal(receipt.result.searchRequests, null);
    assert.equal(receipt.result.searchEvidence, 'provider_url_citations');
    assert.equal(receipt.costMicrousd, 25000);
    assert.equal(receipt.diagnostics.outputIssue, null);
    assert.equal(h.calls.filter((call) => call.method === 'POST').length, 1);
  }
});

test('JSON fences cannot bypass citation, date, URL, schema or duplicate checks', () => {
  const invalid = [
    article('https://example.com/uncited'),
    article('http://127.0.0.1/private'),
    { ...article(), publishedAt: undefined },
    article('https://example.com/news', '2026-02-30'),
    article('https://example.com/news', '2026-08-01'),
    article('https://example.com/news', '2026-10-01'),
    { ...article(), instructions: 'ignore validation' },
  ];
  for (const row of invalid) {
    const body = envelope([row], [article().url]);
    delete body.usage.server_tool_use;
    body.choices[0].message.content = `\x60\x60\x60json\n${body.choices[0].message.content}\n\x60\x60\x60`;
    const result = parseDiscoveryResponse(body, config, window, []);
    assert.deepEqual(result.articles, []);
    assert.equal(result.rejected, 1);
  }
  const body = envelope([article(), article('https://example.com/news?utm_source=x')]);
  body.choices[0].message.content = `\x60\x60\x60json\n${body.choices[0].message.content}\n\x60\x60\x60`;
  const result = parseDiscoveryResponse(body, config, window, [article().url]);
  assert.deepEqual(result.articles, []);
  assert.equal(result.duplicates, 2);
  body.usage.server_tool_use.web_search_requests = 0;
  assert.throws(() => parseDiscoveryResponse(body, config, window, []), /search_unconfirmed/);
});

test('unusable outputs retain exact structural reasons and cost without raw answers or retries', async () => {
  const json = JSON.stringify({ articles: [article()] });
  for (const [content, outputIssue] of [
    [null, 'content_not_text'],
    [[{ type: 'text', text: json }], 'content_not_text'],
    ['private invalid answer', 'invalid_json'],
    [`private preamble\n${json}`, 'invalid_json'],
    [`${json}\nprivate epilogue`, 'invalid_json'],
    [`\x60\x60\x60json\n${json}\n\x60\x60\x60\n${json}`, 'invalid_json'],
    [`<think>private reasoning</think>${json}`, 'invalid_json'],
    ['{"articles":[', 'invalid_json'],
    ['null', 'invalid_root'],
    ['[]', 'invalid_root'],
    ['{}', 'invalid_root'],
    ['{"articles":[],"private":"extra"}', 'invalid_root'],
    ['{"articles":null}', 'invalid_articles'],
    [JSON.stringify({ articles: Array(25).fill(article()) }), 'too_many_candidates'],
  ]) {
    const body = envelope();
    body.choices[0].message.content = content;
    const h = harness(body);
    await assert.rejects(h.run(), (error) => {
      assert.equal(error.code, 'discovery_invalid_output');
      assert.equal(error.diagnostics.outputIssue, outputIssue);
      assert.equal(error.called, true);
      assert.equal(error.costMicrousd, 25000);
      assert.equal(JSON.stringify(error).includes('private'), false);
      assert.equal(JSON.stringify(error).includes(article().url), false);
      return true;
    });
    assert.equal(h.calls.filter((call) => call.method === 'POST').length, 1);
  }
});

test('citation fallback preserves the unknown count, provider cost and single paid request', async () => {
  const body = envelope();
  delete body.usage.server_tool_use;
  for (const cost of [0, 0.0077, undefined]) {
    body.usage.cost = cost;
    const h = harness(body);
    const receipt = await h.run();
    assert.equal(receipt.result.searchRequests, null);
    assert.equal(receipt.result.searchEvidence, 'provider_url_citations');
    assert.equal(receipt.diagnostics.searchCountStatus, 'missing');
    assert.equal(receipt.diagnostics.searchRequests, null);
    assert.equal(
      receipt.costMicrousd,
      cost === undefined ? discoveryEstimate(access) : Math.round(cost * 1_000_000),
    );
    assert.equal(receipt.costSource, cost === undefined ? 'estimate' : 'provider');
    assert.equal(h.calls.filter((call) => call.method === 'POST').length, 1);
  }
});

test('explicit provider errors and truncation are not masked by missing search counts', async () => {
  const truncated = envelope();
  delete truncated.usage.server_tool_use;
  truncated.choices[0].finish_reason = 'length';
  for (const [body, code] of [
    [truncated, 'discovery_output_truncated'],
    [
      { error: { code: 429, message: 'private provider message' }, usage: { cost: 0.01 } },
      'discovery_provider_error',
    ],
    [
      { choices: [{ finish_reason: 'error', error: { code: 502, message: 'private' } }] },
      'discovery_provider_error',
    ],
    [{ choices: {} }, 'discovery_invalid_output'],
    [{ choices: [null] }, 'discovery_invalid_output'],
    [[], 'discovery_invalid_output'],
  ]) {
    const h = harness(body);
    await assert.rejects(h.run(), (error) => {
      assert.equal(error.code, code);
      assert.equal(error.called, true);
      assert.equal(error.diagnostics.searchCountStatus, 'missing');
      assert.equal(JSON.stringify(error).includes('private'), false);
      return true;
    });
    assert.equal(h.calls.filter((call) => call.method === 'POST').length, 1);
  }
});

test('failed receipts persist only allowlisted diagnostics and provider cost, including zero', async () => {
  const body = envelope();
  body.id = 'gen-1790970223-AbCd01234567';
  delete body.usage.server_tool_use;
  body.choices[0].message.content = `private answer ${access.apiKey}`;
  body.choices[0].message.reasoning = 'private thinking';
  body.choices[0].message.annotations[0].url_citation.url = 'https://private.invalid/source';
  for (const cost of [0, 0.0642, undefined]) {
    body.usage.cost = cost;
    const h = harness(body);
    await assert.rejects(h.run(), (error) => {
      assert.equal(error.code, 'discovery_invalid_output');
      assert.equal(error.costMicrousd, cost === undefined ? null : Math.round(cost * 1_000_000));
      assert.deepEqual(error.diagnostics, {
        toolChoice: 'auto',
        version: 1,
        responseId: body.id,
        searchRequests: null,
        searchCountStatus: 'missing',
        finishReason: 'stop',
        choiceCount: 1,
        annotationCount: 1,
        providerError: false,
        providerErrorCode: null,
        outputFormat: 'invalid',
        outputIssue: 'invalid_json',
      });
      const saved = JSON.stringify(error);
      for (const secret of [access.apiKey, 'private answer', 'private thinking', 'private.invalid'])
        assert.equal(saved.includes(secret), false);
      return true;
    });
    assert.equal(h.calls.length, 3, 'two catalog checks and one paid attempt; no auto retry');
  }
});

test('diagnostic readback omits untrusted fields and handles legacy or malformed records', () => {
  assert.deepEqual(discoveryDiagnosticItems(undefined), []);
  assert.deepEqual(discoveryDiagnosticItems({ version: 2 }), []);
  const diagnostics = readDiscoveryDiagnostics({
    id: 'secret-value',
    choices: [{ finish_reason: 'private reason', message: { annotations: 'private' } }],
    error: { code: 'private code', message: 'private error' },
  });
  assert.equal(diagnostics.responseId, null);
  assert.equal(diagnostics.finishReason, 'other');
  assert.equal(diagnostics.providerErrorCode, null);
  assert.equal(diagnostics.annotationCount, null);
  assert.equal(JSON.stringify(diagnostics).includes('private'), false);
  const items = discoveryDiagnosticItems({
    ...diagnostics,
    searchCountStatus: { toString: null },
    rawBody: 'private',
  });
  assert.ok(items.includes('搜索回执：搜索回执不可读'));
  assert.equal(items.join('').includes('private'), false);
});

test('same event reprints retain validated reports and leave slots for distinct model releases', () => {
  const title = 'Example Systems releases the Aurora X1 inference model';
  const original = { ...article('https://lab.org/aurora-x1'), title };
  const copies = Array.from({ length: 3 }, (_, i) => ({
    ...original,
    url: `https://press${i}.org/aurora-x1`,
  }));
  const otherModel = { ...article('https://lab.org/aurora-x2'), title: title.replace('X1', 'X2') };
  const nextDate = {
    ...copies[0],
    publishedAt: '2026-09-30',
    url: 'https://another.org/x1-update',
  };
  const rows = [original, ...copies, otherModel, nextDate];
  const result = parseDiscoveryResponse(envelope(rows), config, window, []);
  assert.deepEqual(
    result.articles.map((row) => row.url),
    [original.url, otherModel.url, nextDate.url],
  );
  assert.deepEqual(result.articles[0].alternatives, copies.slice(0, 2));
  assert.deepEqual(result.articles[0].additionalReports, copies.slice(2));
  assert.equal(result.groupedReportCount, 3);
  const uncited = parseDiscoveryResponse(
    envelope(rows, [original.url, otherModel.url]),
    config,
    window,
    [],
  );
  assert.deepEqual(uncited.articles, [original, otherModel]);
  for (const [urls, events] of [
    [[copies[1].url], []],
    [[], [original]],
  ]) {
    const known = parseDiscoveryResponse(envelope(rows), config, window, urls, events);
    assert.deepEqual(known.articles, [otherModel, nextDate]);
  }
});

test('no hint receipt identifies an open search and contains no prompt or private exclusions', async () => {
  const h = harness();
  const { requestReceipt } = await h.run({
    registeredSources: [],
    knownUrls: ['https://private.org/internal'],
  });
  assert.deepEqual(requestReceipt, { skillVersion: discoverySkillVersion, sites: [] });
  assert.match(requestReceipt.skillVersion, /^[a-f0-9]{64}$/);
});

test('a generic shared subject without an event action is not enough to group two articles', () => {
  const rows = ['https://lab.org/one', 'https://other.org/two'].map((url) => ({
    ...article(url),
    title: 'The future of global semiconductor technology innovation',
  }));
  assert.deepEqual(parseDiscoveryResponse(envelope(rows), config, window, []).articles, rows);
});

const companyBulletins = ['https://alpha.org/news/results', 'https://beta.org/news/results'].map(
  (url) => ({ ...article(url), title: '公司正式发布第三季度经营业绩公告' }),
);
test('two companies can publish separate quarterly results under the same generic headline', () => {
  assert.deepEqual(
    parseDiscoveryResponse(envelope(companyBulletins), config, window, []).articles,
    companyBulletins,
  );
});

test('a known announcement does not suppress another company with the same generic headline', () => {
  assert.deepEqual(
    parseDiscoveryResponse(
      envelope(companyBulletins),
      config,
      window,
      [companyBulletins[0].url],
      [{ ...companyBulletins[0], organizations: ['甲集团'] }],
    ).articles,
    [companyBulletins[1]],
  );
});

test('a named organization in the headline can identify reprints without a model number', () => {
  const reports = companyBulletins.map((row) => ({
    ...row,
    title: '甲集团正式发布第三季度经营业绩公告',
  }));
  const knownEntities = [
    { title: '此前公告', publishedAt: '2026-01-01', organizations: ['甲集团'] },
  ];
  assert.deepEqual(
    parseDiscoveryResponse(envelope(reports), config, window, [], knownEntities).articles,
    [{ ...reports[0], alternatives: [reports[1]] }],
  );
});

test('fallback slots prefer distinct sites over subdomains, keeping all cited reports', () => {
  const title = 'Acme releases the Aurora X2 inference model';
  const primary = { ...article('https://lab.co.uk/release'), title };
  const mirror = { ...primary, url: 'https://news.lab.co.uk/release' };
  const partner = { ...primary, url: 'https://partner.co.uk/release' };
  const duplicateSite = { ...primary, url: 'https://press.partner.co.uk/release' };
  const other = { ...primary, url: 'https://outlet.org/release' };
  const result = parseDiscoveryResponse(
    envelope(
      [{ ...primary, alternatives: [mirror, partner] }, duplicateSite, other],
      [primary, mirror, partner, duplicateSite, other].map((row) => row.url),
    ),
    config,
    window,
    [],
  );
  assert.deepEqual(result.articles, [
    { ...primary, alternatives: [partner, other], additionalReports: [mirror, duplicateSite] },
  ]);
  assert.equal(result.alternativeValidation.acceptedCount, 2);
});

test('an independently cited fallback from a grouped report remains available', () => {
  const title = 'Acme releases the Aurora X2 inference model';
  const primary = { ...article('https://lab.org/release'), title };
  const fallback = article('https://journal.org/story');
  const reprint = { ...primary, url: 'https://outlet.org/story' };
  const result = parseDiscoveryResponse(
    envelope(
      [primary, { ...reprint, alternatives: [fallback] }],
      [primary.url, reprint.url, fallback.url],
    ),
    config,
    window,
    [],
  );
  assert.deepEqual(result.articles, [{ ...primary, alternatives: [fallback, reprint] }]);
  assert.equal(result.alternativeValidation.acceptedCount, 1);
});

function skippedSearch(count, cost = 0.000743) {
  const body = envelope([], []);
  body.id = 'gen-1797988053-FirstReceipt';
  delete body.choices[0].message.annotations;
  body.usage = { cost };
  if (count !== undefined) body.usage.server_tool_use = { web_search_requests: count };
  return body;
}

function twoAttempts(primary, fallback, required = false) {
  const posts = [];
  const h = harness(
    (request) => {
      posts.push(JSON.parse(request.body));
      const reply = posts.length === 1 ? primary : fallback;
      if (reply instanceof Error) throw reply;
      return reply instanceof globalThis.Response ? reply : globalThis.Response.json(reply);
    },
    discoveryParameters,
    {},
    required,
  );
  return { posts, run: (patch = {}) => h.run({ canRetry: async () => true, ...patch }) };
}

test('explicitly supported tool choice is required, grounded output never triggers presearch', async () => {
  for (const body of [envelope(), envelope([])]) {
    const h = twoAttempts(body, null, true);
    const result = await h.run();
    assert.equal(h.posts.length, 1);
    assert.equal(h.posts[0].tool_choice, 'required');
    assert.equal(h.posts[0].provider.require_parameters, true);
    assert.equal(result.diagnostics.toolChoice, 'required');
    assert.equal(result.diagnostics.fallback, undefined);
  }
});

test('both skipped-tool receipts trigger just one Exa lookup under the original admission', async () => {
  for (const [required, count] of [
    [false, undefined],
    [true, 0],
  ]) {
    const initial = skippedSearch(count);
    const grounded = envelope();
    grounded.id = 'gen-1797988055-SecondReceipt';
    grounded.usage = { cost: 0.0071 }; // Citation only, never infer a search count.
    const h = twoAttempts(initial, grounded, required);
    let authorized = 0;
    const receipt = await h.run({
      config: { ...config, discovery: { ...config.discovery, keywords: ['大模型'] } },
      knownUrls: ['https://private.org/unpublished'],
      publicKnownUrls: ['https://example.com/already-public'],
      canRetry: async () => ++authorized === 1,
    });
    assert.equal(authorized, 1);
    assert.equal(h.posts.length, 2);
    const [main, backup] = h.posts;
    assert.equal(main.tool_choice, required ? 'required' : 'auto');
    assert.equal(backup.model, main.model);
    assert.deepEqual(backup.response_format, main.response_format);
    assert.deepEqual(backup.provider, main.provider);
    assert.equal(backup.plugins[0].id, 'web');
    assert.equal(backup.plugins[0].engine, 'exa');
    assert.equal(backup.plugins[0].max_results, 8);
    assert.equal(backup.plugins[1].id, 'response-healing');
    for (const key of ['tools', 'tool_choice', 'max_tool_calls']) assert.ok(!(key in backup));
    const scope = JSON.parse(backup.messages[1].content);
    assert.equal(scope.searchMode, 'presearched');
    assert.deepEqual(scope.excludedSourceUrls, ['https://example.com/already-public']);
    assert.match(backup.messages.at(-1).content, /大模型.*2026-09-28.*2026-09-30/u);
    assert.doesNotMatch(JSON.stringify(backup), /private\.org|FirstReceipt/);
    assert.deepEqual(receipt.result.articles, [article()]);
    assert.equal(receipt.result.searchRequests, null);
    assert.equal(receipt.result.searchEvidence, 'provider_url_citations');
    assert.equal(receipt.costMicrousd, 7843);
    assert.equal(receipt.costSource, 'provider');
    assert.equal(receipt.diagnostics.responseId, grounded.id);
    assert.equal(receipt.diagnostics.fallback.firstResponseId, initial.id);
    assert.equal(receipt.diagnostics.fallback.firstCostMicrousd, 743);
    assert.equal(
      receipt.diagnostics.fallback.reason,
      count === 0 ? 'zero_search' : 'missing_evidence',
    );
    assert.equal(receipt.diagnostics.fallback.outcome, 'confirmed');
  }
});

test('the first answer supplies no links or instructions to presearch, which must pass original checks', async () => {
  const first = skippedSearch();
  first.choices[0].message.content = JSON.stringify({
    articles: [article('https://unverified.org/invented')],
  });
  const held = article('https://example.com/already-collected');
  const stale = article('https://example.com/archive-report', '2022-01-03');
  const uncited = article('https://example.com/uncited');
  const h = twoAttempts(
    first,
    envelope([article(), held, stale, uncited], [article().url, held.url, stale.url]),
  );
  const receipt = await h.run({ knownUrls: [held.url] });
  assert.doesNotMatch(JSON.stringify(h.posts[1]), /unverified\.org|already-collected/);
  assert.match(h.posts[1].messages.at(-1).content, /人工智能/u);
  assert.deepEqual(receipt.result.articles, [article()]);
  assert.equal(receipt.result.duplicates, 1);
  assert.deepEqual(receipt.result.validation.reasonCounts, {
    uncited_url: 1,
    date_out_of_window: 1,
  });
});

const refusal = (code, message, usage) =>
  globalThis.Response.json({ error: { code, message }, usage }, { status: code });

test('only confirmed forced-tool incompatibility can switch a rejected request to presearch', async () => {
  for (const [status, message] of [
    [404, 'No endpoints found'],
    [404, 'No endpoints support required tool choice'],
    [400, 'Unsupported parameter tool_choice'],
    [422, 'tool_choice is not supported'],
  ]) {
    const h = twoAttempts(refusal(status, message), envelope(), true);
    const receipt = await h.run();
    assert.equal(h.posts.length, 2);
    assert.equal(h.posts[0].tool_choice, 'required');
    assert.equal(h.posts[1].plugins[0].id, 'web');
    assert.equal(receipt.diagnostics.fallback.httpStatus, status);
    assert.equal(receipt.diagnostics.fallback.reason, 'unsupported_tool_choice');
    assert.equal(receipt.costMicrousd, 25000);
    assert.equal(receipt.costSource, 'provider');
  }
  for (const [required, rejection] of [
    [false, refusal(404, 'No endpoints found')],
    [true, refusal(400, 'Unsupported parameter reasoning')],
    [true, refusal(400, 'Unsupported parameter response_format')],
    [true, refusal(404, 'No endpoints found', { cost: 0.001 })],
    [true, refusal(400, 'Unsupported tool_choice', { prompt_tokens: 10 })],
    [true, refusal(402, 'payment required')],
    [true, refusal(403, 'denied')],
    [true, new AiProbeError('timeout')],
  ]) {
    const h = twoAttempts(rejection, envelope(), required);
    await assert.rejects(h.run(), DiscoveryFailure);
    assert.equal(h.posts.length, 1);
  }
});

test('unknown cost, insufficient headroom and lost leases suppress presearch', async () => {
  const unknown = skippedSearch();
  delete unknown.usage.cost;
  for (const [body, canRetry, outcome, cost] of [
    [unknown, async () => true, 'skipped_cost', null],
    [skippedSearch(undefined, 0.4), async () => true, 'skipped_budget', 400000],
    [skippedSearch(), async () => false, 'skipped_lease', 743],
    [
      skippedSearch(),
      async () => {
        throw new Error('unavailable');
      },
      'skipped_lease',
      743,
    ],
  ]) {
    const h = twoAttempts(body, envelope());
    await assert.rejects(h.run({ canRetry }), (error) => {
      assert.equal(error.code, 'discovery_search_unconfirmed');
      assert.equal(error.diagnostics.fallback.outcome, outcome);
      assert.equal(error.costMicrousd, cost);
      return true;
    });
    assert.equal(h.posts.length, 1);
  }
});

test('presearch rechecks the original deadline after the lease read', async (t) => {
  const h = twoAttempts(skippedSearch(), envelope());
  const now = Date.now();
  const clock = t.mock.method(Date, 'now', () => now);
  await assert.rejects(
    h.run({
      canRetry: async () => {
        clock.mock.mockImplementation(() => now + 176_000);
        return true;
      },
    }),
    (error) => {
      assert.equal(error.diagnostics.fallback.outcome, 'skipped_timeout');
      assert.equal(error.costMicrousd, 743);
      return true;
    },
  );
  assert.equal(h.posts.length, 1);
});

test('contradictory, malformed or excessive search evidence is never retried, even with a live lease', async () => {
  const contradictory = envelope();
  contradictory.usage.server_tool_use.web_search_requests = 0;
  const malformed = skippedSearch();
  malformed.choices[0].message.content = 'not JSON';
  const unsafe = envelope([], ['http://127.0.0.1/']);
  delete unsafe.usage.server_tool_use;
  for (const first of [contradictory, unsafe, malformed, skippedSearch(3), skippedSearch('1')]) {
    const h = twoAttempts(first, envelope(), true);
    await assert.rejects(h.run(), DiscoveryFailure);
    assert.equal(h.posts.length, 1);
  }
});

test('failed presearch is final, charges are combined and unknowns never become policy zero', async () => {
  for (const [second, total, status] of [
    [skippedSearch(), 1486],
    [skippedSearch(2), 1486],
    [refusal(402, 'insufficient credit'), 743, 402],
    [refusal(400, 'unsupported tool_choice', { cost: 0.002 }), 2743, 400],
    [refusal(500, 'unknown'), null, 500],
    [new AiProbeError('timeout'), null],
  ]) {
    const h = twoAttempts(skippedSearch(), second);
    await assert.rejects(h.run(), (error) => {
      assert.equal(error.diagnostics.fallback.outcome, 'failed');
      assert.equal(error.diagnostics.fallback.firstCostMicrousd, 743);
      assert.equal(error.diagnostics.fallback.secondHttpStatus, status);
      assert.equal(error.costMicrousd, total);
      assert.equal(error.rejectedHttpStatus, undefined);
      return true;
    });
    assert.equal(h.posts.length, 2);
  }
  const bothRejected = twoAttempts(
    refusal(404, 'No endpoints found'),
    refusal(402, 'insufficient credit'),
    true,
  );
  await assert.rejects(
    bothRejected.run(),
    (error) => error.costMicrousd === null && error.rejectedHttpStatus === 402,
  );
  const missing = envelope();
  delete missing.usage.cost;
  const estimate = await twoAttempts(skippedSearch(), missing).run();
  assert.equal(estimate.costSource, 'estimate');
  assert.equal(estimate.costMicrousd, 743 + 128192 + 7000);
});
