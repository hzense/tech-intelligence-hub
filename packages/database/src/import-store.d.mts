import type { ImportCapabilities } from '../../ingestion/src/import-manifest.mjs';
import type { ImportFetchDiagnostic } from '../../ingestion/src/import-fetch-diagnostic.mjs';
export type { ImportFetchDiagnostic } from '../../ingestion/src/import-fetch-diagnostic.mjs';
export interface ImportItem {
  id: string;
  batch_id: string;
  position: number;
  kind: 'file' | 'url';
  declaration: {
    name?: string;
    size?: number;
    format?: string;
    mime?: string;
    clientItemId?: string;
    url?: string;
  };
  status: string;
  fence: number;
  recovery_available?: boolean;
  duplicate_of?: string | null;
  duplicate_batch_id?: string | null;
  error_code?: string | null;
  fetch_diagnostic?: ImportFetchDiagnostic;
  sha256?: string | null;
  lease_until?: string | null;
}
export interface ImportBatch {
  id: string;
  owner_id: string;
  intent: 'preview' | 'generate_publish';
  cancelled: boolean;
  deleted_at?: Date | string | null;
  status: string;
  created_at: Date | string;
  items: ImportItem[];
  configuration: { parserVersion: string; batchLimitMicrousd: number };
}
export interface ImportDocument {
  item_id?: string;
  object_key: string;
  object_version: string;
  sha256: string;
  byte_size: number;
  format: string;
}
export interface ImportPool {
  connect(): Promise<{
    query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
    release(error?: unknown): void;
  }>;
}
interface Owned {
  pool: ImportPool;
  owner: string;
}
interface ItemArgs extends Owned {
  batchId: string;
  itemId: string;
}
export function createImportBatch(
  args: Owned & {
    request: unknown;
    capabilities: ImportCapabilities;
    configuration: { parserVersion: string; batchLimitMicrousd: number };
  },
): Promise<ImportBatch>;
export function getImportBatch(args: Owned & { id: string }): Promise<ImportBatch>;
export function listImportBatches(
  args: Owned & { before?: string; view?: 'all' | 'current' | 'history' | 'sources' },
): Promise<ImportBatch[]>;
export function cancelImportBatch(args: Owned & { id: string }): Promise<ImportBatch>;
export function confirmImportDocument(
  args: ItemArgs & { document: ImportDocument; fence?: number },
): Promise<{ item_id: string; received: boolean }>;
export function importTransitionEligibilitySql(parameter: string): string;
export function claimImportItem(
  args: ItemArgs & {
    parserVersion: string;
    parserTransition?: string;
    reserveMicrousd?: number;
    dailyLimitMicrousd?: number;
    firstUrlAttemptOnly?: boolean;
  },
): Promise<{ item: ImportItem; attempt: { fence: number }; document: ImportDocument | null }>;
export function finishImportAttempt(
  args: ItemArgs & {
    fence: number;
    outcome: string;
    output?: unknown;
    chargedMicrousd?: number;
    errorCode?: string | null;
    fetchDiagnostic?: ImportFetchDiagnostic;
  },
): Promise<{
  item_id: string;
  status: string;
  error_code?: string;
  fetch_diagnostic?: ImportFetchDiagnostic;
}>;
export function retryImportItem(args: ItemArgs): Promise<{ item_id: string; status: string }>;
export function expireImportAttempt(args: ItemArgs): Promise<{ changed: boolean; status?: string }>;
export function getImportQueue(args: {
  pool: ImportPool;
  parserVersion: string;
  parserTransition?: string;
  reserveMicrousd?: number;
}): Promise<{ owner: string; batchId: string; itemId: string; status: string }[]>;
export function getImportOutput(args: ItemArgs): Promise<unknown>;

export function deleteImportBatch(args: Owned & { id: string }): Promise<ImportBatch>;

export function getImportItemLabels(
  args: Owned & { itemIds: string[] },
): Promise<{ id: string; name: string | null; url: string | null }[]>;
