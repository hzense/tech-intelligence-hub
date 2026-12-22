/**
 * Publication dates derived only from the pinned source text. These are evidence
 * hints, not a new source contract or a reason to rewrite historical candidates.
 */
const months = new Map(
  [
    ['jan', 'january'],
    ['feb', 'february'],
    ['mar', 'march'],
    ['apr', 'april'],
    ['may'],
    ['jun', 'june'],
    ['jul', 'july'],
    ['aug', 'august'],
    ['sep', 'sept', 'september'],
    ['oct', 'october'],
    ['nov', 'november'],
    ['dec', 'december'],
  ].flatMap((names, index) => names.map((name) => [name, index + 1])),
);

function calendarDate(year, month, day) {
  const values = [year, month, day].map(Number);
  if (values[0] < 1000 || values[0] > 9999) return null;
  const date = new Date(Date.UTC(values[0], values[1] - 1, values[2]));
  if (
    date.getUTCFullYear() !== values[0] ||
    date.getUTCMonth() + 1 !== values[1] ||
    date.getUTCDate() !== values[2]
  )
    return null;
  return `${values[0]}-${String(values[1]).padStart(2, '0')}-${String(values[2]).padStart(2, '0')}`;
}

function parseDate(text) {
  const value = text.trim().replace(/[。.]$/, '');
  let match = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(value);
  if (match) return calendarDate(match[1], match[2], match[3]);
  match = /^(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日$/.exec(value);
  if (match) return calendarDate(match[1], match[2], match[3]);
  match = /^([a-z]+)\.?\s+(\d{1,2}),?\s+(\d{4})$/i.exec(value);
  if (match && months.has(match[1].toLowerCase()))
    return calendarDate(match[3], months.get(match[1].toLowerCase()), match[2]);
  match = /^(\d{1,2})\s+([a-z]+)\.?,?\s+(\d{4})$/i.exec(value);
  return match && months.has(match[2].toLowerCase())
    ? calendarDate(match[3], months.get(match[2].toLowerCase()), match[1])
    : null;
}

function paragraphs(text) {
  let offset = 0;
  const result = [];
  for (const piece of text.split(/(\r?\n[ \t]*\r?\n)/)) {
    const trimmed = piece.trim();
    if (trimmed) {
      const start = offset + piece.indexOf(trimmed);
      result.push({ text: trimmed, start, end: start + trimmed.length });
    }
    offset += piece.length;
  }
  return result;
}

const readingTime = /^(?:\d{1,3}\s+min(?:ute)?s?\.?\s+read|\d{1,3}\s*分钟阅读)$/i;
const publicationLabel =
  /^(?:(?:(?:originally|first)\s+)?published(?:\s+(?:on|at))?|(?:publication|publish)\s+date|date\s+published|(?:本文|文章)?(?:首次)?(?:发布|发表|發布|發表)(?:日期|时间|時間|于|於)|首次发布|首发(?:时间|日期|于)?)\s*[:：]?\s*(.+)$/i;
const updateLabel =
  /^(?:(?:last\s+)?(?:updated|modified)\b|更新(?:时间|日期|于)?|最后更新|修订(?:时间|日期|于)?)/i;
const dateMetadata = (text) => publicationLabel.test(text) || updateLabel.test(text);

// Shared by the HTML parser and the evidence reader. Generic date, creation,
// modification, crawl and event fields cannot identify first publication.
export const publicationMetaKeys = Object.freeze([
  'article:published_time',
  'og:article:published_time',
  'datepublished',
  'pubdate',
  'publishdate',
  'publish_date',
  'publish-date',
  'publish_time',
  'publishtime',
  'published_time',
  'published_at',
  'publishedat',
  'published_date',
  'publication_date',
  'publicationdate',
  'publication-date',
  'parsely-pub-date',
  'dc.date.issued',
  'dcterms.issued',
  'citation_publication_date',
]);

// A zone qualifies a local clock only. Never convert an ambiguous abbreviation
// such as IST to an offset or infer the calendar day from the current timezone.
const clockZone =
  /^(?:Z|UTC|GMT|[ECMP][SD]?T|CET|CEST|BST|IST|JST|KST|HKT|SGT|AE[SD]T|(?:UTC|GMT)[+-](?:0?\d|1[0-4])|(?:(?:UTC|GMT)\s*)?[+-](?:(?:0\d|1[0-3]):?[0-5]\d|14:?00))$/i;

function metadataDate(value) {
  value = value.trim();
  if (value.length > 500) return null;
  const plain = parseDate(value);
  if (plain) return plain;
  // News bylines often separate the date and clock with a pipe. Require a
  // complete clock and validate the entire suffix, including any parentheses.
  const match =
    /^(.+?)(?:T|,?\s+(?:at\s+)?|[|｜·]\s*)(\d{1,2}):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?(?:\s*([ap]\.?m\.?))?(.*)$/i.exec(
      value,
    );
  if (!match) return null;
  const zone = match[4].trim();
  if (zone && !clockZone.test(zone.replace(/^\((.+)\)$/, '$1'))) return null;
  const hour = Number(match[2]);
  if (match[3] ? hour < 1 || hour > 12 : hour > 23) return null;
  return parseDate(match[1]);
}

const articleRegion =
  /^html article ([1-9]\d{0,5}); (publication metadata|paragraphs \d+-\d+|paragraph \d+ chars \d+-\d+)$/;
const authorLine = /^(?:by\s+|(?:作者|记者|来源)\s*[:：]?\s*)[^。！？!?\n]{1,100}$/i;

// A document-level property has no article identity on its own. On pages
// without a semantic article, corroborate it only within the single packed
// section that independently states when it was published. Never extend the
// section to another heading, a related story, or a list of cards.
function documentBylineSection(source) {
  let section;
  for (const fragment of source.fragments) {
    const region = fragment.locator?.region ?? '';
    if (region.startsWith('html ancillary;') || region.endsWith('; publication metadata')) continue;
    const parts = paragraphs(fragment.text);
    for (const [index, part] of parts.entries()) {
      if (readingTime.test(part.text) || metadataDate(part.text)) return;
      if (!publicationLabel.test(part.text)) continue;
      const body = parts.at(-1).text;
      if (
        section ||
        !/^paragraphs \d+-\d+$/.test(region) ||
        index > 1 ||
        (index === 1 && updateLabel.test(parts[0].text)) ||
        index === parts.length - 1 ||
        !parts.slice(index + 1, -1).every(({ text }) => authorLine.test(text)) ||
        body.length < 16 ||
        authorLine.test(body) ||
        /^#{1,6}\s/.test(body) ||
        dateMetadata(body)
      )
        return;
      section = fragment;
    }
  }
  return section;
}

function articleMetadataScopes(source) {
  const articles = new Map();
  const documentMetadata = [];
  for (const fragment of source.fragments) {
    const region = fragment.locator?.region;
    if (region === 'html document; publication metadata') documentMetadata.push(fragment);
    const match = typeof region === 'string' && articleRegion.exec(region);
    if (!match) continue;
    const article = articles.get(match[1]) ?? { metadata: [], body: [] };
    article[match[2] === 'publication metadata' ? 'metadata' : 'body'].push(fragment);
    articles.set(match[1], article);
  }
  if (!articles.size && documentMetadata.length) {
    const section = documentBylineSection(source);
    if (section) articles.set('document', { metadata: documentMetadata, body: [section] });
  }
  const hints = [],
    boundFragments = new Set();
  for (const { metadata, body } of articles.values()) {
    const dates = new Set();
    const labels = new Map();
    let readingTimes = 0;
    let evidence = null,
      invalid = false;
    for (const fragment of metadata) {
      const match = /^([^\s]+): ([^\r\n]+)$/.exec(fragment.text);
      const date =
        match &&
        (match[1] === 'time[datetime]' || publicationMetaKeys.includes(match[1].toLowerCase()))
          ? metadataDate(match[2])
          : null;
      if (!date || [...fragment.text].length > 500) {
        invalid = true;
        continue;
      }
      dates.add(date);
      evidence ??= { fragment_id: fragment.id, quote: fragment.text };
    }
    // A leading, explicit publication line belongs to the same semantic article
    // across packing boundaries. Later labels may contradict it but cannot supply it.
    for (const fragment of body) {
      const parts = paragraphs(fragment.text);
      for (const [index, part] of parts.entries()) {
        // A single byline can include a reading estimate. Repeated footers
        // indicate a list even if each story omits its own publication date.
        if (readingTime.test(part.text)) {
          readingTimes++;
          if (readingTimes > 1 || metadataDate(parts[index + 1]?.text ?? '')) invalid = true;
        }
        const match = publicationLabel.exec(part.text);
        if (!match) continue;
        if (!labels.has(fragment.id)) labels.set(fragment.id, []);
        labels.get(fragment.id).push(part);
        const date = metadataDate(match[1]);
        if (!date || [...part.text].length > 500) {
          invalid = true;
          continue;
        }
        dates.add(date);
        if (
          fragment === body[0] &&
          (index === 0 ||
            (index === 1 && !dateMetadata(parts[0].text) && !metadataDate(parts[0].text)))
        )
          evidence ??= { fragment_id: fragment.id, quote: part.text };
      }
    }
    if (!metadata.length && !labels.size) continue;
    for (const fragment of body) boundFragments.add(fragment.id);
    if (invalid || dates.size !== 1 || !evidence || !body.length) continue;
    hints.push({
      date: [...dates][0],
      evidence,
      kind: 'article_metadata',
      fragmentIds: new Set(body.map(({ id }) => id)),
      metadataIds: metadata.map(({ id }) => id),
      labels,
    });
  }
  return { hints, boundFragments };
}

function scopes(source) {
  const { hints: found, boundFragments } = articleMetadataScopes(source);
  for (const fragment of source.fragments) {
    // Conflicting article metadata cannot be bypassed by a narrower label fallback.
    if (boundFragments.has(fragment.id) || fragment.locator?.region?.startsWith('html ancillary;'))
      continue;
    const parts = paragraphs(fragment.text);
    const hasCardFooter = parts.some((part) => readingTime.test(part.text));
    // A bare card-footer date cannot resolve mixed published/updated metadata.
    // Do not reinterpret a metadata paragraph as the card's title or summary.
    const hasDateMetadata = parts.some((part) => dateMetadata(part.text));
    for (let index = 2; index + 1 < parts.length; index++) {
      const footer = parts[index];
      if (!readingTime.test(footer.text)) continue;
      const title = parts[index - 2],
        body = parts[index - 1],
        datePart = parts[index + 1];
      const date = parseDate(datePart.text);
      const quote = fragment.text.slice(footer.start, datePart.end);
      // Recognize a compact news card, not an arbitrary date elsewhere on a page.
      if (
        !date ||
        hasDateMetadata ||
        title.text.length < 8 ||
        title.text.length > 800 ||
        body.text.length < 16 ||
        body.text.length > 5000 ||
        [...quote].length > 500 ||
        parseDate(title.text) ||
        parseDate(body.text) ||
        readingTime.test(title.text) ||
        readingTime.test(body.text)
      )
        continue;
      found.push({
        date,
        evidence: {
          fragment_id: fragment.id,
          quote,
        },
        kind: 'news_card',
        start: title.start,
        end: datePart.end,
        bodyEnd: body.end,
      });
    }
    // A page/card date must never become a fallback for other cards. Explicit
    // labels are confined to their own fragment and are ignored in card lists.
    if (hasCardFooter) continue;
    for (const [index, part] of parts.entries()) {
      const match = publicationLabel.exec(part.text);
      const date = match ? metadataDate(match[1]) : null;
      // Only a compact article excerpt: [optional title], publication label,
      // one body paragraph. Extra paragraphs may be another undated article;
      // never make a fragment-wide fallback from a single publication label.
      const body = parts[index + 1];
      if (
        !date ||
        [...part.text].length > 500 ||
        !body ||
        index > 1 ||
        (index === 1 &&
          (dateMetadata(parts[0].text) ||
            metadataDate(parts[0].text) ||
            readingTime.test(parts[0].text))) ||
        parts.length !== index + 2 ||
        body.text.length < 16 ||
        /^#{1,6}\s/.test(body.text) ||
        dateMetadata(body.text) ||
        metadataDate(body.text)
      )
        continue;
      found.push({
        date,
        evidence: { fragment_id: fragment.id, quote: part.text },
        kind: 'label',
        start: body.start,
        end: body.end,
        labelStart: part.start,
        labelEnd: part.end,
      });
    }
  }
  return found;
}

export function collectSourcePublicationDates(source) {
  return scopes(source).map(({ date, evidence, kind, fragmentIds }) => ({
    date,
    evidence,
    kind,
    ...(fragmentIds ? { fragment_ids: [...fragmentIds] } : {}),
  }));
}

function referenceScope(reference, index, date = false) {
  const { text, ranges, whole, dateOnly } = index.get(reference.fragment_id) ?? {};
  if (!text || !reference.quote) return null;
  if (dateOnly) return date && text.includes(reference.quote) ? dateOnly : null;
  if (!ranges.length) return whole && text.includes(reference.quote) ? whole : null;
  // A name repeated in the heading of a compact, explicitly dated excerpt
  // remains unambiguous if it is also quoted in the body. The heading alone
  // cannot date a claim, and the same shortcut must not apply across cards.
  const label = ranges.length === 1 && ranges[0].kind === 'label' ? ranges[0] : null;
  let from = 0,
    scope = null;
  if (!date && label && text.indexOf(reference.quote, label.start) !== -1) from = label.labelStart;
  for (;;) {
    const start = text.indexOf(reference.quote, from);
    if (start === -1) break;
    const end = start + reference.quote.length;
    const attached = ranges.filter((hint) =>
      hint.kind === 'article_metadata'
        ? date ||
          !hint.labels
            .get(reference.fragment_id)
            ?.some((part) => start >= part.start && end <= part.end)
        : date
          ? start >= (hint.labelStart ?? hint.start) && end <= hint.end
          : start >= hint.start &&
            end <= hint.end &&
            (hint.kind === 'news_card'
              ? start < hint.bodyEnd
              : !(start >= hint.labelStart && end <= hint.labelEnd)),
    );
    // Repeated quotes outside a dated card, or quotes spanning unrelated cards,
    // cannot establish which news item the claim belongs to.
    if (attached.length !== 1 || (scope && scope !== attached[0])) return null;
    scope = attached[0];
    from = start + 1;
  }
  return scope;
}

function publicationIndex(source) {
  const hints = scopes(source);
  if (!hints.length) return;
  const index = new Map(source.fragments.map(({ id, text }) => [id, { text, ranges: [] }]));
  for (const hint of hints) {
    for (const id of hint.metadataIds ?? []) index.get(id).dateOnly = hint;
    for (const id of hint.fragmentIds ?? [hint.evidence.fragment_id])
      index.get(id).ranges.push(hint);
  }
  return index;
}

function claimScope(candidate, index) {
  // Two separate articles can share a calendar day. Require the exact same
  // article or local excerpt for every claim, independently of date equality.
  let hint = null;
  for (const claim of candidate.claims) {
    if (!claim.evidence.length) return;
    for (const reference of claim.evidence) {
      const scope = referenceScope(reference, index);
      if (!scope || (hint && hint !== scope)) return;
      hint = scope;
    }
  }
  return hint;
}

// A card boundary or a semantic article remains
// meaningful even when the publication date is unknown or disputed.
export function createClaimSourceMatcher(candidate, source) {
  const index = publicationIndex(source) ?? new Map();
  const plain = [];
  const sections = [];
  const footerCounts = new Map();
  for (const { id, text, locator } of source.fragments) {
    const region = locator?.region ?? '';
    if (region.startsWith('html ancillary;') || region.endsWith('; publication metadata')) continue;
    const article = articleRegion.exec(region)?.[1];
    const parts = paragraphs(text);
    const footers = parts.flatMap((part, i) => (readingTime.test(part.text) ? [i] : []));
    footerCounts.set(article, (footerCounts.get(article) ?? 0) + footers.length);
    sections.push({ id, text, article, parts, footers });
  }
  for (const { id, text, article, parts, footers } of sections) {
    const ranges = [];
    for (const i of footers) {
      if (i < 2) continue;
      // A byline may end a fragment just before the next heading. Preserve
      // a validated publication line directly followed by a reading time.
      const dated = metadataDate(parts[i + 1]?.text ?? '');
      if (
        footerCounts.get(article) === 1 &&
        !dated &&
        (parts[i + 1] ||
          (index.get(id)?.ranges[0]?.kind === 'article_metadata' &&
            publicationLabel.test(parts[i - 1].text)))
      )
        continue;
      const bodyEnd = parts[i - 1].end;
      ranges.push({
        kind: 'news_card',
        start: parts[i - 2].start,
        end: dated ? parts[i + 1].end : bodyEnd,
        bodyEnd,
      });
    }
    if (ranges.length) index.set(id, { text, ranges });
    else if (!index.get(id)?.ranges.length) {
      const labels = parts.filter((part) => publicationLabel.test(part.text));
      if (labels.length > 1) continue;
      if (!article && !labels.length) plain.push({ id, text });
      else index.set(id, { text, ranges, whole: article ?? id });
    }
  }
  // Only an ordinary unsegmented document can join unmarked fragments.
  const unsegmented = plain.length === source.fragments.length;
  for (const { id, text } of plain)
    index.set(id, { text, ranges: [], whole: unsegmented ? 'document' : id });
  const target = claimScope(candidate, index);
  return (reference, kind) =>
    Boolean(target && target === referenceScope(reference, index, kind === 'date'));
}

function candidateEvidence(candidate, index) {
  if (!index || candidate.date_basis !== 'source_published') return;
  const hint = claimScope(candidate, index);
  if (hint) return { date: hint.date, evidence: [{ ...hint.evidence }] };
}

/** Recheck pinned claim evidence independently of the date recorded on the candidate. */
export function sourcePublicationDateEvidence(candidate, source) {
  return candidateEvidence(candidate, publicationIndex(source));
}

/** Complete only missing dates on new candidates. Never modify pinned results. */
export function completeSourcePublicationDates(result, source) {
  const index = publicationIndex(source);
  if (!index) return result;
  const candidates = result.candidates.map((candidate) => {
    if (candidate.event_date !== null) return candidate;
    const publication = candidateEvidence(candidate, index);
    if (!publication) return candidate;
    return {
      ...candidate,
      event_date: publication.date,
      event_date_evidence: publication.evidence,
      issues: candidate.issues.filter((issue) => issue !== 'needs_event_time'),
    };
  });
  return { ...result, candidates };
}

/** Only unambiguous date quotations from an already validated source-publication reference. */
export function publicationQuoteDate(quote) {
  if (typeof quote !== 'string' || quote.length > 1000) return null;
  const text = quote.trim();
  const label = publicationLabel.exec(text);
  if (label) return metadataDate(label[1]);
  const field = /^([^\s]+):\s*([^\r\n]+)$/.exec(text);
  if (
    field &&
    (field[1] === 'time[datetime]' || publicationMetaKeys.includes(field[1].toLowerCase()))
  )
    return metadataDate(field[2]);
  const parts = paragraphs(text);
  if (parts.length === 2 && readingTime.test(parts[0].text)) return parseDate(parts[1].text);
  return metadataDate(text);
}
