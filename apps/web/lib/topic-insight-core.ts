import { createHash } from 'node:crypto';
import {
  defaultInsightWindowDays,
  insightWindowDays,
} from '../../../packages/database/src/insight-window.mjs';
import { getPublishedParticipants } from './editorial-entity-links.ts';
import { isEditorialSignal, type SignalEntry } from './public-signal-reader-core.ts';

export interface InsightInput {
  id: string;
  version: number | null;
  revision: number | null;
  digest: string;
}
export interface InsightConclusion {
  claim: string;
  evidence: { signalId: string; fact: string }[];
  implication: string;
  limitation: string;
  watchFor: string;
}
export interface InsightReport {
  title: string;
  summary: string;
  /** Reports published before the conclusions contract retain their original text. */
  conclusions?: InsightConclusion[];
  sections: { heading: string; body: string; signalIds: string[] }[];
  uncertainties: string[];
}
export const insightReportFields = [
  'report',
  'topicId',
  'selectionReason',
  'title',
  'summary',
  'conclusions',
  'conclusions.item',
  'conclusions.claim',
  'conclusions.evidence',
  'conclusions.evidence.signalId',
  'conclusions.evidence.fact',
  'conclusions.implication',
  'conclusions.limitation',
  'conclusions.watchFor',
  'sections',
  'sections.item',
  'sections.heading',
  'sections.body',
  'sections.signalIds',
  'uncertainties',
  'uncertainties.item',
] as const;
export const insightReportFailureReasons = [
  'wrong_type',
  'empty',
  'too_long',
  'invalid_count',
  'invalid_fields',
  'reasoning_markup',
  'control_character',
  'invalid_citation',
  'unknown_signal',
  'off_topic_signal',
  'duplicate_signal',
  'no_new_evidence',
  'placeholder',
] as const;
export class InsightReportValidationError extends Error {
  readonly field: (typeof insightReportFields)[number];
  readonly reason: (typeof insightReportFailureReasons)[number];
  constructor(
    field: (typeof insightReportFields)[number],
    reason: (typeof insightReportFailureReasons)[number],
    code:
      | 'invalid_insight'
      | 'invalid_insight_citation'
      | 'insight_duplicate_evidence' = 'invalid_insight',
  ) {
    super(code);
    this.name = 'InsightReportValidationError';
    this.field = field;
    this.reason = reason;
  }
}
export interface TopicInsightResult {
  kind: 'topic_insight';
  topicIds: string[];
  selectionReason?: string;
  windowStart: string;
  windowEnd: string;
  generatedAt: string;
  inputs: InsightInput[];
  report: InsightReport;
}
export function insightInput(entry: SignalEntry): InsightInput {
  const participants = getPublishedParticipants(entry);
  return {
    id: entry.id,
    version: entry.public_version ?? null,
    revision: entry.publication_revision ?? null,
    digest: createHash('sha256')
      .update(
        JSON.stringify({
          id: entry.id,
          title: entry.title,
          summary: entry.summary,
          analysis: entry.analysis ?? '',
          occurred_at: entry.occurred_at,
          topics: entry.topics,
          people: participants.public_people ?? [],
          organizations: participants.public_organizations ?? [],
          sources: entry.public_sources ?? [],
        }),
      )
      .digest('hex'),
  };
}
function recentInsightSignals(signals: SignalEntry[], end: Date, days: number) {
  const endMs = end.getTime();
  if (!Number.isFinite(endMs)) throw new Error('invalid_insight_window');
  const startMs = endMs - days * 86400000;
  const unique = new Map<string, SignalEntry>();
  for (const signal of signals) {
    const date = Date.parse(signal.occurred_at);
    if ((signal.public_version || isEditorialSignal(signal)) && date >= startMs && date <= endMs)
      unique.set(signal.id, signal);
  }
  return {
    signals: [...unique.values()].sort(
      (a, b) => Date.parse(b.occurred_at) - Date.parse(a.occurred_at) || a.id.localeCompare(b.id),
    ),
    windowStart: new Date(startMs).toISOString(),
    windowEnd: end.toISOString(),
  };
}

// Read the original scope of tasks queued before weekly automatic selection shipped.
export function selectInsightSignals(signals: SignalEntry[], topicIds: string[], end: Date) {
  const window = recentInsightSignals(signals, end, 30);
  const selected = window.signals.filter((s) => s.topics.some((id) => topicIds.includes(id)));
  if (selected.length > 100) throw new Error('insight_input_too_large');
  return { ...window, signals: selected };
}

export interface InsightTopicCandidate {
  id: string;
  title: string;
  signalCount: number;
  signalIds: string[];
  newSignalIds?: string[];
}

export function prepareInsightCandidates(
  signals: SignalEntry[],
  tracked: readonly { id: string; title: string }[],
  end: Date,
  days = defaultInsightWindowDays,
) {
  if (!insightWindowDays.includes(days)) throw new Error('invalid_insight_configuration');
  const window = recentInsightSignals(signals, end, days);
  const groups = new Map(tracked.map((topic) => [topic.id, { topic, signalIds: [] as string[] }]));
  for (const signal of window.signals) {
    for (const id of new Set(signal.topics)) groups.get(id)?.signalIds.push(signal.id);
  }
  const eligible = [...groups.values()]
    .filter((group) => group.signalIds.length >= 2)
    .sort((a, b) => a.topic.id.localeCompare(b.topic.id));
  if (!eligible.length) throw new Error('insight_insufficient_evidence');

  // Share the prompt across topics before filling extra slots for high-volume topics.
  // Overlapping signals are sent only once, and each eligible topic gets at least two.
  const selected = new Set<string>();
  const limit = Math.max(100, 2 * eligible.length);
  for (let index = 0; index < 100 && selected.size < limit; index++) {
    for (const group of eligible) {
      const id = group.signalIds[index];
      if (id) selected.add(id);
      if (selected.size === limit) break;
    }
  }
  const candidates: InsightTopicCandidate[] = eligible.map(({ topic, signalIds }) => ({
    id: topic.id,
    title: topic.title,
    signalCount: signalIds.length,
    signalIds: signalIds.filter((id) => selected.has(id)).slice(0, 100),
  }));
  return { ...window, signals: window.signals.filter((s) => selected.has(s.id)), candidates };
}
const stringSchema = { type: 'string' as const };
const reportSchemaForSignalIds = (
  signalIdSchema: { type: 'string'; enum?: string[] } = stringSchema,
) => ({
  type: 'object' as const,
  additionalProperties: false,
  required: ['title', 'summary', 'conclusions', 'sections', 'uncertainties'],
  properties: {
    title: stringSchema,
    summary: stringSchema,
    conclusions: {
      type: 'array' as const,
      description: '1至4条可检验的结论，按重要性排序。',
      items: {
        type: 'object' as const,
        additionalProperties: false,
        required: ['claim', 'evidence', 'implication', 'limitation', 'watchFor'],
        properties: {
          claim: { ...stringSchema, description: '直接回答专题中什么发生了变化，最多280字。' },
          evidence: {
            type: 'array' as const,
            description:
              '1至8段原文摘录，每项一段。同一信号可贡献不同摘录，信号数量按 signalId 去重。',
            items: {
              type: 'object' as const,
              additionalProperties: false,
              required: ['signalId', 'fact'],
              properties: {
                signalId: { ...signalIdSchema, description: '逐字复制所引用输入信号的完整 id。' },
                fact: {
                  ...stringSchema,
                  description:
                    '逐字摘录该信号标题或摘要的一段连续原文，最多320字，保留数字、标点及限定词。',
                },
              },
            },
          },
          implication: {
            ...stringSchema,
            description: '解释证据如何支持结论、影响谁以及原因，最多1000字。',
          },
          limitation: { ...stringSchema, description: '最有力的其他解释或证据边界，最多800字。' },
          watchFor: {
            ...stringSchema,
            description: '可观察的验证指标或事件，以及何种结果会削弱或推翻判断，最多800字。',
          },
        },
      },
    },
    sections: {
      type: 'array' as const,
      items: {
        type: 'object' as const,
        additionalProperties: false,
        required: ['heading', 'body', 'signalIds'],
        properties: {
          heading: { ...stringSchema, description: '非空小标题，最多100字。' },
          body: stringSchema,
          signalIds: { type: 'array' as const, items: signalIdSchema },
        },
      },
    },
    uncertainties: {
      type: 'array' as const,
      description: '必须给出1至8项具体且有实质内容的不确定性；不得为空数组或用空字符串占位。',
      items: {
        ...stringSchema,
        description: '必须是非空的具体证据缺口、尚未确认的事实或结论成立条件，最多800字。',
      },
    },
  },
});
export const insightReportSchema = reportSchemaForSignalIds();
export function insightResponseSchema(
  signals: readonly Pick<SignalEntry, 'id'>[],
  candidates?: readonly InsightTopicCandidate[],
) {
  const availableIds = new Set(signals.map((signal) => signal.id));
  const candidateIds = candidates && new Set(candidates.flatMap((topic) => topic.signalIds));
  const allowedIds = [...availableIds].filter((id) => !candidateIds || candidateIds.has(id));
  if (!allowedIds.length) throw new Error('invalid_insight_configuration');
  const signalIdSchema = { ...stringSchema, enum: allowedIds };
  const report = reportSchemaForSignalIds(signalIdSchema);
  if (!candidates) return report;
  return {
    type: 'object' as const,
    additionalProperties: false,
    required: ['topicId', 'selectionReason', 'report'],
    properties: {
      topicId: { type: 'string' as const, enum: candidates.map((topic) => topic.id) },
      selectionReason: stringSchema,
      report,
    },
  };
}

function object(
  value: unknown,
  field: (typeof insightReportFields)[number] = 'report',
): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new InsightReportValidationError(field, 'wrong_type');
  return value as Record<string, unknown>;
}
function text(
  value: unknown,
  max: number,
  field: (typeof insightReportFields)[number] = 'report',
): string {
  if (typeof value !== 'string') throw new InsightReportValidationError(field, 'wrong_type');
  if (!value.trim()) throw new InsightReportValidationError(field, 'empty');
  if ([...value].length > max) throw new InsightReportValidationError(field, 'too_long');
  if (/<\/?(?:think|analysis|reasoning)\b/i.test(value))
    throw new InsightReportValidationError(field, 'reasoning_markup');
  if (
    [...value].some(
      (character) => character.charCodeAt(0) < 32 && !['\t', '\n', '\r'].includes(character),
    )
  )
    throw new InsightReportValidationError(field, 'control_character');
  return value.trim();
}
type CitableSignal = Pick<SignalEntry, 'id' | 'title' | 'summary'>;

function conclusionText(
  value: unknown,
  max: number,
  field: 'selectionReason' | Extract<(typeof insightReportFields)[number], `conclusions.${string}`>,
) {
  const content = text(value, max, field);
  const words = content.replace(/[^\p{L}\p{N}]/gu, '').toLowerCase();
  if (
    !words ||
    /^(?:tbd|todo|na|暂无|无|略|同上|待定|待补充|有待观察|持续关注|继续观察)$/.test(words)
  )
    throw new InsightReportValidationError(field, 'placeholder');
  return content;
}

type ReportMode = 'generated' | 'stored';
type CitationField = 'conclusions.evidence.signalId' | 'sections.signalIds';
interface CitationScope {
  inputs: ReadonlyMap<string, CitableSignal>;
  selectedSignalIds: ReadonlySet<string> | undefined;
}

function citedSignal(id: unknown, scope: CitationScope, field: CitationField) {
  const signal = typeof id === 'string' ? scope.inputs.get(id) : undefined;
  if (!signal)
    throw new InsightReportValidationError(field, 'unknown_signal', 'invalid_insight_citation');
  if (scope.selectedSignalIds && !scope.selectedSignalIds.has(signal.id))
    throw new InsightReportValidationError(field, 'off_topic_signal', 'invalid_insight_citation');
  return signal;
}

function containsExcerpt(signal: CitableSignal, excerpt: string) {
  return [signal.title, signal.summary].some((source) =>
    source.replace(/\s+/gu, ' ').includes(excerpt),
  );
}

function evidenceSignalId(id: unknown, excerpt: string, scope: CitationScope, mode: ReportMode) {
  // An unknown ID can only be recovered from a distinctive verbatim quote with
  // exactly one source across the entire input, including the unselected topics.
  if (
    mode === 'generated' &&
    typeof id === 'string' &&
    id.trim() &&
    !scope.inputs.has(id) &&
    [...excerpt.replace(/[^\p{L}\p{N}]/gu, '')].length >= 12
  ) {
    const matches = [...scope.inputs.values()].filter((signal) => containsExcerpt(signal, excerpt));
    const [match, other] = matches;
    if (match && !other) return citedSignal(match.id, scope, 'conclusions.evidence.signalId').id;
  }
  const signal = citedSignal(id, scope, 'conclusions.evidence.signalId');
  if (!containsExcerpt(signal, excerpt))
    throw new InsightReportValidationError(
      'conclusions.evidence.fact',
      'invalid_citation',
      'invalid_insight_citation',
    );
  return signal.id;
}

function validateConclusions(
  value: unknown,
  scope: CitationScope,
  mode: ReportMode,
): InsightConclusion[] {
  if (!Array.isArray(value)) throw new InsightReportValidationError('conclusions', 'wrong_type');
  if (!value.length || value.length > 4)
    throw new InsightReportValidationError('conclusions', 'invalid_count');
  return value.map((item) => {
    const row = object(item, 'conclusions.item');
    if (Object.keys(row).sort().join(',') !== 'claim,evidence,implication,limitation,watchFor')
      throw new InsightReportValidationError('conclusions.item', 'invalid_fields');
    if (!Array.isArray(row.evidence))
      throw new InsightReportValidationError('conclusions.evidence', 'wrong_type');
    if (!row.evidence.length || row.evidence.length > 8)
      throw new InsightReportValidationError('conclusions.evidence', 'invalid_count');
    const seenCitations = new Set<string>();
    const evidence: InsightConclusion['evidence'] = [];
    for (const entry of row.evidence) {
      const citation = object(entry, 'conclusions.evidence');
      if (Object.keys(citation).sort().join(',') !== 'fact,signalId')
        throw new InsightReportValidationError('conclusions.evidence', 'invalid_fields');
      const fact = conclusionText(citation.fact, 320, 'conclusions.evidence.fact');
      const excerpt = fact.replace(/\s+/gu, ' ');
      const signalId = evidenceSignalId(citation.signalId, excerpt, scope, mode);
      const citationKey = JSON.stringify([signalId, excerpt]);
      if (seenCitations.has(citationKey)) {
        if (mode === 'generated') continue;
        throw new InsightReportValidationError(
          'conclusions.evidence.signalId',
          'duplicate_signal',
          'invalid_insight_citation',
        );
      }
      seenCitations.add(citationKey);
      evidence.push({ signalId, fact });
    }
    return {
      claim: conclusionText(row.claim, 280, 'conclusions.claim'),
      evidence,
      implication: conclusionText(row.implication, 1000, 'conclusions.implication'),
      limitation: conclusionText(row.limitation, 800, 'conclusions.limitation'),
      watchFor: conclusionText(row.watchFor, 800, 'conclusions.watchFor'),
    };
  });
}

export function validateInsightReport(
  value: unknown,
  inputSignals: readonly CitableSignal[],
  mode: ReportMode = 'generated',
  topicSignalIds?: ReadonlySet<string>,
): InsightReport {
  const row = object(value);
  const withConclusions = Object.hasOwn(row, 'conclusions');
  if (!withConclusions && mode === 'generated')
    throw new InsightReportValidationError('conclusions', 'invalid_fields');
  if (
    Object.keys(row).sort().join(',') !==
    (withConclusions
      ? 'conclusions,sections,summary,title,uncertainties'
      : 'sections,summary,title,uncertainties')
  )
    throw new InsightReportValidationError('report', 'invalid_fields');
  const scope: CitationScope = {
    inputs: new Map(inputSignals.map((signal) => [signal.id, signal])),
    selectedSignalIds: topicSignalIds,
  };
  if (!Array.isArray(row.sections))
    throw new InsightReportValidationError('sections', 'wrong_type');
  if (row.sections.length < 1 || row.sections.length > 8)
    throw new InsightReportValidationError('sections', 'invalid_count');
  if (!Array.isArray(row.uncertainties))
    throw new InsightReportValidationError('uncertainties', 'wrong_type');
  if (row.uncertainties.length < 1 || row.uncertainties.length > 8)
    throw new InsightReportValidationError('uncertainties', 'invalid_count');
  return {
    title: text(row.title, 100, 'title'),
    summary: text(row.summary, 800, 'summary'),
    ...(withConclusions ? { conclusions: validateConclusions(row.conclusions, scope, mode) } : {}),
    sections: row.sections.map((value) => {
      const section = object(value, 'sections.item');
      if (
        Object.keys(section).sort().join(',') !== 'body,heading,signalIds' ||
        !Array.isArray(section.signalIds) ||
        !section.signalIds.length ||
        section.signalIds.length > 100
      )
        throw new InsightReportValidationError(
          'sections.signalIds',
          'invalid_citation',
          'invalid_insight_citation',
        );
      return {
        heading: text(section.heading, 100, 'sections.heading'),
        body: text(section.body, 4000, 'sections.body'),
        signalIds: [
          ...new Set(
            section.signalIds.map((id) => citedSignal(id, scope, 'sections.signalIds').id),
          ),
        ],
      };
    }),
    uncertainties: row.uncertainties.map((v) => text(v, 800, 'uncertainties.item')),
  };
}
function requireNewEvidence(report: InsightReport, newSignalIds?: readonly string[]) {
  if (
    newSignalIds &&
    !report.conclusions?.some((conclusion) =>
      conclusion.evidence.some((item) => newSignalIds.includes(item.signalId)),
    )
  )
    throw new InsightReportValidationError(
      'conclusions.evidence.signalId',
      'no_new_evidence',
      'insight_duplicate_evidence',
    );
}

export function validateInsightResponse(
  value: unknown,
  signals: readonly CitableSignal[],
  candidates?: readonly InsightTopicCandidate[],
  scopedNewSignalIds?: readonly string[],
) {
  if (!candidates) {
    const report = validateInsightReport(value, signals);
    requireNewEvidence(report, scopedNewSignalIds);
    return { report };
  }
  const row = object(value);
  if (Object.keys(row).sort().join(',') !== 'report,selectionReason,topicId')
    throw new InsightReportValidationError('report', 'invalid_fields');
  const topic = candidates.find((t) => t.id === row.topicId);
  if (!topic) throw new InsightReportValidationError('topicId', 'invalid_fields');
  const selectionReason = conclusionText(row.selectionReason, 400, 'selectionReason');
  const report = validateInsightReport(row.report, signals, 'generated', new Set(topic.signalIds));
  const cited = new Set([
    ...report.sections.flatMap((s) => s.signalIds),
    ...(report.conclusions ?? []).flatMap((c) => c.evidence.map((e) => e.signalId)),
  ]);
  if (cited.size < 2) throw new InsightReportValidationError('sections.signalIds', 'invalid_count');
  requireNewEvidence(report, topic.newSignalIds);
  return { report, selection: { topicId: topic.id, reason: selectionReason } };
}
/** Share only within a single public snapshot, including when several reports cite the same Signal. */
export function createInsightSnapshot(current: readonly SignalEntry[]) {
  const signals = new Map(
    current
      .filter((entry) => entry.public_version || isEditorialSignal(entry))
      .map((entry) => [entry.id, entry]),
  );
  const inputs = new Map<string, InsightInput>();
  function fingerprint(signal: SignalEntry) {
    const cached = inputs.get(signal.id);
    if (cached) return cached;
    const input = insightInput(signal);
    inputs.set(signal.id, input);
    return input;
  }
  function match(input: Partial<Record<keyof InsightInput, unknown>>) {
    const signal = typeof input?.id === 'string' ? signals.get(input.id) : undefined;
    if (!signal) return null;
    const now = fingerprint(signal);
    return now.digest === input.digest &&
      now.version === input.version &&
      now.revision === input.revision
      ? { signal, input: now }
      : null;
  }
  return { fingerprint, match };
}
export function createCurrentInsightValidator(current: readonly SignalEntry[]) {
  const snapshot = createInsightSnapshot(current);
  return (value: unknown) => validateCurrentInsight(value, snapshot);
}

export function currentInsight(
  value: unknown,
  current: readonly SignalEntry[],
): TopicInsightResult | null {
  return createCurrentInsightValidator(current)(value);
}

/** Validate before rendering; stale/withdrawn dependencies never expose a stored report. */
function validateCurrentInsight(
  value: unknown,
  snapshot: ReturnType<typeof createInsightSnapshot>,
): TopicInsightResult | null {
  try {
    const row = object(value);
    if (
      row.kind !== 'topic_insight' ||
      !Array.isArray(row.inputs) ||
      row.inputs.length < 2 ||
      row.inputs.length > 100 ||
      !Array.isArray(row.topicIds) ||
      !row.topicIds.length ||
      row.topicIds.length > 5 ||
      row.topicIds.some((id) => typeof id !== 'string' || !/^topic-[a-z0-9-]+$/.test(id))
    )
      return null;
    const citedSignals: SignalEntry[] = [];
    const inputs = row.inputs.map((value) => {
      const current = snapshot.match(object(value));
      if (!current) throw new Error('stale_insight');
      citedSignals.push(current.signal);
      return current.input;
    });
    if (new Set(inputs.map((i) => i.id)).size !== inputs.length) return null;
    const dates = ['windowStart', 'windowEnd', 'generatedAt'].map((key) => text(row[key], 40));
    if (
      dates.some((date) => !Number.isFinite(Date.parse(date))) ||
      Date.parse(dates[0]!) >= Date.parse(dates[1]!)
    )
      return null;
    if (
      row.selectionReason !== undefined &&
      (row.topicIds.length !== 1 ||
        citedSignals.some((s) => !s.topics.includes(String((row.topicIds as string[])[0]))))
    )
      return null;
    return {
      kind: 'topic_insight',
      topicIds: row.topicIds as string[],
      ...(row.selectionReason !== undefined && {
        selectionReason: conclusionText(row.selectionReason, 400, 'selectionReason'),
      }),
      inputs,
      windowStart: dates[0]!,
      windowEnd: dates[1]!,
      generatedAt: dates[2]!,
      report: validateInsightReport(row.report, citedSignals, 'stored'),
    };
  } catch {
    return null;
  }
}
