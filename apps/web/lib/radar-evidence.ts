import reviewedEvents from '../../../data/radar/event-associations.json' with { type: 'json' };
import type { RadarSignalIndexEntry } from './signal-radar-model.ts';
import { specificEventHeadline } from './event-headline.ts';
import { sourceArticle } from './public-source-article.ts';

export interface RadarReportSource {
  domain: string;
  url: string;
}

export interface RadarEventInput {
  id: string;
  title: string;
  summary: string;
  occurred_at: string;
  topics: readonly string[];
  public_organizations?: readonly { name: string }[];
  public_sources?: readonly { url: string }[];
  source_url: string;
}

const normalized = (value: string) =>
  value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();

function radarEventKeys(entry: RadarEventInput, timestamp: number) {
  const at = new Date(timestamp).toISOString();
  const copy = JSON.stringify(['copy', at, normalized(entry.title), normalized(entry.summary)]);
  const parties = [
    ...new Set(
      (entry.public_organizations ?? []).map((org) => normalized(org.name)).filter(Boolean),
    ),
  ].sort();
  if (!parties.length) return { copy, withParties: null };
  const headline = specificEventHeadline(entry.title, at.slice(0, 10));
  return {
    copy,
    withParties: JSON.stringify(['parties', parties, headline ?? copy]),
  };
}

function radarReportSources(entries: readonly RadarEventInput[]): RadarReportSource[] {
  const reports = new Map<string, RadarReportSource>();
  for (const entry of entries) {
    for (const { url } of entry.public_sources ?? [{ url: entry.source_url }]) {
      const article = sourceArticle(url);
      if (article) reports.set(article.url, { domain: article.domain, url: article.url });
    }
  }
  return [...reports.values()];
}

export function radarEvidenceCounts(
  signals: Iterable<Pick<RadarSignalIndexEntry, 'reportSources'>>,
) {
  const urls = new Set<string>();
  const domains = new Set<string>();
  for (const signal of signals) {
    for (const report of signal.reportSources ?? []) {
      urls.add(report.url);
      domains.add(report.domain);
    }
  }
  return { reportCount: urls.size, sourceCount: domains.size };
}

/** Resolve versions before grouping so a superseded or withdrawn source never becomes evidence. */
export function groupRadarEvents<T extends RadarEventInput>(
  entries: readonly T[],
  asOf: number,
  priority: (row: T) => number,
  version: (row: T) => number,
  associations: Readonly<Record<string, string>> = reviewedEvents,
) {
  const compareId = (left: T, right: T) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
  const byId = new Map<string, T>();
  for (const row of entries) {
    const old = byId.get(row.id);
    if (
      !old ||
      version(row) > version(old) ||
      (version(row) === version(old) && priority(row) > priority(old))
    )
      byId.set(row.id, row);
  }
  const exclusions = {
    invalidDates: 0,
    futureDates: 0,
    duplicateCount: entries.length - byId.size,
  };
  const groups = new Map<string, T[]>();
  const preferred = [...byId.values()].sort(
    (a, b) => priority(b) - priority(a) || version(b) - version(a) || compareId(a, b),
  );
  const keyed: { row: T; copy: string; group: string | null }[] = [];
  // Check *all* eligible identities before attaching a sparse archive copy. An absent
  // organization can never bridge conflicting organizations or an editor's split.
  const groupsByCopy = new Map<string, string | null>();
  for (const row of preferred) {
    const at = Date.parse(row.occurred_at);
    if (!Number.isFinite(at)) {
      exclusions.invalidDates++;
      continue;
    }
    if (at >= asOf) {
      exclusions.futureDates++;
      continue;
    }
    const { copy, withParties } = radarEventKeys(row, at);
    const reviewed = Object.hasOwn(associations, row.id);
    const group = reviewed ? JSON.stringify(['reviewed', associations[row.id]]) : withParties;
    keyed.push({ row, copy, group });
    if (reviewed) {
      groupsByCopy.set(copy, null);
    } else if (withParties) {
      const previous = groupsByCopy.get(copy);
      groupsByCopy.set(
        copy,
        previous === undefined || previous === withParties ? withParties : null,
      );
    }
  }
  for (const { row, copy, group } of keyed) {
    const key = group ?? groupsByCopy.get(copy) ?? copy;
    const members = groups.get(key);
    if (members) {
      members.push(row);
      exclusions.duplicateCount++;
    } else groups.set(key, [row]);
  }
  const events = [...groups.values()]
    .map((members) => ({
      representative: members[0]!,
      members,
      topicIds: [...new Set(members.flatMap((row) => row.topics))],
      reportSources: radarReportSources(members),
    }))
    .sort(
      (a, b) =>
        Date.parse(b.representative.occurred_at) - Date.parse(a.representative.occurred_at) ||
        compareId(a.representative, b.representative),
    );
  return { events, exclusions };
}
