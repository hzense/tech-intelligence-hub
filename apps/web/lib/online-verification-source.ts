import htmlParser from 'next/dist/compiled/node-html-parser/index.js';
import type {
  GeneratedCandidate,
  GenerationSource,
} from '../../../packages/ingestion/src/signal-generation-contract.mjs';
import {
  createClaimSourceMatcher,
  publicationMetaKeys,
  publicationQuoteDate,
  sourcePublicationDateEvidence,
} from '../../../packages/ingestion/src/source-publication-date.mjs';
import { editorialSourceUrl } from './editorial-source-options.ts';
import { fetchImportURL } from './import-fetch.ts';

export type OnlineSourceVerification =
  'verified' | 'source_unavailable' | 'source_changed' | 'date_conflict';

type Page = { body: string; metadata: string[] };
const articleType =
  /^(?:(?:https?:\/\/schema\.org\/)|schema:)?(?:Article|NewsArticle|BlogPosting|ScholarlyArticle|TechArticle|ReportageNewsArticle|AnalysisNewsArticle|PressRelease)$/i;

// Only inspect first-publication properties. Never follow links, evaluate page
// code, use dateModified, or pass live page text to the provider.
function structuredPublicationDates(script: string, heading?: string): string[] | null {
  if (script.length > 200_000) throw new Error('oversize_metadata');
  let value;
  try {
    value = JSON.parse(script);
  } catch {
    return [];
  }
  const nodes = Array.isArray(value) ? value : [value];
  const dates: string[] = [];
  for (const root of nodes) {
    for (const item of [root, ...(Array.isArray(root?.['@graph']) ? root['@graph'] : [])]) {
      const node = item?.['@type'] === 'WebPage' ? item.mainEntity : item;
      const types = [node?.['@type']].flat();
      if (!types.some((type) => typeof type === 'string' && articleType.test(type))) continue;
      if (typeof node.headline === 'string' && node.headline.trim() !== heading) return null;
      const date = node?.datePublished?.['@value'] ?? node?.datePublished;
      if (typeof date === 'string') dates.push('datePublished: ' + date);
    }
  }
  return dates;
}

function readHTML(input: string): Page | null {
  const root = htmlParser.parse(input);
  const excluded =
    'aside, nav, footer, blockquote, template, noscript, iframe, svg, style, form, [hidden], [aria-hidden=true], [role=navigation], [role=complementary]';
  for (const element of root.querySelectorAll(excluded)) element.replaceWith('<br>');
  for (const element of root.querySelectorAll('[class], [id], [style]')) {
    const names = [element.getAttribute('class'), element.getAttribute('id')].join(' ');
    if (
      /(?:^|[\s_-])(?:related(?:articles|news|posts)?|recommended|recommendations|article-card|read-more|more-stories|more-articles)(?:$|[\s_-])/i.test(
        names,
      ) ||
      /(?:display\s*:\s*none|visibility\s*:\s*hidden)/i.test(element.getAttribute('style') ?? '')
    )
      element.replaceWith('<br>');
  }
  const articles = new Set(root.querySelectorAll('article, [role=article]'));
  for (const element of root.querySelectorAll('[itemtype]'))
    if (
      element
        .getAttribute('itemtype')
        ?.split(/\s+/)
        .some((type) => articleType.test(type))
    )
      articles.add(element);
  const mains = root.querySelectorAll('main, [role=main]');
  if (articles.size > 1 || mains.length > 1) return null;
  const article = [...articles][0] ?? mains[0] ?? root.querySelectorAll('body')[0] ?? root;
  const headings = article.querySelectorAll('h1');
  if (headings.length > 1) return null;
  const metadata: string[] = [];
  for (const element of root.querySelectorAll('meta')) {
    const name =
      element.getAttribute('property') ||
      element.getAttribute('name') ||
      element.getAttribute('itemprop');
    const value = element.getAttribute('content');
    if (name && value && publicationMetaKeys.includes(name.toLowerCase()))
      metadata.push(name + ': ' + value);
  }
  let structuredDates = 0;
  for (const element of root.querySelectorAll('script')) {
    if (/^application\/ld\+json(?:;|$)/i.test(element.getAttribute('type') ?? '')) {
      const dates = structuredPublicationDates(element.rawText, headings[0]?.structuredText);
      if (!dates || structuredDates + dates.length > 1) return null;
      structuredDates += dates.length;
      metadata.push(...dates);
    }
    element.replaceWith('<br>');
  }
  for (const element of root.querySelectorAll('head, title')) element.replaceWith('<br>');
  const datedBylines = new Set(
    article
      .querySelectorAll('header')
      .flatMap((header) =>
        /\b(?:updated?|modified|revised|crawled|fetched|retrieved|event)\b|更新|修订|修改|抓取|采集/i.test(
          header.structuredText,
        )
          ? []
          : header.querySelectorAll('time'),
      ),
  );
  for (const element of article.querySelectorAll('time')) {
    const date = element.getAttribute('datetime');
    const prop = element.getAttribute('itemprop')?.toLowerCase();
    const classes = element.getAttribute('class') ?? '';
    if (!date || /updated?|modified|event|crawl|fetch/i.test(classes)) continue;
    if (prop === 'datepublished') metadata.push('datePublished: ' + date);
    else if (
      !prop &&
      datedBylines.has(element) &&
      /(?:^|\s)(?:published|publication[-_]date|published-date|publish-date|published-at)(?:$|\s)/i.test(
        classes,
      )
    )
      metadata.push('time[datetime]: ' + date);
  }
  return { body: article.structuredText, metadata: [...new Set(metadata)] };
}

function paragraphs(text: string) {
  return text
    .split(/\r?\n/)
    .map((part) => part.trim().replace(/\s+/gu, ' '))
    .filter(Boolean)
    .join('\n\n');
}

function checkPage(
  page: Page,
  source: GenerationSource,
  candidate: GeneratedCandidate,
  extraQuotes: readonly string[],
): OnlineSourceVerification {
  const body = paragraphs(page.body);
  if (!body || page.metadata.length > 64) return 'source_changed';
  const labels = body
    .split('\n\n')
    .filter(
      (line) =>
        /^(?:(?:(?:first|originally)\s+)?publish|publication|date published|(?:本文|文章)?(?:首次)?(?:发布|发表|發布|發表)|首发)/i.test(
          line,
        ) && publicationQuoteDate(line),
    );
  if (labels.length > 1) return 'source_changed';
  const live: GenerationSource = {
    classification: 'private',
    fragments: [
      { id: 'body', text: body, locator: { region: 'html article 1; paragraphs 1-1' } },
      ...page.metadata.map((text, index) => ({
        id: 'date-' + index,
        text,
        locator: { region: 'html article 1; publication metadata' },
      })),
    ],
  };
  // Compare literal evidence, not the model's paraphrase. Whitespace introduced
  // by HTML layout is normalized; case, punctuation and paragraph boundaries stay.
  const current = {
    ...candidate,
    date_basis: 'source_published' as const,
    claims: candidate.claims.map((claim) => ({
      ...claim,
      evidence: claim.evidence.map(({ quote }) => ({
        fragment_id: 'body',
        quote: paragraphs(quote),
      })),
    })),
  };
  const references = current.claims.flatMap((claim) => claim.evidence);
  for (const { quote } of references) {
    const first = body.indexOf(quote);
    if (!quote || first < 0 || body.indexOf(quote, first + 1) !== -1) return 'source_changed';
  }
  const sameArticle = createClaimSourceMatcher(current, live);
  if (!references.every((ref) => sameArticle(ref))) return 'source_changed';
  const expected = candidate.date_basis === 'source_published' ? candidate.event_date : null;
  const original = sourcePublicationDateEvidence(
    { ...candidate, date_basis: 'source_published' },
    source,
  );
  const online = sourcePublicationDateEvidence(current, live);
  const labelDate = publicationQuoteDate(labels[0]);
  if (new Set([original?.date, expected, online?.date, labelDate].filter(Boolean)).size > 1)
    return 'date_conflict';
  if (page.metadata.length && !online) return 'date_conflict';
  // The caller validated the added references on the snapshot. Also require
  // a unique, same-article occurrence on the live page. Publication metadata
  // may corroborate dates only, never participants or claims.
  for (const raw of new Set(extraQuotes)) {
    const quote = paragraphs(raw);
    const matches = live.fragments.filter(({ text }) => text.includes(quote));
    const fragment = matches[0];
    if (
      !quote ||
      matches.length !== 1 ||
      !fragment ||
      fragment.text.indexOf(quote) !== fragment.text.lastIndexOf(quote)
    )
      return 'source_changed';
    const ref = { fragment_id: fragment.id, quote };
    const date =
      fragment.id !== 'body' ||
      quote === expected ||
      quote === original?.date ||
      candidate.event_date_evidence?.some((e) => e.quote === raw);
    if (date) {
      if (!/\d/.test(quote) || !sameArticle(ref, 'date')) return 'source_changed';
      if (
        fragment.id === 'body' &&
        !labels.some((label) => label.includes(quote)) &&
        !online?.evidence.some((e) => e.fragment_id === fragment.id && e.quote.includes(quote))
      )
        return 'source_changed';
    } else if (!sameArticle(ref)) return 'source_changed';
  }
  return 'verified';
}

/** The caller must bind this single URL to its authorized, immutable source.
 * "verified" confirms the claim quotes, never grants publication or supplies a new date. */
export async function verifyOnlineSource(
  url: string,
  source: GenerationSource,
  candidate: GeneratedCandidate,
  dependencies?: Parameters<typeof fetchImportURL>[1],
  extraQuotes: readonly string[] = [],
): Promise<OnlineSourceVerification> {
  try {
    if (editorialSourceUrl(url) !== url) return 'source_unavailable';
    const match = createClaimSourceMatcher(candidate, source);
    if (
      !candidate.claims.length ||
      !candidate.claims.every(
        (claim) => claim.evidence.length && claim.evidence.every((ref) => match(ref)),
      )
    )
      return 'source_changed';
    // The import transport pins public DNS answers, bounds the request time
    // and stream size. Refuse even a same-site redirect: it changes provenance.
    const { bytes, format } = await fetchImportURL(url, dependencies, { allowRedirects: false });
    if (bytes.length > 2 * 1024 * 1024 || !['html', 'text'].includes(format))
      return 'source_unavailable';
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (text.includes('\0')) return 'source_unavailable';
    if (
      format === 'text' &&
      (/<(?:html|article|script|style|template|body)\b/i.test(text) ||
        (text.match(/^#\s+/gm)?.length ?? 0) > 1)
    )
      return 'source_changed';
    const page = format === 'html' ? readHTML(text) : { body: text, metadata: [] };
    return page ? checkPage(page, source, candidate, extraQuotes) : 'source_changed';
  } catch {
    return 'source_unavailable';
  }
}
