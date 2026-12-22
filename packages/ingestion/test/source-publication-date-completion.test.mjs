import assert from 'node:assert/strict';
import test from 'node:test';
import { parseImportOutput } from '../src/import-task-contract.mjs';
import {
  assessGeneratedCandidates,
  buildGenerationSource,
  GENERATION_SOURCE_PUBLICATION_CONTRACT,
} from '../src/signal-generation-contract.mjs';
import {
  collectSourcePublicationDates,
  completeSourcePublicationDates,
  createClaimSourceMatcher,
  sourcePublicationDateEvidence,
  publicationQuoteDate,
} from '../src/source-publication-date.mjs';

const sourceFor = (...texts) =>
  buildGenerationSource(
    parseImportOutput({
      fragments: texts.map((text, index) => ({ text, locator: { paragraph: index + 1 } })),
    }),
  );
const ref = (fragment_id, quote) => ({ fragment_id, quote });
const draft = (evidence) => ({
  title: '测试新闻候选',
  summary: '原文中已提供这条新闻的事实。',
  event_date: null,
  event_date_evidence: [],
  date_basis: 'source_published',
  persons: [],
  organizations: [],
  resources: [],
  topic_ids: [],
  signal_type: 'product',
  claims: [{ text: '原文事实', evidence }],
});
const assess = (source, candidates) =>
  assessGeneratedCandidates(
    { candidates, reason: '测试输入' },
    source,
    [],
    GENERATION_SOURCE_PUBLICATION_CONTRACT,
  );
const card = (title, body, date = 'Oct 23, 2026') => `${title}\n\n${body}\n\n3 min read\n\n${date}`;

test('the four dated news cards fill null publication dates from their own claim excerpts', () => {
  const cards = [
    [
      'A Single Decoder Turns Small Models into Action',
      'TurboVLA uses a single decoder to combine language and vision.',
    ],
    [
      'Nvidia Courts A New Partner: Reflection releases Beam',
      'Reflection AI announced its first model, Beam.',
    ],
    [
      'ChatGPT for Teens Gets a Report Card',
      'OpenAI added college-planning and study tools to its under-18 experience.',
    ],
    [
      'Meta Releases Wonder, Opens Spark',
      'Meta released Muse Wonder and opened the weights for Muse Spark.',
    ],
  ];
  const source = sourceFor(...cards.map(([title, body]) => card(title, body)));
  const result = assess(
    source,
    cards.map(([, body], index) => draft([ref(`fragment-${index + 1}`, body)])),
  );
  const before = JSON.parse(JSON.stringify({ source, result }));
  const completed = completeSourcePublicationDates(result, source);
  assert.equal(completed.candidates.length, 4);
  for (const candidate of completed.candidates) {
    assert.equal(candidate.event_date, '2026-10-23');
    assert.equal(candidate.issues.includes('needs_event_time'), false);
    const evidence = candidate.event_date_evidence[0];
    const original = source.fragments.find(({ id }) => id === evidence.fragment_id);
    assert.ok(original.text.includes(evidence.quote));
    assert.equal(evidence.quote, '3 min read\n\nOct 23, 2026');
    assert.equal(evidence.fragment_id, candidate.claims[0].evidence[0].fragment_id);
    const same = createClaimSourceMatcher(candidate, source);
    assert.ok(same(evidence, 'date'));
    assert.equal(same(evidence), false);
  }
  assert.deepEqual({ source, result }, before);
  assert.deepEqual(completeSourcePublicationDates(completed, source), completed);
  // The database's existing re-validation must accept exactly the same result.
  const inputs = completed.candidates.map((candidate) =>
    Object.fromEntries(
      Object.entries(candidate).filter(
        ([key]) => !['index', 'classification', 'status', 'issues'].includes(key),
      ),
    ),
  );
  assert.deepEqual(assess(source, inputs), completed);
});

test('several cards in one fragment retain their own date and cross-card claims remain unresolved', () => {
  const bodyA = 'Company Alpha released the first public model.';
  const bodyB = 'Company Beta released a separate public model.';
  const source = sourceFor(
    `${card('Alpha model announcement', bodyA, 'Oct 22, 2026')}\n\n${card('Beta model announcement', bodyB)}`,
  );
  const result = assess(source, [
    draft([ref('fragment-1', bodyA)]),
    draft([ref('fragment-1', bodyB)]),
    draft([ref('fragment-1', bodyA), ref('fragment-1', bodyB)]),
  ]);
  assert.deepEqual(
    completeSourcePublicationDates(result, source).candidates.map(({ event_date }) => event_date),
    ['2026-10-22', '2026-10-23', null],
  );
});

test('unassigned or duplicated claim excerpts cannot inherit another article date', () => {
  const shared = 'The company released a separate public model.';
  const unrelated = 'An undated third company announced an unrelated product.';
  const source = sourceFor(
    `${card('Alpha model announcement', shared, 'Oct 22, 2026')}\n\n${card('Beta model announcement', shared)}\n\n${unrelated}`,
  );
  const result = assess(source, [
    draft([ref('fragment-1', shared)]),
    draft([ref('fragment-1', unrelated)]),
    draft([ref('fragment-1', shared), ref('fragment-1', unrelated)]),
  ]);
  assert.deepEqual(completeSourcePublicationDates(result, source), result);
});

test('same-day cards cannot resolve a repeated quote or combine separate claim sources', () => {
  const common = 'The organization published a report.';
  const first = 'Alpha introduced its new public model.';
  const second = 'Beta released a safety benchmark.';
  const source = sourceFor(
    `${card('Alpha report', first + common)}\n\n${card('Beta report', second + common)}`,
  );
  const result = assess(source, [
    draft([ref('fragment-1', common)]),
    draft([ref('fragment-1', first), ref('fragment-1', second)]),
  ]);
  assert.deepEqual(completeSourcePublicationDates(result, source), result);
  for (const candidate of result.candidates)
    assert.equal(sourcePublicationDateEvidence(candidate, source), undefined);
});

test('participant matching respects undated card boundaries independent of the date contract', () => {
  const first = 'Alpha released a new model.';
  const second = 'Beta released a new benchmark.';
  const source = sourceFor(
    `Alpha report\n\n${first}\n\n3 min read\n\nBeta report\n\n${second}\n\n2 min read`,
  );
  const candidate = draft([ref('fragment-1', first)]);
  delete candidate.date_basis;
  const same = createClaimSourceMatcher(candidate, source);
  assert.equal(same(ref('fragment-1', 'Alpha')), true);
  assert.equal(same(ref('fragment-1', 'Beta')), false);
  assert.equal(same(ref('fragment-1', 'released a new')), false);
  assert.equal(same(ref('fragment-1', 'absent')), false);
  const mixed = draft([ref('fragment-1', first), ref('fragment-1', second)]);
  assert.equal(createClaimSourceMatcher(mixed, source)(ref('fragment-1', first)), false);
  const ordinary = createClaimSourceMatcher(candidate, sourceFor(first, second));
  assert.equal(ordinary(ref('fragment-2', second)), true);
  assert.equal(ordinary(ref('fragment-2', first)), false);
});

test('explicit full publication labels support exact local evidence, including Chinese and English dates', () => {
  for (const [label, expected] of [
    ['Published: October 23, 2026', '2026-10-23'],
    ['Originally published on 23 October 2026', '2026-10-23'],
    ['发布日期：2026年10月23日', '2026-10-23'],
    ['文章发表于2026-10-23。', '2026-10-23'],
    ['首次发布于2024-02-29', '2024-02-29'],
    ['First published on December 14, 2026 at 8:09 a.m. ET', '2026-12-14'],
    ['Published Dec. 14, 2026, 12:12 PM PST', '2026-12-14'],
    ['First Published: Dec 20 2026 | 3:25 PM IST', '2026-12-20'],
    ['Published 2026.12.20 00:01 (KST)', '2026-12-20'],
    ['Published: 20 Dec 2026 · 00:15 UTC+05:30', '2026-12-20'],
    ['发布时间：2026-12-20｜00:25:30 GMT+8', '2026-12-20'],
    ['发布时间：2026 年 12 月 14 日 18:25:30', '2026-12-14'],
    ['文章發布於 2026-12-14 08:15 +0800', '2026-12-14'],
  ]) {
    const body = '该公司公布了可核对的产品更新说明。';
    const source = sourceFor(`${label}\n\n${body}`);
    const completed = completeSourcePublicationDates(
      assess(source, [draft([ref('fragment-1', body)])]),
      source,
    );
    assert.equal(completed.candidates[0].event_date, expected, label);
    assert.deepEqual(completed.candidates[0].event_date_evidence, [ref('fragment-1', label)]);
  }
});

test('page labels never fill claims in another fragment or conflict with another publication date', () => {
  const body = '该公司公布了可核对的产品更新说明。';
  for (const [source, evidence] of [
    [sourceFor('Published: Oct 23, 2026', body), ref('fragment-2', body)],
    [
      sourceFor(`Published: Oct 22, 2026\n\n${body}\n\nPublished: Oct 23, 2026`),
      ref('fragment-1', body),
    ],
    [sourceFor(`Published: Oct 23, 2026\n\n${body}`), ref('fragment-1', 'Oct 23, 2026')],
  ]) {
    const result = assess(source, [draft([evidence])]);
    assert.deepEqual(completeSourcePublicationDates(result, source), result);
  }
});

test('a repeated headline name in a compact excerpt is still backed by its body, never by its title alone', () => {
  const label = 'Published: Oct 23, 2026';
  const source = sourceFor(
    ['Example Lab announces a new launch', label, 'Example Lab launched its first satellite.'].join(
      '\n\n',
    ),
  );
  const name = ref('fragment-1', 'Example Lab');
  const candidate = draft([ref('fragment-1', 'Example Lab launched its first satellite.')]);
  const same = createClaimSourceMatcher(candidate, source);
  assert.ok(same(name));
  assert.equal(same(ref('fragment-1', 'announces a new launch')), false);
  assert.equal(same(ref('fragment-1', label)), false);
  assert.equal(sourcePublicationDateEvidence(draft([name]), source).date, '2026-10-23');
});

test('updated, copyright, event dates, missing years and invalid calendar dates are not publication dates', () => {
  const body = 'A company released an updated model for public evaluation.';
  for (const text of [
    `Updated: Oct 23, 2026\n\n${body}`,
    `Last published update: Oct 23, 2026\n\n${body}`,
    `© 2026 Example Company\n\n${body}`,
    `On Oct 23, 2026 the company held a conference.\n\n${body}`,
    `Oct 23, 2026\n\n${body}`,
    `Published: October 23\n\n${body}`,
    `Published: 2026-02-29\n\n${body}`,
    `Published: Oct 23, 2026 at 13:15 PM\n\n${body}`,
    `发布时间：2026-10-23 09:30 更新于 2026-10-24\n\n${body}`,
    `抓取时间：2026-10-23 09:30\n\n${body}`,
    `发布会时间：2026-10-23 09:30\n\n${body}`,
    `The launch was published on 2026-10-23 09:30\n\n${body}`,
    `Published: Oct 23, 2026; Updated: Oct 24, 2026\n\n${body}`,
    card('A product announcement', body, 'Updated: Oct 23, 2026'),
    card('A product announcement', body, 'Oct 23'),
    card('A product announcement', body, 'Feb 30, 2026'),
  ]) {
    const source = sourceFor(text);
    const result = assess(source, [draft([ref('fragment-1', body)])]);
    assert.deepEqual(collectSourcePublicationDates(source), [], text);
    assert.deepEqual(completeSourcePublicationDates(result, source), result, text);
  }
});

test('hints remain ordinary evidence and preserve CRLF quotes', () => {
  const source = sourceFor(
    card('A model announcement', 'A company released a new model to the public.').replaceAll(
      '\n',
      '\r\n',
    ),
  );
  assert.deepEqual(collectSourcePublicationDates(source), [
    {
      date: '2026-10-23',
      kind: 'news_card',
      evidence: ref('fragment-1', '3 min read\r\n\r\nOct 23, 2026'),
    },
  ]);
});

test('long whitespace cannot create an over-limit quote and one article label cannot date another article', () => {
  const body = 'A company released a new model to the public.';
  const undated = 'An unrelated company announced a separate research result.';
  const tooLongQuote = `A model announcement\n\n${body}\n\n3 min read\n\n${' '.repeat(600)}\n\nOct 23, 2026`;
  const multipleArticles = `Published: Oct 23, 2026\n\n${body}\n\n# Another article\n\n${undated}`;
  const twoBodies = `Published: Oct 23, 2026\n\n${body}\n\n${undated}`;
  for (const [text, quote] of [
    [tooLongQuote, body],
    [multipleArticles, undated],
    [twoBodies, undated],
  ]) {
    const source = sourceFor(text);
    const result = assess(source, [draft([ref('fragment-1', quote)])]);
    assert.deepEqual(collectSourcePublicationDates(source), []);
    assert.deepEqual(completeSourcePublicationDates(result, source), result);
  }
});

test('historical event-date contracts and non-null model dates are not rewritten', () => {
  const body = 'A company released a new model to the public.';
  const source = sourceFor(card('A model announcement', body));
  const result = assess(source, [draft([ref('fragment-1', body)])]);
  const historical = JSON.parse(JSON.stringify(result));
  delete historical.candidates[0].date_basis;
  assert.deepEqual(completeSourcePublicationDates(historical, source), historical);
  const provided = JSON.parse(JSON.stringify(result));
  provided.candidates[0].event_date = '2026-10-22';
  provided.candidates[0].event_date_evidence = [ref('fragment-1', '3 min read')];
  assert.deepEqual(completeSourcePublicationDates(provided, source), provided);
});

test('mixed publication and footer dates or consecutive metadata cannot masquerade as card content', () => {
  const body = 'Company Alpha released its first model to the public.';
  for (const text of [
    `A model launch announcement\n\n${body}\n\nPublished: Oct 20, 2026\n\n3 min read\n\nOct 23, 2026`,
    `Published: Oct 20, 2026\n\n${card('A model launch announcement', body)}`,
    `A model launch announcement\n\n${body}\n\nLast updated: Oct 23, 2026\n\n3 min read\n\nOct 23, 2026`,
    `Published: Oct 20, 2026\n\nPublished: Oct 23, 2026\n\n${body}`,
    `Updated: Oct 24, 2026\n\nPublished: Oct 23, 2026\n\n${body}`,
    `2026-10-20\n\nPublished: Oct 23, 2026\n\n${body}`,
  ]) {
    const source = sourceFor(text);
    const result = assess(source, [draft([ref('fragment-1', body)])]);
    assert.deepEqual(collectSourcePublicationDates(source), [], text);
    assert.deepEqual(completeSourcePublicationDates(result, source), result, text);
  }
});

const articleSource = (body, metadata, extra = []) =>
  buildGenerationSource(
    parseImportOutput({
      fragments: [
        ...body.map((text, index) => ({
          text,
          locator: {
            paragraph: index + 1,
            region: `html article 1; paragraphs ${index + 1}-${index + 1}`,
          },
        })),
        ...metadata.map((text) => ({
          text,
          locator: { region: 'html article 1; publication metadata' },
        })),
        ...extra,
      ],
    }),
  );

test('publication metadata completes only claims inside the same semantic article across fragments', () => {
  const body = [
    'First company releases a new public model.',
    'The new model improves retrieval accuracy.',
  ];
  const source = articleSource(body, [
    'article:published_time: 2026-10-30T18:00:21+00:00',
    'datePublished: 2026-10-30T14:00:21-04:00',
  ]);
  const result = assess(source, [
    draft(body.map((text, index) => ref(`fragment-${index + 1}`, text))),
  ]);
  const before = JSON.stringify({ source, result });
  const completed = completeSourcePublicationDates(result, source);
  assert.equal(completed.candidates[0].event_date, '2026-10-30');
  assert.deepEqual(completed.candidates[0].event_date_evidence, [
    ref('fragment-3', 'article:published_time: 2026-10-30T18:00:21+00:00'),
  ]);
  assert.deepEqual(collectSourcePublicationDates(source), [
    {
      date: '2026-10-30',
      evidence: completed.candidates[0].event_date_evidence[0],
      kind: 'article_metadata',
      fragment_ids: ['fragment-1', 'fragment-2'],
    },
  ]);
  assert.equal(JSON.stringify({ source, result }), before);
});

test('a publisher byline and matching metadata bind claims from separate sections of the article', () => {
  const first = 'Two institutions announced a research centre.';
  const second = 'The centre will coordinate national research.';
  const metadata = 'article:published_time: 2026-12-20T15:25:00+05:30';
  const label = 'First Published: Dec 20, 2026 | 3:25 PM IST';
  const source = articleSource(['Science news\n\n' + label, first, second], [metadata]);
  const candidate = draft([ref('fragment-2', first), ref('fragment-3', second)]);
  assert.deepEqual(sourcePublicationDateEvidence(candidate, source), {
    date: '2026-12-20',
    evidence: [ref('fragment-4', metadata)],
  });
  const matches = createClaimSourceMatcher(candidate, source);
  assert.ok(matches(ref('fragment-4', metadata), 'date'));
  assert.ok(matches(ref('fragment-1', label), 'date'));
  assert.equal(matches(ref('fragment-4', metadata)), false);
  assert.equal(matches(ref('fragment-1', label)), false);
});

test('an article byline with reading time at a packing boundary keeps its metadata and headline together', () => {
  const title = 'Example Lab research mission';
  const label = 'First Published: Dec 20, 2026 | 3:25 PM IST';
  const body = 'Example Lab launched its first satellite.';
  const metadata = 'article:published_time: 2026-12-20T15:25:00+05:30';
  const source = articleSource([[title, label, '3 min read'].join('\n\n'), body], [metadata]);
  const candidate = draft([ref('fragment-1', title), ref('fragment-2', body)]);
  const same = createClaimSourceMatcher(candidate, source);
  assert.ok(same(ref('fragment-1', label), 'date'));
  assert.ok(same(ref('fragment-3', metadata), 'date'));
  assert.equal(same(ref('fragment-1', label)), false);
  assert.equal(same(ref('fragment-3', metadata)), false);
});

test('document metadata requires an independent publication line inside the claim section', () => {
  const label = '发布时间：2026-12-20 09:30';
  const body = '该公司展示了第一台自主研制的人形机器人。';
  const date = 'article:published_time: 2026-12-20T09:30:00+08:00';
  const heading = '人形机器人展示';
  const article = (line) => [heading, line, '记者 张三', body].join('\n\n');
  const sourceWith = (line, more = []) =>
    buildGenerationSource(
      parseImportOutput({
        fragments: [
          { text: '新闻频道', locator: { region: 'html ancillary; paragraphs 1-1' } },
          { text: article(line), locator: { paragraph: 2, region: 'paragraphs 2-5' } },
          { text: date, locator: { region: 'html document; publication metadata' } },
          ...more,
        ],
      }),
    );
  const source = sourceWith(label);
  const candidate = draft([ref('fragment-2', body)]);
  const metadata = ref('fragment-3', date);
  const same = createClaimSourceMatcher(candidate, source);
  assert.ok(same(metadata, 'date'));
  assert.ok(same(ref('fragment-2', label), 'date'));
  assert.equal(same(metadata), false);
  assert.equal(same(ref('fragment-1', '新闻频道')), false);
  const completed = completeSourcePublicationDates(assess(source, [candidate]), source);
  assert.equal(completed.candidates[0].event_date, '2026-12-20');
  assert.deepEqual(completed.candidates[0].event_date_evidence, [metadata]);

  const other = { text: '另一篇报道介绍了完全不同的产品。', locator: { region: 'paragraphs 6-6' } };
  const separate = sourceWith(label, [other]);
  const borrowed = draft([ref('fragment-4', other.text)]);
  assert.equal(createClaimSourceMatcher(borrowed, separate)(metadata, 'date'), false);
  assert.equal(sourcePublicationDateEvidence(borrowed, separate), undefined);
  for (const ambiguous of [
    sourceWith('2026-12-20'),
    sourceWith('更新时间：2026-12-20'),
    sourceWith('发布时间：2026-12-19'),
    sourceWith('发布时间：未知'),
    sourceWith(label, [{ ...other, text: article(label) }]),
    sourceWith(label, [{ ...other, text: '3 min read' }]),
    sourceWith(label, [{ ...other, locator: { region: 'html article 1; paragraphs 6-6' } }]),
    sourceWith(label, [
      { text: 'pubdate: 2026-12-19', locator: { region: 'html document; publication metadata' } },
    ]),
  ]) {
    assert.equal(sourcePublicationDateEvidence(candidate, ambiguous), undefined);
    assert.equal(createClaimSourceMatcher(candidate, ambiguous)(metadata, 'date'), false);
  }
});

test('a conflict, malformed timestamp or unrelated suffix still blocks metadata date evidence', () => {
  const body = 'The team described its research centre.';
  const candidate = draft([ref('fragment-2', body)]);
  const metadata = 'datePublished: 2026-12-20';
  for (const byline of [
    'Dec 19, 2026 | 3:25 PM IST',
    'Dec 20, 2026 | 0:25 PM IST',
    'Dec 20, 2026 | 3:25 PM IST | Updated Dec 21, 2026',
    'Dec 20, 2026 | 3:25 PM (ABC)',
    'Dec 20, 2026 | 3:25 PM GMT+14:30',
    'Dec 20, 2026 | 3:25 PM UTC+15',
    'Dec 20, 2026 | 3:25 PM (KST',
  ]) {
    const source = articleSource(['First Published: ' + byline, body], [metadata]);
    assert.equal(sourcePublicationDateEvidence(candidate, source), undefined, byline);
    const matches = createClaimSourceMatcher(candidate, source);
    assert.equal(matches(ref('fragment-3', metadata), 'date'), false, byline);
  }
});

test('participant matching permits other sections of the same article without borrowing nearby content', () => {
  const first = 'A team published a new model.';
  const second = 'Beta presented its findings.';
  for (const dates of [[], ['pubdate: 2026-12-14']]) {
    const source = articleSource([first, second], dates, [
      { text: second, locator: { region: 'html article 2; paragraphs 1-1' } },
      { text: second, locator: { region: 'html ancillary; paragraphs 2-2' } },
      { text: second, locator: { paragraph: 3 } },
    ]);
    const same = createClaimSourceMatcher(draft([ref('fragment-1', first)]), source);
    assert.equal(same(ref('fragment-2', second)), true);
    if (dates.length) assert.ok(same(ref('fragment-3', dates[0]), 'date'));
    for (const fragment of source.fragments.slice(2))
      assert.equal(same(ref(fragment.id, fragment.text)), false);
  }
});

test('a leading publication label can date later sections in its own article, never label-only claims', () => {
  const label = '发布于 2026-12-14 23:45:00 +0800';
  const body = 'The first mission launched on December 1, 2026.';
  const source = articleSource(
    [`Space station research\n\n${label}\n\nUpdated: Dec 16, 2026`, body],
    [],
  );
  const result = assess(source, [
    draft([ref('fragment-2', body)]),
    draft([ref('fragment-1', '2026-12-14')]),
  ]);
  const completed = completeSourcePublicationDates(result, source);
  assert.equal(completed.candidates[0].event_date, '2026-12-14');
  assert.deepEqual(completed.candidates[0].event_date_evidence, [ref('fragment-1', label)]);
  assert.equal(completed.candidates[1].event_date, null);
});

test('article labels reject conflicting metadata, ambiguous times and publication lines in later body sections', () => {
  const title = 'Space station research';
  const body = 'The first mission launched on December 1, 2026.';
  const lead = `${title}\n\nPublished: Dec 14, 2026 at 09:30 UTC`;
  for (const source of [
    articleSource([lead, body], ['pubdate: 2026-12-16 08:00:00']),
    articleSource([lead, body, '发布日期：2026年12月16日'], []),
    articleSource([lead, body, 'Published: yesterday'], []),
    articleSource([title, `Published: 2026-12-14\n\n${body}`], []),
    articleSource([`${lead}\n\n3 min read\n\n2026-12-16`, body], []),
    articleSource([`${title}\n\nUpdated: Dec 14, 2026`, body], []),
    articleSource([`${title}\n\nDec 14, 2026 09:30 UTC`, body], []),
  ]) {
    const result = assess(source, [draft([ref('fragment-2', body)])]);
    assert.deepEqual(collectSourcePublicationDates(source), []);
    assert.deepEqual(completeSourcePublicationDates(result, source), result);
  }
});

test('a news list without dated footers cannot inherit the page date across packing boundaries', () => {
  const lead = 'Latest news\n\nPublished: Dec 14, 2026';
  const first = 'First story\n\nNASA launched a mission.\n\n3 min read';
  const second = 'Second story\n\nAWS launched a new service.\n\n4 min read';
  for (const body of [[lead, first, second], [[lead, first, second].join('\n\n')]]) {
    const source = articleSource(body, ['datePublished: 2026-12-14']);
    const claim = draft([ref(`fragment-${body.length}`, 'AWS launched a new service.')]);
    assert.deepEqual(collectSourcePublicationDates(source), []);
    assert.equal(sourcePublicationDateEvidence(claim, source), undefined);
    const same = createClaimSourceMatcher(claim, source);
    assert.equal(
      same(ref(`fragment-${body.length + 1}`, 'datePublished: 2026-12-14'), 'date'),
      false,
    );
    assert.equal(same(ref(`fragment-${body.length === 1 ? 1 : 2}`, 'NASA')), false);
  }
});

test('unscoped text, other article bodies and metadata-only claims cannot inherit an article date', () => {
  const body = 'First company releases a new public model.';
  const other = 'Second company announces an unrelated model.';
  const metadata = 'datePublished: 2026-10-30';
  const source = articleSource(
    [body],
    [metadata],
    [
      { text: other, locator: { paragraph: 2 } },
      { text: other, locator: { region: 'html article 2; paragraphs 1-1', paragraph: 1 } },
    ],
  );
  for (const evidence of [
    [ref('fragment-3', other)],
    [ref('fragment-4', other)],
    [ref('fragment-2', metadata)],
    [ref('fragment-1', body), ref('fragment-3', other)],
  ]) {
    const result = assess(source, [draft(evidence)]);
    assert.deepEqual(completeSourcePublicationDates(result, source), result);
  }
});

test('claims spanning separate articles cannot share a date even when both dates are equal', () => {
  const first = 'First company releases a new public model.';
  const second = 'Second company announces an unrelated model.';
  const source = articleSource(
    [first],
    ['datePublished: 2026-10-30'],
    [
      { text: second, locator: { region: 'html article 2; paragraphs 1-1', paragraph: 1 } },
      {
        text: 'datePublished: 2026-10-30',
        locator: { region: 'html article 2; publication metadata' },
      },
    ],
  );
  const result = assess(source, [draft([ref('fragment-1', first), ref('fragment-3', second)])]);
  assert.deepEqual(completeSourcePublicationDates(result, source), result);
});

test('conflicting, malformed, updated-only and document-only metadata never complete a date', () => {
  const body = 'First company releases a new public model.';
  for (const metadata of [
    ['datePublished: 2026-10-30', 'article:published_time: 2026-10-29'],
    ['datePublished: 2026-02-30'],
    ['datePublished: 2026-10-30T25:00:00Z'],
    ['datePublished: 2026-10-30T23:60:00'],
    ['datePublished: 2026-10-30T23:59:00+1460'],
    ['datePublished: 2026-10-30T23:59:00+14:30'],
    ['publish_date: 2026-10-30 20:00:00', 'pubdate: 2026-10-29T12:00:00+0800'],
    ['dateCreated: 2026-10-30'],
    ['crawlTime: 2026-10-30T09:00:00Z'],
    ['datePublished: 2026-10-30', 'datePublished: yesterday'],
    ['dateModified: 2026-10-30'],
  ]) {
    const source = articleSource([body], metadata);
    const result = assess(source, [draft([ref('fragment-1', body)])]);
    assert.deepEqual(collectSourcePublicationDates(source), []);
    assert.deepEqual(completeSourcePublicationDates(result, source), result);
  }
  const source = sourceFor(body, 'datePublished: 2026-10-30');
  const result = assess(source, [draft([ref('fragment-1', body)])]);
  assert.deepEqual(completeSourcePublicationDates(result, source), result);
  const conflicting = articleSource(
    [`Published: Oct 29, 2026\n\n${body}`],
    ['datePublished: 2026-10-30'],
  );
  assert.deepEqual(collectSourcePublicationDates(conflicting), []);
});

test('HTML publication time stays original source date and never rewrites a model-provided date', () => {
  const body = 'First company releases a new public model.';
  const source = articleSource([body], ['time[datetime]: 2026-10-06']);
  const result = assess(source, [draft([ref('fragment-1', body)])]);
  assert.equal(
    completeSourcePublicationDates(result, source).candidates[0].event_date,
    '2026-10-06',
  );
  const supplied = JSON.parse(JSON.stringify(result));
  supplied.candidates[0].event_date = '2026-10-29';
  assert.deepEqual(completeSourcePublicationDates(supplied, source), supplied);
});

test('reviewing existing dates resolves the unique claim source without trusting or changing saved data', () => {
  const body = 'The team described its mission on December 13, 2026.';
  const metadata = 'datePublished: 2026-12-11T23:30:00-05:00';
  const source = articleSource([body], [metadata]);
  const candidate = assess(source, [draft([ref('fragment-1', body)])]).candidates[0];
  const recorded = {
    ...candidate,
    event_date: '2026-12-13',
    event_date_evidence: [ref('fragment-1', 'December 13, 2026')],
  };
  const before = JSON.stringify({ candidate, recorded, source });
  for (const input of [candidate, recorded])
    assert.deepEqual(sourcePublicationDateEvidence(input, source), {
      date: '2026-12-11',
      evidence: [ref('fragment-2', metadata)],
    });
  assert.equal(JSON.stringify({ candidate, recorded, source }), before);
  for (const input of [
    { ...recorded, date_basis: undefined },
    { ...recorded, claims: [] },
    { ...recorded, claims: [{ text: 'No source', evidence: [] }] },
    { ...recorded, claims: [{ text: 'No source', evidence: [ref('fragment-1', 'Absent')] }] },
  ])
    assert.equal(sourcePublicationDateEvidence(input, source), undefined);
  assert.equal(
    sourcePublicationDateEvidence(
      recorded,
      articleSource([body], [metadata, 'pubdate: 2026-12-10']),
    ),
    undefined,
  );
});

test('archive date quotes must identify a real, unambiguous original date', () => {
  for (const quote of [
    '2026-12-01',
    'Published on December 1, 2026',
    '发布日期：2026年12月1日',
    'article:published_time: 2026-12-01T22:30:00-05:00',
    '3 min read\n\nDec. 1, 2026',
  ])
    assert.equal(publicationQuoteDate(quote), '2026-12-01', quote);
  for (const quote of [
    null,
    '',
    '2026-02-31',
    'Updated 2026-12-01',
    'Published December 1, 2026 or December 2, 2026',
    'Company launched in 2026-12-01',
    '3 min read',
  ])
    assert.equal(publicationQuoteDate(quote), null);
});
