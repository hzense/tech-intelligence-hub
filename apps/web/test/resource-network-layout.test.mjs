import assert from 'node:assert/strict';
import test from 'node:test';
import { buildResourceNetworkLayout } from '../lib/resource-network-layout.ts';
import { buildResourceSpace } from '../lib/resource-network-space.ts';

const domain = (id, signalCount = 1) => ({ id, name: id, signalCount });
const resource = (id, type = 'person', signalCount = 1) => ({
  id,
  name: id,
  type,
  href: `/${id}`,
  introduction: '',
  signalCount,
  recentCount: 0,
});
const signal = (id, resourceIds, domainIds) => ({ id, date: '2026-12-09', resourceIds, domainIds });
const relation = (id, source, target) => ({ id, source, target, label: id });
const empty = { resources: [], domains: [], signals: [], relations: [] };

function shuffled(graph) {
  return {
    domains: graph.domains.toReversed(),
    resources: graph.resources.toReversed(),
    signals: graph.signals.toReversed().map((signal) => ({
      ...signal,
      resourceIds: signal.resourceIds.toReversed(),
      domainIds: signal.domainIds.toReversed(),
    })),
    relations: graph.relations.toReversed(),
  };
}

test('aggregates unique signals and registered directions into one line per visible pair', () => {
  const graph = {
    domains: [domain('a'), domain('b')],
    resources: [
      resource('a'),
      resource('b', 'institution'),
      resource('c', 'company'),
      resource('d'),
    ],
    signals: [
      signal('first', ['a', 'a', 'b', 'unknown'], ['a', 'a']),
      signal('first', ['c'], ['b', 'missing']),
      signal('second', ['a', 'b'], ['a']),
    ],
    relations: [
      relation('reverse-lexical', 'c', 'a'),
      relation('reverse-lexical-again', 'c', 'a'),
      relation('forward', 'a', 'b'),
      relation('reciprocal', 'b', 'a'),
      relation('only-registration', 'd', 'a'),
      relation('omitted', 'unknown', 'b'),
      relation('self', 'a', 'a'),
    ],
  };
  const layout = buildResourceNetworkLayout(graph);
  assert.deepEqual(
    layout.edges.map(({ source, target, count, registered }) => [
      source,
      target,
      count,
      registered,
    ]),
    [
      ['domain-a', 'resource-a', 2, false],
      ['domain-a', 'resource-b', 2, false],
      ['domain-a', 'resource-c', 1, false],
      ['domain-b', 'resource-a', 1, false],
      ['domain-b', 'resource-b', 1, false],
      ['domain-b', 'resource-c', 1, false],
      ['resource-a', 'resource-b', 2, true],
      ['resource-b', 'resource-c', 1, false],
      ['resource-c', 'resource-a', 1, true],
      ['resource-d', 'resource-a', 0, true],
    ],
  );
  assert.deepEqual(buildResourceNetworkLayout(shuffled(graph)), layout);
  assert.deepEqual(Object.fromEntries(layout.nodes.map(({ id, kind }) => [id, kind])), {
    'domain-a': 'domain',
    'domain-b': 'domain',
    'resource-a': 'person',
    'resource-b': 'organization',
    'resource-c': 'organization',
    'resource-d': 'person',
  });
});

test('places resources around the domain with most distinct evidence and breaks ties by ID', () => {
  const graph = {
    domains: [domain('a'), domain('z'), domain('empty')],
    resources: [resource('prefers-z'), resource('tie'), resource('isolated')],
    relations: [],
    signals: [signal('one', ['tie', 'prefers-z'], ['a', 'z']), signal('two', ['prefers-z'], ['z'])],
  };
  const layout = buildResourceNetworkLayout(graph);
  const nodes = new Map(layout.nodes.map((node) => [node.id, node]));
  const distance = (resourceId, domainId) => {
    const resource = nodes.get(`resource-${resourceId}`);
    const domain = nodes.get(`domain-${domainId}`);
    return Math.hypot(resource.x - domain.x, resource.y - domain.y);
  };
  assert.ok(distance('prefers-z', 'z') < distance('prefers-z', 'a'));
  assert.ok(distance('tie', 'a') < distance('tie', 'z'));
  assert.ok(nodes.has('domain-empty') && nodes.has('resource-isolated'));
  assert.deepEqual(buildResourceNetworkLayout(shuffled(graph)), layout);
});

test('expands dense clusters without dropping, overlapping or clipping nodes', () => {
  const resources = Array.from({ length: 240 }, (_, i) => resource(`p${i}`, 'person', i + 1));
  const graph = {
    domains: [domain('main', 220), domain('secondary', 16)],
    resources,
    relations: [],
    signals: resources.map(({ id }, i) =>
      signal(id, [id], i < 220 ? ['main'] : i < 236 ? ['secondary'] : []),
    ),
  };
  const { nodes, width, height } = buildResourceNetworkLayout(graph);
  assert.equal(new Set(nodes.map(({ id }) => id)).size, 242);
  for (const [i, node] of nodes.entries()) {
    assert.ok(node.x - node.r >= 0 && node.x + node.r <= width);
    assert.ok(node.y - node.r >= 0 && node.y + node.r <= height);
    for (let j = 0; j < i; j++) {
      const peer = nodes[j];
      assert.ok(Math.hypot(node.x - peer.x, node.y - peer.y) > node.r + peer.r + 10);
    }
  }
  const single = buildResourceNetworkLayout({ ...empty, resources: [resource('only')] });
  assert.ok(width * height > single.width * single.height);
  assert.equal(single.nodes[0].x, single.width / 2);
  assert.equal(single.nodes[0].y, single.height / 2);
  assert.deepEqual(buildResourceNetworkLayout(empty).nodes, []);
});

test('3D projection keeps every resource, evidence edge and the original 2D fallback layout', () => {
  const graph = {
    domains: [domain('model'), domain('hardware')],
    resources: [resource('author'), resource('lab', 'institution'), resource('isolated')],
    signals: [
      signal('first', ['author', 'lab'], ['model', 'hardware']),
      signal('second', ['author'], ['model']),
    ],
    relations: [relation('works-at', 'author', 'lab')],
  };
  const layout = buildResourceNetworkLayout(graph);
  const original = globalThis.structuredClone(layout);
  const space = buildResourceSpace(layout);
  const ids = (nodes) => nodes.map((node) => node.id).sort();
  assert.deepEqual(ids(space.nodes), ids(layout.nodes));
  assert.deepEqual(
    space.edges.map(({ source, target, count, registered }) => ({
      source,
      target,
      count,
      registered,
    })),
    layout.edges,
  );
  for (const { a, b } of space.edges) {
    assert.ok(space.neighbors[a.index].has(b.index) && space.neighbors[b.index].has(a.index));
  }
  for (const node of space.nodes) assert.ok([node.x, node.y, node.z].every(Number.isFinite));
  assert.equal(space.neighbors[space.byId.get('resource-isolated').index].size, 0);
  const author = space.byId.get('resource-author');
  const distanceToAuthor = ({ x, y, z }) => Math.hypot(x - author.x, y - author.y, z - author.z);
  assert.ok(
    distanceToAuthor(space.byId.get('domain-model')) <
      distanceToAuthor(space.byId.get('domain-hardware')),
  );
  assert.ok(new Set(space.nodes.map(({ z }) => z)).size > 1);
  assert.deepEqual(layout, original);
  assert.deepEqual(
    buildResourceSpace(buildResourceNetworkLayout(shuffled(graph))).nodes,
    space.nodes,
  );
});
