'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { PublicationVerification } from './publication-verification';
import type { AutomaticPublicationResult } from '@/lib/automatic-publication';
import {
  editorialMissing,
  editorialNames,
  editorialResourceSameKind,
  type EditorialDashboard,
  type EditorialResource,
  type EditorialResourceOption,
} from '@/lib/editorial-review';
import { signalTypeLabels } from '@/lib/signal-presentation';
import { isSignalEventType } from '@hzense/ingestion/signal-types';
import { isChineseSignalText } from '../../../packages/ingestion/src/signal-language.mjs';
import controls from './admin-controls.module.css';
import styles from './editorial-publication-editor.module.css';

type Submission = {
  requestId: string;
  runId: string;
  candidateIndex: number;
  expectedRevision: number;
  materialHash: string;
  action: 'draft' | 'publish' | 'withdraw';
  content: EditorialDashboard['content'];
  consent: boolean;
};
const messages: Record<string, string> = {
  revision_conflict: '记录已被另一页面修改，请重新读取后核对。',
  material_changed: '原候选材料发生变化，请重新读取。',
  review_incomplete: '请补齐事件类型、日期、组织、人物和领域。',
  confirmation_required: '请补齐事件类型、日期、组织、人物和领域，并点击确认发布。',
  chinese_content_required: '标题和摘要必须以中文为主，可以保留英文专有名词。请修改后再发布。',
  topic_reference_invalid: '领域已停用或名称有变化，请重新读取并选择。',
  entity_reference_invalid: '所选资源已不可用或类型不一致，请重新读取并核对身份。',
  resource_identity_ambiguous: '存在同名资源，请核对并选择正确身份。',
  resource_source_required: '请为每项资源勾选至少一条对应的公开来源，作为资料依据。',
  resource_details_incomplete:
    '人物或组织的资源资料仍有缺项，请先完成候选补全或补证，再重新读取并确认发布。',
  not_configured: '信号发布尚未配置完成。',
  invalid_request: '字段格式不正确，请检查标题、摘要、日期和名称长度。',
  excluded_person: '人物不收录国家元首或政府首脑，请移除该人物；不要用无事件依据的人物替代。',
};

const normalizedResourceName = (name: string) =>
  name.normalize('NFKC').trim().toLocaleLowerCase('en-US');
const sameResource = (
  left: Pick<EditorialResource, 'name' | 'type'>,
  right: Pick<EditorialResource, 'name' | 'type'>,
) =>
  normalizedResourceName(left.name) === normalizedResourceName(right.name) &&
  editorialResourceSameKind(left, right);

async function api(url: string, options: RequestInit = {}) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = setTimeout(abort, 30_000);
  options.signal?.addEventListener('abort', abort, { once: true });
  if (options.signal?.aborted) abort();
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    const body = await response.json();
    return { response, body };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', abort);
  }
}

export function EditorialPublicationEditor({
  runId,
  candidateIndex,
}: {
  runId: string;
  candidateIndex: number;
}) {
  const [data, setData] = useState<EditorialDashboard | null>(null);
  const [organizationText, setOrganizationText] = useState('');
  const [personText, setPersonText] = useState('');
  const [manualOrganizationName, setManualOrganizationName] = useState('');
  const [manualOrganizationType, setManualOrganizationType] = useState<'company' | 'institution'>(
    'company',
  );
  const [topicSearch, setTopicSearch] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('正在读取发布信息…');
  const [pending, setPending] = useState<Submission | null>(null);
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const lock = useRef(false);
  const savedContent = useRef<EditorialDashboard['content'] | null>(null);
  const endpoint = `/api/admin/editorial-signals?runId=${encodeURIComponent(runId)}&candidateIndex=${candidateIndex}`;

  function adopt(next: EditorialDashboard) {
    savedContent.current = next.content;
    setData(next);
    setOrganizationText(next.content.organizations.join('\n'));
    setPersonText(next.content.persons.join('\n'));
  }
  useEffect(() => {
    const controller = new AbortController();
    lock.current = true;
    setBusy(true);
    api(endpoint, { cache: 'no-store', signal: controller.signal })
      .then(({ response, body }) => {
        if (!response.ok) throw new Error('读取失败');
        const next = body as EditorialDashboard;
        if (!controller.signal.aborted) {
          adopt(next);
          setNotice('');
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setNotice('无法读取发布信息，请重试。');
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          lock.current = false;
          setBusy(false);
        }
      });
    return () => controller.abort();
  }, [endpoint]);

  async function reread() {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    try {
      const { response, body } = await api(endpoint, { cache: 'no-store' });
      if (!response.ok) throw new Error();
      const next = body as EditorialDashboard;
      if (
        pending &&
        next.requestId !== pending.requestId &&
        next.revision === pending.expectedRevision
      ) {
        setNotice('尚未查到本次保存；可以重试原请求，不会重复创建记录。');
      } else {
        adopt(next);
        setPending(null);
        setNeedsRefresh(false);
        setNotice('已读取最新保存状态。');
      }
    } catch {
      setNotice('读取失败，原输入和请求仍保留。');
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  async function submit(action: Submission['action'], retry?: Submission) {
    if (!data || lock.current) return;
    if (
      action === 'withdraw' &&
      !retry &&
      !window.confirm('确认撤回这条正式信号？撤回后不再公开展示。')
    )
      return;
    const request = retry ?? {
      requestId: crypto.randomUUID(),
      runId,
      candidateIndex,
      expectedRevision: data.revision,
      materialHash: data.materialHash,
      action,
      content:
        action === 'withdraw' && savedContent.current
          ? savedContent.current
          : {
              ...data.content,
              title: data.content.title.trim(),
              summary: data.content.summary.trim(),
              signalType: data.content.signalType ?? null,
              organizations:
                data.content.resources === undefined
                  ? editorialNames(organizationText)
                  : data.content.organizations,
              persons:
                data.content.resources === undefined
                  ? editorialNames(personText)
                  : data.content.persons,
            },
      consent: action !== 'draft',
    };
    lock.current = true;
    setBusy(true);
    setPending(request);
    setNotice('正在保存…');
    try {
      const { response, body: receipt } = await api('/api/admin/editorial-signals', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
      });
      if (!response.ok) {
        if (response.status < 500) setPending(null);
        setNotice(
          messages[receipt.error] ??
            (response.status >= 500
              ? '保存结果尚未确认，请核对状态或重试原请求。'
              : '操作未完成，请重新读取状态后核对。'),
        );
        return;
      }
      // An idempotent receipt can describe an older revision. Never present it
      // as the current publication state without a fresh read.
      if (
        receipt.requestId !== request.requestId ||
        receipt.action !== request.action ||
        receipt.revision !== request.expectedRevision + 1 ||
        !receipt.content
      )
        throw new Error('invalid_receipt');
      setPending(null);
      setNeedsRefresh(true);
      try {
        const current = await api(endpoint, { cache: 'no-store' });
        if (!current.response.ok || current.body.revision < receipt.revision) throw new Error();
        adopt(current.body as EditorialDashboard);
        setNeedsRefresh(false);
        setNotice(
          current.body.requestId !== receipt.requestId
            ? '原请求已保存；已读取后续修订，请以当前状态为准。'
            : current.body.action === 'publish'
              ? request.expectedRevision > 0 && data.action === 'publish'
                ? '修改已保存，正式信号已更新。'
                : '已确认发布。'
              : current.body.action === 'withdraw'
                ? '已撤回发布。'
                : '补充信息已保存，尚未发布。',
        );
      } catch {
        setNotice('请求已保存成功，但当前发布状态尚未核对。请重新读取，不要重复发布。');
      }
    } catch {
      setNotice('保存结果尚未确认，原请求已保留。请核对状态，不要重复创建新请求。');
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  async function retryAutomaticPublication() {
    if (!data || lock.current || !data.automaticPublication?.eligible) return;
    if (
      savedContent.current &&
      JSON.stringify(content) !== JSON.stringify(savedContent.current) &&
      !window.confirm(
        '重新检查只使用已保存的资料，不采用尚未保存的修改。继续后将读取服务器最新状态，是否继续？',
      )
    )
      return;
    lock.current = true;
    setBusy(true);
    setNeedsRefresh(true);
    setNotice('正在重新检查发布条件，不调用 AI…');
    try {
      const result = await api('/api/admin/signals/auto-publish', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runId }),
      });
      if (!result.response.ok) throw new Error('automatic_publication_unconfirmed');
      const current = await api(endpoint, { cache: 'no-store' });
      if (!current.response.ok) throw new Error('publication_read_failed');
      const latest = current.body as EditorialDashboard;
      const attempt = result.body as AutomaticPublicationResult;
      const refusal =
        attempt.state === 'processed' &&
        attempt.candidates.find(
          (item) =>
            item.index === candidateIndex &&
            item.status === 'needs_attention' &&
            item.writeRejected,
        );
      // The GET is authoritative for persisted edits. A fresh preview cannot
      // detect a refusal that was only visible inside the publication transaction.
      if (
        refusal &&
        refusal.reasons.length &&
        latest.action === null &&
        latest.revision === 0 &&
        latest.automaticPublication?.eligible &&
        latest.automaticPublication.status === 'pending' &&
        latest.materialHash === data.materialHash &&
        JSON.stringify(latest.sourceOptions) === JSON.stringify(data.sourceOptions)
      ) {
        latest.automaticPublication = {
          ...latest.automaticPublication,
          status: 'needs_attention',
          reasons: refusal.reasons,
        };
      }
      adopt(latest);
      setNeedsRefresh(false);
      setNotice(
        current.body.action === 'publish'
          ? '已核对最新发布状态。'
          : '检查已完成；未发布项请根据下方原因处理。',
      );
    } catch {
      setNotice('重新检查的结果尚未确认。请核对已保存状态；不会再次调用 AI。');
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  async function previewOrganization() {
    if (!data || disabled || lock.current || data.content.resources === undefined) return;
    const organization = { name: manualOrganizationName.trim(), type: manualOrganizationType };
    if (!organization.name || [...organization.name].length > 200) return;
    if (data.content.resources.some((resource) => sameResource(resource, organization))) {
      setNotice('该组织已在关联资源中，请核对现有资料，无需重复添加。');
      return;
    }
    lock.current = true;
    setBusy(true);
    setNotice('正在匹配组织身份，不保存或发布…');
    try {
      const { response, body } = await api('/api/admin/editorial-signals', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'preview_organization',
          runId,
          candidateIndex,
          materialHash: data.materialHash,
          organization,
        }),
      });
      if (!response.ok) {
        if (body.error === 'material_changed') setNeedsRefresh(true);
        setNotice(messages[body.error] ?? '组织匹配失败，输入仍保留。请重试或重新读取。');
        return;
      }
      const { resource, option, sourceUrls } = body as {
        resource: EditorialResource;
        option: EditorialResourceOption;
        sourceUrls: string[];
      };
      if (
        !resource ||
        resource.basis !== 'manual_confirmation' ||
        resource.type !== organization.type ||
        typeof resource.name !== 'string' ||
        !sameResource(resource, organization) ||
        !Array.isArray(resource.evidence) ||
        resource.evidence.length !== 0 ||
        !option ||
        typeof option.name !== 'string' ||
        !sameResource(option, resource) ||
        !Array.isArray(option.matches) ||
        !Array.isArray(sourceUrls) ||
        !sourceUrls.every((url) => typeof url === 'string')
      )
        throw new Error('invalid_organization_preview');
      const resources = [...data.content.resources, resource];
      const organizations = resources
        .filter((entry) => entry.type !== 'person')
        .map((entry) => entry.name);
      setData({
        ...data,
        content: { ...data.content, resources, organizations },
        resourceOptions: [...(data.resourceOptions ?? []), option],
        resourceSourceOptions: [
          ...(data.resourceSourceOptions ?? []),
          { name: resource.name, type: resource.type, sourceUrls },
        ],
        sourceOptions: [...new Set([...(data.sourceOptions ?? []), ...sourceUrls])],
      });
      setOrganizationText(organizations.join('\n'));
      setManualOrganizationName('');
      setNotice('组织已加入待确认内容，尚未保存或发布。请核对身份并勾选对应公开来源。');
    } catch {
      setNotice('组织匹配失败，输入仍保留。请重试或重新读取。');
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  function removeManualOrganization(resource: EditorialResource) {
    if (
      !data ||
      disabled ||
      lock.current ||
      resource.basis !== 'manual_confirmation' ||
      resource.type === 'person'
    )
      return;
    const resources = (data.content.resources ?? []).filter(
      (entry) => !sameResource(entry, resource),
    );
    const organizations = resources
      .filter((entry) => entry.type !== 'person')
      .map((entry) => entry.name);
    setData({
      ...data,
      content: { ...data.content, resources, organizations },
      resourceOptions: (data.resourceOptions ?? []).filter(
        (entry) => !sameResource(entry, resource),
      ),
      resourceSourceOptions: (data.resourceSourceOptions ?? []).filter(
        (entry) => !sameResource(entry, resource),
      ),
    });
    setOrganizationText(organizations.join('\n'));
    setNotice('已从待确认内容中移除人工补录组织，尚未保存。');
  }

  const content = data
    ? {
        ...data.content,
        organizations:
          data.content.resources === undefined
            ? editorialNames(organizationText)
            : data.content.organizations,
        persons:
          data.content.resources === undefined ? editorialNames(personText) : data.content.persons,
      }
    : null;
  const missing = content
    ? editorialMissing(
        content,
        data?.resourceOptions,
        data?.resourceSourceOptions,
        data?.missingResourceDetails,
      )
    : [];
  const unresolvedResourceDetails = data?.missingResourceDetails?.filter(
    (resource) =>
      resource.type !== 'organization' ||
      !content?.resources?.some(
        (entry) =>
          entry.basis === 'manual_confirmation' &&
          entry.type !== 'person' &&
          normalizedResourceName(entry.name) === normalizedResourceName(resource.name),
      ),
  );
  const invalidTopics =
    data?.content.topics.filter(
      (selected) =>
        !data.topicOptions.some(
          (topic) => topic.id === selected.id && topic.title === selected.title,
        ),
    ) ?? [];
  const disabled = busy || !!pending || needsRefresh || !data?.configured;
  const invalidText =
    !!content &&
    (!content.title.trim() ||
      [...content.title.trim()].length > 80 ||
      !content.summary.trim() ||
      [...content.summary.trim()].length > 500);
  const resourcePublicationBlocked =
    !!content?.resources?.length && data?.resourcePublicationReady !== true;
  return (
    <section className={styles.panel} aria-labelledby="editorial-heading">
      <h2 id="editorial-heading">信号管理</h2>
      <p>
        已发布信号可修改或撤回；未发布项只需处理缺项。开启自动发布后，新任务通过检查的公开网页资料会直接发布。
      </p>
      {notice ? <p role="status">{notice}</p> : null}
      {!data ? (
        <button
          type="button"
          className={controls.button}
          disabled={busy}
          onClick={() => void reread()}
        >
          重新读取
        </button>
      ) : (
        <>
          <article>
            <h3>{data.content.title}</h3>
            <p className={styles.summary}>{data.content.summary}</p>
          </article>
          {!data.configured ? (
            <p role="alert">
              信号发布尚未启用：需完成数据库迁移、专用权限及环境配置。目前不会发布。
            </p>
          ) : null}
          {data.configured && resourcePublicationBlocked ? (
            <p role="alert">
              资源发布尚未启用。候选资料可正常核对并保存补充，启用后才能连同人物、组织资源一起发布。
            </p>
          ) : null}
          {data.warnings.map((warning) => (
            <p key={warning}>{warning}</p>
          ))}
          {!!unresolvedResourceDetails?.length && (
            <p role="alert">
              候选正文已保留，但关联资源资料尚未齐全。组织可在下方手工补录；人物请在候选补全或补证区补齐后重新读取。
              当前不能发布，也不会删除原候选中的人物或组织。
            </p>
          )}
          <p role="status">
            {needsRefresh
              ? '当前发布状态待核对'
              : data.action === 'publish'
                ? data.publicationBasis === 'automatic_checks'
                  ? '已发布 · 自动检查通过'
                  : '已发布 · 管理员确认'
                : data.action === 'withdraw'
                  ? '已撤回 · 不会自动重新发布'
                  : missing.length
                    ? `待补充：${missing.join('、')}`
                    : resourcePublicationBlocked
                      ? '资料已就绪，等待启用资源发布'
                      : '待确认发布'}
          </p>
          {data.automaticPublication && !needsRefresh && data.action !== 'publish' ? (
            <section className={styles.automatic} aria-label="自动发布状态">
              <h3>
                {data.automaticPublication.status === 'needs_attention'
                  ? '发布待处理'
                  : '自动发布状态'}
              </h3>
              <p>
                {
                  {
                    disabled: '自动发布未开启，仍可人工发布。',
                    pending: '等待执行自动发布检查。',
                    published: '请核对当前发布记录。',
                    needs_attention: '未通过自动发布检查，原候选仍保留。',
                    skipped: '本条不自动发布，已有人工操作和历史候选不会被自动覆盖。',
                  }[data.automaticPublication.status]
                }
              </p>
              {data.automaticPublication.reasons.length > 0 ? (
                <ul>
                  {data.automaticPublication.reasons.map((reason) => (
                    <li key={reason}>{reason}</li>
                  ))}
                </ul>
              ) : null}
              {data.verificationBlocked &&
                data.automaticPublication.status === 'needs_attention' && (
                  <p>AI 联网核查不可用，{data.verificationBlocked}</p>
                )}
              {data.verificationStatus && (
                <p>
                  AI 联网核查 ·{' '}
                  {
                    {
                      pending: '补全已登记，等待执行',
                      running: '正在补全，无需重复提交',
                      failed: '补全未成功，请查看原任务和费用',
                      unknown: '补全结果待核对，请勿重复提交',
                      completed: '已生成补全提案，发布仍须通过原文及资源复检',
                    }[data.verificationStatus]
                  }
                </p>
              )}
              {data.automaticPublication.canVerify === true && (
                <PublicationVerification
                  key={endpoint}
                  runId={runId}
                  index={candidateIndex}
                  title={savedContent.current?.title ?? data.content.title}
                  disabled={disabled}
                />
              )}
              {data.automaticPublication.eligible &&
              data.action === null &&
              ['pending', 'needs_attention'].includes(data.automaticPublication.status) ? (
                <button
                  type="button"
                  className={controls.button}
                  disabled={disabled}
                  onClick={() => void retryAutomaticPublication()}
                >
                  重新检查本任务并发布（不调用 AI）
                </button>
              ) : null}
            </section>
          ) : null}
          <fieldset disabled={disabled} className={styles.fields}>
            <legend>发布信息</legend>
            <p id="editorial-language-help" className={styles.fullWidth}>
              标题和摘要须以中文叙述，可以保留人名、机构名、产品型号等英文专有名词。非中文草稿可先保存，改为中文后才能发布；原文证据保留原语言。
            </p>
            <label className={styles.fullWidth}>
              标题
              <input
                aria-label="标题"
                value={data.content.title}
                aria-invalid={
                  !isChineseSignalText(data.content.title) ||
                  [...data.content.title.trim()].length > 80
                }
                aria-describedby="editorial-title-length editorial-language-help"
                onChange={(event) =>
                  setData({ ...data, content: { ...data.content, title: event.target.value } })
                }
              />
              <span id="editorial-title-length">
                {[...data.content.title.trim()].length} / 80 字符
              </span>
            </label>
            <label className={styles.fullWidth}>
              摘要
              <textarea
                aria-label="摘要"
                rows={7}
                value={data.content.summary}
                aria-invalid={
                  !isChineseSignalText(data.content.summary) ||
                  [...data.content.summary.trim()].length > 500
                }
                aria-describedby="editorial-summary-length editorial-language-help"
                onChange={(event) =>
                  setData({ ...data, content: { ...data.content, summary: event.target.value } })
                }
              />
              <span id="editorial-summary-length">
                {[...data.content.summary.trim()].length} / 500 字符
              </span>
            </label>
            <label>
              事件类型
              <select
                aria-label="事件类型"
                aria-describedby="signal-event-type-help"
                aria-invalid={!isSignalEventType(data.content.signalType)}
                value={data.content.signalType ?? ''}
                onChange={(event) =>
                  setData({
                    ...data,
                    content: {
                      ...data.content,
                      signalType:
                        (event.target.value as NonNullable<
                          EditorialDashboard['content']['signalType']
                        >) || null,
                    },
                  })
                }
              >
                <option value="">请选择事件类型</option>
                {data.content.signalType && !isSignalEventType(data.content.signalType) ? (
                  <option value={data.content.signalType} disabled>
                    旧分类已停用，请重新选择事件类型
                  </option>
                ) : null}
                {Object.entries(signalTypeLabels).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
              <span id="signal-event-type-help">
                选择本条新闻发生的核心事件；技术领域另选，可关联多个领域。
              </span>
            </label>
            <label>
              {data.content.dateBasis === 'source_published' ? '原文发布日期' : '事件日期'}
              <input
                type="date"
                aria-label={
                  data.content.dateBasis === 'source_published' ? '原文发布日期' : '事件日期'
                }
                value={data.content.eventDate ?? ''}
                onChange={(event) =>
                  setData({
                    ...data,
                    content: { ...data.content, eventDate: event.target.value || null },
                  })
                }
              />
              {data.content.dateBasis === 'source_published' ? (
                <span>
                  填写原始新闻或文章的发布日期，不是事件发生日、更新时间或本站确认发布日。
                </span>
              ) : null}
            </label>
            {data.content.dateBasis === 'source_published' &&
            data.publicationDateSuggestion &&
            (!data.content.eventDate ||
              (data.revision === 0 &&
                data.action === null &&
                data.content.eventDate !== data.publicationDateSuggestion.date)) ? (
              <section className={styles.dateSuggestion} aria-label="原文发布日期建议">
                <p>原文发布日期建议：{data.publicationDateSuggestion.date}</p>
                {data.publicationDateSuggestion.evidence.map((evidence, index) => (
                  <blockquote key={`${evidence.fragment_id}:${index}`}>
                    <p>{evidence.quote}</p>
                    <cite>原文片段 {evidence.fragment_id}</cite>
                  </blockquote>
                ))}
                <button
                  type="button"
                  className={controls.button}
                  onClick={() =>
                    setData({
                      ...data,
                      content: { ...data.content, eventDate: data.publicationDateSuggestion!.date },
                    })
                  }
                >
                  采用原文发布日期
                </button>
                <p>仅填入当前表单；核对后再保存或确认发布。</p>
              </section>
            ) : null}
            <label>
              组织
              <textarea
                aria-label="组织"
                rows={3}
                maxLength={4800}
                value={organizationText}
                readOnly={data.content.resources !== undefined}
                onChange={(event) => setOrganizationText(event.target.value)}
                placeholder={
                  data.content.resources !== undefined
                    ? '尚未关联组织，请在下方补录'
                    : '填写组织名称，多项用换行或逗号分隔'
                }
              />
              {data.content.resources !== undefined ? (
                <span>此处汇总关联组织；需要添加时，请使用下方“补录组织名称”。</span>
              ) : null}
            </label>
            <label>
              人物
              <textarea
                aria-label="人物"
                rows={3}
                maxLength={2400}
                value={personText}
                readOnly={data.content.resources !== undefined}
                onChange={(event) => setPersonText(event.target.value)}
                placeholder={
                  data.content.resources !== undefined
                    ? '暂无关联人物'
                    : '填写人物姓名，多项用换行或逗号分隔'
                }
              />
              {data.content.resources !== undefined && data.content.persons.length === 0 ? (
                <span>
                  {data.missingResourceDetails?.some((resource) => resource.type === 'person')
                    ? '候选已提取人物，但对应资源资料待补全'
                    : '原文未提取到可支持的人物'}
                </span>
              ) : null}
            </label>
            {data.content.resources === undefined ? (
              <p>
                人物和组织名称唯一匹配已有公开资源时会建立关联；未建档或存在同名歧义时保留名称。
              </p>
            ) : (
              <div className={styles.resources}>
                <h3>关联资源</h3>
                <p>
                  生成的资源保留原文引用；缺失组织可由管理员补录。已有身份复用，缺失身份在确认发布时创建；此处不调用
                  AI。
                </p>
                <div className={styles.manualOrganization}>
                  <label>
                    补录组织名称
                    <input
                      aria-label="补录组织名称"
                      value={manualOrganizationName}
                      aria-invalid={[...manualOrganizationName.trim()].length > 200}
                      onChange={(event) => setManualOrganizationName(event.target.value)}
                      placeholder="填写公司或机构名称"
                    />
                  </label>
                  <label>
                    补录组织类型
                    <select
                      aria-label="补录组织类型"
                      value={manualOrganizationType}
                      onChange={(event) =>
                        setManualOrganizationType(event.target.value as 'company' | 'institution')
                      }
                    >
                      <option value="company">公司</option>
                      <option value="institution">机构</option>
                    </select>
                  </label>
                  <button
                    type="button"
                    className={controls.button}
                    disabled={
                      !manualOrganizationName.trim() ||
                      [...manualOrganizationName.trim()].length > 200
                    }
                    onClick={() => void previewOrganization()}
                  >
                    添加组织
                  </button>
                </div>
                {data.content.resources.map((resource, index) => {
                  const option = data.resourceOptions?.find(
                    (entry) =>
                      entry.name === resource.name && editorialResourceSameKind(entry, resource),
                  );
                  const sources =
                    data.resourceSourceOptions?.find(
                      (entry) =>
                        entry.name === resource.name && editorialResourceSameKind(entry, resource),
                    )?.sourceUrls ?? [];
                  const hasSelectedSource = sources.some((url) =>
                    data.content.sourceUrls.includes(url),
                  );
                  const selected = option?.matches.find(
                    (match) =>
                      match.id === resource.entity_id && editorialResourceSameKind(match, resource),
                  );
                  const type = selected?.type ?? resource.type;
                  const typeLabel =
                    type === 'person' ? '人物' : type === 'company' ? '公司' : '机构';
                  return (
                    <article className={styles.resource} key={`${resource.type}:${resource.name}`}>
                      <h4>
                        {resource.name} · {typeLabel}
                      </h4>
                      {resource.basis === 'manual_confirmation' ? (
                        <p>管理员补录 · 人工确认</p>
                      ) : null}
                      {selected && selected.id === option?.preferredId ? (
                        <p>已按组织名称和类型匹配。如有同名，请核对后选择。</p>
                      ) : null}
                      <p>
                        {resource.entity_id === '__new__'
                          ? '发布时新建独立身份'
                          : resource.entity_id
                            ? `复用资源：${selected?.name ?? resource.name}`
                            : option?.status === 'ambiguous'
                              ? '存在同名资源，待核对身份'
                              : '发布时新建资源'}
                      </p>
                      {option && option.matches.length > 0 ? (
                        <label>
                          {resource.name} 的资源身份
                          <select
                            aria-label={`${resource.name} 的资源身份`}
                            value={resource.entity_id ?? ''}
                            onChange={(event) =>
                              setData({
                                ...data,
                                content: {
                                  ...data.content,
                                  resources: (data.content.resources ?? []).map(
                                    (entry, resourceIndex) =>
                                      index === resourceIndex
                                        ? { ...entry, entity_id: event.target.value || null }
                                        : entry,
                                  ),
                                },
                              })
                            }
                          >
                            <option value="">请选择已核实的身份</option>
                            {option.matches.map((match) => (
                              <option
                                key={match.id}
                                value={match.id}
                                disabled={!editorialResourceSameKind(match, resource)}
                              >
                                {match.name}（{match.id}） ·
                                {match.type === 'person'
                                  ? '人物'
                                  : match.type === 'company'
                                    ? '公司'
                                    : '机构'}
                              </option>
                            ))}
                            <option value="__new__">不是以上身份，新建独立资源</option>
                          </select>
                        </label>
                      ) : null}
                      {selected ? (
                        <p>
                          请核对是否为同一{resource.type === 'person' ? '人物' : '组织'}。
                          <Link
                            href={
                              selected.type === 'person'
                                ? `/persons/${selected.id}`
                                : `/resources/${selected.id}`
                            }
                            target="_blank"
                          >
                            查看已有资源
                          </Link>
                        </p>
                      ) : null}
                      {option?.status === 'ambiguous' &&
                      !option.matches.some((match) =>
                        editorialResourceSameKind(match, resource),
                      ) ? (
                        <p>已有同名资源的类型与生成资料不一致，需核对原文后重新生成。</p>
                      ) : null}
                      <p>
                        简介：
                        {resource.introduction ??
                          (resource.basis === 'manual_confirmation'
                            ? '未补录'
                            : '原文未提供足够资料')}
                      </p>
                      <p>
                        本次事件角色：
                        {resource.event_role ??
                          (resource.basis === 'manual_confirmation' ? '未补录' : '原文未明确')}
                      </p>
                      <div>
                        <p>{resource.name} 的资料对应来源：</p>
                        {sources.length ? (
                          <>
                            <ul>
                              {sources.map((url) => (
                                <li key={url}>
                                  <a href={url} target="_blank" rel="noreferrer">
                                    {url}
                                  </a>
                                  {data.content.sourceUrls.includes(url)
                                    ? ' · 已勾选'
                                    : ' · 未勾选'}
                                </li>
                              ))}
                            </ul>
                            <p>
                              {hasSelectedSource
                                ? '已选择此资源的公开来源。'
                                : '请在下方公开来源中勾选至少一条对应链接。'}
                            </p>
                          </>
                        ) : (
                          <p>没有可供公开的对应来源，请补充资料或核对来源状态后重新读取。</p>
                        )}
                      </div>
                      {resource.basis === 'manual_confirmation' ? (
                        <>
                          <p>
                            此组织由管理员补录，未声明 AI
                            原文证据；请核对身份和对应公开来源后确认发布。
                          </p>
                          <button
                            type="button"
                            className={controls.button}
                            aria-label={`移除人工组织 ${resource.name}`}
                            onClick={() => removeManualOrganization(resource)}
                          >
                            移除人工组织
                          </button>
                        </>
                      ) : (
                        <details>
                          <summary>查看原文证据（{resource.evidence.length} 条）</summary>
                          {resource.evidence.map((evidence, evidenceIndex) => (
                            <blockquote key={`${evidence.fragment_id}:${evidenceIndex}`}>
                              <p>{evidence.quote}</p>
                              <cite>原文片段 {evidence.fragment_id}</cite>
                            </blockquote>
                          ))}
                        </details>
                      )}
                    </article>
                  );
                })}
              </div>
            )}
            <div className={styles.topics}>
              <label>
                领域
                <input
                  type="search"
                  value={topicSearch}
                  onChange={(event) => setTopicSearch(event.target.value)}
                  placeholder="输入名称查找领域"
                />
              </label>
              <p>新生成候选会自动匹配领域，可手动调整，最多 5 项；未匹配时请手动选择。</p>
              {invalidTopics.map((topic) => (
                <p key={topic.id}>
                  已选领域已停用或更名：{topic.title}{' '}
                  <button
                    type="button"
                    className={controls.button}
                    onClick={() =>
                      setData({
                        ...data,
                        content: {
                          ...data.content,
                          topics: data.content.topics.filter(
                            (selected) => selected.id !== topic.id,
                          ),
                        },
                      })
                    }
                  >
                    移除 {topic.title}
                  </button>
                </p>
              ))}
              {data.topicOptions
                .filter(
                  (topic) =>
                    topic.title.includes(topicSearch.trim()) ||
                    topic.id.includes(topicSearch.trim()) ||
                    data.content.topics.some((selected) => selected.id === topic.id),
                )
                .map((topic) => {
                  const checked = data.content.topics.some((selected) => selected.id === topic.id);
                  return (
                    <label key={topic.id} className={styles.option}>
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={!checked && data.content.topics.length >= 5}
                        onChange={() =>
                          setData({
                            ...data,
                            content: {
                              ...data.content,
                              topics: checked
                                ? data.content.topics.filter((selected) => selected.id !== topic.id)
                                : [...data.content.topics, topic],
                            },
                          })
                        }
                      />
                      {topic.title}
                    </label>
                  );
                })}
            </div>
            <div className={styles.topics}>
              <h3>公开来源</h3>
              <p>
                核对导入来源链接后，勾选允许随信号公开的链接。
                {data.content.resources?.length
                  ? '每项关联资源须至少勾选一条与其资料对应的来源，请核对上方资源卡片。'
                  : ''}
              </p>
              {(data.sourceOptions ?? []).length ? (
                (data.sourceOptions ?? []).map((url) => (
                  <label key={url} className={styles.option}>
                    <input
                      type="checkbox"
                      checked={data.content.sourceUrls.includes(url)}
                      onChange={(event) =>
                        setData({
                          ...data,
                          content: {
                            ...data.content,
                            sourceUrls: event.target.checked
                              ? [...data.content.sourceUrls, url]
                              : data.content.sourceUrls.filter((source) => source !== url),
                          },
                        })
                      }
                    />
                    公开来源：{url}
                  </label>
                ))
              ) : (
                <p>没有可供公开的导入来源链接。文件与受保护链接不会自动公开。</p>
              )}
            </div>
          </fieldset>
          <p>
            {data.action === 'publish'
              ? '保存修改会更新公开信号的标题、摘要、发布信息及勾选的来源链接。'
              : '确认发布会公开上方标题、摘要、发布信息及勾选的来源链接。'}
            {data.content.resources?.length ? '同时保存资源档案并建立信号关联。' : ''}
            原始文件和未勾选的来源不会公开。
          </p>
          <div className={controls.group}>
            <button
              type="button"
              className={controls.button}
              disabled={
                disabled ||
                invalidText ||
                resourcePublicationBlocked ||
                missing.length > 0 ||
                invalidTopics.length > 0
              }
              onClick={() => void submit('publish')}
            >
              {data.action === 'publish' ? '保存修改' : '确认发布'}
            </button>
            {data.action !== 'publish' ? (
              <button
                type="button"
                className={controls.button}
                disabled={disabled || invalidText}
                onClick={() => void submit('draft')}
              >
                保存补充
              </button>
            ) : (
              <button
                type="button"
                className={controls.button}
                disabled={disabled}
                onClick={() => void submit('withdraw')}
              >
                撤回发布
              </button>
            )}
            {data.publicId && !needsRefresh ? (
              <Link href={`/signals/${data.publicId}`} className={controls.button}>
                查看正式信号
              </Link>
            ) : null}
            <button
              type="button"
              className={controls.button}
              disabled={busy}
              onClick={() => {
                if (
                  pending ||
                  needsRefresh ||
                  window.confirm('重新读取会替换尚未保存的输入，是否继续？')
                )
                  void reread();
              }}
            >
              核对已保存状态
            </button>
            {pending ? (
              <button
                type="button"
                className={controls.button}
                disabled={busy}
                onClick={() => void submit(pending.action, pending)}
              >
                重试原请求
              </button>
            ) : null}
          </div>
        </>
      )}
    </section>
  );
}
