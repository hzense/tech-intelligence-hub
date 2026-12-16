import type { GenerationSignalType } from '../../ingestion/src/signal-types.mjs';
export interface EditorialResourceDraft {
  type: 'person' | 'company' | 'institution';
  name: string;
  introduction: string | null;
  event_role: string | null;
  evidence: { fragment_id: string; quote: string }[];
  /** Only hand-entered company/institution assertions; evidence is empty. */
  basis?: 'manual_confirmation';
}
export interface EditorialResource extends EditorialResourceDraft {
  entity_id: string | null;
  source_urls?: string[];
}
export interface EditorialResourceCatalogEntry {
  id: string;
  type: string;
  name: string;
  status: string;
  aliases?: string[];
}
export interface EditorialContent {
  title: string;
  summary: string;
  eventDate: string | null;
  /** Absent on historical event-date records; never inferred from their value. */
  dateBasis?: 'source_published';
  organizations: string[];
  persons: string[];
  topics: { id: string; title: string }[];
  sourceUrls: string[];
  signalType?: GenerationSignalType | null;
  resources?: EditorialResource[];
}
export interface EditorialRequest {
  requestId: string;
  runId: string;
  candidateIndex: number;
  expectedRevision: number;
  materialHash: string;
  action: 'draft' | 'publish' | 'withdraw';
  content: EditorialContent;
  consent: boolean;
}
export interface EditorialMaterial {
  materialHash: string;
  /** Derived again from the pinned candidate and source when automatically publishing. */
  automaticEventDate?: string | null;
  title: string;
  summary: string;
  dateBasis?: 'source_published';
  sourceUrls: string[];
  sourceOptions?: string[];
  resources?: EditorialResourceDraft[];
  /** Server-recomputed coverage gaps, never supplied by the publication client. */
  missingResourceDetails?: { type: 'person' | 'organization'; name: string }[];
  resourceCatalog?: EditorialResourceCatalogEntry[];
  resourceSourceOptions?: {
    name: string;
    type: EditorialResourceDraft['type'];
    sourceUrls: string[];
  }[];
}
export class EditorialSignalError extends Error {
  code: string;
  constructor(code?: string);
}
export function normalizeEditorialContent(value: unknown): EditorialContent;
export function editorialResourceName(name: string): string;
export function normalizeEditorialResources(
  value: unknown,
  options?: { generated?: false; allowManual?: boolean },
): EditorialResource[];
export function normalizeEditorialResources(
  value: unknown,
  options: { generated: true; allowManual?: boolean },
): EditorialResourceDraft[];
export function contentReadiness(content: EditorialContent): { ready: boolean; missing: string[] };
export function normalizeEditorialRequest(
  request: unknown,
  material: EditorialMaterial,
  options?: { checkPublication?: boolean; automatic?: boolean },
): EditorialRequest;
