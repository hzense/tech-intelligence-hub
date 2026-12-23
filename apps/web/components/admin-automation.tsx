'use client';

import { Fragment, useEffect, useRef, useState, type FormEvent } from 'react';
import Link from 'next/link';
import type { AutomationConfig } from '../../../packages/database/src/automation-contract.mjs';
import type {
  AutomationConfigRecord,
  AutomationRunView,
  AutomationScheduleMetrics,
} from '../../../packages/database/src/automation-store.mjs';
import { startVisiblePolling } from '../lib/visible-polling';
import styles from './admin-automation.module.css';
import tables from './admin-task-table.module.css';
import { TaskListToolbar, TaskSortHeader, useTaskList } from './admin-task-list';
import {
  defaultInsightWindowDays,
  insightWindowDays,
} from '../../../packages/database/src/insight-window.mjs';
import { TopicInsightTags } from './topic-insight-tags';
import { InsightConclusions } from './insight-conclusions';
import type { InsightReport } from '../lib/topic-insight-core';
import {
  discoveryDiagnosticItems,
  discoverySearchMessage,
  discoveryValidationItems,
} from '../lib/source-discovery-diagnostics';
import {
  automationSourceOutcomeCounts,
  automationSourceOutcomeItems,
} from '../lib/automation-source-failures';
import { readAutomationSourceFallbacks } from '../lib/automation-source-fallbacks';
import { parseImportRecoveryBatchId } from '../lib/import-recovery';
import { discoveryMissingTopicNames } from '../lib/source-discovery-topics';
import { automationBudgetItems, formatBudgetMicrousd } from '../lib/automation-budget-presentation';
import { discoveryRequestFailureMessage } from '../lib/source-discovery-request-failure';
import controls from './admin-controls.module.css';
import {
  automationGenerationIds,
  generationSummaryLabel,
  sourceAutomationAllSourcesRejected,
  sourceAutomationLabel,
  type AutomationGenerationProgress,
} from '../lib/automation-generation-status';

type Kind = AutomationConfig['kind'];
const insightFrequency = (config: AutomationConfig) =>
  config.topicIds.length ? 'weekly' : config.frequency;
const frequencyLabels = { manual: '仅手动', daily: '每日', weekly: '每周' };
type Profile = { id: string; revision: number; name: string; ready: boolean };
type Topic = { id: string; name: string };
type ConfigView = Pick<
  AutomationConfigRecord,
  'id' | 'revision' | 'config' | 'enabled' | 'next_run_at' | 'created_at' | 'updated_at'
>;
type RunView = AutomationRunView & { generationProgress?: AutomationGenerationProgress };
type Dashboard = {
  configs: ConfigView[];
  runs: RunView[];
  configDeletionAvailable: boolean;
  automaticPublicationAvailable?: boolean;
  localSchedulingAvailable?: boolean;
  schedule?: AutomationScheduleMetrics[];
};
const publicationMode = (config: {
  publicationMode?: 'manual' | 'automatic';
}): 'manual' | 'automatic' => (config.publicationMode === 'automatic' ? 'automatic' : 'manual');
const publicationLabel = (config: {
  publicationMode?: 'manual' | 'automatic';
  autoVerify?: true;
}) =>
  publicationMode(config) === 'automatic'
    ? config.autoVerify
      ? '自动发布 · AI 联网核查'
      : '检查合格后自动发布'
    : '人工审核后发布';
const blank = (kind: Kind): AutomationConfig => ({
  name: '',
  kind,
  enabled: false,
  frequency: kind === 'topic_insight' ? 'weekly' : 'daily',
  sourceUrls: [],
  topicIds: [],
  profileId: null,
  profileRevision: null,
  ...(kind === 'source_collection'
    ? { discovery: { keywords: [], lookbackDays: 2, maxSources: 8 }, publicationMode: 'manual' }
    : { insightWindowDays: defaultInsightWindowDays }),
});
const errors: Record<string, string> = {
  not_configured: '此功能尚未完成数据库、权限和预算配置。',
  execution_disabled: '配置可保存，但任务执行尚未启用；本次未启动任务。',
  automatic_publication_unavailable:
    '自动发布服务尚未就绪。可以关闭定时并保存配置；启用服务后再启动，或改为人工审核后发布。',
  revision_conflict:
    '任务配置或分阶段模型版本已变化。请重新加载页面后核对，若模型版本已更新，请编辑任务配置，重新选择模型并保存。',
  request_id_conflict: '请求编号与已有任务不匹配，请先核对任务。',
  insight_week_already_taken: '本周已有相同报告跨度的周度洞察任务，请查看任务列表。',
  insight_day_already_taken: '今天已有相同报告跨度的每日洞察任务，请查看任务列表。',
  task_active: '该配置已有正在执行的任务，请查看列表。',
  config_in_use:
    '该配置还有排队、执行中、尚未结束的结果未知任务，或未释放的执行锁，暂不能删除。已结束且无执行锁的历史待核对任务不会阻止删除。',
  config_deletion_unavailable: '删除功能尚未完成数据库升级和权限核验；现有配置仍可保存。',
  not_found: '配置不存在或已被删除，请刷新列表核对。',
  commit_unknown: '操作提交结果未确认，请刷新列表核对，不要新建替代配置。',
  schedule_expired: '领取任务时已超过计划时段，已取消本次执行。',
  budget_exceeded: '预算校验未通过；此记录未区分单次限制、预留不足或当日余额，请核对原任务。',
  discovery_batch_budget_exceeded:
    '本次采集预估费用超过单次预算上限，已在调用 AI 前停止；请查看预算详情。',
  discovery_daily_budget_exceeded:
    '当日可用余额不足以预留本次采集费用，已在调用 AI 前停止；请查看预算详情。',
  insight_batch_budget_exceeded: '本次专题报告预估费用超过单次预算上限，已在调用 AI 前停止。',
  insight_daily_budget_exceeded: '当日可用余额不足以预留本次专题报告费用，已在调用 AI 前停止。',
  profile_not_ready: '所选模型配置未就绪。',
  source_url_invalid: '来源链接格式或地址不符合导入规则。',
  discovery_input_too_large: '本次检索范围或排除提示过长，未调用 AI；请缩小关键词范围后重试。',
  discovery_connection_unsupported:
    '自动联网发现需要分阶段配置的“分析”模型使用 OpenRouter 连接；生成使用“提取”模型。',
  discovery_topic_invalid: '所选领域已失效，请重新选择。',
  discovery_topics_not_ready:
    '采集领域尚未全部启用，未调用 AI。请查看任务详情中的缺失领域，同步领域目录后重新启动。',
  discovery_search_unconfirmed:
    '供应商未确认实际联网检索，已停止后续生成；请核对原任务，不要重复调用。',
  discovery_invalid_output: '检索结果格式不符合要求，未用于生成；费用仍保留。',
  discovery_all_sources_rejected: '返回的来源全部未通过校验，未启动导入和生成；检索费用仍保留。',
  discovery_provider_error: '供应商返回错误结果，已停止后续生成；请核对诊断信息与费用。',
  discovery_output_truncated: '检索输出达到长度上限，结果不完整，未用于生成；费用仍保留。',
  discovery_unavailable: '联网发现未完成，请核对模型权限、连接与原任务。',
  capability_failed: '分析模型不支持所需工具或上下文容量，请选择兼容模型。',
  provider_rejected: '供应商拒绝请求，请核对搜索权限、模型与账户额度。',
  timeout: '供应商响应超时，结果未知；请核对原任务和费用，不要直接重试。',
  insight_stale: '证据信号已改变或撤回，请重新生成报告。',
  insight_publication_reader_unavailable:
    '前台暂时无法读取公开报告。请检查 HZENSE_TOPIC_INSIGHTS_ENABLED 是否为 1，以及 HZENSE_INSIGHT_READER_DATABASE_URL 的连接和读取权限，恢复后再确认公开。',
  insight_topic_not_leaf:
    '专题范围包含父级或不可用方向。请重新选择当前可用的跟踪专题；旧配置可停用或删除，原报告不会自动改换专题。',
  insight_topic_not_tracked:
    '专题未达跟踪条件：须为非一级的最细分专题，并累计至少 10 条直接关联的公开信号。请重新选择；旧配置可停用或删除，原报告及其归属保留。',
  insight_insufficient_evidence: '本期没有专题具备足够的公开信号。本次检查未调用 AI。',
  insight_no_new_evidence: '本期专题没有新增证据，已跳过生成，未调用 AI。',
  insight_generation_busy:
    '已有洞察任务正在生成，本次已跳过，未调用 AI。请等待该任务完成后再查看结果。',
  insight_duplicate_evidence:
    'AI 返回的结论未引用新增证据，未保存为可发布报告。本次调用可能产生费用。',
  insight_publication_overlap: '这份报告引用的信号中，至少 80% 与同专题的一份已公开报告重合。',
  insight_evidence_unavailable:
    '本期公开信号或专题目录读取失败，请在数据恢复后重新启动。此次未调用 AI。',
  insight_input_too_large: '专题证据超出模型输入上限，未调用 AI；请核对本期样本及模型容量。',
  insight_model_capacity_unknown:
    '无法取得模型容量来核对单次预算，任务已在生成前停止。请选择提供容量信息的模型连接。使用其他兼容端点时，管理员也可按供应商规格登记该模型的输出容量。',
  insight_model_pricing_unknown:
    '无法核实支持结构化输出的模型端点报价，已在调用 AI 前停止。请检查所选模型的可用端点和价格。',
  invalid_insight_configuration: '专题分析配置无效。请核对模型连接、修订和手动登记的容量。',
  insight_cost_exceeds_ledger:
    '本次费用超出账本可记录的金额范围，账本暂时保留原预留金额。请核对供应商账单。',
  insight_provider_failed:
    '专题模型准备、调用或报告校验未完成；费用及依据以本行显示为准，请核对原任务，不要直接重试。',
  insight_output_truncated:
    '专题报告输出被截断，供应商已返回长度限制标记，未保存完整报告。请核对本次费用。再次生成时，可选择支持更长输出的模型。',
  insight_structured_output_invalid:
    '专题模型返回的内容不符合报告结构要求；请核对原任务与费用，系统不会自动重试。',
  invalid_insight_citation:
    '专题报告的信号引用未通过校验，不能公开；请核对原任务与费用，系统不会自动重试。',
  invalid_insight: '专题报告内容未通过校验，不能公开；请核对原任务与费用，系统不会自动重试。',
  insight_unexpected_tool_call:
    '专题模型返回了本次分析不支持的工具调用，未取得可用报告；请核对原任务与费用，系统不会自动重试。',
  insight_sensitive_output:
    '专题报告未通过敏感信息检查，不能公开；请核对原任务与费用，系统不会自动重试。',
  insight_provider_timeout:
    '专题模型响应超时，调用结果及费用需核对；请保留原任务，系统不会自动重试。',
  dispatch_unknown: '任务已保存，但派发结果未知；请先刷新核对。',
};
class InsightOverlapError extends Error {
  readonly confirmation: string;
  constructor(confirmation: string) {
    super(errors.insight_publication_overlap);
    this.confirmation = confirmation;
  }
}
async function api<T>(body?: unknown, signal?: AbortSignal, id?: string): Promise<T> {
  const response = await fetch(
    `/api/admin/automation${id ? `?id=${encodeURIComponent(id)}` : ''}`,
    {
      method: body ? 'POST' : 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
      ...(signal ? { signal } : {}),
      ...(body
        ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
        : {}),
    },
  );
  const result = await response.json();
  if (
    response.status === 409 &&
    result.error === 'insight_publication_overlap' &&
    typeof result.overlapConfirmation === 'string'
  )
    throw new InsightOverlapError(result.overlapConfirmation);
  if (!response.ok) throw new Error(errors[result.error] ?? '操作结果未确认，请刷新列表核对。');
  return result;
}
const money = (microusd: number, precision = 4) => `$${(microusd / 1_000_000).toFixed(precision)}`;
function insightFailureEstimateLabel(row: RunView) {
  const estimate = row.insight_estimated_microusd;
  if (typeof estimate === 'number' && Number.isSafeInteger(estimate) && estimate >= 0)
    return `调用前预估 ${formatBudgetMicrousd(estimate)}`;
  // The dashboard exposes the historical reservation only for confirmed adapter refusals.
  const reserve = row.reserved_microusd;
  if (
    row.error_code === 'budget_exceeded' &&
    typeof reserve === 'number' &&
    Number.isSafeInteger(reserve) &&
    reserve > 0
  )
    return `调用前预估高于 ${formatBudgetMicrousd(reserve)}`;
  return '无预估记录';
}
function reserveCostNote(row: RunView, detail: AutomationRunView | null): string {
  if (row.snapshot.kind === 'topic_insight' && row.error_code === 'insight_cost_exceeds_ledger') {
    const sameLedger =
      detail?.id === row.id &&
      detail.status === row.status &&
      detail.phase === row.phase &&
      detail.error_code === row.error_code &&
      detail.cost_source === row.cost_source &&
      detail.charged_microusd === row.charged_microusd;
    const saved = sameLedger ? detail.result : null;
    const receipt = row.result?.providerCostMicrousd ?? saved?.providerCostMicrousd;
    if (typeof receipt === 'number' && Number.isSafeInteger(receipt) && receipt >= 0)
      return `供应商回执金额 ${money(receipt, 6)}`;
    const estimate = row.result?.estimatedCostMicrousd ?? saved?.estimatedCostMicrousd;
    if (typeof estimate === 'number' && Number.isSafeInteger(estimate) && estimate >= 0)
      return `按用量估算 ${money(estimate, 6)}`;
    return '费用明细待核对';
  }
  return '实际费用未知，尚无供应商费用回执';
}
function RunCost({
  row,
  compact = false,
  detail = null,
}: {
  row: RunView;
  compact?: boolean;
  detail?: AutomationRunView | null;
}) {
  const stoppedBeforeCall =
    row.status === 'failed' &&
    row.charged_microusd === 0 &&
    row.cost_source === 'estimate' &&
    ((row.snapshot.kind === 'topic_insight' &&
      [
        'insight_no_new_evidence',
        'insight_generation_busy',
        'insight_model_capacity_unknown',
        'invalid_insight_configuration',
        'insight_batch_budget_exceeded',
        'insight_daily_budget_exceeded',
        'insight_model_pricing_unknown',
      ].includes(row.error_code ?? '')) ||
      (row.snapshot.kind === 'source_collection' &&
        row.phase === 'discovery_failed' &&
        ['discovery_batch_budget_exceeded', 'discovery_daily_budget_exceeded'].includes(
          row.error_code ?? '',
        )));
  const rejectedWithoutCharge =
    row.snapshot.kind === 'source_collection' &&
    row.status === 'failed' &&
    row.phase === 'discovery_rejected' &&
    row.error_code === 'provider_rejected' &&
    row.charged_microusd === 0 &&
    row.cost_source === 'estimate';
  return (
    <>
      {row.snapshot.kind === 'topic_insight' && row.status === 'failed' ? '记账 ' : ''}
      {money(row.charged_microusd)}
      {stoppedBeforeCall ? (
        <small>调用前停止，未计费</small>
      ) : rejectedWithoutCharge ? (
        <small>请求拒绝，未计费</small>
      ) : row.cost_source === 'reserve' ? (
        <>
          <small>预算暂占用</small>
          {!compact ? <small>{reserveCostNote(row, detail)}</small> : null}
        </>
      ) : (
        <small>
          {row.cost_source === 'provider'
            ? '供应商回执'
            : row.cost_source === 'estimate'
              ? '估算'
              : '未结算'}
        </small>
      )}
      {!compact && row.snapshot.kind === 'source_collection' ? (
        <small>仅含检索，不含导入和生成费用</small>
      ) : null}
    </>
  );
}
const time = (date: string | Date | null) => (date ? new Date(date).toLocaleString('zh-CN') : '—');
const utcTime = (date: string | Date) =>
  `${new Date(date).toLocaleString('zh-CN', { timeZone: 'UTC', hour12: false })} UTC`;
// Private task details can contain older or incomplete JSON before publication validation.
function canPreviewConclusions(report: object): boolean {
  if (!('conclusions' in report)) return true;
  const rows = report.conclusions;
  return (
    Array.isArray(rows) &&
    rows.length > 0 &&
    rows.every(
      (item) =>
        item &&
        ['claim', 'implication', 'limitation', 'watchFor'].every(
          (key) => typeof item[key] === 'string',
        ) &&
        Array.isArray(item.evidence) &&
        item.evidence.length > 0 &&
        item.evidence.every(
          (citation: Record<string, unknown> | null) =>
            citation && typeof citation.signalId === 'string' && typeof citation.fact === 'string',
        ),
    )
  );
}

function TopicReport({
  result,
  topics,
  insightLeafTopicIds,
}: {
  result: Record<string, unknown>;
  topics: Topic[];
  insightLeafTopicIds?: string[] | undefined;
}) {
  const report = result.report as Partial<InsightReport> | undefined;
  if (!report) return <p>报告结构不可用，请勿确认公开。</p>;
  const topicNames = new Map(topics.map((topic) => [topic.id, topic.name]));
  const topicIds = Array.isArray(result.topicIds)
    ? result.topicIds.filter((id): id is string => typeof id === 'string')
    : [];
  return (
    <div className={styles.report}>
      <h3>{report.title}</h3>
      {typeof result.windowStart === 'string' && typeof result.windowEnd === 'string' && (
        <p>
          取材时间：{utcTime(result.windowStart)} 至 {utcTime(result.windowEnd)}
        </p>
      )}
      <TopicInsightTags
        topics={topicIds.map((id) => ({
          id,
          name: topicNames.get(id),
          isLeaf: insightLeafTopicIds?.includes(id),
        }))}
        linked
      />
      {typeof result.selectionReason === 'string' && (
        <>
          <h4>本期选题理由</h4>
          <p>{result.selectionReason}</p>
        </>
      )}
      <p>{report.summary}</p>
      {canPreviewConclusions(report) && report.conclusions && (
        <InsightConclusions conclusions={report.conclusions} />
      )}
      {report.sections?.map((section, index) => (
        <section key={index}>
          <h4>{section.heading}</h4>
          <p>{section.body}</p>
          <p>
            引用：
            {section.signalIds.map((id) => (
              <Link href={`/signals/${encodeURIComponent(id)}`} key={id}>
                {id}
              </Link>
            ))}
          </p>
        </section>
      ))}
      {report.uncertainties?.length ? (
        <>
          <h4>不确定性</h4>
          <ul>
            {report.uncertainties.map((item, index) => (
              <li key={index}>{item}</li>
            ))}
          </ul>
        </>
      ) : null}
    </div>
  );
}
const insightDiagnosticCodes = new Set([
  'insight_duplicate_evidence',
  'insight_output_truncated',
  'insight_structured_output_invalid',
  'invalid_insight_citation',
  'invalid_insight',
  'insight_unexpected_tool_call',
  'insight_sensitive_output',
  'insight_provider_failed',
  'insight_provider_timeout',
]);
const insightDiagnosticFields: Record<string, string> = {
  report: '整份报告',
  title: '标题',
  summary: '摘要',
  conclusions: '核心结论列表',
  'conclusions.item': '核心结论条目',
  'conclusions.claim': '判断',
  'conclusions.evidence': '结论依据',
  'conclusions.evidence.signalId': '结论引用的信号',
  'conclusions.evidence.fact': '信号原文摘录',
  'conclusions.implication': '判断的依据与影响',
  'conclusions.limitation': '反面解释与适用边界',
  'conclusions.watchFor': '后续验证条件',
  sections: '报告章节',
  'sections.item': '章节条目',
  'sections.heading': '章节标题',
  'sections.body': '章节正文',
  'sections.signalIds': '章节信号引用',
  uncertainties: '不确定性列表',
  'uncertainties.item': '不确定性条目',
};
const insightDiagnosticReasons: Record<string, string> = {
  wrong_type: '字段类型不符合要求',
  empty: '内容为空',
  placeholder: '内容为占位语，需填写具体判断或证据',
  too_long: '内容超过长度上限',
  invalid_count: '条目数量不符合要求',
  invalid_fields: '包含缺失或多余字段',
  reasoning_markup: '包含不允许的思考过程标记',
  control_character: '包含不允许的控制字符',
  invalid_citation: '信号引用不符合要求',
  unknown_signal: '引用编号未匹配到本次提供给模型的任何信号',
  off_topic_signal: '引用的信号不在入选专题的证据清单中',
  duplicate_signal: '同一组证据多次引用了同一信号',
  no_new_evidence: '结论未引用新增证据',
};
const insightFinishReasons = new Set([
  'stop',
  'length',
  'content-filter',
  'tool-calls',
  'error',
  'other',
]);
function BudgetDetails({
  snapshot,
  kind,
  failed = false,
  errorCode,
}: {
  snapshot: unknown;
  kind: 'source_collection' | 'topic_insight';
  failed?: boolean;
  errorCode?: string | null;
}) {
  const items = automationBudgetItems(snapshot, kind, errorCode);
  if (!items.length) return failed ? <p>此任务没有可显示的调用前费用估算。</p> : null;
  return (
    <details open={failed}>
      <summary>查看{kind === 'topic_insight' ? '专题' : '采集'}预算详情</summary>
      <ul>
        {items.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
      <p>金额取自任务检查时的 UTC 日预算快照，不代表当前余额。实际费用请核对供应商回执。</p>
    </details>
  );
}

function TopicResult({
  result,
  topics,
  insightLeafTopicIds,
}: {
  result: Record<string, unknown>;
  topics: Topic[];
  insightLeafTopicIds?: string[] | undefined;
}) {
  const value = result.providerDiagnostic;
  const diagnostic =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  const code =
    typeof diagnostic?.code === 'string' && insightDiagnosticCodes.has(diagnostic.code)
      ? diagnostic.code
      : null;
  const field =
    typeof diagnostic?.field === 'string' &&
    Object.hasOwn(insightDiagnosticFields, diagnostic.field)
      ? insightDiagnosticFields[diagnostic.field]
      : null;
  const reason =
    typeof diagnostic?.reason === 'string' &&
    Object.hasOwn(insightDiagnosticReasons, diagnostic.reason)
      ? insightDiagnosticReasons[diagnostic.reason]
      : null;
  const finishReason =
    typeof diagnostic?.finishReason === 'string' &&
    insightFinishReasons.has(diagnostic.finishReason)
      ? diagnostic.finishReason
      : null;
  return (
    <>
      {code ? (
        <div className={styles.report}>
          <h3>专题分析诊断</h3>
          <p>{errors[code]}</p>
          {field ? <p>问题字段：{field}</p> : null}
          {reason ? <p>校验原因：{reason}</p> : null}
          {finishReason ? <p>供应商结束标记：{finishReason}</p> : null}
        </div>
      ) : null}
      {result.report && typeof result.report === 'object' ? (
        <TopicReport result={result} topics={topics} insightLeafTopicIds={insightLeafTopicIds} />
      ) : (
        <p>本次结果未保存合格报告，不能公开。</p>
      )}
    </>
  );
}
function SourceResult({
  result,
  progress,
  allSourcesRejected,
  summaryOnly = false,
}: {
  result: Record<string, unknown>;
  progress?: AutomationGenerationProgress;
  allSourcesRejected: boolean;
  summaryOnly?: boolean;
}) {
  const discovery = result.discovery as
    | {
        searchRequests?: number | null;
        searchEvidence?: 'search_count' | 'provider_url_citations';
        duplicates?: number;
        groupedReportCount?: number;
        rejected?: number;
        articles?: {
          url: string;
          title: string;
          publishedAt: string;
          alternatives?: { url: string; title: string; publishedAt: string }[];
          additionalReports?: { url: string; title: string; publishedAt: string }[];
        }[];
        articleCount?: number | null;
        validation?: unknown;
      }
    | undefined;
  const ids = automationGenerationIds(result);
  const diagnostics = discoveryDiagnosticItems(result.discoveryDiagnostics);
  const request = result.discoveryRequest as
    { skillVersion?: string; sites?: unknown[] } | undefined;
  const missingTopics = discoveryMissingTopicNames(result.discoveryMissingTopics);
  const requestFailure = discoveryRequestFailureMessage(result.discoveryRejection);
  const validation = discoveryValidationItems(discovery?.validation);
  const missingRejectionReasons =
    typeof discovery?.rejected === 'number' &&
    Number.isSafeInteger(discovery.rejected) &&
    discovery.rejected > validation.rejections.length;
  const sourceOutcomes = automationSourceOutcomeItems(result.sourceFailures);
  const sourceCounts = automationSourceOutcomeCounts(result);
  const sourceFailures = sourceOutcomes.failed;
  const sourceFallbacks = readAutomationSourceFallbacks(result.sourceFallbacks);
  const recoveryBatchId = parseImportRecoveryBatchId(result.batchId);
  // A recorded failed attempt may have been replaced; only the final unresolved
  // source count requires manual recovery. Receipts remain available below.
  const hasUnresolvedSources = (sourceCounts.failed ?? 0) > 0;
  const searchRequests = discovery?.searchRequests;
  const knownSearchCount =
    typeof searchRequests === 'number' &&
    Number.isSafeInteger(searchRequests) &&
    searchRequests >= 0;
  return (
    <div className={styles.report}>
      {!summaryOnly && requestFailure ? <p>{requestFailure}</p> : null}
      {!summaryOnly ? (
        <BudgetDetails snapshot={result.discoveryBudget} kind="source_collection" />
      ) : null}
      {!summaryOnly && missingTopics.length ? (
        <p>尚未启用的领域：{missingTopics.join('、')}。本次未调用 AI，采集范围没有缩小。</p>
      ) : null}
      {summaryOnly && allSourcesRejected ? (
        <p>来源全部未通过校验，未启动资料导入和候选生成。</p>
      ) : null}
      {!summaryOnly &&
      request &&
      typeof request.skillVersion === 'string' &&
      /^[a-f0-9]{64}$/.test(request.skillVersion) &&
      Array.isArray(request.sites) ? (
        <details>
          <summary>查看本次检索规则与提示站点</summary>
          <p>
            规则版本 <code>{request.skillVersion}</code>
          </p>
          <p>
            {request.sites.length
              ? `实际提示站点：${request.sites.filter((site) => typeof site === 'string').join('、')}`
              : '本次为开放搜索，未提示站点。'}
          </p>
        </details>
      ) : null}
      {!summaryOnly && diagnostics.length ? (
        <details>
          <summary>查看检索诊断（脱敏）</summary>
          <ul>
            {diagnostics.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
          <p>仅显示结构回执，不保存原始回答、思考过程或密钥；查看不会重新调用 AI。</p>
        </details>
      ) : null}
      {!summaryOnly && discovery ? (
        <>
          <p>
            {knownSearchCount ? `实际检索 ${searchRequests} 次` : '搜索次数未返回'}
            {!knownSearchCount && discovery.searchEvidence === 'provider_url_citations'
              ? ' · 已收到有效来源引用'
              : ''}{' '}
            · 选中 {discovery.articles?.length ?? '待核对'} 篇原文 · 已有或重复{' '}
            {discovery.duplicates ?? '待核对'} 项 · 不符合规则 {discovery.rejected ?? '待核对'} 项
          </p>
          {discovery.groupedReportCount ? (
            <p>本次检索归并了 {discovery.groupedReportCount} 篇同事件报道。</p>
          ) : null}
          {validation.summary.length || missingRejectionReasons ? (
            <details>
              <summary>查看来源校验原因（脱敏）</summary>
              {validation.summary.length ? (
                <ul>
                  {validation.summary.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              ) : null}
              {validation.rejections.length ? (
                <ul>
                  {validation.rejections.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              ) : null}
              {missingRejectionReasons ? (
                <p>
                  {discovery.validation === undefined
                    ? '此历史任务未记录逐条拒绝原因，无法追溯具体规则。'
                    : '部分逐条拒绝原因未记录或不可读取，无法确认具体规则。'}
                </p>
              ) : null}
              <p>一条来源可能违反多项规则；仅显示条目序号和规则分类，不展示被拒绝的原文内容。</p>
            </details>
          ) : null}
          <details>
            <summary>查看发现的来源</summary>
            <ul>
              {discovery.articles?.map((article) => (
                <li key={article.url}>
                  <a href={article.url} target="_blank" rel="noopener noreferrer">
                    {article.title}
                  </a>{' '}
                  · {article.publishedAt}
                  {article.additionalReports?.map((report) => (
                    <p key={report.url}>
                      同事件报道：
                      <a href={report.url} target="_blank" rel="noopener noreferrer">
                        {report.title}
                      </a>{' '}
                      · {report.publishedAt}
                    </p>
                  ))}
                  {article.alternatives?.length ? (
                    <ul>
                      {article.alternatives.map((alternative) => (
                        <li key={alternative.url}>
                          同事件备用来源：
                          <a href={alternative.url} target="_blank" rel="noopener noreferrer">
                            {alternative.title}
                          </a>{' '}
                          · {alternative.publishedAt}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </li>
              ))}
            </ul>
          </details>
        </>
      ) : null}
      {!summaryOnly && recoveryBatchId ? (
        <Link className={controls.button} href={`/admin/imports?batchId=${recoveryBatchId}`}>
          {hasUnresolvedSources ? '处理未完成资料' : '查看导入批次'} · {recoveryBatchId}
        </Link>
      ) : null}
      {!summaryOnly && sourceFallbacks.length ? (
        <details>
          <summary>查看备用来源尝试（{sourceFallbacks.length} 项）</summary>
          <ul>
            {sourceFallbacks.map((fallback) => (
              <li key={`${fallback.primaryItemId}:${fallback.batchId}`}>
                原始来源：
                <a href={fallback.originalUrl} target="_blank" rel="noopener noreferrer">
                  {fallback.originalUrl}
                </a>
                <br />
                备用来源：
                <a href={fallback.url} target="_blank" rel="noopener noreferrer">
                  {fallback.url}
                </a>{' '}
                <Link href={`/admin/imports?batchId=${fallback.batchId}`}>
                  查看备用导入批次 · {fallback.batchId}
                </Link>
              </li>
            ))}
          </ul>
          <p>
            备用来源来自同一次检索，每个事件最多尝试 2 个，不追加付费搜索。此处仅记录导入尝试，
            不表示候选已生成或已发布；请以关联生成任务的最新状态为准。原始失败记录继续保留。
          </p>
        </details>
      ) : null}
      {!summaryOnly && hasUnresolvedSources && recoveryBatchId ? (
        <p>
          在原批次中对「待恢复」资料点击「续接解析」。已确认抓取失败的资料可另外导入替代链接或文档。
          原采集任务与费用保留。解析完成后可在生成页选择资料。
          {!sourceFailures.length
            ? '此历史任务未保存逐条处理原因，请查看原导入批次；不会重新抓取来补诊断。'
            : ''}
        </p>
      ) : null}
      {!summaryOnly && sourceFailures.length ? (
        <details>
          <summary>查看来源处理失败原因（脱敏）</summary>
          <ul>
            {sourceFailures.map((failure) => (
              <li key={failure}>{failure}</li>
            ))}
          </ul>
          <p>仅显示已确认的原文导入失败或候选创建拒绝原因；查看不会重新导入或调用 AI。</p>
        </details>
      ) : null}
      {!summaryOnly && sourceOutcomes.skipped.length ? (
        <details>
          <summary>查看已跳过的重复来源（脱敏）</summary>
          <ul>
            {sourceOutcomes.skipped.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
          <p>重复来源不重复生成，也不计为来源处理失败；原记录继续保留。</p>
        </details>
      ) : null}
      {!summaryOnly && sourceOutcomes.unknown.length ? (
        <details>
          <summary>查看结果待核对的来源（脱敏）</summary>
          <ul>
            {sourceOutcomes.unknown.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
          <p>尚未确认成功或失败，请核对原导入任务；不要重复导入或调用 AI。</p>
        </details>
      ) : null}
      {summaryOnly && progress?.total ? (
        <p>
          候选任务 {progress.total} 项 · 已完成 {progress.completed} 项 · 排队 {progress.pending} 项
          · 生成中 {progress.running} 项 · 失败 {progress.failed} 项 · 取消 {progress.cancelled} 项
          · 待核对 {progress.unknown + progress.unavailable} 项。
          <br />
          {progress.knownCandidates > 0 || progress.candidateCountComplete
            ? `已确认生成 ${progress.knownCandidates} 条候选`
            : '候选数量尚未确认'}
          {progress.candidateCountComplete ? '。' : '（仅统计已读取的完成结果，其余结果待核对）。'}
          是否自动发布取决于任务创建时的发布方式；检查未通过的候选在任务内处理。请以最新发布状态为准。
        </p>
      ) : null}
      {summaryOnly && ids.length > 0 ? (
        <details className={tables.details}>
          <summary>关联生成任务（{ids.length} 项）</summary>
          <div
            className={tables.scroll}
            role="region"
            aria-label="关联生成任务表格，可横向滚动"
            tabIndex={0}
          >
            <table className={`${tables.table} ${styles.linkedTasksTable}`}>
              <caption>本次采集关联的生成任务</caption>
              <thead>
                <tr>
                  <th scope="col">任务</th>
                  <th scope="col">结果</th>
                </tr>
              </thead>
              <tbody>
                {ids.map((id) => {
                  const task = progress?.tasks.find((row) => row.id === id);
                  return (
                    <tr key={id}>
                      <th scope="row">
                        <Link href={`/admin/signal-generation/${id}`} prefetch={false}>
                          查看生成任务 · {id}
                        </Link>
                      </th>
                      <td>{task ? generationSummaryLabel(task) : '已登记，结果待核对'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </details>
      ) : null}
      {summaryOnly && hasUnresolvedSources ? (
        <p>
          资料或候选登记未完成：{sourceCounts.failed} 项。
          {ids.length ? '候选任务仍需各自完成生成与发布检查。' : ''}
        </p>
      ) : null}
      {summaryOnly && (sourceCounts.skipped ?? 0) > 0 ? (
        <p>已跳过重复来源：{sourceCounts.skipped} 项，不重复生成。</p>
      ) : null}
      {summaryOnly && (sourceCounts.unknown ?? 0) > 0 ? (
        <p>来源处理结果待核对：{sourceCounts.unknown} 项，请核对原任务，不要重复执行。</p>
      ) : null}
    </div>
  );
}

const runStatusLabels: Record<string, string> = {
  queued: '排队中',
  running: '执行中',
  completed: '已完成',
  failed: '失败',
  skipped: '已跳过',
  unknown: '待核对',
  cancelled: '已取消',
};
function runStatus(row: RunView): string {
  if (
    row.snapshot.kind === 'topic_insight' &&
    row.status === 'failed' &&
    ['insight_no_new_evidence', 'insight_generation_busy'].includes(row.error_code ?? '')
  )
    return 'skipped';
  if (row.snapshot.kind !== 'source_collection') return row.status;
  if (sourceAutomationAllSourcesRejected(row)) return 'failed';
  const sources = automationSourceOutcomeCounts(row.result);
  // Historical duplicate-only runs stored failed; the receipt helper corrects presentation only.
  if (
    ['completed', 'failed'].includes(row.status) &&
    !automationGenerationIds(row.result).length &&
    sources.failed === 0 &&
    sources.skipped &&
    sources.unknown === 0
  )
    return 'completed';
  if (row.status !== 'completed') return row.status;
  if (row.phase === 'no_new_sources') return 'completed';
  const progress = row.generationProgress;
  if (!progress?.total) return 'unknown';
  if (progress?.running) return 'running';
  if (progress?.tasks.some((task) => task.status === 'pending' && task.progress_phase === 'queued'))
    return 'queued';
  if (progress?.unknown || progress?.unavailable || progress?.pending) return 'unknown';
  if (progress.failed || progress.cancelled || sources.failed)
    return progress.completed ? 'partial' : 'failed';
  return progress.candidateCountComplete ? 'completed' : 'unknown';
}
function runResultLabel(row: RunView): string {
  if (row.snapshot.kind === 'topic_insight') {
    if (row.publication_status === 'published') return '已公开';
    if (row.publication_status === 'withdrawn') return '已撤回';
    return row.status === 'completed' && row.result ? '待确认公开' : '—';
  }
  const progress = row.generationProgress;
  if (progress?.knownCandidates || progress?.candidateCountComplete)
    return `${progress.knownCandidates} 条候选${progress.candidateCountComplete ? '' : '（已确认）'}`;
  const total = automationGenerationIds(row.result).length;
  return total ? `${total} 项生成任务` : '—';
}
function runDuration(row: RunView): string | null {
  if (!row.finished_at) return null;
  const duration = new Date(row.finished_at).getTime() - new Date(row.created_at).getTime();
  if (!Number.isFinite(duration) || duration < 0) return null;
  const seconds = Math.round(duration / 1000);
  return seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}
function AutomationRunRow({
  row,
  topics,
  insightLeafTopicIds,
  onDetailRead,
  busy,
  publicationIssue,
  onPublish,
}: {
  row: RunView;
  topics: Topic[];
  insightLeafTopicIds?: string[] | undefined;
  onDetailRead?: (detail: AutomationRunView) => void;
  busy: boolean;
  publicationIssue: string | null;
  onPublish: (confirm: boolean) => void;
}) {
  const [detail, setDetail] = useState<AutomationRunView | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  function close() {
    request.current?.abort();
    request.current = null;
    setLoading(false);
    setExpanded(false);
    setDetail(null);
    setError('');
  }
  async function load() {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setExpanded(true);
    setLoading(true);
    setError('');
    try {
      const next = await api<{ run: AutomationRunView }>(undefined, controller.signal, row.id);
      if (next?.run?.id !== row.id || next.run.snapshot?.kind !== row.snapshot.kind)
        throw new Error('返回的详情与当前任务不一致，已保留原详情；请刷新列表后核对。');
      if (!controller.signal.aborted) {
        setDetail(next.run);
        onDetailRead?.(next.run);
      }
    } catch (failure) {
      if (!controller.signal.aborted)
        setError(failure instanceof Error ? failure.message : '详情读取失败，请重试。');
    } finally {
      if (!controller.signal.aborted) {
        request.current = null;
        setLoading(false);
      }
    }
  }
  const diagnostic = detail?.result?.providerDiagnostic;
  const firstTopic = Array.isArray(detail?.result?.topicIds) ? detail.result.topicIds[0] : null;
  // The old executor's minimum-cost check ran outside the provider adapter.
  // Only the adapter's own refusal confirms that the output capacity exceeded the reservation.
  const legacyOutputBudgetFailure =
    row.snapshot.kind === 'topic_insight' &&
    row.error_code === 'budget_exceeded' &&
    detail?.error_code === row.error_code &&
    detail.status === row.status &&
    detail.result &&
    !Object.hasOwn(detail.result, 'insightBudget') &&
    diagnostic !== null &&
    typeof diagnostic === 'object' &&
    'code' in diagnostic &&
    diagnostic.code === 'budget_exceeded';
  const errorMessage = row.error_code
    ? ((row.error_code === 'provider_rejected'
        ? discoveryRequestFailureMessage(row.result?.discoveryRejection)
        : null) ??
      errors[row.error_code] ??
      row.error_code)
    : null;
  const searchMessage =
    row.snapshot.kind === 'source_collection' && detail?.error_code === row.error_code
      ? discoverySearchMessage(
          detail?.result?.discoveryDiagnostics,
          row.error_code === 'discovery_search_unconfirmed',
        )
      : null;
  const status = runStatus(row);
  const statusLabel =
    row.snapshot.kind === 'source_collection'
      ? sourceAutomationLabel(row)
      : (runStatusLabels[status] ?? status);
  return (
    <Fragment>
      <tr>
        <th scope="row">
          <span className={tables.primary} title={row.snapshot.name}>
            {row.snapshot.name}
          </span>
          <span className={tables.meta} title={row.id}>
            {row.id.slice(0, 8)}
          </span>
        </th>
        <td className={styles.statusCell}>
          <span className={tables.status} data-status={status} title={statusLabel}>
            <span className={styles.statusLabel}>{statusLabel}</span>
          </span>
          {errorMessage ? (
            <small className={styles.shortError} title={errorMessage}>
              {status === 'skipped'
                ? row.error_code === 'insight_generation_busy'
                  ? '已有任务执行中'
                  : '暂无新增证据'
                : '需核对 · 查看详情'}
            </small>
          ) : null}
        </td>
        <td className={styles.resultCell}>{runResultLabel(row)}</td>
        <td className={tables.time}>
          {time(row.created_at)}
          {runDuration(row) ? (
            <small title="从创建到结束，包含排队时间">总用时 {runDuration(row)}</small>
          ) : null}
        </td>
        <td className={tables.cost}>
          <RunCost row={row} compact />
          {row.snapshot.kind === 'topic_insight' && status === 'failed' ? (
            <small>{insightFailureEstimateLabel(row)}</small>
          ) : null}
        </td>
        <td className={styles.actionsCell}>
          <button
            type="button"
            disabled={loading}
            aria-expanded={expanded}
            aria-controls={`automation-details-${row.id}`}
            onClick={() => (expanded ? close() : void load())}
          >
            {loading
              ? '读取详情中…'
              : expanded
                ? '收起详情'
                : row.snapshot.kind === 'topic_insight'
                  ? row.status === 'unknown' && row.result
                    ? '查看待核对结果'
                    : status === 'skipped'
                      ? '查看跳过原因'
                      : row.status === 'failed'
                        ? '查看失败详情'
                        : row.status === 'completed' && row.result
                          ? row.publication_status === 'published'
                            ? '查看报告详情'
                            : '阅读私有报告'
                          : '任务详情'
                  : '查看采集详情'}
          </button>
          {row.snapshot.kind === 'topic_insight' && row.status === 'completed' && row.result ? (
            <>
              <button
                type="button"
                disabled={
                  busy || row.publication_status === 'published' || publicationIssue !== null
                }
                title={publicationIssue ?? undefined}
                onClick={() => onPublish(true)}
              >
                确认公开
              </button>
              {row.publication_status === 'published' ? (
                <button type="button" disabled={busy} onClick={() => onPublish(false)}>
                  撤回
                </button>
              ) : null}
            </>
          ) : null}
        </td>
      </tr>
      {expanded ? (
        <tr className={styles.detailRow}>
          <td colSpan={6}>
            <div
              id={`automation-details-${row.id}`}
              className={styles.runDetails}
              role="region"
              aria-label={`${row.snapshot.name}任务详情`}
            >
              <div className={styles.detailMetadata}>
                <p>
                  任务 ID：{row.id}
                  <br />
                  阶段：{row.phase}
                </p>
                <p>
                  <RunCost row={row} detail={detail} />
                </p>
              </div>
              {row.snapshot.kind === 'source_collection' ? (
                <p>任务快照：{publicationLabel(row.snapshot)}</p>
              ) : null}
              {legacyOutputBudgetFailure ? (
                <p>
                  按模型输出容量估算的费用超过当时任务预留，付费调用前停止。旧记录未保存具体估算金额。
                  {typeof detail.reserved_microusd === 'number' &&
                  Number.isSafeInteger(detail.reserved_microusd) &&
                  detail.reserved_microusd > 0
                    ? `当时任务预留：${formatBudgetMicrousd(detail.reserved_microusd)}，估算金额高于此值。`
                    : null}
                </p>
              ) : errorMessage &&
                !(searchMessage && row.error_code === 'discovery_search_unconfirmed') ? (
                <p>{errorMessage}</p>
              ) : null}
              {searchMessage ? <p>{searchMessage}</p> : null}
              {row.snapshot.kind === 'topic_insight' &&
              row.status === 'completed' &&
              row.publication_status !== 'published' &&
              publicationIssue ? (
                <p>{publicationIssue}</p>
              ) : null}
              {row.snapshot.kind === 'topic_insight' && row.status === 'unknown' ? (
                <p>
                  {row.result
                    ? '已保留结果供核对；任务结果仍未知，不能公开，请勿重复生成。'
                    : '任务结果仍未知，不能公开，请核对原任务，勿重复生成。'}
                </p>
              ) : null}
              {row.snapshot.kind === 'source_collection' && row.result ? (
                <SourceResult
                  result={row.result}
                  summaryOnly
                  allSourcesRejected={sourceAutomationAllSourcesRejected(row)}
                  {...(row.generationProgress ? { progress: row.generationProgress } : {})}
                />
              ) : null}
              {error ? <p role="alert">{error}</p> : null}
              <button type="button" disabled={loading} onClick={() => void load()}>
                {loading ? '读取详情中…' : '刷新详情'}
              </button>
              {detail ? (
                <>
                  <p>详情按需读取，不自动刷新，也不会调用 AI。</p>
                  {row.snapshot.kind === 'topic_insight' &&
                  row.publication_status === 'published' &&
                  typeof firstTopic === 'string' &&
                  /^[a-z0-9-]+$/.test(firstTopic) ? (
                    <Link
                      className={controls.button}
                      href={`/topics/${firstTopic}/editions/${encodeURIComponent(row.id)}`}
                      prefetch={false}
                    >
                      打开公开报告
                    </Link>
                  ) : null}
                  {detail.snapshot.kind === 'topic_insight' &&
                  !legacyOutputBudgetFailure &&
                  status !== 'skipped' ? (
                    <BudgetDetails
                      kind="topic_insight"
                      snapshot={detail.result?.insightBudget}
                      errorCode={detail.error_code}
                      failed={detail.status === 'failed'}
                    />
                  ) : null}
                  {detail.result ? (
                    detail.snapshot.kind === 'topic_insight' ? (
                      <TopicResult
                        result={detail.result}
                        topics={topics}
                        insightLeafTopicIds={insightLeafTopicIds}
                      />
                    ) : (
                      <details className={tables.details}>
                        <summary>来源与诊断明细</summary>
                        <SourceResult
                          result={detail.result}
                          allSourcesRejected={sourceAutomationAllSourcesRejected(detail)}
                        />
                      </details>
                    )
                  ) : (
                    <p>此任务尚无可查看的结果。</p>
                  )}
                </>
              ) : null}
            </div>
          </td>
        </tr>
      ) : null}
    </Fragment>
  );
}

export function AdminAutomation({
  kind,
  configured,
  executionEnabled,
  executionReadiness,
  loadError,
  initial,
  profiles,
  topics,
  insightLeafTopicIds,
  insightTrackedTopicIds,
  insightTopicsLoadError = false,
  localMode = false,
  localRealAiMode = false,
}: {
  kind: Kind;
  configured: boolean;
  executionEnabled: boolean;
  executionReadiness?: { ready: boolean; checks: { key: string; ready: boolean }[] };
  loadError: boolean;
  initial: Dashboard;
  profiles: Profile[];
  topics: Topic[];
  insightLeafTopicIds?: string[];
  insightTrackedTopicIds?: string[];
  insightTopicsLoadError?: boolean;
  localMode?: boolean;
  localRealAiMode?: boolean;
}) {
  const localRealExecution = localMode && localRealAiMode;
  const localSourceManual = localRealExecution && kind === 'source_collection';
  const localTopicExecution = localRealExecution && kind === 'topic_insight';
  const manualExecutionAllowed = executionEnabled && (!localMode || localRealExecution);
  const [state, setState] = useState(initial);
  const schedule = state.schedule?.find((item) => item.kind === kind);
  const [readTopicDetails, setReadTopicDetails] = useState<Record<string, AutomationRunView>>({});
  const localSchedulingAllowed = localRealExecution && state.localSchedulingAvailable === true;
  const insightTopicsReady = insightTrackedTopicIds !== undefined && !insightTopicsLoadError;
  const insightTrackedIds = new Set(insightTrackedTopicIds ?? []);
  function validInsightTopicIds(topicIds: unknown): boolean {
    return (
      insightTopicsReady &&
      Array.isArray(topicIds) &&
      topicIds.length > 0 &&
      topicIds.length <= 5 &&
      new Set(topicIds).size === topicIds.length &&
      topicIds.every((id) => typeof id === 'string' && insightTrackedIds.has(id))
    );
  }
  function validInsightTopics(config: AutomationConfig): boolean {
    return config.kind !== 'topic_insight' || (insightTopicsReady && insightTrackedIds.size > 0);
  }
  function topicPublicationIssue(row: RunView): string | null {
    if (!insightTopicsReady) return '跟踪专题目录未就绪，暂不能确认公开；已公开报告仍可撤回。';
    const detail = readTopicDetails[row.id];
    if (!detail) return '请先阅读报告，核对报告的真实专题范围后再确认公开。';
    if (
      detail.status !== 'completed' ||
      !detail.result?.report ||
      typeof detail.result.report !== 'object' ||
      Array.isArray(detail.result.report)
    )
      return '报告尚未完成或结构不可用，不能确认公开。';
    if (!canPreviewConclusions(detail.result.report))
      return '核心结论或引用的结构异常，请核对这份报告。';
    if (!validInsightTopicIds(detail.result.topicIds))
      return '报告专题未达当前跟踪条件，或归属未确认，暂不能确认公开；原报告及其真实归属保留。';
    return null;
  }
  function draftForMode(config: AutomationConfig): AutomationConfig {
    if (config.kind === 'topic_insight')
      return {
        ...config,
        frequency: insightFrequency(config),
        insightWindowDays: config.insightWindowDays ?? defaultInsightWindowDays,
        topicIds: [],
        enabled: config.enabled && (!localMode || localSchedulingAllowed),
      };
    const normalized = { ...config, publicationMode: publicationMode(config) };
    return localMode && !localSchedulingAllowed
      ? { ...normalized, enabled: false, frequency: 'manual' }
      : normalized;
  }
  // The selector lists only current revisions. A matching ID alone must never
  // imply consent to use a newer model for a paid or auto-publishing task.
  function profileBinding(config: AutomationConfig): { profile?: Profile; issue?: string } {
    if (!config.profileId) return {};
    const profile = profiles.find((item) => item.id === config.profileId);
    if (!profile || config.profileRevision === null)
      return { issue: '未找到绑定的模型版本。请重新加载页面或选择其他配置并保存。' };
    if (profile.revision !== config.profileRevision) {
      if (profile.revision < config.profileRevision)
        return { issue: '页面中的模型列表已过期，请重新加载页面。' };
      return {
        issue: `已绑定 ${profile.name} r${config.profileRevision}，当前为 r${profile.revision}${profile.ready ? '' : '（未就绪）'}。请重新选择模型配置并保存。`,
      };
    }
    if (!profile.ready && !localMode)
      return {
        issue: `${profile.name} r${profile.revision} 未就绪，请检查模型测试或选择其他配置。`,
      };
    return { profile };
  }
  function canRun(row: ConfigView): boolean {
    return (
      configured &&
      manualExecutionAllowed &&
      validInsightTopics(row.config) &&
      profileBinding(row.config).profile?.ready === true &&
      (row.config.kind !== 'source_collection' ||
        publicationMode(row.config) !== 'automatic' ||
        state.automaticPublicationAvailable === true)
    );
  }
  const [editing, setEditing] = useState<ConfigView | null>(null);
  const [draft, setDraft] = useState<AutomationConfig>(() => draftForMode(blank(kind)));
  const { profile: draftProfile, issue: draftProfileIssue } = profileBinding(draft);
  const canSave =
    configured &&
    !!draftProfile &&
    (draftProfile.ready || (localMode && !draft.enabled)) &&
    validInsightTopics(draft);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [summaryReadFailures, setSummaryReadFailures] = useState(0);
  const createId = useRef<string | null>(null);
  const requestIds = useRef<
    Record<string, { id: string; revision: number; publicationMode: 'manual' | 'automatic' }>
  >({});
  const refreshSequence = useRef(0);
  async function refresh() {
    const sequence = ++refreshSequence.current;
    const next = await api<Dashboard>();
    if (sequence === refreshSequence.current) {
      setState(next);
      setRefreshFailed(false);
      setSummaryReadFailures(0);
    }
    return next;
  }
  async function reload() {
    if (busy || !configured) return;
    setBusy(true);
    try {
      await refresh();
      setMessage('列表已更新。');
    } catch {
      setMessage('读取失败，请稍后刷新。');
    } finally {
      setBusy(false);
    }
  }
  function edit(row: ConfigView | null) {
    setEditing(row);
    // An explicit save is required to convert a legacy fixed-URL schedule to paid discovery.
    setDraft(
      draftForMode(
        row
          ? kind === 'source_collection' && !row.config.discovery
            ? {
                ...row.config,
                sourceUrls: [],
                enabled: false,
                discovery: { keywords: [], lookbackDays: 2, maxSources: 8 },
              }
            : row.config
          : blank(kind),
      ),
    );
    createId.current = null;
    setMessage('');
  }
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !canSave) return;
    const savedDraft = draftForMode(draft);
    if (
      savedDraft.kind === 'source_collection' &&
      publicationMode(savedDraft) === 'automatic' &&
      !window.confirm(
        `确认将“${savedDraft.name}”保存为自动发布？之后按此配置新建的任务会将检查合格的公开网页信号直接发布到${localMode ? '本地信号列表' : '网站'}，无需逐条审核；上传原件、受保护链接及未通过检查的候选不会自动公开。历史任务不变。${savedDraft.autoVerify ? '对缺项候选将额外联网核查并调用核验模型，费用计入生成预算。' : ''}本次仅保存配置，不立即启动采集、调用 AI 或发布。`,
      )
    )
      return;
    createId.current ??= crypto.randomUUID();
    setBusy(true);
    setMessage('');
    try {
      const result = await api<{ config: ConfigView }>({
        action: 'save',
        request: {
          id: editing?.id ?? createId.current,
          expectedRevision: editing?.revision ?? 0,
          config: savedDraft.discovery
            ? {
                ...savedDraft,
                topicIds: [],
                discovery: {
                  ...savedDraft.discovery,
                  keywords: savedDraft.discovery.keywords
                    .map((word) => word.trim())
                    .filter(Boolean),
                },
              }
            : savedDraft,
          consent: true,
        },
      });
      createId.current = null;
      delete requestIds.current[result.config.id];
      setEditing(result.config);
      setDraft(draftForMode(result.config.config));
      await refresh();
      setMessage(
        `配置已保存为 r${result.config.revision}。${localSchedulingAllowed && result.config.enabled ? '本地定时已开启，将从下一个计划时点执行；本次保存不会立即启动任务。' : '保存配置不会启动任务。'}`,
      );
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '保存结果未确认');
    } finally {
      setBusy(false);
    }
  }
  async function run(row: ConfigView) {
    if (
      busy ||
      !canRun(row) ||
      !window.confirm(
        localSourceManual
          ? `确认启动本地采集“${row.config.name}”？将联网搜索、获取原文，并将资料发送给所选 AI 供应商，可能产生检索和模型费用。结果仅保存在本地，不同步生产；${publicationMode(row.config) === 'automatic' ? '检查合格的公开网页信号会直接发布到本地信号列表，无需逐条审核' : '生成候选需人工审核后发布'}。本次仅手动执行，不改变定时设置。`
          : localTopicExecution
            ? `确认生成本地专题洞察“${row.config.name}”？将近 ${row.config.insightWindowDays ?? defaultInsightWindowDays} 天各候选专题的公开证据发送给所选配置的“分析”模型，由模型自动选择一个专题并撰稿，可能产生模型费用，并与本地联网采集共用自动任务预算。报告先保存在本地，须阅读并单独确认后才在本地公开，不同步生产。本次仅手动执行，不改变定时设置。`
            : `确认启动“${row.config.name}”？运行可能产生导入或模型费用。${row.config.kind === 'source_collection' && publicationMode(row.config) === 'automatic' ? '检查合格的公开网页信号会直接发布，无需逐条审核。' : '结果需人工确认后发布。'}结果需在任务列表中核对。`,
      )
    )
      return;
    const previous = requestIds.current[row.id];
    if (
      !previous ||
      previous.revision !== row.revision ||
      previous.publicationMode !== publicationMode(row.config)
    ) {
      requestIds.current[row.id] = {
        id: crypto.randomUUID(),
        revision: row.revision,
        publicationMode: publicationMode(row.config),
      };
    }
    setBusy(true);
    setMessage('');
    try {
      const result = await api<{ run: RunView }>({
        action: 'trigger',
        request: {
          configId: row.id,
          expectedRevision: row.revision,
          requestId: requestIds.current[row.id]!.id,
          consent: true,
        },
      });
      delete requestIds.current[row.id];
      await refresh();
      setMessage(`任务 ${result.run.id} 已保存，请在下方查看进度。`);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '启动结果未确认');
    } finally {
      setBusy(false);
    }
  }
  async function disableSchedule(row: ConfigView) {
    if (busy || !configured || !row.enabled || row.config.kind !== 'topic_insight') return;
    setBusy(true);
    setMessage('');
    try {
      const result = await api<{ config: ConfigView }>({
        action: 'save',
        request: {
          id: row.id,
          expectedRevision: row.revision,
          config: { ...row.config, enabled: false },
          consent: true,
        },
      });
      if (editing?.id === row.id) {
        setEditing(result.config);
        setDraft(draftForMode(result.config.config));
      }
      await refresh();
      setMessage('定时已停用，原专题范围和历史报告保留；已开始的任务不会因此取消。');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '停用结果未确认，请刷新列表核对。');
    } finally {
      setBusy(false);
    }
  }
  async function remove(row: ConfigView) {
    if (
      busy ||
      !configured ||
      !state.configDeletionAvailable ||
      !window.confirm(
        `确认删除“${row.config.name}”吗？配置将从列表隐藏并停止后续调度，不能在页面恢复。历史任务、候选、结果和费用仍然保留，不会撤回已公开的信号或专题，也不会取消已有子任务。已结束且无执行锁的历史待核对任务允许保留后删除配置；删除不表示这些任务已核对成功。若有排队、执行中、尚未结束的结果未知任务，或未释放的执行锁，将拒绝删除。本操作不调用 AI。`,
      )
    )
      return;
    setBusy(true);
    setMessage('');
    try {
      await api({
        action: 'delete',
        request: { id: row.id, expectedRevision: row.revision, consent: true },
      });
      // Only remove local state after the server confirms the deletion. Retain
      // history and other unsaved edits, even if the following refresh fails.
      setState((current) => ({
        ...current,
        configs: current.configs.filter((config) => config.id !== row.id),
      }));
      if (editing?.id === row.id) edit(null);
      delete requestIds.current[row.id];
      try {
        await refresh();
        setMessage('配置已删除，后续调度已停止；历史任务、结果和费用记录保留。');
      } catch {
        setMessage('配置已删除，但列表刷新失败；请点击“刷新列表”核对。历史任务和费用记录保留。');
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '删除结果未确认，请刷新列表核对。');
    } finally {
      setBusy(false);
    }
  }
  async function publish(row: RunView, confirm: boolean) {
    if (
      busy ||
      row.status !== 'completed' ||
      (confirm && topicPublicationIssue(row) !== null) ||
      !window.confirm(
        confirm ? '确认公开这份专题洞察？请先阅读报告及其引用。' : '确认撤回这份公开洞察？',
      )
    )
      return;
    setBusy(true);
    setMessage('');
    try {
      const request = { action: 'publish', id: row.id, confirm };
      try {
        await api(request);
      } catch (error) {
        if (!confirm || !(error instanceof InsightOverlapError)) throw error;
        if (!window.confirm(`${error.message}请核对是否有新的研判，仍要公开吗？`)) {
          setMessage('已取消公开，报告状态未变。');
          return;
        }
        await api({ ...request, overlapConfirmation: error.confirmation });
      }
      await refresh();
      setMessage(confirm ? '专题洞察已确认公开。' : '专题洞察已撤回。');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '结果未确认');
    } finally {
      setBusy(false);
    }
  }
  const configs = state.configs
    .filter((row) => row.config.kind === kind)
    .map((row) => ({ row, ...profileBinding(row.config) }));
  const runs = state.runs.filter((row) => row.snapshot.kind === kind);
  const runList = useTaskList({
    items: runs,
    searchText: (row) =>
      `${row.snapshot.name} ${row.id} ${row.phase} ${row.error_code ?? ''} ${row.snapshot.kind === 'source_collection' ? sourceAutomationLabel(row) : runStatusLabels[runStatus(row)]}`,
    statusValue: runStatus,
    sortValues: {
      name: (row) => row.snapshot.name,
      status: (row) =>
        row.snapshot.kind === 'source_collection'
          ? sourceAutomationLabel(row)
          : runStatusLabels[runStatus(row)],
      result: (row) =>
        row.snapshot.kind === 'source_collection'
          ? (row.generationProgress?.knownCandidates ?? null)
          : row.publication_status,
      created: (row) => new Date(row.created_at).getTime(),
      cost: (row) => row.charged_microusd,
    },
    initialSort: 'created',
  });
  const summaryReadFailed = runs.some((row) => row.generationProgress?.readFailed);
  const shouldRefresh =
    configured &&
    !busy &&
    !refreshFailed &&
    (runs.some(
      (row) =>
        row.status === 'queued' || row.status === 'running' || row.generationProgress?.active,
    ) ||
      (summaryReadFailed && summaryReadFailures < 3));
  useEffect(() => {
    if (!shouldRefresh) return;
    return startVisiblePolling({
      poll: async (signal) => {
        const sequence = ++refreshSequence.current;
        const next = await api<Dashboard>(undefined, signal);
        if (!signal.aborted && sequence === refreshSequence.current) {
          setState(next);
          setRefreshFailed(false);
          setSummaryReadFailures((count) =>
            next.runs.some(
              (row) => row.snapshot.kind === kind && row.generationProgress?.readFailed,
            )
              ? count + 1
              : 0,
          );
        }
      },
      onError: () => {
        setRefreshFailed(true);
        setSummaryReadFailures((count) => count + 1);
      },
    });
  }, [shouldRefresh, kind]);
  const checkLabels: Record<string, string> = {
    storage: '配置存储',
    execution: kind === 'topic_insight' ? '专题生成开关' : '自动执行开关',
    budget: '自动任务共享预算',
    import: '资料导入服务',
    generation: '信号生成服务',
  };
  return (
    <main className={`section-shell ${styles.main}`}>
      <header className={styles.header}>
        <p className="kicker">管理后台 · 自动任务</p>
        <h1>{kind === 'source_collection' ? '自动采集配置' : '专题洞察配置'}</h1>
        {localMode ? (
          <p role="status">
            {localSourceManual
              ? `本地真实采集：运行会联网搜索、获取原文，并将资料发送给所选 AI 供应商，可能产生检索与模型费用。配置、资料和候选仅保存在本地，不同步生产；是否发布到本地信号列表由配置中的发布方式决定。${localSchedulingAllowed ? '可自行选择频率并勾选“允许定时执行”，保存后开启本地定时；新配置默认关闭。' : '本地定时保持关闭；保存配置不会启动采集。'}`
              : localTopicExecution
                ? `本地专题洞察：使用所选配置的“分析”模型，将报告时间跨度内各候选专题的公开证据发送给 AI 供应商，由模型自动选择一个专题并撰稿，可能产生模型费用。报告附信号引用，先私有保存，阅读后须单独确认公开，也可撤回；本地公开内容不自动同步生产。${localSchedulingAllowed ? '勾选“允许定时执行”并保存后开启本地定时；新配置默认关闭。' : '本地定时保持关闭；保存配置不会生成报告。'}`
                : kind === 'topic_insight'
                  ? '本地配置模式：可保存和修订模型草稿及专题配置，可阅读已有报告，并人工确认公开或撤回；这些操作不调用 AI。当前模式不执行专题生成或定时任务，不同步生产。'
                  : '本地配置模式：可选择未完成能力测试的模型草稿，保存和修订仅写入本机数据库。当前模式不执行采集或定时任务；不会联网搜索、调用 AI 或同步生产。'}
          </p>
        ) : null}
        {localRealExecution ? (
          <p>
            本地联网采集与专题分析共用自动任务预算：每次 $5、UTC 每日合计 $10；专题没有额外日额度。
            信号生成另计每批 $5、UTC 每日 $10，能力测试另计。 系统预算与预留不等于供应商最终账单。
          </p>
        ) : null}
        {!localMode ? (
          <p>
            {kind === 'source_collection'
              ? '选择 AI 配置，自动搜索网站科技范围内的互联网信息、获取原文、去重并生成候选；无需指定领域或填写网址。可选择人工审核后发布，或检查合格后自动发布。'
              : '分析模型按报告时间跨度比较公开信号，选择一个跟踪专题，生成一份含选题理由、核心研判与证据图表的报告。阅读后可确认公开。'}
          </p>
        ) : null}
        {loadError ? (
          <p role="alert">
            任务列表读取失败，已停用操作；请检查专用数据库连接及权限，不要将空列表当作没有任务。
          </p>
        ) : !configured ? (
          <p role="status">
            配置存储尚未就绪，暂不能保存；请配置专用数据库连接并完成迁移及权限核验。
            {kind === 'source_collection'
              ? '填写关键词或开启执行不能解决存储问题。'
              : '选择专题或开启执行不能解决存储问题。'}
          </p>
        ) : !executionEnabled ? (
          <p>
            配置存储已就绪：可以保存配置。执行开关、预算或依赖服务尚未就绪，不能启动任务或开启定时执行。
          </p>
        ) : null}
        {executionReadiness ? (
          <details>
            <summary>执行条件（配置检查，不调用 AI）</summary>
            <ul>
              {executionReadiness.checks.map((check) => (
                <li key={check.key}>
                  {checkLabels[check.key] ?? check.key}：{check.ready ? '已配置' : '待配置'}
                </li>
              ))}
            </ul>
            <p>这里只检查服务器配置是否齐备；数据库连通性、权限和模型能力仍需实际核验。</p>
          </details>
        ) : null}
        {kind === 'topic_insight' && !insightTopicsReady ? (
          <p role="alert">
            跟踪专题目录或公开信号读取失败，已阻止新建、修订、生成和新确认公开；请刷新页面重试。
            历史报告仍可阅读，已有配置可通过列表尝试停用或删除。
          </p>
        ) : null}
      </header>
      <section className={styles.card} aria-labelledby="config-title">
        <div className={styles.row}>
          <h2 id="config-title">
            {editing ? `编辑 ${editing.config.name} · r${editing.revision}` : '新建配置'}
          </h2>
          <button type="button" disabled={busy} onClick={() => edit(null)}>
            新建配置
          </button>
        </div>
        <form onSubmit={save} className={styles.form}>
          <label>
            配置名称
            <input
              required
              maxLength={120}
              value={draft.name}
              onChange={(e) => setDraft({ ...draft, name: e.target.value })}
            />
          </label>
          {kind === 'topic_insight' ? (
            <label>
              报告时间跨度
              <select
                aria-label="报告时间跨度"
                value={draft.insightWindowDays ?? defaultInsightWindowDays}
                onChange={(e) => setDraft({ ...draft, insightWindowDays: Number(e.target.value) })}
              >
                {insightWindowDays.map((days) => (
                  <option value={days} key={days}>
                    近 {days} 天
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          <label>
            执行频率
            <select
              aria-label="执行频率"
              aria-describedby={localMode ? 'local-schedule-help' : undefined}
              disabled={kind === 'source_collection' && localMode && !localSchedulingAllowed}
              value={draft.frequency}
              onChange={(e) =>
                setDraft({
                  ...draft,
                  frequency: e.target.value as AutomationConfig['frequency'],
                  ...((kind === 'topic_insight' || localSchedulingAllowed) &&
                  e.target.value === 'manual'
                    ? { enabled: false }
                    : {}),
                })
              }
            >
              <option value="manual">仅手动</option>
              <option value="daily">
                {localSchedulingAllowed ? '每日 00:00（UTC）' : '每日（UTC）'}
              </option>
              <option value="weekly">
                {localSchedulingAllowed ? '每周一 00:00（UTC）' : '每周一（UTC）'}
              </option>
            </select>
          </label>
          {localMode ? (
            <p id="local-schedule-help" className={styles.full}>
              {localSchedulingAllowed
                ? '每日在 UTC 00:00、每周在周一 UTC 00:00 执行。勾选并保存后，从下一个计划时点开始，不会立即执行。计算机和本地开发服务须保持运行；停止服务或休眠期间暂停，恢复后不会逐日补跑。选择“仅手动”会关闭定时；仍可点击“立即运行”。'
                : localRealExecution
                  ? '本地只允许手动启动；已有配置的定时计划不会执行，保存时保持定时关闭。'
                  : '本地草稿不执行任务；已有配置的定时计划不会执行，保存时保持定时关闭。'}
            </p>
          ) : null}
          <label>
            分阶段模型配置
            <select
              aria-label="分阶段模型配置"
              aria-describedby={draftProfileIssue ? 'profile-binding-help' : undefined}
              required
              value={draftProfile?.id ?? ''}
              onChange={(e) => {
                const profile = profiles.find((row) => row.id === e.target.value);
                setDraft({
                  ...draft,
                  profileId: profile?.id ?? null,
                  profileRevision: profile?.revision ?? null,
                });
              }}
            >
              <option value="">
                {localMode ? '选择本地模型配置（可选草稿）' : '选择已就绪配置'}
              </option>
              {profiles
                .filter((row) => localMode || row.ready)
                .map((row) => (
                  <option key={row.id} value={row.id}>
                    {row.name} · r{row.revision}
                    {localMode && !row.ready ? ' · 草稿，未验证' : ''}
                  </option>
                ))}
            </select>
            {draftProfileIssue && <small id="profile-binding-help">{draftProfileIssue}</small>}
          </label>
          {kind === 'source_collection' ? (
            <>
              <label>
                发布方式
                <select
                  aria-label="发布方式"
                  aria-describedby="publication-mode-help"
                  value={publicationMode(draft)}
                  onChange={(event) => {
                    const next = { ...draft };
                    next.publicationMode =
                      event.target.value === 'automatic' ? 'automatic' : 'manual';
                    if (next.publicationMode === 'manual') delete next.autoVerify;
                    setDraft(next);
                  }}
                >
                  <option value="manual">人工审核后发布</option>
                  <option value="automatic">检查合格后自动发布</option>
                </select>
              </label>
              <div
                id="publication-mode-help"
                className={`${styles.full} ${styles.publicationHelp}`}
              >
                <p>
                  自动发布仅适用于新任务中检查合格的公开网页信号；原件、受保护链接和缺项候选不会自动公开。
                  {localMode ? '本地发布仅写入本机数据库，不同步生产。' : ''}
                  保存配置不会立即启动任务或发布。历史任务只遵循创建时的配置快照。
                </p>
                {draft.discovery && publicationMode(draft) === 'automatic' && (
                  <label>
                    <input
                      type="checkbox"
                      checked={draft.autoVerify === true}
                      onChange={(event) => {
                        const next = { ...draft };
                        if (event.target.checked) next.autoVerify = true;
                        else delete next.autoVerify;
                        setDraft(next);
                      }}
                    />
                    对缺项候选联网核查原文并用 AI 补全
                    <span>
                      仅用于新任务。每条候选最多额外调用一次核验模型，计入生成预算。复检通过后自动发布，证据不足时留待人工核对。
                    </span>
                  </label>
                )}
                {publicationMode(draft) === 'automatic' &&
                state.automaticPublicationAvailable !== true ? (
                  <p role="status">
                    自动发布服务尚未就绪：仍可保存配置，但不能启动该配置或开启定时执行。
                    {draft.enabled ? '请先取消“允许定时执行”再保存。' : ''}
                  </p>
                ) : null}
              </div>
            </>
          ) : null}
          {localRealExecution ? (
            <p className={styles.full}>
              可保存未验证的模型草稿；立即运行{localSchedulingAllowed ? '和开启定时' : ''}
              必须选用当前修订已通过能力测试的配置。修改模型配置后，请重新选择并保存当前修订。
            </p>
          ) : null}
          {kind === 'source_collection' && draft.discovery ? (
            <>
              <p className={styles.full}>
                使用所选配置的“分析”模型（OpenRouter，须支持工具调用）联网发现，使用“提取”模型生成信号；各自的费用分别记账。检索不使用分析阶段的报告提示词。手动网址／文件请使用导入页面。
              </p>
              {editing && !editing.config.discovery ? (
                <p className={styles.full}>
                  {localMode && !localSchedulingAllowed
                    ? '此为旧固定网址配置。保存后将转为联网发现并关闭原计划；本地仅支持手动启动，请确认检索范围。'
                    : '此为旧固定网址配置。保存后将转为联网发现并关闭原计划；无需指定领域，请确认检索范围及是否启用定时执行。'}
                </p>
              ) : null}
              <label className={styles.full}>
                关注关键词或组织／人物（可选，用中文或英文逗号分隔，最多 10 个）
                <input
                  value={draft.discovery.keywords.join('，')}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      discovery: { ...draft.discovery!, keywords: e.target.value.split(/[,，]/) },
                    })
                  }
                  placeholder="例如：推理芯片，智能体，英伟达"
                />
              </label>
              <label>
                检索时间范围
                <select
                  value={draft.discovery.lookbackDays}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      discovery: { ...draft.discovery!, lookbackDays: Number(e.target.value) },
                    })
                  }
                >
                  <option value={1}>近 1 天</option>
                  <option value={2}>近 2 天</option>
                  <option value={7}>近 7 天</option>
                  <option value={30}>近 30 天</option>
                </select>
              </label>
              <label>
                每次最多采集事件数量
                <input
                  type="number"
                  min={1}
                  max={8}
                  required
                  value={draft.discovery.maxSources}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      discovery: { ...draft.discovery!, maxSources: Number(e.target.value) },
                    })
                  }
                />
              </label>
              <p className={styles.full}>
                首轮由模型最多搜索 2 次，每次最多返回 8
                条候选。若模型未搜索、未返回有效联网凭据或接口不支持强制搜索，
                系统可在同一预算内改用 Exa 补搜 1 次，可能产生额外费用。每次采集最多选入 8
                篇原文，合格后才生成／发布，所有领域由系统安排。
              </p>
              <p className={styles.full}>
                每事件读取 1 篇首选原文，访问失败后最多依次尝试 2
                篇同次检索的备用原文，成功即停止。切换备用原文时不追加付费检索，也不重复创建该事件的生成任务。
                原文均不可用或没有新信息时不编造候选。采集、导入、生成分别遵守服务器配置的预算；
                {localMode
                  ? localSchedulingAllowed
                    ? '本地定时须勾选并保存后才会启用；手动启动前仍需确认联网与计费。是否发布到本地信号列表按发布方式执行。'
                    : '本地定时关闭，手动启动前仍需确认联网与计费；是否发布到本地信号列表按发布方式执行。'
                  : '启用计划即授权按此范围和发布方式定期执行。'}
              </p>
            </>
          ) : null}
          {kind === 'source_collection' ? (
            <p className={styles.full}>
              AI 自动在网站全部科技领域内发现信息，无需指定领域。
              {editing?.config.topicIds.length
                ? '此旧配置包含领域限制，保存后将改为全站科技范围；已有运行记录保持不变。'
                : ''}
            </p>
          ) : (
            <div className={styles.full}>
              <strong>AI 自动选题</strong>
              <p>
                累计至少 10 条公开信号的最细专题，在所选的近{' '}
                {draft.insightWindowDays ?? defaultInsightWindowDays} 天内有至少 2 条信号即可入选。
                分析模型比较候选专题的实质变化、影响和证据质量，选择一个方向，并在报告中说明理由。
                {draft.frequency !== 'manual' &&
                  '相同频率和跨度的配置共享本期报告，手动启动与定时执行均计入本期。'}
              </p>
              {insightTopicsReady && !insightTrackedIds.size && <p>暂无满足跟踪条件的专题。</p>}
            </div>
          )}
          <label className={styles.check}>
            <input
              type="checkbox"
              aria-describedby={localMode ? 'local-schedule-help' : undefined}
              checked={draft.enabled}
              disabled={
                (localMode && !localSchedulingAllowed) ||
                ((kind === 'topic_insight' || localSchedulingAllowed) &&
                  draft.frequency === 'manual') ||
                !configured ||
                (!draft.enabled &&
                  (!executionEnabled ||
                    !validInsightTopics(draft) ||
                    !!draftProfileIssue ||
                    (localRealExecution && !draftProfile?.ready) ||
                    (kind === 'source_collection' &&
                      publicationMode(draft) === 'automatic' &&
                      state.automaticPublicationAvailable !== true)))
              }
              onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })}
            />
            允许定时执行（可能产生费用）
          </label>
          <button type="submit" disabled={busy || !canSave}>
            {busy ? '处理中…' : '保存配置'}
          </button>
        </form>
      </section>
      <section className={styles.card} aria-labelledby="saved-title">
        <div className={styles.row}>
          <h2 id="saved-title">已保存配置</h2>
          <button type="button" disabled={!configured || busy} onClick={() => void reload()}>
            刷新列表
          </button>
        </div>
        {state.schedule ? (
          <p>
            到期配置 {schedule?.waiting ?? 0} 项 · 最久等待{' '}
            {Math.ceil((schedule?.oldestWaitSeconds ?? 0) / 60)} 分钟 · 今日因预算跳过{' '}
            {schedule?.budgetSkippedToday ?? 0} 个时段（UTC）
          </p>
        ) : null}
        {configured && !state.configDeletionAvailable ? (
          <p id="delete-unavailable">删除功能待完成数据库升级与最小授权；现有配置仍可保存。</p>
        ) : null}
        {configs.length ? (
          <div
            className={tables.scroll}
            role="region"
            aria-label="已保存配置表格，可横向滚动"
            tabIndex={0}
          >
            <table className={tables.table}>
              <caption>已保存配置 · {configs.length} 项</caption>
              <thead>
                <tr>
                  <th scope="col">名称</th>
                  <th scope="col">{kind === 'topic_insight' ? '频率与报告跨度' : '频率'}</th>
                  {kind === 'source_collection' ? <th scope="col">发布方式</th> : null}
                  <th scope="col">状态</th>
                  <th scope="col">操作</th>
                </tr>
              </thead>
              <tbody>
                {configs.map(({ row, profile, issue }) => (
                  <tr key={row.id}>
                    <th scope="row">
                      <span className={tables.primary}>
                        {row.config.name} · r{row.revision}
                      </span>
                      {profile && (
                        <small className={tables.meta}>
                          模型 {profile.name} · r{profile.revision}
                        </small>
                      )}
                      {kind === 'source_collection' ? (
                        <small className={tables.meta}>
                          {row.config.discovery ? 'AI 联网发现' : '旧固定网址配置（编辑可转换）'}
                        </small>
                      ) : null}
                    </th>
                    <td>
                      {kind === 'topic_insight'
                        ? `${frequencyLabels[insightFrequency(row.config)]} · 近 ${row.config.insightWindowDays ?? defaultInsightWindowDays} 天`
                        : localMode && !localSchedulingAllowed
                          ? 'manual'
                          : row.config.frequency}
                      {(!localMode || localSchedulingAllowed) && row.enabled && row.next_run_at ? (
                        <small className={tables.meta}>下次计划：{utcTime(row.next_run_at)}</small>
                      ) : null}
                    </td>
                    {kind === 'source_collection' ? <td>{publicationLabel(row.config)}</td> : null}
                    <td>
                      {kind === 'topic_insight' && !validInsightTopics(row.config)
                        ? insightTopicsReady
                          ? '专题未达跟踪条件 · 不能运行'
                          : '专题目录未就绪 · 不能运行'
                        : localRealExecution
                          ? !profile?.ready
                            ? '模型未就绪 · 不能运行'
                            : manualExecutionAllowed
                              ? localSchedulingAllowed
                                ? row.enabled
                                  ? '本地定时开启'
                                  : '本地定时关闭'
                                : '本地仅手动 · 定时关闭'
                              : '执行未就绪 · 定时关闭'
                          : localMode
                            ? '本地草稿 · 不执行'
                            : row.enabled
                              ? '定时开启'
                              : '仅手动'}
                      {issue && <small className={tables.meta}>{issue}</small>}
                      {kind === 'source_collection' &&
                      publicationMode(row.config) === 'automatic' &&
                      state.automaticPublicationAvailable !== true ? (
                        <small className={tables.meta}>自动发布未就绪 · 不能运行</small>
                      ) : null}
                    </td>
                    <td>
                      <button type="button" disabled={busy} onClick={() => edit(row)}>
                        编辑
                      </button>
                      <button
                        type="button"
                        disabled={busy || !canRun(row)}
                        onClick={() => void run(row)}
                      >
                        立即运行
                      </button>
                      {kind === 'topic_insight' && row.enabled ? (
                        <button
                          type="button"
                          disabled={busy || !configured}
                          onClick={() => void disableSchedule(row)}
                        >
                          停用定时
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className={styles.danger}
                        aria-label={`删除配置 ${row.config.name}`}
                        aria-describedby={
                          configured && !state.configDeletionAvailable
                            ? 'delete-unavailable'
                            : undefined
                        }
                        disabled={busy || !configured || !state.configDeletionAvailable}
                        onClick={() => void remove(row)}
                      >
                        删除配置
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p>暂无配置。</p>
        )}
      </section>
      <section className={styles.card} aria-labelledby="runs-title">
        <h2 id="runs-title">运行记录</h2>
        {shouldRefresh ? (
          <p>
            每 15 秒自动读取任务摘要，不调用
            AI；后台标签页暂停，返回后立即更新。报告与来源详情仅在点击时读取。
          </p>
        ) : null}
        {refreshFailed ? (
          <p role="alert">自动刷新失败，当前显示上次读取的状态；请点击“刷新列表”核对。</p>
        ) : null}
        {summaryReadFailed ? (
          <p role="alert">
            关联候选状态暂时无法读取，不代表生成失败。仅剩不可读记录时，系统最多自动重查 3
            次；仍不可读时请点击“刷新列表”或打开原任务核对，不要重复启动。
          </p>
        ) : null}
        <TaskListToolbar
          label={kind === 'source_collection' ? '采集任务' : '洞察任务'}
          list={runList}
          statuses={[
            { value: 'queued', label: '排队中' },
            { value: 'running', label: '执行中' },
            { value: 'completed', label: '已完成' },
            ...(kind === 'source_collection' ? [{ value: 'partial', label: '部分完成' }] : []),
            ...(kind === 'topic_insight' ? [{ value: 'skipped', label: '已跳过' }] : []),
            { value: 'failed', label: '失败' },
            { value: 'unknown', label: '待核对' },
            { value: 'cancelled', label: '已取消' },
          ]}
          shown={runList.visibleItems.length}
          total={runs.length}
        />
        {runs.length ? (
          <div
            className={tables.scroll}
            role="region"
            aria-label="运行记录表格，可横向滚动"
            tabIndex={0}
          >
            <table className={`${tables.table} ${styles.runTable}`}>
              <caption>
                {kind === 'source_collection' ? '自动采集任务' : '专题洞察任务'} ·{' '}
                {runList.visibleItems.length} 项
              </caption>
              <thead>
                <tr>
                  <TaskSortHeader sortKey="name" list={runList}>
                    任务 / 配置
                  </TaskSortHeader>
                  <TaskSortHeader sortKey="status" list={runList}>
                    状态
                  </TaskSortHeader>
                  <TaskSortHeader sortKey="result" list={runList}>
                    结果
                  </TaskSortHeader>
                  <TaskSortHeader sortKey="created" list={runList}>
                    创建时间
                  </TaskSortHeader>
                  <TaskSortHeader sortKey="cost" list={runList}>
                    费用
                  </TaskSortHeader>
                  <th scope="col">操作</th>
                </tr>
              </thead>
              <tbody>
                {runList.visibleItems.map((row) => (
                  <AutomationRunRow
                    key={`${row.id}:${row.status}:${row.phase}`}
                    row={row}
                    topics={topics}
                    insightLeafTopicIds={insightLeafTopicIds}
                    busy={busy}
                    publicationIssue={
                      row.snapshot.kind === 'topic_insight' ? topicPublicationIssue(row) : null
                    }
                    onPublish={(confirm) => void publish(row, confirm)}
                    onDetailRead={(detail) =>
                      setReadTopicDetails((current) => ({ ...current, [row.id]: detail }))
                    }
                  />
                ))}
                {!runList.visibleItems.length ? (
                  <tr>
                    <td colSpan={6}>没有符合筛选条件的任务。</td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>
        ) : (
          <p>暂无运行记录。</p>
        )}
      </section>
      {message ? (
        <p role="status" className={styles.message}>
          {message}
        </p>
      ) : null}
    </main>
  );
}
