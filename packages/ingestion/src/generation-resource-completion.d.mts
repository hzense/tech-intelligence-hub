import type {
  GeneratedCandidate,
  GeneratedCandidates,
  GenerationSource,
} from './signal-generation-contract.mjs';

/**
 * Derive a private draft from a validated candidate and its complete pinned source.
 * A resolver returns undefined for unknown names and null to block ambiguous identities.
 */
export function completeGenerationResources(
  candidate: GeneratedCandidate,
  source: GenerationSource,
  resolveOrganizationType?: (name: string) => 'company' | 'institution' | null | undefined,
): GeneratedCandidate;

/** For a new provider response only. Preserve the original if additions exceed its byte limit. */
export function completeGenerationResourceBatch(
  result: GeneratedCandidates,
  source: GenerationSource,
): GeneratedCandidates;
