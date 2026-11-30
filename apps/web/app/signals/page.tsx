import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { decodeSignalCursor } from '@/lib/public-list-pagination';
import { SiteShell } from '@/components/site-shell';
import { PublicSignalCards } from '@/components/public-signal-cards';
import { getPublicSignalPage } from '@/lib/public-list-runtime';
import styles from '@/components/public-signal-cards.module.css';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = {
  title: '信号',
  description: '按信号日期浏览所有可公开读取的科技信号。',
  alternates: { canonical: '/signals' },
};

export default async function SignalsPage({
  searchParams,
}: {
  searchParams: Promise<{ cursor?: string | string[] }>;
}) {
  const { cursor } = await searchParams;
  let anchor;
  try {
    anchor = decodeSignalCursor(cursor);
  } catch {
    notFound();
  }
  const { entries, nextCursor } = await getPublicSignalPage(anchor);

  return (
    <SiteShell>
      <main className={`page-main section-shell ${styles.page}`}>
        <section className={styles.hero}>
          <p className="kicker">HZENSE SIGNALS</p>
          <h1>每一个变化，都有迹可循。</h1>
          <p>
            所有可公开读取的信号按日期倒序排列，新生成信号使用原文发布日期。点击标题或详情链接，查看完整判断、相关人物组织与公开来源。
          </p>
        </section>
        <section aria-label="信号列表">
          <div className={styles.listHeader}>
            <div>
              <span className={styles.eyebrow}>SIGNAL STREAM</span>
              <h2>全部信号</h2>
            </div>
            <p>本页 {entries.length} 条 · 最新日期在前</p>
          </div>
          {entries.length ? (
            <PublicSignalCards signals={entries} />
          ) : (
            <p className={styles.empty}>
              {anchor ? '此页已无更多公开信号。' : '暂无可公开读取的信号。'}
            </p>
          )}
          {(anchor || nextCursor) && (
            <nav className="public-list-pages" aria-label="信号翻页">
              {anchor && (
                <Link prefetch={false} href="/signals">
                  返回最新信号
                </Link>
              )}
              {nextCursor && (
                <Link
                  prefetch={false}
                  href={{ pathname: '/signals', query: { cursor: nextCursor } }}
                >
                  下一页 →
                </Link>
              )}
            </nav>
          )}
        </section>
      </main>
    </SiteShell>
  );
}
