import type {
  GeneratedCandidate,
  GeneratedCandidates,
  GenerationSource,
} from './signal-generation-contract.mjs';

/**
 * Derive a private draft from a validated candidate and its complete pinned source.
 * A resolver returns undefined for unknown names and null to block ambiguous identities.
 * The publication projection alone may resolve reviewed aliases to source spellings.
 * Never persist that projection as a generated candidate.
 */
export function completeGenerationResources(
  candidate: GeneratedCandidate,
  source: GenerationSource,
  resolveOrganizationType?: (name: string) => 'company' | 'institution' | null | undefined,
  options?: { publication?: boolean },
): GeneratedCandidate;

/** For a new provider response only. Preserve the original if additions exceed its byte limit. */
export function completeGenerationResourceBatch(
  result: GeneratedCandidates,
  source: GenerationSource,
): GeneratedCandidates;
