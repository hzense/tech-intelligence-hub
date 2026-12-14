import 'server-only';
import { aiStageAccess } from './admin-ai';
import { assertTrackedInsightTopics, readTrackedInsightTopics } from './insight-topics';
import { readAiBackendConfiguration } from '../admin-ai-core';
import { readTaskPublicSignals } from './task-public-signals';
import {
  createInsightSnapshot,
  insightResponseSchema,
  selectInsightSignals,
  prepareInsightCandidates,
  type TopicInsightResult,
} from '../topic-insight-core';
import { insightSystemPrompt, invokeTopicInsight } from '../topic-insight-provider';
import { activeInsightHistory, insightCoverage } from '../topic-insight-coverage';
import { estimateGenerationTokens } from '../../../../packages/ingestion/src/signal-generation-contract.mjs';
import { generationCost } from '../signal-generation-core';
import { readInsightModelCapacity } from '../topic-insight-capacity';
import {
  authorizeTopicInsightBudget,
  readTopicInsightHistory,
} from '../../../../packages/database/src/automation-store.mjs';
import { automationLimits } from './automation-limits';
import { automationPool, freezeAutomationInputs } from './automation-store-access';

interface InsightRun {
  id: string;
  owner_id: string;
  created_at: string | Date;
  lease_token: string | null;
  config_snapshot: {
    insightWindowDays?: number;
    topicIds: string[];
    profileId: string | null;
    profileRevision: number | null;
  };
}
/** Invoked only by the claimed automation worker; no HTTP or page may invoke AI directly. */
export async function executeTopicInsight(owner: string, run: InsightRun) {
  if (owner !== run.owner_id || process.env.HZENSE_AUTOMATION_ENABLED !== '1')
    throw new Error('not_configured');
  const config = run.config_snapshot;
  if (!config.profileId || !config.profileRevision) throw new Error('profile_not_ready');
  const signals = await readTaskPublicSignals().catch(() => {
    throw new Error('insight_evidence_unavailable');
  });
  const end = new Date(run.created_at);
  const legacy = config.topicIds.length > 0;
  if (legacy) await assertTrackedInsightTopics(config.topicIds, signals);
  const tracked = legacy
    ? []
    : await readTrackedInsightTopics(signals).catch(() => {
        throw new Error('insight_evidence_unavailable');
      });
  const selection = legacy
    ? null
    : prepareInsightCandidates(signals, tracked, end, config.insightWindowDays);
  const input = selection ?? selectInsightSignals(signals, config.topicIds, end);
  if (
    input.signals.length < 2 ||
    config.topicIds.some((id) => !input.signals.some((s) => s.topics.includes(id)))
  )
    throw new Error('insight_insufficient_evidence');
  const previous = await readTopicInsightHistory({
    pool: automationPool,
    owner,
    topicIds: selection?.candidates.map((topic) => topic.id) ?? config.topicIds,
  }).catch(() => {
    throw new Error('insight_evidence_unavailable');
  });
  const snapshot = createInsightSnapshot(signals);
  const history = activeInsightHistory(previous, snapshot);
  const candidates = selection?.candidates.flatMap((topic) => {
    const coverage = insightCoverage(history, [topic.id], topic.signalIds);
    return coverage ? [{ ...topic, ...coverage }] : [];
  });
  const scoped = legacy
    ? insightCoverage(
        history,
        config.topicIds,
        input.signals.map((s) => s.id),
      )
    : undefined;
  if (candidates?.length === 0 || scoped === null) throw new Error('insight_no_new_evidence');
  const retained = candidates && new Set(candidates.flatMap((topic) => topic.signalIds));
  const evidence = input.signals.filter((s) => !retained || retained.has(s.id));
  const access = await aiStageAccess(config.profileId, config.profileRevision, 'analyze', true);
  const stage = access.profile.stages.analyze;
  const declaredMaxOutputTokens =
    new URL(access.connection.base_url).hostname !== 'openrouter.ai' &&
    access.connection.settings.output_price_microusd_per_million > 0
      ? readInsightModelCapacity(
          process.env.HZENSE_INSIGHT_MODEL_CAPACITIES,
          access.connection.id,
          access.connection.revision,
          stage.model_id,
        )
      : undefined;
  const topicSignals = candidates?.map((topic) => ({
    id: topic.id,
    signalIds: new Set(topic.signalIds),
  }));
  const prompt = JSON.stringify({
    windowStart: input.windowStart,
    windowEnd: input.windowEnd,
    ...(candidates ? { candidates } : { topicIds: config.topicIds, ...scoped }),
    untrusted_signals: evidence.map((s) => ({
      id: s.id,
      title: s.title,
      summary: s.summary,
      analysis: s.analysis ?? '',
      occurred_at: s.occurred_at,
      topics:
        topicSignals?.filter((topic) => topic.signalIds.has(s.id)).map((topic) => topic.id) ??
        s.topics,
      people: s.public_people ?? [],
      organizations: s.public_organizations ?? [],
      sources: s.public_sources ?? [],
    })),
  });
  const framing =
    insightSystemPrompt(stage.prompt, !!candidates) +
    JSON.stringify(insightResponseSchema(evidence, candidates));
  const inputTokens = estimateGenerationTokens(prompt) + estimateGenerationTokens(framing) + 2048;
  // Tokenizers differ by provider. Budget the serialized text by UTF-8 bytes
  // plus message overhead; keep the normal token estimate for context selection.
  const budgetInputTokens = Math.max(
    inputTokens,
    Buffer.byteLength(prompt) + Buffer.byteLength(framing) + 2048,
  );
  if (inputTokens > 100000) throw new Error('insight_input_too_large');
  if (!access.apiKey) throw new Error('connection_unavailable');
  if (!run.lease_token) throw new Error('stale_attempt');
  const frozenInputs = evidence.map(snapshot.fingerprint);
  const byId = new Map(frozenInputs.map((s) => [s.id, s]));
  const options = candidates?.map((topic) => ({
    topicId: topic.id,
    inputs: topic.signalIds.map((id) => byId.get(id)!),
  }));
  await freezeAutomationInputs(owner, run.id, run.lease_token, {
    ...(options
      ? { selectionMode: 'ai', inputs: options }
      : { inputs: frozenInputs, topicIds: config.topicIds }),
    windowStart: input.windowStart,
    windowEnd: input.windowEnd,
  });
  const limits = automationLimits();
  const token = run.lease_token;
  let prices = access.connection.settings;
  let requestFee = 0;
  let reserved = 0;
  const generated = await invokeTopicInsight({
    connection: access.connection,
    stage,
    apiKey: access.apiKey,
    allowedHosts: readAiBackendConfiguration(process.env).allowedHosts,
    prompt,
    inputTokens,
    async authorizeBudget(outputTokens, quote) {
      if (quote) {
        prices = {
          ...prices,
          input_price_microusd_per_million: quote.inputMicrousdPerMillion,
          output_price_microusd_per_million: quote.outputMicrousdPerMillion,
        };
        requestFee = quote.requestMicrousd ?? 0;
      }
      const estimateMicrousd = generationCost(budgetInputTokens, outputTokens, prices) + requestFee;
      const decision = await authorizeTopicInsightBudget({
        pool: automationPool,
        owner,
        id: run.id,
        token,
        estimateMicrousd,
        calculation: {
          inputTokens: budgetInputTokens,
          outputTokens,
          inputPriceMicrousdPerMillion: prices.input_price_microusd_per_million,
          outputPriceMicrousdPerMillion: prices.output_price_microusd_per_million,
          requestFeeMicrousd: requestFee,
        },
        limits,
      });
      reserved = decision.estimatedMicrousd;
    },
    ...(declaredMaxOutputTokens !== undefined ? { declaredMaxOutputTokens } : {}),
    inputSignals: evidence,
    ...(candidates && { candidates }),
    ...(scoped?.newSignalIds && { newSignalIds: scoped.newSignalIds }),
  });
  const choice = generated.selection;
  const chosen = options?.find((item) => item.topicId === choice?.topicId);
  if (candidates && !chosen) throw new Error('invalid_insight');
  const result: TopicInsightResult = {
    kind: 'topic_insight',
    topicIds: chosen ? [chosen.topicId] : config.topicIds,
    ...(choice && { selectionReason: choice.reason }),
    windowStart: input.windowStart,
    windowEnd: input.windowEnd,
    generatedAt: new Date().toISOString(),
    inputs: chosen?.inputs ?? frozenInputs,
    report: generated.report,
  };
  // A confirmed provider receipt takes precedence over usage telemetry, which
  // may be absent or malformed even when the response was already charged.
  if (Number.isSafeInteger(generated.providerCostMicrousd) && generated.providerCostMicrousd! >= 0)
    return {
      result,
      costMicrousd: generated.providerCostMicrousd!,
      costSource: 'provider' as const,
    };
  try {
    if (
      [generated.inputTokens, generated.outputTokens].some(
        (tokens) =>
          tokens !== undefined && tokens !== null && (!Number.isSafeInteger(tokens) || tokens < 0),
      )
    )
      throw new Error('invalid_usage');
    if (generated.inputTokens != null && generated.outputTokens != null)
      return {
        result,
        costMicrousd:
          generationCost(generated.inputTokens, generated.outputTokens, prices) + requestFee,
        costSource: 'estimate' as const,
      };
  } catch {
    // The report validated; the ledger still needs reconciliation. Keep the report
    // even if the usage or estimate cannot be represented.
    return { result, costMicrousd: undefined, costSource: 'reserve' as const };
  }
  return {
    result,
    costMicrousd: reserved,
    costSource: 'reserve' as const,
  };
}
