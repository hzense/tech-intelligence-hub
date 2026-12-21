import 'server-only';
import { aiStageAccess } from './admin-ai';
import { getSignalEntries, getSourceRegistryAndTaxonomy } from '../seed-runtime';
import { discoveryTopics } from '../source-discovery-core';
import { selectDiscoverySourceHints } from '../source-discovery-hints';
import { unavailableDiscoveryTopics } from '../source-discovery-topics';
import { editorialTopicOptions } from './editorial-topics';
import { readAiBackendConfiguration } from '../admin-ai-core';
import { automationPool } from './automation-store-access';
import { automationLimits } from './automation-limits';
import * as store from '../../../../packages/database/src/automation-store.mjs';
import { normalizeAutomationConfig } from '../../../../packages/database/src/automation-contract.mjs';
import {
  DiscoveryFailure,
  type DiscoveryRequestReceipt,
  discoveryEstimate,
  invokeSourceDiscovery,
} from '../source-discovery-provider';

/** No URL is accepted from model memory. The paid call has an atomic one-way phase fence. */
export async function discoverSources(owner: string, id: string): Promise<string[]> {
  const run = await store.readAutomationRun({ pool: automationPool, owner, id });
  if (run.status !== 'running' || !run.lease_token) throw new Error('stale_attempt');
  const config = normalizeAutomationConfig(run.snapshot);
  if (!config.discovery) return config.sourceUrls;
  if (run.phase !== 'preparing') throw new Error('stale_attempt');
  let admitted = false;
  let budget: store.AutomationDiscoveryBudget | undefined;
  let budgetRejected = false;
  let missingTopics: Array<{ id: string; name: string }> = [];
  let sent: DiscoveryRequestReceipt | undefined;
  let receipt: Awaited<ReturnType<typeof invokeSourceDiscovery>> | undefined;
  try {
    const [access, { sources, taxonomy }, signals, previousUrls, publishableTopics] =
      await Promise.all([
        aiStageAccess(config.profileId!, config.profileRevision!, 'analyze', true),
        getSourceRegistryAndTaxonomy(),
        getSignalEntries(),
        store.readCollectedSourceUrls({ pool: automationPool, owner }),
        editorialTopicOptions(),
      ]);
    const selected = discoveryTopics(config.topicIds, taxonomy.topics);
    // Do not pay to discover a domain that generation/publication cannot classify.
    // Keep the complete requested scope; a stale database projection must be synced,
    // not silently replaced by the narrower enabled catalog.
    missingTopics = unavailableDiscoveryTopics(selected, publishableTopics);
    if (missingTopics.length) throw new Error('discovery_topics_not_ready');
    const estimateMicrousd = discoveryEstimate(access);
    const limits = automationLimits();
    const completion = await invokeSourceDiscovery({
      access,
      config,
      now: run.created_at,
      topics: selected,
      registeredSources: selectDiscoverySourceHints(
        sources,
        selected,
        taxonomy.topics,
        config.discovery.keywords,
        run.created_at,
        signals,
      ),
      knownEvents: signals.map((signal) => ({
        title: signal.title,
        publishedAt: signal.occurred_at.slice(0, 10),
        organizations: (signal.public_organizations ?? []).map(({ name }) => name),
      })),
      publicKnownUrls: signals.flatMap((s) => (s.public_sources ?? []).map((source) => source.url)),
      knownUrls: [
        ...previousUrls,
        ...signals.flatMap((s) => (s.public_sources ?? []).map((source) => source.url)),
      ],
      allowedHosts: readAiBackendConfiguration(process.env).allowedHosts,
      canRetry: async () => {
        const current = await store.readAutomationRun({ pool: automationPool, owner, id });
        return (
          current.status === 'running' &&
          current.phase === (admitted ? 'discovering' : 'preparing') &&
          current.lease_token === run.lease_token &&
          current.lease_until !== null &&
          new Date(current.lease_until).getTime() > Date.now()
        );
      },
      beforeCall: async (requestReceipt) => {
        try {
          // Reserve this model's estimate under the shared daily-budget lock,
          // atomically with the one-way paid-call fence.
          budget = await store.beginSourceDiscovery({
            pool: automationPool,
            owner,
            id,
            token: run.lease_token!,
            estimateMicrousd,
            requestReceipt,
            limits,
          });
        } catch (error) {
          // The provider adapter wraps errors; capture only typed, safe budget
          // numbers before that wrapper so a refusal remains actionable.
          if (error instanceof store.AutomationBudgetError) {
            budget = error.budget;
            budgetRejected = true;
          }
          throw error;
        }
        sent = requestReceipt;
        admitted = true;
      },
    });
    receipt = completion;
    // A nonempty response with no valid articles is a validation failure, not
    // an empty search. Valid but already-collected sources remain a normal
    // no-new-sources outcome. Keep the paid receipt before throwing so the
    // failure path persists item diagnostics and settles the original charge.
    if (
      completion.result.articles.length === 0 &&
      completion.result.rejected > 0 &&
      completion.result.duplicates === 0
    )
      throw new Error('discovery_all_sources_rejected');
    await store.updateAutomationRun({
      pool: automationPool,
      owner,
      id,
      token: run.lease_token,
      phase: 'sources_discovered',
      result: {
        ...(budget ? { discoveryBudget: budget } : {}),
        discoveryRequest: completion.requestReceipt,
        discovery: completion.result,
        discoveryDiagnostics: completion.diagnostics,
        discoveryCostMicrousd: completion.costMicrousd,
        discoveryCostSource: completion.costSource,
      },
    });
    return completion.result.articles.map((article) => article.url);
  } catch (error) {
    // Budget refusals are already final, including $0 settlement, in the same
    // transaction that checked admission. Never write a second outcome.
    if (budgetRejected) throw error;
    // Do not overwrite another execution's receipt when a duplicate fails its fence.
    if (error instanceof Error && error.message === 'stale_attempt') throw error;
    const called = admitted || (error instanceof DiscoveryFailure && error.called);
    const cost =
      receipt?.costMicrousd ?? (error instanceof DiscoveryFailure ? error.costMicrousd : null);
    // Only a typed HTTP refusal is known not to have been admitted. A generic
    // provider_rejected string also covered 5xx historically and is not proof.
    // Keep any actual provider charge; policy-zero is not a provider receipt.
    const rejectedHttpStatus =
      cost === null && error instanceof DiscoveryFailure ? error.rejectedHttpStatus : undefined;
    const rejectedWithoutCharge = rejectedHttpStatus !== undefined;
    const code =
      error instanceof Error &&
      [
        'discovery_search_unconfirmed',
        'discovery_invalid_output',
        'discovery_provider_error',
        'discovery_output_truncated',
        'discovery_input_too_large',
        'discovery_all_sources_rejected',
        'discovery_connection_unsupported',
        'capability_failed',
        'invalid_model',
        'provider_rejected',
        'timeout',
        'budget_exceeded',
        'discovery_batch_budget_exceeded',
        'discovery_daily_budget_exceeded',
        'not_configured',
        'discovery_topic_invalid',
        'discovery_topics_not_ready',
        'profile_not_ready',
        'revision_conflict',
      ].includes(error.message)
        ? error.message
        : 'discovery_unavailable';
    await store.updateAutomationRun({
      pool: automationPool,
      owner,
      id,
      token: run.lease_token,
      phase: rejectedWithoutCharge ? 'discovery_rejected' : 'discovery_failed',
      result: {
        ...(budget ? { discoveryBudget: budget } : {}),
        ...(sent ? { discoveryRequest: sent } : {}),
        ...(missingTopics.length ? { discoveryMissingTopics: missingTopics } : {}),
        ...(receipt
          ? {
              discovery: receipt.result,
              discoveryDiagnostics: receipt.diagnostics,
              discoveryCostMicrousd: receipt.costMicrousd,
              discoveryCostSource: receipt.costSource,
            }
          : error instanceof DiscoveryFailure && error.diagnostics
            ? { discoveryDiagnostics: error.diagnostics }
            : {}),
        ...(rejectedWithoutCharge
          ? {
              discoveryRejection: {
                version: 1,
                httpStatus: rejectedHttpStatus,
                accounting: 'request_rejected',
              },
            }
          : {}),
      },
      status: called && cost === null && !rejectedWithoutCharge ? 'unknown' : 'failed',
      errorCode: code,
      ...(!called ? { expectedPhase: 'preparing' as const } : {}),
      ...(cost !== null
        ? { costMicrousd: cost, costSource: receipt?.costSource ?? ('provider' as const) }
        : !called || rejectedWithoutCharge
          ? { costMicrousd: 0, costSource: 'estimate' as const }
          : {}),
    });
    throw new Error(code);
  }
}
