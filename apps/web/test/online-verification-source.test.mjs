import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { verifyOnlineSource } from '../lib/online-verification-source.ts';

const url = 'https://example.com/announcement';
const quote = 'A & B 发布了开放模型。';
const other = 'The model includes a new dataset.';
const source = {
  classification: 'private',
  fragments: [
    {
      id: 'one',
      text: quote + '\n\n' + other,
      locator: { region: 'html article 1; paragraphs 1-2' },
    },
    {
      id: 'two',
      text: 'datePublished: 2026-12-19',
      locator: { region: 'html article 1; publication metadata' },
    },
  ],
};
const candidate = {
  classification: 'private',
  status: 'needs_review',
  index: 0,
  date_basis: 'source_published',
  event_date: '2026-12-19',
  event_date_evidence: [{ fragment_id: 'two', quote: source.fragments[1].text }],
  claims: [quote, other].map((text) => ({ text, evidence: [{ fragment_id: 'one', quote: text }] })),
};
function network(body, type = 'text/html') {
  const calls = [];
  return {
    calls,
    async resolve(host) {
      calls.push(host);
      return { address: '93.184.216.34', family: 4 };
    },
    async hop(target) {
      calls.push(target.href);
      return { type, bytes: Buffer.from(body) };
    },
  };
}
const article =
  '<article><h1>News</h1><p>A &amp; B <strong>发布了开放模型。</strong></p><p>The model includes a new dataset.</p></article>';
const check = (html) => verifyOnlineSource(url, source, candidate, network(html));

test('confirms all literal claims on the single authorized page, preserving both snapshots', async () => {
  const before = JSON.stringify({ source, candidate });
  const transport = network(
    '<head><meta property="article:published_time" content="2026-12-19T13:40:00Z"></head>' +
      article,
  );
  assert.equal(await verifyOnlineSource(url, source, candidate, transport), 'verified');
  assert.deepEqual(transport.calls, ['example.com', url]);
  assert.equal(JSON.stringify({ source, candidate }), before);
  assert.equal(
    await verifyOnlineSource(
      url,
      source,
      candidate,
      network(source.fragments[0].text, 'text/plain'),
    ),
    'verified',
  );
});

test('rejects missing, paraphrased, repeated, and cross-article quotes', async () => {
  for (const html of [
    article.replace('dataset.', 'dataset!'),
    article.replace('The model', 'The system'),
    article.replace(other, ''),
    article.replace(other, other + ' ' + other),
    '<article>' + quote + '</article><article>' + other + '</article>',
    '<main><h1>First</h1>' + quote + '<h1>Second</h1>' + other + '</main>',
    '<div itemtype="https://schema.org/NewsArticle">' +
      quote +
      '</div><div itemtype="https://schema.org/Article">' +
      other +
      '</div>',
    '<script type="application/ld+json">{"@type":"Article","headline":"Different story","datePublished":"2026-12-19"}</script>' +
      article,
    '<main><p>Published: 2026-12-19</p><p>' +
      quote +
      '</p><p>Published: 2026-12-19</p><p>' +
      other +
      '</p></main>',
    '<main><p>Unrelated story</p></main>' + quote + other,
  ])
    assert.equal(await check(html), 'source_changed', html);
  for (const text of [
    '# First\n' + quote + '\n# Second\n' + other,
    '<script>' + quote + other + '</script>',
  ])
    assert.equal(
      await verifyOnlineSource(url, source, candidate, network(text, 'text/plain')),
      'source_changed',
    );
});

test('does not use scripts, hidden nodes, navigation, quotations, or related stories as a claim', async () => {
  for (const [tag, attrs = ''] of [
    ['script'],
    ['style'],
    ['template'],
    ['noscript'],
    ['nav'],
    ['aside'],
    ['blockquote'],
    ['div', 'hidden'],
    ['div', 'aria-hidden="true"'],
    ['span', 'style="display:none"'],
    ['section', 'class="related-articles"'],
    ['div', 'role="complementary"'],
  ]) {
    const hidden = '<' + tag + ' ' + attrs + '>' + other + '</' + tag + '>';
    assert.equal(await check(article.replace(other, hidden)), 'source_changed', tag + attrs);
  }
});

test('first-publication disagreements block verification; update and crawl dates never replace publication', async () => {
  for (const date of [
    '<meta name="publication_date" content="2026-12-21">',
    '<script type="application/ld+json">{"@type":"NewsArticle","datePublished":"2026-12-20"}</script>',
    '<time itemprop="datePublished" datetime="2026-12-17T22:04:17Z"></time>',
    '<header><time class="published" datetime="2026-12-17"></time></header>',
    '<p>Synthetic author</p><p>Published: 2026-12-18</p>',
    '<p>Published: December 20, 2026</p>',
    '<p>发布日期：2026年12月20日</p>',
  ])
    assert.equal(await check(article.replace('</h1>', '</h1>' + date)), 'date_conflict', date);
  for (const date of [
    '<meta property="article:modified_time" content="2026-12-21">',
    '<script type="application/ld+json">{"@type":"Article","dateModified":"2026-12-21"}</script>',
    '<p>Updated: 2026-12-20</p><p>采集日期：2026年12月21日</p>',
    '<time datetime="2026-12-21"></time>',
    '<header>Updated: <time class="published" datetime="2026-12-21"></time></header>',
  ])
    assert.equal(await check(article.replace('</h1>', '</h1>' + date)), 'verified', date);
  assert.equal(
    await verifyOnlineSource(
      url,
      source,
      { ...candidate, event_date: null },
      network('<meta name="datePublished" content="2026-12-20">' + article),
    ),
    'date_conflict',
  );
});

test('rejects inconsistent original claim references before making a request', async () => {
  const transport = network(article);
  const claims = [
    { text: quote, evidence: [{ fragment_id: 'one', quote }] },
    { text: other, evidence: [{ fragment_id: 'other', quote: other }] },
  ];
  for (const fragments of [
    source.fragments,
    [
      ...source.fragments,
      { id: 'other', text: other, locator: { region: 'html article 2; paragraphs 3-4' } },
    ],
  ]) {
    assert.equal(
      await verifyOnlineSource(url, { ...source, fragments }, { ...candidate, claims }, transport),
      'source_changed',
    );
  }
  assert.equal(
    await verifyOnlineSource(url, source, { ...candidate, claims: [] }, transport),
    'source_changed',
  );
  assert.deepEqual(transport.calls, []);
});

test('refuses private URLs, private DNS addresses, redirects, unsupported formats and unbounded input', async () => {
  const transport = network(article);
  for (const link of [
    'http://example.com/',
    'https://private.localhost/',
    'https://example.com/p?token=private',
    'https://drive.google.com/private',
  ]) {
    assert.equal(
      await verifyOnlineSource(link, source, candidate, transport),
      'source_unavailable',
    );
  }
  assert.deepEqual(transport.calls, []);
  assert.equal(
    await verifyOnlineSource(url, source, candidate, {
      ...transport,
      resolve: async () => ({ address: '127.0.0.1', family: 4 }),
    }),
    'source_unavailable',
  );
  assert.deepEqual(transport.calls, []);
  let hops = 0;
  for (const location of ['/new-article', 'https://example.org/']) {
    assert.equal(
      await verifyOnlineSource(url, source, candidate, {
        ...transport,
        hop: async () => {
          hops++;
          return { location };
        },
      }),
      'source_unavailable',
    );
  }
  assert.equal(hops, 2);
  for (const fixture of [
    network(article, 'application/pdf'),
    network(Buffer.from([0xff])),
    network(article + ' '.repeat(2 * 1024 * 1024)),
    {
      ...transport,
      hop: async () => {
        throw new Error('private response body');
      },
    },
  ])
    assert.equal(await verifyOnlineSource(url, source, candidate, fixture), 'source_unavailable');
});

test('corroborates every supplemental quote in the same article without authorizing unrelated dates', async () => {
  const name = 'Ada Lovelace leads Example Research.';
  const date = 'datePublished: 2026-12-19';
  const page =
    '<meta itemprop="datePublished" content="2026-12-19">' +
    article.replace('</article>', '<p>' + name + '</p></article>');
  const extra = (...quotes) => verifyOnlineSource(url, source, candidate, network(page), quotes);
  assert.equal(await extra(name, date, name), 'verified');
  assert.equal(await extra(name, 'Missing text.'), 'source_changed');
  assert.equal(await extra('datePublished'), 'source_changed');
  assert.equal(await extra(name, date, '2026-12-20'), 'source_changed');
  assert.equal(
    await verifyOnlineSource(
      url,
      source,
      candidate,
      network(article + '<aside>' + name + '</aside>'),
      [name],
    ),
    'source_changed',
  );
  assert.equal(
    await verifyOnlineSource(
      url,
      source,
      candidate,
      network(article.replace('</article>', '<p>' + name + ' ' + name + '</p></article>')),
      [name],
    ),
    'source_changed',
  );
  assert.equal(
    await verifyOnlineSource(
      url,
      source,
      candidate,
      network(article.replace('</h1>', '</h1><p>Updated: 2026-12-19</p>')),
      ['2026-12-19'],
    ),
    'source_changed',
  );
});
