import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath, URL } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import test from 'node:test';
import { build } from 'esbuild';

const reportId = '11111111-1111-4111-8111-111111111111';
const reportHref = `/topics/topic-ai/editions/${reportId}`;

function publishedInsight() {
  return {
    id: reportId,
    published_at: '2026-09-27T10:00:00.000Z',
    result: {
      kind: 'topic_insight',
      topicIds: ['topic-ai', 'topic-security', 'topic-unknown'],
      windowStart: '2026-08-28T00:00:00.000Z',
      windowEnd: '2026-09-27T00:00:00.000Z',
      generatedAt: '2026-09-26T12:00:00.000Z',
      inputs: [{ id: 'signal-one' }, { id: 'signal-two' }],
      report: {
        title: '合成专题报告：智能体安全',
        summary: '合成摘要：两条公开信号指向同一问题。',
        sections: [
          {
            heading: '证据与判断',
            body: '这只是测试正文，不代表真实发布。',
            signalIds: ['signal-one', 'signal-two'],
          },
        ],
        uncertainties: ['样本量有限。'],
      },
    },
  };
}

const state = {
  topics: [
    {
      frontMatter: { id: 'topic-ai', title: '人工智能' },
      summary: '持续跟踪人工智能。',
    },
    {
      frontMatter: { id: 'topic-security', title: '人工智能安全' },
      summary: '持续跟踪人工智能安全。',
    },
  ],
  signals: [
    {
      id: 'signal-one',
      title: '公开证据 A',
      occurred_at: '2026-09-21T12:00:00.000Z',
      topics: ['topic-ai'],
    },
    {
      id: 'signal-two',
      title: '<script>公开证据 B</script>',
      occurred_at: '2026-09-22T12:00:00.000Z',
      topics: ['topic-ai'],
    },
  ],
  rows: [publishedInsight()],
  editorial: [
    {
      frontMatter: {
        id: 'editorial-insight',
        title: '编辑专题报告',
        date: '2026-09-20',
        topics: ['topic-ai', 'topic-security', 'topic-unknown'],
        evidence_signals: ['signal-one'],
      },
      summary: '编辑报告摘要。',
      sections: [],
    },
  ],
};

async function loadPages() {
  const compiled = await build({
    stdin: {
      contents: `
        export { default as TopicsPage } from './app/topics/page';
        export { default as InsightEdition } from './app/topics/[id]/editions/[edition]/page';
        export { default as TopicDetailPage } from './app/topics/[id]/page';
        export { default as EditorialInsightPage } from './app/insights/[id]/page';
      `,
      resolveDir: fileURLToPath(new URL('..', import.meta.url)),
      loader: 'tsx',
    },
    bundle: true,
    jsx: 'automatic',
    write: false,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    external: ['react', 'react/jsx-runtime'],
    loader: { '.module.css': 'empty' },
    plugins: [
      {
        name: 'synthetic-public-insights',
        setup(builder) {
          const fixtures = {
            'next/link': `
              import React from 'react';
              export default function Link({ prefetch, ...props }) {
                return React.createElement('a', props);
              }
            `,
            'next/navigation': `export function notFound() { throw new Error('not_found'); }`,
            '@/components/site-shell': `
              import React from 'react';
              export function SiteShell({ children }) { return React.createElement(React.Fragment, null, children); }
            `,
            '@/lib/content-runtime': `
              export const formatZhDate = (date) => date;
              export async function getTopicEntries() { return globalThis.__topicRenderTest.topics; }
              export async function getLeafTopicIds() { return new Set(globalThis.__topicRenderTest.leafTopicIds ?? ['topic-security']); }
              export async function getNonRootLeafTopicIds() { return new Set(globalThis.__topicRenderTest.trackingTopicIds ?? ['topic-security']); }
              export async function getTopicTitleMap() {
                return new Map(globalThis.__topicRenderTest.topics.map(topic => [topic.frontMatter.id, topic.frontMatter.title]));
              }
              export async function getTopicEntryById(id) {
                return globalThis.__topicRenderTest.topics.find(topic => topic.frontMatter.id === id);
              }
              export async function getInsightEntries() { return globalThis.__topicRenderTest.editorial; }
              export async function getInsightsForTopic(id) {
                return globalThis.__topicRenderTest.editorial.filter(entry => entry.frontMatter.topics.includes(id));
              }
              export async function getInsightEntryById(id) {
                return globalThis.__topicRenderTest.editorial.find(entry => entry.frontMatter.id === id);
              }
            `,
            '@/lib/seed-runtime': `
              export async function getSignalEntries() { return globalThis.__topicRenderTest.signals; }
            `,
            '@/lib/server/topic-insights': `
              export async function visibleTopicInsights() { return globalThis.__topicRenderTest.rows; }
              export async function visibleTopicInsightById(id) {
                return globalThis.__topicRenderTest.rows.find(row => row.id === id) ?? null;
              }
            `,
          };
          builder.onResolve({ filter: /.*/ }, (args) =>
            fixtures[args.path] === undefined
              ? undefined
              : { path: args.path, namespace: 'synthetic-insights' },
          );
          builder.onLoad({ filter: /.*/, namespace: 'synthetic-insights' }, (args) => ({
            contents: fixtures[args.path],
            loader: 'js',
          }));
        },
      },
    ],
  });
  const loaded = { exports: {} };
  new Function('require', 'module', 'exports', compiled.outputFiles[0].text)(
    createRequire(import.meta.url),
    loaded,
    loaded.exports,
  );
  return loaded.exports;
}

test('published report card and standalone report render one unified catalog with real evidence links', async () => {
  globalThis.__topicRenderTest = state;
  try {
    const { TopicsPage, InsightEdition, TopicDetailPage, EditorialInsightPage } = await loadPages();
    const indexHtml = renderToStaticMarkup(await TopicsPage());
    assert.match(indexHtml, new RegExp(`href="${reportHref}"`));
    assert.match(indexHtml, /合成专题报告：智能体安全/);
    assert.match(indexHtml, /合成摘要：两条公开信号指向同一问题/);
    assert.match(indexHtml, /2 条[^<]*证据/);
    assert.doesNotMatch(indexHtml, /当前|历史/);

    const detailHtml = renderToStaticMarkup(
      await InsightEdition({ params: Promise.resolve({ id: 'topic-ai', edition: reportId }) }),
    );
    assert.match(detailHtml, /<h1>合成专题报告：智能体安全<\/h1>/);
    assert.match(detailHtml, /合成摘要：两条公开信号指向同一问题/);
    assert.match(detailHtml, /<figure/);
    assert.match(detailHtml, /证据日期分布/);
    assert.match(detailHtml, /不是技术热度评分/);
    assert.match(detailHtml, /href="\/signals\/signal-one"/);
    assert.match(detailHtml, /href="\/signals\/signal-two"/);
    assert.match(detailHtml, /&lt;script&gt;公开证据 B&lt;\/script&gt;/);
    assert.doesNotMatch(detailHtml, /<script>公开证据 B<\/script>/);
    assert.doesNotMatch(detailHtml, /当前|历史/);
    const topicHtml = renderToStaticMarkup(
      await TopicDetailPage({ params: Promise.resolve({ id: 'topic-ai' }) }),
    );
    const editorialHtml = renderToStaticMarkup(
      await EditorialInsightPage({ params: Promise.resolve({ id: 'editorial-insight' }) }),
    );
    for (const html of [indexHtml, detailHtml, topicHtml, editorialHtml]) {
      const leaves = html.match(/<div[^>]*aria-label="所属专题：[^"]*"[^>]*>[\s\S]*?<\/div>/g);
      const originalScopes = html.match(
        /<div[^>]*aria-label="原生成范围（待细分）：[^"]*"[^>]*>[\s\S]*?<\/div>/g,
      );
      assert.ok(leaves?.length, 'every report path exposes its saved leaf topics');
      assert.ok(
        originalScopes?.length,
        'broad and unknown historical topics remain visible without relabelling',
      );
      for (const label of leaves) {
        assert.match(label, /人工智能安全/);
        assert.doesNotMatch(label, /topic-unknown|>人工智能</);
      }
      for (const label of originalScopes) {
        assert.match(label, />人工智能</);
        assert.match(label, /topic-unknown/);
        assert.doesNotMatch(label, /人工智能安全|跨领域|未标注专题/);
      }
    }
    for (const html of [detailHtml, editorialHtml]) {
      assert.match(html, /href="\/topics\/topic-ai"/);
      assert.match(html, /href="\/topics\/topic-security"/);
      assert.doesNotMatch(html, /href="\/topics\/topic-unknown"/);
    }
    await assert.rejects(
      InsightEdition({ params: Promise.resolve({ id: 'topic-other', edition: reportId }) }),
      /not_found/,
    );
  } finally {
    delete globalThis.__topicRenderTest;
  }
});

test('a 14-day report shows a single topic and evidence-free UTC dates on the chart', async () => {
  const snapshot = globalThis.structuredClone(state);
  const report = snapshot.rows[0].result;
  report.topicIds = ['topic-ai'];
  report.selectionReason = '两次独立试点提供了本周可比较的部署证据。';
  report.windowStart = '2026-09-13T12:00:00Z';
  report.windowEnd = '2026-09-27T12:00:00Z';
  globalThis.__topicRenderTest = snapshot;
  try {
    const { InsightEdition } = await loadPages();
    const html = renderToStaticMarkup(
      await InsightEdition({ params: Promise.resolve({ id: 'topic-ai', edition: reportId }) }),
    );
    assert.match(html, /本专题的证据覆盖/);
    assert.match(html, /本期选题理由/);
    assert.ok(html.includes(report.selectionReason));
    assert.match(html, /包含零条的日期/);
    assert.match(html, /<strong>0<\/strong><time dateTime="2026-09-24"/i);
  } finally {
    delete globalThis.__topicRenderTest;
  }
});

test('tracking topics require non-root leaves and ten distinct public signals, then fold beyond six', async () => {
  const signalOnlyTopics = Array.from({ length: 8 }, (_, index) => ({
    frontMatter: {
      id: `topic-signal-only-${index + 1}`,
      title: `仅有信号的专题 ${index + 1}`,
      parent: 'topic-ai',
    },
    summary: '已有公开信号，尚无公开报告。',
  }));
  const directoryState = globalThis.structuredClone(state);
  const excludedTopics = [
    { id: 'topic-nine', title: '只有九条信号', parent: 'topic-ai' },
    { id: 'topic-report-only', title: '只有报告', parent: 'topic-ai' },
    { id: 'topic-parent', title: '父级分类', parent: 'topic-ai' },
    { id: 'topic-root-leaf', title: '尚未细分的一级领域', parent: null },
  ];
  directoryState.topics.push(
    ...excludedTopics.map((frontMatter) => ({ frontMatter, summary: frontMatter.title })),
  );
  directoryState.leafTopicIds = [
    ...signalOnlyTopics.map((topic) => topic.frontMatter.id),
    'topic-nine',
    'topic-report-only',
    'topic-root-leaf',
  ];
  directoryState.trackingTopicIds = directoryState.leafTopicIds.filter(
    (id) => id !== 'topic-root-leaf',
  );
  // A valid non-root leaf can omit the optional Markdown parent field.
  delete signalOnlyTopics[0].frontMatter.parent;
  directoryState.topics.push(...signalOnlyTopics, {
    frontMatter: { id: 'topic-empty', title: '没有公开内容的专题' },
    summary: '没有公开信号或报告。',
  });
  directoryState.signals.push(
    ...signalOnlyTopics.flatMap((topic, index) =>
      Array.from({ length: index + 10 }, (_, signalIndex) => ({
        id: `signal-only-${index + 1}-${signalIndex + 1}`,
        title: `公开信号 ${index + 1}-${signalIndex + 1}`,
        occurred_at: '2026-09-25T12:00:00.000Z',
        topics: [topic.frontMatter.id, topic.frontMatter.id, 'topic-ai'],
      })),
    ),
  );
  const signalsFor = (id, count) =>
    Array.from({ length: count }, (_, index) => ({
      id: `${id}-signal-${index + 1}`,
      title: '公开信号',
      occurred_at: '2026-09-25T12:00:00.000Z',
      topics: [id, id, 'topic-ai'],
    }));
  directoryState.signals.push(
    ...signalsFor('topic-nine', 9),
    ...signalsFor('topic-parent', 20),
    ...signalsFor('topic-root-leaf', 20),
  );
  // Repeated labels and duplicate read rows must not push nine unique signals over the gate.
  directoryState.signals.push(...signalsFor('topic-nine', 9));
  directoryState.signals.push(
    directoryState.signals.find((signal) => signal.id === 'signal-only-1-1'),
  );
  directoryState.editorial[0].frontMatter.topics.push('topic-nine', 'topic-report-only');
  globalThis.__topicRenderTest = directoryState;
  try {
    const { TopicsPage } = await loadPages();
    const html = renderToStaticMarkup(await TopicsPage());
    const heading = html.indexOf('>跟踪专题</h2>');
    assert.ok(heading >= 0, 'the tracking topic heading remains visible');
    assert.ok(heading < html.indexOf('>洞察报告</h2>'), 'tracking cards appear before reports');
    const section = html.slice(
      html.lastIndexOf('<section', heading),
      html.indexOf('</section>', heading) + '</section>'.length,
    );
    assert.match(section, /累计至少 10 条公开信号/);
    const folded = section.match(/<details\b[^>]*>[\s\S]*?<\/details>/)?.[0];
    assert.ok(folded, 'additional tracking cards use native details');
    assert.doesNotMatch(folded.match(/^<details\b[^>]*>/)?.[0] ?? '', /\sopen(?:=|\s|>)/);
    assert.match(folded, /<summary\b[^>]*>[\s\S]*?<\/summary>/);
    const cards = (markup) => [
      ...markup.matchAll(/<a\b[^>]*href="\/topics\/([^"/?#]+)"[^>]*>[\s\S]*?<\/a>/g),
    ];
    const defaultCards = cards(section.replace(folded, ''));
    const foldedCards = cards(folded);
    assert.equal(defaultCards.length, 6, 'six cards are visible before expansion');
    assert.equal(foldedCards.length, 2, 'remaining eligible cards are inside details');
    const allCards = new Map(
      [...defaultCards, ...foldedCards].map((match) => [match[1], match[0]]),
    );
    assert.equal(allCards.size, 8, 'every eligible topic appears once');
    for (const id of ['topic-ai', 'topic-security', ...excludedTopics.map((topic) => topic.id)]) {
      assert.equal(
        allCards.has(id),
        false,
        `${id} cannot qualify through parent counts or reports`,
      );
    }
    assert.equal(allCards.has('topic-empty'), false);
    assert.doesNotMatch(section, /没有公开内容的专题/);
    const expectedCounts = [
      ...signalOnlyTopics.map((topic, index) => [topic.frontMatter.id, index + 10, 0]),
    ];
    for (const [id, signalCount, reportCount] of expectedCounts) {
      const card = allCards.get(id);
      assert.ok(card, `topic ${id} keeps its detail link`);
      const text = card.replace(/<[^>]*>/g, ' ');
      assert.match(text, new RegExp(`${signalCount}\\s*条(?:关联)?信号`));
      assert.match(text, new RegExp(`${reportCount}\\s*份(?:公开)?报告`));
    }
    assert.match(html, /合成专题报告：智能体安全/);
    assert.match(html, /编辑专题报告/);
  } finally {
    delete globalThis.__topicRenderTest;
  }
});

test('insufficient tracking evidence shows the threshold empty state and keeps report access', async () => {
  globalThis.__topicRenderTest = state;
  try {
    const { TopicsPage } = await loadPages();
    const html = renderToStaticMarkup(await TopicsPage());
    const section = html.match(
      /<section[^>]*aria-labelledby="tracking-heading"[^>]*>[\s\S]*?<\/section>/,
    )?.[0];
    assert.ok(section);
    assert.match(section, /暂无累计达到 10 条公开信号的最细分领域/);
    assert.doesNotMatch(section, /href="\/topics\//);
    assert.match(html, new RegExp(`href="${reportHref}"`));
  } finally {
    delete globalThis.__topicRenderTest;
  }
});

test('tracking card, report filter and topic detail agree on the report association', async () => {
  const directoryState = globalThis.structuredClone(state);
  directoryState.trackingTopicIds = ['topic-security'];
  directoryState.editorial = [];
  directoryState.rows[0].result.topicIds = ['topic-security'];
  directoryState.signals = Array.from({ length: 10 }, (_, index) => ({
    id: `security-signal-${index}`,
    title: '合成安全信号',
    topics: ['topic-security'],
    occurred_at: '2026-10-20T00:00:00.000Z',
  }));
  globalThis.__topicRenderTest = directoryState;
  try {
    const { TopicsPage, TopicDetailPage } = await loadPages();
    const html = renderToStaticMarkup(await TopicsPage());
    const tracking = html.match(
      /<section[^>]*aria-labelledby="tracking-heading"[^>]*>[\s\S]*?<\/section>/,
    )?.[0];
    assert.match(tracking, /href="\/topics\/topic-security"/);
    assert.match(tracking, /1 份报告/);
    assert.match(html, /人工智能安全 <span>1<\/span>/);
    assert.match(html, new RegExp(`href="/topics/topic-security/editions/${reportId}"`));
    assert.doesNotMatch(html, /尚未对应跟踪专题的报告/);
    const detail = renderToStaticMarkup(
      await TopicDetailPage({ params: Promise.resolve({ id: 'topic-security' }) }),
    );
    assert.match(detail, /1 份公开报告/);
    assert.match(detail, new RegExp(`href="/topics/topic-security/editions/${reportId}"`));
  } finally {
    delete globalThis.__topicRenderTest;
  }
});

test('legacy reports foreground only an explicit conclusion and preserve its argument and inline citations', async () => {
  const snapshot = globalThis.structuredClone(state);
  snapshot.rows[0].result.report.sections = [
    {
      heading: '反面解释与证伪条件',
      body: '反例一：数据可能受到样本选择影响。',
      signalIds: ['signal-two'],
    },
    {
      heading: '核心判断：厂商公布了产品，尚缺独立测量。',
      body: '事实：厂商披露产品（signal-one）。\n\n推断：部署可能提前。\n\n预测：需等待复测。',
      signalIds: ['signal-one'],
    },
    {
      heading: '核对样本',
      body: '事实：有一个样本。\n\n未加标签的正文。',
      signalIds: ['signal-one'],
    },
  ];
  globalThis.__topicRenderTest = snapshot;
  try {
    const { InsightEdition } = await loadPages();
    const html = renderToStaticMarkup(
      await InsightEdition({ params: Promise.resolve({ id: 'topic-ai', edition: reportId }) }),
    );
    const finding = html.match(/<section[^>]*aria-label="核心结论"[^>]*>[\s\S]*?<\/section>/)?.[0];
    assert.match(finding, /厂商公布了产品，尚缺独立测量/);
    assert.doesNotMatch(finding, /反例|未加标签/);
    assert.match(finding, /href="#analysis-2"/);
    assert.match(html, /id="analysis-2"/);
    assert.match(html, /aria-label="事实与分析"/);
    assert.match(html, /<dt>推断<\/dt><dd>部署可能提前。<\/dd>/);
    assert.match(html, /<dt>预测<\/dt><dd>需等待复测。<\/dd>/);
    assert.match(html, /aria-label="本节证据 1 · 公开证据 A"[^>]*>\[1\]<\/a>/);
    assert.match(html, /<p>未加标签的正文。<\/p>/);
    assert.equal(html.match(/需等待复测。/g).length, 1);
  } finally {
    delete globalThis.__topicRenderTest;
  }
});

test('a structured finding links facts to signals, implications and conditions; topic counts use distinct frozen inputs', async () => {
  const snapshot = globalThis.structuredClone(state);
  snapshot.signals[0].topics = ['topic-ai', 'topic-security', 'topic-security'];
  snapshot.signals.push({
    id: 'signal-three',
    title: '样本但未引用',
    occurred_at: '2026-09-20',
    topics: ['topic-security'],
  });
  snapshot.signals.push({
    id: 'signal-outsider',
    title: '不属于本报告',
    occurred_at: '2026-09-20',
    topics: ['topic-ai'],
  });
  const result = snapshot.rows[0].result;
  result.topicIds = ['topic-ai', 'topic-security'];
  result.inputs.push({ id: 'signal-three' });
  result.report.sections[0].signalIds = ['signal-one'];
  result.report.conclusions = [
    {
      claim: '线上实测与实验室样本存在差异。',
      evidence: [
        { signalId: 'signal-two', fact: '仅在实验室测试。' },
        { signalId: 'signal-one', fact: '覆盖线上流量。' },
        { signalId: 'signal-two', fact: '实验室样本量为十组。' },
      ],
      implication: '采用前需要对照测量。',
      limitation: '目前只有单个地点的数据。',
      watchFor: '在第二个地点复测并比较。',
    },
  ];
  globalThis.__topicRenderTest = snapshot;
  try {
    const { InsightEdition } = await loadPages();
    const html = renderToStaticMarkup(
      await InsightEdition({ params: Promise.resolve({ id: 'topic-ai', edition: reportId }) }),
    );
    const finding = html.match(/<section[^>]*aria-label="核心结论"[^>]*>[\s\S]*?<\/section>/)?.[0];
    for (const value of [
      '线上实测与实验室样本存在差异。',
      '仅在实验室测试。',
      '采用前需要对照测量。',
      '目前只有单个地点的数据。',
      '在第二个地点复测并比较。',
    ])
      assert.ok(finding.includes(value));
    const sources = [...finding.matchAll(/<li>([\s\S]*?)<\/li>/g)].map((match) => match[1]);
    assert.equal(sources.length, 2);
    assert.match(sources[0], /仅在实验室测试。/);
    assert.match(sources[0], /实验室样本量为十组。/);
    assert.equal(sources[0].match(/href="\/signals\/signal-two"/g)?.length, 1);
    assert.match(sources[1], /覆盖线上流量。/);
    assert.match(sources[1], /href="\/signals\/signal-one"/);
    assert.ok(html.indexOf('核心结论') < html.indexOf('报告摘要'));
    const coverage = html.match(/<figure[^>]*>[\s\S]*?各专题的证据覆盖[\s\S]*?<\/figure>/)?.[0];
    assert.match(coverage, /本次分析共纳入 3 条信号/);
    const rows = [...coverage.matchAll(/<details[^>]*>([\s\S]*?)<\/details>/g)].map(
      (match) => match[1],
    );
    assert.match(
      rows.find((row) => row.includes('人工智能安全')),
      /引用 1 \/ 样本 2/,
    );
    assert.match(
      rows.find((row) => !row.includes('人工智能安全')),
      /引用 2 \/ 样本 2/,
    );
    assert.doesNotMatch(coverage, /signal-outsider|signal-three/);
  } finally {
    delete globalThis.__topicRenderTest;
  }
});
