import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fileURLToPath, URL } from 'node:url';
import process from 'node:process';
import { build } from 'esbuild';
import { chromium, expect } from '@playwright/test';
import { summarizeAutomationGenerations } from '../lib/automation-generation-status.ts';

test(
  'discovery UI saves without topics or URLs and explicitly converts legacy schedules',
  { skip: process.env.HZENSE_AUTOMATION_BROWSER_TEST !== '1' },
  async () => {
    const root = fileURLToPath(new URL('..', import.meta.url));
    const profileId = '11111111-1111-4111-8111-111111111111';
    const initial = {
      configDeletionAvailable: true,
      configs: [
        {
          id: 'legacy',
          revision: 1,
          enabled: true,
          config: {
            name: '旧网址任务',
            kind: 'source_collection',
            frequency: 'daily',
            enabled: true,
            sourceUrls: ['https://example.com/old'],
            topicIds: ['topic-ai'],
            profileId,
            profileRevision: 1,
          },
        },
      ],
      runs: [
        {
          id: 'history',
          snapshot: { name: '历史采集任务', kind: 'source_collection' },
          status: 'completed',
          phase: 'done',
          charged_microusd: 100000,
          cost_source: 'provider',
          created_at: '2026-10-02T00:00:00Z',
          result: null,
        },
      ],
    };
    const compiled = await build({
      stdin: {
        contents: `
          import {createRoot} from 'react-dom/client';
          import {AdminAutomation} from './components/admin-automation';
          const p=new URLSearchParams(location.search);
          const initial=${JSON.stringify(initial)};
          if (p.has('discoveryConfig')) initial.configs=initial.configs.map(row=>({
            ...row,
            config:{...row.config,sourceUrls:[],topicIds:[],
              discovery:{keywords:[],lookbackDays:2,maxSources:5}}
          }));
          if (p.has('withInsightConfig')) initial.configs=initial.configs.map(row=>({
            ...row,config:{...row.config,kind:'topic_insight'}
          }));
          createRoot(document.getElementById('root')).render(
            <AdminAutomation kind={p.has('insight')?'topic_insight':'source_collection'}
              configured={!p.has('missingStorage')} executionEnabled={p.has('execute')}
              executionReadiness={{ready:false,checks:[{key:'storage',ready:true},{key:'generation',ready:false}]}}
              loadError={false} localMode={p.has('local')} localRealAiMode={p.has('real')}
              initial={{...initial,configDeletionAvailable:!p.has('legacySchema')}}
              profiles={[{id:'${profileId}',revision:p.has('staleProfile')?2:1,name:'验收模型',ready:!p.has('draft')}]}
              topics={[{id:'topic-ai',name:'人工智能'}]} insightLeafTopicIds={p.has('parentInsight')?[]:['topic-ai']}
              insightTrackedTopicIds={p.has('parentInsight')?[]:['topic-ai']}/>
          );
        `,
        resolveDir: root,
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
      plugins: [
        {
          name: 'fixture-link',
          setup(builder) {
            builder.onResolve({ filter: /^next\/link$/ }, () => ({
              path: 'link',
              namespace: 'fixture',
            }));
            builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
              contents:
                "import React from 'react'; export default function Link(props){return React.createElement('a',props)}",
              loader: 'js',
              resolveDir: root,
            }));
          },
        },
      ],
    });
    const assets = new Map(
      compiled.outputFiles.map((f) => [`/${f.path.split('/').at(-1)}`, f.contents]),
    );
    const server = createServer((req, res) => {
      res.setHeader(
        'Content-Type',
        assets.has(req.url)
          ? req.url.endsWith('.css')
            ? 'text/css'
            : 'text/javascript'
          : 'text/html',
      );
      res.end(
        assets.get(req.url) ??
          '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/entry.css"><div id="root"></div><script type="module" src="/entry.js"></script>',
      );
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    let browser;
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      await page.clock.install();
      const errors = [],
        posts = [],
        blockedRequests = [];
      let deletionError = null;
      let gets = 0;
      let detailGets = 0;
      let detailOverride = null;
      let getFailure = false;
      let holdRefresh = false,
        releaseRefresh;
      page.on('pageerror', (error) => errors.push(error.message));
      await page.route('**/*', (route) => {
        if (route.request().url().startsWith(`http://127.0.0.1:${server.address().port}/`))
          return route.continue();
        blockedRequests.push(route.request().url());
        return route.abort();
      });
      await page.route('**/api/admin/automation*', async (route) => {
        if (route.request().method() === 'GET') {
          const id = new URL(route.request().url()).searchParams.get('id');
          if (id) {
            detailGets++;
            return route.fulfill({
              json: { run: detailOverride ?? initial.runs.find((run) => run.id === id) },
            });
          }
          gets++;
          if (getFailure) return route.fulfill({ status: 503, json: { error: 'unavailable' } });
          if (holdRefresh)
            await new Promise((resolve) => {
              releaseRefresh = resolve;
            });
          return route.fulfill({
            json: {
              ...initial,
              runs: initial.runs.map((run) => ({
                ...run,
                result: run.result
                  ? {
                      generationIds: run.result.generationIds ?? [],
                      failed: run.result.failed ?? null,
                      skipped: run.result.skipped ?? null,
                      unknown: run.result.unknown ?? null,
                      duplicateSourceCount: (run.result.sourceFailures ?? []).filter(
                        (receipt) =>
                          receipt.phase === 'create_candidate' &&
                          receipt.code === 'duplicate_source',
                      ).length,
                      discoveryRejection: run.result.discoveryRejection ?? null,
                      discovery: run.result.discovery
                        ? {
                            articleCount: run.result.discovery.articles?.length ?? null,
                            rejected: run.result.discovery.rejected ?? null,
                            duplicates: run.result.discovery.duplicates ?? null,
                          }
                        : null,
                    }
                  : null,
              })),
            },
          });
        }
        const body = route.request().postDataJSON();
        posts.push(body);
        if (body.action === 'trigger') {
          return route.fulfill({ json: { run: { id: 'synthetic-local-manual-run' } } });
        }
        if (body.action === 'delete') {
          if (deletionError) return route.fulfill({ status: 409, json: { error: deletionError } });
          initial.configs = initial.configs.filter((config) => config.id !== body.request.id);
          return route.fulfill({
            json: {
              config: { id: body.request.id, revision: 2, deleted_at: '2026-10-02T10:00:00Z' },
            },
          });
        }
        return route.fulfill({
          json: {
            config: {
              id: body.request.id,
              revision: body.request.expectedRevision + 1,
              config: body.request.config,
              enabled: body.request.config.enabled,
            },
          },
        });
      });
      const operationMessage = page.locator('main > p[role="status"]');
      const openSummary = async () => {
        await expect(page.getByRole('button', { name: '刷新列表', exact: true })).toBeEnabled();
        const opener = page.getByRole('button', { name: '查看采集详情', exact: true });
        if (await opener.count()) await opener.click();
        await expect(page.getByRole('button', { name: '刷新详情', exact: true })).toBeEnabled();
      };
      const readDetails = async () => {
        await expect(page.getByRole('button', { name: '刷新列表', exact: true })).toBeEnabled();
        const before = detailGets;
        await page.getByRole('button', { name: /^(查看采集详情|刷新详情)$/ }).click();
        await expect.poll(() => detailGets).toBe(before + 1);
        await expect(page.getByRole('button', { name: '刷新详情', exact: true })).toBeEnabled();
        const sourceDetails = page.getByText('来源与诊断明细', { exact: true });
        await expect(sourceDetails).toBeVisible();
        if ((await sourceDetails.locator('..').getAttribute('open')) === null)
          await sourceDetails.click();
      };
      await page.goto(`http://127.0.0.1:${server.address().port}`);
      await expect(page.getByText('无需指定领域或填写网址', { exact: false })).toBeVisible();
      await expect(page.getByRole('spinbutton', { name: '每次最多采集事件数量' })).toHaveValue('8');
      await expect(
        page.getByText(/首轮由模型最多搜索 2 次.*同一预算内改用 Exa 补搜 1 次.*最多选入 8 篇原文/),
      ).toBeVisible();
      await expect(page.getByText(/不追加付费检索，也不重复创建该事件的生成任务/)).toBeVisible();
      await expect(page.locator('textarea')).toHaveCount(0);
      await expect(page.getByRole('checkbox', { name: '人工智能', exact: true })).toHaveCount(0);
      await expect(page.getByText('配置存储已就绪', { exact: false })).toBeVisible();
      await expect(page.getByRole('button', { name: '立即运行', exact: true })).toBeDisabled();
      await expect(
        page.getByRole('checkbox', { name: '允许定时执行', exact: false }),
      ).toBeDisabled();
      await page.getByLabel('配置名称', { exact: true }).fill('芯片情报');
      await page.getByLabel('分阶段模型配置', { exact: true }).selectOption(profileId);
      await page.getByRole('button', { name: '保存配置', exact: true }).click();
      await expect(operationMessage).toContainText('保存配置不会启动任务');
      assert.equal(posts.length, 1);
      assert.deepEqual(posts[0].request.config.sourceUrls, []);
      assert.deepEqual(posts[0].request.config.topicIds, []);
      assert.deepEqual(posts[0].request.config.discovery, {
        keywords: [],
        lookbackDays: 2,
        maxSources: 8,
      });
      assert.equal(posts[0].request.config.enabled, false);
      await page.getByLabel('关注关键词', { exact: false }).fill('芯片，英伟达');
      await page.getByRole('button', { name: '保存配置', exact: true }).click();
      await expect(operationMessage).toContainText('r2');
      assert.deepEqual(posts[1].request.config.discovery.keywords, ['芯片', '英伟达']);
      await page.getByRole('button', { name: '编辑', exact: true }).click();
      await expect(page.getByText('此为旧固定网址配置', { exact: false })).toBeVisible();
      await expect(page.getByRole('checkbox', { name: '允许定时执行' })).not.toBeChecked();
      await expect(page.getByRole('button', { name: '保存配置', exact: true })).toBeEnabled();
      await expect(page.getByText('此旧配置包含领域限制', { exact: false })).toBeVisible();
      await page.getByRole('button', { name: '保存配置', exact: true }).click();
      await expect(operationMessage).toContainText('保存配置不会启动任务');
      assert.equal(posts.length, 3);
      assert.deepEqual(posts[2].request.config.topicIds, []);
      assert.equal(posts[2].request.config.enabled, false);
      await page.goto(`http://127.0.0.1:${server.address().port}/?execute=1`);
      await expect(page.getByRole('button', { name: '立即运行', exact: true })).toBeEnabled();
      await expect(
        page.getByRole('checkbox', { name: '允许定时执行', exact: false }),
      ).toBeEnabled();
      await page.goto(`http://127.0.0.1:${server.address().port}/?missingStorage=1`);
      await page.getByLabel('配置名称', { exact: true }).fill('未配置存储');
      await page.getByLabel('分阶段模型配置', { exact: true }).selectOption(profileId);
      await expect(page.getByRole('button', { name: '保存配置', exact: true })).toBeDisabled();
      await expect(page.getByText('配置存储尚未就绪', { exact: false })).toBeVisible();
      assert.equal(posts.length, 3);
      await page.goto(`http://127.0.0.1:${server.address().port}/?legacySchema=1`);
      await expect(page.getByRole('button', { name: '删除配置 旧网址任务' })).toBeDisabled();
      await expect(page.getByText('删除功能待完成数据库升级', { exact: false })).toBeVisible();
      await page.goto(`http://127.0.0.1:${server.address().port}`);
      const remove = page.getByRole('button', { name: '删除配置 旧网址任务' });
      await expect(remove).toBeEnabled(); // Execution is disabled, but safe deletion is independent.
      holdRefresh = true;
      await page.getByRole('button', { name: '刷新列表', exact: true }).click();
      await expect(remove).toBeDisabled();
      await expect.poll(() => typeof releaseRefresh).toBe('function');
      holdRefresh = false;
      releaseRefresh();
      await expect(remove).toBeEnabled();
      page.once('dialog', (dialog) => dialog.dismiss());
      await remove.click();
      assert.equal(posts.length, 3);
      for (const error of ['config_in_use', 'commit_unknown']) {
        deletionError = error;
        page.once('dialog', (dialog) => {
          assert.match(dialog.message(), /历史任务、候选、结果和费用仍然保留/);
          assert.match(dialog.message(), /已结束且无执行锁的历史待核对任务允许保留后删除配置/);
          assert.match(dialog.message(), /删除不表示这些任务已核对成功/);
          assert.match(dialog.message(), /不会取消已有子任务/);
          return dialog.accept();
        });
        await remove.click();
        await expect(operationMessage).toContainText(
          error === 'config_in_use' ? '暂不能删除' : '提交结果未确认',
        );
        if (error === 'config_in_use')
          await expect(operationMessage).toContainText(
            '已结束且无执行锁的历史待核对任务不会阻止删除',
          );
        await expect(remove).toBeEnabled();
      }
      assert.equal(posts.length, 5); // Unknown results never automatically replay a deletion.
      deletionError = null;
      initial.runs[0].status = 'unknown';
      initial.runs[0].phase = 'source_failed';
      initial.runs[0].finished_at = '2026-10-02T00:01:00Z';
      await page.getByRole('button', { name: '刷新列表', exact: true }).click();
      await expect(
        page.getByRole('cell', { name: '采集结果未知，请核对原任务', exact: false }),
      ).toBeVisible();
      const retainedHistory = globalThis.structuredClone(initial.runs);
      await page.getByRole('button', { name: '编辑', exact: true }).click();
      page.once('dialog', (dialog) => dialog.accept());
      await remove.click();
      await expect(operationMessage).toContainText('配置已删除');
      await expect(remove).toHaveCount(0);
      await expect(page.getByRole('heading', { name: '新建配置' })).toBeVisible();
      await expect(page.getByLabel('配置名称', { exact: true })).toHaveValue('');
      await expect(page.getByText('历史采集任务', { exact: true })).toBeVisible();
      await expect(
        page.getByRole('cell', { name: '采集结果未知，请核对原任务', exact: false }),
      ).toBeVisible();
      assert.deepEqual(initial.runs, retainedHistory, 'deleting a config does not settle history');
      await expect(
        page.getByRole('cell', { name: '$0.1000 供应商回执', exact: false }),
      ).toBeVisible();
      assert.deepEqual(posts.at(-1), {
        action: 'delete',
        request: { id: 'legacy', expectedRevision: 1, consent: true },
      });
      assert.equal(posts.length, 6);
      // A completed parent only dispatched its children. Reads track actual
      // generation receipts, preserve unsaved form edits, and never call AI.
      const generationId = '22222222-2222-4222-8222-222222222222';
      const run = initial.runs[0];
      run.status = 'completed';
      run.phase = 'candidate_tasks_queued';
      run.result = { generationIds: [generationId], failed: 0 };
      run.generationProgress = summarizeAutomationGenerations(run.result, [
        { id: generationId, status: 'pending', progress_phase: 'queued', candidate_count: null },
      ]);
      await page.getByRole('button', { name: '刷新列表', exact: true }).click();
      await expect(page.getByRole('cell', { name: '候选排队中', exact: false })).toBeVisible();
      await page.getByLabel('配置名称', { exact: true }).fill('保留未保存修改');
      await page.getByText('执行条件（配置检查，不调用 AI）', { exact: true }).click();
      await expect(page.getByText('信号生成服务：待配置', { exact: true })).toBeVisible();
      const beforeHidden = gets;
      await page.evaluate(() => {
        Object.defineProperty(globalThis.document, 'visibilityState', {
          configurable: true,
          value: 'hidden',
        });
        globalThis.document.dispatchEvent(new globalThis.Event('visibilitychange'));
      });
      await page.clock.runFor(45001);
      assert.equal(gets, beforeHidden, 'hidden dashboards do not poll');
      run.snapshot.name = '恢复可见后的采集任务';
      await page.evaluate(() => {
        Object.defineProperty(globalThis.document, 'visibilityState', {
          configurable: true,
          value: 'visible',
        });
        globalThis.document.dispatchEvent(new globalThis.Event('visibilitychange'));
      });
      await page.clock.runFor(1);
      await expect.poll(() => gets).toBe(beforeHidden + 1);
      await expect(page.getByText('恢复可见后的采集任务', { exact: true })).toBeVisible();
      const beforeFailure = gets;
      getFailure = true;
      await page.clock.runFor(15001);
      await expect.poll(() => gets).toBeGreaterThan(beforeFailure);
      await expect(page.getByRole('alert')).toContainText('自动刷新失败');
      await expect(page.getByRole('cell', { name: '候选排队中', exact: false })).toBeVisible();
      getFailure = false;
      run.generationProgress = summarizeAutomationGenerations(run.result, [
        { id: generationId, status: 'completed', progress_phase: 'completed', candidate_count: 3 },
      ]);
      const failedGets = gets;
      await page.clock.runFor(45001);
      assert.equal(
        gets,
        failedGets,
        'HTTP failures stop automatic reads until an explicit refresh',
      );
      await page.getByRole('button', { name: '刷新列表', exact: true }).click();
      await expect(page.getByRole('cell', { name: '候选已生成', exact: false })).toBeVisible();
      await openSummary();
      await page.getByText('关联生成任务（1 项）', { exact: true }).click();
      await expect(page.getByText('已生成 3 条候选', { exact: true })).toBeVisible();
      await expect(
        page.getByRole('link', { name: `查看生成任务 · ${generationId}` }),
      ).toHaveAttribute('href', `/admin/signal-generation/${generationId}`);
      await expect(page.getByRole('alert')).toHaveCount(0);
      await expect(page.getByLabel('配置名称', { exact: true })).toHaveValue('保留未保存修改');
      if (process.env.HZENSE_AUTOMATION_SCREENSHOT) {
        await page.setViewportSize({ width: 1440, height: 1080 });
        await page.screenshot({ path: process.env.HZENSE_AUTOMATION_SCREENSHOT, fullPage: true });
        await page.setViewportSize({ width: 390, height: 844 });
      }
      const completedGets = gets;
      await page.clock.runFor(30001);
      assert.equal(gets, completedGets, 'finished tasks stop polling');
      run.generationProgress = summarizeAutomationGenerations(run.result, null);
      await page.getByRole('button', { name: '刷新列表', exact: true }).click();
      await expect(page.getByRole('cell', { name: '生成结果待核对', exact: false })).toBeVisible();
      await expect(page.getByRole('alert')).toContainText('关联候选状态暂时无法读取');
      await expect(page.getByText('每 15 秒自动读取任务摘要', { exact: false })).toBeVisible();
      // A successful HTTP dashboard with a failed ancillary read is retryable,
      // unlike a confirmed hidden/missing row. Retry only GET, with a bound.
      const failedSummaryGets = gets;
      for (let count = 1; count <= 3; count++) {
        run.snapshot.name = `第 ${count} 次候选状态核对`;
        await page.clock.runFor(15001);
        // The next interval starts when the previous response has been processed.
        await expect(page.getByText(run.snapshot.name, { exact: true })).toBeVisible();
        assert.equal(gets, failedSummaryGets + count);
      }
      await expect(page.getByText('每 15 秒自动读取任务摘要', { exact: false })).toHaveCount(0);
      await page.clock.runFor(30001);
      assert.equal(gets, failedSummaryGets + 3);
      getFailure = false;
      run.generationProgress = summarizeAutomationGenerations(run.result, []);
      await page.getByRole('button', { name: '刷新列表', exact: true }).click();
      await expect(page.getByRole('alert')).toHaveCount(0);
      await expect(
        page.getByText('记录不可读取或已隐藏，请核对原任务', { exact: true }),
      ).toBeVisible();
      await expect(page.getByText('每 15 秒自动读取任务摘要', { exact: false })).toHaveCount(0);
      assert.equal(posts.length, 6, 'polling and reconciliation do not POST or retry');
      assert.equal(
        posts.some((post) => ['trigger', 'publish'].includes(post.action)),
        false,
      );
      // A missing search counter stays unknown even when provider citations
      // allow discovery to complete. Reading that receipt never calls AI.
      delete run.generationProgress;
      run.status = 'completed';
      run.phase = 'done';
      run.result = {
        discovery: {
          articles: [
            { url: 'https://example.com/new', title: '新资料', publishedAt: '2026-10-02' },
          ],
          rejected: 0,
          duplicates: 0,
          searchRequests: null,
          searchEvidence: 'provider_url_citations',
        },
        discoveryDiagnostics: {
          version: 1,
          responseId: 'gen-citation-receipt',
          searchRequests: null,
          searchCountStatus: 'missing',
          finishReason: 'stop',
          choiceCount: 1,
          annotationCount: 1,
          providerError: false,
          providerErrorCode: null,
        },
      };
      const beforeCitationRefresh = gets;
      const beforeCitationDetails = detailGets;
      await page.getByRole('button', { name: '刷新列表', exact: true }).click();
      await expect.poll(() => gets).toBe(beforeCitationRefresh + 1);
      assert.equal(
        detailGets,
        beforeCitationDetails,
        'listing and polling never read full results',
      );
      await expect(page.getByText('查看检索诊断（脱敏）', { exact: true })).toHaveCount(0);
      await readDetails();
      await expect(page.getByText('搜索次数未返回', { exact: false })).toBeVisible();
      await expect(page.getByText('已收到有效来源引用', { exact: false })).toBeVisible();
      await expect(page.getByText('实际检索 0 次', { exact: false })).toHaveCount(0);
      await expect(page.getByText('选中 1 篇原文', { exact: false })).toBeVisible();
      await page.getByText('查看检索诊断（脱敏）', { exact: true }).click();
      await expect(page.getByText('搜索回执：供应商未返回搜索次数', { exact: true })).toBeVisible();
      await expect(
        page.getByRole('cell', { name: '$0.1000 供应商回执', exact: false }),
      ).toBeVisible();
      assert.equal(posts.length, 6, 'refreshing citation-backed discovery is read-only');

      // Historical results may omit both new fields. Absence is not zero and
      // must not be presented as evidence that valid citations were received.
      delete run.result.discovery.searchRequests;
      delete run.result.discovery.searchEvidence;
      delete run.result.discoveryDiagnostics;
      const beforeLegacyRefresh = gets;
      await page.getByRole('button', { name: '刷新列表', exact: true }).click();
      await expect.poll(() => gets).toBe(beforeLegacyRefresh + 1);
      await readDetails();
      await expect(page.getByText('搜索次数未返回', { exact: false })).toBeVisible();
      await expect(page.getByText('实际检索 0 次', { exact: false })).toHaveCount(0);
      await expect(page.getByText('已收到有效来源引用', { exact: false })).toHaveCount(0);
      await expect(page.getByText('查看检索诊断（脱敏）', { exact: true })).toHaveCount(0);

      for (const searchRequests of [2, 0]) {
        run.result.discovery.searchRequests = searchRequests;
        run.result.discovery.searchEvidence = 'search_count';
        const beforeKnownRefresh = gets;
        await page.getByRole('button', { name: '刷新列表', exact: true }).click();
        await expect.poll(() => gets).toBe(beforeKnownRefresh + 1);
        await readDetails();
        await expect(
          page.getByText(`实际检索 ${searchRequests} 次`, { exact: false }),
        ).toBeVisible();
        await expect(page.getByText('搜索次数未返回', { exact: false })).toHaveCount(0);
        await expect(page.getByText('已收到有效来源引用', { exact: false })).toHaveCount(0);
      }
      assert.equal(posts.length, 6, 'search receipt refreshes never create or retry a task');

      // Historical all-rejected runs must not keep the misleading completed label.
      const normalDiscovery = globalThis.structuredClone(run.result.discovery);
      run.status = 'completed';
      run.phase = 'no_new_sources';
      run.result = {
        generationIds: [],
        queuedSources: [],
        failed: 0,
        discovery: { articles: [], rejected: 8, duplicates: 0 },
      };
      await page.getByRole('button', { name: '刷新列表', exact: true }).click();
      await expect(
        page.getByRole('cell', { name: '采集失败，来源全部未通过校验', exact: false }),
      ).toBeVisible();
      await expect(page.getByText('采集完成，无新来源', { exact: false })).toHaveCount(0);
      await expect(page.getByText('资料或候选登记未完成', { exact: false })).toHaveCount(0);
      await expect(page.getByText('候选任务仍需各自完成生成与审核', { exact: false })).toHaveCount(
        0,
      );
      await readDetails();
      await page.getByText('查看来源校验原因（脱敏）', { exact: true }).click();
      await expect(
        page.getByText('此历史任务未记录逐条拒绝原因，无法追溯具体规则。', { exact: true }),
      ).toBeVisible();

      run.status = 'failed';
      run.phase = 'discovery_failed';
      run.error_code = 'discovery_all_sources_rejected';
      run.result.discovery.validation = {
        version: 1,
        returnedCount: 8,
        validCitationCount: 8,
        rejections: Array.from({ length: 8 }, (_, index) => ({
          index,
          reasons: index ? ['date_out_of_window'] : ['uncited_url', 'date_out_of_window'],
          title: 'must-not-display-private-rejected-title',
        })),
        reasonCounts: { uncited_url: 1, date_out_of_window: 8 },
      };
      await page.getByRole('button', { name: '刷新列表', exact: true }).click();
      await readDetails();
      await page.getByText('查看来源校验原因（脱敏）', { exact: true }).click();
      await expect(
        page.getByText('返回条目：8 条 · 有效引用网址：8 个', { exact: true }),
      ).toBeVisible();
      await expect(
        page.getByText('发布日期不在采集时间范围内：8 条', { exact: true }),
      ).toBeVisible();
      await expect(
        page.getByText('第 1 条：来源网址与供应商引用不匹配；发布日期不在采集时间范围内', {
          exact: true,
        }),
      ).toBeVisible();
      await expect(
        page.getByText('第 8 条：发布日期不在采集时间范围内', { exact: true }),
      ).toBeVisible();
      await expect(page.getByText('历史任务未记录', { exact: false })).toHaveCount(0);
      await expect(page.getByText('must-not-display-private', { exact: false })).toHaveCount(0);
      if (process.env.HZENSE_DISCOVERY_VALIDATION_SCREENSHOT) {
        await page.setViewportSize({ width: 1440, height: 1080 });
        await page.screenshot({
          path: process.env.HZENSE_DISCOVERY_VALIDATION_SCREENSHOT,
          fullPage: true,
        });
        await page.setViewportSize({ width: 390, height: 844 });
      }

      // Partial rejection still permits valid sources and only displays safe reason enums.
      run.status = 'completed';
      run.phase = 'candidate_tasks_queued';
      delete run.error_code;
      run.result.discovery = {
        articles: normalDiscovery.articles,
        rejected: 1,
        duplicates: 0,
        validation: {
          version: 1,
          returnedCount: 2,
          validCitationCount: 1,
          rejections: [
            { index: 1, reasons: ['invalid_date_format', 'must-not-display-private-reason'] },
          ],
          reasonCounts: { invalid_date_format: 9999, 'must-not-display-private-reason': 1 },
        },
      };
      await page.getByRole('button', { name: '刷新列表', exact: true }).click();
      await readDetails();
      await page.getByText('查看来源校验原因（脱敏）', { exact: true }).click();
      await expect(page.getByText('选中 1 篇原文', { exact: false })).toBeVisible();
      await expect(page.getByText('来源全部未通过校验', { exact: false })).toHaveCount(0);
      await expect(
        page.getByText('第 2 条：发布日期须为 YYYY-MM-DD 格式', { exact: true }),
      ).toBeVisible();
      await expect(
        page.getByText('发布日期须为 YYYY-MM-DD 格式：1 条', { exact: true }),
      ).toBeVisible();
      await expect(page.getByText('must-not-display-private', { exact: false })).toHaveCount(0);

      for (const duplicates of [0, 8]) {
        run.phase = 'no_new_sources';
        run.result.discovery = { articles: [], rejected: 0, duplicates };
        await page.getByRole('button', { name: '刷新列表', exact: true }).click();
        await readDetails();
        await expect(
          page.getByRole('cell', { name: '采集完成，无新来源', exact: false }),
        ).toBeVisible();
        await expect(page.getByText('查看来源校验原因（脱敏）', { exact: true })).toHaveCount(0);
        await expect(page.getByText('来源全部未通过校验', { exact: false })).toHaveCount(0);
      }
      assert.equal(
        posts.length,
        6,
        'reading validation diagnostics never creates or retries a task',
      );
      run.result = { discovery: normalDiscovery };

      run.status = 'failed';
      run.phase = 'source_failed';
      run.result.sourceFailures = [
        {
          itemId: '11111111-1111-4111-8111-111111111111',
          phase: 'create_candidate',
          code: 'invalid_request',
          message: 'must-not-display-private-source-error',
          stack: 'must-not-display-private-stack',
        },
        {
          itemId: '22222222-2222-4222-8222-222222222222',
          phase: 'create_candidate',
          code: 'commit_unknown',
        },
        {
          itemId: 'must-not-display-private-id',
          phase: 'create_candidate',
          code: 'invalid_request',
        },
      ];
      const beforeSourceFailureRefresh = gets;
      await page.getByRole('button', { name: '刷新列表', exact: true }).click();
      await expect.poll(() => gets).toBe(beforeSourceFailureRefresh + 1);
      await readDetails();
      await page.getByText('查看来源处理失败原因（脱敏）', { exact: true }).click();
      await expect(
        page.getByText(
          '资料 11111111-1111-4111-8111-111111111111 · 创建候选任务：候选任务参数无效（invalid_request）',
          { exact: true },
        ),
      ).toBeVisible();
      for (const secret of [
        'must-not-display-private',
        'commit_unknown',
        '22222222-2222-4222-8222-222222222222',
      ]) {
        await expect(page.getByText(secret, { exact: false })).toHaveCount(0);
      }
      await expect(
        page.getByRole('cell', { name: '$0.1000 供应商回执', exact: false }),
      ).toBeVisible();
      assert.equal(posts.length, 6, 'reading source refusals never creates or retries a task');

      const failedBatchId = '33333333-3333-4333-8333-333333333333';
      await page.getByRole('button', { name: '收起详情', exact: true }).click();
      run.result.batchId = failedBatchId;
      run.result.failed = 1;
      run.result.sourceFailures = [
        {
          itemId: '11111111-1111-4111-8111-111111111111',
          phase: 'import_source',
          code: 'fetch_failed',
          fetchDiagnostic: {
            reason: 'http_status',
            status: 403,
            body: 'must-not-display-private-body',
          },
        },
      ];
      await page.getByRole('button', { name: '刷新列表', exact: true }).click();
      await readDetails();
      await page.getByText('查看来源处理失败原因（脱敏）', { exact: true }).click();
      await expect(page.getByText('HTTP 403', { exact: false })).toBeVisible();
      await expect(page.getByText('must-not-display-private', { exact: false })).toHaveCount(0);
      await expect(page.getByRole('link', { name: /处理未完成资料/ })).toHaveAttribute(
        'href',
        `/admin/imports?batchId=${failedBatchId}`,
      );
      await expect(page.getByText(/原采集任务与费用保留/)).toBeVisible();
      assert.equal(posts.length, 6, 'reading a failed source creates no import or paid AI work');

      const fallbackBatchId = '44444444-4444-4444-8444-444444444444';
      const originalUrl = 'https://example.com/blocked-original';
      const fallbackUrl = 'https://example.org/same-event';
      run.status = 'completed';
      run.phase = 'candidate_tasks_queued';
      run.result.failed = 0;
      run.result.sourceFallbacks = [
        {
          primaryItemId: '11111111-1111-4111-8111-111111111111',
          originalUrl,
          url: fallbackUrl,
          batchId: fallbackBatchId,
          itemId: '55555555-5555-4555-8555-555555555555',
          body: 'must-not-display-private-fallback-body',
        },
        {
          primaryItemId: '11111111-1111-4111-8111-111111111111',
          originalUrl,
          url: 'javascript:must-not-display-private-script',
          batchId: '66666666-6666-4666-8666-666666666666',
        },
      ];
      run.result.discovery.articles = [
        {
          title: '同事件首选来源',
          url: originalUrl,
          publishedAt: '2026-10-23',
          alternatives: [{ title: '同事件备用报道', url: fallbackUrl, publishedAt: '2026-10-23' }],
        },
      ];
      await page.getByRole('button', { name: '刷新列表', exact: true }).click();
      await readDetails();
      await page.getByText('查看备用来源尝试（1 项）', { exact: true }).click();
      await expect(page.getByRole('link', { name: originalUrl, exact: true })).toHaveAttribute(
        'href',
        originalUrl,
      );
      await expect(page.getByRole('link', { name: fallbackUrl, exact: true })).toHaveAttribute(
        'href',
        fallbackUrl,
      );
      await expect(page.getByRole('link', { name: /查看备用导入批次/ })).toHaveAttribute(
        'href',
        `/admin/imports?batchId=${fallbackBatchId}`,
      );
      await expect(page.getByText(/此处仅记录导入尝试/)).toBeVisible();
      await expect(page.getByText(/不表示候选已生成或已发布/)).toBeVisible();
      await expect(page.getByRole('link', { name: /处理未完成资料/ })).toHaveCount(0);
      await expect(page.getByText(/原采集任务与费用保留/)).toHaveCount(0);
      await page.getByText('查看来源处理失败原因（脱敏）', { exact: true }).click();
      await expect(page.getByText('HTTP 403', { exact: false })).toBeVisible();
      await page.getByText('查看发现的来源', { exact: true }).click();
      await expect(page.getByRole('link', { name: '同事件备用报道' })).toHaveAttribute(
        'href',
        fallbackUrl,
      );
      await expect(page.getByText('must-not-display-private', { exact: false })).toHaveCount(0);
      assert.equal(posts.length, 6, 'fallback receipts never trigger import, search or generation');

      // The same receipt is not proof of recovery: unresolved events retain the manual route.
      run.result.failed = 1;
      run.status = 'failed';
      run.phase = 'source_failed';
      await page.getByRole('button', { name: '刷新列表', exact: true }).click();
      await readDetails();
      await expect(page.getByRole('link', { name: /处理未完成资料/ })).toBeVisible();
      await expect(page.getByText(/原采集任务与费用保留/)).toBeVisible();
      delete run.result.sourceFallbacks;
      delete run.result.sourceFailures;
      await page.getByRole('button', { name: '刷新列表', exact: true }).click();
      await readDetails();
      await expect(page.getByText('查看来源处理失败原因（脱敏）', { exact: true })).toHaveCount(0);
      await expect(page.getByText(/此历史任务未保存逐条处理原因/)).toBeVisible();
      await expect(page.getByText('HTTP 403', { exact: false })).toHaveCount(0);

      // Historical duplicates are skipped; one unknown source does not erase confirmed candidates.
      const beforeOutcomeChecks = globalThis.structuredClone(run);
      run.status = 'unknown';
      run.phase = 'outcome_unknown';
      run.result = {
        generationIds: [generationId],
        failed: 3,
        unknown: 1,
        sourceFailures: [
          {
            itemId: '11111111-1111-4111-8111-111111111111',
            phase: 'create_candidate',
            code: 'duplicate_source',
          },
          {
            itemId: '22222222-2222-4222-8222-222222222222',
            phase: 'import_source',
            code: 'outcome_unknown',
          },
        ],
      };
      run.generationProgress = summarizeAutomationGenerations(run.result, [
        { id: generationId, status: 'completed', progress_phase: 'completed', candidate_count: 5 },
      ]);
      await page.getByRole('button', { name: '刷新列表', exact: true }).click();
      await expect(
        page.getByRole('cell', { name: /^已生成 5 条候选，采集结果仍待核对/ }),
      ).toBeVisible();
      await openSummary();
      await expect(page.getByText('资料或候选登记未完成：2 项。', { exact: false })).toBeVisible();
      await expect(
        page.getByText('已跳过重复来源：1 项，不重复生成。', { exact: true }),
      ).toBeVisible();
      await expect(page.getByText('来源处理结果待核对：1 项', { exact: false })).toBeVisible();
      await readDetails();
      await expect(page.getByText('查看来源处理失败原因（脱敏）', { exact: true })).toHaveCount(0);
      await page.getByText('查看已跳过的重复来源（脱敏）', { exact: true }).click();
      await expect(
        page.getByText('已跳过重复来源，该来源已有候选任务', { exact: false }),
      ).toBeVisible();
      await page.getByText('查看结果待核对的来源（脱敏）', { exact: true }).click();
      await expect(page.getByText('尚未确认成功或失败', { exact: false })).toBeVisible();
      assert.equal(posts.length, 6, 'outcome diagnostics do not retry paid work');
      Object.assign(run, beforeOutcomeChecks);

      // Budget refusal diagnostics are read-only snapshots, not actual spend or live balances.
      const beforeBudgetChecks = globalThis.structuredClone(run);
      delete run.generationProgress;
      Object.assign(run, {
        status: 'failed',
        phase: 'discovery_failed',
        charged_microusd: 0,
        cost_source: 'estimate',
      });
      for (const [code, message, estimated, used] of [
        ['discovery_batch_budget_exceeded', '本次采集预估费用超过单次预算上限', 5_000_001, 0],
        [
          'discovery_daily_budget_exceeded',
          '当日可用余额不足以预留本次采集费用',
          1_871_000,
          8_500_000,
        ],
      ]) {
        run.error_code = code;
        run.result = {
          discoveryBudget: {
            version: 1,
            estimatedMicrousd: estimated,
            batchLimitMicrousd: 5_000_000,
            dailyLimitMicrousd: 10_000_000,
            dailyUsedMicrousd: used,
            dailyRemainingMicrousd: 10_000_000 - used,
            rawOutput: 'must-not-display-private-budget',
          },
        };
        await page.getByRole('button', { name: '刷新列表', exact: true }).click();
        await openSummary();
        await expect(page.getByText(message, { exact: false })).toBeVisible();
        await expect(
          page.getByRole('cell', { name: /^\$0\.0000 调用前停止，未计费$/ }),
        ).toBeVisible();
        await readDetails();
        const budgetPanel = page.getByText('查看采集预算详情', { exact: true }).locator('..');
        if ((await budgetPanel.getAttribute('open')) === null)
          await page.getByText('查看采集预算详情', { exact: true }).click();
        await expect(page.getByText('单次预算上限：$5.000000', { exact: true })).toBeVisible();
        await expect(page.getByText('当日预算上限：$10.000000', { exact: true })).toBeVisible();
        await expect(
          page.getByText(`本次采集预估：$${(estimated / 1_000_000).toFixed(6)}`, { exact: true }),
        ).toBeVisible();
        await expect(
          page.getByText(`当时可用余额：$${((10_000_000 - used) / 1_000_000).toFixed(6)}`, {
            exact: true,
          }),
        ).toBeVisible();
        await expect(page.getByText(/不代表当前余额/)).toBeVisible();
        await expect(
          page.getByText('must-not-display-private-budget', { exact: false }),
        ).toHaveCount(0);
      }
      run.result.discoveryBudget.dailyRemainingMicrousd = 'private-invalid-value';
      await readDetails();
      await expect(page.getByText('查看采集预算详情', { exact: true })).toHaveCount(0);
      await expect(page.getByText('private-invalid-value', { exact: false })).toHaveCount(0);
      run.error_code = 'budget_exceeded';
      run.result = {};
      await page.getByRole('button', { name: '刷新列表', exact: true }).click();
      await openSummary();
      await expect(page.getByText(/此记录未区分单次限制、预留不足或当日余额/)).toBeVisible();
      await expect(page.getByText('调用前停止，未计费', { exact: true })).toHaveCount(0);
      await readDetails();
      await expect(page.getByText('查看采集预算详情', { exact: true })).toHaveCount(0);
      assert.equal(posts.length, 6, 'budget inspection never starts a paid call or retries a task');
      Object.assign(run, beforeBudgetChecks);

      // Failed discovery diagnostics are private structural readbacks, not a retry action.
      delete run.generationProgress;
      run.status = 'failed';
      run.phase = 'discovery_failed';
      run.error_code = 'discovery_search_unconfirmed';
      run.charged_microusd = 64200;
      run.result = {
        discoveryDiagnostics: {
          version: 1,
          responseId: 'gen-1790970223-AbCd01234567',
          searchRequests: null,
          searchCountStatus: 'missing',
          finishReason: 'stop',
          choiceCount: 1,
          annotationCount: 0,
          providerError: false,
          providerErrorCode: null,
          rawBody: 'must-not-display-private-body',
        },
      };
      await page.getByRole('button', { name: '刷新列表', exact: true }).click();
      await readDetails();
      await expect(page.getByRole('cell', { name: '采集失败', exact: false })).toBeVisible();
      await expect(page.getByText(/未返回有效联网凭据，无法确认是否执行搜索/)).toBeVisible();
      await expect(page.getByText('资料或候选登记未完成', { exact: false })).toHaveCount(0);
      await page.getByText('查看检索诊断（脱敏）', { exact: true }).click();
      await expect(page.getByText('搜索回执：供应商未返回搜索次数', { exact: true })).toBeVisible();
      await expect(
        page.getByText('供应商响应 ID：gen-1790970223-AbCd01234567', { exact: true }),
      ).toBeVisible();
      await expect(
        page.getByRole('cell', { name: '$0.0642 供应商回执', exact: false }),
      ).toBeVisible();
      await expect(page.getByText('must-not-display-private-body', { exact: false })).toHaveCount(
        0,
      );
      // Legacy version 1 receipts have no output classification. Missing fields
      // must not be presented as a successful JSON or structure validation.
      await expect(page.getByText('输出格式：', { exact: false })).toHaveCount(0);
      await expect(page.getByText('结构校验：', { exact: false })).toHaveCount(0);
      const discoveryDiagnostics = run.result.discoveryDiagnostics;
      discoveryDiagnostics.toolChoice = 'auto';
      discoveryDiagnostics.fallback = {
        reason: 'zero_search',
        outcome: 'failed',
        firstSearchCountStatus: 'zero',
        firstCostMicrousd: 15000,
        firstResponseId: 'gen-1790970220-EfGh01234567',
        firstAnnotationCount: 0,
        privateBody: 'must-not-display-private-first-response',
      };
      await page.getByRole('button', { name: '刷新列表', exact: true }).click();
      await readDetails();
      await expect(
        page.getByText(/首轮模型未执行联网搜索.*Exa 预搜索，补搜未成功.*首轮费用 \$0\.015000/),
      ).toBeVisible();
      await expect(
        page.getByText('首轮响应 ID：gen-1790970220-EfGh01234567', { exact: true }),
      ).toBeVisible();
      await expect(
        page.getByText('Exa 预搜索回执：供应商未返回搜索次数', { exact: true }),
      ).toBeVisible();
      await expect(page.getByText(/must-not-display-private-first-response/)).toHaveCount(0);
      delete discoveryDiagnostics.fallback;
      delete discoveryDiagnostics.toolChoice;
      for (const [outputFormat, label] of [
        ['json', '输出格式：JSON'],
        ['json_fence', '输出格式：JSON 代码块'],
      ]) {
        discoveryDiagnostics.outputFormat = outputFormat;
        discoveryDiagnostics.outputIssue = null;
        await page.getByRole('button', { name: '刷新列表', exact: true }).click();
        await readDetails();
        await expect(page.getByText(label, { exact: true })).toBeVisible();
        await expect(page.getByText('结构校验：', { exact: false })).toHaveCount(0);
      }
      run.error_code = 'discovery_invalid_output';
      discoveryDiagnostics.outputFormat = 'invalid';
      discoveryDiagnostics.outputIssue = 'invalid_json';
      await page.getByRole('button', { name: '刷新列表', exact: true }).click();
      await readDetails();
      await expect(page.getByText('结构校验：JSON 格式无效', { exact: true })).toBeVisible();
      await expect(page.getByText('输出格式：JSON', { exact: true })).toHaveCount(0);
      await expect(page.getByText('输出格式：JSON 代码块', { exact: true })).toHaveCount(0);

      // Unknown classifications and arbitrary output text are untrusted data;
      // reading the diagnostic panel must never echo them or retry the request.
      discoveryDiagnostics.outputFormat = 'must-not-display-private-format';
      discoveryDiagnostics.outputIssue = 'must-not-display-private-issue';
      discoveryDiagnostics.rawOutput = 'must-not-display-private-output';
      await page.getByRole('button', { name: '刷新列表', exact: true }).click();
      await readDetails();
      await expect(page.getByText('must-not-display-private', { exact: false })).toHaveCount(0);
      await expect(page.getByText('输出格式：', { exact: false })).toHaveCount(0);
      await expect(page.getByText('结构校验：', { exact: false })).toHaveCount(0);
      await expect(page.getByText('搜索回执：供应商未返回搜索次数', { exact: true })).toBeVisible();
      await expect(
        page.getByRole('cell', { name: '$0.0642 供应商回执', exact: false }),
      ).toBeVisible();
      delete discoveryDiagnostics.outputFormat;
      delete discoveryDiagnostics.outputIssue;
      delete discoveryDiagnostics.rawOutput;
      run.error_code = 'discovery_output_truncated';
      run.result.discoveryDiagnostics.finishReason = 'length';
      await page.getByRole('button', { name: '刷新列表', exact: true }).click();
      await readDetails();
      await expect(page.getByText('检索输出达到长度上限', { exact: false })).toBeVisible();
      await expect(page.getByText('结束原因：length', { exact: true })).toBeVisible();
      run.error_code = 'discovery_provider_error';
      run.result.discoveryDiagnostics.providerError = true;
      run.result.discoveryDiagnostics.providerErrorCode = 429;
      await page.getByRole('button', { name: '刷新列表', exact: true }).click();
      await readDetails();
      await expect(page.getByText('供应商返回错误结果', { exact: false })).toBeVisible();
      await expect(page.getByText('供应商错误：429', { exact: true })).toBeVisible();
      assert.equal(posts.length, 6, 'opening failure diagnostics never creates or retries a task');
      // A policy-zero refusal is not a provider billing receipt. Historical
      // reservations remain untouched and must not be presented as known spend.
      const previousAccounting = {
        status: run.status,
        phase: run.phase,
        error_code: run.error_code,
        charged_microusd: run.charged_microusd,
        cost_source: run.cost_source,
      };
      Object.assign(run, {
        status: 'failed',
        phase: 'discovery_rejected',
        error_code: 'provider_rejected',
        charged_microusd: 0,
        cost_source: 'estimate',
      });
      await page.getByRole('button', { name: '刷新列表', exact: true }).click();
      await openSummary();
      const accountingCell = page
        .getByRole('region', { name: /任务详情$/ })
        .locator('p')
        .filter({ hasText: '仅含检索' });
      await expect(accountingCell).toContainText('$0.0000');
      await expect(accountingCell).toContainText('请求拒绝，未计费');
      await expect(accountingCell).not.toContainText('估算');
      await expect(accountingCell).not.toContainText('供应商回执');
      await expect(accountingCell).not.toContainText('estimate');
      run.result = {
        discoveryRejection: { version: 1, httpStatus: 402, accounting: 'request_rejected' },
      };
      await page.getByRole('button', { name: '刷新列表', exact: true }).click();
      await openSummary();
      await expect(page.getByText('供应商 HTTP 402：', { exact: false })).toBeVisible();
      await expect(page.getByText('这不是本站每日预算不足', { exact: false })).toBeVisible();
      await readDetails();
      await expect(page.getByText('供应商 HTTP 402：', { exact: false })).toHaveCount(2);
      assert.equal(
        posts.length,
        6,
        'reading HTTP refusal evidence never retries or changes billing',
      );
      const refusalReceipt = globalThis.structuredClone(run);
      await page.getByRole('button', { name: '刷新列表', exact: true }).click();
      assert.deepEqual(run, refusalReceipt, 'reading a zero-charge refusal never mutates it');

      Object.assign(run, {
        status: 'unknown',
        phase: 'discovery_unknown',
        charged_microusd: 5_000_000,
        cost_source: 'reserve',
      });
      await page.getByRole('button', { name: '刷新列表', exact: true }).click();
      await openSummary();
      await expect(accountingCell).toContainText('$5.0000');
      await expect(accountingCell).toContainText('预算暂占用');
      await expect(accountingCell).toContainText('实际费用未知，尚无供应商费用回执');
      await expect(accountingCell).not.toContainText('请求拒绝，未计费');
      await expect(accountingCell).not.toContainText('reserve');
      const retainedReservation = globalThis.structuredClone(run);
      await page.getByRole('button', { name: '刷新列表', exact: true }).click();
      assert.deepEqual(run, retainedReservation, 'reading a historical reserve never settles it');

      for (const [source, amount, label] of [
        ['provider', 0, '供应商回执'],
        ['provider', 7293, '供应商回执'],
        ['estimate', 0, '估算'],
        ['estimate', 64200, '估算'],
        [null, 0, '未结算'],
      ]) {
        Object.assign(run, { cost_source: source, charged_microusd: amount });
        await page.getByRole('button', { name: '刷新列表', exact: true }).click();
        await expect(accountingCell).toContainText(`$${(amount / 1_000_000).toFixed(4)}`);
        await expect(accountingCell).toContainText(label);
        await expect(accountingCell).not.toContainText('请求拒绝，未计费');
        await expect(accountingCell).not.toContainText('预算暂占用');
      }
      assert.equal(posts.length, 6, 'checking costs does not invoke AI, retry or settle history');
      Object.assign(run, previousAccounting);
      // Topic report bodies are also excluded from every listing, and loaded
      // only when the administrator explicitly opens a report.
      initial.runs = [
        {
          ...run,
          id: 'topic-report',
          snapshot: { name: '专题任务', kind: 'topic_insight' },
          status: 'completed',
          phase: 'completed',
          error_code: null,
          result: {
            report: {
              title: '按需读取专题正文',
              summary: '私有摘要',
              sections: [
                { heading: '分析结论', body: '此正文不在轮询返回中', signalIds: ['signal-one'] },
              ],
              uncertainties: ['待验证'],
            },
          },
        },
      ];
      const beforeReport = detailGets;
      await page.goto(`http://127.0.0.1:${server.address().port}/?insight=1`);
      await page.getByRole('button', { name: '刷新列表', exact: true }).click();
      await expect(page.getByRole('button', { name: '阅读私有报告', exact: true })).toBeVisible();
      await expect(page.getByText('按需读取专题正文', { exact: true })).toHaveCount(0);
      assert.equal(detailGets, beforeReport);
      await page.getByRole('button', { name: '阅读私有报告', exact: true }).click();
      await expect(
        page.getByRole('heading', { name: '按需读取专题正文', exact: true }),
      ).toBeVisible();
      await expect(page.getByText('此正文不在轮询返回中', { exact: true })).toBeVisible();
      await expect(page.getByRole('link', { name: 'signal-one', exact: true })).toHaveAttribute(
        'href',
        '/signals/signal-one',
      );
      assert.equal(detailGets, beforeReport + 1);
      for (const override of [
        { id: 'different-task' },
        { snapshot: { name: '另一类任务', kind: 'source_collection' } },
      ]) {
        detailOverride = {
          ...initial.runs[0],
          ...override,
          result: { report: { title: '不能展示的其他任务报告', summary: '错配详情' } },
        };
        await page.getByRole('button', { name: '刷新详情', exact: true }).click();
        await expect(page.getByRole('alert')).toHaveText(
          '返回的详情与当前任务不一致，已保留原详情；请刷新列表后核对。',
        );
        await expect(
          page.getByRole('heading', { name: '按需读取专题正文', exact: true }),
        ).toBeVisible();
        await expect(page.getByText('此正文不在轮询返回中', { exact: true })).toBeVisible();
        await expect(page.getByText('不能展示的其他任务报告', { exact: true })).toHaveCount(0);
      }
      detailOverride = null;
      await page.getByRole('button', { name: '刷新详情', exact: true }).click();
      await expect(page.getByRole('alert')).toHaveCount(0);
      await expect(
        page.getByRole('heading', { name: '按需读取专题正文', exact: true }),
      ).toBeVisible();
      assert.equal(posts.length, 6, 'reading a report neither publishes it nor invokes AI');
      // Local configuration accepts a saved, unverified model draft for both
      // kinds, but never turns that setting into execution authorization.
      for (const kind of ['source_collection', 'topic_insight']) {
        await page.goto(
          `http://127.0.0.1:${server.address().port}/?local=1&draft=1&execute=1${kind === 'topic_insight' ? '&insight=1' : ''}`,
        );
        await expect(page.getByText('本地配置模式', { exact: false })).toBeVisible();
        await expect(
          page.getByRole('option', { name: '验收模型 · r1 · 草稿，未验证' }),
        ).toHaveCount(1);
        await expect(
          page.getByRole('checkbox', { name: '允许定时执行', exact: false }),
        ).toBeDisabled();
        if (kind === 'source_collection')
          await expect(page.getByRole('button', { name: '立即运行', exact: true })).toBeDisabled();
        else
          await expect(page.getByRole('button', { name: '立即运行', exact: true })).toHaveCount(0);
        await page.getByLabel('配置名称', { exact: true }).fill(`本地草稿 ${kind}`);
        await page.getByLabel('分阶段模型配置', { exact: true }).selectOption(profileId);
        if (kind === 'topic_insight')
          await expect(page.getByText('AI 自动选题', { exact: true })).toBeVisible();
        const writesBeforeSave = posts.length;
        await page.getByRole('button', { name: '保存配置', exact: true }).click();
        await expect(
          page.getByRole('status').filter({ hasText: '保存配置不会启动任务' }),
        ).toBeVisible();
        assert.equal(posts.length, writesBeforeSave + 1);
        assert.equal(posts.at(-1).action, 'save');
        assert.equal(posts.at(-1).request.config.kind, kind);
        assert.equal(posts.at(-1).request.config.enabled, false);
        assert.equal(posts.at(-1).request.config.profileId, profileId);
        assert.equal(posts.at(-1).request.config.profileRevision, 1);
      }
      assert.equal(posts.filter((post) => post.action === 'trigger').length, 0);
      // Local real collection requires a ready current profile, explicit
      // confirmation and the server execution flag. Scheduling stays disabled.
      const localRealUrl = `http://127.0.0.1:${server.address().port}/?local=1&real=1&execute=1&discoveryConfig=1`;
      await page.goto(localRealUrl);
      await expect(page.getByText('本地真实采集', { exact: false })).toBeVisible();
      await expect(page.getByText('可能产生检索与模型费用', { exact: false })).toBeVisible();
      await expect(page.getByText('配置、资料和候选仅保存在本地', { exact: false })).toBeVisible();
      await expect(page.getByText('本地仅手动 · 定时关闭', { exact: true })).toBeVisible();
      const schedule = page.getByRole('checkbox', { name: '允许定时执行', exact: false });
      await expect(schedule).toBeDisabled();
      await expect(schedule).not.toBeChecked();
      await expect(page.getByLabel('执行频率', { exact: true })).toBeDisabled();
      await expect(page.getByLabel('执行频率', { exact: true })).toHaveValue('manual');
      const runButton = page.getByRole('button', { name: '立即运行', exact: true });
      await expect(runButton).toBeEnabled();
      const beforeLocalRun = posts.length;
      page.once('dialog', (dialog) => {
        assert.match(dialog.message(), /联网搜索、获取原文/);
        assert.match(dialog.message(), /发送给所选 AI 供应商/);
        assert.match(dialog.message(), /可能产生检索和模型费用/);
        assert.match(dialog.message(), /不同步生产.*不.*定时/);
        return dialog.dismiss();
      });
      await runButton.click();
      assert.equal(posts.length, beforeLocalRun, 'Dismissed confirmation never triggers a run');
      page.once('dialog', (dialog) => dialog.accept());
      await runButton.click();
      await expect(
        page.getByRole('status').filter({ hasText: '任务 synthetic-local-manual-run 已保存' }),
      ).toBeVisible();
      assert.equal(posts.length, beforeLocalRun + 1);
      assert.equal(posts.at(-1).action, 'trigger');
      assert.equal(posts.at(-1).request.consent, true);
      assert.equal(posts.at(-1).request.configId, 'legacy');
      assert.equal(posts.at(-1).request.expectedRevision, 1);
      assert.match(posts.at(-1).request.requestId, /^[a-f0-9-]{36}$/);
      await page.goto(localRealUrl);
      await page.getByRole('button', { name: '编辑', exact: true }).click();
      await expect(schedule).toBeDisabled();
      await expect(schedule).not.toBeChecked();
      await page.getByRole('button', { name: '保存配置', exact: true }).click();
      await expect(
        page.getByRole('status').filter({ hasText: '保存配置不会启动任务' }),
      ).toBeVisible();
      assert.equal(posts.at(-1).action, 'save');
      assert.equal(posts.at(-1).request.config.enabled, false);
      assert.equal(posts.at(-1).request.config.frequency, 'manual');
      await page.goto(`${localRealUrl}&draft=1`);
      await expect(runButton).toBeDisabled();
      await expect(page.getByText('模型未就绪 · 不能运行', { exact: true })).toBeVisible();
      await page.getByLabel('配置名称', { exact: true }).fill('本地真实模式的未验证草稿');
      await page.getByLabel('分阶段模型配置', { exact: true }).selectOption(profileId);
      await page.getByRole('button', { name: '保存配置', exact: true }).click();
      await expect(
        page.getByRole('status').filter({ hasText: '保存配置不会启动任务' }),
      ).toBeVisible();
      assert.equal(posts.at(-1).action, 'save');
      assert.equal(posts.at(-1).request.config.enabled, false);
      for (const query of [
        'local=1&execute=1&discoveryConfig=1',
        'local=1&real=1&discoveryConfig=1',
        'local=1&real=1&execute=1&discoveryConfig=1&staleProfile=1',
        'local=1&real=1&execute=1&discoveryConfig=1&missingStorage=1',
        'local=1&real=1&execute=1&insight=1&withInsightConfig=1&parentInsight=1',
      ]) {
        await page.goto(`http://127.0.0.1:${server.address().port}/?${query}`);
        await expect(runButton).toBeDisabled();
        await expect(schedule).toBeDisabled();
        await expect(schedule).not.toBeChecked();
      }
      assert.equal(posts.filter((post) => post.action === 'trigger').length, 1);
      assert.deepEqual(blockedRequests, []);
      assert.deepEqual(errors, []);
    } finally {
      await browser?.close();
      await new Promise((resolve) => server.close(resolve));
    }
  },
);
