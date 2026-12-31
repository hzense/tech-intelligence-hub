import { validateImportManifest } from '../../../packages/ingestion/src/import-manifest.mjs';
import type { AutomationConfig } from '../../../packages/database/src/automation-contract.mjs';
import { specificEventHeadline } from './event-headline.ts';
import { normalizeHost, siteDomain } from './public-source-article.ts';
import { discoverySearchLimit, readDiscoveryDiagnostics } from './source-discovery-diagnostics.ts';
import {
  decodeDiscoveryOutput,
  discoveryAlternativeLimit,
  discoveryArticleLimit,
} from './source-discovery-output.ts';
import type {
  DiscoveryRejectionReason,
  DiscoveryValidation,
} from './source-discovery-rejections.ts';
import {
  validateDiscoverySource,
  validateDiscoveryAlternatives,
  type DiscoverySource,
  type DiscoveryAlternativeValidation,
} from './source-discovery-validation.ts';

export { discoverySearchLimit } from './source-discovery-diagnostics.ts';
export const discoveryOutputTokens = 4096;
export interface DiscoveryArticle extends DiscoverySource {
  alternatives?: DiscoverySource[];
  additionalReports?: DiscoverySource[];
}
export type DiscoveryKnownEvent = Pick<DiscoverySource, 'title' | 'publishedAt'> & {
  organizations?: readonly string[];
};
export interface DiscoveryResult {
  articles: DiscoveryArticle[];
  searchRequests: number | null;
  searchEvidence: 'search_count' | 'provider_url_citations';
  rejected: number;
  duplicates: number;
  groupedReportCount?: number;
  windowStart: string;
  windowEnd: string;
  validation: DiscoveryValidation;
  alternativeValidation?: DiscoveryAlternativeValidation;
}
/** Empty user filters mean the site's complete taxonomy scope, not an unbounded news feed. */
export function discoveryTopics(
  selectedIds: string[],
  catalog: readonly { id: string; name: string; parentId: string | null }[],
) {
  const selected = selectedIds.length
    ? selectedIds.map((id) => {
        const topic = catalog.find((entry) => entry.id === id);
        if (!topic) throw new Error('discovery_topic_invalid');
        return topic;
      })
    : catalog.filter((entry) => entry.parentId === null);
  if (!selected.length) throw new Error('discovery_topic_invalid');
  return selected.map(({ id, name }) => ({ id, name }));
}
export function discoveryUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2048) return null;
  const parsed = validateImportManifest(
    { urlLines: value },
    {
      capabilities: { urlFetch: true, parsers: ['html', 'text', 'pdf'] },
    },
  );
  if (!parsed.valid || parsed.urls.length !== 1 || !parsed.urls[0]?.canonicalUrl) return null;
  const url = new URL(parsed.urls[0]!.canonicalUrl);
  for (const key of [...url.searchParams.keys()])
    if (/^(utm_.+|fbclid|gclid)$/i.test(key)) url.searchParams.delete(key);
  url.hash = '';
  return url.href;
}
export function discoveryWindow(config: AutomationConfig, now: string | Date) {
  if (!config.discovery) throw new Error('invalid_discovery_configuration');
  const end = new Date(now);
  if (!Number.isFinite(end.getTime())) throw new Error('invalid_discovery_configuration');
  return {
    windowStart: new Date(end.getTime() - config.discovery.lookbackDays * 86400000).toISOString(),
    windowEnd: end.toISOString(),
  };
}
// A publisher may deny access across all its subdomains. Use the existing
// retry slots for distinct sites first, without dropping other cited reports.
function prioritizeFallbacks(primary: DiscoverySource, reports: DiscoverySource[]) {
  if (reports.length < 2) return reports;
  const site = (source: DiscoverySource) => {
    const host = normalizeHost(new URL(source.url).hostname);
    return siteDomain(host) ?? host;
  };
  const seen = new Set([site(primary)]);
  const independent: DiscoverySource[] = [];
  const repeated: DiscoverySource[] = [];
  for (const report of reports) {
    const key = site(report);
    if (seen.has(key)) repeated.push(report);
    else {
      seen.add(key);
      independent.push(report);
    }
  }
  return [...independent, ...repeated];
}

/** Search annotations are discovery evidence, never original text for Signal extraction. */
export function parseDiscoveryResponse(
  body: unknown,
  config: AutomationConfig,
  window: { windowStart: string; windowEnd: string },
  knownUrls: string[],
  knownEvents: readonly DiscoveryKnownEvent[] = [],
  searchLimit = discoverySearchLimit,
): DiscoveryResult {
  if (!config.discovery || !body || typeof body !== 'object' || Array.isArray(body))
    throw new Error('discovery_invalid_output');
  if (!Number.isSafeInteger(config.discovery.maxSources) || config.discovery.maxSources < 1)
    throw new Error('invalid_discovery_configuration');
  const diagnostics = readDiscoveryDiagnostics(body, searchLimit);
  // An explicit provider error or truncated response must not be misreported as no search.
  if (diagnostics.providerError) throw new Error('discovery_provider_error');
  if (diagnostics.finishReason === 'length') throw new Error('discovery_output_truncated');
  const envelope = body as {
    choices?: {
      finish_reason?: string;
      message?: { content?: unknown; annotations?: unknown[] };
    }[];
  };
  const choice = envelope.choices?.[0];
  if (
    !Array.isArray(envelope.choices) ||
    envelope.choices.length !== 1 ||
    choice?.finish_reason !== 'stop' ||
    typeof choice.message?.content !== 'string'
  )
    throw new Error('discovery_invalid_output');
  const output = decodeDiscoveryOutput(choice.message.content);
  if (output.issue !== null) throw new Error('discovery_invalid_output');
  if (choice.message.annotations !== undefined && !Array.isArray(choice.message.annotations))
    throw new Error('discovery_invalid_output');
  const cited = new Set(
    (choice.message.annotations ?? []).flatMap((value) => {
      if (!value || typeof value !== 'object') return [];
      const annotation = value as { type?: string; url_citation?: { url?: unknown } };
      const url =
        annotation.type === 'url_citation' ? discoveryUrl(annotation.url_citation?.url) : null;
      return url ? [url] : [];
    }),
  );
  // A missing usage counter is not a zero-search receipt. Only provider-owned
  // citations with safe URLs can substitute for that absent counter; body URLs
  // or an annotation count alone cannot. Explicit contradictory receipts still fail.
  const searchEvidence =
    diagnostics.searchCountStatus === 'confirmed'
      ? 'search_count'
      : diagnostics.searchCountStatus === 'missing' && cited.size > 0
        ? 'provider_url_citations'
        : null;
  if (searchEvidence === null) throw new Error('discovery_search_unconfirmed');
  const seen = new Set(knownUrls.map(discoveryUrl).filter((url): url is string => url !== null));
  const primaryUrls = new Set(
    output.articles.flatMap((row) => {
      const url =
        row && typeof row === 'object' && !Array.isArray(row)
          ? discoveryUrl((row as Record<string, unknown>).url)
          : null;
      return url ? [url] : [];
    }),
  );
  const sources: { index: number; source: DiscoverySource; entry: Record<string, unknown> }[] = [];
  const context = { ...window, cited, normalizeUrl: discoveryUrl };
  const validation: DiscoveryValidation = {
    version: 1,
    returnedCount: output.articles.length,
    validCitationCount: cited.size,
    rejections: [],
    reasonCounts: {},
  };
  const reject = (index: number, reasons: DiscoveryRejectionReason[]) => {
    validation.rejections.push({ index, reasons });
    for (const reason of reasons)
      validation.reasonCounts[reason] = (validation.reasonCounts[reason] ?? 0) + 1;
  };
  const organizations = new Set(
    knownEvents.flatMap((row) =>
      (row.organizations ?? [])
        .map((name) => name.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase())
        .filter(Boolean),
    ),
  );
  const headlineKey = (row: Pick<DiscoverySource, 'title' | 'publishedAt'>) =>
    specificEventHeadline(row.title, row.publishedAt, organizations);
  const knownHeadlines = new Set(
    knownEvents
      .filter(
        (row) =>
          row.publishedAt >= window.windowStart.slice(0, 10) &&
          row.publishedAt <= window.windowEnd.slice(0, 10),
      )
      .map(headlineKey)
      .filter(Boolean),
  );
  const collected = new Set(seen);
  let rejected = 0,
    duplicates = 0;
  for (const [index, row] of output.articles.entries()) {
    const { source, reasons } = validateDiscoverySource(row, context, true);
    if (!source) {
      reject(index, reasons);
      rejected++;
      continue;
    }
    if (seen.has(source.url)) {
      if (collected.has(source.url)) {
        const key = headlineKey(source);
        if (key) knownHeadlines.add(key);
      }
      duplicates++;
      continue;
    }
    seen.add(source.url);
    sources.push({ index, source, entry: row as Record<string, unknown> });
  }
  const events: (typeof sources)[] = [];
  const matches = new Map<string, typeof sources>();
  let groupedReportCount = 0;
  for (const row of sources) {
    const key = headlineKey(row.source);
    if (key && knownHeadlines.has(key)) {
      duplicates++;
      continue;
    }
    const existing = key ? matches.get(key) : undefined;
    if (existing) {
      existing.push(row);
      groupedReportCount++;
      continue;
    }
    const reports = [row];
    events.push(reports);
    if (key) matches.set(key, reports);
  }
  const selected = events.slice(0, Math.min(discoveryArticleLimit, config.discovery.maxSources));
  if (events.length > selected.length) {
    validation.selectedCount = selected.length;
    validation.deferredCount = events.length - selected.length;
  }
  const alternativeValidation: DiscoveryAlternativeValidation = {
    version: 1,
    returnedCount: 0,
    acceptedCount: 0,
    rejections: [],
  };
  const hasAlternatives = selected.some((event) =>
    event.some(({ entry }) => Object.hasOwn(entry, 'alternatives')),
  );
  const articles: DiscoveryArticle[] = selected.map((event) => {
    const primary = event[0]!;
    const supplied = event.some(({ entry }) => Object.hasOwn(entry, 'alternatives'));
    const alternatives = event.flatMap(({ entry, index }) =>
      Object.hasOwn(entry, 'alternatives')
        ? validateDiscoveryAlternatives(
            entry.alternatives,
            index,
            context,
            seen,
            primaryUrls,
            alternativeValidation,
          )
        : [],
    );
    // Every report has passed citation, date and URL checks. Keep all original
    // links in the receipt; the existing retry budget still permits two.
    const linked = prioritizeFallbacks(primary.source, [
      ...alternatives,
      ...event.slice(1).map((row) => row.source),
    ]);
    return {
      ...primary.source,
      ...(supplied || linked.length
        ? { alternatives: linked.slice(0, discoveryAlternativeLimit) }
        : {}),
      ...(linked.length > discoveryAlternativeLimit
        ? { additionalReports: linked.slice(discoveryAlternativeLimit) }
        : {}),
    };
  });
  return {
    articles,
    searchRequests: diagnostics.searchRequests,
    searchEvidence,
    rejected,
    duplicates,
    ...(groupedReportCount ? { groupedReportCount } : {}),
    validation,
    ...(hasAlternatives ? { alternativeValidation } : {}),
    ...window,
  };
}
