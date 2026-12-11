import Link from 'next/link';
import type { InsightReport, TopicInsightResult } from '@/lib/topic-insight-core';
import type { SignalEntry } from '@/lib/public-signal-reader-core';
import { InsightConclusions } from './insight-conclusions';
import { InsightEvidenceTimeline } from './insight-evidence-timeline';
import { InsightTopicCoverage } from './insight-topic-coverage';
import styles from './topic-insight.module.css';

function legacyFindings(sections: InsightReport['sections']) {
  return sections.flatMap(({ heading, body }, index) => {
    const marked = heading.match(
      /^(?:(?:核心|主要|关键|总体|综合|最终)\s*)?(?:判断|结论|研判)\s*(?:[：:]\s*(.+))?$/u,
    );
    if (!marked) return [];
    const claim =
      marked[1]?.trim() ||
      body
        .split(/\n+/)
        .find((line) => /^(?:判断|结论|推断|研判)[：:]/u.test(line.trim()))
        ?.trim();
    return claim ? [{ claim, index }] : [];
  });
}

// Keep the author's sequence intact when an older section mixes labelled and unlabelled prose.
function labelledArgument(paragraphs: string[]) {
  const facts: string[] = [];
  const interpretations: { label: string; text: string }[] = [];
  for (const paragraph of paragraphs) {
    const match = /^(事实|推断|预测)[：:]\s*(.+)$/su.exec(paragraph.trim());
    if (!match?.[1] || !match[2] || (match[1] === '事实' && interpretations.length)) return;
    if (match[1] === '事实') facts.push(match[2]);
    else interpretations.push({ label: match[1], text: match[2] });
  }
  if (facts.length && interpretations.length) return { facts, interpretations };
}

function SectionAnalysis({
  section,
  index,
  signalTitles,
}: {
  section: InsightReport['sections'][number];
  index: number;
  signalTitles: ReadonlyMap<string, string>;
}) {
  const citedIds = new Set(section.signalIds);
  // Only ids in this section's validated references become inline citations.
  const parts = (paragraph: string) =>
    paragraph.split(/([a-zA-Z0-9_-]+)/u).map((part, i) => {
      if (!citedIds.has(part)) return part;
      const number = section.signalIds.indexOf(part) + 1;
      return (
        <Link
          key={i}
          href={`/signals/${encodeURIComponent(part)}`}
          prefetch={false}
          aria-label={`本节证据 ${number} · ${signalTitles.get(part) ?? part}`}
          className={styles.inlineCitation}
        >
          [{number}]
        </Link>
      );
    });

  const paragraphs = section.body.split(/\n{2,}|\n(?=(?:事实|推断|预测)[：:])/u);
  const argument = labelledArgument(paragraphs);
  const references = (
    <ol>
      {section.signalIds.map((id) => (
        <li key={id}>
          <Link href={`/signals/${encodeURIComponent(id)}`} prefetch={false}>
            {signalTitles.get(id) ?? id}
          </Link>
        </li>
      ))}
    </ol>
  );
  return (
    <section
      className={argument ? styles.argumentSection : styles.section}
      id={`analysis-${index + 1}`}
    >
      <div className={styles.sectionHeading}>
        <h2>{section.heading}</h2>
      </div>
      {argument ? (
        <div className={styles.findingGrid} role="group" aria-label="事实与分析">
          <div className={styles.facts}>
            <h3>事实</h3>
            {argument.facts.map((fact, i) => (
              <p key={i}>{parts(fact)}</p>
            ))}
          </div>
          <dl className={styles.interpretation}>
            {argument.interpretations.map(({ label, text }, i) => (
              <div key={i}>
                <dt>{label}</dt>
                <dd>{parts(text)}</dd>
              </div>
            ))}
          </dl>
        </div>
      ) : (
        <div className={styles.sectionBody}>
          {paragraphs.map((paragraph, i) => (
            <p key={i}>{parts(paragraph)}</p>
          ))}
        </div>
      )}
      {argument ? (
        <details className={styles.argumentRefs}>
          <summary>本节证据 · {section.signalIds.length} 条</summary>
          {references}
        </details>
      ) : (
        <div className={styles.sectionEvidence}>
          <strong>本节证据</strong>
          {references}
        </div>
      )}
    </section>
  );
}

export function TopicInsightReport({
  result,
  signals,
  topicTitles,
}: {
  result: TopicInsightResult;
  signals: SignalEntry[];
  topicTitles: ReadonlyMap<string, string>;
}) {
  const signalsById = new Map(signals.map((signal) => [signal.id, signal]));
  const evidence = result.inputs.flatMap((input) => {
    const signal = signalsById.get(input.id);
    return signal ? [signal] : [];
  });
  const signalTitles = new Map(evidence.map((signal) => [signal.id, signal.title]));
  const previous = result.report.conclusions ? [] : legacyFindings(result.report.sections);
  return (
    <article className={styles.report} aria-label="专题分析正文">
      {result.report.conclusions && (
        <InsightConclusions conclusions={result.report.conclusions} signalTitles={signalTitles} />
      )}
      {previous.length > 0 && (
        <section className={styles.conclusions} aria-label="核心结论">
          <h2>核心结论</h2>
          {previous.map(({ claim, index }) => (
            <div className={styles.finding} key={index}>
              <h3>{claim}</h3>
              <a className={styles.jump} href={`#analysis-${index + 1}`}>
                阅读这项判断的论证与证据 ↓
              </a>
            </div>
          ))}
        </section>
      )}
      <div className={styles.lead}>
        {result.selectionReason && (
          <>
            <p className={styles.eyebrow}>本期选题理由</p>
            <p>{result.selectionReason}</p>
          </>
        )}
        <p className={styles.eyebrow}>报告摘要</p>
        <p className={styles.summary}>{result.report.summary}</p>
      </div>

      <InsightTopicCoverage result={result} evidence={evidence} topicTitles={topicTitles} />
      {result.report.sections.map((section, index) => (
        <SectionAnalysis key={index} section={section} index={index} signalTitles={signalTitles} />
      ))}
      <InsightEvidenceTimeline
        signals={evidence}
        {...(result.selectionReason && {
          windowStart: result.windowStart,
          windowEnd: result.windowEnd,
        })}
        rangeLabel={`分析窗口 ${result.windowStart.slice(0, 10)}—${result.windowEnd.slice(0, 10)}（UTC）`}
      />
      <section className={styles.uncertainties}>
        <h2>不确定性与反面解释</h2>
        <ul>
          {result.report.uncertainties.map((text, index) => (
            <li key={index}>{text}</li>
          ))}
        </ul>
      </section>
      <p className={styles.note}>本报告由 AI 基于公开信号生成，经管理员确认发布。</p>
    </article>
  );
}
