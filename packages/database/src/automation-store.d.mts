import type { AutomationConfig } from './automation-contract.mjs';
import type { InsightBudgetCalculation } from './automation-budget-calculation.mjs';
import { AutomationError } from './automation-contract.mjs';
export { AutomationError } from './automation-contract.mjs';
export const settledUnknownDiscoverySql: string;
export interface AutomationDiscoveryBudget {
  version: 1;
  estimatedMicrousd: number;
  batchLimitMicrousd: number;
  dailyLimitMicrousd: number;
  dailyUsedMicrousd: number;
  dailyRemainingMicrousd: number;
  calculation?: InsightBudgetCalculation;
}
export class AutomationBudgetError extends AutomationError {
  budget: AutomationDiscoveryBudget;
  constructor(
    code:
      | 'discovery_batch_budget_exceeded'
      | 'discovery_daily_budget_exceeded'
      | 'insight_batch_budget_exceeded'
      | 'insight_daily_budget_exceeded',
    budget: AutomationDiscoveryBudget,
  );
}
export interface AutomationConfigRecord {
  id: string;
  owner_id: string;
  revision: number;
  config: AutomationConfig;
  enabled: boolean;
  next_run_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
  deleted_at?: Date | string | null;
}
export interface AutomationRun {
  id: string;
  config_id: string;
  owner_id: string;
  config_revision: number;
  snapshot: AutomationConfig;
  config_snapshot: AutomationConfig;
  slot: string;
  trigger: 'manual' | 'scheduled';
  status: 'queued' | 'running' | 'completed' | 'failed' | 'unknown' | 'cancelled';
  phase: string;
  result: Record<string, unknown> | null;
  error_code: string | null;
  lease_token: string | null;
  lease_until: Date | string | null;
  created_at: Date | string;
  started_at: Date | string | null;
  finished_at: Date | string | null;
  budget_day: string | null;
  reserved_microusd: number;
  charged_microusd: number;
  cost_source: 'provider' | 'estimate' | 'reserve' | null;
  publication_status: 'private' | 'published' | 'withdrawn';
  published_at: Date | string | null;
}
export interface AutomationLimits {
  batch: number;
  daily: number;
  reserve?: number;
}
export type AutomationRunView = Pick<
  AutomationRun,
  | 'id'
  | 'status'
  | 'phase'
  | 'result'
  | 'error_code'
  | 'created_at'
  | 'finished_at'
  | 'charged_microusd'
  | 'cost_source'
  | 'publication_status'
> & {
  snapshot: Pick<AutomationConfig, 'name' | 'kind' | 'publicationMode' | 'autoVerify'>;
  insight_estimated_microusd?: number | null;
  reserved_microusd?: number | null;
};
export interface SaveAutomationRequest {
  id: string;
  expectedRevision: number;
  config: AutomationConfig;
  consent: boolean;
}
export interface TriggerAutomationRequest {
  configId: string;
  expectedRevision: number;
  requestId: string;
  consent: boolean;
}
export interface DeleteAutomationRequest {
  id: string;
  expectedRevision: number;
  consent: boolean;
}
export interface DeletedAutomationConfig {
  id: string;
  revision: number;
  deleted_at: Date | string;
}
export function saveAutomationConfig(input: {
  pool: unknown;
  owner: string;
  request: SaveAutomationRequest;
}): Promise<AutomationConfigRecord>;
export function deleteAutomationConfig(input: {
  pool: unknown;
  owner: string;
  request: DeleteAutomationRequest;
}): Promise<DeletedAutomationConfig>;
export type AutomationScheduleMetrics = {
  kind: AutomationConfig['kind'];
  waiting: number;
  oldestWaitSeconds: number;
  budgetSkippedToday: number;
};
export function readAutomationDashboard(input: {
  pool: unknown;
  owner: string;
  includeSchedule?: boolean;
}): Promise<{
  schedule?: AutomationScheduleMetrics[];
  configs: AutomationConfigRecord[];
  runs: AutomationRunView[];
  configDeletionAvailable: boolean;
}>;
export function readRecoverableAutomationImportBatches(input: {
  pool: unknown;
  owner: string;
  batchIds: string[];
}): Promise<{ runId: string; batchId: string; itemId: string | null }[]>;
export function readAutomationRunDetail(input: {
  pool: unknown;
  owner: string;
  id: string;
}): Promise<AutomationRunView>;
export function enqueueAutomation(input: {
  pool: unknown;
  owner: string;
  request: TriggerAutomationRequest;
  beforeEnqueue?: (config: AutomationConfig) => void | Promise<void>;
}): Promise<{ run: AutomationRun; created: boolean }>;
export type ScheduledConfig = { id: string; revision: number };
export type ScheduleCursor = { dueAt: string; id: string };
export function readDueAutomationPage(input: {
  pool: unknown;
  cutoff: string;
  cursor: ScheduleCursor | null;
}): Promise<{ configs: ScheduledConfig[]; next: ScheduleCursor | null }>;
export function enqueuePlannedAutomation(input: {
  pool: unknown;
  plan: ScheduledConfig;
  cutoff: string;
  kinds: AutomationConfig['kind'][];
  allowAutomaticPublication: boolean;
  preparationId: string;
}): Promise<
  | { outcome: 'queued'; owner: string; id: string }
  | { outcome: 'changed' | 'not_ready' | 'expired' | 'active' | 'replayed' }
>;
export function enqueueDueAutomations(input: {
  pool: unknown;
  limit?: number;
  kinds?: AutomationConfig['kind'][];
  allowAutomaticPublication?: boolean;
}): Promise<{ run: AutomationRun; created: boolean }[]>;
export function claimAutomationRun(input: {
  pool: unknown;
  owner: string;
  id: string;
  limits?: AutomationLimits;
}): Promise<AutomationRun | null>;
export function readAutomationRun(input: {
  pool: unknown;
  owner: string;
  id: string;
}): Promise<AutomationRun>;
export function beginSourceDiscovery(input: {
  pool: unknown;
  owner: string;
  id: string;
  token: string;
  estimateMicrousd: number;
  requestReceipt?: { skillVersion: string; sites: string[] };
  limits: Pick<AutomationLimits, 'batch' | 'daily'>;
}): Promise<AutomationDiscoveryBudget>;
export function authorizeTopicInsightBudget(input: {
  pool: unknown;
  owner: string;
  id: string;
  token: string;
  estimateMicrousd: number;
  calculation?: InsightBudgetCalculation;
  limits: Pick<AutomationLimits, 'batch' | 'daily'>;
}): Promise<AutomationDiscoveryBudget>;
export interface TopicInsightHistoryEntry {
  topicIds: string[];
  inputs: { id: string; digest: string; version: number | null; revision: number | null }[];
  citedSignalIds: string[];
  publishedTitle: string | null;
}
export function readTopicInsightHistory(input: {
  pool: unknown;
  owner: string;
  topicIds: string[];
}): Promise<TopicInsightHistoryEntry[]>;
/** False means a competing execution was active and this attempt settled at zero cost. */
export function beginTopicInsightExecution(input: {
  pool: unknown;
  owner: string;
  id: string;
  token: string;
}): Promise<void | false>;
export function readCollectedSourceUrls(input: { pool: unknown; owner: string }): Promise<string[]>;
export function updateAutomationRun(input: {
  pool: unknown;
  owner: string;
  id: string;
  token: string;
  phase: string;
  result: Record<string, unknown>;
  status?: AutomationRun['status'];
  errorCode?: string | null;
  costMicrousd?: number;
  costSource?: 'provider' | 'estimate' | 'reserve';
  expectedPhase?: string;
  expectedResult?: Record<string, unknown>;
}): Promise<AutomationRun>;
export function failAutomationDispatch(input: {
  pool: unknown;
  owner: string;
  id: string;
  preStartReason?: string;
}): Promise<unknown>;
export function rejectAutomaticPublicationBeforeClaim(input: {
  pool: unknown;
  owner: string;
  id: string;
}): Promise<boolean>;
export function rejectInsightTopicsBeforeClaim(input: {
  pool: unknown;
  owner: string;
  id: string;
  errorCode?: 'insight_topic_not_leaf' | 'insight_topic_not_tracked';
}): Promise<boolean>;
export function freezeAutomationInputs(input: {
  pool: unknown;
  owner: string;
  id: string;
  token: string;
  snapshot: { inputs: unknown[]; [key: string]: unknown };
}): Promise<void>;
export function publishAutomationInsight(input: {
  pool: unknown;
  owner: string;
  id: string;
  confirm: boolean;
  overlapConfirmation?: string;
}): Promise<AutomationRun>;
