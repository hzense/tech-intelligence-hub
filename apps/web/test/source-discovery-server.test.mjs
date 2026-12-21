import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { URL, fileURLToPath } from 'node:url';
import { Buffer } from 'node:buffer';
import { build } from 'esbuild';

const diagnostics = {
  version: 1,
  responseId: 'gen-synthetic-receipt',
  searchRequests: 0,
  searchCountStatus: 'zero',
  finishReason: 'stop',
  choiceCount: 1,
  annotationCount: 0,
  providerError: false,
  providerErrorCode: null,
};

test('discovery server persists safe receipts without replaying a paid search', async (t) => {
  const source = await readFile(
    new URL('../lib/server/source-discovery.ts', import.meta.url),
    'utf8',
  );
  const mocks = {
    'server-only': '',
    './admin-ai': 'export async function aiStageAccess(){return {}}',
    '../seed-runtime': `
      export async function getSignalEntries(){return globalThis.__discoveryServer.signals}
      export async function getSourceRegistryAndTaxonomy(){return globalThis.__discoveryServer.registry}
    `,
    '../source-discovery-core':
      'export function discoveryTopics(){return globalThis.__discoveryServer.selectedTopics}',
    '../source-discovery-topics': await readFile(
      new URL('../lib/source-discovery-topics.ts', import.meta.url),
      'utf8',
    ),
    './editorial-topics':
      'export async function editorialTopicOptions(){return globalThis.__discoveryServer.publishableTopics}',
    '../admin-ai-core':
      "export function readAiBackendConfiguration(){return {allowedHosts:['openrouter.ai']}}",
    './automation-store-access': 'export const automationPool={};',
    './automation-limits':
      'export function automationLimits(){return globalThis.__discoveryServer.limits}',
    '../../../../packages/database/src/automation-contract.mjs':
      'export function normalizeAutomationConfig(value){return value}',
    '../../../../packages/database/src/automation-store.mjs': `
      export class AutomationBudgetError extends Error {
        constructor(code,budget){super(code);this.budget=budget}
      }
      export async function readAutomationRun(){return structuredClone(globalThis.__discoveryServer.run)}
      export async function readCollectedSourceUrls(){return ['https://example.com/collected']}
      export async function beginSourceDiscovery(args){
        const f=globalThis.__discoveryServer;f.fenceAttempts++;
        f.fenceArgs=args;
        if(f.fenceError)throw Error(f.fenceError);
        if(f.run.phase!=='preparing')throw Error('stale_attempt');
        const budget={version:1,estimatedMicrousd:args.estimateMicrousd,
          batchLimitMicrousd:args.limits.batch,dailyLimitMicrousd:args.limits.daily,
          dailyUsedMicrousd:f.dailyUsed,dailyRemainingMicrousd:Math.max(0,args.limits.daily-f.dailyUsed)};
        const code=args.estimateMicrousd>args.limits.batch?'discovery_batch_budget_exceeded':
          args.estimateMicrousd>budget.dailyRemainingMicrousd?'discovery_daily_budget_exceeded':null;
        if(code){
          Object.assign(f.run,{status:'failed',phase:'discovery_failed',error_code:code,
            charged_microusd:0,cost_source:'estimate',lease_token:null,result:{discoveryBudget:budget}});
          throw new AutomationBudgetError(code,budget);
        }
        f.run.reserved_microusd=args.estimateMicrousd;
        f.run.phase='discovering';
        return budget;
      }
      export async function updateAutomationRun(args){
        const f=globalThis.__discoveryServer;
        if(args.expectedPhase && f.run.phase!==args.expectedPhase)throw Error('stale_attempt');
        f.updates.push(structuredClone(args));
        if(f.updateErrors.length)throw Error(f.updateErrors.shift());
        f.run.result=args.result;f.run.phase=args.phase;f.run.status=args.status??f.run.status;
        if(args.costMicrousd!==undefined)f.run.charged_microusd=args.costMicrousd;
        if(args.costSource!==undefined)f.run.cost_source=args.costSource;
        return structuredClone(f.run);
      }
    `,
    '../source-discovery-provider': `
      export class DiscoveryFailure extends Error {
        constructor(code,called=false,costMicrousd=null,diagnostics,rejectedHttpStatus){
          super(code);this.code=code;this.called=called;this.costMicrousd=costMicrousd;this.diagnostics=diagnostics;
          if(code==='provider_rejected'&&costMicrousd===null&&[400,401,402,403,404,405,413,415,422,429].includes(rejectedHttpStatus))this.rejectedHttpStatus=rejectedHttpStatus;
        }
      }
      export function discoveryEstimate(){return globalThis.__discoveryServer.estimate}
      export async function invokeSourceDiscovery(input){
        const f=globalThis.__discoveryServer;f.invocations++;f.knownUrls=input.knownUrls;f.publicKnownUrls=input.publicKnownUrls;
        f.canRetry=input.canRetry;
        f.registeredSources=input.registeredSources;
        if(f.preCallError){
          if(f.concurrentWinner)Object.assign(f.run,{phase:'discovering',reserved_microusd:2500000});
          throw new DiscoveryFailure(f.preCallError);
        }
        try{await input.beforeCall(f.receipt.requestReceipt)}catch(error){throw new DiscoveryFailure(error.message)}
        f.paidCalls++;
        if(f.failure)throw new DiscoveryFailure(f.failure.code,true,f.failure.costMicrousd,f.failure.diagnostics,f.failure.rejectedHttpStatus);
        return structuredClone(f.receipt);
      }
    `,
  };
  const fixture = await build({
    stdin: {
      contents: source,
      loader: 'ts',
      resolveDir: fileURLToPath(new URL('../lib/server/', import.meta.url)),
    },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    plugins: [
      {
        name: 'synthetic-discovery-server',
        setup(builder) {
          builder.onResolve({ filter: /.*/ }, (args) =>
            Object.hasOwn(mocks, args.path) ? { path: args.path, namespace: 'fixture' } : undefined,
          );
          builder.onLoad({ filter: /.*/, namespace: 'fixture' }, (args) => ({
            contents: mocks[args.path],
            loader: 'ts',
          }));
        },
      },
    ],
  });
  const { discoverSources } = await import(
    `data:text/javascript;base64,${Buffer.from(fixture.outputFiles[0].text).toString('base64')}`
  );
  const setup = () =>
    (globalThis.__discoveryServer = {
      invocations: 0,
      paidCalls: 0,
      fenceAttempts: 0,
      estimate: 250000,
      limits: { batch: 5000000, daily: 10000000, reserve: 0 },
      dailyUsed: 0,
      selectedTopics: [{ id: 'topic-ai', name: '人工智能' }],
      publishableTopics: [{ id: 'topic-ai', title: '人工智能' }],
      signals: [
        {
          id: 'published',
          title: '实验室发布了新的公开来源资料',
          occurred_at: '2026-10-01T00:00:00.000Z',
          topics: ['topic-ai'],
          public_sources: [{ url: 'https://example.com/published' }],
        },
      ],
      registry: {
        taxonomy: { topics: [{ id: 'topic-ai', parentId: null, name: '人工智能' }] },
        sources: [
          {
            id: 'source-research',
            name: 'Research',
            active: true,
            allowed_hosts: ['example.com'],
            type: 'research_lab',
            trust_score: 90,
          },
        ],
      },
      updates: [],
      updateErrors: [],
      receipt: {
        requestReceipt: { skillVersion: 'a'.repeat(64), sites: ['example.com'] },
        result: {
          articles: [
            { url: 'https://example.com/new', title: '新资料', publishedAt: '2026-10-02' },
          ],
          rejected: 0,
          duplicates: 0,
          searchRequests: 1,
          searchEvidence: 'search_count',
        },
        costMicrousd: 64200,
        costSource: 'provider',
        diagnostics: {
          ...diagnostics,
          searchRequests: 1,
          searchCountStatus: 'confirmed',
          annotationCount: 1,
        },
      },
      run: {
        id: 'synthetic-run',
        status: 'running',
        phase: 'preparing',
        lease_token: 'synthetic-lease',
        created_at: '2026-10-02T19:43:43Z',
        reserved_microusd: 1250000,
        result: null,
        snapshot: {
          discovery: { maxSources: 5, keywords: [] },
          profileId: 'profile',
          profileRevision: 1,
          topicIds: [],
          sourceUrls: [],
        },
      },
    });

  try {
    await t.test('discovery retries require the same live lease and discovery phase', async () => {
      const f = setup();
      await discoverSources('owner', f.run.id);
      f.run.lease_until = new Date(Date.now() + 60000);
      assert.equal(await f.canRetry(), false);
      f.run.phase = 'discovering';
      assert.equal(await f.canRetry(), true);
      f.run.status = 'cancelled';
      assert.equal(await f.canRetry(), false);
      f.run.status = 'running';
      f.run.lease_token = 'replacement';
      assert.equal(await f.canRetry(), false);
      f.run.lease_token = 'synthetic-lease';
      f.run.lease_until = new Date(0);
      assert.equal(await f.canRetry(), false);
    });
    await t.test(
      'an unsynced publication domain stops before any provider invocation',
      async () => {
        const f = setup();
        f.selectedTopics.push({ id: 'topic-quantum', name: 'Quantum' });
        await assert.rejects(discoverSources('owner', f.run.id), /discovery_topics_not_ready/);
        assert.equal(f.invocations, 0);
        assert.equal(f.paidCalls, 0);
        assert.equal(f.fenceAttempts, 0);
        assert.equal(f.run.status, 'failed');
        assert.equal(f.run.charged_microusd, 0);
        assert.deepEqual(f.run.result.discoveryMissingTopics, [
          { id: 'topic-quantum', name: 'Quantum' },
        ]);
        assert.equal(f.updates[0].errorCode, 'discovery_topics_not_ready');
      },
    );

    for (const code of [
      'discovery_search_unconfirmed',
      'discovery_invalid_output',
      'discovery_provider_error',
      'discovery_output_truncated',
    ]) {
      await t.test(`${code} preserves the provider charge and diagnostics`, async () => {
        const f = setup();
        f.failure = { code, costMicrousd: 64200, diagnostics };
        await assert.rejects(discoverSources('owner', f.run.id), { message: code });
        assert.equal(f.paidCalls, 1);
        assert.equal(f.fenceAttempts, 1);
        assert.equal(f.updates.length, 1);
        assert.equal(f.run.status, 'failed');
        assert.equal(f.run.phase, 'discovery_failed');
        assert.equal(f.updates[0].errorCode, code);
        assert.equal(f.run.charged_microusd, 64200);
        assert.equal(f.run.cost_source, 'provider');
        assert.deepEqual(f.run.result.discoveryDiagnostics, diagnostics);
        assert.deepEqual(f.run.result.discoveryRequest, f.receipt.requestReceipt);
        assert.equal(f.run.result.discovery, undefined);
        await assert.rejects(discoverSources('owner', f.run.id), /stale_attempt/);
        assert.equal(f.paidCalls, 1, 'a failed receipt does not authorize another paid call');
      });
    }

    await t.test('a confirmed zero-dollar charge is provider accounting, not unknown', async () => {
      const f = setup();
      f.failure = { code: 'discovery_search_unconfirmed', costMicrousd: 0, diagnostics };
      await assert.rejects(discoverSources('owner', f.run.id), /discovery_search_unconfirmed/);
      assert.equal(f.run.status, 'failed');
      assert.equal(f.run.charged_microusd, 0);
      assert.equal(f.run.cost_source, 'provider');
      assert.deepEqual(f.run.result.discoveryDiagnostics, diagnostics);
    });

    for (const [costSource, costMicrousd] of [
      ['provider', 7364],
      ['provider', 0],
      ['estimate', 250000],
    ]) {
      await t.test(
        `all rejected sources persist a failed ${costSource} receipt (${costMicrousd})`,
        async () => {
          const f = setup();
          f.receipt.costSource = costSource;
          f.receipt.costMicrousd = costMicrousd;
          Object.assign(f.receipt.result, {
            articles: [],
            rejected: 8,
            duplicates: 0,
            validation: {
              version: 1,
              returnedCount: 8,
              validCitationCount: 8,
              rejections: Array.from({ length: 8 }, (_, index) => ({
                index,
                reasons: ['date_out_of_window'],
              })),
              reasonCounts: { date_out_of_window: 8 },
            },
          });
          await assert.rejects(discoverSources('owner', f.run.id), {
            message: 'discovery_all_sources_rejected',
          });
          assert.equal(f.run.status, 'failed');
          assert.equal(f.run.phase, 'discovery_failed');
          assert.equal(f.updates.length, 1, 'never persists a successful discovery phase');
          assert.equal(f.updates[0].errorCode, 'discovery_all_sources_rejected');
          assert.deepEqual(f.run.result.discovery, f.receipt.result);
          assert.deepEqual(f.run.result.discoveryDiagnostics, f.receipt.diagnostics);
          assert.equal(f.run.result.discoveryCostMicrousd, costMicrousd);
          assert.equal(f.run.charged_microusd, costMicrousd);
          assert.equal(f.run.cost_source, costSource);
          assert.equal(f.fenceAttempts, 1);
          assert.equal(f.paidCalls, 1);
          await assert.rejects(discoverSources('owner', f.run.id), /stale_attempt/);
          assert.equal(f.paidCalls, 1, 'a validation failure never retries a paid discovery');
        },
      );
    }

    for (const [name, rejected, duplicates, keepArticle] of [
      ['genuinely empty', 0, 0, false],
      ['only duplicates', 0, 8, false],
      ['duplicates and rejected entries', 7, 1, false],
      ['partial rejection with a new source', 7, 0, true],
    ]) {
      await t.test(`${name} is not an all-sources-rejected failure`, async () => {
        const f = setup();
        Object.assign(f.receipt.result, {
          articles: keepArticle ? f.receipt.result.articles : [],
          rejected,
          duplicates,
        });
        assert.deepEqual(
          await discoverSources('owner', f.run.id),
          keepArticle ? ['https://example.com/new'] : [],
        );
        assert.equal(f.run.status, 'running');
        assert.equal(f.run.phase, 'sources_discovered');
        assert.deepEqual(f.run.result.discovery, f.receipt.result);
        assert.equal(f.paidCalls, 1);
      });
    }

    await t.test('unknown provider cost remains unknown and never becomes zero', async () => {
      const f = setup();
      f.failure = { code: 'discovery_search_unconfirmed', costMicrousd: null, diagnostics };
      await assert.rejects(discoverSources('owner', f.run.id), /discovery_search_unconfirmed/);
      assert.equal(f.run.status, 'unknown');
      assert.equal(Object.hasOwn(f.updates[0], 'costMicrousd'), false);
      assert.equal(Object.hasOwn(f.updates[0], 'costSource'), false);
      assert.deepEqual(f.run.result.discoveryDiagnostics, diagnostics);
      await assert.rejects(discoverSources('owner', f.run.id), /stale_attempt/);
      assert.equal(f.paidCalls, 1);
    });

    for (const status of [400, 401, 402, 403, 404, 405, 413, 415, 422, 429]) {
      await t.test(`explicit HTTP ${status} refusal settles zero without replay`, async () => {
        const f = setup();
        f.failure = { code: 'provider_rejected', costMicrousd: null, rejectedHttpStatus: status };
        await assert.rejects(discoverSources('owner', f.run.id), /provider_rejected/);
        assert.equal(f.run.status, 'failed');
        assert.equal(f.run.phase, 'discovery_rejected');
        assert.equal(f.run.charged_microusd, 0);
        assert.equal(
          f.run.cost_source,
          'estimate',
          'zero is policy accounting, not a fabricated API cost',
        );
        assert.deepEqual(f.run.result, {
          discoveryBudget: {
            version: 1,
            estimatedMicrousd: f.estimate,
            batchLimitMicrousd: f.limits.batch,
            dailyLimitMicrousd: f.limits.daily,
            dailyUsedMicrousd: 0,
            dailyRemainingMicrousd: f.limits.daily,
          },
          discoveryRejection: { version: 1, httpStatus: status, accounting: 'request_rejected' },
          discoveryRequest: f.receipt.requestReceipt,
        });
        assert.equal(f.paidCalls, 1);
        assert.equal(f.fenceAttempts, 1);
        await assert.rejects(discoverSources('owner', f.run.id), /stale_attempt/);
        assert.equal(f.paidCalls, 1, 'refusal does not authorize automatic retries');
      });
    }

    for (const status of [undefined, 408, 500, 502, 503, '403']) {
      await t.test(`unconfirmed rejection ${status} keeps the reservation`, async () => {
        const f = setup();
        f.failure = { code: 'provider_rejected', costMicrousd: null, rejectedHttpStatus: status };
        await assert.rejects(discoverSources('owner', f.run.id), /provider_rejected/);
        assert.equal(f.run.status, 'unknown');
        assert.equal(f.run.phase, 'discovery_failed');
        assert.equal(Object.hasOwn(f.updates[0], 'costMicrousd'), false);
        assert.equal(Object.hasOwn(f.updates[0], 'costSource'), false);
        assert.equal(f.run.result.discoveryRejection, undefined);
      });
    }

    for (const costMicrousd of [0, 64200]) {
      await t.test(
        `provider receipt ${costMicrousd} takes precedence over refusal policy`,
        async () => {
          const f = setup();
          f.failure = { code: 'provider_rejected', costMicrousd, rejectedHttpStatus: 403 };
          await assert.rejects(discoverSources('owner', f.run.id), /provider_rejected/);
          assert.equal(f.run.status, 'failed');
          assert.equal(f.run.phase, 'discovery_failed');
          assert.equal(f.run.charged_microusd, costMicrousd);
          assert.equal(f.run.cost_source, 'provider');
          assert.equal(f.run.result.discoveryRejection, undefined);
        },
      );
    }

    for (const code of ['capability_failed', 'discovery_input_too_large']) {
      await t.test(`pre-call ${code} does not charge or cross the paid-call fence`, async () => {
        const f = setup();
        f.preCallError = code;
        await assert.rejects(discoverSources('owner', f.run.id), new RegExp(code));
        assert.equal(f.run.status, 'failed');
        assert.equal(f.updates.at(-1).errorCode, code);
        assert.equal(f.updates.at(-1).expectedPhase, 'preparing');
        assert.equal(f.run.charged_microusd, 0);
        assert.equal(f.run.cost_source, 'estimate');
        assert.equal(f.paidCalls, 0);
        assert.equal(f.fenceAttempts, 0);
        assert.equal(f.run.result.discoveryDiagnostics, undefined);
      });
    }

    await t.test(
      'an estimate above the old reserve is admitted within approved limits',
      async () => {
        const f = setup();
        f.estimate = 2500000;
        await discoverSources('owner', f.run.id);
        assert.equal(f.fenceArgs.estimateMicrousd, 2500000);
        assert.equal(f.run.reserved_microusd, 2500000);
        assert.equal(f.run.result.discoveryBudget.estimatedMicrousd, 2500000);
        assert.equal(f.paidCalls, 1);
      },
    );

    for (const [code, estimate, used] of [
      ['discovery_batch_budget_exceeded', 5000001, 0],
      ['discovery_daily_budget_exceeded', 2500000, 8000000],
    ]) {
      await t.test(`${code} preserves its budget explanation without calling AI`, async () => {
        const f = setup();
        f.estimate = estimate;
        f.dailyUsed = used;
        await assert.rejects(discoverSources('owner', f.run.id), new RegExp(code));
        assert.equal(f.invocations, 1, 'the adapter may inspect the model catalog');
        assert.equal(f.fenceAttempts, 1);
        assert.equal(f.paidCalls, 0);
        assert.equal(f.run.status, 'failed');
        assert.equal(f.run.charged_microusd, 0);
        assert.equal(f.run.cost_source, 'estimate');
        assert.equal(f.run.error_code, code);
        assert.equal(f.updates.length, 0, 'the atomic rejection is not settled a second time');
        assert.deepEqual(f.run.result.discoveryBudget, {
          version: 1,
          estimatedMicrousd: estimate,
          batchLimitMicrousd: f.limits.batch,
          dailyLimitMicrousd: f.limits.daily,
          dailyUsedMicrousd: used,
          dailyRemainingMicrousd: f.limits.daily - used,
        });
        await assert.rejects(discoverSources('owner', f.run.id), /stale_attempt/);
        assert.equal(f.paidCalls, 0);
      });
    }

    await t.test('a duplicate losing the fence cannot overwrite the original run', async () => {
      const f = setup();
      f.run.result = { existingReceipt: 'must-stay' };
      f.fenceError = 'stale_attempt';
      await assert.rejects(discoverSources('owner', f.run.id), /stale_attempt/);
      assert.equal(f.updates.length, 0);
      assert.equal(f.paidCalls, 0);
      assert.deepEqual(f.run.result, { existingReceipt: 'must-stay' });
    });

    await t.test(
      'a late preparation failure cannot settle a concurrent paid winner at zero',
      async () => {
        const f = setup();
        f.preCallError = 'capability_failed';
        f.concurrentWinner = true;
        await assert.rejects(discoverSources('owner', f.run.id), /stale_attempt/);
        assert.equal(f.run.status, 'running');
        assert.equal(f.run.phase, 'discovering');
        assert.equal(f.run.reserved_microusd, 2500000);
        assert.equal(f.updates.length, 0);
        assert.equal(f.paidCalls, 0, 'this losing execution does not call the provider');
      },
    );

    for (const searchEvidence of ['search_count', 'provider_url_citations']) {
      for (const costSource of ['provider', 'estimate']) {
        await t.test(
          `storage failure preserves the ${costSource} receipt with ${searchEvidence}`,
          async () => {
            const f = setup();
            f.receipt.costSource = costSource;
            f.receipt.result.searchEvidence = searchEvidence;
            if (searchEvidence === 'provider_url_citations') {
              f.receipt.result.searchRequests = null;
              f.receipt.diagnostics.searchRequests = null;
              f.receipt.diagnostics.searchCountStatus = 'missing';
            }
            f.updateErrors = ['synthetic_storage_failure'];
            await assert.rejects(discoverSources('owner', f.run.id), /discovery_unavailable/);
            assert.equal(f.updates.length, 2);
            assert.equal(f.run.status, 'failed');
            assert.equal(f.run.charged_microusd, f.receipt.costMicrousd);
            assert.equal(f.run.cost_source, costSource);
            assert.deepEqual(f.run.result.discovery, f.receipt.result);
            assert.deepEqual(f.run.result.discoveryDiagnostics, f.receipt.diagnostics);
            assert.equal(f.run.result.discoveryCostMicrousd, f.receipt.costMicrousd);
            assert.equal(f.run.result.discoveryCostSource, costSource);
            assert.equal(f.paidCalls, 1);
            await assert.rejects(discoverSources('owner', f.run.id), /stale_attempt/);
            assert.equal(f.paidCalls, 1);
          },
        );
      }
    }

    await t.test(
      'successful discovery stores diagnostics beside its deduplicated sources',
      async () => {
        const f = setup();
        assert.deepEqual(await discoverSources('owner', f.run.id), ['https://example.com/new']);
        assert.equal(f.run.phase, 'sources_discovered');
        assert.deepEqual(f.run.result.discovery, f.receipt.result);
        assert.deepEqual(f.run.result.discoveryDiagnostics, f.receipt.diagnostics);
        assert.deepEqual(f.knownUrls, [
          'https://example.com/collected',
          'https://example.com/published',
        ]);
        assert.deepEqual(f.run.result.discoveryRequest, f.receipt.requestReceipt);
        assert.deepEqual(f.publicKnownUrls, ['https://example.com/published']);
        assert.deepEqual(f.registeredSources, [{ name: 'Research', hosts: ['example.com'] }]);
        await assert.rejects(discoverSources('owner', f.run.id), /stale_attempt/);
        assert.equal(f.paidCalls, 1);
      },
    );

    await t.test(
      'citation-backed discovery persists an unknown search count without rewriting diagnostics',
      async () => {
        const f = setup();
        f.receipt.result.searchRequests = null;
        f.receipt.result.searchEvidence = 'provider_url_citations';
        f.receipt.diagnostics.searchRequests = null;
        f.receipt.diagnostics.searchCountStatus = 'missing';
        assert.deepEqual(await discoverSources('owner', f.run.id), ['https://example.com/new']);
        assert.equal(f.run.phase, 'sources_discovered');
        assert.equal(f.updates.length, 1);
        assert.deepEqual(f.run.result.discovery, f.receipt.result);
        assert.equal(f.run.result.discovery.searchRequests, null);
        assert.equal(f.run.result.discovery.searchEvidence, 'provider_url_citations');
        assert.deepEqual(f.run.result.discoveryDiagnostics, f.receipt.diagnostics);
        assert.equal(f.run.result.discoveryDiagnostics.searchRequests, null);
        assert.equal(f.run.result.discoveryDiagnostics.searchCountStatus, 'missing');
        assert.equal(f.run.result.discoveryCostMicrousd, 64200);
        assert.equal(f.run.result.discoveryCostSource, 'provider');
        assert.equal(f.paidCalls, 1);
        assert.equal(f.fenceAttempts, 1);
        await assert.rejects(discoverSources('owner', f.run.id), /stale_attempt/);
        assert.equal(f.paidCalls, 1, 'an accepted citation receipt never replays a paid search');
      },
    );

    await t.test('legacy URL configurations never invoke discovery or its paid fence', async () => {
      const f = setup();
      delete f.run.snapshot.discovery;
      f.run.snapshot.sourceUrls = ['https://example.com/legacy'];
      assert.deepEqual(await discoverSources('owner', f.run.id), ['https://example.com/legacy']);
      assert.equal(f.invocations, 0);
      assert.equal(f.fenceAttempts, 0);
      assert.equal(f.paidCalls, 0);
      assert.equal(f.updates.length, 0);
    });
  } finally {
    delete globalThis.__discoveryServer;
  }
});
