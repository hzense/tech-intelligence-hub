import assert from 'node:assert/strict';
import test from 'node:test';

import { rankSearchDocuments } from '@hzense/search/ranking';
import { getInsightEntries, getTopicEntries, getTopicTitleMap } from '../lib/content-runtime.ts';
import { formatEntityType, resourceHref } from '../lib/resource-presentation.ts';
import {
  getSearchDocumentProjections,
  rankVisibleResourceResults,
  rankVisibleTopicInsightResults,
} from '../lib/search-runtime.ts';
import {
  getResourceEntries,
  getSeedEntityMap,
  getSeedSourceMap,
  getSignalEntries,
} from '../lib/seed-runtime.ts';
import { signalEventTypeKeywords } from '../lib/signal-event-type.ts';

const documents = [
  {
    id: 'title-match',
    type: 'insight',
    title: 'AI 安全边界',
    summary: '智能体权限控制',
    href: '/insights/title-match',
    keywords: '安全',
    body: '',
  },
  {
    id: 'body-match',
    type: 'topic',
    title: '技术洞察',
    summary: '技术变化',
    href: '/topics/body-match',
    keywords: '',
    body: 'AI 安全边界正在扩大',
  },
];

function canonicalText(value) {
  return value.replace(/\r\n?/g, '\n').trim();
}

function canonicalKeywords(parts) {
  return canonicalText(parts.join(' ')).replace(/\s+/g, ' ');
}

function canonicalIds(values) {
  return [...new Set(values.map(canonicalText))].sort();
}

function expectedTopicKeywords(ids, topicTitleMap) {
  return ids.map((id) => `${id} ${topicTitleMap.get(id) ?? ''}`).join(' ');
}

test('ranks title matches above body-only matches', () => {
  const results = rankSearchDocuments(documents, 'AI 安全');

  assert.deepEqual(
    results.map((result) => result.id),
    ['title-match', 'body-match'],
  );
  assert.ok(results[0].score > results[1].score);
});

test('requires every normalized query term and respects type filters', () => {
  assert.equal(rankSearchDocuments(documents, 'AI 不存在').length, 0);
  assert.deepEqual(
    rankSearchDocuments(documents, 'ＡＩ 安全', 'topic').map((result) => result.id),
    ['body-match'],
  );
});

test('ranks only supplied, currently visible topic reports with their real detail URL', () => {
  const rows = [
    {
      id: 'published-edition-1',
      published_at: '2026-09-26T14:00:00.000Z',
      result: {
        topicIds: ['topic-ai-security'],
        report: {
          title: '安全边界研判',
          summary: '多方信号显示防护要求提高。',
          sections: [{ heading: '证据变化', body: '模型部署提出新的评估门槛。' }],
          uncertainties: ['覆盖范围仍有限。'],
        },
      },
    },
  ];
  const titles = new Map([['topic-ai-security', 'AI 安全']]);
  const byTitle = rankVisibleTopicInsightResults(rows, '安全边界', titles);
  assert.equal(byTitle.length, 1);
  assert.deepEqual(
    {
      id: byTitle[0].id,
      type: byTitle[0].type,
      href: byTitle[0].href,
      date: byTitle[0].date,
      title: byTitle[0].title,
      summary: byTitle[0].summary,
    },
    {
      id: 'published-topic-insight-published-edition-1',
      type: 'insight',
      href: '/topics/topic-ai-security/editions/published-edition-1',
      date: '2026-09-26',
      title: '安全边界研判',
      summary: '多方信号显示防护要求提高。',
    },
  );
  assert.equal(rankVisibleTopicInsightResults(rows, '评估门槛', titles).length, 1);
  assert.equal(rankVisibleTopicInsightResults(rows, 'AI 安全', titles).length, 1);
  rows[0].result.report.conclusions = [
    {
      claim: '部署已经进入试点。',
      implication: '运营者需要核对接入成本。',
      limitation: '证据来自单个试点。',
      watchFor: '观察后续验收记录。',
      evidence: [{ signalId: 'example', fact: '首批设备已交付。' }],
    },
  ];
  for (const phrase of ['进入试点', '接入成本', '单个试点', '验收记录', '首批设备']) {
    assert.equal(rankVisibleTopicInsightResults(rows, phrase, titles).length, 1, phrase);
  }
  assert.deepEqual(rankVisibleTopicInsightResults([], '安全边界', titles), []);
});

test('resource search follows visible public directory entities, not only Seed records', () => {
  const signal = { id: 'public-signal', topics: ['topic-ai'] };
  const entries = [
    {
      id: 'company-newcomer',
      name: '新创研究所',
      type: 'institution',
      signals: [signal],
      recentCount: 1,
      latestAt: '2026-09-26T10:00:00Z',
      relatedPeople: [],
      relatedOrganizations: [],
    },
    {
      id: 'person-newcomer',
      name: '研究员甲',
      type: 'person',
      signals: [signal],
      recentCount: 1,
      latestAt: '2026-09-26T10:00:00Z',
      relatedPeople: [],
      relatedOrganizations: [],
    },
    {
      id: 'company-withdrawn',
      name: '撤回机构',
      type: 'company',
      signals: [],
      recentCount: 0,
      relatedPeople: [],
      relatedOrganizations: [],
    },
    {
      id: 'model-hidden',
      name: '非资源实体',
      type: 'model',
      signals: [signal],
      recentCount: 1,
      relatedPeople: [],
      relatedOrganizations: [],
    },
  ];
  const topicNames = new Map([['topic-ai', '人工智能']]);

  const organization = rankVisibleResourceResults(entries, '新创研究所', topicNames);
  assert.deepEqual(
    organization.map(({ id, href, date, type }) => ({ id, href, date, type })),
    [
      {
        id: 'searchdoc-resource-company-newcomer',
        href: '/resources/company-newcomer',
        date: '2026-09-26',
        type: 'resource',
      },
    ],
  );
  assert.equal(
    rankVisibleResourceResults(entries, '研究员甲', topicNames)[0]?.href,
    '/persons/person-newcomer',
  );
  assert.equal(rankVisibleResourceResults(entries, '人工智能', topicNames).length, 2);
  assert.deepEqual(rankVisibleResourceResults(entries, '撤回机构', topicNames), []);
  assert.deepEqual(rankVisibleResourceResults(entries, '非资源实体', topicNames), []);
  assert.deepEqual(
    rankVisibleResourceResults(
      entries.slice(0, 1).map((entity) => ({ ...entity, signals: [] })),
      '新创研究所',
      topicNames,
    ),
    [],
  );
});

test('assembles currently publishable projection types from the real content and seed catalogs', async () => {
  const [
    projections,
    insightEntries,
    topicEntries,
    signalEntries,
    resourceEntries,
    topicTitleMap,
    entityMap,
    sourceMap,
  ] = await Promise.all([
    getSearchDocumentProjections(),
    getInsightEntries(),
    getTopicEntries(),
    getSignalEntries(),
    getResourceEntries(),
    getTopicTitleMap(),
    getSeedEntityMap(),
    getSeedSourceMap(),
  ]);
  const projectionsByType = new Map();

  for (const projection of projections) {
    const existing = projectionsByType.get(projection.sourceType) ?? [];
    existing.push(projection);
    projectionsByType.set(projection.sourceType, existing);
  }

  const expectedSourceIdsByType = new Map([
    ['insight', insightEntries.map((entry) => entry.frontMatter.id)],
    ['topic', topicEntries.map((entry) => entry.frontMatter.id)],
    ['signal', signalEntries.map((signal) => signal.id)],
    ['resource', resourceEntries.map((resource) => resource.id)],
  ]);

  assert.deepEqual([...projectionsByType.keys()].sort(), ['resource', 'signal', 'topic']);
  assert.ok(!projectionsByType.has('daily') && !projectionsByType.has('weekly'));

  const expectedHrefPrefix = {
    insight: '/insights/',
    topic: '/topics/',
    signal: '/signals/',
    resource: '/resources/',
  };

  for (const [sourceType, prefix] of Object.entries(expectedHrefPrefix)) {
    const typedProjections = projectionsByType.get(sourceType);
    const expectedSourceIds = expectedSourceIdsByType.get(sourceType);
    if (expectedSourceIds.length === 0) {
      assert.equal(typedProjections, undefined, `retired ${sourceType} has no search projection`);
      continue;
    }
    assert.ok(typedProjections?.length > 0, `expected a real ${sourceType} projection`);
    assert.deepEqual(
      typedProjections.map((projection) => projection.sourceId).sort(),
      expectedSourceIds.sort(),
    );
    if (sourceType !== 'resource') {
      assert.ok(typedProjections.every((projection) => projection.href.startsWith(prefix)));
    }
    assert.ok(
      typedProjections.every(
        (projection) => projection.id === `searchdoc-${sourceType}-${projection.sourceId}`,
      ),
    );
  }

  assert.ok(insightEntries.every((entry) => entry.frontMatter.status === 'published'));
  assert.ok(
    topicEntries.every((entry) =>
      ['watching', 'active', 'strategic'].includes(entry.frontMatter.status),
    ),
  );
  assert.ok(
    signalEntries.every((signal) => signal.status === 'reviewed' || signal.status === 'accepted'),
  );
  assert.ok(resourceEntries.every((resource) => resource.status === 'active'));

  function projectionFor(sourceType, sourceId) {
    const projection = projectionsByType
      .get(sourceType)
      .find((candidate) => candidate.sourceId === sourceId);
    assert.ok(projection, `expected ${sourceType} projection for ${sourceId}`);
    return projection;
  }

  function assertProjectionFields(projection, expected) {
    assert.deepEqual(
      {
        title: projection.title,
        summary: projection.summary,
        keywords: projection.keywords,
        body: projection.body,
        importance: projection.importance,
        topics: projection.topics,
        entities: projection.entities,
      },
      expected,
    );
  }

  for (const entry of insightEntries) {
    const { frontMatter } = entry;
    const entities = [...(frontMatter.companies ?? []), ...(frontMatter.technologies ?? [])];
    assertProjectionFields(projectionFor('insight', frontMatter.id), {
      title: canonicalText(frontMatter.title),
      summary: canonicalText(entry.summary),
      keywords: canonicalKeywords([
        ...(frontMatter.tags ?? []),
        expectedTopicKeywords(frontMatter.topics, topicTitleMap),
        entry.sections.map((section) => section.heading).join(' '),
      ]),
      body: canonicalText(entry.body),
      importance: frontMatter.importance,
      topics: canonicalIds(frontMatter.topics),
      entities: canonicalIds(entities),
    });
  }

  for (const entry of topicEntries) {
    const { frontMatter } = entry;
    assertProjectionFields(projectionFor('topic', frontMatter.id), {
      title: canonicalText(frontMatter.title),
      summary: canonicalText(entry.summary),
      keywords: canonicalKeywords([
        ...(frontMatter.tags ?? []),
        expectedTopicKeywords([frontMatter.id], topicTitleMap),
        entry.sections.map((section) => section.heading).join(' '),
      ]),
      body: canonicalText(entry.body),
      importance: 1,
      topics: [frontMatter.id],
      entities: [],
    });
  }

  for (const signal of signalEntries) {
    assertProjectionFields(projectionFor('signal', signal.id), {
      title: canonicalText(signal.title),
      summary: canonicalText(signal.summary),
      keywords: canonicalKeywords([
        signalEventTypeKeywords(signal),
        sourceMap.get(signal.source_id)?.name ?? signal.source_id,
        expectedTopicKeywords(signal.topics, topicTitleMap),
        signal.entities.map((id) => `${id} ${entityMap.get(id)?.name ?? ''}`).join(' '),
      ]),
      body: '',
      importance: signal.importance,
      topics: canonicalIds(signal.topics),
      entities: canonicalIds(signal.entities),
    });
  }

  for (const resource of resourceEntries) {
    const typeLabel = formatEntityType(resource.type);
    const projection = projectionFor('resource', resource.id);
    assert.equal(projection.href, resourceHref(resource));
    assertProjectionFields(projection, {
      title: canonicalText(resource.name),
      summary: `${typeLabel} · HZense 活跃资源`,
      keywords: `${resource.id} ${resource.type} ${typeLabel}`,
      body: '',
      importance: 1,
      topics: [],
      entities: [resource.id],
    });
  }

  for (const sourceType of ['insight', 'signal']) {
    assert.ok(
      (projectionsByType.get(sourceType) ?? []).every((projection) =>
        /^\d{4}-\d{2}-\d{2}$/.test(projection.documentDate),
      ),
    );
  }
  assert.ok(projectionsByType.get('topic').every((projection) => projection.documentDate === null));
  assert.ok(
    projectionsByType.get('resource').every((projection) => projection.documentDate === null),
  );
});
