import { test } from 'node:test';
import assert from 'node:assert/strict';
import { projectEditorialEntityLinks } from '../lib/editorial-entity-links.ts';
import {
  insightInput,
  selectInsightSignals,
  validateInsightReport,
  currentInsight,
  createCurrentInsightValidator,
  InsightReportValidationError,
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
test('report rejects invented citations and exposed reasoning', () => {
  assert.throws(
    () => validateInsightReport(report(['invented']), ['a', 'b']),
    /invalid_insight_citation/,
  );
  assert.throws(
    () => validateInsightReport({ ...report(['a']), summary: '<think>hidden</think>' }, ['a']),
    /invalid_insight/,
  );
});
test('empty uncertainty remains rejected with fixed field diagnostics and no report content', () => {
  for (const value of ['', ' ', '\n\t']) {
    assert.throws(
      () => validateInsightReport({ ...report(['a']), uncertainties: [value] }, ['a']),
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
          ...report(['a']),
          sections: [{ heading: '标'.repeat(101), body: '正文', signalIds: ['a'] }],
        },
        ['a'],
      ),
    { message: 'invalid_insight', field: 'sections.heading', reason: 'too_long' },
  );
  assert.doesNotThrow(() => validateInsightReport(report(['a']), ['a']));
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
