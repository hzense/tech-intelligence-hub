import type { AutomaticPublicationResult } from './automatic-publication';
import type { UnpublishedCandidate } from './signal-generation-stats';

export type RecheckRow = Pick<UnpublishedCandidate, 'runId' | 'index' | 'title'> & {
  state: 'published' | 'held' | 'unknown';
  reason: string;
  canVerify?: true;
};

/** Keep the original page frozen across writes so pagination can never add unseen candidates. */
export async function publishPage(
  page: readonly UnpublishedCandidate[],
  post: (runId: string, indexes: number[]) => Promise<AutomaticPublicationResult>,
  progress: (rows: RecheckRow[]) => void,
) {
  const groups = new Map<string, UnpublishedCandidate[]>();
  for (const candidate of page) {
    if (candidate.status !== 'unpublished') continue;
    const group = groups.get(candidate.runId) ?? [];
    if (!group.some((row) => row.index === candidate.index)) group.push(candidate);
    groups.set(candidate.runId, group);
  }
  const rows: RecheckRow[] = [];
  for (const [runId, group] of groups) {
    let result: AutomaticPublicationResult | undefined;
    try {
      result = await post(
        runId,
        group.map((row) => row.index),
      );
    } catch {
      // Uncertain writes are not retried automatically by the browser.
    }
    for (const { title, index } of group) {
      const item =
        result?.state === 'processed' && Array.isArray(result.candidates)
          ? result.candidates.find((entry) => entry.index === index)
          : undefined;
      const row = { runId, index, title };
      if (item?.status === 'published') rows.push({ ...row, state: 'published', reason: '已发布' });
      else if (result?.state === 'disabled' || result?.state === 'ineligible')
        rows.push({
          ...row,
          state: 'held',
          reason:
            result.state === 'disabled' ? '自动发布未开启' : '原任务未授权或不符合自动发布条件',
        });
      else if (item?.status === 'skipped' || item?.status === 'needs_attention')
        rows.push({
          ...row,
          state: 'held',
          reason: item.reasons.join(' ') || '请核对发布记录',
          ...(item.status === 'needs_attention' && item.canVerify === true
            ? { canVerify: true as const }
            : {}),
        });
      else rows.push({ ...row, state: 'unknown', reason: '结果未确认，请核对已保存的状态。' });
    }
    progress([...rows]);
  }
  return rows;
}
