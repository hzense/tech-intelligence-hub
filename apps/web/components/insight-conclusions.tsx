import Link from 'next/link';
import type { InsightConclusion } from '@/lib/topic-insight-core';
import styles from './topic-insight.module.css';

export function InsightConclusions({
  conclusions,
  signalTitles,
}: {
  conclusions: readonly InsightConclusion[];
  signalTitles?: ReadonlyMap<string, string>;
}) {
  if (!conclusions.length) return null;
  return (
    <section className={styles.conclusions} aria-label="核心结论">
      <h2>核心结论</h2>
      {conclusions.map((item, index) => (
        <article className={styles.finding} key={index}>
          <h3>{item.claim}</h3>
          <div className={styles.findingGrid}>
            <div className={styles.facts}>
              <h4>证据摘录</h4>
              <ol>
                {item.evidence.map(({ signalId, fact }, i) => (
                  <li key={signalId}>
                    <blockquote>{fact}</blockquote>
                    <Link href={`/signals/${encodeURIComponent(signalId)}`} prefetch={false}>
                      {signalTitles?.get(signalId) ?? `查看信号 ${i + 1}`}
                    </Link>
                  </li>
                ))}
              </ol>
            </div>
            <dl className={styles.interpretation}>
              <dt>影响</dt>
              <dd>{item.implication}</dd>
              <dt>判断的局限</dt>
              <dd>{item.limitation}</dd>
              <dt>如何检验</dt>
              <dd>{item.watchFor}</dd>
            </dl>
          </div>
        </article>
      ))}
    </section>
  );
}
