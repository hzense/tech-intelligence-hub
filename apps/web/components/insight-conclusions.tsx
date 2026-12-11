import Link from 'next/link';
import type { InsightConclusion } from '@/lib/topic-insight-core';
import styles from './topic-insight.module.css';

function excerptsBySignal(evidence: InsightConclusion['evidence']) {
  const groups = new Map<string, Set<string>>();
  for (const { signalId, fact } of evidence) {
    const excerpts = groups.get(signalId);
    if (excerpts) excerpts.add(fact);
    else groups.set(signalId, new Set([fact]));
  }
  return groups;
}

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
                {Array.from(excerptsBySignal(item.evidence), ([signalId, excerpts], i) => (
                  <li key={signalId}>
                    {Array.from(excerpts, (fact) => (
                      <blockquote key={fact}>{fact}</blockquote>
                    ))}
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
