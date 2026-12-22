import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { PublicationRecheck } from '@/components/publication-recheck';
import controls from '@/components/admin-controls.module.css';
import table from '@/components/admin-task-table.module.css';
import generation from '@/components/admin-signal-generation.module.css';
import { requireAdminSession } from '@/lib/server/admin-auth';
import { editorialPool } from '@/lib/server/editorial-database';
import { generationHistoryPool } from '@/lib/server/generation-database';
import { readUnpublishedCandidates, unpublishedPageSize } from '@/lib/signal-generation-stats';

export const metadata: Metadata = {
  title: '未发布候选信号',
  robots: { index: false, follow: false },
};
export const dynamic = 'force-dynamic';

const path = '/admin/signal-generation/unpublished';

export default async function UnpublishedCandidatesPage({
  searchParams,
}: {
  searchParams: Promise<{ page?: string | string[]; view?: string | string[] }>;
}) {
  const session = await requireAdminSession();
  const { page: rawPage, view } = await searchParams;
  const expired = view === 'expired';
  const pageHref = (number: number) => {
    const params = new URLSearchParams();
    if (expired) params.set('view', 'expired');
    if (number > 1) params.set('page', String(number));
    return params.size ? path + '?' + params : path;
  };
  const page = typeof rawPage === 'string' && /^[1-9]\d{0,7}$/.test(rawPage) ? Number(rawPage) : 1;
  const result = await readUnpublishedCandidates(
    session.user.id,
    generationHistoryPool,
    editorialPool,
    page,
    expired ? 'expired' : 'pending',
  ).catch(() => null);
  const count = expired ? result?.expired : result?.total;
  const pages = Math.max(1, Math.ceil((count ?? 0) / unpublishedPageSize));
  if (result && page > pages) redirect(pageHref(pages));
  const offset = (page - 1) * unpublishedPageSize;
  return (
    <main className="section-shell">
      <Link
        className={controls.button}
        href="/admin/signal-generation#generation-tasks"
        prefetch={false}
      >
        返回生成任务
      </Link>
      <h1>未发布候选信号</h1>
      <nav className={controls.group} aria-label="候选状态">
        <Link
          className={generation.queueLink}
          prefetch={false}
          aria-current={!expired ? 'page' : undefined}
          href={path}
        >
          待发布{' '}
          <span className={generation.queueCount}>{result ? `${result.total} 条` : '待核对'}</span>
        </Link>
        <Link
          className={generation.queueLink}
          prefetch={false}
          aria-current={expired ? 'page' : undefined}
          href={path + '?view=expired'}
        >
          已过期{' '}
          <span className={generation.queueCount}>
            {result ? `${result.expired} 条` : '待核对'}
          </span>
        </Link>
      </nav>
      {expired && (
        <p>
          原文发布日期超出原任务的采集范围（按 UTC
          日期，含首尾两天）。这里保留原候选以便人工核对，不参加批量发布。
        </p>
      )}
      {result && !expired && <PublicationRecheck key={page} candidates={result.candidates} />}
      {!result ? (
        <p role="alert">暂时无法核对发布状态，请刷新重试。</p>
      ) : result.candidates.length > 0 ? (
        <div
          className={table.scroll}
          role="region"
          aria-label={expired ? '已过期候选表格' : '未发布候选表格'}
          tabIndex={0}
        >
          <table className={table.table}>
            <caption>
              第 {offset + 1}–{offset + result.candidates.length} 条，按生成完成时间从新到旧排列
              {expired ? '' : '（含草稿）'}。
            </caption>
            <thead>
              <tr>
                <th scope="col">信号标题</th>
                {expired ? (
                  <>
                    <th scope="col">原文发布日期</th>
                    <th scope="col">采集范围（UTC）</th>
                  </>
                ) : (
                  <th scope="col">发布状态</th>
                )}
                <th scope="col">操作</th>
              </tr>
            </thead>
            <tbody>
              {result.candidates.map((candidate) => {
                const title = candidate.title || `候选 ${candidate.index + 1}`;
                const action = expired ? '查看原候选' : '处理未发布信号';
                return (
                  <tr key={`${candidate.runId}/${candidate.index}`}>
                    <th scope="row">{title}</th>
                    {expired ? (
                      <>
                        <td>{candidate.expiry?.date}</td>
                        <td>
                          {candidate.expiry?.start} 至 {candidate.expiry?.end}
                        </td>
                      </>
                    ) : (
                      <td>{candidate.status === 'draft' ? '草稿 · 未发布' : '未发布'}</td>
                    )}
                    <td>
                      <Link
                        className={controls.button}
                        prefetch={false}
                        href={`/admin/signal-review/${candidate.runId}/${candidate.index}`}
                        aria-label={`${action}：${title}`}
                      >
                        {action}
                      </Link>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <p>{expired ? '当前没有已过期的候选信号。' : '当前没有待发布的候选信号。'}</p>
      )}
      {result && pages > 1 && (
        <nav className={controls.group} aria-label="未发布候选分页">
          {page > 1 && (
            <Link className={controls.button} prefetch={false} href={pageHref(page - 1)}>
              上一页
            </Link>
          )}
          <span>
            第 {page} / {pages} 页
          </span>
          {page < pages && (
            <Link className={controls.button} prefetch={false} href={pageHref(page + 1)}>
              下一页
            </Link>
          )}
        </nav>
      )}
    </main>
  );
}
