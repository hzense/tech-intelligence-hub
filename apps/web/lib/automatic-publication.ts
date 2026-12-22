import { createHash } from 'node:crypto';
import { editorialMissing, type EditorialDashboard } from './editorial-review.ts';
import { editorialSourceUrl } from './editorial-source-options.ts';
import { isLocalRealAi } from './local-development.ts';
import { organizationNameKey } from '../../../packages/ingestion/src/organization-aliases.mjs';
import {
  collectionPublicationDateIssue,
  parseCollectionPublicationWindow,
  type CollectionPublicationWindow,
} from '../../../packages/database/src/collection-publication-window.mjs';

export type AutomaticPublicationPolicy = {
  mode: 'automatic';
  policy: 'auto-publication-v1';
  sourceUrls: string[];
  collection?: CollectionPublicationWindow;
};
export type AutomaticPublicationStatus = {
  eligible: boolean;
  status: 'disabled' | 'pending' | 'published' | 'needs_attention' | 'skipped';
  reasons: string[];
  canVerify?: true;
};

/** Capability only: each task must still carry its own immutable publication consent. */
export function automaticPublicationAvailable(env: Readonly<Record<string, string | undefined>>) {
  return (
    env.HZENSE_EDITORIAL_PUBLICATION_ENABLED === '1' &&
    env.HZENSE_UNIFIED_SIGNAL_ENABLED === '1' &&
    // Local UI settings do not require a process restart, but never bypass the
    // strict local database/origin/isolation contract or enable simulated AI.
    (env.HZENSE_LOCAL_DEVELOPMENT === '1'
      ? isLocalRealAi(env)
      : env.HZENSE_AUTOMATIC_PUBLICATION_ENABLED === '1')
  );
}

/** Preserve the manual generation page's explicit operator-level opt-in. */
export function automaticPublicationEnabled(env: Readonly<Record<string, string | undefined>>) {
  return env.HZENSE_AUTOMATIC_PUBLICATION_ENABLED === '1' && automaticPublicationAvailable(env);
}

export function automaticPublicationPolicy(value: unknown): AutomaticPublicationPolicy | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const policy = value as Record<string, unknown>;
  if (
    Object.keys(policy).sort().join(',') !==
      (Object.hasOwn(policy, 'collection')
        ? 'collection,mode,policy,sourceUrls'
        : 'mode,policy,sourceUrls') ||
    policy.mode !== 'automatic' ||
    policy.policy !== 'auto-publication-v1' ||
    !Array.isArray(policy.sourceUrls) ||
    policy.sourceUrls.length > 8 ||
    new Set(policy.sourceUrls).size !== policy.sourceUrls.length ||
    policy.sourceUrls.some((url) => typeof url !== 'string' || editorialSourceUrl(url) !== url)
  )
    return null;
  if (Object.hasOwn(policy, 'collection')) {
    const collection = parseCollectionPublicationWindow(policy.collection);
    if (!collection || !policy.sourceUrls.includes(collection.sourceUrl)) return null;
  }
  return policy as AutomaticPublicationPolicy;
}

/** Stable identity is independent of changing catalog/readiness checks. */
export function automaticPublicationRequestId(runId: string, index: number) {
  return publicationId(`auto-publication-v1:${runId}:${index}`);
}

export function verificationRequestId(runId: string, index: number, materialHash: string) {
  return publicationId(`online-verification-v1:${runId}:${index}:${materialHash}`);
}

function publicationId(key: string) {
  const hex = createHash('sha256').update(key).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Read-only preparation. Only pinned original links can become public automatically. */
export function automaticPublicationPreview(
  dashboard: EditorialDashboard,
  policy: AutomaticPublicationPolicy | null,
  enabled: boolean,
): { state: AutomaticPublicationStatus; content: EditorialDashboard['content'] } {
  const content = {
    ...dashboard.content,
    sourceUrls: (policy?.sourceUrls ?? []).filter((url) => dashboard.sourceOptions?.includes(url)),
    ...(dashboard.content.resources === undefined
      ? {}
      : {
          resources: dashboard.content.resources.map((resource) => {
            const option = dashboard.resourceOptions?.find(
              (entry) => entry.type === resource.type && entry.name === resource.name,
            );
            return !resource.entity_id && option?.status === 'new' && !option.matches.length
              ? { ...resource, entity_id: '__new__' }
              : resource;
          }),
        }),
  };
  const result = (status: AutomaticPublicationStatus['status'], reasons: string[]) => ({
    state: { eligible: !!policy, status, reasons },
    content,
  });
  if (dashboard.action === 'publish') return result('published', []);
  if (dashboard.revision > 0 || dashboard.action !== null)
    return result('skipped', ['已有人工处理或撤回记录，自动发布不会覆盖；可在下方手动修改。']);
  if (!policy) return result('disabled', ['此任务未授权自动发布，历史任务不会自动补发。']);
  if (!enabled) return result('disabled', ['自动发布开关已关闭。']);
  // An older candidate may have omitted the date fragment. This suggestion
  // is recomputed by the server, never taken from the discovery timestamp.
  const suggestion = dashboard.publicationDateSuggestion;
  if (
    content.dateBasis === 'source_published' &&
    content.eventDate === null &&
    policy.sourceUrls.length === 1 &&
    content.sourceUrls.length === 1 &&
    suggestion?.evidence.length
  ) {
    content.eventDate = suggestion.date;
  }
  const missing = editorialMissing(
    content,
    dashboard.resourceOptions,
    dashboard.resourceSourceOptions,
    dashboard.missingResourceDetails,
  );
  const reasons = missing.map((name) => `待补充：${name}`);
  if (
    content.dateBasis === 'source_published' &&
    content.eventDate &&
    suggestion?.evidence.length &&
    content.eventDate !== suggestion.date
  )
    reasons.push(
      `候选日期 ${content.eventDate} 与原文发布日期 ${suggestion.date} 不一致，请人工核对。`,
    );
  const identities = new Set<string>();
  const organizations = new Set<string>();
  for (const resource of content.resources ?? []) {
    const id = resource.entity_id;
    const name = resource.type === 'person' ? null : organizationNameKey(resource.name);
    if ((id && id !== '__new__' && identities.has(id)) || (name && organizations.has(name)))
      reasons.push(`同一资源出现多个名称，请核对 ${resource.name} 的资源身份。`);
    if (id) identities.add(id);
    if (name) organizations.add(name);
  }
  if (!dashboard.configured) reasons.push('发布服务尚未就绪。');
  if (dashboard.automaticEvidenceIssue) reasons.push(dashboard.automaticEvidenceIssue);
  if (dashboard.warnings.length) reasons.push('补全或补证资料读取尚未确认，请恢复读取后再发布。');
  if (content.dateBasis !== 'source_published') reasons.push('未绑定原文发布日期规则。');
  if (policy.collection) {
    const issue = collectionPublicationDateIssue(
      policy.collection,
      content.eventDate,
      content.sourceUrls,
    );
    if (issue === 'source_date_out_of_window') {
      // An unknown date already has one specific missing-field message.
      if (content.eventDate)
        reasons.push(
          `原文发布日期 ${content.eventDate} 不在本次采集范围 ${policy.collection.windowStart.slice(0, 10)} 至 ${policy.collection.windowEnd.slice(0, 10)}（UTC）内；保留为候选，不自动发布。`,
        );
    } else if (issue) reasons.push('采集时间范围或原文来源绑定无效，不能自动发布。');
  }
  if (!content.sourceUrls.length) reasons.push('没有已授权公开且仍可核对的原始网页来源。');
  if (content.resources === undefined) reasons.push('缺少关联资源结构。');
  if (content.resources?.length && !dashboard.resourcePublicationReady)
    reasons.push('资源发布权限尚未就绪。');
  if (
    content.topics.some(
      (topic) =>
        !dashboard.topicOptions.some(
          (entry) => entry.id === topic.id && entry.title === topic.title,
        ),
    )
  )
    reasons.push('领域标签已变更，请重新选择。');
  const preview = result(reasons.length ? 'needs_attention' : 'pending', [...new Set(reasons)]);
  // Only additive proposals are possible. A conflicting identity, changed
  // source or unsupported field must not cause another paid call.
  const allowed = new Set([
    '组织',
    '人物',
    '原文发布日期',
    ...(dashboard.missingResourceDetails ?? []).map(
      ({ name, type }) => `${name} 的${type === 'person' ? '人物' : '组织'}资源资料`,
    ),
  ]);
  if (
    !dashboard.verificationStatus &&
    !dashboard.verificationBlocked &&
    policy.collection &&
    policy.sourceUrls.length === 1 &&
    missing.length &&
    missing.length === reasons.length &&
    missing.every((name) => allowed.has(name)) &&
    dashboard.resourcePublicationReady &&
    !dashboard.resourceOptions?.some((option) => option.status === 'ambiguous')
  ) {
    return { ...preview, state: { ...preview.state, canVerify: true as const } };
  }
  return preview;
}

type Run = { status: string; snapshot: { publication?: unknown }; result: unknown };
export type AutomaticPublicationResult = {
  state: 'disabled' | 'ineligible' | 'processed';
  candidates: Array<{
    index: number;
    status: 'published' | 'needs_attention' | 'skipped';
    reasons: string[];
    writeRejected?: true;
    canVerify?: true;
  }>;
};

const publicationRefusals = new Map([
  ['revision_conflict', '发布记录已更新，请重新读取。'],
  ['request_id_conflict', '本次发布与已有请求不一致，请核对发布记录。'],
  ['material_changed', '候选材料已变化，请重新读取并核对。'],
  ['online_source_unavailable', '补全后无法读取原文，请稍后复检，无需再次调用 AI。'],
  ['online_source_changed', '补全后的证据无法在同一篇原文中唯一定位，请人工核对。'],
  ['online_date_conflict', '补全后的发布日期与原文证据冲突，请人工核对。'],
  ['confirmation_required', '发布资料尚未齐全，请核对后人工确认。'],
  ['chinese_content_required', '标题和摘要须以中文为主，可保留英文专有名词；修改后再发布。'],
  ['resource_details_incomplete', '请补全关联人物或组织的资源资料。'],
  ['resource_identity_ambiguous', '存在同名资源，请核对并选择正确身份。'],
  ['resource_source_required', '请核对人物和组织对应的公开来源。'],
  ['entity_reference_invalid', '所选资源已不可用，请核对资源身份。'],
  ['topic_reference_invalid', '领域标签已变更，请重新选择。'],
  ['excluded_person', '人物不收录国家元首或政府首脑，请核对人物信息。'],
  ['automatic_publication_invalid', '自动发布条件不满足，请核对原任务。'],
  ['automatic_publication_not_authorized', '此任务未授权自动发布。'],
  ['automatic_publication_source_invalid', '公开来源与原任务授权的链接不一致。'],
  [
    'automatic_publication_date_out_of_window',
    '原文发布日期不在本次采集范围内；保留为候选，不自动发布。',
  ],
  [
    'automatic_publication_duplicate',
    '同一来源、同一发布日期的同名信号曾经发布，已阻止重复自动发布。',
  ],
]);

export function createAutomaticPublisher(deps: {
  enabled(): boolean;
  run(owner: string, runId: string): Promise<Run>;
  read(owner: string, runId: string, index: number): Promise<EditorialDashboard>;
  publish(owner: string, request: Record<string, unknown>): Promise<unknown>;
}) {
  return async (
    owner: string,
    runId: string,
    selected?: readonly number[],
  ): Promise<AutomaticPublicationResult> => {
    if (!deps.enabled()) return { state: 'disabled', candidates: [] };
    const run = await deps.run(owner, runId);
    const policy = automaticPublicationPolicy(run.snapshot.publication);
    if (run.status !== 'completed' || !policy) return { state: 'ineligible', candidates: [] };
    const result = run.result as { classification?: unknown; candidates?: unknown } | null;
    if (
      result?.classification !== 'private' ||
      !Array.isArray(result.candidates) ||
      result.candidates.length > 5
    )
      return { state: 'ineligible', candidates: [] };
    const indexes: number[] = [];
    for (const candidate of result.candidates) {
      if (
        !candidate ||
        candidate.classification !== 'private' ||
        candidate.status !== 'needs_review' ||
        !Number.isInteger(candidate.index) ||
        candidate.index < 0 ||
        candidate.index > 4 ||
        indexes.includes(candidate.index)
      )
        return { state: 'ineligible', candidates: [] };
      indexes.push(candidate.index);
    }
    const candidates: AutomaticPublicationResult['candidates'] = [];
    for (const index of indexes) {
      if (selected && !selected.includes(index)) continue;
      // No dependency invokes a model. Each candidate has its own atomic receipt.
      const dashboard = await deps.read(owner, runId, index);
      const { state, content } = automaticPublicationPreview(dashboard, policy, deps.enabled());
      if (state.status !== 'pending') {
        candidates.push({
          index,
          status:
            state.status === 'published'
              ? 'published'
              : state.status === 'skipped'
                ? 'skipped'
                : 'needs_attention',
          reasons: state.reasons,
          ...('canVerify' in state && state.canVerify ? { canVerify: true as const } : {}),
        });
        continue;
      }
      try {
        await deps.publish(owner, {
          requestId: automaticPublicationRequestId(runId, index),
          runId,
          candidateIndex: index,
          expectedRevision: 0,
          materialHash: dashboard.materialHash,
          action: 'publish',
          content,
          consent: false,
        });
        candidates.push({ index, status: 'published', reasons: [] });
      } catch (error) {
        const code =
          error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
        // Infrastructure/uncertain commits are retried by the publication step,
        // never by re-running the paid generation step.
        const reason = publicationRefusals.get(code);
        if (!reason) throw new Error('automatic_publication_unavailable');
        candidates.push({
          index,
          status: 'needs_attention',
          reasons: [reason],
          writeRejected: true,
        });
      }
    }
    return { state: 'processed', candidates };
  };
}
