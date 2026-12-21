import type { ImportPool } from './import-store.mjs';
import type { CollectionPublicationWindow } from './collection-publication-window.mjs';
import type {
  GenerationTopic,
  GenerationOutputContract,
} from '../../ingestion/src/signal-generation-contract.mjs';
export class SignalGenerationError extends Error {
  code: string;
  previousId?: string;
  constructor(code: string);
}
export interface SignalGenerationConfiguration {
  version: string;
  batchLimitMicrousd: number;
  dailyLimitMicrousd: number;
  reserveMicrousd: number;
}
export interface SignalGenerationRequest {
  id: string;
  batchId: string;
  itemId: string;
  sourceFence: number;
  sourceHash: string;
  profileId: string;
  profileRevision: number;
}
export interface SignalGenerationSnapshot {
  source: unknown;
  profile: unknown;
  connection: unknown;
  topics?: GenerationTopic[];
  output_contract?: GenerationOutputContract;
  /** Server-owned, pinned at first admission; never upgraded by replay. */
  publication?: {
    mode: 'automatic';
    policy: 'auto-publication-v1';
    sourceUrls: string[];
    collection?: CollectionPublicationWindow;
  };
}
export interface SignalGenerationRun {
  id: string;
  owner_id: string;
  batch_id: string;
  item_id: string;
  source_fence: number;
  source_hash: string;
  profile_id: string;
  profile_revision: number;
  generation_version: string;
  fingerprint: string;
  snapshot: SignalGenerationSnapshot;
  configuration: SignalGenerationConfiguration;
  status: 'pending' | 'running' | 'completed' | 'failed' | 'unknown' | 'cancelled';
  lease_token: string | null;
  lease_until: Date | string | null;
  budget_day: Date | string | null;
  reserved_microusd: string;
  charged_microusd: string;
  result: unknown | null;
  error_code: string | null;
  created_at: Date | string;
  finished_at: Date | string | null;
  deleted_at?: Date | string | null;
  progress_phase?: 'queued' | 'preparing' | 'generating' | 'validating' | 'saving' | null;
  progress_at?: Date | string | null;
  started_at?: Date | string | null;
}
interface Owned {
  pool: ImportPool;
  owner: string;
}
interface RunArgs extends Owned {
  id: string;
}
export interface SignalGenerationDailyUsage {
  day: string;
  charged_microusd: string;
  budget_used_microusd: string;
}
/** Trusted local server selection only; omitted in production. */
export type LocalGenerationBudgetMode = 'local-mock' | 'local-real';
export function getSignalGenerationDailyUsage(
  args: Owned & { budgetMode?: LocalGenerationBudgetMode },
): Promise<SignalGenerationDailyUsage>;
export function signalGenerationSourceHash(source: unknown): string;
export function signalGenerationProfileIdentity(profile: unknown): unknown;
export function createSignalGeneration(
  args: Owned & {
    request: SignalGenerationRequest;
    snapshot: SignalGenerationSnapshot;
    configuration: SignalGenerationConfiguration;
    retryOf?: string;
  },
): Promise<SignalGenerationRun>;
export function getSignalGeneration(
  args: RunArgs & { readOnly?: boolean; legacyReadOnly?: boolean },
): Promise<SignalGenerationRun>;
export type SignalGenerationDisplay = Omit<
  SignalGenerationRun,
  | 'snapshot'
  | 'configuration'
  | 'owner_id'
  | 'source_fence'
  | 'source_hash'
  | 'fingerprint'
  | 'lease_token'
  | 'budget_day'
> & { automatic_publication?: boolean };
export function getSignalGenerationDisplay(
  args: RunArgs & { legacyReadOnly?: boolean },
): Promise<SignalGenerationDisplay>;
export function listSignalGenerationDisplays(
  args: Owned & { batchId?: string; itemId?: string; legacyReadOnly?: boolean },
): Promise<SignalGenerationDisplay[]>;
export interface SignalGenerationProgress {
  id: string;
  status: SignalGenerationRun['status'];
  error_code: string | null;
  lease_until: Date | string | null;
  progress_phase: NonNullable<SignalGenerationRun['progress_phase']> | null;
  progress_at: Date | string | null;
  started_at: Date | string | null;
  finished_at: Date | string | null;
  created_at: Date | string;
  reserved_microusd: string;
  charged_microusd: string;
}
export function readSignalGenerationProgress(
  args: Owned & { ids: string[]; legacyReadOnly?: boolean },
): Promise<SignalGenerationProgress[]>;
export function listSignalGenerations(
  args: Owned & { batchId?: string; itemId?: string; readOnly?: boolean; legacyReadOnly?: boolean },
): Promise<SignalGenerationRun[]>;
export interface SignalGenerationSummary {
  id: string;
  status: SignalGenerationRun['status'];
  progress_phase: NonNullable<SignalGenerationRun['progress_phase']> | null;
  candidate_count: number | null;
}
export function readSignalGenerationSummaries(
  args: Owned & { ids: string[]; legacyReadOnly?: boolean },
): Promise<SignalGenerationSummary[]>;
export function readSignalGenerationQueueState(
  args: RunArgs & { queuedAt: string },
): Promise<'ready' | 'stale' | 'busy'>;
export function claimSignalGeneration(
  args: RunArgs & {
    queuedAt?: string;
    budgetMode?: LocalGenerationBudgetMode;
    currentLimits: { batchLimitMicrousd: number; dailyLimitMicrousd: number };
  },
): Promise<{ claimed: boolean; run: SignalGenerationRun }>;
export function isGenerationCatalogFailureCode(code: unknown): boolean;
export function finishSignalGeneration(
  args: RunArgs & {
    token: string;
    outcome: 'completed' | 'failed' | 'unknown';
    result?: unknown;
    chargedMicrousd?: number;
    providerCostMicrousd?: number;
    providerNotInvoked?: true;
    providerRejected?: true;
    errorCode?: string | null;
  },
): Promise<SignalGenerationRun>;
export function cancelSignalGeneration(args: RunArgs): Promise<SignalGenerationRun>;

export function deleteSignalGeneration(args: RunArgs): Promise<{ id: string; deleted: boolean }>;
export function queueSignalGeneration(args: RunArgs): Promise<SignalGenerationRun>;
export function updateSignalGenerationProgress(
  args: RunArgs & {
    token: string;
    phase: 'generating' | 'validating' | 'saving';
  },
): Promise<void>;
export function failQueuedSignalGeneration(
  args: RunArgs & { queuedAt?: string; errorCode?: 'budget_exceeded' },
): Promise<void>;
export function resolveQueuedSignalGeneration(
  args: RunArgs & { queuedAt: string },
): Promise<SignalGenerationRun>;
