'use client';

import Link from 'next/link';
import { useId, useState } from 'react';
import { formatSourceType } from '../lib/signal-presentation';
import type { SourceDirectoryRow } from '../lib/source-directory';
import styles from './admin-source-site-row.module.css';

export function AdminSourceSiteRow({
  row,
  domainLabels,
  registryOnly = false,
}: {
  row: SourceDirectoryRow;
  domainLabels: ReadonlyMap<string, string>;
  registryOnly?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const detailId = useId();
  const sole = row.registrations.length === 1 ? row.registrations[0] : undefined;
  const identity =
    row.displayName === row.domain ? row.domain : `${row.displayName}（${row.domain}）`;
  const labels = row.domainIds.map((id) => domainLabels.get(id) ?? id);
  const date = row.latestDate ? (
    <time dateTime={row.latestDate}>{row.latestDate}</time>
  ) : (
    '暂无引用'
  );

  return (
    <>
      <tr className={styles.row}>
        <th scope="row">
          <button
            type="button"
            className={styles.toggle}
            aria-expanded={expanded}
            aria-controls={expanded ? detailId : undefined}
            aria-label={`${expanded ? '收起' : '查看'} ${identity} 的详情`}
            onClick={() => setExpanded((value) => !value)}
          >
            <span className={styles.chevron} aria-hidden="true" />
            <span className={styles.identity}>
              <span className={styles.name}>{row.displayName}</span>
              {sole && (sole.name !== row.domain || !sole.active) && (
                <span className={styles.metadata}>
                  {row.displayName !== row.domain && row.domain}
                  {row.displayName !== sole.name && <span>登记名称：{sole.name}</span>}
                  {!sole.active && <span>已停用</span>}
                </span>
              )}
              {row.registrations.length > 1 && (
                <span className={styles.metadata}>{row.registrations.length} 项登记</span>
              )}
              {row.registrations.length === 0 && <span className={styles.metadata}>未登记</span>}
            </span>
          </button>
        </th>
        {registryOnly ? (
          <>
            <td className={styles.wide}>{row.registeredHosts.join('、')}</td>
            <td className={styles.wide}>
              {[...new Set(row.registrations.map((source) => formatSourceType(source.type)))].join(
                '、',
              )}
            </td>
          </>
        ) : (
          <>
            <td className={styles.wide}>
              <ul className={styles.tags} aria-label={`${row.domain} 涉及的领域`}>
                {labels.slice(0, 2).map((label, index) => (
                  <li key={row.domainIds[index]}>{label}</li>
                ))}
                {labels.length > 2 && (
                  <li aria-label={`另有 ${labels.length - 2} 个领域，展开查看`}>
                    +{labels.length - 2}
                  </li>
                )}
              </ul>
            </td>
            <td className={styles.numeric}>{row.signalCount}</td>
            <td className={`${styles.numeric} ${styles.wide}`}>{row.urlCount}</td>
            <td className={`${styles.date} ${styles.wide}`}>{date}</td>
          </>
        )}
      </tr>
      {expanded && (
        <tr className={styles.detailRow} id={detailId}>
          <td colSpan={registryOnly ? 3 : 5}>
            <div className={styles.detail}>
              <dl className={styles.facts}>
                <div>
                  <dt>登记信源</dt>
                  <dd>
                    {row.registrations.length
                      ? row.registrations.map((registration) => (
                          <span key={registration.id}>
                            {registration.name}（{formatSourceType(registration.type)}
                            {!registration.active && ' · 已停用'}）
                          </span>
                        ))
                      : '未登记'}
                  </dd>
                </div>
                {row.registeredHosts.length > 0 && (
                  <div>
                    <dt>登记主机</dt>
                    <dd>{row.registeredHosts.join('、')}</dd>
                  </div>
                )}
                {!registryOnly && (
                  <>
                    <div className={labels.length > 2 ? undefined : styles.mobileFact}>
                      <dt>涉及领域</dt>
                      <dd>{labels.join('、')}</dd>
                    </div>
                    <div className={styles.mobileFact}>
                      <dt>不同原文数</dt>
                      <dd>{row.urlCount}</dd>
                    </div>
                    <div className={styles.mobileFact}>
                      <dt>最近信号日期</dt>
                      <dd>{date}</dd>
                    </div>
                  </>
                )}
              </dl>
              {row.references.length ? (
                <ul className={styles.references} aria-label={`${row.domain} 的引用明细`}>
                  {row.references.map((reference) => (
                    <li key={reference.id}>
                      <div className={styles.referenceHeading}>
                        <Link
                          href={`/signals/${encodeURIComponent(reference.id)}`}
                          prefetch={false}
                        >
                          {reference.title}
                        </Link>
                        <time dateTime={reference.date}>{reference.date}</time>
                      </div>
                      <div className={styles.originals}>
                        {reference.urls.map((url) => (
                          <a
                            key={url}
                            href={url}
                            target="_blank"
                            rel="noopener noreferrer"
                            title={url}
                            aria-label={`查看原文 ${url}`}
                          >
                            <span aria-hidden="true">↗ </span>
                            {url.replace(/^https?:\/\//i, '')}
                          </a>
                        ))}
                      </div>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className={styles.noReferences}>尚无公开信号引用该站点。</p>
              )}
            </div>
          </td>
        </tr>
      )}
    </>
  );
}
