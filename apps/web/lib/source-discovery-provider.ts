import {
  confirmedRefusal,
  createSignalAiFetch,
  type SignalAiDependencies,
} from './signal-ai-fetch.ts';
import { discoveryRules, discoverySkillVersion } from '@hzense/content/source-discovery-skill';
import type { DiscoverySourceHint } from './source-discovery-hints.ts';
import type { GenerationAccess } from './signal-generation-core.ts';
import { generationCost } from './signal-generation-core.ts';
import type { AutomationConfig } from '../../../packages/database/src/automation-contract.mjs';
import { AiProbeError } from './ai-provider-transport.ts';
import { openRouterOptions, portableJsonSchema } from './ai-model-compatibility.ts';
import { discoveryArticleLimit, discoveryJsonSchema } from './source-discovery-output.ts';
import {
  createDiscoverySearchPlan,
  publicDiscoveryExclusions,
  discoverySearchResultLimit,
  discoveryInputTokens,
  discoveryRequestByteLimit,
} from './source-discovery-plan.ts';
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
export function discoveryEstimate(access: GenerationAccess) {
  // Up to four inference passes. Input allowance includes 24 x 1,000-character
  // excerpts (up to 96K UTF-8 bytes), the bounded 16K request and tool overhead.
  // This remains an estimate, not an enforceable provider-side context/spend cap.
  // Search fee is an estimate, not a contractual provider price cap (reviewed 2026-09-30).
  return (
    generationCost(
      discoveryInputTokens * (discoverySearchLimit + 1),
      discoveryOutputTokens * (discoverySearchLimit + 1),
      access.connection.settings,
    ) +
    7000 * discoverySearchLimit
  );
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
    const timer = setTimeout(() => controller.abort(), 180000);
    let cost: number | null = null,
      called = false;
    let diagnostics: DiscoveryDiagnostics | undefined;
    try {
      const { connection, profile, apiKey } = input.access;
      const transport = createSignalAiFetch(
        {
          baseUrl: connection.base_url,
          apiKey,
          allowedHosts: input.allowedHosts,
          signal: controller.signal,
        },
        dependencies,
        input.canRetry,
      );
      const window = discoveryWindow(input.config, input.now);
      const searchInput = {
        task: '先调用 web_search 搜索原文。逐条核实引用和发布日期，保留每条合格事件。首轮不足时在本次额度内换检索词再搜。',
        maxSearches: discoverySearchLimit,
        topics: input.topics,
        keywords: input.config.discovery.keywords,
        ...window,
        maxSources: input.config.discovery.maxSources,
        searchPlan: createDiscoverySearchPlan(
          input.topics,
          input.now,
          profile.stages.analyze.model_id,
        ),
        excludedSourceUrls: publicDiscoveryExclusions(input.publicKnownUrls ?? []),
      };
      const userMessage = { role: 'user', content: JSON.stringify(searchInput) };
      const request = {
        model: profile.stages.analyze.model_id,
        messages: [{ role: 'system', content: discoveryRules }, userMessage],
        tools: [
          {
            type: 'openrouter:web_search',
            parameters: {
              engine: 'exa',
              mode: 'fast',
              max_uses: discoverySearchLimit,
              max_results: discoveryArticleLimit,
              max_total_results: discoverySearchResultLimit,
              max_characters: 1000,
            },
          },
        ],
        max_tool_calls: discoverySearchLimit,
        // Some routes support tools but reject forced tool choice. Keep auto
        // portable; parseDiscoveryResponse still requires search evidence.
        tool_choice: 'auto',
        response_format: {
          type: 'json_schema',
          json_schema: {
            name: 'source_discovery',
            strict: true,
            schema: portableJsonSchema(discoveryJsonSchema),
          },
        },
        // Endpoint-level strict output support varies. Repair syntax upstream
        // within this request; local schema and search evidence checks still apply.
        plugins: [{ id: 'response-healing' }],
        max_tokens: discoveryOutputTokens,
        stream: false,
      };
      if (Buffer.byteLength(JSON.stringify(request), 'utf8') > discoveryRequestByteLimit)
        throw new Error('discovery_input_too_large');
      const options = await openRouterOptions(
        connection.base_url,
        profile.stages.analyze.model_id,
        transport,
        ['tools', 'structured'],
        { inputTokens: discoveryInputTokens, outputTokens: discoveryOutputTokens },
      );
      const routedRequest = { ...request, ...options };
      let serializedRequest = JSON.stringify(routedRequest);
      if (Buffer.byteLength(serializedRequest, 'utf8') > discoveryRequestByteLimit)
        throw new Error('discovery_input_too_large');
      // Fit optional hints into the final wire envelope without displacing the search plan or exclusions.
      const hints = input.registeredSources;
      let sentHints: readonly DiscoverySourceHint[] = [];
      for (let count = hints.length; count > 0; count--) {
        userMessage.content = JSON.stringify({
          ...searchInput,
          registeredSources: hints.slice(0, count),
        });
        const candidate = JSON.stringify(routedRequest);
        if (Buffer.byteLength(candidate, 'utf8') <= discoveryRequestByteLimit) {
          serializedRequest = candidate;
          sentHints = hints.slice(0, count);
          break;
        }
      }
      const requestReceipt: DiscoveryRequestReceipt = {
        skillVersion: discoverySkillVersion,
        sites: [...new Set(sentHints.flatMap(({ hosts }) => hosts))],
      };
      await input.beforeCall(requestReceipt);
      called = true;
      // Raw compatible transport is intentional: SDK tool conversion must not strip the
      // OpenRouter-owned server tool, annotations, search usage or account cost receipt.
      const response = await transport(
        `${connection.base_url.replace(/\/$/, '')}/chat/completions`,
        { method: 'POST', body: serializedRequest },
      );
      cost = await readApiCostMicrousd(response, connection.base_url);
      const body: unknown = await response.json();
      diagnostics = readDiscoveryDiagnostics(body);
      const result = parseDiscoveryResponse(
        body,
        input.config,
        window,
        input.knownUrls,
        input.knownEvents,
      );
      return {
        result,
        requestReceipt,
        diagnostics,
        costMicrousd: cost ?? discoveryEstimate(input.access),
        costSource: cost === null ? ('estimate' as const) : ('provider' as const),
      };
    } catch (error) {
      if (called && error instanceof AiProbeError && error.providerCostMicrousd != null)
        cost = error.providerCostMicrousd;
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
