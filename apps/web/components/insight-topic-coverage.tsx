import Link from 'next/link';
import type { SignalEntry } from '@/lib/public-signal-reader-core';
import type { TopicInsightResult } from '@/lib/topic-insight-core';
import styles from './topic-insight.module.css';

export function InsightTopicCoverage({
  result,
  evidence,
  topicTitles,
}: {
  result: TopicInsightResult;
  evidence: readonly SignalEntry[];
  topicTitles: ReadonlyMap<string, string>;
}) {
  const citedIds = new Set([
    ...result.report.sections.flatMap((section) => section.signalIds),
    ...(result.report.conclusions ?? []).flatMap((item) =>
      item.evidence.map((entry) => entry.signalId),
    ),
  ]);
  const rows = [...new Set(result.topicIds)]
    .map((id) => {
      const sample = evidence.filter((signal) => signal.topics.includes(id));
      return {
        id,
        sampleCount: sample.length,
        cited: sample.filter((signal) => citedIds.has(signal.id)),
      };
    })
    .sort((a, b) => b.sampleCount - a.sampleCount);
  const maxCount = Math.max(0, ...rows.map((row) => row.sampleCount));
  if (!maxCount) return null;

  return (
    <figure className={styles.evidenceFigure}>
      <figcaption className={styles.coverageCaption}>
        <h2>{rows.length === 1 ? '本专题的证据覆盖' : '各专题的证据覆盖'}</h2>
        <span>本次分析共纳入 {evidence.length} 条信号。展开可查看报告实际引用的信号。</span>
      </figcaption>
      <p className={styles.legend}>
        <span>
          <i className={styles.sampleKey} aria-hidden="true" />
          纳入样本
        </span>
        <span>
          <i className={styles.citedKey} aria-hidden="true" />
          报告引用
        </span>
      </p>
      {rows.map(({ id, sampleCount, cited }) => (
        <details className={styles.coverageRow} key={id}>
          <summary>
            <span>{topicTitles.get(id) ?? id}</span>
            <span className={styles.coverageTrack} aria-hidden="true">
              <i
                className={styles.sampleBar}
                style={{ width: `${(100 * sampleCount) / maxCount}%` }}
              />
              <i
                className={styles.citedBar}
                style={{ width: `${(100 * cited.length) / maxCount}%` }}
              />
            </span>
            <span className={styles.coverageCount}>
              引用 {cited.length} / 样本 {sampleCount}
            </span>
          </summary>
          {cited.length ? (
            <ul className={styles.coverageSources}>
              {cited.map((signal) => (
                <li key={signal.id}>
                  <Link href={`/signals/${encodeURIComponent(signal.id)}`} prefetch={false}>
                    {signal.title}
                  </Link>
                </li>
              ))}
            </ul>
          ) : (
            <p className={styles.figureNote}>本报告未引用该专题的信号。</p>
          )}
        </details>
      ))}
    </figure>
  );
}
