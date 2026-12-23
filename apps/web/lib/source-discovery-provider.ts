import {
  confirmedRefusal,
  createSignalAiFetch,
  type SignalAiDependencies,
} from './signal-ai-fetch.ts';
import { discoveryToolChoice } from './source-discovery-routing.ts';
import { prepareDiscoveryRequests } from './source-discovery-requests.ts';
import type { DiscoverySourceHint } from './source-discovery-hints.ts';
import type { GenerationAccess } from './signal-generation-core.ts';
import { generationCost } from './signal-generation-core.ts';
import type { AutomationConfig } from '../../../packages/database/src/automation-contract.mjs';
import { AiProbeError } from './ai-provider-transport.ts';
import { openRouterOptions } from './ai-model-compatibility.ts';
import { discoveryToolSearchLimit, discoveryInputTokens } from './source-discovery-plan.ts';
import { readApiCostMicrousd } from './ai-response-cost.ts';
import {
  readDiscoveryDiagnostics,
  type DiscoveryDiagnostics,
} from './source-discovery-diagnostics.ts';
import {
  type DiscoveryKnownEvent,
  discoveryOutputTokens,
  discoverySearchLimit,
  discoveryWindow,
  parseDiscoveryResponse,
} from './source-discovery-core.ts';

export interface DiscoveryRequestReceipt {
  skillVersion: string;
  sites: string[];
}

const rejectedRequestStatuses = [400, 401, 402, 403, 404, 405, 413, 415, 422, 429];

export class DiscoveryFailure extends Error {
  readonly code: string;
  readonly called: boolean;
  readonly costMicrousd: number | null;
  readonly diagnostics: DiscoveryDiagnostics | undefined;
  readonly rejectedHttpStatus: number | undefined;
  constructor(
    code: string,
    called = false,
    costMicrousd: number | null = null,
    diagnostics?: DiscoveryDiagnostics,
    rejectedHttpStatus?: number,
  ) {
    super(code);
    this.code = code;
    this.called = called;
    this.costMicrousd = costMicrousd;
    this.diagnostics = diagnostics;
    this.rejectedHttpStatus =
      code === 'provider_rejected' &&
      costMicrousd === null &&
      typeof rejectedHttpStatus === 'number' &&
      Number.isInteger(rejectedHttpStatus) &&
      rejectedRequestStatuses.includes(rejectedHttpStatus)
        ? rejectedHttpStatus
        : undefined;
  }
}
export function assertDiscoveryConnection(access: GenerationAccess) {
  const stage = access.profile.stages.analyze;
  if (
    access.connection.protocol !== 'openai-compatible' ||
    access.connection.base_url.replace(/\/$/, '') !== 'https://openrouter.ai/api/v1' ||
    stage.connection_id !== access.connection.id ||
    stage.connection_revision !== access.connection.revision
  )
    throw new DiscoveryFailure('discovery_connection_unsupported');
}
const searchMicrousd = 7000;
const discoveryTimeoutMs = 180_000;
const minimumPresearchTimeMs = 5_000;
export function discoveryEstimate(access: GenerationAccess) {
  // At most three inference passes in the tool loop and one with pre-fetched results.
  // This remains an estimate, not an enforceable provider-side context/spend cap.
  // Search fee is an estimate, not a contractual provider price cap (reviewed 2026-09-30).
  return (
    generationCost(
      discoveryInputTokens * (discoverySearchLimit + 1),
      discoveryOutputTokens * (discoverySearchLimit + 1),
      access.connection.settings,
    ) +
    searchMicrousd * discoverySearchLimit
  );
}
type Fallback = NonNullable<DiscoveryDiagnostics['fallback']>;

// A valid, ungrounded response may be replaced, never reused. Contradictory
// citations/counts, ambiguous transport errors and malformed envelopes are final.
function fallbackReceipt(
  error: unknown,
  toolChoice: 'auto' | 'required',
  diagnostics: DiscoveryDiagnostics | undefined,
  cost: number | null,
): Fallback | undefined {
  if (
    error instanceof AiProbeError &&
    confirmedRefusal(error) &&
    toolChoice === 'required' &&
    (error.toolChoiceRejected || error.reason === 'no_matching_provider') &&
    error.httpStatus !== undefined &&
    [400, 404, 422].includes(error.httpStatus)
  ) {
    return {
      reason: 'unsupported_tool_choice',
      outcome: 'failed',
      httpStatus: error.httpStatus,
      firstResponseId: null,
      firstCostMicrousd: cost,
    };
  }
  if (
    error instanceof Error &&
    error.message === 'discovery_search_unconfirmed' &&
    diagnostics &&
    (diagnostics.searchCountStatus === 'missing' || diagnostics.searchCountStatus === 'zero') &&
    !diagnostics.annotationCount
  ) {
    return {
      reason: diagnostics.searchCountStatus === 'zero' ? 'zero_search' : 'missing_evidence',
      outcome: 'failed',
      firstResponseId: diagnostics.responseId,
      firstCostMicrousd: cost,
      firstSearchCountStatus: diagnostics.searchCountStatus,
      firstAnnotationCount: diagnostics.annotationCount,
    };
  }
}

async function canPresearch(
  fallback: Fallback,
  remaining: number,
  outOfTime: () => boolean,
  canRetry?: () => Promise<boolean>,
): Promise<boolean> {
  if (fallback.firstCostMicrousd === null && fallback.reason !== 'unsupported_tool_choice')
    fallback.outcome = 'skipped_cost';
  else if (remaining < 0) fallback.outcome = 'skipped_budget';
  else if (outOfTime()) fallback.outcome = 'skipped_timeout';
  else {
    const active = canRetry && (await canRetry().catch(() => false));
    if (!active) fallback.outcome = 'skipped_lease';
    else if (outOfTime()) fallback.outcome = 'skipped_timeout';
    else return true;
  }
  return false;
}

export function createDiscoveryInvoker(dependencies: SignalAiDependencies = {}) {
  return async (input: {
    access: GenerationAccess;
    config: AutomationConfig;
    now: Date | string;
    topics: { id: string; name: string }[];
    registeredSources: readonly DiscoverySourceHint[];
    knownUrls: string[];
    publicKnownUrls?: string[];
    knownEvents?: readonly DiscoveryKnownEvent[];
    allowedHosts: readonly string[];
    beforeCall(receipt: DiscoveryRequestReceipt): Promise<void>;
    canRetry?: () => Promise<boolean>;
  }) => {
    assertDiscoveryConnection(input.access);
    if (!input.access.apiKey || !input.config.discovery)
      throw new DiscoveryFailure('invalid_discovery_configuration');
    const controller = new AbortController();
    const deadline = Date.now() + discoveryTimeoutMs;
    const outOfTime = () =>
      controller.signal.aborted || deadline - Date.now() < minimumPresearchTimeMs;
    const timer = setTimeout(() => controller.abort(), discoveryTimeoutMs);
    let cost: number | null = null,
      called = false;
    let diagnostics: DiscoveryDiagnostics | undefined;
    try {
      const { connection, profile, apiKey } = input.access;
      const model = profile.stages.analyze.model_id;
      const transport = createSignalAiFetch(
        {
          baseUrl: connection.base_url,
          apiKey,
          requestPurpose: 'source-discovery',
          discoveryModelId: model,
          allowedHosts: input.allowedHosts,
          signal: controller.signal,
        },
        dependencies,
        input.canRetry,
      );
      const window = discoveryWindow(input.config, input.now);
      const prepare = prepareDiscoveryRequests(input, model, input.config.discovery, window);
      const options = await openRouterOptions(
        connection.base_url,
        model,
        transport,
        ['tools', 'structured'],
        { inputTokens: discoveryInputTokens, outputTokens: discoveryOutputTokens },
      );
      const toolChoice = await discoveryToolChoice(connection.base_url, model, transport);
      if (controller.signal.aborted) throw new AiProbeError('timeout');
      const requests = prepare(toolChoice, options ?? {});
      const reserved = discoveryEstimate(input.access);
      const fallbackEstimate =
        generationCost(discoveryInputTokens, discoveryOutputTokens, connection.settings) +
        searchMicrousd;

      // One admission, identity and deadline cover both paths. Never replay a
      // paid POST: a fallback sends a distinct, program-directed search instead.
      const execute = async (payload: string, limit: number) => {
        let amount: number | null = null;
        let receipt: DiscoveryDiagnostics | undefined;
        try {
          const response = await transport(
            `${connection.base_url.replace(/\/$/, '')}/chat/completions`,
            { method: 'POST', body: payload },
          );
          amount = await readApiCostMicrousd(response, connection.base_url);
          const body: unknown = await response.json();
          receipt = { ...readDiscoveryDiagnostics(body, limit), toolChoice };
          const result = parseDiscoveryResponse(
            body,
            input.config,
            window,
            input.knownUrls,
            input.knownEvents,
            limit,
          );
          return { ok: true as const, result, amount, receipt };
        } catch (error) {
          if (error instanceof AiProbeError && error.providerCostMicrousd != null)
            amount = error.providerCostMicrousd;
          return { ok: false as const, error, amount, receipt };
        }
      };
      await input.beforeCall(requests.requestReceipt);
      called = true;
      let attempt = await execute(requests.first, discoveryToolSearchLimit);
      cost = attempt.amount;
      diagnostics = attempt.receipt;
      let estimate = reserved;
      if (!attempt.ok) {
        const fallback = fallbackReceipt(attempt.error, toolChoice, diagnostics, cost);
        if (!fallback) throw attempt.error;
        const noResponse = { ...readDiscoveryDiagnostics(null), toolChoice };
        delete noResponse.outputFormat;
        delete noResponse.outputIssue;
        diagnostics = { ...(diagnostics ?? noResponse), fallback };
        estimate = (cost ?? 0) + fallbackEstimate;
        if (!(await canPresearch(fallback, reserved - estimate, outOfTime, input.canRetry)))
          throw attempt.error;

        attempt = await execute(requests.fallback, 1);
        if (attempt.ok) fallback.outcome = 'confirmed';
        else if (attempt.error instanceof AiProbeError && attempt.error.httpStatus !== undefined)
          fallback.secondHttpStatus = attempt.error.httpStatus;
        diagnostics = { ...(attempt.receipt ?? noResponse), fallback };
        // A missing second receipt is not a zero-cost search. Preserve the
        // reservation on an unknown outcome and retain the first amount for audit.
        if (attempt.amount !== null) cost = (cost ?? 0) + attempt.amount;
        else if (
          attempt.ok ||
          !(attempt.error instanceof AiProbeError && confirmedRefusal(attempt.error))
        )
          cost = null;
        if (!attempt.ok) throw attempt.error;
      }
      return {
        result: attempt.result,
        requestReceipt: requests.requestReceipt,
        diagnostics: diagnostics ?? attempt.receipt,
        costMicrousd: cost ?? estimate,
        costSource: cost === null ? ('estimate' as const) : ('provider' as const),
      };
    } catch (error) {
      const code =
        error instanceof Error &&
        [
          'discovery_search_unconfirmed',
          'discovery_invalid_output',
          'discovery_provider_error',
          'discovery_output_truncated',
          'discovery_input_too_large',
          'capability_failed',
          'invalid_model',
          'provider_rejected',
          'timeout',
          'stale_attempt',
          'discovery_batch_budget_exceeded',
          'discovery_daily_budget_exceeded',
          'not_configured',
        ].includes(error.message)
          ? error.message
          : 'discovery_unavailable';
      // Only explicit pre-execution HTTP rejections can release a reservation.
      // Timeouts, server failures and HTTP-200 error envelopes may follow paid work.
      // Keep this separate from a provider cost receipt: zero is accounting policy,
      // not an amount returned by the provider.
      const rejectedHttpStatus =
        cost === null &&
        error instanceof AiProbeError &&
        confirmedRefusal(error) &&
        rejectedRequestStatuses.includes(error.httpStatus ?? 0)
          ? error.httpStatus
          : undefined;
      throw new DiscoveryFailure(code, called, cost, diagnostics, rejectedHttpStatus);
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  };
}
export const invokeSourceDiscovery = createDiscoveryInvoker();
