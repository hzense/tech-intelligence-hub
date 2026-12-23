import 'server-only';
import {
  getPublishedTopicInsight,
  getPublishedTopicInsights,
  type PublishedTopicInsight,
} from './automation-insights';
import { createCurrentInsightValidator, currentInsight } from '../topic-insight-core';
import type { SignalEntry } from '../public-signal-reader-core';

export async function visibleTopicInsights(
  signals: SignalEntry[],
  selected?: PublishedTopicInsight[],
) {
  const rows = selected ?? (await getPublishedTopicInsights());
  if (!rows.length) return [];
  const validate = createCurrentInsightValidator(signals);
  return rows
    .flatMap((row) => {
      const result = validate(row.result);
      return result ? [{ id: row.id, result, published_at: row.published_at }] : [];
    })
    .sort(
      (a, b) =>
        b.result.generatedAt.localeCompare(a.result.generatedAt) || a.id.localeCompare(b.id),
    );
}

export async function visibleTopicInsightById(id: string, signals: SignalEntry[]) {
  const row = await getPublishedTopicInsight(id);
  if (!row) return null;
  const result = currentInsight(row.result, signals);
  return result ? { id: row.id, result, published_at: row.published_at } : null;
}
