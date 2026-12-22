import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { Buffer } from 'node:buffer';
import { fileURLToPath, URL } from 'node:url';
import process from 'node:process';
import { build } from 'esbuild';
import { chromium, expect } from '@playwright/test';
import { automationStableId } from '../../../packages/database/src/automation-contract.mjs';

const enabled = process.env.HZENSE_SIGNAL_GENERATION_BROWSER_TEST === '1';
const storageKey = 'hzense.signal-generation.pending.v1';
const recoveryKey = 'hzense.signal-generation.rejection.v1';
const automationRunId = '07cdf704-3632-4a41-821c-e79445ca0374';
const batchId = automationStableId({ runId: automationRunId, kind: 'import' });
const itemId = '22222222-2222-4222-8222-222222222222';
const automationGenerationId = automationStableId({
  runId: automationRunId,
  itemId,
  kind: 'generation',
});
const profileId = '33333333-3333-4333-8333-333333333333';
const pendingItemId = '44444444-4444-4444-8444-444444444444';
const smallItemId = '66666666-6666-4666-8666-666666666666';
const otherBatchId = '88888888-8888-4888-8888-888888888888';
const otherItemId = '99999999-9999-4999-8999-999999999999';
const liveDetailId = '77777777-7777-4777-8777-777777777777';
const liveDetailQueuedAt = '2026-10-03T11:49:00.123+02:00';
const queuedLiveDetail = () => ({
  id: liveDetailId,
  status: 'pending',
  progress_phase: 'queued',
  progress_at: liveDetailQueuedAt,
  started_at: null,
  reserved_microusd: '0',
  charged_microusd: '0',
});

// The actual client component uses synthetic loopback API responses only. These
// tests do not send documents to providers or prove production authorization.
test(
  'private generation UI: explicit consent, safe output and persistent request recovery',
  { skip: !enabled },
  async (t) => {
    assert.equal(batchId, 'bcab3ce0-72b6-bc06-5db3-c001841601de');
    assert.equal(automationGenerationId, '127973fb-4efd-679b-d66f-87bbba11e214');
    const compiled = await build({
      stdin: {
        contents: `import {createRoot} from 'react-dom/client';import {AdminSignalGeneration} from './components/admin-signal-generation';import {GenerationLiveDetail} from './components/generation-live-detail';createRoot(document.getElementById('root')).render(location.search.includes('live-detail') ? <GenerationLiveDetail initialRun={location.search.includes('queued') ? ${JSON.stringify(queuedLiveDetail())} : {id:'${liveDetailId}',status:'running',progress_phase:'generating'}}/> : <AdminSignalGeneration configured={!location.search.includes('off')} historyConfigured={!location.search.includes('nohistory')} localMode={location.search.includes('local-')} localRealAi={location.search.includes('local-real')}/>);`,
        resolveDir: fileURLToPath(new URL('..', import.meta.url)),
        loader: 'tsx',
      },
      bundle: true,
      write: false,
      outfile: '/fixture/entry.js',
      platform: 'browser',
      format: 'esm',
      jsx: 'automatic',
      define: { 'process.env': '{}', 'process.env.NODE_ENV': '"production"' },
      logLevel: 'silent',
    });
    const assets = new Map(
      compiled.outputFiles.map((file) => [`/${file.path.split('/').at(-1)}`, file.contents]),
    );
    let runs = [];
    let commands = [];
    let droppedAction = null;
    let rejectedError = null;
    let profileRevision = 2;
    let profileWarnings = [];
    let mismatchedCreate = false;
    let dashboardRequests = 0;
    let unpublishedTotal = 0;
    let automaticPublicationEnabled = false;
    let detailRequestMethods = [];
    let progressRequests = [];
    let progressResponse;
    let preflightRequests = [];
    let preflightWait = null;
    let preflightResponse;
    let preflightStatus = 200;
    const passedPreflight = () => ({
      status: 'ok',
      checks: {
        configuration: true,
        connection: true,
        tls: true,
        identity: true,
        readOnly: true,
        permissions: true,
      },
    });
    const server = createServer(async (req, res) => {
      if (assets.has(req.url)) {
        res.setHeader('Content-Type', req.url.endsWith('.css') ? 'text/css' : 'text/javascript');
        res.end(assets.get(req.url));
        return;
      }
      if (req.url === '/api/admin/signal-generation/preflight') {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        preflightRequests.push({
          method: req.method,
          body: JSON.parse(Buffer.concat(chunks).toString()),
        });
        if (preflightWait) await preflightWait;
        res.setHeader('Content-Type', 'application/json');
        res.statusCode = preflightStatus;
        res.end(JSON.stringify(preflightResponse));
        return;
      }
      if (
        req.url === '/api/admin/signal-generation?view=unpublished-count' &&
        req.method === 'GET'
      ) {
        res.setHeader('Content-Type', 'application/json');
        res.statusCode = unpublishedTotal === null ? 503 : 200;
        res.end(
          JSON.stringify(
            unpublishedTotal === null
              ? { error: 'unavailable' }
              : { total: unpublishedTotal, expired: 3 },
          ),
        );
        return;
      }
      if (req.url.startsWith('/api/admin/signal-generation?id=')) {
        const id = new URL(req.url, 'http://fixture').searchParams.get('id');
        detailRequestMethods.push(req.method);
        commands.push({ action: 'detail', id });
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ run: runs.find((run) => run.id === id) }));
        return;
      }
      if (req.url.startsWith('/api/admin/signal-generation?progress=')) {
        const ids = new URL(req.url, 'http://fixture').searchParams.get('progress').split(',');
        progressRequests.push({ method: req.method, ids });
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify(
            progressResponse ?? {
              runs: runs
                .filter((run) => ids.includes(run.id))
                .map((run) =>
                  Object.fromEntries(
                    [
                      'id',
                      'status',
                      'progress_phase',
                      'progress_at',
                      'started_at',
                      'finished_at',
                      'reserved_microusd',
                      'charged_microusd',
                      'error_code',
                    ]
                      .filter((key) => key in run)
                      .map((key) => [key, run[key]]),
                  ),
                ),
            },
          ),
        );
        return;
      }
      if (req.url === '/api/admin/signal-generation') {
        res.setHeader('Content-Type', 'application/json');
        if (req.method === 'GET') {
          dashboardRequests += 1;
          res.end(
            JSON.stringify({
              runs,
              automaticPublicationEnabled,
              dailyUsage: {
                day: '2026-09-21',
                charged_microusd: '1234567',
                budget_used_microusd: '2000000',
              },
              profiles: [
                {
                  id: profileId,
                  revision: profileRevision,
                  name: 'Synthetic private profile',
                  provider_host: 'synthetic-provider.example',
                  readiness: { ready: true, reasons: [], warnings: profileWarnings },
                },
              ],
              batches: [
                {
                  id: otherBatchId,
                  cancelled: false,
                  status: 'completed',
                  items: [
                    {
                      id: otherItemId,
                      status: 'completed',
                      declaration: { name: 'Other batch source.md' },
                    },
                  ],
                },
                {
                  id: batchId,
                  cancelled: false,
                  status: 'partial_success',
                  items: [
                    {
                      id: itemId,
                      status: 'completed',
                      declaration: { name: 'Synthetic source.md' },
                    },
                    {
                      id: pendingItemId,
                      status: 'queued',
                      declaration: { name: 'Unparsed source.md' },
                    },
                    {
                      id: smallItemId,
                      status: 'completed',
                      declaration: { name: 'Small source.md' },
                    },
                  ],
                },
              ],
            }),
          );
          return;
        }
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const command = JSON.parse(Buffer.concat(chunks).toString());
        commands.push(command);
        if (rejectedError) {
          const error = rejectedError;
          rejectedError = null;
          res.statusCode = ['invalid_request', 'input_too_large', 'invalid_source'].includes(error)
            ? 400
            : error === 'not_found'
              ? 404
              : 409;
          res.end(
            JSON.stringify({
              error,
              ...(error === 'task_deleted' ? { previous_id: pendingItemId } : {}),
              message: 'SYNTHETIC_RAW_PROVIDER_DIAGNOSTIC',
            }),
          );
          return;
        }
        if (command.action === 'create' && command.profileRevision !== profileRevision) {
          res.statusCode = 409;
          res.end('{"error":"revision_conflict"}');
          return;
        }
        let run = runs.find((entry) => entry.id === command.id);
        if (command.action === 'inspect_source') {
          res.end(
            JSON.stringify({
              inspection: {
                batchId: command.batchId,
                itemId: command.itemId,
                fence: 1,
                ready: command.itemId === smallItemId,
                sourceBytes: command.itemId === smallItemId ? 500 : 60000,
                limitBytes: 1000000,
                sourceTokens: command.itemId === smallItemId ? 150 : 100001,
                limitTokens: 100000,
                tokenEncoding: 'o200k_base',
                fragmentCount: 4,
                locators: [{ id: 'fragment-1', locator: { paragraph: 1 } }],
              },
            }),
          );
          return;
        }
        if (command.action === 'create') {
          run ??= runs.find(
            (entry) =>
              entry.batch_id === command.batchId &&
              entry.item_id === command.itemId &&
              entry.profile_id === command.profileId &&
              entry.profile_revision === command.profileRevision &&
              (entry.retry_of ?? undefined) === command.retryOf,
          );
          run ??= {
            id: command.id,
            status: 'pending',
            batch_id: command.batchId,
            item_id: command.itemId,
            profile_id: command.profileId,
            profile_revision: command.profileRevision,
            retry_of: command.retryOf ?? null,
            reserved_microusd: 50000,
            charged_microusd: 0,
            created_at: '2026-09-17T12:00:00Z',
          };
          if (!runs.includes(run)) runs.unshift(run);
        }
        if (!run) {
          res.statusCode = 404;
          res.end('{"error":"not_found"}');
          return;
        }
        if (command.action === 'run') {
          run.status = droppedAction === 'run' ? 'failed' : 'completed';
          run.can_delete = droppedAction !== 'run';
          run.publication = {
            state: 'available',
            candidates: [{ index: 0, status: 'unpublished', publicId: null }],
          };
          run.result = {
            classification: 'private',
            candidates: [
              {
                index: 0,
                title: 'Synthetic candidate <script>globalThis.hacked=true</script>',
                summary: 'Synthetic summary',
                event_date: '2026-09-10',
                event_date_evidence: [{ fragment_id: 1, quote: 'September 10, 2026' }],
                persons: [
                  {
                    name: 'Synthetic Person',
                    role: 'Researcher',
                    organization: 'Synthetic Organization',
                    evidence: [{ fragment_id: 2, quote: 'Synthetic Person said' }],
                  },
                ],
                organizations: ['Synthetic Organization'],
                claims: [
                  {
                    text: 'Synthetic claim',
                    evidence: [
                      { fragment_id: 3, quote: '<img src=x onerror=globalThis.hacked=true>' },
                    ],
                  },
                ],
                status: 'needs_review',
                issues: ['needs_public_evidence'],
              },
            ],
            reason: 'PRIVATE_THINKING_SENTINEL',
          };
        }
        if (command.action === 'delete') {
          runs = runs.filter((entry) => entry.id !== command.id);
          res.end(JSON.stringify({ id: command.id, deleted: true }));
          return;
        }
        if (command.action === 'cancel') {
          run.status = 'cancelled';
          run.can_delete = true;
        }
        if (command.action === 'resolve_queue') {
          if (command.queuedAt !== new Date(run.progress_at).toISOString()) {
            res.statusCode = 409;
            res.end('{"error":"stale_attempt"}');
            return;
          }
          run.status = 'failed';
          run.error_code = 'generation_dispatch_failed';
          run.finished_at = '2026-10-03T12:00:00.000Z';
        }
        if (droppedAction === command.action) {
          droppedAction = null;
          // Simulate a proxy failure after the server accepted the command.
          // An HTTP error avoids browser-level transport retries obscuring the
          // component's own no-retry behavior.
          res.statusCode = 503;
          res.end('{"error":"synthetic_lost_response"}');
          return;
        }
        res.end(
          JSON.stringify({
            run:
              mismatchedCreate && command.action === 'create'
                ? { ...run, item_id: pendingItemId }
                : run,
          }),
        );
        return;
      }
      res.setHeader('Content-Type', 'text/html');
      res.end(
        '<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/entry.css"><div id="root"></div><script type="module" src="/entry.js"></script></html>',
      );
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const browser = await chromium.launch();
    t.after(() => browser.close());

    async function newPage() {
      runs = [];
      commands = [];
      droppedAction = null;
      rejectedError = null;
      profileRevision = 2;
      profileWarnings = [];
      mismatchedCreate = false;
      dashboardRequests = 0;
      unpublishedTotal = 0;
      automaticPublicationEnabled = false;
      detailRequestMethods = [];
      progressRequests = [];
      progressResponse = undefined;
      preflightRequests = [];
      preflightWait = null;
      preflightResponse = passedPreflight();
      preflightStatus = 200;
      const page = await browser.newPage();
      await page.route('**/*', (route) =>
        route.request().url().startsWith(origin) ? route.continue() : route.abort(),
      );
      return page;
    }
    async function selectInput(page) {
      await expect(page.getByRole('region', { name: '今日 AI 调用费用' })).toContainText('$1.2346');
      await expect(page.getByRole('region', { name: '今日 AI 调用费用' })).toContainText(
        '2026-09-21（UTC）',
      );
      await page.getByLabel('导入已解析资料').selectOption(itemId);
      await page.getByLabel('分阶段模型配置').selectOption(profileId);
    }

    function publicationRun(id = liveDetailId) {
      return {
        id,
        batch_id: batchId,
        item_id: itemId,
        profile_id: profileId,
        profile_revision: 2,
        status: 'completed',
        created_at: '2026-10-09T09:00:00Z',
        reserved_microusd: '0',
        charged_microusd: '0',
        result: {
          classification: 'private',
          candidates: [0, 2, 3, 4].map((index) => ({
            index,
            classification: 'private',
            status: 'needs_review',
            title: `Publication candidate ${index}`,
            summary: `Saved result ${index}`,
            event_date: '2026-10-09',
            persons: [],
            organizations: [],
            claims: [],
          })),
        },
        publication: {
          state: 'available',
          // Deliberately not in candidate order: match original indices, not offsets.
          candidates: [
            { index: 4, status: 'unpublished', publicId: null },
            { index: 3, status: 'draft', publicId: null },
            {
              index: 2,
              status: 'withdrawn',
              publicId: 'editorial-22222222222242228222222222222222',
            },
            {
              index: 0,
              status: 'published',
              publicId: 'editorial-11111111111141118111111111111111',
            },
          ],
        },
      };
    }

    await t.test(
      'the task list links to all unpublished candidates with an owner-wide count',
      async () => {
        const page = await newPage();
        try {
          unpublishedTotal = 52;
          await page.goto(origin);
          const region = page.getByRole('region', { name: '生成任务列表', exact: true });
          const link = region.getByRole('link', { name: /只看未发布/ });
          await expect(link).toHaveAccessibleName(/只看未发布\s*52 条/);
          const archive = region.getByRole('link', { name: /已过期/ });
          await expect(archive).toHaveAccessibleName(/已过期\s*3 条/);
          await expect(archive).toHaveAttribute(
            'href',
            '/admin/signal-generation/unpublished?view=expired',
          );
          await expect(link).toHaveAttribute('href', '/admin/signal-generation/unpublished');
          await expect(page.getByRole('link', { name: /只看未发布/ })).toHaveCount(1);
          for (const width of [1280, 375]) {
            await page.setViewportSize({ width, height: 800 });
            const rect = await link.boundingBox();
            const heading = await region
              .getByRole('heading', { name: '生成任务', exact: true })
              .boundingBox();
            assert.ok(rect.x >= heading.x + heading.width && rect.x + rect.width <= width);
            assert.ok(heading.y < rect.y + rect.height && rect.y < heading.y + heading.height);
          }
          await link.focus();
          await expect(link).toBeFocused();
          const refresh = page.getByRole('button', { name: '手动刷新列表' });
          unpublishedTotal = 0;
          await refresh.click();
          await expect(link).toHaveAccessibleName(/只看未发布\s*0 条/);
          await page.route(origin + '/api/admin/signal-generation', (route) =>
            route.fulfill({ status: 503, json: { error: 'unavailable' } }),
          );
          unpublishedTotal = 17;
          await refresh.click();
          await expect(link).toHaveAccessibleName(/只看未发布\s*17 条/);
          unpublishedTotal = null;
          const failure = page.waitForResponse(
            (response) =>
              response.url().endsWith('?view=unpublished-count') && response.status() === 503,
          );
          await refresh.click();
          await failure;
          await expect(link).toHaveAccessibleName(/只看未发布\s*待核对/);
          await expect(archive).toHaveAccessibleName(/已过期\s*待核对/);
          assert.deepEqual(commands, []);
        } finally {
          await page.close();
        }
      },
    );

    await t.test(
      'new-task authorization reflects automatic publication without authorizing simulated output',
      async () => {
        const page = await newPage();
        automaticPublicationEnabled = true;
        try {
          await page.goto(origin);
          await selectInput(page);
          await expect(page.getByRole('checkbox')).toHaveAccessibleName(
            /生成后自动检查，合格的公开网页资料直接发布/,
          );
          await expect(page.getByRole('checkbox')).not.toBeChecked();
          assert.equal(
            commands.length,
            0,
            'loading the enabled policy does not generate or publish',
          );
          await page.getByRole('checkbox').check();
          await page
            .getByRole('button', { name: '创建生成任务（不调用 AI）', exact: true })
            .click();
          await expect
            .poll(() => commands.filter((command) => command.action === 'create').length)
            .toBe(1);
          assert.equal(
            commands.find((command) => command.action === 'create').automaticPublicationConsent,
            true,
          );
          const savedRequest = await page.evaluate(
            (key) => JSON.parse(globalThis.sessionStorage.getItem(key)),
            storageKey,
          );
          assert.equal(
            savedRequest.automaticPublicationConsent,
            true,
            'recovery keeps the original authorization policy',
          );
          await page.reload();
          await expect(page.getByRole('checkbox')).not.toBeChecked();
          assert.equal(commands.filter((command) => command.action === 'run').length, 0);
          await page.evaluate(() => globalThis.sessionStorage.clear());
          runs = [];
          await page.goto(`${origin}?local-mock`);
          await expect(page.getByRole('checkbox')).toHaveAccessibleName(
            /仅生成本机私有候选，不授权发布/,
          );
          await expect(
            page.getByText(/普通资料仍可解析，但不会冒充真实 AI 分析；生成不会自动发布/),
          ).toBeVisible();
        } finally {
          await page.close();
        }
      },
    );

    await t.test(
      'local real generation keeps provider consent and distinguishes mixed historical task modes',
      async () => {
        const page = await newPage();
        runs = [
          {
            ...publicationRun(),
            ai_mode: 'local-real',
            status: 'pending',
            result: null,
            source_name: 'Historical real input',
            charged_microusd: '2000',
          },
          {
            ...publicationRun('55555555-5555-4555-8555-555555555555'),
            ai_mode: 'local-mock',
            profile_id: '1389674e-ea29-4a37-a563-073f498fb7f2',
            status: 'pending',
            result: null,
            source_name: 'Historical mock input',
            charged_microusd: '1',
            reserved_microusd: '1',
          },
        ];
        await page.goto(`${origin}/?local-real`);
        await expect(page.getByRole('heading', { name: '本地真实 AI 信号生成' })).toBeVisible();
        await expect(page.getByText(/历史模拟技术预留不计入费用/)).toBeVisible();
        await expect(page.getByLabel(/我允许把所选资料/)).not.toBeChecked();
        const realRow = page.getByRole('row').filter({ hasText: 'Historical real input' });
        const mockRow = page.getByRole('row').filter({ hasText: 'Historical mock input' });
        await expect(realRow).toContainText('本地真实 AI');
        await expect(realRow).toContainText('记账金额');
        await expect(mockRow).toContainText('本地模拟');
        await expect(mockRow).toContainText('本地账本（非费用）');
        await expect(
          mockRow.getByRole('button', { name: '选择此任务并核对本地资料' }),
        ).toBeDisabled();
        await expect(
          mockRow.getByRole('button', { name: '执行本地模拟（不调用 AI）' }),
        ).toBeDisabled();
        await expect(realRow.getByRole('button', { name: '选择此任务并核对接收方' })).toBeEnabled();
        assert.deepEqual(commands, []);
        await page.close();
      },
    );

    await t.test(
      'automatic publication is re-read after generation completion, then polling stops when published',
      async () => {
        const page = await newPage();
        const completedAt = '2026-10-21T10:00:00Z';
        await page.clock.install({ time: new Date(completedAt) });
        const task = publicationRun();
        runs = [
          {
            ...task,
            automatic_publication: true,
            finished_at: completedAt,
            publication: {
              state: 'available',
              candidates: task.publication.candidates.map((candidate) => ({
                ...candidate,
                status: 'unpublished',
                publicId: null,
              })),
            },
          },
        ];
        try {
          await page.goto(`${origin}/?off`);
          await expect(page.getByLabel('自动发布状态刷新')).toContainText('正在短时核对');
          runs = [
            {
              ...runs[0],
              publication: {
                state: 'available',
                candidates: task.publication.candidates.map((candidate) => ({
                  ...candidate,
                  status: 'published',
                  publicId: `editorial-${'a'.repeat(32)}`,
                })),
              },
            },
          ];
          await page.clock.runFor(15_001);
          await expect(page.getByRole('table', { name: /生成任务/ })).toContainText('已发布 4 条');
          assert.deepEqual(detailRequestMethods, ['GET']);
          await expect(page.getByLabel('自动发布状态刷新')).toHaveCount(0);
          await page.clock.runFor(600_000);
          assert.deepEqual(detailRequestMethods, ['GET']);
          assert.equal(
            dashboardRequests,
            1,
            'publication refresh never reloads the whole dashboard',
          );
          assert.equal(
            commands.some((command) => command.action !== 'detail'),
            false,
          );
        } finally {
          await page.close();
        }
      },
    );

    await t.test(
      'incomplete auto publication makes at most three delayed readbacks and preserves manual refresh',
      async () => {
        const page = await newPage();
        const completedAt = '2026-10-21T10:00:00Z';
        await page.clock.install({ time: new Date(completedAt) });
        const task = publicationRun();
        runs = [{ ...task, automatic_publication: true, finished_at: completedAt }];
        try {
          await page.goto(`${origin}/?off`);
          await expect(page.getByLabel('自动发布状态刷新')).toContainText('正在短时核对');
          for (const [index, delay] of [15_001, 30_001, 60_001].entries()) {
            await page.clock.runFor(delay);
            await expect.poll(() => detailRequestMethods.length).toBe(index + 1);
          }
          await expect(page.getByLabel('自动发布状态刷新')).toContainText('自动刷新已结束');
          await page.clock.runFor(3_600_000);
          assert.deepEqual(detailRequestMethods, ['GET', 'GET', 'GET']);
          await expect(page.getByRole('button', { name: '手动刷新列表' })).toBeEnabled();
          assert.equal(dashboardRequests, 1);
          assert.equal(
            commands.some((command) => command.action !== 'detail'),
            false,
          );
        } finally {
          await page.close();
        }
      },
    );

    await t.test(
      'old automatic tasks do not restart background publication polling on page load',
      async () => {
        const page = await newPage();
        await page.clock.install({ time: new Date('2026-10-21T10:00:00Z') });
        runs = [
          { ...publicationRun(), automatic_publication: true, finished_at: '2026-10-21T09:00:00Z' },
        ];
        try {
          await page.goto(`${origin}/?off`);
          await expect(page.getByLabel('自动发布状态刷新')).toContainText('自动刷新已结束');
          await page.clock.runFor(600_000);
          assert.deepEqual(detailRequestMethods, []);
          assert.equal(dashboardRequests, 1);
        } finally {
          await page.close();
        }
      },
    );

    await t.test(
      'task detail continues bounded publication readback after AI completion and pauses while hidden',
      async () => {
        const page = await newPage();
        const completedAt = '2026-10-21T10:00:00Z';
        await page.clock.install({ time: new Date(completedAt) });
        runs = [{ id: liveDetailId, status: 'running', progress_phase: 'generating' }];
        try {
          await page.goto(`${origin}/?live-detail`);
          await expect(page.getByText('模型生成中', { exact: true })).toBeVisible();
          const task = publicationRun();
          runs = [{ ...task, automatic_publication: true, finished_at: completedAt }];
          await page.clock.runFor(15_001);
          await expect(page.getByLabel('自动发布状态刷新')).toContainText('正在短时核对');
          assert.deepEqual(detailRequestMethods, ['GET']);
          await page.evaluate(() => {
            Object.defineProperty(globalThis.document, 'visibilityState', {
              configurable: true,
              value: 'hidden',
            });
            globalThis.document.dispatchEvent(new globalThis.Event('visibilitychange'));
          });
          await page.clock.runFor(120_000);
          assert.deepEqual(detailRequestMethods, ['GET']);
          runs = [
            {
              ...runs[0],
              publication: {
                state: 'available',
                candidates: task.publication.candidates.map((candidate) => ({
                  ...candidate,
                  status: 'withdrawn',
                  publicId: null,
                })),
              },
            },
          ];
          await page.evaluate(() => {
            Object.defineProperty(globalThis.document, 'visibilityState', {
              configurable: true,
              value: 'visible',
            });
            globalThis.document.dispatchEvent(new globalThis.Event('visibilitychange'));
          });
          await page.clock.runFor(15_001);
          await expect(page.getByText(/已撤回 4 条/)).toBeVisible();
          await expect(page.getByLabel('自动发布状态刷新')).toHaveCount(0);
          await page.clock.runFor(600_000);
          assert.deepEqual(detailRequestMethods, ['GET', 'GET']);
          assert.equal(progressRequests.length, 1, 'AI progress polling stays stopped');
          await expect(page.getByRole('button', { name: '刷新任务与发布状态' })).toBeEnabled();
          assert.equal(
            commands.some((command) => command.action !== 'detail'),
            false,
          );
        } finally {
          await page.close();
        }
      },
    );

    await t.test(
      'publication summaries and sparse candidate badges reflect persisted state with read-only details',
      async () => {
        const page = await newPage();
        runs = [publicationRun()];
        await page.goto(`${origin}/?off`);
        const table = page.getByRole('table', { name: /生成任务/ });
        await expect(table.getByRole('columnheader', { name: '发布情况' })).toBeVisible();
        await expect(table.getByText('生成完成', { exact: true })).toBeVisible();
        await expect(table).toContainText('候选 4 条 · 已发布 1 条 · 未发布 2 条 · 已撤回 1 条');
        await page.getByText('更多操作', { exact: true }).click();
        await page.getByRole('button', { name: '查看任务与私有候选', exact: true }).click();
        const published = page.getByRole('article', { name: '候选信号 1', exact: true });
        const withdrawn = page.getByRole('article', { name: '候选信号 3', exact: true });
        const draft = page.getByRole('article', { name: '候选信号 4', exact: true });
        const unpublished = page.getByRole('article', { name: '候选信号 5', exact: true });
        await expect(published.getByText('已发布', { exact: true })).toBeVisible();
        await expect(withdrawn.getByText('已撤回', { exact: true })).toBeVisible();
        await expect(draft.getByText('草稿 · 未发布', { exact: true })).toBeVisible();
        await expect(unpublished.getByText('未发布', { exact: true })).toBeVisible();
        await expect(published.getByRole('link', { name: '查看正式信号' })).toHaveAttribute(
          'href',
          '/signals/editorial-11111111111141118111111111111111',
        );
        await expect(
          published.getByRole('link', { name: '修改或撤回候选 1 对应信号' }),
        ).toHaveAttribute('href', `/admin/signal-review/${liveDetailId}/0`);
        await expect(page.getByRole('link', { name: '查看正式信号' })).toHaveCount(1);
        await expect(page.getByText('待审核 · 未发布', { exact: true })).toHaveCount(0);
        assert.deepEqual(commands, [{ action: 'detail', id: liveDetailId }]);
        assert.equal(preflightRequests.length, 0);
        await page.close();
      },
    );

    await t.test('expired candidates have independent summary and detail labels', async () => {
      const page = await newPage();
      try {
        const run = publicationRun();
        run.publication.candidates.find((c) => c.index === 4).status = 'expired';
        runs = [run];
        await page.goto(`${origin}/?off`);
        await expect(page.getByRole('table', { name: /生成任务/ })).toContainText(
          '候选 4 条 · 已发布 1 条 · 未发布 1 条 · 已撤回 1 条 · 已过期 1 条',
        );
        await page.getByText('更多操作', { exact: true }).click();
        await page.getByRole('button', { name: '查看任务与私有候选', exact: true }).click();
        await expect(
          page
            .getByRole('article', { name: '候选信号 5', exact: true })
            .getByText('已过期', { exact: true }),
        ).toBeVisible();
      } finally {
        await page.close();
      }
    });
    await t.test(
      'missing, unavailable or incomplete publication reads never label candidates as unpublished',
      async () => {
        for (const publication of [
          undefined,
          { state: 'unavailable', candidates: [] },
          { state: 'available', candidates: [] },
        ]) {
          const page = await newPage();
          runs = [{ ...publicationRun(), publication }];
          await page.goto(`${origin}/?off`);
          await expect(
            page
              .getByRole('table')
              .getByText(publication?.state === 'available' ? '暂无可发布候选' : '发布状态待核对'),
          ).toBeVisible();
          await page.getByText('更多操作', { exact: true }).click();
          await page.getByRole('button', { name: '查看任务与私有候选', exact: true }).click();
          const candidate = page.getByRole('article', { name: '候选信号 1', exact: true });
          await expect(candidate.getByText('发布状态待核对', { exact: true })).toBeVisible();
          await expect(candidate.getByText('未发布', { exact: true })).toHaveCount(0);
          await expect(candidate.getByText('待审核 · 未发布', { exact: true })).toHaveCount(0);
          await expect(page.getByRole('link', { name: '查看正式信号' })).toHaveCount(0);
          assert.deepEqual(commands, [{ action: 'detail', id: liveDetailId }]);
          assert.equal(preflightRequests.length, 0);
          await page.close();
        }
      },
    );

    await t.test(
      'completed task publication refresh updates published to withdrawn without model or mutation calls',
      async () => {
        const page = await newPage();
        runs = [publicationRun()];
        await page.clock.install();
        await page.goto(`${origin}/?live-detail`);
        await page.clock.fastForward(15100);
        const candidate = page.getByRole('article', { name: '候选信号 1', exact: true });
        await expect(candidate.getByText('已发布', { exact: true })).toBeVisible();
        await expect(candidate.getByRole('link', { name: '查看正式信号' })).toBeVisible();
        runs[0].publication.candidates.find((entry) => entry.index === 0).status = 'withdrawn';
        await page.getByRole('button', { name: '刷新任务与发布状态', exact: true }).click();
        await expect(candidate.getByText('已撤回', { exact: true })).toBeVisible();
        await expect(candidate.getByRole('link', { name: '查看正式信号' })).toHaveCount(0);
        assert.deepEqual(commands, [
          { action: 'detail', id: liveDetailId },
          { action: 'detail', id: liveDetailId },
        ]);
        assert.deepEqual(detailRequestMethods, ['GET', 'GET']);
        assert.equal(dashboardRequests, 0);
        assert.equal(preflightRequests.length, 0);
        await page.clock.fastForward(15000);
        assert.equal(commands.length, 2);
        await page.close();
      },
    );

    await t.test(
      'unified parsed source picker preserves the selected batch without calling AI',
      async () => {
        const page = await newPage();
        await page.goto(origin);
        await expect(page.getByLabel('导入批次', { exact: true })).toHaveCount(0);
        const picker = page.getByLabel('导入已解析资料');
        await picker.selectOption(otherItemId);
        await page.getByLabel('分阶段模型配置').selectOption(profileId);
        await page.getByRole('checkbox').check();
        await picker.selectOption(itemId);
        await expect(page.getByRole('checkbox')).not.toBeChecked();
        await picker.selectOption(otherItemId);
        await page.getByRole('checkbox').check();
        await page.getByLabel('搜索生成任务', { exact: true }).fill('不会匹配的筛选');
        await page
          .getByRole('combobox', { name: '生成任务状态', exact: true })
          .selectOption('failed');
        await page.getByRole('button', { name: '创建生成任务（不调用 AI）', exact: true }).click();
        await expect(page.getByRole('table').getByText('待执行', { exact: true })).toBeVisible();
        await expect(page.getByRole('region', { name: '生成任务列表', exact: true })).toBeFocused();
        await expect(page.getByLabel('搜索生成任务', { exact: true })).toHaveValue('');
        await expect(page.getByRole('combobox', { name: '生成任务状态', exact: true })).toHaveValue(
          'all',
        );
        await expect(page.getByRole('heading', { name: '当前请求', exact: true })).toHaveCount(0);
        await expect(page.getByRole('heading', { name: '请求恢复', exact: true })).toHaveCount(0);
        assert.equal(commands.length, 1);
        assert.equal(commands[0].batchId, otherBatchId);
        assert.equal(commands[0].itemId, otherItemId);
        assert.equal(commands[0].action, 'create');
        await page.close();
      },
    );

    await t.test(
      'old capability warnings do not block creating a task or call AI automatically',
      async () => {
        const page = await newPage();
        profileWarnings = ['extract:structured_output_test_old'];
        await page.goto(origin);
        await selectInput(page);
        await page.getByLabel('导入已解析资料').selectOption(smallItemId);
        await expect(
          page.getByRole('status').filter({ hasText: '部分能力测试已超过 24 小时' }),
        ).toBeVisible();
        await page.getByRole('button', { name: '检查生成资料（不调用 AI）', exact: true }).click();
        await expect(
          page.getByText(
            '资料检查完成，未创建任务、预留预算或调用 AI。检查通过不代表事实已核验。',
            { exact: true },
          ),
        ).toBeVisible();
        await page.getByRole('checkbox').check();
        await expect(
          page.getByRole('button', { name: '创建生成任务（不调用 AI）', exact: true }),
        ).toBeEnabled();
        assert.equal(commands.filter((c) => ['create', 'execute'].includes(c.action)).length, 0);
        await page.close();
      },
    );

    await t.test(
      'compact generation tasks filter and sort locally with keyboard headers',
      async () => {
        const page = await newPage();
        runs = [
          {
            id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            source_name: 'Alpha document',
            status: 'completed',
            created_at: '2026-11-10T10:00:00Z',
            charged_microusd: '10000000',
          },
          {
            id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
            source_name: 'Beta document',
            status: 'failed',
            created_at: '2026-11-12T10:00:00Z',
            charged_microusd: '900000',
            error_code: 'generation_failed',
          },
          {
            id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
            source_name: 'Gamma document',
            status: 'completed',
            created_at: '2026-11-11T10:00:00Z',
            charged_microusd: '2000000',
          },
        ].map((run) => ({
          batch_id: batchId,
          item_id: itemId,
          profile_id: profileId,
          profile_revision: 2,
          reserved_microusd: '10000000',
          can_delete: true,
          ...run,
        }));
        await page.goto(origin);
        const table = page.getByRole('table', { name: '生成任务', exact: true });
        const rowNames = () => table.getByRole('rowheader').getByRole('link').allTextContents();
        await expect(table.getByRole('rowheader')).toHaveCount(3);
        assert.deepEqual(await rowNames(), ['Beta document', 'Gamma document', 'Alpha document']);
        await expect(table.getByRole('columnheader', { name: /创建时间/ })).toHaveAttribute(
          'aria-sort',
          'descending',
        );
        const costHeader = table.getByRole('button', { name: '费用' });
        await costHeader.focus();
        await page.keyboard.press('Enter');
        assert.deepEqual(await rowNames(), ['Beta document', 'Gamma document', 'Alpha document']);
        await expect(table.getByRole('columnheader', { name: /费用/ })).toHaveAttribute(
          'aria-sort',
          'ascending',
        );
        await costHeader.click();
        assert.deepEqual(await rowNames(), ['Alpha document', 'Gamma document', 'Beta document']);
        await page
          .getByRole('combobox', { name: '生成任务状态', exact: true })
          .selectOption('completed');
        await page.getByLabel('搜索生成任务', { exact: true }).fill('Gamma');
        await expect(table.getByRole('rowheader')).toHaveCount(1);
        await expect(table.getByRole('rowheader')).toContainText('Gamma document');
        await page.getByLabel('搜索生成任务', { exact: true }).fill('missing');
        await expect(table.getByText('没有匹配的已加载任务。')).toBeVisible();
        await page
          .getByRole('group', { name: '生成任务筛选', exact: true })
          .getByRole('button', { name: '重置筛选与排序' })
          .click();
        assert.deepEqual(await rowNames(), ['Beta document', 'Gamma document', 'Alpha document']);
        assert.deepEqual(commands, []);
        assert.equal(dashboardRequests, 1);
        await page.close();
      },
    );

    await t.test(
      'queued and running phases refresh read-only, terminal results stop polling',
      async () => {
        const page = await newPage();
        runs = [
          {
            id: '77777777-7777-4777-8777-777777777777',
            status: 'pending',
            progress_phase: 'queued',
            batch_id: batchId,
            item_id: itemId,
            profile_id: profileId,
            profile_revision: 2,
            reserved_microusd: 0,
            charged_microusd: 0,
            created_at: new Date().toISOString(),
          },
        ];
        await page.clock.install();
        await page.goto(origin);
        await expect(page.getByText('排队中', { exact: true })).toBeVisible();
        await expect(page.getByRole('progressbar', { name: '已完成的任务阶段' })).toHaveAttribute(
          'value',
          '0',
        );
        runs[0] = {
          ...runs[0],
          status: 'running',
          progress_phase: 'generating',
          started_at: new Date().toISOString(),
        };
        await page.clock.fastForward(15100);
        await expect(page.getByText('模型生成中', { exact: true })).toBeVisible();
        await expect(page.getByRole('progressbar', { name: '已完成的任务阶段' })).toHaveAttribute(
          'value',
          '2',
        );
        await expect(page.getByRole('progressbar', { name: '模型生成中' })).not.toHaveAttribute(
          'value',
        );
        assert.deepEqual(commands, []);
        assert.deepEqual(progressRequests, [{ method: 'GET', ids: [liveDetailId] }]);
        runs[0] = {
          ...runs[0],
          status: 'completed',
          progress_phase: 'saving',
          finished_at: new Date().toISOString(),
        };
        await page.clock.fastForward(15100);
        await expect(page.getByRole('table').getByText('生成完成', { exact: true })).toBeVisible();
        await expect(page.getByRole('progressbar', { name: '已完成的任务阶段' })).toHaveCount(0);
        await expect.poll(() => commands).toEqual([{ action: 'detail', id: liveDetailId }]);
        const count = commands.length;
        const progressCount = progressRequests.length;
        await page.clock.fastForward(31000);
        assert.equal(commands.length, count);
        assert.equal(progressRequests.length, progressCount);
        await page.close();
      },
    );
    await t.test(
      'multiple active rows share one small progress request and fetch full detail only at completion',
      async () => {
        const page = await newPage();
        runs = [liveDetailId, pendingItemId].map((id) => ({
          id,
          status: 'running',
          progress_phase: 'generating',
          batch_id: batchId,
          item_id: itemId,
          profile_id: profileId,
          profile_revision: 2,
          snapshot: { source: 'PRIVATE_LARGE_SOURCE_SENTINEL' },
          result: { candidates: [], reason: 'PRIVATE_RESULT_SENTINEL' },
        }));
        await page.clock.install();
        await page.goto(origin);
        await expect(page.getByRole('link', { name: '任务详情' })).toHaveCount(2);
        await page.clock.fastForward(15100);
        await expect.poll(() => progressRequests.length).toBe(1);
        assert.deepEqual(new Set(progressRequests[0].ids), new Set([liveDetailId, pendingItemId]));
        assert.equal(progressRequests[0].method, 'GET');
        assert.deepEqual(commands, []);
        assert.equal(dashboardRequests, 1);
        await expect(page.getByText('PRIVATE_LARGE_SOURCE_SENTINEL')).toHaveCount(0);
        await expect(page.getByText('PRIVATE_RESULT_SENTINEL')).toHaveCount(0);

        runs = runs.map((run) => ({ ...run, status: 'completed', progress_phase: 'saving' }));
        await page.clock.fastForward(15100);
        await expect(page.getByRole('table').getByText('生成完成', { exact: true })).toHaveCount(2);
        await expect.poll(() => commands.length).toBe(2);
        assert.deepEqual(
          commands.map((command) => command.id).sort(),
          [liveDetailId, pendingItemId].sort(),
        );
        assert.ok(commands.every((command) => command.action === 'detail'));
        const progressCount = progressRequests.length;
        await page.clock.fastForward(61000);
        assert.equal(commands.length, 2);
        assert.equal(progressRequests.length, progressCount);
        assert.equal(dashboardRequests, 1);
        await page.close();
      },
    );

    for (const surface of ['list', 'live-detail']) {
      await t.test(
        `${surface} pauses hidden polling and refreshes once immediately on resume`,
        async () => {
          const page = await newPage();
          runs = [{ id: liveDetailId, status: 'running', progress_phase: 'generating' }];
          await page.addInitScript(() => {
            globalThis.syntheticHidden = false;
            Object.defineProperty(globalThis.document, 'hidden', {
              configurable: true,
              get: () => globalThis.syntheticHidden,
            });
            Object.defineProperty(globalThis.document, 'visibilityState', {
              configurable: true,
              get: () => (globalThis.syntheticHidden ? 'hidden' : 'visible'),
            });
          });
          await page.clock.install();
          await page.goto(surface === 'list' ? origin : `${origin}/?live-detail`);
          await expect(page.getByText('模型生成中', { exact: true })).toBeVisible();
          await page.evaluate(() => {
            globalThis.syntheticHidden = true;
            globalThis.document.dispatchEvent(new globalThis.Event('visibilitychange'));
          });
          await page.clock.fastForward(61000);
          assert.equal(progressRequests.length, 0);
          assert.equal(commands.length, 0);
          await page.evaluate(() => {
            globalThis.syntheticHidden = false;
            globalThis.document.dispatchEvent(new globalThis.Event('visibilitychange'));
          });
          await expect.poll(() => progressRequests.length).toBe(1);
          assert.deepEqual(progressRequests, [{ method: 'GET', ids: [liveDetailId] }]);
          assert.equal(commands.length, 0);
          await page.clock.fastForward(5100);
          assert.equal(progressRequests.length, 1);
          await page.clock.fastForward(10100);
          await expect.poll(() => progressRequests.length).toBe(2);
          assert.equal(commands.length, 0);
          await page.close();
        },
      );

      await t.test(
        `${surface} preserves the original task on missing or invalid progress without calling AI`,
        async () => {
          for (const response of [
            { runs: [] },
            { runs: [{ id: pendingItemId, status: 'completed' }] },
            { runs: [{ id: liveDetailId, status: 'invented_status' }] },
          ]) {
            const page = await newPage();
            runs = [{ id: liveDetailId, status: 'running', progress_phase: 'generating' }];
            progressResponse = response;
            await page.clock.install();
            await page.goto(surface === 'list' ? origin : `${origin}/?live-detail`);
            await expect(page.getByText('模型生成中', { exact: true })).toBeVisible();
            await page.clock.fastForward(15100);
            await expect.poll(() => progressRequests.length).toBe(1);
            await expect(page.getByText('模型生成中', { exact: true })).toBeVisible();
            if (surface === 'list') {
              await expect(page.getByRole('link', { name: '任务详情' })).toHaveAttribute(
                'href',
                `/admin/signal-generation/${liveDetailId}`,
              );
            } else {
              await expect(page.getByText(`任务：${liveDetailId}`, { exact: true })).toBeVisible();
            }
            await page.clock.fastForward(61000);
            assert.deepEqual(commands, []);
            assert.equal(preflightRequests.length, 0);
            assert.equal(runs[0].status, 'running');
            await page.close();
          }
        },
      );
    }

    await t.test(
      'fixed-link detail refreshes persisted candidates and stops polling at completion',
      async () => {
        const page = await newPage();
        await page.setViewportSize({ width: 390, height: 844 });
        runs = [
          {
            id: '77777777-7777-4777-8777-777777777777',
            status: 'running',
            progress_phase: 'generating',
          },
        ];
        await page.clock.install();
        await page.goto(`${origin}/?live-detail`);
        await expect(page.getByText('模型生成中', { exact: true })).toBeVisible();
        runs[0] = {
          ...runs[0],
          status: 'completed',
          result: { classification: 'private', candidates: [], reason: 'Synthetic saved result' },
        };
        await page.clock.fastForward(15100);
        await expect(page.getByText('Synthetic saved result', { exact: true })).toHaveCount(0);
        await expect(
          page.getByText('本次没有生成可供审核的候选信号。', { exact: true }),
        ).toBeVisible();
        await expect(page.getByRole('progressbar', { name: '已完成的任务阶段' })).toHaveAttribute(
          'value',
          '5',
        );
        assert.equal(
          await page.evaluate(
            () => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth,
          ),
          true,
        );
        assert.deepEqual(commands, [{ action: 'detail', id: liveDetailId }]);
        assert.deepEqual(progressRequests, [{ method: 'GET', ids: [liveDetailId] }]);
        const count = commands.length;
        const progressCount = progressRequests.length;
        await page.clock.fastForward(31000);
        assert.equal(commands.length, count);
        assert.equal(progressRequests.length, progressCount);
        assert.ok(commands.every((command) => command.action === 'detail'));
        await page.close();
      },
    );
    await t.test(
      'fixed-link queued detail requires confirmation and resolves only its displayed dispatch without AI',
      async () => {
        const page = await newPage();
        runs = [queuedLiveDetail()];
        await page.clock.install();
        await page.goto(`${origin}/?live-detail&queued`);
        const resolveButton = page.getByRole('button', { name: '结束排队并标记失败', exact: true });
        await expect(page.getByText('排队中', { exact: true })).toBeVisible();
        await expect(resolveButton).toBeEnabled();

        await resolveButton.click();
        const confirmation = page.getByRole('group', { name: '确认结束排队', exact: true });
        await expect(confirmation).toBeVisible();
        await expect(confirmation).toContainText('原记录和费用保留，不会调用 AI 或重新生成。');
        assert.equal(commands.length, 0);
        await confirmation.getByRole('button', { name: '返回', exact: true }).click();
        assert.equal(commands.length, 0);
        await expect(confirmation).toHaveCount(0);
        await expect(page.getByText('排队中', { exact: true })).toBeVisible();
        await expect(resolveButton).toBeEnabled();

        await resolveButton.click();
        await confirmation.getByRole('button', { name: '确认标记失败', exact: true }).click();
        await expect(page.getByText('失败，需核对原任务', { exact: true })).toBeVisible();
        await expect(
          page
            .getByRole('status')
            .filter({ hasText: '已结束排队并标记为失败。原记录和费用保留，未调用 AI。' }),
        ).toBeVisible();
        await expect(resolveButton).toHaveCount(0);
        await expect(confirmation).toHaveCount(0);
        assert.deepEqual(commands, [
          {
            action: 'resolve_queue',
            id: liveDetailId,
            queuedAt: '2026-10-03T09:49:00.123Z',
          },
        ]);
        assert.equal(runs.length, 1);
        assert.equal(runs[0].reserved_microusd, '0');
        assert.equal(runs[0].charged_microusd, '0');
        await page.clock.fastForward(15000);
        assert.equal(commands.length, 1);
        await page.close();
      },
    );
    for (const conflict of ['task_active', 'stale_attempt']) {
      await t.test(
        `fixed-link queued detail keeps its state after ${conflict} conflict`,
        async () => {
          const page = await newPage();
          runs = [queuedLiveDetail()];
          rejectedError = conflict;
          await page.clock.install();
          await page.goto(`${origin}/?live-detail&queued`);
          const resolveButton = page.getByRole('button', {
            name: '结束排队并标记失败',
            exact: true,
          });
          await resolveButton.click();
          const confirmButton = page.getByRole('button', { name: '确认标记失败', exact: true });
          await confirmButton.click();
          await expect(
            page
              .getByRole('status')
              .filter({ hasText: '任务已开始执行或排队状态已变化，未标记失败。请刷新核对。' }),
          ).toBeVisible();
          await expect(page.getByText('排队中', { exact: true })).toBeVisible();
          await expect(confirmButton).toBeEnabled();
          await expect(page.getByText('失败，需核对原任务', { exact: true })).toHaveCount(0);
          await expect(page.getByText('SYNTHETIC_RAW_PROVIDER_DIAGNOSTIC')).toHaveCount(0);
          assert.deepEqual(
            commands.map((command) => command.action),
            ['resolve_queue'],
          );
          assert.equal(runs[0].status, 'pending');
          await page.close();
        },
      );
    }
    await t.test(
      'fixed-link inline confirmation preserves the original queued timestamp across read-only refreshes',
      async () => {
        const page = await newPage();
        runs = [queuedLiveDetail()];
        await page.clock.install();
        await page.goto(`${origin}/?live-detail&queued`);
        await page.getByRole('button', { name: '结束排队并标记失败', exact: true }).click();
        const confirmation = page.getByRole('group', { name: '确认结束排队', exact: true });
        await expect(confirmation).toBeVisible();
        assert.equal(commands.length, 0);

        const newerQueuedAt = '2026-10-03T10:00:00.456Z';
        runs[0] = { ...runs[0], progress_at: newerQueuedAt };
        await page.clock.fastForward(15100);
        await expect(page.locator('pre')).toContainText(newerQueuedAt);
        await expect(confirmation).toBeVisible();
        assert.deepEqual(commands, []);
        assert.deepEqual(progressRequests, [{ method: 'GET', ids: [liveDetailId] }]);

        await confirmation.getByRole('button', { name: '确认标记失败', exact: true }).click();
        await expect(
          page
            .getByRole('status')
            .filter({ hasText: '任务已开始执行或排队状态已变化，未标记失败。请刷新核对。' }),
        ).toBeVisible();
        assert.deepEqual(
          commands.filter((command) => command.action !== 'detail'),
          [{ action: 'resolve_queue', id: liveDetailId, queuedAt: '2026-10-03T09:49:00.123Z' }],
        );
        await expect(page.getByText('排队中', { exact: true })).toBeVisible();
        await expect(page.getByText('失败，需核对原任务', { exact: true })).toHaveCount(0);
        assert.equal(runs[0].status, 'pending');
        assert.equal(runs[0].progress_at, newerQueuedAt);
        await page.close();
      },
    );
    await t.test(
      'name-first selection and confirmed task deletion clear the pending request without calling AI',
      async () => {
        const page = await newPage();
        await page.goto(origin);
        await selectInput(page);
        await expect(page.getByLabel('导入已解析资料').locator('option:checked')).not.toHaveText(
          batchId,
        );
        await page.getByRole('checkbox', { name: /我允许/ }).check();
        await page.getByRole('button', { name: '创建生成任务（不调用 AI）', exact: true }).click();
        await expect(page.getByRole('link', { name: '任务详情', exact: true })).toHaveCount(1);
        page.once('dialog', (dialog) => dialog.dismiss());
        await page.getByText('更多操作', { exact: true }).click();
        await page.getByRole('button', { name: '删除任务', exact: true }).click();
        await expect(page.getByRole('link', { name: '任务详情', exact: true })).toHaveCount(1);
        page.once('dialog', (dialog) => dialog.accept());
        await page.getByRole('button', { name: '删除任务', exact: true }).click();
        await expect(page.getByText('暂无生成任务。')).toBeVisible();
        await expect(page.getByLabel('导入已解析资料')).toBeEnabled();
        assert.equal(
          await page.evaluate((key) => globalThis.sessionStorage.getItem(key), storageKey),
          null,
        );
        assert.equal(commands.filter((entry) => entry.action === 'run').length, 0);
        await page.close();
      },
    );

    await t.test(
      'source inspection is explicit, blocks oversized creation and resets on input change',
      async () => {
        const page = await newPage();
        await page.goto(origin);
        await selectInput(page);
        assert.equal(commands.length, 0);
        await page.getByRole('button', { name: '检查生成资料（不调用 AI）' }).click();
        await expect(page.getByRole('heading', { name: '资料超出单次生成上限' })).toBeVisible();
        await page.getByRole('checkbox').last().check();
        await expect(
          page.getByRole('button', { name: '创建生成任务（不调用 AI）', exact: true }),
        ).toBeDisabled();
        assert.deepEqual(
          commands.map((c) => c.action),
          ['inspect_source'],
        );
        await page.getByLabel('导入已解析资料').selectOption(smallItemId);
        await expect(page.getByRole('heading', { name: '资料超出单次生成上限' })).toHaveCount(0);
        await page.getByRole('button', { name: '检查生成资料（不调用 AI）' }).click();
        await expect(page.getByRole('heading', { name: '资料大小符合生成要求' })).toBeVisible();
        assert.equal(runs.length, 0);
        assert.deepEqual(
          commands.map((c) => c.action),
          ['inspect_source', 'inspect_source'],
        );
        await page.close();
      },
    );

    for (const terminalStatus of ['unknown', 'failed', 'cancelled', 'completed']) {
      await t.test(
        `${terminalStatus} tracking clears only after the server lease ends`,
        async () => {
          const page = await newPage();
          const id = '55555555-5555-4555-8555-555555555555';
          runs = [
            {
              id,
              batch_id: batchId,
              item_id: itemId,
              profile_id: profileId,
              profile_revision: 2,
              status: terminalStatus,
              can_delete: false,
              reserved_microusd: '203730',
              charged_microusd: '203730',
              result: null,
            },
          ];
          await page.goto(origin);
          await page.evaluate(
            ({ key, value }) => globalThis.sessionStorage.setItem(key, JSON.stringify(value)),
            {
              key: storageKey,
              value: { id, batchId, itemId, profileId, profileRevision: 2 },
            },
          );
          await page.reload();
          await expect(page.getByLabel('导入已解析资料')).toBeDisabled();
          assert.notEqual(
            await page.evaluate((key) => globalThis.sessionStorage.getItem(key), storageKey),
            null,
          );
          runs[0].can_delete = true;
          await page.getByRole('button', { name: '手动刷新列表' }).click();
          await expect(page.getByLabel('导入已解析资料')).toBeEnabled();
          assert.equal(
            await page.evaluate((key) => globalThis.sessionStorage.getItem(key), storageKey),
            null,
          );
          await expect(page.getByRole('checkbox').last()).not.toBeChecked();
          assert.equal(runs.length, 1);
          assert.equal(runs[0].charged_microusd, '203730');
          assert.equal(commands.length, 0);
          await page.close();
        },
      );
    }

    await t.test(
      'uncertain outcomes are failed tasks and can be deleted after the execution lease ends',
      async () => {
        const page = await newPage();
        runs = [
          {
            id: '55555555-5555-4555-8555-555555555555',
            batch_id: batchId,
            item_id: itemId,
            profile_id: profileId,
            profile_revision: 2,
            status: 'failed',
            can_delete: false,
            error_code: 'generation_timeout',
            reserved_microusd: '203730',
            charged_microusd: '203730',
            result: null,
          },
        ];
        await page.goto(origin);
        await page.getByText('查看失败原因', { exact: true }).click();
        await expect(page.getByText('生成达到本次任务的截止时间', { exact: false })).toBeVisible();
        await page.getByText('诊断与使用说明', { exact: true }).click();
        await expect(
          page.getByText('执行后立即提交后台长任务，模型最多等待 25 分钟', { exact: false }),
        ).toBeVisible();
        await expect(page.getByRole('table').getByText('失败', { exact: true })).toBeVisible();
        await expect(
          page.getByRole('button', { name: '执行生成（调用 AI，可能计费）', exact: true }),
        ).toHaveCount(0);
        assert.equal(commands.length, 0);
        await page.getByText('更多操作', { exact: true }).click();
        await expect(page.getByRole('button', { name: '删除任务', exact: true })).toBeDisabled();
        await expect(page.getByText('执行保护期尚未结束', { exact: false })).toBeVisible();
        runs[0].can_delete = true;
        await page.getByRole('button', { name: '手动刷新列表' }).click();
        await expect(page.getByRole('button', { name: '删除任务', exact: true })).toBeEnabled();
        page.once('dialog', (dialog) => dialog.accept());
        await page.getByRole('button', { name: '删除任务', exact: true }).click();
        await expect(page.getByText('任务已删除。', { exact: true })).toBeVisible();
        await expect(page.getByRole('table').getByText('失败', { exact: true })).toHaveCount(0);
        assert.deepEqual(
          commands.map((command) => command.action),
          ['delete'],
        );
        await page.close();
      },
    );

    await t.test(
      'disabled generation still lists and displays saved candidates without mutations',
      async () => {
        const page = await newPage();
        const id = '55555555-5555-4555-8555-555555555555';
        runs = [
          {
            id,
            batch_id: batchId,
            item_id: itemId,
            profile_id: profileId,
            profile_revision: 2,
            status: 'completed',
            reserved_microusd: 10,
            charged_microusd: 10,
            result: {
              candidates: [
                {
                  title: 'Saved historical candidate',
                  summary: 'Saved historical summary',
                  event_date: '2024-04-24',
                  persons: [
                    {
                      name: 'Saved person',
                      role: 'Researcher',
                      organization: 'Saved organization',
                      evidence: [{ fragment_id: 'fragment-1', quote: 'Original person quote' }],
                    },
                  ],
                  claims: [
                    {
                      text: 'Saved claim',
                      evidence: [{ fragment_id: 'fragment-2', quote: 'Original claim quote' }],
                    },
                  ],
                },
              ],
            },
          },
          {
            id: pendingItemId,
            batch_id: batchId,
            item_id: itemId,
            profile_id: profileId,
            profile_revision: 2,
            status: 'pending',
            reserved_microusd: 10,
            charged_microusd: 0,
          },
        ];
        await page.goto(`${origin}/?off`);
        await expect(
          page.getByText('仍可查看历史任务与已保存候选', { exact: false }),
        ).toBeVisible();
        await expect(page.getByRole('link', { name: '任务详情' })).toHaveCount(2);
        await expect.poll(() => dashboardRequests).toBe(1);
        assert.equal(commands.length, 0);
        await expect(
          page.getByRole('button', { name: '创建生成任务（不调用 AI）', exact: true }),
        ).toBeDisabled();
        await expect(
          page.getByRole('button', { name: '执行生成（调用 AI，可能计费）', exact: true }),
        ).toBeDisabled();
        await expect(
          page.getByRole('button', { name: '取消未执行任务', exact: true }),
        ).toBeDisabled();
        await page.getByRole('button', { name: '手动刷新列表', exact: true }).click();
        await expect.poll(() => dashboardRequests).toBe(2);
        await page.getByText('更多操作', { exact: true }).first().click();
        await page.getByRole('button', { name: '查看任务与私有候选', exact: true }).first().click();
        await expect(
          page.getByRole('heading', { name: 'Saved historical candidate' }),
        ).toBeVisible();
        await expect(page.getByText('Saved historical summary', { exact: true })).toBeVisible();
        await expect(
          page.getByText('Saved person · Researcher · Saved organization', { exact: true }),
        ).toBeVisible();
        await page.getByText(/核对要点 1 的原文证据/).click();
        await expect(
          page.getByRole('listitem').filter({ hasText: 'Original claim quote' }),
        ).toBeVisible();
        assert.deepEqual(commands, [{ action: 'detail', id }]);
        await page.reload();
        await expect(page.getByRole('link', { name: '任务详情' })).toHaveCount(2);
        assert.deepEqual(commands, [{ action: 'detail', id }]);
        await page.close();
      },
    );

    await t.test(
      'output failures survive list, expanded detail and live detail readback without paid calls',
      async () => {
        const page = await newPage();
        const expected = '模型输出的 candidates 字段不是候选数组';
        runs = [
          {
            id: liveDetailId,
            batch_id: batchId,
            item_id: itemId,
            profile_id: profileId,
            profile_revision: 2,
            status: 'failed',
            error_code: 'generation_invalid_candidates',
            reserved_microusd: 1000,
            charged_microusd: 100,
            result: null,
          },
        ];
        await page.goto(`${origin}/?off`);
        await page.getByText('查看失败原因', { exact: true }).click();
        await expect(page.getByRole('table').getByText(expected, { exact: false })).toBeVisible();
        await page.getByText('更多操作', { exact: true }).click();
        await page.getByRole('button', { name: '查看任务与私有候选', exact: true }).click();
        await expect(
          page
            .getByRole('region', { name: '已保存的任务详情' })
            .getByText(expected, { exact: false }),
        ).toBeVisible();
        await page.reload();
        await page.getByText('查看失败原因', { exact: true }).click();
        await expect(page.getByRole('table').getByText(expected, { exact: false })).toBeVisible();
        await page.goto(`${origin}/?live-detail`);
        await page.getByRole('button', { name: '刷新任务与发布状态' }).click();
        await expect(page.getByLabel('任务失败原因')).toContainText(expected);
        assert.ok(detailRequestMethods.length >= 1);
        assert.ok(detailRequestMethods.every((method) => method === 'GET'));
        assert.ok(commands.length >= 2);
        assert.ok(commands.every((command) => command.action === 'detail'));
        assert.equal(runs[0].charged_microusd, 100);
        await page.close();
      },
    );

    await t.test(
      'saved mixed and rejected results show bounded field diagnostics without invoking AI',
      async () => {
        for (const mixed of [true, false]) {
          const page = await newPage();
          const id = '55555555-5555-4555-8555-555555555555';
          runs = [
            {
              id,
              batch_id: batchId,
              item_id: itemId,
              profile_id: profileId,
              profile_revision: 2,
              status: mixed ? 'completed' : 'failed',
              error_code: mixed ? null : 'generation_invalid_output',
              result: {
                classification: 'private',
                validation_version: 1,
                reason: '合成验收',
                candidates: mixed
                  ? [
                      {
                        index: 2,
                        title: '保留的合格候选',
                        summary: '<script>unsafe()</script>',
                        persons: [],
                        organizations: [],
                        claims: [],
                      },
                    ]
                  : [],
                rejected: [
                  {
                    index: 1,
                    classification: 'private',
                    status: 'rejected',
                    errors: [
                      { field: 'title', code: 'title_too_long' },
                      { field: 'event_date_evidence', code: 'unknown_date_has_evidence' },
                    ],
                  },
                ],
              },
            },
          ];
          await page.goto(`${origin}/?off`);
          await page.getByText('更多操作', { exact: true }).click();
          await page.getByRole('button', { name: '查看任务与私有候选', exact: true }).click();
          await expect(
            page.getByText(`已保留私有候选 ${mixed ? 1 : 0} 条，拒绝 1 条。`, { exact: false }),
          ).toBeVisible();
          await expect(
            page.getByRole('heading', { name: '原始候选 2', exact: true }),
          ).toBeVisible();
          await expect(page.getByText('title：标题超过 80 个字符', { exact: false })).toBeVisible();
          await expect(
            page.getByText('event_date_evidence：日期未知时', { exact: false }),
          ).toBeVisible();
          if (mixed) {
            await expect(
              page.getByRole('article', { name: '候选信号 3', exact: true }),
            ).toBeVisible();
            await expect(page.getByText('候选 3', { exact: true })).toBeVisible();
            await expect(page.getByText('未识别相关组织，需补充核对。')).toBeVisible();
            await expect(page.getByRole('heading', { name: '保留的合格候选' })).toBeVisible();
            await expect(page.getByText('未提供可核对的主张。')).toBeVisible();
            await expect(page.getByText('未识别关键人物，需补充核对。')).toBeVisible();
            await expect(page.getByText('日期尚未确认，待补齐', { exact: false })).toBeVisible();
            await page.getByText('核对事件日期的来源依据', { exact: true }).click();
            await expect(page.getByText('未提供原文证据，需人工补充核对。')).toBeVisible();
            await expect(
              page.getByText('<script>unsafe()</script>', { exact: true }),
            ).toBeVisible();
          }
          assert.ok(commands.every((command) => command.action === 'detail'));
          await page.close();
        }
      },
    );

    await t.test(
      'unknown-date private drafts expose auxiliary references and review without another AI call',
      async () => {
        const page = await newPage();
        const id = '55555555-5555-4555-8555-555555555555';
        runs = [
          {
            id,
            batch_id: batchId,
            item_id: itemId,
            profile_id: profileId,
            profile_revision: 2,
            status: 'completed',
            error_code: null,
            result: {
              classification: 'private',
              validation_version: 1,
              rejected: [],
              reason: 'private',
              candidates: [
                {
                  index: 0,
                  classification: 'private',
                  status: 'needs_review',
                  title: '日期待确认的合成候选',
                  summary: '合成测试，不调用供应商。',
                  event_date: null,
                  event_date_evidence: [{ fragment_id: 'fragment-1', quote: 'earlier this week' }],
                  persons: [],
                  organizations: [],
                  claims: [],
                  issues: ['needs_public_evidence', 'needs_person_evidence', 'needs_event_time'],
                },
              ],
            },
          },
        ];
        await page.goto(`${origin}/?off`);
        await page.getByText('更多操作', { exact: true }).click();
        await page.getByRole('button', { name: '查看任务与私有候选', exact: true }).click();
        await expect(
          page.getByText('原始候选待补全：事件日期尚未确认', { exact: false }),
        ).toBeVisible();
        await expect(page.getByRole('link', { name: '审核候选 1', exact: true })).toHaveAttribute(
          'href',
          `/admin/signal-review/${id}/0`,
        );
        await page.getByText('查看日期相关辅助引用（日期待确认）', { exact: true }).click();
        await expect(page.getByText('earlier this week', { exact: true })).toBeVisible();
        assert.ok(commands.length > 0);
        assert.ok(commands.every((command) => command.action === 'detail'));
        assert.equal(runs[0].result.candidates[0].event_date, null);
        // The new contract changes the label, never the saved legacy value.
        runs[0].result.candidates[0].date_basis = 'source_published';
        await page.goto(`${origin}/?off`);
        await page.getByText('更多操作', { exact: true }).click();
        await page.getByRole('button', { name: '查看任务与私有候选', exact: true }).click();
        await expect(
          page.getByText('原始候选待补全：原文发布日期尚未确认', { exact: false }),
        ).toBeVisible();
        await expect(
          page.getByText('日期是否为原始新闻或文章的发布日期', { exact: false }),
        ).toBeVisible();
        assert.ok(commands.every((command) => command.action === 'detail'));
        await page.close();
      },
    );

    await t.test(
      'unconfigured history still permits explicit preflight without dashboard or model requests',
      async () => {
        const page = await newPage();
        await page.goto(`${origin}/?off&nohistory`);
        await page.getByText('诊断与使用说明', { exact: true }).click();
        const preflight = page.getByRole('button', { name: '运行只读连接预检', exact: true });
        await expect(preflight).toBeEnabled();
        assert.equal(preflightRequests.length, 0);
        assert.equal(dashboardRequests, 0);
        assert.equal(commands.length, 0);
        let release;
        preflightWait = new Promise((resolve) => {
          release = resolve;
        });
        try {
          await preflight.click();
          await expect.poll(() => preflightRequests.length).toBe(1);
          await expect(preflight).toBeDisabled();
          assert.deepEqual(preflightRequests, [{ method: 'POST', body: {} }]);
          release();
          await expect(page.getByText('只读连接预检通过', { exact: false })).toBeVisible();
          await expect(preflight).toBeEnabled();
          assert.equal(dashboardRequests, 0);
          assert.equal(commands.length, 0);
          await expect(
            page.getByRole('button', { name: '创建生成任务（不调用 AI）', exact: true }),
          ).toBeDisabled();
        } finally {
          release();
          await page.close();
        }
      },
    );

    await t.test(
      'preflight failures and incomplete checks never expose raw diagnostics or claim success',
      async () => {
        const page = await newPage();
        await page.goto(`${origin}/?off&nohistory`);
        await page.getByText('诊断与使用说明', { exact: true }).click();
        const preflight = page.getByRole('button', { name: '运行只读连接预检', exact: true });
        const secret = 'SYNTHETIC_PREFLIGHT_SECRET';
        for (const fixture of [
          {
            status: 503,
            response: {
              status: 'unavailable',
              error: `<script>${secret}</script>`,
              message: `postgresql://user:${secret}@synthetic.invalid/private`,
              checks: { ...passedPreflight().checks, connection: false },
            },
          },
          {
            status: 200,
            response: {
              status: 'ok',
              checks: { configuration: true, connection: true },
              error: secret,
            },
          },
          {
            status: 200,
            response: {
              status: 'ok',
              checks: { ...passedPreflight().checks, permissions: false },
            },
          },
        ]) {
          preflightStatus = fixture.status;
          preflightResponse = fixture.response;
          let release;
          preflightWait = new Promise((resolve) => {
            release = resolve;
          });
          const expectedRequests = preflightRequests.length + 1;
          try {
            await preflight.click();
            await expect.poll(() => preflightRequests.length).toBe(expectedRequests);
            await expect(preflight).toBeDisabled();
            release();
            await expect(preflight).toBeEnabled();
            await expect(page.getByText('只读连接预检通过', { exact: false })).toHaveCount(0);
            await expect(page.getByText(secret, { exact: false })).toHaveCount(0);
            assert.equal(dashboardRequests, 0);
            assert.equal(commands.length, 0);
          } finally {
            release();
          }
        }
        assert.equal(preflightRequests.length, 3);
        await page.close();
      },
    );

    await t.test(
      'no automatic model calls, consent gate, private cards and mobile layout',
      async () => {
        const page = await newPage();
        const errors = [];
        page.on('pageerror', (error) => errors.push(error.message));
        await page.goto(`${origin}/?off`);
        await expect(
          page.getByText('AI 信号生成已关闭或尚未完成配置', { exact: false }),
        ).toBeVisible();
        await expect(
          page.getByRole('button', { name: '创建生成任务（不调用 AI）', exact: true }),
        ).toBeDisabled();
        assert.equal(commands.length, 0);
        await page.goto(origin);
        await selectInput(page);
        await expect(page.getByText('资料发送至：synthetic-provider.example')).toBeVisible();
        await expect(
          page.getByLabel('导入已解析资料').getByRole('option', { name: 'Unparsed source.md' }),
        ).toHaveCount(0);
        await expect(
          page.getByRole('button', { name: '创建生成任务（不调用 AI）', exact: true }),
        ).toBeDisabled();
        assert.equal(commands.length, 0);
        await page.getByRole('checkbox').check();
        await page.getByRole('button', { name: '创建生成任务（不调用 AI）', exact: true }).click();
        await expect(page.getByRole('table').getByText('待执行', { exact: true })).toBeVisible();
        assert.equal(commands.length, 1);
        assert.equal(commands[0].consent, true);
        assert.equal(commands[0].profileRevision, 2);
        await expect(page.getByRole('link', { name: '任务详情', exact: true })).toHaveAttribute(
          'href',
          `/admin/signal-generation/${commands[0].id}`,
        );
        assert.equal(commands.filter((entry) => entry.action === 'run').length, 0);
        await page.getByRole('checkbox').uncheck();
        await expect(
          page.getByRole('button', { name: '执行生成（调用 AI，可能计费）' }),
        ).toBeDisabled();
        await page.getByRole('checkbox').check();
        await page.getByRole('button', { name: '执行生成（调用 AI，可能计费）' }).click();
        await expect(page.getByRole('table').getByText('生成完成', { exact: true })).toBeVisible();
        await expect(page.getByText('PRIVATE_THINKING_SENTINEL', { exact: true })).toHaveCount(0);
        const table = page.getByRole('table', { name: /生成任务/ });
        await expect(table).toBeVisible();
        assert.deepEqual(
          (await table.getByRole('columnheader').allTextContents()).map((text) =>
            text.replace(/[↑↓↕]/g, '').trim(),
          ),
          ['资料 / 任务', '状态', '发布情况', '创建时间', '费用', '操作'],
        );
        await expect(page.getByRole('button', { name: '删除任务', exact: true })).toHaveCount(0);
        const callsBeforeFiltering = commands.length;
        await page.getByLabel('搜索生成任务', { exact: true }).fill('not-a-matching-source');
        await expect(table.getByText('没有匹配的已加载任务。')).toBeVisible();
        await expect(
          page.getByRole('group', { name: '生成任务筛选', exact: true }).getByRole('status'),
        ).toHaveText('显示 0 / 1 条已加载记录');
        await page.getByLabel('搜索生成任务', { exact: true }).fill('Synthetic source');
        await expect(table.getByRole('link', { name: '任务详情' })).toHaveCount(1);
        await page
          .getByRole('combobox', { name: '生成任务状态', exact: true })
          .selectOption('failed');
        await expect(table.getByText('没有匹配的已加载任务。')).toBeVisible();
        await page.getByRole('combobox', { name: '生成任务状态', exact: true }).selectOption('all');
        await page.getByLabel('搜索生成任务', { exact: true }).fill('');
        assert.equal(commands.length, callsBeforeFiltering);
        profileRevision = 3;
        await page.getByRole('button', { name: '手动刷新列表' }).click();
        await expect(table.getByText('历史配置', { exact: true })).toBeVisible();
        await expect(table.getByText('Synthetic private profile', { exact: true })).toHaveCount(0);
        await expect(table.getByText('r2', { exact: true })).toBeVisible();
        await table.scrollIntoViewIfNeeded();
        if (process.env.HZENSE_TABLE_SCREENSHOT)
          await page.screenshot({ path: '/tmp/hzense-generation-table-desktop.png' });
        await expect(
          page.getByText('Synthetic Person · Researcher · Synthetic Organization'),
        ).toBeVisible();
        const candidate = page.getByRole('article', { name: '候选信号 1', exact: true });
        await expect(candidate.getByText('未发布', { exact: true })).toBeVisible();
        await expect(
          candidate.getByText('<img src=x onerror=globalThis.hacked=true>', { exact: true }),
        ).not.toBeVisible();
        await candidate.getByText(/核对要点 1 的原文证据/).click();
        await expect(
          candidate.getByText('<img src=x onerror=globalThis.hacked=true>', { exact: true }),
        ).toBeVisible();
        assert.equal(await page.evaluate(() => globalThis.hacked), undefined);
        await expect(
          candidate.getByRole('complementary', { name: '候选核对辅助信息' }),
        ).toBeVisible();
        await expect(
          candidate.getByText('此原始候选区域仅供阅读核对', { exact: false }),
        ).toBeVisible();
        if (process.env.HZENSE_CANDIDATE_SCREENSHOT) {
          await candidate.scrollIntoViewIfNeeded();
          await page.screenshot({ path: '/tmp/hzense-candidate-desktop.png' });
        }
        assert.equal(commands.filter((entry) => entry.action === 'run').length, 1);
        await page.setViewportSize({ width: 390, height: 844 });
        await expect(page.getByRole('region', { name: '生成任务表格，可横向滚动' })).toBeVisible();
        if (process.env.HZENSE_CANDIDATE_SCREENSHOT) {
          await candidate.scrollIntoViewIfNeeded();
          await page.screenshot({ path: '/tmp/hzense-candidate-mobile.png' });
        }
        if (process.env.HZENSE_TABLE_SCREENSHOT)
          await page.screenshot({ path: '/tmp/hzense-generation-table-mobile.png' });
        assert.equal(
          await page.evaluate(
            () => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth,
          ),
          true,
        );
        await expect(page.getByRole('button', { name: '已核对，准备下一次生成' })).toHaveCount(0);
        await expect(page.getByRole('checkbox')).not.toBeChecked();
        assert.equal(
          await page.evaluate((key) => globalThis.sessionStorage.getItem(key), storageKey),
          null,
        );
        assert.deepEqual(errors, []);
        await page.close();
      },
    );

    await t.test(
      'lost create/run responses recover original UUID without paid retries',
      async () => {
        const page = await newPage();
        await page.goto(origin);
        await selectInput(page);
        await page.getByRole('checkbox').check();
        droppedAction = 'create';
        await page.getByRole('button', { name: '创建生成任务（不调用 AI）', exact: true }).click();
        await expect(page.getByText('请求未确认完成。', { exact: false })).toBeVisible();
        const originalId = commands[0].id;
        const stored = await page.evaluate(
          (key) => JSON.parse(globalThis.sessionStorage.getItem(key)),
          storageKey,
        );
        assert.equal(stored.id, originalId);
        assert.deepEqual(Object.keys(stored).sort(), [
          'batchId',
          'id',
          'itemId',
          'profileId',
          'profileRevision',
        ]);
        assert.equal(commands.length, 1);
        await page.reload();
        await expect(page.getByRole('table').getByText('待执行', { exact: true })).toBeVisible();
        assert.equal(commands.length, 1);
        await expect(
          page.getByRole('button', { name: '执行生成（调用 AI，可能计费）' }),
        ).toBeDisabled();
        await page.getByText('更多操作', { exact: true }).click();
        await page.getByRole('button', { name: '查看任务与私有候选' }).click();
        await expect(page.getByText('已查询原任务，不触发 AI 调用。')).toBeVisible();
        assert.deepEqual(commands.at(-1), { action: 'detail', id: originalId });
        await page.getByRole('checkbox').check();
        droppedAction = 'run';
        await page.getByRole('button', { name: '执行生成（调用 AI，可能计费）' }).click();
        await expect(page.getByText('请求未确认完成。', { exact: false })).toBeVisible();
        await page.reload();
        await expect(page.getByRole('table').getByText('失败', { exact: true })).toBeVisible();
        await expect(page.getByRole('button', { name: '已核对，准备下一次生成' })).toHaveCount(0);
        await page.getByText('更多操作', { exact: true }).click();
        await expect(page.getByRole('button', { name: '删除任务', exact: true })).toBeDisabled();
        await expect(
          page.getByRole('button', { name: '执行生成（调用 AI，可能计费）' }),
        ).toHaveCount(0);
        assert.equal(commands.filter((entry) => entry.action === 'create').length, 1);
        assert.equal(commands.filter((entry) => entry.action === 'run').length, 1);
        assert.equal(commands.find((entry) => entry.action === 'run').id, originalId);
        await page.close();
      },
    );

    await t.test(
      'corrupt state, non-RFC profile IDs or failed persistence close creation without POST',
      async () => {
        for (const raw of [
          '{invalid',
          JSON.stringify({
            id: automationGenerationId,
            batchId,
            itemId,
            profileId: automationGenerationId,
            profileRevision: 2,
          }),
        ]) {
          const page = await newPage();
          await page.addInitScript(
            ({ key, value }) => globalThis.sessionStorage.setItem(key, value),
            { key: storageKey, value: raw },
          );
          await page.goto(origin);
          await selectInput(page);
          await page.getByRole('checkbox').check();
          await expect(
            page.getByRole('button', { name: '创建生成任务（不调用 AI）', exact: true }),
          ).toBeDisabled();
          assert.equal(commands.length, 0);
          assert.equal(
            await page.evaluate((key) => globalThis.sessionStorage.getItem(key), storageKey),
            raw,
          );
          await page.close();
        }
        const blocked = await newPage();
        await blocked.addInitScript(() => {
          globalThis.Storage.prototype.setItem = () => {
            throw new Error('denied');
          };
        });
        await blocked.goto(origin);
        await selectInput(blocked);
        await blocked.getByRole('checkbox').check();
        await blocked
          .getByRole('button', { name: '创建生成任务（不调用 AI）', exact: true })
          .click();
        await expect(blocked.getByText('请求 ID 保存失败，未发送创建或 AI 请求。')).toBeVisible();
        assert.equal(commands.length, 0);
        await blocked.close();
      },
    );

    await t.test(
      'allowlisted errors explain limits and explicit create confirmation retains original identity',
      async () => {
        const page = await newPage();
        await page.goto(origin);
        await selectInput(page);
        await page.getByRole('checkbox').check();
        rejectedError = 'input_too_large';
        await page.getByRole('button', { name: '创建生成任务（不调用 AI）', exact: true }).click();
        await expect(
          page.getByText('输入超过 100,000 tokens 估算上限', { exact: false }),
        ).toBeVisible();
        await expect(
          page.getByText('SYNTHETIC_RAW_PROVIDER_DIAGNOSTIC', { exact: false }),
        ).toHaveCount(0);
        const originalRequest = commands[0];
        assert.equal(runs.length, 0);
        assert.equal(commands.length, 1);
        const confirm = page.getByRole('button', {
          name: '使用原编号重新确认创建（不调用 AI）',
          exact: true,
        });
        rejectedError = 'profile_not_ready';
        await confirm.click();
        await expect(page.getByText('模型配置尚未就绪。', { exact: false })).toBeVisible();
        assert.deepEqual(commands[1], originalRequest);
        await page.reload();
        await expect(confirm).toBeDisabled();
        await expect(page.getByText('资料发送至：synthetic-provider.example')).toBeVisible();
        assert.equal(commands.length, 2);
        await page.getByRole('checkbox').check();
        rejectedError = 'SYNTHETIC_SECRET_UNKNOWN_CODE';
        await confirm.click();
        await expect(page.getByText('请求未确认完成。', { exact: false })).toBeVisible();
        await expect(page.getByText('SYNTHETIC_SECRET_UNKNOWN_CODE', { exact: false })).toHaveCount(
          0,
        );
        await expect(
          page.getByText('SYNTHETIC_RAW_PROVIDER_DIAGNOSTIC', { exact: false }),
        ).toHaveCount(0);
        await confirm.click();
        await expect(page.getByRole('table').getByText('待执行', { exact: true })).toBeVisible();
        assert.equal(commands.length, 4);
        for (const command of commands) assert.deepEqual(command, originalRequest);
        assert.equal(commands.filter((command) => command.action === 'run').length, 0);
        await page.close();
      },
    );

    await t.test(
      'automation task IDs survive pending selection, session recovery and detail without paid calls',
      async () => {
        const page = await newPage();
        const id = automationGenerationId;
        runs = [
          {
            id,
            status: 'pending',
            batch_id: batchId,
            item_id: itemId,
            profile_id: profileId,
            profile_revision: 2,
            reserved_microusd: 50000,
            charged_microusd: 0,
            created_at: '2026-09-17T12:00:00Z',
          },
        ];
        await page.goto(origin);
        await page.getByRole('checkbox').check();
        await expect(
          page.getByRole('button', { name: '执行生成（调用 AI，可能计费）' }),
        ).toBeDisabled();
        await page.getByRole('button', { name: '选择此任务并核对接收方' }).click();
        await expect(page.getByRole('checkbox')).not.toBeChecked();
        await expect(page.getByText('资料发送至：synthetic-provider.example')).toBeVisible();
        assert.equal(commands.length, 0);
        const expectedRequest = { id, batchId, itemId, profileId, profileRevision: 2 };
        assert.deepEqual(
          await page.evaluate(
            (key) => JSON.parse(globalThis.sessionStorage.getItem(key)),
            storageKey,
          ),
          expectedRequest,
        );
        await page.reload();
        await expect(page.getByText('已恢复原请求 ID。', { exact: false })).toBeVisible();
        await expect(page.getByLabel('导入已解析资料')).toBeDisabled();
        await expect(page.getByRole('checkbox')).not.toBeChecked();
        await expect(
          page.getByRole('button', { name: '执行生成（调用 AI，可能计费）' }),
        ).toBeDisabled();
        assert.equal(commands.length, 0);
        assert.deepEqual(
          await page.evaluate(
            (key) => JSON.parse(globalThis.sessionStorage.getItem(key)),
            storageKey,
          ),
          expectedRequest,
        );
        await expect(page.getByRole('link', { name: '任务详情', exact: true })).toHaveAttribute(
          'href',
          `/admin/signal-generation/${id}`,
        );
        await page.getByText('更多操作', { exact: true }).click();
        await page.getByRole('button', { name: '查看任务与私有候选' }).click();
        await expect(page.getByText('已查询原任务，不触发 AI 调用。')).toBeVisible();
        assert.deepEqual(commands, [{ action: 'detail', id }]);
        await page.getByRole('checkbox').check();
        await page.getByRole('button', { name: '执行生成（调用 AI，可能计费）' }).click();
        await expect(page.getByRole('table').getByText('生成完成', { exact: true })).toBeVisible();
        assert.deepEqual(commands, [
          { action: 'detail', id },
          { action: 'run', id },
        ]);
        await page.close();
      },
    );

    await t.test(
      'semantic duplicates adopt the canonical task without generating or getting stuck',
      async () => {
        const page = await newPage();
        const canonicalId = automationGenerationId;
        runs = [
          {
            id: canonicalId,
            status: 'completed',
            can_delete: true,
            batch_id: batchId,
            item_id: itemId,
            profile_id: profileId,
            profile_revision: 2,
            reserved_microusd: 50000,
            charged_microusd: 1000,
            created_at: '2026-09-17T12:00:00Z',
          },
        ];
        await page.goto(origin);
        await selectInput(page);
        await page.getByRole('checkbox').check();
        await page.getByRole('button', { name: '创建生成任务（不调用 AI）', exact: true }).click();
        await expect(
          page.getByText('已复用相同资料与配置的原任务', { exact: false }),
        ).toBeVisible();
        assert.notEqual(commands[0].id, canonicalId);
        const stored = await page.evaluate(
          (key) => JSON.parse(globalThis.sessionStorage.getItem(key)),
          storageKey,
        );
        assert.equal(stored, null);
        await expect(page.getByRole('checkbox')).not.toBeChecked();
        await expect(page.getByRole('button', { name: '已核对，准备下一次生成' })).toHaveCount(0);
        assert.equal(commands.length, 1);
        await page.reload();
        await expect(page.getByRole('button', { name: '已核对，准备下一次生成' })).toHaveCount(0);
        await expect(page.getByLabel('导入已解析资料')).toBeEnabled();
        assert.equal(commands.length, 1);
        assert.equal(runs.length, 1);
        await page.close();
      },
    );

    await t.test(
      'mismatched canonical response is rejected without replacing the saved request',
      async () => {
        const page = await newPage();
        await page.goto(origin);
        await selectInput(page);
        await page.getByRole('checkbox').check();
        mismatchedCreate = true;
        await page.getByRole('button', { name: '创建生成任务（不调用 AI）', exact: true }).click();
        await expect(
          page.getByText('返回任务与所选资料或配置不一致。', { exact: false }),
        ).toBeVisible();
        const stored = await page.evaluate(
          (key) => JSON.parse(globalThis.sessionStorage.getItem(key)),
          storageKey,
        );
        assert.equal(stored.id, commands[0].id);
        assert.equal(stored.itemId, itemId);
        await expect(page.getByRole('button', { name: '核对并放弃未创建请求' })).toHaveCount(0);
        assert.equal(commands.length, 1);
        await page.close();
      },
    );

    await t.test(
      'a definite source rejection can be abandoned only after a fresh server not_found, then changed to a small input',
      async () => {
        const page = await newPage();
        await page.goto(origin);
        await selectInput(page);
        await page.getByRole('checkbox').check();
        rejectedError = 'input_too_large';
        await page.getByRole('button', { name: '创建生成任务（不调用 AI）', exact: true }).click();
        await expect(
          page.getByText('输入超过 100,000 tokens 估算上限', { exact: false }),
        ).toBeVisible();
        const originalId = commands[0].id;
        await expect(page.getByLabel('导入已解析资料')).toBeDisabled();
        const abandon = page.getByRole('button', { name: '核对并放弃未创建请求' });
        rejectedError = 'commit_unknown';
        await abandon.click();
        await expect(page.getByText('服务端尚无法确认任务记录，', { exact: false })).toBeVisible();
        assert.equal(
          (
            await page.evaluate(
              (key) => JSON.parse(globalThis.sessionStorage.getItem(key)),
              storageKey,
            )
          ).id,
          originalId,
        );
        await expect(page.getByLabel('导入已解析资料')).toBeDisabled();
        await abandon.click();
        await expect(page.getByText('已核对服务器未创建原请求，', { exact: false })).toBeVisible();
        assert.deepEqual(commands.slice(1), [
          { action: 'detail', id: originalId },
          { action: 'detail', id: originalId },
        ]);
        assert.equal(
          await page.evaluate((key) => globalThis.sessionStorage.getItem(key), storageKey),
          null,
        );
        await page.getByLabel('导入已解析资料').selectOption(smallItemId);
        await page.getByRole('checkbox').check();
        await page.getByRole('button', { name: '创建生成任务（不调用 AI）', exact: true }).click();
        await expect(page.getByRole('table').getByText('待执行', { exact: true })).toBeVisible();
        assert.notEqual(commands.at(-1).id, originalId);
        assert.equal(commands.at(-1).itemId, smallItemId);
        assert.equal(commands.filter((command) => command.action === 'run').length, 0);
        await page.close();
      },
    );

    for (const code of [
      'duplicate_source',
      'source_unavailable',
      'cancelled',
      'profile_not_ready',
      'connection_unavailable',
      'task_active',
      'not_found',
    ]) {
      await t.test(
        `definite ${code} rejection survives reload and permits verified abandonment`,
        async () => {
          const page = await newPage();
          await page.goto(origin);
          await selectInput(page);
          await page.getByRole('checkbox').check();
          rejectedError = code;
          await page
            .getByRole('button', { name: '创建生成任务（不调用 AI）', exact: true })
            .click();
          const abandon = page.getByRole('button', { name: '核对并放弃未创建请求' });
          await expect(abandon).toBeEnabled();
          const originalId = commands[0].id;
          await page.reload();
          await expect(abandon).toBeEnabled();
          await abandon.click();
          await expect(page.getByLabel('导入已解析资料')).toBeEnabled();
          assert.deepEqual(commands, [commands[0], { action: 'detail', id: originalId }]);
          assert.equal(
            await page.evaluate((key) => globalThis.sessionStorage.getItem(key), storageKey),
            null,
          );
          await page.close();
        },
      );
    }
    await t.test(
      'visible automation task retains its non-RFC retryOf through creation and reload without AI',
      async () => {
        const page = await newPage();
        const parent = {
          id: automationGenerationId,
          status: 'completed',
          can_delete: false,
          can_retry: true,
          batch_id: batchId,
          item_id: itemId,
          profile_id: profileId,
          profile_revision: 2,
          charged_microusd: 12345,
          reserved_microusd: 50000,
          created_at: '2026-09-17T12:00:00Z',
          result: { classification: 'private', candidates: [] },
        };
        runs = [parent];
        const before = globalThis.structuredClone(parent);
        await page.goto(origin);
        await page.getByRole('checkbox').check();
        await page.getByRole('button', { name: '重新生成', exact: true }).click();
        await expect(page.getByRole('checkbox')).not.toBeChecked();
        const create = page.getByRole('button', {
          name: '创建重新生成任务（不调用 AI）',
          exact: true,
        });
        await expect(create).toBeDisabled();
        assert.equal(commands.length, 0);
        await page.getByRole('checkbox').check();
        page.once('dialog', (dialog) => dialog.accept());
        await create.click();
        await expect(page.getByRole('table').getByText('待执行', { exact: true })).toBeVisible();
        assert.equal(commands.length, 1);
        assert.equal(commands[0].action, 'create');
        assert.equal(commands[0].retryOf, parent.id);
        assert.notEqual(commands[0].id, parent.id);
        const expectedRequest = {
          id: commands[0].id,
          batchId,
          itemId,
          profileId,
          profileRevision: 2,
          retryOf: parent.id,
        };
        assert.deepEqual(
          await page.evaluate(
            (key) => JSON.parse(globalThis.sessionStorage.getItem(key)),
            storageKey,
          ),
          expectedRequest,
        );
        assert.deepEqual(parent, before);
        await page.reload();
        await expect(page.getByText('已恢复原请求 ID。', { exact: false })).toBeVisible();
        assert.deepEqual(
          await page.evaluate(
            (key) => JSON.parse(globalThis.sessionStorage.getItem(key)),
            storageKey,
          ),
          expectedRequest,
        );
        assert.equal(commands.length, 1);
        assert.equal(
          commands.filter((command) => ['run', 'delete'].includes(command.action)).length,
          0,
        );
        await page.close();
      },
    );

    await t.test(
      'selecting an existing pending task clears an unsent retry selection',
      async () => {
        const page = await newPage();
        const parent = {
          id: pendingItemId,
          status: 'completed',
          can_retry: true,
          can_delete: true,
          batch_id: batchId,
          item_id: itemId,
          profile_id: profileId,
          profile_revision: 2,
          charged_microusd: 0,
          reserved_microusd: 0,
          created_at: '2026-09-17T12:00:00Z',
        };
        runs = [parent, { ...parent, id: smallItemId, status: 'pending', can_retry: false }];
        await page.goto(origin);
        await page.getByRole('button', { name: '重新生成', exact: true }).click();
        await expect(page.getByRole('region', { name: '重新生成确认' })).toBeVisible();
        await page.getByRole('button', { name: '选择此任务并核对接收方' }).click();
        await expect(page.getByRole('region', { name: '重新生成确认' })).toHaveCount(0);
        assert.equal(commands.length, 0);
        const saved = await page.evaluate(
          (key) => JSON.parse(globalThis.sessionStorage.getItem(key)),
          storageKey,
        );
        assert.equal(saved.id, smallItemId);
        assert.equal(saved.retryOf, undefined);
        await page.close();
      },
    );

    await t.test(
      'deleted-task rejection can recover after reload without bypassing deduplication or calling AI',
      async () => {
        const page = await newPage();
        await page.goto(origin);
        await selectInput(page);
        await page.getByRole('checkbox').check();
        rejectedError = 'task_deleted';
        await page.getByRole('button', { name: '创建生成任务（不调用 AI）', exact: true }).click();
        await expect(
          page.getByText('同一资料与配置的任务已删除。', { exact: false }),
        ).toBeVisible();
        const originalId = commands[0].id;
        const abandon = page.getByRole('button', { name: '核对并放弃未创建请求' });
        await expect(abandon).toBeEnabled();
        await expect(page.getByLabel('导入已解析资料')).toBeDisabled();

        await page.reload();
        await expect(page.getByRole('heading', { name: '请求恢复', exact: true })).toBeVisible();
        assert.equal(commands.length, 1);
        await expect(abandon).toBeEnabled();
        await expect(page.getByRole('checkbox')).not.toBeChecked();
        await expect(
          page.getByRole('button', { name: '重新生成（创建新任务，不调用 AI）', exact: true }),
        ).toBeDisabled();
        await expect(
          page.getByText('已恢复原请求及创建拒绝原因：', { exact: false }),
        ).toBeVisible();

        rejectedError = 'commit_unknown';
        await abandon.click();
        await expect(page.getByText('服务端尚无法确认任务记录，', { exact: false })).toBeVisible();
        await expect(page.getByLabel('导入已解析资料')).toBeDisabled();
        await abandon.click();
        await expect(page.getByRole('heading', { name: '请求恢复', exact: true })).toHaveCount(0);
        assert.deepEqual(commands.slice(1), [
          { action: 'detail', id: originalId },
          { action: 'detail', id: originalId },
        ]);
        assert.equal(
          await page.evaluate((key) => globalThis.sessionStorage.getItem(key), storageKey),
          null,
        );
        assert.equal(
          await page.evaluate((key) => globalThis.sessionStorage.getItem(key), recoveryKey),
          null,
        );
        await expect(page.getByRole('checkbox')).not.toBeChecked();
        await page.getByLabel('导入已解析资料').selectOption(smallItemId);
        await page.getByLabel('分阶段模型配置').selectOption(profileId);
        await page.getByRole('checkbox').check();
        await page.getByRole('button', { name: '创建生成任务（不调用 AI）', exact: true }).click();
        await expect(page.getByRole('table').getByText('待执行', { exact: true })).toBeVisible();
        assert.notEqual(commands.at(-1).id, originalId);
        assert.equal(commands.at(-1).itemId, smallItemId);
        assert.equal(commands.filter((command) => command.action === 'run').length, 0);
        await page.close();
      },
    );

    await t.test(
      'restored rejection allows an explicit linked retry but never restores consent or executes AI',
      async () => {
        const page = await newPage();
        await page.goto(origin);
        await selectInput(page);
        await page.getByRole('checkbox').check();
        rejectedError = 'task_deleted';
        await page.getByRole('button', { name: '创建生成任务（不调用 AI）', exact: true }).click();
        await expect(page.getByRole('button', { name: '核对并放弃未创建请求' })).toBeEnabled();
        const originalId = commands[0].id;
        await page.reload();
        const retry = page.getByRole('button', {
          name: '重新生成（创建新任务，不调用 AI）',
          exact: true,
        });
        await expect(retry).toBeDisabled();
        assert.equal(commands.length, 1);
        await page.getByRole('checkbox').check();
        page.once('dialog', (dialog) => dialog.accept());
        await retry.click();
        await expect(page.getByRole('table').getByText('待执行', { exact: true })).toBeVisible();
        assert.equal(commands.length, 2);
        assert.equal(commands[1].retryOf, pendingItemId);
        assert.notEqual(commands[1].id, originalId);
        assert.equal(commands[1].action, 'create');
        assert.equal(
          await page.evaluate((key) => globalThis.sessionStorage.getItem(key), recoveryKey),
          null,
        );
        await page.close();
      },
    );

    await t.test(
      'legacy missing-task recovery explains same-ID confirmation without unlocking from a 404',
      async () => {
        const page = await newPage();
        await page.goto(origin);
        await selectInput(page);
        await page.getByRole('checkbox').check();
        rejectedError = 'task_deleted';
        await page.getByRole('button', { name: '创建生成任务（不调用 AI）', exact: true }).click();
        await expect(page.getByRole('button', { name: '核对并放弃未创建请求' })).toBeEnabled();
        const originalRequest = commands[0];
        await page.evaluate((key) => globalThis.sessionStorage.removeItem(key), recoveryKey);
        await page.reload();
        await page.getByRole('button', { name: '按原请求 ID 查询状态' }).click();
        await expect(page.getByText('暂未查到原任务。', { exact: false })).toBeVisible();
        await expect(
          page.getByText('当前保留原请求，暂不能更换资料。', { exact: false }),
        ).toBeVisible();
        await expect(page.getByRole('button', { name: '核对并放弃未创建请求' })).toHaveCount(0);
        await expect(page.getByLabel('导入已解析资料')).toBeDisabled();
        await page.getByRole('checkbox').check();
        rejectedError = 'task_deleted';
        await page.getByRole('button', { name: '使用原编号重新确认创建（不调用 AI）' }).click();
        await expect(page.getByRole('button', { name: '核对并放弃未创建请求' })).toBeEnabled();
        assert.deepEqual(commands.at(-1), originalRequest);
        assert.equal(commands.filter((entry) => entry.action === 'run').length, 0);
        await page.close();
      },
    );

    await t.test(
      'corrupt, mismatched and unrecognized rejection receipts never unlock recovery',
      async () => {
        for (const variant of [
          'broken-json',
          'wrong-request',
          'unknown-code',
          'extra-field',
          'bad-parent',
        ]) {
          const page = await newPage();
          await page.goto(origin);
          await selectInput(page);
          await page.getByRole('checkbox').check();
          rejectedError = 'task_deleted';
          await page
            .getByRole('button', { name: '创建生成任务（不调用 AI）', exact: true })
            .click();
          await expect(page.getByRole('button', { name: '核对并放弃未创建请求' })).toBeEnabled();
          await page.evaluate(
            ({ key, variant, otherId }) => {
              const receipt = JSON.parse(globalThis.sessionStorage.getItem(key));
              if (variant === 'wrong-request') receipt.request.itemId = otherId;
              if (variant === 'unknown-code') receipt.code = 'SYNTHETIC_RAW_SECRET';
              if (variant === 'extra-field') receipt.raw = 'SYNTHETIC_RAW_SECRET';
              if (variant === 'bad-parent') receipt.previousId = 'SYNTHETIC_RAW_SECRET';
              globalThis.sessionStorage.setItem(
                key,
                variant === 'broken-json' ? '{' : JSON.stringify(receipt),
              );
            },
            { key: recoveryKey, variant, otherId: smallItemId },
          );
          await page.reload();
          await expect(page.getByRole('heading', { name: '请求恢复', exact: true })).toBeVisible();
          await expect(page.getByRole('button', { name: '核对并放弃未创建请求' })).toHaveCount(0);
          await expect(
            page.getByRole('button', { name: '重新生成（创建新任务，不调用 AI）', exact: true }),
          ).toHaveCount(0);
          await expect(page.getByLabel('导入已解析资料')).toBeDisabled();
          assert.equal(commands.length, 1);
          assert.equal(
            (await page.locator('body').innerText()).includes('SYNTHETIC_RAW_SECRET'),
            false,
          );
          await page.close();
        }
      },
    );

    await t.test(
      'recovery storage failure blocks re-confirmation before sending a new create request',
      async () => {
        const page = await newPage();
        await page.goto(origin);
        await selectInput(page);
        await page.getByRole('checkbox').check();
        rejectedError = 'invalid_source';
        await page.getByRole('button', { name: '创建生成任务（不调用 AI）', exact: true }).click();
        await expect(page.getByRole('button', { name: '核对并放弃未创建请求' })).toBeEnabled();
        await page.evaluate((key) => {
          const original = globalThis.Storage.prototype.removeItem;
          globalThis.Storage.prototype.removeItem = function (name) {
            if (name === key) throw new Error('synthetic_storage_failure');
            return original.call(this, name);
          };
        }, recoveryKey);
        await page.getByRole('button', { name: '使用原编号重新确认创建（不调用 AI）' }).click();
        await expect(page.getByText('恢复记录未能安全更新，', { exact: false })).toBeVisible();
        assert.equal(commands.length, 1);
        await expect(
          page.getByRole('button', { name: '使用原编号重新确认创建（不调用 AI）' }),
        ).toBeDisabled();
        await page.close();
      },
    );

    await t.test(
      'explicit retry creates a linked task, survives a lost response and reload, and never auto-runs AI',
      async () => {
        const page = await newPage();
        await page.goto(origin);
        await selectInput(page);
        await page.getByRole('checkbox').check();
        rejectedError = 'task_deleted';
        await page.getByRole('button', { name: '创建生成任务（不调用 AI）', exact: true }).click();
        const retry = page.getByRole('button', {
          name: '重新生成（创建新任务，不调用 AI）',
          exact: true,
        });
        await expect(retry).toBeEnabled();
        const rejectedId = commands[0].id;
        page.once('dialog', (dialog) => dialog.dismiss());
        await retry.click();
        assert.equal(commands.length, 1);
        await page.getByRole('checkbox').uncheck();
        await expect(retry).toBeDisabled();
        await page.getByRole('checkbox').check();
        page.once('dialog', (dialog) => dialog.accept());
        droppedAction = 'create';
        await retry.click();
        await expect(page.getByText('请求未确认完成。', { exact: false })).toBeVisible();
        const retryId = commands.at(-1).id;
        assert.notEqual(retryId, rejectedId);
        assert.equal(commands.at(-1).retryOf, pendingItemId);
        await page.reload();
        await expect(page.getByRole('table').getByText('待执行', { exact: true })).toBeVisible();
        await page.getByText('更多操作', { exact: true }).click();
        await expect(
          page.getByText(`重新生成自任务：${pendingItemId}；旧费用保留。`),
        ).toBeVisible();
        const stored = await page.evaluate(
          (key) => JSON.parse(globalThis.sessionStorage.getItem(key)),
          storageKey,
        );
        assert.equal(stored.id, retryId);
        assert.equal(stored.retryOf, pendingItemId);
        assert.equal(commands.length, 2);
        await expect(
          page.getByRole('button', { name: '执行生成（调用 AI，可能计费）' }),
        ).toBeDisabled();
        await page.getByRole('button', { name: '查看任务与私有候选' }).click();
        await expect(page.getByText('已查询原任务，不触发 AI 调用。')).toBeVisible();
        assert.deepEqual(commands.at(-1), { action: 'detail', id: retryId });
        assert.equal(commands.filter((command) => command.action === 'run').length, 0);
        await page.getByRole('checkbox').check();
        await page.getByRole('button', { name: '执行生成（调用 AI，可能计费）' }).click();
        await expect(page.getByRole('table').getByText('生成完成', { exact: true })).toBeVisible();
        assert.deepEqual(commands.at(-1), { action: 'run', id: retryId });
        assert.equal(commands.filter((command) => command.action === 'run').length, 1);
        await page.close();
      },
    );

    await t.test(
      'a stale profile revision can be explicitly abandoned after a fresh not_found and refreshed for a new request',
      async () => {
        const page = await newPage();
        await page.goto(origin);
        await selectInput(page);
        await page.getByRole('checkbox').check();
        profileRevision = 3;
        await page.getByRole('button', { name: '创建生成任务（不调用 AI）', exact: true }).click();
        await expect(page.getByText('模型配置版本已变化，', { exact: false })).toBeVisible();
        const originalRequest = commands[0];
        assert.equal(originalRequest.profileRevision, 2);
        assert.equal(runs.length, 0);
        assert.equal(commands.length, 1);
        await expect(page.getByLabel('分阶段模型配置')).toBeDisabled();
        const abandon = page.getByRole('button', { name: '核对并放弃未创建请求' });
        await expect(abandon).toBeEnabled();
        await page.getByRole('button', { name: '手动刷新列表' }).click();
        await expect(page.getByText('列表已刷新；未调用 AI。')).toBeVisible();
        await expect(
          page.getByLabel('分阶段模型配置').getByRole('option', {
            name: 'Synthetic private profile · r3',
          }),
        ).toHaveCount(1);
        assert.deepEqual(
          await page.evaluate(
            (key) => JSON.parse(globalThis.sessionStorage.getItem(key)),
            storageKey,
          ),
          {
            id: originalRequest.id,
            batchId,
            itemId,
            profileId,
            profileRevision: 2,
          },
        );
        assert.equal(commands.length, 1);
        await abandon.click();
        await expect(page.getByText('已核对服务器未创建原请求，', { exact: false })).toBeVisible();
        assert.deepEqual(commands, [originalRequest, { action: 'detail', id: originalRequest.id }]);
        assert.equal(
          await page.evaluate((key) => globalThis.sessionStorage.getItem(key), storageKey),
          null,
        );
        await expect(page.getByLabel('分阶段模型配置')).toBeEnabled();
        await expect(page.getByRole('checkbox')).not.toBeChecked();
        await selectInput(page);
        const create = page.getByRole('button', {
          name: '创建生成任务（不调用 AI）',
          exact: true,
        });
        await expect(create).toBeDisabled();
        await page.getByRole('checkbox').check();
        await create.click();
        await expect(page.getByRole('table').getByText('待执行', { exact: true })).toBeVisible();
        assert.notEqual(commands.at(-1).id, originalRequest.id);
        assert.equal(commands.at(-1).profileRevision, 3);
        assert.equal(commands.at(-1).itemId, itemId);
        assert.equal(commands.length, 3);
        assert.equal(commands.filter((command) => command.action === 'run').length, 0);
        await page.close();
      },
    );

    await t.test(
      'commit_unknown after a revision rejection revokes abandonment and retains the same request',
      async () => {
        const page = await newPage();
        await page.goto(origin);
        await selectInput(page);
        await page.getByRole('checkbox').check();
        profileRevision = 3;
        await page.getByRole('button', { name: '创建生成任务（不调用 AI）', exact: true }).click();
        const abandon = page.getByRole('button', { name: '核对并放弃未创建请求' });
        await expect(abandon).toBeEnabled();
        const originalRequest = commands[0];
        const stored = await page.evaluate(
          (key) => globalThis.sessionStorage.getItem(key),
          storageKey,
        );
        rejectedError = 'commit_unknown';
        await page.getByRole('button', { name: '使用原编号重新确认创建（不调用 AI）' }).click();
        await expect(page.getByText('服务端尚无法确认任务记录，', { exact: false })).toBeVisible();
        await expect(abandon).toHaveCount(0);
        await expect(page.getByLabel('分阶段模型配置')).toBeDisabled();
        assert.deepEqual(commands, [originalRequest, originalRequest]);
        await page.getByRole('button', { name: '按原请求 ID 查询状态' }).click();
        await expect(page.getByText('暂未查到原任务。', { exact: false })).toBeVisible();
        await expect(abandon).toHaveCount(0);
        assert.deepEqual(commands.at(-1), { action: 'detail', id: originalRequest.id });
        assert.equal(commands.length, 3);
        assert.equal(
          await page.evaluate((key) => globalThis.sessionStorage.getItem(key), storageKey),
          stored,
        );
        await page.reload();
        await expect(
          page.getByRole('button', { name: '使用原编号重新确认创建（不调用 AI）' }),
        ).toBeDisabled();
        await expect(abandon).toHaveCount(0);
        assert.equal(commands.length, 3);
        assert.equal(commands.filter((command) => command.action === 'run').length, 0);
        await page.close();
      },
    );

    await t.test(
      'unknown create outcomes cannot be abandoned, and an existing task blocks abandonment',
      async () => {
        const page = await newPage();
        await page.goto(origin);
        await selectInput(page);
        await page.getByRole('checkbox').check();
        rejectedError = 'commit_unknown';
        await page.getByRole('button', { name: '创建生成任务（不调用 AI）', exact: true }).click();
        await expect(page.getByText('服务端尚无法确认任务记录，', { exact: false })).toBeVisible();
        await expect(page.getByRole('button', { name: '核对并放弃未创建请求' })).toHaveCount(0);
        rejectedError = 'invalid_source';
        await page.getByRole('button', { name: '使用原编号重新确认创建（不调用 AI）' }).click();
        await expect(page.getByText('解析结果格式无效。', { exact: false })).toBeVisible();
        const id = commands[0].id;
        await page.reload();
        await expect(page.getByRole('button', { name: '核对并放弃未创建请求' })).toBeEnabled();
        runs = [
          {
            id,
            status: 'pending',
            batch_id: batchId,
            item_id: itemId,
            profile_id: profileId,
            profile_revision: 2,
            reserved_microusd: 50000,
            charged_microusd: 0,
            created_at: '2026-09-17T12:00:00Z',
          },
        ];
        await page.getByRole('button', { name: '核对并放弃未创建请求' }).click();
        await expect(
          page.getByText('服务器已存在此任务，不能放弃原编号。', { exact: false }),
        ).toBeVisible();
        assert.equal(
          (
            await page.evaluate(
              (key) => JSON.parse(globalThis.sessionStorage.getItem(key)),
              storageKey,
            )
          ).id,
          id,
        );
        await expect(page.getByLabel('导入已解析资料')).toBeDisabled();
        await expect(page.getByRole('button', { name: '核对并放弃未创建请求' })).toHaveCount(0);
        assert.equal(
          await page.evaluate((key) => globalThis.sessionStorage.getItem(key), recoveryKey),
          null,
        );
        await page.close();
      },
    );
  },
);
