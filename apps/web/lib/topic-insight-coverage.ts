import type { TopicInsightHistoryEntry } from '../../../packages/database/src/automation-store.mjs';
import type { createInsightSnapshot } from './topic-insight-core.ts';

/** Recheck the entire report against public signals, including those outside the new window. */
export function activeInsightHistory(
  history: readonly TopicInsightHistoryEntry[],
  snapshot: ReturnType<typeof createInsightSnapshot>,
) {
  return history.filter(
    ({ inputs }) =>
      inputs.length >= 2 &&
      inputs.length <= 100 &&
      inputs.every(snapshot.match) &&
      new Set(inputs.map((input) => input.id)).size === inputs.length,
  );
}

/** Match the frozen evidence, not the model, title, time slot or order of signals. */
export function insightCoverage(
  history: readonly TopicInsightHistoryEntry[],
  topicIds: readonly string[],
  signalIds: readonly string[],
) {
  const current = new Set(signalIds);
  const covered = new Set<string>();
  let latestPublished: { title: string; citedSignalIds: string[] } | undefined;
  for (const previous of history) {
    // Older reports could cover several topics. Do not assign their entire
    // evidence pool to each individual topic.
    if (
      previous.topicIds.length !== topicIds.length ||
      !topicIds.every((id) => previous.topicIds.includes(id))
    )
      continue;
    for (const { id } of previous.inputs) if (current.has(id)) covered.add(id);
    // Private runs also prevent redundant charges, but only public titles
    // and citations in this window may be included in the model's context.
    if (!latestPublished && previous.publishedTitle)
      latestPublished = {
        title: previous.publishedTitle.slice(0, 200),
        citedSignalIds: previous.citedSignalIds.filter((id) => current.has(id)),
      };
  }
  if (covered.size === current.size) return null;
  return {
    ...(covered.size > 0 && { newSignalIds: signalIds.filter((id) => !covered.has(id)) }),
    ...(latestPublished && { latestPublished }),
  };
}
