import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import test from 'node:test';
import { selectDiscoverySourceHints } from '../lib/source-discovery-hints.ts';

const taxonomy = [
  { id: 'ai', parentId: null },
  { id: 'models', parentId: 'ai' },
  { id: 'agents', parentId: 'ai' },
  { id: 'chips', parentId: null },
];
const roots = taxonomy.filter((topic) => !topic.parentId);
const today = '2026-11-29T00:00:00Z';
function registry(id, hosts = [`${id}.org`], extra = {}) {
  return {
    id,
    name: id,
    type: 'company_blog',
    active: true,
    allowed_hosts: hosts,
    trust_score: 90,
    ...extra,
  };
}
function citation(topic, host, id = 'article-source') {
  return { topics: [topic], public_sources: [{ id, url: `https://${host}/news?id=article` }] };
}
const names = (hints) => hints.map((hint) => hint.name);

test('links registered hosts or descendants to relevant domains, never a sibling domain', () => {
  const sources = [
    registry('lab', ['research.industry.org']),
    registry('sibling', ['media.industry.org']),
    registry('maker'),
    registry('inactive', undefined, { active: false }),
    registry('general', ['industry.org']),
  ];
  const signals = [
    citation('models', 'blog.research.industry.org'),
    citation('agents', 'maker.org'),
    citation('models', 'inactive.org'),
  ];
  const select = (id) =>
    names(selectDiscoverySourceHints(sources, [{ id }], taxonomy, [], today, signals));
  assert.deepEqual(select('ai').sort(), ['lab', 'maker']);
  assert.deepEqual(select('models'), ['lab']);
  assert.deepEqual(select('agents'), ['maker']);
  assert.deepEqual(select('chips'), []);
  assert.deepEqual(
    names(
      selectDiscoverySourceHints(sources, [{ id: 'models' }], taxonomy, [], today, [
        { topics: ['ai'], source_id: 'lab', source_url: 'https://research.industry.org/release' },
      ]),
    ),
    ['lab'],
  );
});

test('shared distribution hosts require a matching registered source ID', () => {
  const sources = [registry('A', ['wire.org']), registry('B', ['wire.org'])];
  const select = (id) =>
    names(
      selectDiscoverySourceHints(sources, [{ id: 'models' }], taxonomy, [], today, [
        citation('models', 'wire.org', id),
      ]),
    );
  assert.deepEqual(select('unknown'), []);
  assert.deepEqual(select('B'), ['B']);
  assert.deepEqual(select('A'), ['A']);
});

test('an explicitly named or domain-matched new publisher is included without quoting its scores or articles', () => {
  const sources = [
    registry('openai', ['openai.com'], { name: 'OpenAI' }),
    registry('inactive', ['inactive.org'], { name: 'OpenAI Media', active: false }),
    registry('unsafe', ['backend.internal'], { name: 'OpenAI Helper' }),
    registry('path', ['example.org/private'], { name: 'OpenAI Partner' }),
    registry('akamai', ['akamai.com'], { name: 'Akamai' }),
  ];
  for (const keyword of ['openai', 'OPENAI.COM', 'OpenAI 模型', '研究OpenAI模型']) {
    assert.deepEqual(
      selectDiscoverySourceHints(sources, [{ id: 'models' }], taxonomy, [keyword], today, []),
      [{ name: 'OpenAI', hosts: ['openai.com'] }],
    );
  }
  assert.deepEqual(
    selectDiscoverySourceHints(sources, [{ id: 'models' }], taxonomy, ['AI'], today, []),
    [],
  );
});

test('no citations uses relevant general outlets for a narrow scope and rotates all active outlets for an open scope', () => {
  const sources = Array.from({ length: 24 }, (_, i) => registry(`source-${i}`));
  sources.push(registry('archive', undefined, { type: 'paper' }));
  const seen = new Set();
  for (let day = 1; day <= sources.length; day++) {
    const hints = selectDiscoverySourceHints(
      sources,
      roots,
      taxonomy,
      [],
      new Date(Date.UTC(2026, 10, day)),
      [],
    );
    assert.equal(hints.length, 12);
    names(hints).forEach((name) => seen.add(name));
  }
  assert.equal(seen.size, sources.length);
  assert.deepEqual(
    names(selectDiscoverySourceHints(sources, [{ id: 'models' }], taxonomy, [], today, [])),
    ['archive'],
  );
});

test('busy domains leave room for other requested domains and a previously uncited publisher', () => {
  const labs = Array.from({ length: 18 }, (_, i) => registry(`lab-${i}`));
  const sources = [...labs, registry('foundry'), registry('new')];
  const signals = [
    ...labs.map((lab) => citation('models', lab.allowed_hosts[0])),
    citation('chips', 'foundry.org'),
  ];
  const hints = selectDiscoverySourceHints(sources, roots, taxonomy, [], today, signals);
  assert.equal(hints.length, 12);
  assert.ok(names(hints).includes('foundry') && names(hints).includes('new'));
  assert.deepEqual(
    selectDiscoverySourceHints([...sources].reverse(), roots, taxonomy, [], today, signals),
    hints,
  );
});

test('wide multibyte registry entries respect the serialized hint budget and do not crowd out smaller entries', () => {
  const sources = Array.from({ length: 12 }, (_, i) =>
    registry(`lab-${i}`, undefined, { name: '论文'.repeat(70) + i }),
  );
  sources.push(registry('small'), registry('huge', undefined, { name: '数据'.repeat(600) }));
  const hints = selectDiscoverySourceHints(sources, roots, taxonomy, [], today, []);
  assert.ok(Buffer.byteLength(JSON.stringify(hints), 'utf8') <= 1536);
  assert.ok(hints.length > 1 && hints.length < 12 && names(hints).includes('small'));
});
