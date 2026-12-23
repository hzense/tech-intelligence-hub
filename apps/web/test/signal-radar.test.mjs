import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath, URL } from 'node:url';
import { build } from 'esbuild';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { buildRadarOverview } from '../lib/radar-overview.ts';
import { groupRadarEvents } from '../lib/radar-evidence.ts';
import { buildRadarHotspots } from '../lib/radar-hotspots.ts';
import { filterRadarWindow } from '../lib/radar-window.ts';
import {
  buildRadarResources,
  buildSignalRadar,
  radarRankingVersion,
} from '../lib/signal-radar-model.ts';
import { primaryNavigation } from '../lib/site-navigation.ts';

const now = new Date('2026-09-26T12:00:00.000Z');
const topics = [
  { id: 'topic-ai', name: '人工智能', parentId: null },
  { id: 'topic-models', name: '模型', parentId: 'topic-ai' },
  { id: 'topic-agents', name: '智能体', parentId: 'topic-ai' },
  { id: 'topic-tool-use', name: '工具使用', parentId: 'topic-agents' },
  { id: 'topic-agent-memory', name: '智能体记忆', parentId: 'topic-agents' },
  { id: 'topic-security', name: '安全', parentId: null },
];
const signal = (id, occurred_at = '2026-09-25T12:00:00.000Z', overrides = {}) => ({
  id,
  title: `Signal ${id}`,
  summary: `Summary ${id}`,
  occurred_at,
  captured_at: now.toISOString(),
  publication_basis: 'manual_confirmation',
  type: 'editorial',
  status: 'accepted',
  topics: ['topic-models'],
  entities: [],
  source_id: '',
  source_url: '',
  publication_revision: 1,
  public_people: [{ id: 'person-0', name: 'Ada', event_role: '' }],
  public_organizations: [{ id: 'organization-0', name: 'Lab', event_role: '' }],
  public_sources: [],
  ...overrides,
});
const legacy = (id, occurred_at = '2026-03-03T00:00:00.000Z', overrides = {}) => {
  const entry = signal(id, occurred_at, {
    type: 'product',
    importance: 4,
    confidence: 0.8,
    novelty: 0.6,
    ...overrides,
  });
  delete entry.publication_basis;
  delete entry.publication_revision;
  return entry;
};
const compute = (entries, options = {}) => buildSignalRadar(entries, topics, { now, ...options });

test('one radar includes Seed and published entries without promoting Seed review status', () => {
  const sourced = signal('sourced', '2026-08-01T00:00:00.000Z', {
    publication_basis: undefined,
    public_version: 1,
    type: 'product',
    importance: 5,
    confidence: 0.9,
    novelty: 0.7,
  });
  const result = compute([legacy('seed'), sourced, signal('manual')]);
  assert.equal(result.totalCount, 3);
  assert.equal(result.recentCount, 1);
  assert.deepEqual(
    result.latestSignals.map((item) => item.signal.id),
    ['manual', 'sourced', 'seed'],
  );
  assert.equal(result.latestSignals[0].importance, null);
  assert.equal(result.latestSignals[1].importance, 5);
  assert.equal(result.latestSignals[2].importance, 4);
  assert.equal(result.domains[0].totalCount, 3);
  assert.equal('legacy' in result.exclusions, false);
});

test('event dates define recent and prior windows while older events remain in the radar', () => {
  const result = compute([
    legacy('old', '2026-01-01T00:00:00.000Z'),
    signal('start', '2026-08-27T12:00:00.000Z'),
    signal('before', '2026-08-27T11:59:59.999Z'),
    signal('end', now.toISOString()),
    signal('future', '2026-10-01T00:00:00.000Z'),
    signal('invalid', 'not-a-date'),
  ]);
  assert.equal(result.totalCount, 3);
  assert.equal(result.recentCount, 1);
  assert.equal(result.previousCount, 1);
  assert.deepEqual(
    result.latestSignals.map((item) => item.signal.id),
    ['start', 'before', 'old'],
  );
  assert.equal(result.earliestAt, '2026-01-01T00:00:00.000Z');
  assert.equal(result.latestAt, '2026-08-27T12:00:00.000Z');
  assert.deepEqual(result.exclusions, {
    invalidDates: 1,
    futureDates: 2,
    duplicateCount: 0,
  });
});

test('revisions and exact content are deduplicated, preferring public publication over archive', () => {
  const original = signal('a');
  const updated = signal('a', undefined, { publication_revision: 2, summary: 'Updated fact' });
  const duplicate = { ...updated, id: 'b' };
  const distinct = signal('c', undefined, { title: updated.title, summary: 'Different fact' });
  const result = compute([original, updated, duplicate, distinct]);
  assert.equal(result.totalCount, 2);
  assert.equal(result.exclusions.duplicateCount, 2);
  assert.equal(result.latestSignals[0].signal.summary, 'Updated fact');

  const archived = legacy('archive', '2026-09-25T12:00:00.000Z', {
    title: 'Same event',
    summary: 'Same text',
  });
  const published = signal('published', '2026-09-25T12:00:00.000Z', {
    title: 'Same event',
    summary: 'Same text',
  });
  assert.equal(compute([archived, published]).latestSignals[0].signal.id, 'published');
});

test('all-domain counts and six-month matrix include older events, without counting sibling topics twice', () => {
  const result = compute([
    legacy('april', '2026-04-01T00:00:00.000Z'),
    legacy('august', '2026-08-01T00:00:00.000Z'),
    signal('september', '2026-09-01T00:00:00.000Z', {
      topics: ['topic-models', 'topic-agents', 'topic-security'],
    }),
    signal('latest', '2026-09-26T00:00:00.000Z'),
  ]);
  const ai = result.domains.find((domain) => domain.id === 'topic-ai');
  const security = result.domains.find((domain) => domain.id === 'topic-security');
  assert.deepEqual(
    result.months.map((month) => month.key),
    ['2026-04', '2026-05', '2026-06', '2026-07', '2026-08', '2026-09'],
  );
  assert.equal(ai.totalCount, 4);
  assert.equal(ai.recentCount, 2);
  assert.deepEqual(ai.monthlyCounts, [1, 0, 0, 0, 1, 2]);
  assert.equal(security.totalCount, 1);
  assert.equal(security.recentCount, 1);
  assert.equal(result.observedDomainCount, 2);
  assert.equal(result.focusDomains[0].id, 'topic-ai');
  assert.equal(result.rankingVersion, radarRankingVersion);
});

test('second-level bars resolve deeper topics and count each signal once per subtopic', () => {
  const result = compute([
    legacy('old-agents', '2026-04-01T00:00:00.000Z', {
      topics: ['topic-tool-use', 'topic-agent-memory'],
    }),
    signal('recent-agents', '2026-09-20T00:00:00.000Z', {
      topics: ['topic-tool-use', 'topic-agent-memory', 'topic-models'],
    }),
    legacy('root-only', '2026-06-01T00:00:00.000Z', { topics: ['topic-ai'] }),
  ]);
  const agents = result.subtopics.find((topic) => topic.id === 'topic-agents');
  const models = result.subtopics.find((topic) => topic.id === 'topic-models');
  assert.equal(result.domains.find((domain) => domain.id === 'topic-ai').totalCount, 3);
  assert.deepEqual([agents.domainName, agents.totalCount, agents.recentCount], ['人工智能', 2, 1]);
  assert.deepEqual([models.totalCount, models.recentCount], [1, 1]);
  assert.equal(result.subtopics[0].id, 'topic-agents');
});

test('radar only exposes domains and categories backed by eligible signals', () => {
  const result = compute([
    legacy('old-agents', '2026-01-01T00:00:00.000Z', {
      topics: ['topic-tool-use'],
    }),
    signal('future-security', '2026-10-01T00:00:00.000Z', {
      topics: ['topic-security'],
    }),
  ]);
  assert.deepEqual(
    result.domains.map((domain) => domain.id),
    ['topic-ai'],
  );
  assert.deepEqual(
    result.focusDomains.map((domain) => domain.id),
    ['topic-ai'],
  );
  assert.deepEqual(
    result.subtopics.map((topic) => topic.id),
    ['topic-agents'],
  );
  assert.deepEqual(
    result.categories.map((category) => category.id),
    ['topic-agents', 'topic-tool-use'],
  );
  assert.equal(result.domains[0].recentCount, 0);
  assert.equal(result.domains[0].totalCount, 1);
  assert.equal(result.observedDomainCount, 1);
});

test('domain and every taxonomy depth expose the same ordered, deduplicated signal identities', () => {
  const result = compute([
    legacy('old', '2026-04-01T00:00:00.000Z', {
      topics: ['topic-tool-use', 'topic-agent-memory'],
    }),
    signal('recent', '2026-09-20T00:00:00.000Z', {
      topics: ['topic-tool-use', 'topic-agent-memory', 'topic-agents', 'topic-security'],
    }),
    signal('root-only', '2026-09-15T00:00:00.000Z', { topics: ['topic-ai'] }),
    signal('zduplicate', '2026-09-20T00:00:00.000Z', {
      topics: ['topic-tool-use', 'topic-agent-memory', 'topic-agents', 'topic-security'],
      title: 'Signal recent',
      summary: 'Summary recent',
    }),
  ]);
  const ai = result.domains.find((domain) => domain.id === 'topic-ai');
  const agents = result.categories.find((category) => category.id === 'topic-agents');
  const toolUse = result.categories.find((category) => category.id === 'topic-tool-use');
  const memory = result.categories.find((category) => category.id === 'topic-agent-memory');
  const direct = result.subtopics.find((category) => category.id === 'topic-agents');
  assert.deepEqual(
    result.signalIndex.map((entry) => entry.id),
    ['recent', 'root-only', 'old'],
  );
  assert.deepEqual(ai.signalIds, ['recent', 'root-only', 'old']);
  assert.deepEqual(agents.signalIds, ['recent', 'old']);
  assert.deepEqual(toolUse.signalIds, ['recent', 'old']);
  assert.deepEqual(memory.signalIds, ['recent', 'old']);
  assert.deepEqual(direct.signalIds, agents.signalIds);
  assert.deepEqual([agents.domainId, agents.parentId, agents.depth], ['topic-ai', 'topic-ai', 1]);
  assert.deepEqual(
    [toolUse.domainId, toolUse.parentId, toolUse.depth],
    ['topic-ai', 'topic-agents', 2],
  );
  assert.deepEqual([agents.totalCount, agents.recentCount], [2, 1]);
  assert.deepEqual(
    result.signalIndex.find((entry) => entry.id === 'recent'),
    {
      id: 'recent',
      title: 'Signal recent',
      summary: 'Summary recent',
      occurredAt: '2026-09-20T00:00:00.000Z',
      domainIds: ['topic-ai', 'topic-security'],
    },
  );
  assert.equal(result.exclusions.duplicateCount, 1);
  assert.equal(JSON.stringify(result).includes('NaN'), false);
});

test('top five resources rank exact public person and organization identities by 30-day events', () => {
  const entities = [
    ...Array.from({ length: 4 }, (_, index) => ({
      id: `person-${index}`,
      name: `Person ${index}`,
      type: 'person',
    })),
    ...Array.from({ length: 3 }, (_, index) => ({
      id: `company-${index}`,
      name: `Company ${index}`,
      type: 'company',
    })),
    { id: 'institution-0', name: 'Agency', type: 'institution' },
  ];
  const reference = (id, people, organizations, at = '2026-09-25T12:00:00.000Z') =>
    signal(id, at, {
      publication_basis: 'source_evidence',
      public_version: 1,
      public_people: people.map((person) => ({ id: person, name: person, event_role: '' })),
      public_organizations: organizations.map((organization) => ({
        id: organization,
        name: organization,
        event_role: '',
      })),
    });
  const first = reference('first', ['person-0', 'person-1'], ['company-0', 'institution-0']);
  const result = compute(
    [
      first,
      { ...first, id: 'zduplicate' },
      reference('second', ['person-0'], ['company-0'], '2026-09-24T12:00:00.000Z'),
      reference('third', ['person-2'], ['company-1'], '2026-09-23T12:00:00.000Z'),
      reference('fourth', ['person-3'], ['company-2'], '2026-09-22T12:00:00.000Z'),
      legacy('archive', '2026-06-01T00:00:00.000Z', {
        entities: ['person-1', 'person-1', 'company-1', 'institution-0'],
      }),
    ],
    { entities },
  );
  assert.equal(result.topResources.length, 5);
  assert.equal(result.resources.length, 8);
  assert.ok(result.resources.some((resource) => resource.id === 'person-3'));
  assert.deepEqual(
    result.topResources.map((resource) => [resource.id, resource.recentCount, resource.totalCount]),
    [
      ['company-0', 2, 2],
      ['person-0', 2, 2],
      ['company-1', 1, 2],
      ['institution-0', 1, 2],
      ['person-1', 1, 2],
    ],
  );
  assert.deepEqual(result.topResources.find((resource) => resource.id === 'person-1').signalIds, [
    'first',
    'archive',
  ]);
  assert.equal(
    result.topResources.some((resource) => resource.id === 'institution-0'),
    true,
  );
  assert.equal(result.exclusions.duplicateCount, 1);
  assert.equal(
    result.topResources[0].signalIds.every((id) =>
      result.signalIndex.some((entry) => entry.id === id),
    ),
    true,
  );
  assert.equal(compute([first]).topResources.length, 0);
});

test('manual name-only publication is not assigned an unverified resource identity', () => {
  const result = compute(
    [
      signal('manual', undefined, {
        public_people: [{ id: 'person-0', name: 'Unverified Ada', event_role: '' }],
        public_organizations: [{ id: 'company-0', name: 'Unverified Lab', event_role: '' }],
      }),
      legacy('historical', '2026-01-01T00:00:00.000Z', {
        entities: ['person-0', 'company-0'],
      }),
    ],
    {
      entities: [
        { id: 'person-0', name: 'Ada', type: 'person' },
        { id: 'company-0', name: 'Lab', type: 'company' },
      ],
    },
  );
  assert.deepEqual(
    result.topResources.map((resource) => resource.signalIds),
    [['historical'], ['historical']],
  );
  assert.ok(result.topResources.every((resource) => resource.recentCount === 0));
  assert.deepEqual(
    result.signalIndex.map((entry) => entry.id),
    ['manual', 'historical'],
  );
});

test('a removed public entry disappears, small samples stay numeric, invalid cutoffs fail', () => {
  assert.equal(compute([signal('one')]).totalCount, 1);
  const cleared = compute([]);
  assert.equal(cleared.totalCount, 0);
  assert.deepEqual(cleared.latestSignals, []);
  assert.deepEqual(cleared.domains, []);
  assert.deepEqual(cleared.subtopics, []);
  assert.deepEqual(cleared.categories, []);
  assert.equal('growthRate' in compute([signal('one')]).domains[0], false);
  assert.throws(() => compute([], { now: new Date('invalid') }));
});

const compiled = await build({
  entryPoints: [fileURLToPath(new URL('../components/signal-radar.tsx', import.meta.url))],
  bundle: true,
  jsx: 'automatic',
  write: false,
  platform: 'node',
  format: 'cjs',
  packages: 'external',
  loader: { '.module.css': 'empty' },
});
const loaded = { exports: {} };
new Function('require', 'module', 'exports', compiled.outputFiles[0].text)(
  createRequire(import.meta.url),
  loaded,
  loaded.exports,
);
const render = (model) =>
  renderToStaticMarkup(createElement(loaded.exports.SignalRadar, { model }));

test('treemap renders topics and range controls before revealing any details', () => {
  const html = render(
    compute(
      [
        legacy('archive', '2026-03-03T00:00:00.000Z', {
          entities: ['person-0', 'company-0'],
        }),
        legacy('current', '2026-09-25T12:00:00.000Z', {
          title: '<script>not markup</script>',
          entities: ['person-0', 'company-0'],
        }),
      ],
      {
        entities: [
          { id: 'person-0', name: 'Ada', type: 'person' },
          { id: 'company-0', name: 'Lab', type: 'company' },
        ],
      },
    ),
  );
  assert.match(html, /技术热度地图/);
  assert.match(html, /data-hotspot-id="topic-models"/);
  assert.match(html, /模型，近 30 日 1 个事件/);
  assert.doesNotMatch(html, /<dialog|id="radar-detail-panel"/);
  assert.doesNotMatch(html, /href="\/persons\/person-0"/);
  assert.doesNotMatch(html, /href="\/resources\/company-0"/);
  assert.doesNotMatch(html, /href="\/signals\/archive"/);
  assert.doesNotMatch(html, /<script>not markup/);
  assert.doesNotMatch(html, /查看相关信号/);
  assert.match(html, /<label for="radar-time-range">时间范围<\/label>/);
  assert.match(html, /全部时间/);
  assert.match(html, /自定义日期/);
  assert.doesNotMatch(html, /全站人物／公司 TOP 5|可点击的领域、分类和资源雷达/);
  assert.match(render(compute([])), /所选时间范围暂无公开信号/);
});

test('sparse archives open the first non-empty preset with explicit notice', () => {
  const html = render(
    compute([
      legacy('old-agents', '2026-01-01T00:00:00.000Z', {
        topics: ['topic-tool-use'],
      }),
    ]),
  );
  assert.doesNotMatch(html, /人工智能，近 30 日/);
  assert.match(html, /近 30 日没有公开事件，已自动展示近 365 日/);
  assert.match(html, /data-hotspot-id="topic-tool-use"/);
  assert.match(html, /累计 1 个事件/);
  assert.doesNotMatch(html, /安全，近 30 日/);
  assert.doesNotMatch(html, /智能体记忆/);
});

test('homepage authority, redirect and navigation exclude retired report routes', async () => {
  assert.deepEqual(
    primaryNavigation.map((item) => item.href),
    ['/', '/signals', '/topics', '/resources'],
  );
  assert.deepEqual(
    primaryNavigation.map((item) => item.label),
    ['雷达', '信号', '洞察', '资源'],
  );
  const read = (path) => readFile(new URL(path, import.meta.url), 'utf8');
  const home = await read('../app/page.tsx');
  assert.match(home, /getPublicRadarModel/);
  const reader = await read('../lib/server/public-radar.ts');
  assert.match(reader, /withUnifiedPublicSnapshot/);
  assert.match(reader, /buildRadarOverview/);
  assert.match(reader, /getPublicExploration/);
  assert.match(home, /showFooter=\{false\}/);
  assert.match(home, /force-dynamic/);
  assert.doesNotMatch(home, /getRadarEntries|getDailyEntries|catch\s*\(/);
  assert.match(await read('../app/radar/page.tsx'), /permanentRedirect\('\/'\)/);
  assert.doesNotMatch(await read('../components/site-shell.tsx'), /\/daily|\/weekly/);
  assert.match(await read('../components/mobile-navigation.tsx'), /primaryNavigation\.map/);
});

test('radar counts event activity independently from coverage, retains evidence and all topic assignments', () => {
  const title = '示例研究院发布新一代 Aurora X1 推理模型';
  const row = (id, url, extra = {}) =>
    signal(id, undefined, { title, public_sources: [{ id: 'src', name: '新闻', url }], ...extra });
  const original = row('one', 'https://lab.org/releases/aurora?utm_medium=news');
  const duplicate = row('two', 'https://news.press.co.uk/a', {
    topics: ['topic-agents'],
    public_sources: [
      { url: 'https://news.press.co.uk/a' },
      { url: 'https://www.press.co.uk/b' },
      { url: 'https://lab.org/releases/aurora#top' },
    ],
  });
  const other = row('three', 'https://lab.org/releases/x2', { title: title.replace('X1', 'X2') });
  const domain = compute([original, duplicate, other]);
  assert.equal(domain.totalCount, 2);
  const window = filterRadarWindow(domain, { kind: 'days', days: 30 });
  assert.deepEqual([window.recentCount, window.reportCount, window.sourceCount], [2, 4, 2]);
  const agent = buildRadarHotspots(domain, window).find(({ id }) => id === 'topic-agents');
  assert.deepEqual([agent.recentCount, agent.reportCount, agent.sourceCount], [1, 3, 2]);
  assert.equal(
    agent.series.reduce((n, row) => n + row.count, 0),
    1,
  );
  assert.deepEqual(
    domain.signalIndex.find(({ id }) => id === 'one').reportSources.map((r) => r.url),
    ['https://lab.org/releases/aurora', 'https://news.press.co.uk/a', 'https://www.press.co.uk/b'],
  );
  const withdrawn = filterRadarWindow(compute([original, other]), { kind: 'days', days: 30 });
  assert.deepEqual(
    [withdrawn.recentCount, withdrawn.reportCount, withdrawn.sourceCount],
    [2, 2, 1],
  );

  const review = (rows, associations) =>
    groupRadarEvents(
      rows,
      now.valueOf(),
      () => 1,
      () => 1,
      associations,
    );
  assert.equal(review([original, duplicate], { two: 'distinct-report' }).events.length, 2);
  assert.equal(
    review([original, { ...duplicate, title: '另一篇报道的标题' }], {
      one: 'confirmed',
      two: 'confirmed',
    }).events.length,
    1,
  );
  assert.equal(
    review([original, { ...duplicate, public_organizations: [{ name: '另一个组织' }] }], {}).events
      .length,
    2,
  );
  assert.equal(
    review([original, { ...duplicate, occurred_at: '2026-09-24T12:00:00Z' }], {}).events.length,
    2,
  );
});

test('light relation projection and full public radar retain the same resource totals across the active interval', () => {
  const org = { id: 'company-lab', name: 'Lab', type: 'company' };
  const person = { id: 'person-ada', name: 'Ada', type: 'person' };
  const at = '2026-09-24T00:00:00Z';
  const title = 'Lab releases the Aurora X2 inference model';
  const recent = signal('current', at, {
    title,
    public_organizations: [{ id: 'org-0', name: 'Lab', canonical_entity_id: org.id }],
    public_people: [],
  });
  const alsoReported = {
    ...recent,
    id: 'reprint',
    summary: 'Another account of the same event',
    public_people: [{ id: 'person-0', name: 'Ada', canonical_entity_id: person.id }],
  };
  const earlier = signal('old', '2026-01-12T00:00:00Z', {
    title: 'An earlier release',
    public_organizations: recent.public_organizations,
  });
  const rows = [recent, alsoReported, earlier];
  const light = buildRadarOverview(
    rows.map((row) => ({ ...row, priority: 1, version: 1 })),
    topics,
    now,
  );
  const entities = [org, person];
  const relations = new Map(
    rows.map(({ id, entities, publication_basis, public_people, public_organizations }) => [
      id,
      { id, entities, publication_basis, public_people, public_organizations },
    ]),
  );
  const resources = buildRadarResources(
    light.model.signalIndex,
    (id) => light.membersById.get(id).map((member) => relations.get(member)),
    entities,
    light.model.recentStart,
  );
  const model = compute(rows, { entities });
  assert.deepEqual(resources, model.resources);
  const chips = buildRadarHotspots(
    { ...light.model, resources },
    filterRadarWindow(light.model, { kind: 'days', days: 30 }),
  )[0];
  assert.deepEqual(
    chips.resources.map((r) => [r.id, r.recentCount, r.totalCount]),
    [
      [org.id, 1, 2],
      [person.id, 1, 1],
    ],
  );
});

test('an exact legacy copy joins only one compatible unreviewed event and cannot bridge conflicting identities', () => {
  const at = '2026-09-24T00:00:00Z';
  const published = signal('published', at, {
    title: '示例实验室发布量子芯片 Aurora Q1',
    summary: '首发报告。',
    public_organizations: [{ name: '实验室 A' }],
  });
  const sparse = legacy('archive', '2026-09-24T00:00:00.000Z', {
    title: published.title,
    summary: published.summary,
    public_organizations: [],
  });
  const other = { ...published, id: 'conflict', public_organizations: [{ name: '实验室 B' }] };
  const events = (rows, overrides = {}) =>
    groupRadarEvents(
      rows,
      now.getTime(),
      (row) => Number(row.id !== 'archive'),
      () => 1,
      overrides,
    ).events;
  for (const rows of [
    [sparse, published],
    [published, sparse],
  ]) {
    const result = events(rows);
    assert.equal(result.length, 1);
    assert.equal(result[0].representative.id, 'published');
    assert.deepEqual(
      result[0].members.map((row) => row.id),
      ['published', 'archive'],
    );
  }
  assert.equal(
    events([sparse, published, { ...published, id: 'copy', summary: '另一篇报道' }]).length,
    1,
  );
  assert.equal(events([sparse, published, other]).length, 3);
  assert.equal(events([sparse, published, other], { conflict: 'reviewed-separate' }).length, 3);
  assert.equal(events([sparse, published], { archive: 'reviewed-separate' }).length, 2);
  assert.equal(events([{ ...sparse, summary: '另一个摘要' }, published]).length, 2);
  assert.equal(events([{ ...sparse, occurred_at: '2026-09-24T12:00:00Z' }, published]).length, 2);
  const generic = [sparse, published, other].map((row) => ({ ...row, title: '简讯' }));
  assert.equal(events(generic).length, 3);
});
