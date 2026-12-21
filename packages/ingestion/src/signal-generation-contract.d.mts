import type { GenerationValidationDetail } from './signal-generation-validation-diagnostics.mjs';
import type { GenerationSignalType } from './signal-types.mjs';
export { SIGNAL_TYPES, type GenerationSignalType } from './signal-types.mjs';

export const GENERATION_LIMITS: Readonly<{
  inputTokens: 100000;
  sourceBytes: 1000000;
  outputBytes: 400000;
  candidates: 5;
  titleCharacters: 80;
  summaryCharacters: 500;
  references: 8;
  quoteCharacters: 500;
}>;
export const generationCandidateJsonSchema: Readonly<Record<string, unknown>>;
export const generationCandidateWithTopicsJsonSchema: Readonly<Record<string, unknown>>;
export const generationCandidateWithMetadataJsonSchema: Readonly<Record<string, unknown>>;
export const GENERATION_METADATA_CONTRACT: 'signal-metadata-v1';
export const GENERATION_RESOURCES_CONTRACT: 'signal-resources-v1';
export const GENERATION_SOURCE_PUBLICATION_CONTRACT: 'signal-source-publication-v1';
export const GENERATION_EVENT_TYPES_CONTRACT: 'signal-event-types-v1';
export const GENERATION_CHINESE_CONTRACT: 'signal-chinese-v1';
export function hasGenerationEventTypes(contract: GenerationOutputContract | undefined): boolean;
export function hasSourcePublicationDate(contract: GenerationOutputContract | undefined): boolean;
export function hasGenerationResources(contract: GenerationOutputContract | undefined): boolean;
export type GenerationOutputContract =
  | typeof GENERATION_METADATA_CONTRACT
  | typeof GENERATION_RESOURCES_CONTRACT
  | typeof GENERATION_SOURCE_PUBLICATION_CONTRACT
  | typeof GENERATION_EVENT_TYPES_CONTRACT
  | typeof GENERATION_CHINESE_CONTRACT;
export const generatedResourceJsonSchema: Readonly<Record<string, unknown>>;
export const generationCandidateWithResourcesJsonSchema: Readonly<Record<string, unknown>>;
export const generationCandidateWithEventTypesJsonSchema: Readonly<Record<string, unknown>>;
export const generationCandidateWithChineseJsonSchema: Readonly<Record<string, unknown>>;
export const generationCandidateWithPublicationDateJsonSchema: Readonly<Record<string, unknown>>;
export const REJECTED_CANDIDATES_REASON: string;
export function estimateGenerationTokens(text: string): number;
export class SignalGenerationError extends Error {
  code: string;
  diagnostic?: GenerationValidationDetail;
  constructor(code: string);
}
export interface GenerationSource {
  classification: 'private';
  fragments: { id: string; text: string; locator: Record<string, string | number> }[];
}
export interface GenerationReference {
  fragment_id: string;
  quote: string;
}
export interface GenerationTopic {
  id: string;
  title: string;
}
export function normalizeGenerationTopics(value: unknown): GenerationTopic[];
export interface GeneratedResourceDraft {
  type: 'person' | 'company' | 'institution';
  name: string;
  introduction: string | null;
  event_role: string | null;
  evidence: GenerationReference[];
}
export interface GeneratedCandidateInput {
  title: string;
  summary: string;
  event_date: string | null;
  event_date_evidence: GenerationReference[];
  /** Absent on historical event-date contracts; never inferred from timestamps. */
  date_basis?: 'source_published';
  persons: {
    name: string;
    role: string;
    organization: string | null;
    evidence: GenerationReference[];
  }[];
  organizations: string[];
  claims: { text: string; evidence: GenerationReference[] }[];
  topic_ids?: string[];
  signal_type?: GenerationSignalType;
  resources?: GeneratedResourceDraft[];
}
export type GenerationIssue =
  'needs_public_evidence' | 'needs_person_evidence' | 'needs_event_time' | 'needs_resource_details';
/** Coverage only; callers must separately validate candidate and resource structure/evidence. */
export function missingGenerationResources(
  candidate: Pick<GeneratedCandidateInput, 'persons' | 'organizations'> & {
    resources: GeneratedResourceDraft[];
  },
): { type: 'person' | 'organization'; name: string }[];
export interface GeneratedCandidate extends GeneratedCandidateInput {
  index: number;
  classification: 'private';
  status: 'needs_review';
  issues: GenerationIssue[];
}
export interface GeneratedCandidates {
  classification: 'private';
  candidates: GeneratedCandidate[];
  reason: string;
  validation_version?: 1;
  rejected?: {
    index: number;
    classification: 'private';
    status: 'rejected';
    errors: ({ field: string; code: string } & (
      GenerationValidationDetail | { path?: never; reason?: never }
    ))[];
  }[];
}
/** Private drafts can retain exact auxiliary date quotes while event_date is null. */
export function assessGeneratedCandidates(
  value: unknown,
  source: GenerationSource,
  topics?: GenerationTopic[],
  outputContract?: GenerationOutputContract,
): GeneratedCandidates;
/** Only for newly received provider outputs, never for historical reads or edits. */
export const assessProviderCandidates: typeof assessGeneratedCandidates;
export function validateGenerationEnvelope(value: unknown): unknown;
export function buildGenerationSource(importOutput: unknown): GenerationSource;
export interface GenerationSourceInspection {
  ready: boolean;
  sourceBytes: number;
  limitBytes: number;
  sourceTokens: number;
  limitTokens: number;
  tokenEncoding: string;
  fragmentCount: number;
  locators: { id: string; locator: Record<string, string | number> }[];
}
export function inspectGenerationSource(importOutput: unknown): GenerationSourceInspection;
export function validateGenerationSource(source: unknown): GenerationSource;
/** Structural validation only; callers must enforce their own byte budget. */
export function normalizePrivateSource(source: unknown): GenerationSource;
export function normalizeGeneratedCandidates(
  value: unknown,
  source: GenerationSource,
  topics?: GenerationTopic[],
  outputContract?: GenerationOutputContract,
): GeneratedCandidates;
