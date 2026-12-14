import { test } from 'node:test';
import assert from 'node:assert/strict';
import { projectEditorialEntityLinks } from '../lib/editorial-entity-links.ts';
import { activeInsightHistory, insightCoverage } from '../lib/topic-insight-coverage.ts';
import {
  insightInput,
  selectInsightSignals,
  prepareInsightCandidates,
  validateInsightResponse,
  validateInsightReport,
  currentInsight,
  createInsightSnapshot,
  createCurrentInsightValidator,
  InsightReportValidationError,
  insightReportSchema,
} from '../lib/topic-insight-core.ts';

const signal = (id, day, overrides = {}) => ({
  id,
  title: `事件 ${id}`,
  summary: '公开摘要',
  occurred_at: `${day}T12:00:00.000Z`,
  topics: ['topic-ai'],
  public_version: 1,
  publication_revision: 1,
  public_people: [],
  public_organizations: [],
  public_sources: [],
  entities: [],
  ...overrides,
});
const report = (ids) => ({
  title: '专题判断',
  summary: '这是结合信号的判断，不是独立核验。',
  sections: [{ heading: '证据与变化', body: '依据所列信号，仍有不确定性。', signalIds: ids }],
  uncertainties: ['样本范围和来源覆盖尚未核验。'],
});
const evidenceSignals = [
  signal('a', '2026-09-20', { summary: '实验室已部署两套样机，\n目前仍在试点阶段。' }),
  signal('b', '2026-09-19', { summary: '采购方尚未公布批量订单。' }),
];
const conclusion = {
  claim: '部署已进入试点，规模采购仍待验证。',
  evidence: [
    { signalId: 'a', fact: '已部署两套样机， 目前仍在试点阶段。' },
    { signalId: 'b', fact: '采购方尚未公布批量订单。' },
  ],
  implication: '采购方仍要验证现场表现，尚不能从样机部署推断批量需求。',
  limitation: '公开订单可能滞后于签约。',
  watchFor: '若采购方披露批量订单和验收数量，将上调对商业部署的判断。',
};
const newReport = (ids) => ({ ...report(ids), conclusions: [conclusion] });
test('only current same-scope reports and drafts cover evidence, even outside a shorter window', () => {
  const third = signal('c', '2026-09-10');
  const [a, b, c] = [...evidenceSignals, third].map(insightInput);
  const topic = ['topic-ai'];
  const draft = {
    topicIds: topic,
    inputs: [a, c],
    citedSignalIds: ['a', 'c'],
    publishedTitle: null,
  };
  const prior = {
    ...draft,
    inputs: [b, c],
    citedSignalIds: ['b', 'c'],
    publishedTitle: '公开报告',
  };
  const snapshot = createInsightSnapshot([...evidenceSignals, third]);
  const history = activeInsightHistory([draft, prior], snapshot);
  assert.equal(insightCoverage(history, topic, ['b', 'a']), null);
  assert.deepEqual(insightCoverage([draft], topic, ['a', 'b']), { newSignalIds: ['b'] });
  assert.deepEqual(insightCoverage([prior], topic, ['a', 'b']), {
    newSignalIds: ['a'],
    latestPublished: { title: '公开报告', citedSignalIds: ['b'] },
  });
  assert.deepEqual(insightCoverage(history, ['topic-other'], ['a', 'b']), {});
  assert.deepEqual(
    insightCoverage([{ ...draft, topicIds: ['topic-ai', 'topic-other'] }], topic, ['a', 'b']),
    {},
  );
  assert.deepEqual(activeInsightHistory(history, createInsightSnapshot(evidenceSignals)), []);
  for (const stale of [
    null,
    b,
    { ...c, version: 2 },
    { ...c, revision: 2 },
    { ...c, digest: 'changed' },
  ]) {
    assert.deepEqual(activeInsightHistory([{ ...prior, inputs: [b, stale] }], snapshot), []);
  }
});
test('follow-ups must cite fresh evidence in conclusions, not just list it in a section', () => {
  const fresh = signal('c', '2026-09-21', { summary: '已经完成验收。' });
  const signals = [...evidenceSignals, fresh];
  const candidates = [{ id: 'topic-ai', signalIds: ['a', 'b', 'c'], newSignalIds: ['c'] }];
  const value = {
    topicId: 'topic-ai',
    selectionReason: '现场新增验收结果。',
    report: newReport(['a', 'b', 'c']),
  };
  const expected = { message: 'insight_duplicate_evidence', reason: 'no_new_evidence' };
  assert.throws(() => validateInsightResponse(value, signals, candidates), expected);
  assert.throws(() => validateInsightResponse(value.report, signals, undefined, ['c']), expected);
  const updated = globalThis.structuredClone(value);
  updated.report.conclusions[0].evidence.push({ signalId: 'c', fact: fresh.summary });
  assert.deepEqual(validateInsightResponse(updated, signals, candidates).report, updated.report);
  assert.deepEqual(
    validateInsightResponse(updated.report, signals, undefined, ['c']).report,
    updated.report,
  );
});
test('only current published signals in the 30-day event window become analysis inputs', () => {
  const result = selectInsightSignals(
    [
      signal('a', '2026-09-20'),
      signal('b', '2026-09-19'),
      signal('legacy', '2026-09-18', { public_version: undefined }),
      signal('old', '2026-07-01'),
      signal('future', '2026-10-01'),
      signal('other', '2026-09-20', { topics: ['topic-security'] }),
    ],
    ['topic-ai'],
    new Date('2026-09-26T00:00:00Z'),
  );
  assert.deepEqual(
    result.signals.map((entry) => entry.id),
    ['a', 'b'],
  );
});
test('weekly selection offers all qualifying topics and ignores off-window evidence', () => {
  const end = new Date('2026-09-26T12:00:00Z');
  const signals = [
    signal('spread-a', '2026-09-19', {
      topics: ['x', 'x', 'parent'],
      source_url: 'https://one.example/news',
    }),
    signal('spread-b', '2026-09-26', {
      topics: ['x', 'parent'],
      public_sources: [{ url: 'https://two.example/item' }],
    }),
    ...Array.from({ length: 6 }, (_, i) =>
      signal('burst-' + i, '2026-09-25', {
        topics: ['y'],
        source_url: 'https://press.example/item',
      }),
    ),
    signal('stale', '2026-09-18', { topics: ['x'] }),
    signal('future', '2026-09-27', { topics: ['x'] }),
  ];
  const tracked = ['x', 'y'].map((id) => ({ id, title: id }));
  const result = prepareInsightCandidates([...signals, signals[0]], tracked, end);
  assert.deepEqual(
    result.candidates.map((c) => c.id),
    ['x', 'y'],
  );
  assert.deepEqual(result.candidates[0].signalIds, ['spread-b', 'spread-a']);
  assert.equal(result.windowStart, '2026-09-19T12:00:00.000Z');
  const fortnight = prepareInsightCandidates(signals, tracked, end, 14);
  assert.equal(fortnight.windowStart, '2026-09-12T12:00:00.000Z');
  assert.deepEqual(fortnight.candidates[0].signalIds, ['spread-b', 'spread-a', 'stale']);
  assert.throws(
    () => prepareInsightCandidates(signals, tracked, end, 0),
    /invalid_insight_configuration/,
  );
  assert.deepEqual(
    prepareInsightCandidates(signals.toReversed(), tracked.toReversed(), end),
    result,
  );
  assert.throws(
    () => prepareInsightCandidates([signals[0], signals[0]], tracked, end),
    /insight_insufficient_evidence/,
  );
});
test('weekly selection shares the evidence budget and sends overlapping signals only once', () => {
  const signals = Array.from({ length: 101 }, (_, i) =>
    signal(String(i).padStart(3, '0'), '2026-09-26', { topics: ['b', 'a'] }),
  );
  const result = prepareInsightCandidates(
    signals,
    ['b', 'a'].map((id) => ({ id, title: id })),
    new Date('2026-09-26T12:00:00Z'),
  );
  assert.deepEqual(
    result.candidates.map((c) => c.id),
    ['a', 'b'],
  );
  assert.ok(result.candidates.every((c) => c.signalCount === 101 && c.signalIds.length === 100));
  assert.equal(result.signals.length, 100);
  assert.equal(result.signals.at(-1).id, '099');
});
test('AI may choose the smaller topic but can cite only its frozen distinct signals', () => {
  const candidates = [
    { id: 'topic-large', title: '大类', signalCount: 15, signalIds: ['outside', 'b'] },
    { id: 'topic-small', title: '小类', signalCount: 2, signalIds: ['a', 'b'] },
  ];
  const value = {
    topicId: 'topic-small',
    selectionReason: '两项试点使商业化条件首次可检验。',
    report: newReport(['a', 'b']),
  };
  const signals = [...evidenceSignals, signal('outside', '2026-09-20')];
  assert.deepEqual(validateInsightResponse(value, signals, candidates).selection, {
    topicId: value.topicId,
    reason: value.selectionReason,
  });
  assert.throws(
    () => validateInsightResponse({ ...value, topicId: 'made-up' }, signals, candidates),
    { field: 'topicId' },
  );
  assert.throws(
    () => validateInsightResponse({ ...value, selectionReason: ' ' }, signals, candidates),
    { field: 'selectionReason' },
  );
  assert.throws(
    () =>
      validateInsightResponse({ ...value, report: newReport(['outside']) }, signals, candidates),
    /invalid_insight_citation/,
  );
});
test('report rejects invented citations and exposed reasoning', () => {
  assert.throws(
    () => validateInsightReport(newReport(['invented']), evidenceSignals),
    /invalid_insight_citation/,
  );
  assert.throws(
    () =>
      validateInsightReport(
        { ...newReport(['a']), summary: '<think>hidden</think>' },
        evidenceSignals,
      ),
    /invalid_insight/,
  );
});
test('empty uncertainty remains rejected with fixed field diagnostics and no report content', () => {
  for (const value of ['', ' ', '\n\t']) {
    assert.throws(
      () => validateInsightReport({ ...newReport(['a']), uncertainties: [value] }, evidenceSignals),
      (error) => {
        assert.ok(error instanceof InsightReportValidationError);
        assert.equal(error.message, 'invalid_insight');
        assert.equal(error.field, 'uncertainties.item');
        assert.equal(error.reason, 'empty');
        assert.equal(error.cause, undefined);
        return true;
      },
    );
  }
  assert.throws(
    () =>
      validateInsightReport(
        {
          ...newReport(['a']),
          sections: [{ heading: '标'.repeat(101), body: '正文', signalIds: ['a'] }],
        },
        evidenceSignals,
      ),
    { message: 'invalid_insight', field: 'sections.heading', reason: 'too_long' },
  );
  assert.doesNotThrow(() => validateInsightReport(newReport(['a']), evidenceSignals));
});
test('new conclusions bind each excerpt to the cited signal and require a testable judgment', () => {
  const generated = newReport(['a', 'b']);
  const validate = (conclusions) =>
    validateInsightReport({ ...generated, conclusions }, evidenceSignals);
  assert.deepEqual(validate([conclusion]), generated);
  assert.ok(insightReportSchema.required.includes('conclusions'));
  assert.throws(() => validateInsightReport(report(['a']), evidenceSignals), {
    field: 'conclusions',
  });
  assert.throws(() => validate([]), { field: 'conclusions', reason: 'invalid_count' });
  for (const field of ['claim', 'implication', 'limitation', 'watchFor']) {
    assert.throws(() => validate([{ ...conclusion, [field]: ' ' }]), {
      field: 'conclusions.' + field,
      reason: 'empty',
    });
  }
  for (const watchFor of ['继续观察。', 'T.B.D.', '—']) {
    assert.throws(() => validate([{ ...conclusion, watchFor }]), {
      field: 'conclusions.watchFor',
      reason: 'placeholder',
    });
  }
  assert.throws(() => validate([{ ...conclusion, evidence: [] }]), {
    field: 'conclusions.evidence',
  });
  const [first, second] = conclusion.evidence;
  for (const evidence of [
    [{ ...first, fact: second.fact }],
    [{ ...first, fact: '实验室已部署两百套样机。' }],
  ]) {
    assert.throws(() => validate([{ ...conclusion, evidence }]), {
      message: 'invalid_insight_citation',
    });
  }
  const stored = {
    kind: 'topic_insight',
    topicIds: ['topic-ai'],
    windowStart: '2026-08-27T00:00:00Z',
    windowEnd: '2026-09-26T00:00:00Z',
    generatedAt: '2026-09-26T01:00:00Z',
    inputs: evidenceSignals.map(insightInput),
    report: generated,
  };
  assert.deepEqual(currentInsight(stored, evidenceSignals)?.report, generated);
  assert.equal(
    currentInsight({ ...stored, report: { ...generated, conclusions: [] } }, evidenceSignals),
    null,
  );
  const legacy = report(['a', 'b']);
  assert.deepEqual(currentInsight({ ...stored, report: legacy }, evidenceSignals)?.report, legacy);
});
test('preserves distinct verified excerpts from a signal and folds only identical generated citations', () => {
  const [first, second] = conclusion.evidence;
  const validate = (extra, mode = 'generated') =>
    validateInsightReport(
      {
        ...newReport(['a', 'b']),
        conclusions: [{ ...conclusion, evidence: [first, extra, second] }],
      },
      evidenceSignals,
      mode,
    );
  const repeated = { ...first, fact: first.fact.replace(' ', '\n') };
  assert.deepEqual(validate(repeated).conclusions, [conclusion]);
  assert.throws(() => validate(repeated, 'stored'), {
    field: 'conclusions.evidence.signalId',
    reason: 'duplicate_signal',
  });
  const otherFact = { ...first, fact: '实验室已部署两套样机' };
  const generated = validate(otherFact);
  assert.deepEqual(generated.conclusions[0].evidence, [first, otherFact, second]);
  const saved = {
    kind: 'topic_insight',
    topicIds: ['topic-ai'],
    selectionReason: '现场试点披露了新的结果。',
    windowStart: '2026-09-14T00:00:00Z',
    windowEnd: '2026-09-21T00:00:00Z',
    generatedAt: '2026-09-21T01:00:00Z',
    inputs: evidenceSignals.map(insightInput),
    report: generated,
  };
  assert.deepEqual(currentInsight(saved, evidenceSignals)?.report, generated);
  assert.equal(currentInsight(saved, evidenceSignals.slice(1)), null);
  const repeatedAfterOtherFact = {
    ...generated,
    conclusions: [{ ...conclusion, evidence: [first, otherFact, second, repeated] }],
  };
  assert.deepEqual(validateInsightReport(repeatedAfterOtherFact, evidenceSignals), generated);
  assert.throws(() => validateInsightReport(repeatedAfterOtherFact, evidenceSignals, 'stored'), {
    reason: 'duplicate_signal',
  });
  assert.throws(() => validate({ ...first, fact: '已经实现批量部署。' }), {
    field: 'conclusions.evidence.fact',
    reason: 'invalid_citation',
  });
});
test('only an unambiguous in-topic excerpt can recover an unknown generated conclusion citation', () => {
  const [first, second] = conclusion.evidence;
  const candidates = [
    { id: 'selected', title: '试点', signalCount: 2, signalIds: ['a', 'b'] },
    { id: 'other', title: '其他', signalCount: 2, signalIds: ['b', 'outside'] },
  ];
  const outside = signal('outside', '2026-09-20', {
    summary: '另一组测试已连续运行十八个月且完成三轮评测。',
  });
  const response = (citation, other = outside, sectionIds = ['a', 'b']) =>
    validateInsightResponse(
      {
        topicId: 'selected',
        selectionReason: '试点证据充足。',
        report: {
          ...report(sectionIds),
          conclusions: [{ ...conclusion, evidence: [citation, second] }],
        },
      },
      [...evidenceSignals, other],
      candidates,
    );
  const unknown = { ...first, signalId: 'typo' };
  assert.deepEqual(response(unknown).report.conclusions, [conclusion]);
  assert.throws(
    () =>
      validateInsightReport(
        { ...report(['a', 'b']), conclusions: [{ ...conclusion, evidence: [unknown, second] }] },
        evidenceSignals,
        'stored',
      ),
    { field: 'conclusions.evidence.signalId', reason: 'unknown_signal' },
  );
  for (const [citation, other] of [
    [{ ...unknown, fact: '已部署两套样机' }, outside],
    [unknown, { ...outside, summary: evidenceSignals[0].summary }],
  ]) {
    assert.throws(() => response(citation, other), {
      field: 'conclusions.evidence.signalId',
      reason: 'unknown_signal',
    });
  }
  // Even a matching excerpt from the selected topic cannot override an explicit cross-topic ID.
  assert.throws(() => response({ ...first, signalId: 'outside' }), {
    field: 'conclusions.evidence.signalId',
    reason: 'off_topic_signal',
  });
  assert.throws(() => response({ ...unknown, fact: outside.summary }), {
    field: 'conclusions.evidence.signalId',
  });
  assert.throws(() => response(unknown, outside, ['typo', 'b']), { field: 'sections.signalIds' });
});
test('a signal may support multiple judgments but never counts as two distinct sources', () => {
  const first = conclusion.evidence[0];
  const otherFact = { ...first, fact: '仍在试点阶段。' };
  const validate = (sectionIds) =>
    validateInsightResponse(
      {
        topicId: 'selected',
        selectionReason: '试点证据充足。',
        report: {
          ...report(sectionIds),
          conclusions: [
            { ...conclusion, evidence: [first, otherFact, first] },
            { ...conclusion, claim: '规模化仍取决于后续验收结果。', evidence: [first] },
          ],
        },
      },
      evidenceSignals,
      [{ id: 'selected', title: '试点', signalCount: 2, signalIds: ['a', 'b'] }],
    );
  assert.deepEqual(
    validate(['b']).report.conclusions.map((item) => item.evidence),
    [[first, otherFact], [first]],
  );
  assert.throws(() => validate(['a']), { field: 'sections.signalIds', reason: 'invalid_count' });
});
test('an edited or withdrawn source invalidates an already published insight', () => {
  const signals = [signal('a', '2026-09-20'), signal('b', '2026-09-19')];
  const result = {
    kind: 'topic_insight',
    topicIds: ['topic-ai'],
    windowStart: '2026-08-27T00:00:00Z',
    windowEnd: '2026-09-26T00:00:00Z',
    generatedAt: '2026-09-26T01:00:00Z',
    inputs: signals.map(insightInput),
    report: report(['a', 'b']),
  };
  assert.equal(currentInsight(result, signals)?.report.title, '专题判断');
  assert.equal(
    currentInsight(result, [{ ...signals[0], summary: '修订后的摘要' }, signals[1]]),
    null,
  );
  assert.equal(currentInsight(result, [signals[0]]), null);
});

test('public report evidence survives name-only resource linking but still observes edits and withdrawals', () => {
  const person = { id: 'person-0', name: 'Researcher', event_role: '作者' };
  const organization = { id: 'organization-0', name: 'Research Lab', event_role: '研究单位' };
  const original = signal('a', '2026-09-20', {
    publication_basis: 'manual_confirmation',
    public_people: [person],
    public_organizations: [organization],
  });
  const other = signal('b', '2026-09-19');
  const published = {
    kind: 'topic_insight',
    topicIds: ['topic-ai'],
    windowStart: '2026-08-27T00:00:00Z',
    windowEnd: '2026-09-26T00:00:00Z',
    generatedAt: '2026-09-26T01:00:00Z',
    inputs: [original, other].map(insightInput),
    report: report(['a', 'b']),
  };
  const catalog = [
    { id: 'person-researcher', type: 'person', name: person.name, status: 'active' },
    { id: 'company-lab', type: 'company', name: organization.name, status: 'active' },
  ];
  const show = (rows) => projectEditorialEntityLinks(rows, catalog);
  const displayed = show([original, other]);
  assert.deepEqual(displayed[0].entities, ['person-researcher', 'company-lab']);
  assert.deepEqual(insightInput(displayed[0]), published.inputs[0]);
  assert.ok(currentInsight(published, displayed));
  assert.ok(currentInsight(published, projectEditorialEntityLinks(displayed, [])));
  for (const change of [
    { public_organizations: [{ ...organization, event_role: '资助单位' }] },
    { public_people: [] },
    { publication_revision: 2 },
    { public_version: 2 },
  ]) {
    assert.equal(currentInsight(published, show([{ ...original, ...change }, other])), null);
  }
  assert.equal(currentInsight(published, show([other])), null);
});

test('a report catalog hashes only cited evidence once per public snapshot', () => {
  const signals = ['a', 'b', 'c', 'unrelated'].map((id) => signal(id, '2026-09-20'));
  const reportFor = (entries) => ({
    kind: 'topic_insight',
    topicIds: ['topic-ai'],
    windowStart: '2026-08-27T00:00:00Z',
    windowEnd: '2026-09-26T00:00:00Z',
    generatedAt: '2026-09-26T01:00:00Z',
    inputs: entries.map(insightInput),
    report: report(entries.map((entry) => entry.id)),
  });
  const first = reportFor(signals.slice(0, 2));
  const second = reportFor(signals.slice(1, 3));
  const hashed = [];
  const validate = createCurrentInsightValidator(
    signals.map((entry) => ({
      ...entry,
      get summary() {
        hashed.push(entry.id);
        return entry.summary;
      },
    })),
  );
  assert.ok(validate(first));
  assert.ok(validate(second));
  assert.deepEqual(hashed, ['a', 'b', 'c']);
  const afterWithdrawal = createCurrentInsightValidator(
    signals.filter((entry) => entry.id !== 'a'),
  );
  assert.equal(afterWithdrawal(first), null);
  assert.ok(afterWithdrawal(second));
});
