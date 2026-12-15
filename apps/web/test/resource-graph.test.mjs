import assert from 'node:assert/strict';
import test from 'node:test';
import { projectEditorialEntityLinks } from '../lib/editorial-entity-links.ts';
import { buildPublicEntityDirectory } from '../lib/public-exploration-core.ts';
import { buildResourceGraph } from '../lib/build-resource-graph.ts';
import { latestResourceSignals } from '../lib/resource-graph.ts';

const topics = [
  { id: 'ai', name: '人工智能', parentId: null },
  { id: 'models', name: '模型', parentId: 'ai' },
  { id: 'llm', name: '语言模型', parentId: 'models' },
  { id: 'chips', name: '芯片', parentId: null },
  { id: 'gpu', name: 'GPU', parentId: 'chips' },
  { id: 'unused', name: '其他领域', parentId: null },
];
const asOf = new Date('2026-12-09T12:00:00Z');

function signal(id, entities, topics) {
  return {
    id,
    title: `公开信号 ${id}`,
    captured_at: '2026-12-09T00:00:00Z',
    occurred_at: '2026-12-08T12:00:00Z',
    topics,
    entities,
  };
}
function entity(id, type, name = id) {
  return { id, name, type, status: 'active' };
}
function directory(signals, catalog) {
  return buildPublicEntityDirectory(projectEditorialEntityLinks(signals, catalog), catalog, asOf, {
    includeCooccurrences: false,
  });
}

test('links resource IDs through shared public signals, counting each signal once per root domain', () => {
  const catalog = [
    entity('person-a', 'person', '同名'),
    entity('person-b', 'person', '同名'),
    entity('org', 'institution'),
    entity('company', 'company'),
    entity('model', 'model'),
    entity('registered-only', 'company'),
    { ...entity('archived', 'company'), status: 'archived' },
  ];
  const signals = [
    signal('both', ['person-a', 'org', 'company', 'model'], ['llm', 'models', 'ai', 'gpu']),
    signal('repeat', ['person-a', 'org'], ['models']),
    signal('elsewhere', ['person-b'], ['llm']),
    signal('model-only', ['model'], ['unused']),
    {
      ...signal('name-only', ['person-a'], ['chips']),
      publication_basis: 'manual_confirmation',
      public_people: [{ id: 'row-1', name: '同名', event_role: '作者' }],
    },
  ];
  const graph = buildResourceGraph(directory(signals, catalog), topics);
  assert.deepEqual(graph.resources.map((row) => row.id).sort(), [
    'company',
    'org',
    'person-a',
    'person-b',
    'registered-only',
  ]);
  assert.equal(graph.resources.find((entry) => entry.id === 'registered-only').signalCount, 0);
  const person = graph.resources.find((entry) => entry.id === 'person-a');
  assert.equal(person.href, '/persons/person-a');
  assert.equal(person.signalCount, 2);
  assert.equal(graph.resources.find((entry) => entry.id === 'org').href, '/resources/org');
  assert.deepEqual(graph.domains, [
    { id: 'ai', name: '人工智能', signalCount: 3 },
    { id: 'chips', name: '芯片', signalCount: 1 },
  ]);
  assert.deepEqual(
    graph.signals.map(({ id, date, title }) => [id, date, title]),
    ['both', 'elsewhere', 'repeat'].map((id) => [id, '2026-12-08', `公开信号 ${id}`]),
  );
});

test('retains the entire directory including isolated resources with unmapped topics', () => {
  const catalog = Array.from({ length: 28 }, (_, index) => entity(`person-${index}`, 'person'));
  const signals = catalog.map(({ id }) => signal(`signal-${id}`, [id], ['unknown-topic']));
  const graph = buildResourceGraph(directory(signals, catalog), topics);
  assert.equal(graph.resources.length, catalog.length);
  assert.equal(graph.signals.length, signals.length);
  assert.deepEqual(graph.domains, []);
  assert.deepEqual(buildResourceGraph([], topics), {
    resources: [],
    domains: [],
    signals: [],
    relations: [],
  });
});

test('orders graph signals by event instant within a day and keeps date-only display values', () => {
  const catalog = [entity('org', 'company'), entity('person', 'person')];
  const graph = buildResourceGraph(
    directory(
      [
        { ...signal('a', ['org'], ['chips']), occurred_at: '2026-12-08T19:00:00+08:00' },
        { ...signal('z', ['org', 'person'], ['llm']), occurred_at: '2026-12-08T12:00:00Z' },
        { ...signal('y', ['person'], ['ai']), occurred_at: '2026-12-08T12:00:00.001Z' },
      ],
      catalog,
    ),
    topics,
  );
  assert.deepEqual(
    graph.signals.map(({ id, date }) => [id, date]),
    ['y', 'z', 'a'].map((id) => [id, '2026-12-08']),
  );
  assert.deepEqual(latestResourceSignals(graph, 2), graph.signals.slice(0, 2));
});

test('selects up to ten distinct public headlines with visible resources for the tour', () => {
  const entries = Array.from({ length: 11 }, (_, i) => ({
    id: String(i),
    date: '2026-12-08',
    title: `公开信号 ${i}`,
    resourceIds: ['missing', 'org'],
    domainIds: [],
  }));
  const graph = {
    resources: [entity('org', 'company')],
    domains: [],
    relations: [],
    signals: [
      { ...entries[0], title: undefined },
      { ...entries[0], title: '   ' },
      { ...entries[0], resourceIds: ['missing'] },
      entries[0],
      { ...entries[0], title: '重复' },
      ...entries.slice(1),
    ],
  };
  assert.deepEqual(latestResourceSignals(graph), entries.slice(0, 10));
  assert.deepEqual(latestResourceSignals(graph, 0), []);
  assert.deepEqual(latestResourceSignals({ ...graph, resources: [] }), []);
});

test('preserves registered relationship direction and never counts a registration as a shared signal', () => {
  const catalog = [
    entity('person', 'person'),
    entity('org', 'institution'),
    entity('partner', 'company'),
    entity('unlinked', 'company'),
    entity('model', 'model'),
  ];
  const signals = [
    signal('research', ['org', 'person', 'model'], ['chips']),
    signal('announcement', ['partner'], ['llm']),
  ];
  const relation = (id, source, relation_type, target) => ({
    id,
    source,
    relation_type,
    target,
    confidence: 1,
  });
  const graph = buildResourceGraph(directory(signals, catalog), topics, [
    relation('leads', 'person', 'leads', 'org'),
    relation('partnered', 'org', 'partnered_with', 'partner'),
    relation('registered-only', 'org', 'acquired', 'unlinked'),
    relation('unpublished-endpoint', 'org', 'acquired', 'missing'),
    relation('wrong-kind', 'org', 'develops', 'model'),
    relation('loop', 'org', 'related_to', 'org'),
  ]);
  assert.deepEqual(graph.relations, [
    { id: 'leads', source: 'person', target: 'org', label: '领导' },
    { id: 'partnered', source: 'org', target: 'partner', label: '合作' },
    { id: 'registered-only', source: 'org', target: 'unlinked', label: '收购' },
  ]);
});
