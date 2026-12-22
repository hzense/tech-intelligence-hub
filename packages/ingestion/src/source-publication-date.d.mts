import type {
  GeneratedCandidate,
  GeneratedCandidates,
  GenerationReference,
  GenerationSource,
} from './signal-generation-contract.mjs';

export interface SourcePublicationDateHint {
  date: string;
  evidence: GenerationReference;
  kind: 'label' | 'news_card' | 'article_metadata';
  /** Only these semantic article body fragments may use an article metadata date. */
  fragment_ids?: string[];
}

/** Explicit first-publication properties accepted by the isolated parser and evidence reader. */
export const publicationMetaKeys: readonly string[];

/** Hints are derived from pinned text, never from discovery metadata or the clock. */
export function collectSourcePublicationDates(
  source: GenerationSource,
): SourcePublicationDateHint[];
/** Inspect one candidate without applying or trusting its previously recorded date. */
export function sourcePublicationDateEvidence(
  candidate: GeneratedCandidate,
  source: GenerationSource,
): { date: string; evidence: GenerationReference[] } | undefined;
/** Only date evidence may reference the publication metadata or date footer. */
export function createClaimSourceMatcher(
  candidate: GeneratedCandidate,
  source: GenerationSource,
): (ref: GenerationReference, kind?: 'date') => boolean;
/** Complete only new, validated source-publication candidates with matching claim evidence. */
export function completeSourcePublicationDates(
  result: GeneratedCandidates,
  source: GenerationSource,
): GeneratedCandidates;
export function publicationQuoteDate(quote: unknown): string | null;
