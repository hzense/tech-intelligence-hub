import type { Metadata } from 'next';
import Link from 'next/link';
import { ResourceCard } from '@/components/resource-cards';
import styles from '@/components/resource-directory.module.css';
import { resourcePage } from '@/lib/public-list-pagination';
import { SiteShell } from '@/components/site-shell';
import { getPublicResourceDirectory } from '@/lib/public-list-runtime';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = {
  title: '资源',
  description: '从全部公开信号发现相关组织和关键人物，并查看关联的事件与洞察。',
  alternates: { canonical: '/resources' },
};

type ResourceKind = 'organizations' | 'people';

function ResourcePageNav({
  group,
  page,
  otherPage,
  pages,
}: {
  group: ResourceKind;
  page: number;
  otherPage: number;
  pages: number;
}) {
  if (pages <= 1) return null;
  const label = group === 'organizations' ? '组织' : '人物';
  const href = (number: number) => {
    const params = new URLSearchParams();
    if (number > 1) params.set(group, String(number));
    if (otherPage > 1)
      params.set(group === 'organizations' ? 'people' : 'organizations', String(otherPage));
    return `/resources${params.size ? '?' + params.toString() : ''}#${group}`;
  };
  return (
    <nav aria-label={`${label}翻页`} className="public-list-pages">
      {page > 1 && (
        <Link prefetch={false} href={href(page - 1)}>
          ← 上一页
        </Link>
      )}
      <span aria-current="page">
        第 {page} / {pages} 页
      </span>
      {page < pages && (
        <Link prefetch={false} href={href(page + 1)}>
          下一页 →
        </Link>
      )}
    </nav>
  );
}

export default async function ResourcesPage({
  searchParams,
}: {
  searchParams: Promise<Partial<Record<ResourceKind, string | string[]>>>;
}) {
  const params = await searchParams;
  const data = await getPublicResourceDirectory();
  const topicNames = new Map(data.taxonomy.topics.map((topic) => [topic.id, topic.name]));
  // The directory is derived from the same public Signal authority as the
  // Signal page. Never create an entity page from a display-only name.
  const linked = data.entities.filter((entity) => entity.signals.length > 0);
  const organizations = resourcePage(
    linked.filter((entity) => entity.type === 'company' || entity.type === 'institution'),
    params.organizations,
  );
  const people = resourcePage(
    linked.filter((entity) => entity.type === 'person'),
    params.people,
  );
  return (
    <SiteShell>
      <main className={`page-main section-shell ${styles.directory}`}>
        <section className={styles.hero}>
          <p className="kicker">HZENSE RESOURCES</p>
          <h1>把参与者放回技术变化中。</h1>
          <p className={styles.intro}>
            组织与人物汇集在同一个资源目录。卡片来自已公开信号的实体 ID，按近 30 天关联事件数排序；
            同名不会自动合并，只有名称而未核实身份的参与者仍在信号正文中展示。
          </p>
        </section>
        <nav className={styles.jumpLinks} aria-label="跳转到资源类型">
          <Link href="#organizations">组织 · {organizations.total}</Link>
          <Link href="#people">人物 · {people.total}</Link>
        </nav>
        <section
          className={styles.section}
          id="organizations"
          aria-labelledby="organization-heading"
        >
          <div className={styles.sectionHeading}>
            <h2 id="organization-heading">相关组织</h2>
            <p>简介说明组织背景与业务；关联议题和活跃度单独来自本站公开信号。</p>
          </div>
          {organizations.total ? (
            <div className={styles.grid}>
              {organizations.entries.map((entity) => (
                <ResourceCard key={entity.id} entity={entity} topicNames={topicNames} />
              ))}
            </div>
          ) : (
            <p className={styles.empty}>暂无关联公开信号的已登记组织。</p>
          )}
          <ResourcePageNav
            group="organizations"
            page={organizations.number}
            pages={organizations.pages}
            otherPage={people.number}
          />
        </section>
        <section className={styles.section} id="people" aria-labelledby="people-heading">
          <div className={styles.sectionHeading}>
            <h2 id="people-heading">关键人物</h2>
            <p>简介说明人物身份与经历；头像缺少可靠来源时显示姓名缩写。</p>
          </div>
          {people.total ? (
            <div className={styles.grid}>
              {people.entries.map((entity) => (
                <ResourceCard key={entity.id} entity={entity} topicNames={topicNames} />
              ))}
            </div>
          ) : (
            <p className={styles.empty}>暂无关联公开信号的已登记人物。</p>
          )}
          <ResourcePageNav
            group="people"
            page={people.number}
            pages={people.pages}
            otherPage={organizations.number}
          />
        </section>
        <p className={styles.note}>
          活跃度按信号日期统计，截至 {new Date().toISOString().slice(0, 10)}
          （UTC）。资源图像只使用与实体 ID
          对应、来源和授权可核对的公开素材；其余为占位，不用搜索图片推测身份。
        </p>
      </main>
    </SiteShell>
  );
}
