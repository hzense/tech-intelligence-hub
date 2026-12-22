import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fileURLToPath, URL } from 'node:url';
import process from 'node:process';
import { build } from 'esbuild';
import { chromium, expect } from '@playwright/test';

const profileId = '11111111-1111-4111-8111-111111111111';
const configId = '22222222-2222-4222-8222-222222222222';
function fixture({
  available = true,
  kind = 'source_collection',
  legacy = true,
  localMode = true,
  localRealAiMode = true,
  localSchedulingAvailable,
  executionEnabled = true,
  profileReady = true,
  insightLeafTopicIds = ['ai'],
  insightTrackedTopicIds = insightLeafTopicIds,
  insightTopicsLoadError = false,
} = {}) {
  const config = {
    name: kind === 'topic_insight' ? '测试专题配置' : '测试采集配置',
    kind,
    enabled: false,
    frequency: 'manual',
    sourceUrls: [],
    topicIds: kind === 'topic_insight' ? ['ai'] : [],
    profileId,
    profileRevision: 1,
    ...(kind === 'source_collection'
      ? { discovery: { keywords: [], lookbackDays: 2, maxSources: 5 } }
      : {}),
  };
  return {
    kind,
    configured: true,
    executionEnabled,
    executionReadiness: {
      ready: executionEnabled,
      checks: [
        { key: 'storage', ready: true },
        { key: 'execution', ready: executionEnabled },
        { key: 'budget', ready: true },
      ],
    },
    loadError: false,
    localMode,
    localRealAiMode,
    profiles: [{ id: profileId, revision: 1, name: '合成验收模型', ready: profileReady }],
    topics: [{ id: 'ai', name: '人工智能' }],
    insightLeafTopicIds,
    insightTrackedTopicIds,
    insightTopicsLoadError,
    initial: {
      configDeletionAvailable: true,
      automaticPublicationAvailable: available,
      ...(localSchedulingAvailable === undefined ? {} : { localSchedulingAvailable }),
      configs: legacy ? [{ id: configId, revision: 1, enabled: false, config }] : [],
      runs:
        kind === 'source_collection'
          ? [
              {
                id: 'history',
                snapshot: { name: '历史任务', kind },
                status: 'completed',
                phase: 'done',
                created_at: '2026-10-21T00:00:00Z',
                charged_microusd: 0,
                result: null,
              },
            ]
          : [],
    },
  };
}

test(
  'automation configuration: explicit authorization, local schedules and snapshot-scoped publication',
  { skip: process.env.HZENSE_AUTOMATION_BROWSER_TEST !== '1' },
  async (t) => {
    const root = fileURLToPath(new URL('..', import.meta.url));
    const compiled = await build({
      stdin: {
        contents: `import {createRoot} from 'react-dom/client';
          import {AdminAutomation} from './components/admin-automation';
          const props=await (await fetch('/fixture-state')).json();
          createRoot(document.getElementById('root')).render(<AdminAutomation {...props}/>);`,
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
                "import React from 'react'; export default function Link({prefetch,...props}){return React.createElement('a',props)}",
              loader: 'js',
              resolveDir: root,
            }));
          },
        },
      ],
    });
    const assets = new Map(
      compiled.outputFiles.map((file) => [`/${file.path.split('/').at(-1)}`, file.contents]),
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
    const origin = `http://127.0.0.1:${server.address().port}`;
    const browser = await chromium.launch({ headless: true });
    async function setup(options = {}) {
      const props = fixture(options);
      const posts = [];
      const details = new Map();
      const detailReads = [];
      const unexpected = [];
      const errors = [];
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      page.setDefaultTimeout(5_000);
      page.on('pageerror', (error) => errors.push(error.message));
      await page.route('**/*', (route) => {
        if (route.request().url().startsWith(`${origin}/`)) return route.continue();
        unexpected.push(route.request().url());
        return route.abort();
      });
      await page.route('**/fixture-state', (route) => route.fulfill({ json: props }));
      await page.route('**/api/**', async (route) => {
        if (new URL(route.request().url()).pathname !== '/api/admin/automation') {
          unexpected.push(route.request().url());
          return route.abort();
        }
        if (route.request().method() === 'GET') {
          const id = new URL(route.request().url()).searchParams.get('id');
          if (id) detailReads.push(id);
          return route.fulfill({
            json: id
              ? { run: details.get(id) ?? props.initial.runs.find((row) => row.id === id) }
              : props.initial,
          });
        }
        const body = route.request().postDataJSON();
        posts.push(body);
        if (body.action === 'save') {
          const next = {
            id: body.request.id,
            revision: body.request.expectedRevision + 1,
            config: body.request.config,
            enabled: body.request.config.enabled,
            next_run_at: body.request.config.enabled
              ? body.request.config.frequency === 'weekly'
                ? '2026-10-26T00:00:00Z'
                : '2026-10-23T00:00:00Z'
              : null,
          };
          props.initial.configs = [
            ...props.initial.configs.filter((row) => row.id !== next.id),
            next,
          ];
          return route.fulfill({ json: { config: next } });
        }
        if (body.action === 'trigger')
          return route.fulfill({
            status: 503,
            json: { error: options.triggerError ?? 'dispatch_unknown' },
          });
        if (body.action === 'publish') {
          if (options.overlapConfirmation && body.confirm && !body.overlapConfirmation)
            return route.fulfill({
              status: 409,
              json: {
                error: 'insight_publication_overlap',
                overlapConfirmation: options.overlapConfirmation,
              },
            });
          props.initial.runs.find((row) => row.id === body.id).publication_status = body.confirm
            ? 'published'
            : 'withdrawn';
          return route.fulfill({ json: { ok: true } });
        }
        unexpected.push(body.action);
        return route.abort();
      });
      await page.goto(origin);
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      return {
        page,
        props,
        posts,
        details,
        detailReads,
        async close() {
          assert.deepEqual(errors, []);
          assert.deepEqual(unexpected, [], 'only mocked loopback APIs may be used');
          await page.close();
        },
      };
    }
    try {
      await t.test(
        'available local schedules stay off until explicit save and retain manual publication',
        async () => {
          const f = await setup({ localSchedulingAvailable: true, legacy: false });
          const { page } = f;
          const frequency = page.getByLabel('执行频率', { exact: true });
          const enabled = page.getByRole('checkbox', { name: '允许定时执行（可能产生费用）' });
          await expect(frequency).toBeEnabled();
          await expect(frequency).toHaveValue('daily');
          await expect(enabled).not.toBeChecked();
          await expect(page.getByText(/计算机和本地开发服务须保持运行/)).toBeVisible();
          await expect(page.getByText(/恢复后不会逐日补跑/)).toBeVisible();
          await page.getByLabel('配置名称', { exact: true }).fill('本地定时采集');
          await page.getByLabel('分阶段模型配置', { exact: true }).selectOption(profileId);
          await enabled.check();
          assert.equal(f.posts.length, 0, 'editing does not persist or start the schedule');
          await page.getByRole('button', { name: '保存配置', exact: true }).click();
          await expect(
            page.getByText(/将从下一个计划时点执行；本次保存不会立即启动任务/),
          ).toBeVisible();
          assert.equal(f.posts.length, 1);
          assert.equal(f.posts[0].action, 'save');
          assert.equal(f.posts[0].request.config.enabled, true);
          assert.equal(f.posts[0].request.config.frequency, 'daily');
          assert.equal(f.posts[0].request.config.publicationMode, 'manual');
          await expect(page.getByRole('cell', { name: '本地定时开启', exact: true })).toBeVisible();
          await expect(
            page.getByText('下次计划：2026/10/23 00:00:00 UTC', { exact: true }),
          ).toBeVisible();
          await page.reload();
          await expect(enabled).not.toBeChecked();
          await page.getByRole('button', { name: '编辑', exact: true }).click();
          await expect(enabled).toBeChecked();
          await expect(frequency).toHaveValue('daily');
          await frequency.selectOption('weekly');
          await page.getByRole('button', { name: '保存配置', exact: true }).click();
          await expect(page.getByText(/配置已保存为 r2/)).toBeVisible();
          assert.equal(f.posts[1].request.config.frequency, 'weekly');
          assert.equal(f.posts[1].request.config.enabled, true);
          await expect(
            page.getByText('下次计划：2026/10/26 00:00:00 UTC', { exact: true }),
          ).toBeVisible();
          await page.screenshot({
            path: '/tmp/hzense-local-scheduling-mobile.png',
            fullPage: true,
          });
          assert.equal(
            await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= 390),
            true,
          );
          await frequency.selectOption('manual');
          await expect(enabled).not.toBeChecked();
          await expect(enabled).toBeDisabled();
          await page.getByRole('button', { name: '保存配置', exact: true }).click();
          await expect(page.getByText(/配置已保存为 r3/)).toBeVisible();
          assert.equal(f.posts[2].request.config.enabled, false);
          assert.equal(f.posts[2].request.config.frequency, 'manual');
          await expect(page.getByText(/^下次计划：/)).toHaveCount(0);
          await expect(page.getByRole('cell', { name: '本地定时关闭', exact: true })).toBeVisible();
          await expect(page.getByRole('button', { name: '立即运行', exact: true })).toBeEnabled();
          assert.ok(
            f.posts.every((body) => body.action === 'save'),
            'saving never triggers a run',
          );
          await f.close();
        },
      );
      await t.test(
        'local scheduling readiness is refreshed without enabling existing configs',
        async () => {
          const f = await setup({ localSchedulingAvailable: false });
          const frequency = f.page.getByLabel('执行频率', { exact: true });
          const enabled = f.page.getByRole('checkbox', { name: '允许定时执行（可能产生费用）' });
          await expect(frequency).toBeDisabled();
          await expect(enabled).toBeDisabled();
          f.props.initial.localSchedulingAvailable = true;
          await f.page.getByRole('button', { name: '刷新列表', exact: true }).click();
          await expect(frequency).toBeEnabled();
          await expect(frequency).toHaveValue('manual');
          await expect(enabled).not.toBeChecked();
          await expect(
            f.page.getByRole('cell', { name: '本地定时关闭', exact: true }),
          ).toBeVisible();
          delete f.props.initial.localSchedulingAvailable;
          await f.page.getByRole('button', { name: '刷新列表', exact: true }).click();
          await expect(frequency).toBeDisabled();
          await expect(enabled).toBeDisabled();
          assert.equal(f.posts.length, 0, 'readiness changes never write or run existing configs');
          await f.close();
        },
      );
      for (const [name, options] of [
        ['missing capability', {}],
        ['disabled capability', { localSchedulingAvailable: false }],
        ['mock AI', { localSchedulingAvailable: true, localRealAiMode: false }],
        [
          'mock topic insights',
          { localSchedulingAvailable: true, kind: 'topic_insight', localRealAiMode: false },
        ],
      ]) {
        await t.test(`local schedule controls stay disabled for ${name}`, async () => {
          const f = await setup(options);
          if (options.kind === 'topic_insight') {
            await expect(f.page.getByLabel('报告时间跨度', { exact: true })).toBeEnabled();
          } else {
            const frequency = f.page.getByLabel('执行频率', { exact: true });
            await expect(frequency).toBeDisabled();
            await expect(frequency).toHaveValue('manual');
          }
          const enabled = f.page.getByRole('checkbox', { name: '允许定时执行（可能产生费用）' });
          await expect(enabled).toBeDisabled();
          await expect(enabled).not.toBeChecked();
          assert.equal(f.posts.length, 0);
          await f.close();
        });
      }
      await t.test(
        'real local topic schedules require explicit opt in and stay private',
        async () => {
          const f = await setup({
            kind: 'topic_insight',
            localSchedulingAvailable: true,
            legacy: false,
          });
          const { page } = f;
          const enabled = page.getByRole('checkbox', { name: '允许定时执行（可能产生费用）' });
          await expect(page.getByRole('heading', { level: 1 })).toHaveText('专题洞察配置');
          await expect(page.getByText(/本地专题洞察：使用所选配置的“分析”模型/)).toBeVisible();
          await expect(page.getByText(/由模型自动选择一个专题并撰稿/)).toBeVisible();
          await expect(page.getByText(/专题没有额外日额度/)).toBeVisible();
          await expect(page.getByText(/联网搜索、获取原文|本地真实采集|采集预算/)).toHaveCount(0);
          const reportWindow = page.getByLabel('报告时间跨度', { exact: true });
          await expect(reportWindow).toHaveValue('7');
          await reportWindow.selectOption('30');
          await page.getByLabel('执行频率', { exact: true }).selectOption('daily');
          await expect(page.getByLabel('发布方式', { exact: true })).toHaveCount(0);
          await expect(enabled).not.toBeChecked();
          await expect(enabled).toBeDisabled();
          await page.getByLabel('配置名称', { exact: true }).fill('本地每周洞察');
          await page.getByLabel('分阶段模型配置', { exact: true }).selectOption(profileId);
          await enabled.check();
          assert.equal(f.posts.length, 0);
          await page.getByRole('button', { name: '保存配置', exact: true }).click();
          await expect(page.getByText(/配置已保存为 r1/)).toBeVisible();
          assert.deepEqual(
            f.posts.map((body) => body.action),
            ['save'],
          );
          assert.equal(f.posts[0].request.config.enabled, true);
          assert.equal(f.posts[0].request.config.frequency, 'daily');
          assert.equal(f.posts[0].request.config.insightWindowDays, 30);
          assert.equal(f.posts[0].request.config.publicationMode, undefined);
          await expect(page.getByRole('cell', { name: '本地定时开启', exact: true })).toBeVisible();
          await page.reload();
          await expect(enabled).not.toBeChecked();
          await page.getByRole('button', { name: '编辑', exact: true }).click();
          await expect(enabled).toBeChecked();
          await expect(reportWindow).toHaveValue('30');
          await expect(page.getByLabel('执行频率', { exact: true })).toHaveValue('daily');
          await expect(page.getByRole('button', { name: '立即运行', exact: true })).toBeEnabled();
          page.once('dialog', (dialog) => {
            assert.match(dialog.message(), /近 30 天.*自动选择一个专题/);
            assert.match(dialog.message(), /须阅读并单独确认后才在本地公开/);
            assert.doesNotMatch(dialog.message(), /联网搜索|获取原文|导入/);
            return dialog.accept();
          });
          await page.getByRole('button', { name: '立即运行', exact: true }).click();
          await expect(
            page.getByText('任务已保存，但派发结果未知；请先刷新核对。', { exact: true }),
          ).toBeVisible();
          assert.deepEqual(
            f.posts.map((body) => body.action),
            ['save', 'trigger'],
          );
          await page.screenshot({
            path: '/tmp/hzense-local-topic-insight-mobile.png',
            fullPage: true,
          });
          assert.equal(
            await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= 390),
            true,
          );
          await f.close();
        },
      );
      for (const [name, options] of [
        ['mock mode', { localRealAiMode: false }],
        ['unready model', { profileReady: false }],
        ['execution unavailable', { executionEnabled: false }],
      ]) {
        await t.test(`local topic execution stays disabled for ${name}`, async () => {
          const f = await setup({
            kind: 'topic_insight',
            localSchedulingAvailable: true,
            ...options,
          });
          await expect(
            f.page.getByRole('button', { name: '立即运行', exact: true }),
          ).toBeDisabled();
          await f.page.getByRole('button', { name: '编辑', exact: true }).click();
          await expect(
            f.page.getByRole('checkbox', { name: '允许定时执行（可能产生费用）' }),
          ).toBeDisabled();
          await expect(f.page.getByRole('button', { name: '保存配置', exact: true })).toBeEnabled();
          assert.equal(f.posts.length, 0);
          await f.close();
        });
      }
      await t.test(
        'overlapping reports stay private until the overlap warning is explicitly accepted',
        async () => {
          const overlapConfirmation = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
          const f = await setup({ kind: 'topic_insight', overlapConfirmation });
          const id = 'topic-overlap';
          f.props.initial.runs = [
            {
              id,
              snapshot: { name: '重复证据测试', kind: 'topic_insight' },
              status: 'completed',
              phase: 'completed',
              publication_status: 'private',
              created_at: '2026-10-29T00:00:00Z',
              charged_microusd: 1000,
              result: {
                kind: 'topic_insight',
                topicIds: ['ai'],
                report: {
                  title: '更新后的判断',
                  summary: '对同样证据的新研判',
                  sections: [{ heading: '证据', body: '公开证据', signalIds: ['a', 'b'] }],
                  uncertainties: [],
                },
              },
            },
          ];
          await f.page.reload();
          await f.page.getByRole('button', { name: '阅读私有报告', exact: true }).click();
          const publish = f.page.getByRole('button', { name: '确认公开', exact: true });
          const prompts = [];
          f.page.on('dialog', (dialog) => {
            prompts.push(dialog.message());
            return prompts.length === 2 ? dialog.dismiss() : dialog.accept();
          });
          await publish.click();
          await expect(
            f.page.getByText('已取消公开，报告状态未变。', { exact: true }),
          ).toBeVisible();
          assert.match(prompts[1], /80%.*同专题/);
          assert.equal(f.props.initial.runs[0].publication_status, 'private');
          assert.equal(f.posts.length, 1);
          await publish.click();
          await expect(f.page.getByText('专题洞察已确认公开。', { exact: true })).toBeVisible();
          assert.equal(prompts[3], prompts[1]);
          const request = { action: 'publish', id, confirm: true };
          assert.deepEqual(f.posts, [request, request, { ...request, overlapConfirmation }]);
          await f.close();
        },
      );
      await t.test('no new evidence and simultaneous runs appear as unpaid skips', async () => {
        const f = await setup({ kind: 'topic_insight' });
        f.props.initial.runs = ['insight_no_new_evidence', 'insight_generation_busy'].map(
          (error_code) => ({
            id: error_code,
            snapshot: { name: error_code, kind: 'topic_insight' },
            status: 'failed',
            phase: 'failed',
            error_code,
            publication_status: 'private',
            created_at: '2026-10-29T00:00:00Z',
            charged_microusd: 0,
            cost_source: 'estimate',
            result: null,
          }),
        );
        await f.page.reload();
        await expect(f.page.locator('[data-status="skipped"]')).toHaveCount(2);
        await expect(f.page.getByText('调用前停止，未计费', { exact: true })).toHaveCount(2);
        await f.page.getByRole('button', { name: '查看跳过原因' }).first().click();
        await expect(f.page.getByText(/已跳过.*未调用 AI/)).toBeVisible();
        assert.equal(f.posts.length, 0);
        await f.close();
      });
      await t.test(
        'mock local topic mode can review, publish and withdraw an existing report without AI',
        async () => {
          const f = await setup({
            kind: 'topic_insight',
            localRealAiMode: false,
            executionEnabled: false,
          });
          f.props.initial.runs = [
            {
              id: 'topic-history',
              snapshot: { name: '已有专题报告', kind: 'topic_insight' },
              status: 'completed',
              phase: 'completed',
              publication_status: 'private',
              created_at: '2026-10-29T00:00:00Z',
              charged_microusd: 1000,
              result: {
                kind: 'topic_insight',
                topicIds: ['ai'],
                report: {
                  title: '既有真实报告',
                  summary: '此前已生成的专题报告',
                  conclusions: [
                    {
                      claim: '试点已启动，规模化仍待验收。',
                      evidence: [
                        { signalId: 'signal-one', fact: '首个试点已启动。' },
                        { signalId: 'signal-one', fact: '目前覆盖两个站点。' },
                      ],
                      implication: '采购方可以开始评估接入成本。',
                      limitation: '目前只有厂商披露试点进度。',
                      watchFor: '核对客户是否公布验收结果。',
                    },
                  ],
                  sections: [
                    {
                      heading: '证据',
                      body: '引用当前公开信号。',
                      signalIds: ['signal-one', 'signal-two'],
                    },
                  ],
                  uncertainties: ['仍需持续观察。'],
                },
              },
            },
          ];
          const existingReport = f.props.initial.runs[0];
          f.details.set(existingReport.id, { ...existingReport });
          existingReport.result = { generationIds: [], failed: null, discovery: null };
          await f.page.reload();
          await expect(f.page.getByText(/可阅读已有报告，并人工确认公开或撤回/)).toBeVisible();
          await expect(
            f.page.getByRole('button', { name: '确认公开', exact: true }),
          ).toBeDisabled();
          await f.page.getByRole('button', { name: '阅读私有报告', exact: true }).click();
          await expect(
            f.page.getByRole('heading', { name: '既有真实报告', exact: true }),
          ).toBeVisible();
          await expect(
            f.page.getByText('试点已启动，规模化仍待验收。', { exact: true }),
          ).toBeVisible();
          await expect(f.page.getByText('首个试点已启动。', { exact: false })).toBeVisible();
          const sources = f.page.getByRole('region', { name: '核心结论' }).getByRole('listitem');
          await expect(sources).toHaveCount(1);
          await expect(sources.getByText('目前覆盖两个站点。', { exact: true })).toBeVisible();
          await expect(sources.getByRole('link')).toHaveAttribute('href', '/signals/signal-one');
          await expect(
            f.page.getByText('核对客户是否公布验收结果。', { exact: true }),
          ).toBeVisible();
          const topicLabels = f.page.getByLabel(/^所属专题：/);
          await expect(
            topicLabels.getByRole('link', { name: '人工智能', exact: true }),
          ).toHaveAttribute('href', '/topics/ai');
          await expect(topicLabels.getByRole('link')).toHaveCount(1);
          await expect(topicLabels).not.toContainText('跨领域');
          await expect(
            f.page.getByRole('link', { name: 'signal-one', exact: true }),
          ).toHaveAttribute('href', '/signals/signal-one');
          assert.equal(f.posts.length, 0);
          await expect(f.page.getByRole('button', { name: '确认公开', exact: true })).toBeEnabled();
          f.page.once('dialog', (dialog) => dialog.accept());
          await f.page.getByRole('button', { name: '确认公开', exact: true }).click();
          await expect(f.page.getByText('专题洞察已确认公开。', { exact: true })).toBeVisible();
          await expect(f.page.getByRole('link', { name: '打开公开报告' })).toHaveAttribute(
            'href',
            '/topics/ai/editions/topic-history',
          );
          await expect(f.page.getByRole('button', { name: '撤回', exact: true })).toBeEnabled();
          f.page.once('dialog', (dialog) => dialog.accept());
          await f.page.getByRole('button', { name: '撤回', exact: true }).click();
          await expect(f.page.getByText('专题洞察已撤回。', { exact: true })).toBeVisible();
          await expect(f.page.getByRole('link', { name: '打开公开报告' })).toHaveCount(0);
          assert.deepEqual(
            f.posts.map(({ action, confirm }) => ({ action, confirm })),
            [
              { action: 'publish', confirm: true },
              { action: 'publish', confirm: false },
            ],
          );
          await f.close();
        },
      );
      await t.test(
        'incomplete conclusion data keeps private task details readable and blocks publication',
        async () => {
          const f = await setup({ kind: 'topic_insight' });
          const run = {
            id: 'damaged-report',
            snapshot: { name: '待核对报告', kind: 'topic_insight' },
            status: 'completed',
            phase: 'ready_for_review',
            publication_status: 'private',
            created_at: '2026-10-29T00:00:00Z',
            charged_microusd: 0,
            result: {
              topicIds: ['ai'],
              report: {
                title: '旧资料待核对',
                summary: '仍可阅读摘要。',
                conclusions: [null],
                sections: [],
                uncertainties: [],
              },
            },
          };
          f.props.initial.runs = [run];
          await f.page.reload();
          await f.page.getByRole('button', { name: '阅读私有报告' }).click();
          await expect(f.page.getByRole('heading', { name: '旧资料待核对' })).toBeVisible();
          await expect(
            f.page.getByText('核心结论或引用的结构异常，请核对这份报告。'),
          ).toBeVisible();
          await expect(f.page.getByRole('button', { name: '确认公开' })).toBeDisabled();
          assert.deepEqual(f.posts, []);
          await f.close();
        },
      );
      await t.test('production schedule controls do not require the local capability', async () => {
        const f = await setup({
          localMode: false,
          localRealAiMode: false,
          localSchedulingAvailable: false,
        });
        const frequency = f.page.getByLabel('执行频率', { exact: true });
        const enabled = f.page.getByRole('checkbox', { name: '允许定时执行（可能产生费用）' });
        await expect(frequency).toBeEnabled();
        await expect(enabled).toBeEnabled();
        await expect(frequency).toHaveValue('daily');
        await expect(enabled).not.toBeChecked();
        await expect(f.page.getByText(/计算机和本地开发服务须保持运行/)).toHaveCount(0);
        assert.equal(f.posts.length, 0);
        await f.close();
      });
      await t.test(
        'production collection requires explicit rebinding when the same model profile advances',
        async () => {
          const f = await setup({ localMode: false, localRealAiMode: false });
          const { page, props } = f;
          props.profiles[0].revision = 2;
          const saved = props.initial.configs[0];
          saved.revision = 7; // Keep the collection revision distinct from both model revisions.
          saved.enabled = true;
          saved.config = {
            ...saved.config,
            enabled: true,
            frequency: 'daily',
            publicationMode: 'automatic',
            autoVerify: true,
            discovery: { keywords: ['量子计算', 'GPU'], lookbackDays: 7, maxSources: 6 },
          };
          await page.reload();
          const row = page.getByRole('row').filter({ hasText: saved.config.name });
          const run = row.getByRole('button', { name: '立即运行', exact: true });
          const profile = page.getByLabel('分阶段模型配置', { exact: true });
          const save = page.getByRole('button', { name: '保存配置', exact: true });
          await expect(run).toBeDisabled();
          await expect(row).toContainText(/r\s*1(?!\d)/);
          await expect(row).toContainText(/r\s*2(?!\d)/);
          await row.getByRole('button', { name: '编辑', exact: true }).click();
          await expect(profile).toHaveValue('');
          await expect(profile).toHaveAccessibleDescription(/已绑定 合成验收模型 r1，当前为 r2/);
          await expect(save).toBeDisabled();
          await profile.selectOption(profileId);
          await expect(save).toBeEnabled();
          await expect(run).toBeDisabled();
          assert.deepEqual(f.posts, []);
          page.once('dialog', (dialog) => dialog.accept());
          await save.click();
          await expect(run).toBeEnabled();
          await expect(row).toContainText('模型 合成验收模型 · r2');
          await expect(row).not.toContainText('请重新选择');
          assert.deepEqual(f.posts, [
            {
              action: 'save',
              request: {
                id: configId,
                expectedRevision: 7,
                config: { ...saved.config, profileRevision: 2 },
                consent: true,
              },
            },
          ]);
          await f.close();
        },
      );
      for (const [scenario, hint] of [
        ['missing', '未找到绑定的模型版本'],
        ['unready', '未就绪'],
        ['outdated page', '页面中的模型列表已过期'],
      ]) {
        await t.test(`production profile guard for ${scenario}`, async () => {
          const f = await setup({ localMode: false, profileReady: scenario !== 'unready' });
          if (scenario === 'missing') f.props.profiles = [];
          if (scenario === 'outdated page') f.props.initial.configs[0].config.profileRevision = 2;
          await f.page.reload();
          const button = (name) => f.page.getByRole('button', { name, exact: true });
          await expect(button('立即运行')).toBeDisabled();
          await expect(button('删除配置 测试采集配置')).toBeEnabled();
          await button('编辑').click();
          await expect(f.page.getByLabel('分阶段模型配置', { exact: true })).toHaveValue('');
          await expect(f.page.locator('#profile-binding-help')).toContainText(hint);
          await expect(button('保存配置')).toBeDisabled();
          assert.deepEqual(f.posts, []);
          await f.close();
        });
      }
      await t.test(
        'unknown topic results can be reviewed from detail without publication',
        async () => {
          const f = await setup({ kind: 'topic_insight', legacy: false });
          const summary = {
            id: 'unknown-topic-with-result',
            snapshot: { name: '报告提交待核对', kind: 'topic_insight' },
            status: 'unknown',
            phase: 'outcome_unknown',
            error_code: 'outcome_unknown',
            publication_status: 'private',
            created_at: '2026-10-29T00:00:00Z',
            charged_microusd: 1200,
            cost_source: 'provider',
            result: { generationIds: [], failed: null, discovery: null },
          };
          f.props.initial.runs = [
            summary,
            {
              ...summary,
              id: 'unknown-topic-without-result',
              snapshot: { name: '调用结果待核对', kind: 'topic_insight' },
              result: null,
            },
          ];
          f.details.set(summary.id, {
            ...summary,
            result: {
              kind: 'topic_insight',
              report: {
                title: '仅详情返回的待核对报告',
                summary: '模型输出已保留，任务完成写入尚未确认。',
                sections: [
                  { heading: '证据', body: '需核对任务后再作判断。', signalIds: ['signal-one'] },
                ],
              },
            },
          });
          await f.page.reload();
          await expect(
            f.page.getByRole('button', { name: '查看待核对结果', exact: true }),
          ).toHaveCount(1);
          await expect(
            f.page.getByRole('heading', { name: '仅详情返回的待核对报告', exact: true }),
          ).toHaveCount(0);
          await expect(f.page.getByRole('button', { name: '确认公开', exact: true })).toHaveCount(
            0,
          );
          await expect(f.page.getByRole('button', { name: '撤回', exact: true })).toHaveCount(0);
          const empty = f.page.getByRole('row').filter({ hasText: '调用结果待核对' });
          await expect(empty.getByRole('button', { name: '任务详情', exact: true })).toHaveCount(1);
          assert.deepEqual(f.detailReads, []);
          await f.page.getByRole('button', { name: '查看待核对结果', exact: true }).click();
          await expect(
            f.page.getByRole('heading', { name: '仅详情返回的待核对报告', exact: true }),
          ).toBeVisible();
          await expect(
            f.page.getByText('已保留结果供核对；任务结果仍未知，不能公开，请勿重复生成。', {
              exact: true,
            }),
          ).toBeVisible();
          await expect(
            f.page.getByRole('link', { name: 'signal-one', exact: true }),
          ).toHaveAttribute('href', '/signals/signal-one');
          assert.deepEqual(f.detailReads, [summary.id]);
          assert.deepEqual(f.posts, []);
          await f.close();
        },
      );
      await t.test(
        'topic provider diagnostics explain failures without claiming zero cost',
        async () => {
          const diagnostics = [
            ['insight_output_truncated', '专题报告输出被截断'],
            ['insight_structured_output_invalid', '不符合报告结构要求'],
            ['invalid_insight_citation', '信号引用未通过校验'],
            ['invalid_insight', '专题报告内容未通过校验'],
            ['insight_unexpected_tool_call', '不支持的工具调用'],
            ['insight_sensitive_output', '未通过敏感信息检查'],
            ['insight_provider_timeout', '专题模型响应超时'],
            ['insight_duplicate_evidence', '结论未引用新增证据'],
          ];
          const f = await setup({ kind: 'topic_insight', legacy: false });
          f.props.initial.runs = diagnostics.map(([error_code], index) => ({
            id: `topic-diagnostic-${index}`,
            snapshot: { name: `专题诊断 ${index + 1}`, kind: 'topic_insight' },
            status: 'failed',
            phase: 'failed',
            error_code,
            publication_status: 'private',
            created_at: '2026-10-29T00:00:00Z',
            charged_microusd: 1200,
            cost_source: 'provider',
            result:
              error_code === 'insight_duplicate_evidence'
                ? { providerDiagnostic: { code: error_code, reason: 'no_new_evidence' } }
                : null,
          }));
          await f.page.reload();
          for (const [index, [, explanation]] of diagnostics.entries()) {
            const row = f.page.getByRole('row').filter({ hasText: `专题诊断 ${index + 1}` });
            await expect(row).toContainText('需核对 · 查看详情');
            await expect(row).toContainText('供应商回执');
            await expect(row).toContainText('$0.0012');
            await expect(row).not.toContainText('未调用 AI');
            await expect(row).not.toContainText('未计费');
            await expect(
              row.getByRole('button', { name: '查看失败详情', exact: true }),
            ).toHaveCount(1);
            await expect(row.getByRole('button', { name: '确认公开', exact: true })).toHaveCount(0);
            await row.getByRole('button', { name: '查看失败详情', exact: true }).click();
            await expect(
              f.page.getByRole('region', { name: `专题诊断 ${index + 1}任务详情`, exact: true }),
            ).toContainText(explanation);
          }
          await expect(
            f.page.getByText('校验原因：结论未引用新增证据', { exact: true }),
          ).toBeVisible();
          const truncated = f.page.getByRole('region', { name: '专题诊断 1任务详情', exact: true });
          await expect(truncated).toContainText('未保存完整报告');
          await expect(truncated).toContainText('选择支持更长输出的模型');
          const citation = f.props.initial.runs.find(
            (run) => run.error_code === 'invalid_insight_citation',
          );
          const detail = f.page.getByRole('region', {
            name: `${citation.snapshot.name}任务详情`,
            exact: true,
          });
          for (const [reason, explanation] of [
            ['unknown_signal', '引用编号未匹配到本次提供给模型的任何信号'],
            ['off_topic_signal', '引用的信号不在入选专题的证据清单中'],
            ['duplicate_signal', '同一组证据多次引用了同一信号'],
            ['invalid_citation', '信号引用不符合要求'],
          ]) {
            f.details.set(citation.id, {
              ...citation,
              result: {
                providerDiagnostic: {
                  code: citation.error_code,
                  field: 'conclusions.evidence.signalId',
                  reason,
                },
              },
            });
            await detail.getByRole('button', { name: '刷新详情', exact: true }).click();
            await expect(
              detail.getByText('问题字段：结论引用的信号', { exact: true }),
            ).toBeVisible();
            await expect(
              detail.getByText(`校验原因：${explanation}`, { exact: true }),
            ).toBeVisible();
          }
          assert.deepEqual(f.posts, []);
          await f.close();
        },
      );
      await t.test(
        'topic fees distinguish a held reservation, a receipt, an estimate and a preflight refusal',
        async () => {
          const f = await setup({ kind: 'topic_insight', legacy: false });
          const stored = [
            {
              result: { providerCostMicrousd: 50_000_001, estimatedCostMicrousd: 60_000_000 },
              expected: '供应商回执金额 $50.000001',
            },
            { result: { estimatedCostMicrousd: 62_765_432 }, expected: '按用量估算 $62.765432' },
          ];
          f.props.initial.runs = stored.map(({ result }, index) => {
            const row = {
              id: `topic-ledger-${index}`,
              snapshot: { name: `费用核对 ${index}`, kind: 'topic_insight' },
              status: 'unknown',
              phase: 'outcome_unknown',
              publication_status: 'private',
              error_code: 'insight_cost_exceeds_ledger',
              created_at: '2026-12-08T00:00:00Z',
              charged_microusd: 1_250_000,
              cost_source: 'reserve',
              result: {},
            };
            f.details.set(row.id, { ...row, result });
            return row;
          });
          const refusal = {
            ...f.props.initial.runs[0],
            id: 'topic-capacity',
            snapshot: { name: '容量检查', kind: 'topic_insight' },
            status: 'failed',
            phase: 'failed',
            error_code: 'insight_model_capacity_unknown',
            charged_microusd: 0,
            cost_source: 'estimate',
            result: null,
          };
          f.props.initial.runs.push(refusal);
          await f.page.reload();
          for (const [index, { expected }] of stored.entries()) {
            const name = `费用核对 ${index}`;
            const row = f.page.getByRole('row').filter({ hasText: name });
            await expect(row).toContainText('$1.2500');
            await expect(row).toContainText('预算暂占用');
            await row.getByRole('button', { name: '查看待核对结果' }).click();
            const detail = f.page.getByRole('region', { name: `${name}任务详情` });
            await expect(detail).toContainText(expected);
            await expect(detail).toContainText('超出账本可记录的金额范围');
            await expect(detail).not.toContainText('尚无供应商费用回执');
          }
          // A list refresh can supersede an already expanded receipt.
          f.props.initial.runs[0].charged_microusd = 2_500_000;
          await f.page.getByRole('button', { name: '刷新列表', exact: true }).click();
          const revised = f.page.getByRole('region', { name: '费用核对 0任务详情' });
          await expect(revised).toContainText('$2.5000');
          await expect(revised).toContainText('费用明细待核对');
          await expect(revised).not.toContainText(stored[0].expected);
          const capacity = f.page.getByRole('row').filter({ hasText: '容量检查' });
          await expect(capacity).toContainText('调用前停止，未计费');
          await capacity.getByRole('button', { name: '查看失败详情' }).click();
          await expect(f.page.getByRole('region', { name: '容量检查任务详情' })).toContainText(
            '请选择提供容量信息的模型连接',
          );
          assert.deepEqual(f.posts, []);
          await f.close();
        },
      );
      await t.test(
        'failed topic rows show saved pre-call estimates and their details explain the shortfall',
        async () => {
          const f = await setup({ kind: 'topic_insight', legacy: false });
          const snapshot = {
            version: 1,
            estimatedMicrousd: 5_000_001,
            batchLimitMicrousd: 5_000_000,
            dailyLimitMicrousd: 10_000_000,
            dailyUsedMicrousd: 8_500_000,
            dailyRemainingMicrousd: 1_500_000,
          };
          const cases = [
            [
              'insight_batch_budget_exceeded',
              '超过单次预算上限',
              {
                ...snapshot,
                calculation: {
                  inputTokens: 25_000,
                  outputTokens: 245_000,
                  inputPriceMicrousdPerMillion: 4_000_000,
                  outputPriceMicrousdPerMillion: 20_000_000,
                  requestFeeMicrousd: 1,
                },
              },
            ],
            [
              'insight_daily_budget_exceeded',
              '当日可用余额不足',
              { ...snapshot, estimatedMicrousd: 1_500_001 },
            ],
            ['insight_model_pricing_unknown', '无法核实支持结构化输出的模型端点报价', null],
            ['budget_exceeded', '此记录未区分', null],
          ];
          f.props.initial.runs = cases.map(([code, , budget]) => {
            const row = {
              id: code,
              snapshot: { name: code, kind: 'topic_insight' },
              status: 'failed',
              phase: 'failed',
              error_code: code,
              publication_status: 'private',
              created_at: '2026-12-07T00:00:00Z',
              charged_microusd: 0,
              cost_source: 'estimate',
              insight_estimated_microusd: budget?.estimatedMicrousd ?? null,
              result: null,
            };
            f.details.set(row.id, { ...row, result: budget ? { insightBudget: budget } : null });
            return row;
          });
          await f.page.reload();
          for (const [code, explanation, budget] of cases) {
            const row = f.page
              .getByRole('row')
              .filter({ has: f.page.getByText(code, { exact: true }) });
            const amount = budget ? `$${(budget.estimatedMicrousd / 1_000_000).toFixed(6)}` : null;
            await expect(
              row.getByText(amount ? `调用前预估 ${amount}` : '无预估记录', { exact: true }),
            ).toBeVisible();
            await expect(row).toContainText('$0.0000');
            assert.ok(
              !f.detailReads.includes(code),
              'estimates must appear before reading any detail for this row',
            );
            if (code === 'budget_exceeded') await expect(row).not.toContainText('调用前停止');
            else await expect(row).toContainText('调用前停止，未计费');
            await row.getByRole('button', { name: '查看失败详情' }).click();
            const detail = f.page.getByRole('region', { name: `${code}任务详情`, exact: true });
            await expect(detail).toContainText(explanation);
            const disclosure = detail.getByText('查看专题预算详情', { exact: true });
            if (budget) {
              await expect(
                detail.getByText(`本次专题预估：${amount}`, { exact: true }),
              ).toBeVisible();
              await expect(
                detail.getByText('当时可用余额：$1.500000', { exact: true }),
              ).toBeVisible();
              if (code === 'insight_batch_budget_exceeded') {
                await expect(
                  detail.getByText('超出单次上限：$0.000001', { exact: true }),
                ).toBeVisible();
                await expect(
                  detail.getByText('单次预算上限：$5.000000', { exact: true }),
                ).toBeVisible();
                await expect(
                  detail.getByText('估算输入：25,000 tokens × $4.000000 / 百万 tokens', {
                    exact: true,
                  }),
                ).toBeVisible();
                await expect(
                  detail.getByText('输出容量：245,000 tokens × $20.000000 / 百万 tokens', {
                    exact: true,
                  }),
                ).toBeVisible();
                await expect(
                  detail.getByText('每次请求费用：$0.000001', { exact: true }),
                ).toBeVisible();
              } else {
                await expect(
                  detail.getByText('当日余额缺口：$0.000001', { exact: true }),
                ).toBeVisible();
                await expect(detail.getByText(/估算输入：|输出容量：|每次请求费用：/)).toHaveCount(
                  0,
                );
              }
            } else {
              await expect(disclosure).toHaveCount(0);
              await expect(
                detail.getByText('此任务没有可显示的调用前费用估算。', { exact: true }),
              ).toBeVisible();
            }
          }
          const historical = f.details.get('budget_exceeded');
          const detail = f.page.getByRole('region', {
            name: 'budget_exceeded任务详情',
            exact: true,
          });
          const savedDiagnostic = { providerDiagnostic: { code: 'budget_exceeded' } };
          async function refreshReceipt(result, reservedMicrousd) {
            f.details.set(historical.id, {
              ...historical,
              reserved_microusd: reservedMicrousd,
              result,
            });
            await detail.getByRole('button', { name: '刷新详情', exact: true }).click();
          }
          await refreshReceipt(savedDiagnostic);
          await expect(detail).toContainText(
            '按模型输出容量估算的费用超过当时任务预留，付费调用前停止。旧记录未保存具体估算金额。',
          );
          await expect(detail).not.toContainText('此记录未区分');
          await expect(detail.getByText('查看专题预算详情', { exact: true })).toHaveCount(0);
          await expect(detail.getByText(/当时任务预留：/)).toHaveCount(0);
          await refreshReceipt(savedDiagnostic, 1_250_000);
          await expect(
            detail.getByText(/当时任务预留：\$1\.250000，估算金额高于此值/),
          ).toBeVisible();
          await expect(detail).toContainText('旧记录未保存具体估算金额');
          await expect(detail.getByText(/(?:本次专题预估：|调用前预估 )\$1\.250000/)).toHaveCount(
            0,
          );
          for (const result of [
            { ...savedDiagnostic, insightBudget: snapshot },
            { providerDiagnostic: { code: 'insight_provider_failed' } },
          ]) {
            await refreshReceipt(result);
            await expect(detail).toContainText('此记录未区分');
            await expect(detail).not.toContainText('按模型输出容量估算的费用超过当时任务预留');
          }
          Object.assign(
            f.props.initial.runs.find((run) => run.id === historical.id),
            {
              reserved_microusd: 1_250_000,
            },
          );
          await f.page.reload();
          const legacyRow = f.page.getByRole('row').filter({
            has: f.page.getByText('budget_exceeded', { exact: true }),
          });
          await expect(
            legacyRow.getByText('调用前预估高于 $1.250000', { exact: true }),
          ).toBeVisible();
          assert.deepEqual(f.posts, []);
          await f.close();
        },
      );
      for (const status of ['unknown', 'failed']) {
        await t.test(
          `${status} topic diagnostic-only details are readable without claiming a report`,
          async () => {
            const f = await setup({ kind: 'topic_insight', legacy: false });
            const summary = {
              id: `${status}-diagnostic-only`,
              snapshot: { name: '结构校验待核对', kind: 'topic_insight' },
              status,
              phase: status,
              error_code: status === 'unknown' ? 'outcome_unknown' : 'invalid_insight',
              publication_status: 'private',
              created_at: '2026-10-29T00:00:00Z',
              charged_microusd: 2263,
              cost_source: 'provider',
              result: { generationIds: [], failed: null, discovery: null },
            };
            const detail = {
              ...summary,
              result: {
                providerDiagnostic: {
                  code: 'invalid_insight',
                  finishReason: 'stop',
                  field: 'uncertainties.item',
                  reason: 'empty',
                  raw: 'UNSAFE_PROVIDER_BODY',
                },
              },
            };
            f.props.initial.runs = [summary];
            f.details.set(summary.id, detail);
            await f.page.reload();
            await expect(
              f.page.getByRole('heading', { name: '专题分析诊断', exact: true }),
            ).toHaveCount(0);
            await expect(f.page.getByText(/已保留报告/)).toHaveCount(0);
            assert.deepEqual(f.detailReads, []);
            await f.page
              .getByRole('button', {
                name: status === 'unknown' ? '查看待核对结果' : '查看失败详情',
                exact: true,
              })
              .click();
            await expect(
              f.page.getByRole('heading', { name: '专题分析诊断', exact: true }),
            ).toBeVisible();
            await expect(f.page.getByText('问题字段：不确定性条目', { exact: true })).toBeVisible();
            await expect(f.page.getByText('校验原因：内容为空', { exact: true })).toBeVisible();
            await expect(f.page.getByText('供应商结束标记：stop', { exact: true })).toBeVisible();
            await expect(
              f.page.getByText('本次结果未保存合格报告，不能公开。', { exact: true }),
            ).toBeVisible();
            await expect(f.page.getByText(/报告结构不可用|UNSAFE_PROVIDER_BODY/)).toHaveCount(0);
            await expect(f.page.getByRole('button', { name: '确认公开', exact: true })).toHaveCount(
              0,
            );
            await expect(f.page.getByRole('button', { name: '撤回', exact: true })).toHaveCount(0);
            detail.result.providerDiagnostic.field = '__proto__';
            detail.result.providerDiagnostic.reason = 'constructor';
            detail.result.providerDiagnostic.finishReason = 'UNSAFE_FINISH_REASON';
            await f.page.getByRole('button', { name: '刷新详情', exact: true }).click();
            await expect(f.page.getByText(/^问题字段：|^校验原因：|^供应商结束标记：/)).toHaveCount(
              0,
            );
            await expect(f.page.getByText(/UNSAFE_PROVIDER_BODY|UNSAFE_FINISH_REASON/)).toHaveCount(
              0,
            );
            assert.deepEqual(f.detailReads, [summary.id, summary.id]);
            assert.deepEqual(f.posts, []);
            await f.close();
          },
        );
      }
      await t.test(
        'legacy configs default to manual and saving does not authorize publication',
        async () => {
          const f = await setup();
          const { page } = f;
          await expect(page.getByLabel('发布方式', { exact: true })).toHaveValue('manual');
          await expect(
            page.getByRole('cell', { name: '人工审核后发布', exact: true }),
          ).toBeVisible();
          await page.getByRole('button', { name: '查看采集详情', exact: true }).click();
          await expect(page.getByText('任务快照：人工审核后发布', { exact: true })).toBeVisible();
          await page.getByRole('button', { name: '编辑', exact: true }).click();
          await expect(page.getByLabel('发布方式', { exact: true })).toHaveValue('manual');
          await page.getByRole('button', { name: '保存配置', exact: true }).click();
          await expect(page.getByText(/配置已保存为 r2/)).toBeVisible();
          assert.equal(f.posts.length, 1);
          assert.equal(f.posts[0].action, 'save');
          assert.equal(f.posts[0].request.config.publicationMode, 'manual');
          await f.close();
        },
      );
      await t.test(
        'automatic save requires separate confirmation, survives reload and can return to manual',
        async () => {
          const f = await setup({ legacy: false });
          const { page } = f;
          await page.getByLabel('配置名称', { exact: true }).fill('本地自动发布');
          await page.getByLabel('分阶段模型配置', { exact: true }).selectOption(profileId);
          await page.getByLabel('发布方式', { exact: true }).selectOption('automatic');
          assert.equal(f.posts.length, 0, 'selection alone does not save or publish');
          page.once('dialog', (dialog) => {
            assert.match(dialog.message(), /无需逐条审核/);
            assert.match(dialog.message(), /本地信号列表/);
            assert.match(dialog.message(), /本次仅保存配置，不立即启动采集、调用 AI 或发布/);
            return dialog.dismiss();
          });
          await page.getByRole('button', { name: '保存配置', exact: true }).click();
          assert.equal(f.posts.length, 0);
          page.once('dialog', (dialog) => dialog.accept());
          await page.getByRole('button', { name: '保存配置', exact: true }).click();
          await expect(page.getByText(/配置已保存为 r1/)).toBeVisible();
          assert.equal(f.posts.length, 1);
          assert.equal(f.posts[0].action, 'save');
          assert.equal(f.posts[0].request.config.publicationMode, 'automatic');
          assert.equal(Object.hasOwn(f.posts[0].request.config, 'autoVerify'), false);
          assert.equal(f.posts[0].request.config.enabled, false);
          assert.equal(f.posts[0].request.config.frequency, 'manual');
          await page.reload();
          await expect(
            page.getByRole('cell', { name: '检查合格后自动发布', exact: true }),
          ).toBeVisible();
          await page.getByRole('button', { name: '查看采集详情', exact: true }).click();
          await expect(page.getByText('任务快照：人工审核后发布', { exact: true })).toBeVisible();
          await page.getByRole('button', { name: '编辑', exact: true }).click();
          await expect(page.getByLabel('发布方式', { exact: true })).toHaveValue('automatic');
          await page.screenshot({
            path: '/tmp/hzense-automation-publication-mobile.png',
            fullPage: true,
          });
          assert.equal(
            await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= 390),
            true,
          );
          await page.getByLabel('发布方式', { exact: true }).selectOption('manual');
          await page.getByRole('button', { name: '保存配置', exact: true }).click();
          await expect(page.getByText(/配置已保存为 r2/)).toBeVisible();
          assert.equal(f.posts.length, 2);
          assert.equal(f.posts[1].request.config.publicationMode, 'manual');
          assert.ok(f.posts.every((body) => body.action === 'save'));
          await page.getByRole('button', { name: '新建配置', exact: true }).click();
          await expect(page.getByLabel('发布方式', { exact: true })).toHaveValue('manual');
          await f.close();
        },
      );
      await t.test(
        'online verification requires separate opt-in and does not survive a switch to manual publication',
        async () => {
          const f = await setup();
          const { page } = f;
          const mode = page.getByLabel('发布方式', { exact: true });
          const verify = page.getByRole('checkbox', { name: /对缺项候选联网核查原文/ });
          const save = page.getByRole('button', { name: '保存配置', exact: true });
          const edit = page.getByRole('button', { name: '编辑', exact: true });
          await edit.click();
          await expect(verify).toHaveCount(0);
          await mode.selectOption('automatic');
          await expect(verify).not.toBeChecked();
          await verify.check();
          await expect(
            page.getByText(/每条候选最多额外调用一次核验模型，计入生成预算/),
          ).toBeVisible();
          let confirmation;
          page.once('dialog', (dialog) => {
            confirmation = dialog.message();
            return dialog.dismiss();
          });
          await save.click();
          assert.match(confirmation, /额外联网核查并调用核验模型，费用计入生成预算/);
          assert.deepEqual(f.posts, []);
          page.once('dialog', (dialog) => dialog.accept());
          await save.click();
          await expect(page.getByText(/配置已保存为 r2/)).toBeVisible();
          assert.equal(f.posts[0].request.config.autoVerify, true);
          await page.reload();
          await expect(
            page.getByRole('cell', { name: '自动发布 · AI 联网核查', exact: true }),
          ).toBeVisible();
          await edit.click();
          await expect(verify).toBeChecked();
          await mode.selectOption('manual');
          await expect(verify).toHaveCount(0);
          await mode.selectOption('automatic');
          await expect(verify).not.toBeChecked();
          await mode.selectOption('manual');
          await save.click();
          await expect(page.getByText(/配置已保存为 r3/)).toBeVisible();
          assert.equal(f.posts[1].request.config.publicationMode, 'manual');
          assert.equal(Object.hasOwn(f.posts[1].request.config, 'autoVerify'), false);
          assert.deepEqual(
            f.posts.map(({ action }) => action),
            ['save', 'save'],
          );
          await f.close();
        },
      );
      await t.test(
        'unavailable auto publication permits inactive storage but blocks execution',
        async () => {
          const f = await setup({ available: false });
          const { page } = f;
          await page.getByRole('button', { name: '编辑', exact: true }).click();
          await page.getByLabel('发布方式', { exact: true }).selectOption('automatic');
          await expect(page.getByText(/自动发布服务尚未就绪：仍可保存配置/)).toBeVisible();
          await expect(page.getByRole('button', { name: '保存配置', exact: true })).toBeEnabled();
          page.once('dialog', (dialog) => dialog.accept());
          await page.getByRole('button', { name: '保存配置', exact: true }).click();
          await expect(page.getByText(/配置已保存为 r2/)).toBeVisible();
          await expect(page.getByRole('button', { name: '立即运行', exact: true })).toBeDisabled();
          await expect(page.getByText('自动发布未就绪 · 不能运行', { exact: true })).toBeVisible();
          assert.equal(f.posts.length, 1);
          assert.equal(f.posts[0].action, 'save');
          f.props.initial.automaticPublicationAvailable = true;
          await page.getByRole('button', { name: '刷新列表', exact: true }).click();
          await expect(page.getByRole('button', { name: '立即运行', exact: true })).toBeEnabled();
          delete f.props.initial.automaticPublicationAvailable;
          await page.getByRole('button', { name: '刷新列表', exact: true }).click();
          await expect(page.getByRole('button', { name: '立即运行', exact: true })).toBeDisabled();
          assert.equal(f.posts.length, 1, 'readiness refresh never starts or publishes tasks');
          await f.close();
        },
      );
      await t.test(
        'trigger identity is reused only for the same revision and publication policy',
        async () => {
          const f = await setup();
          const { page } = f;
          async function trigger() {
            page.once('dialog', (dialog) => dialog.accept());
            await page.getByRole('button', { name: '立即运行', exact: true }).click();
            await expect(
              page.getByText('任务已保存，但派发结果未知；请先刷新核对。', { exact: true }),
            ).toBeVisible();
          }
          await trigger();
          await trigger();
          assert.equal(f.posts[0].request.requestId, f.posts[1].request.requestId);
          await page.getByRole('button', { name: '编辑', exact: true }).click();
          await page.getByLabel('发布方式', { exact: true }).selectOption('automatic');
          page.once('dialog', (dialog) => dialog.accept());
          await page.getByRole('button', { name: '保存配置', exact: true }).click();
          await expect(page.getByText(/配置已保存为 r2/)).toBeVisible();
          await trigger();
          const autoTrigger = f.posts.at(-1);
          assert.notEqual(autoTrigger.request.requestId, f.posts[0].request.requestId);
          assert.equal(autoTrigger.request.expectedRevision, 2);
          f.props.initial.configs[0].revision = 3;
          f.props.initial.configs[0].config.publicationMode = 'manual';
          await page.getByRole('button', { name: '刷新列表', exact: true }).click();
          await trigger();
          assert.notEqual(f.posts.at(-1).request.requestId, autoTrigger.request.requestId);
          assert.equal(f.posts.at(-1).request.expectedRevision, 3);
          await f.close();
        },
      );
      await t.test(
        'server readiness changes are explained without retrying a rejected run',
        async () => {
          const f = await setup({ triggerError: 'automatic_publication_unavailable' });
          const { page } = f;
          await page.getByRole('button', { name: '编辑', exact: true }).click();
          await page.getByLabel('发布方式', { exact: true }).selectOption('automatic');
          page.once('dialog', (dialog) => dialog.accept());
          await page.getByRole('button', { name: '保存配置', exact: true }).click();
          await expect(page.getByText(/配置已保存为 r2/)).toBeVisible();
          page.once('dialog', (dialog) => dialog.accept());
          await page.getByRole('button', { name: '立即运行', exact: true }).click();
          await expect(
            page
              .getByRole('status')
              .filter({ hasText: '自动发布服务尚未就绪。可以关闭定时并保存配置' }),
          ).toBeVisible();
          assert.equal(f.posts.filter((body) => body.action === 'trigger').length, 1);
          await f.close();
        },
      );
      await t.test('a historical task shows its own verification opt-in', async () => {
        const f = await setup();
        const row = f.props.initial.runs[0];
        row.snapshot.publicationMode = 'automatic';
        row.snapshot.autoVerify = true;
        await f.page.reload();
        await f.page.getByRole('button', { name: '查看采集详情', exact: true }).click();
        await expect(
          f.page.getByText('任务快照：自动发布 · AI 联网核查', { exact: true }),
        ).toBeVisible();
        assert.equal(f.posts.length, 0);
        await f.close();
      });
      await t.test(
        'automatic task results show generation facts without claiming publication status',
        async () => {
          const f = await setup();
          const generationId = '33333333-3333-4333-8333-333333333333';
          const row = f.props.initial.runs[0];
          row.snapshot.publicationMode = 'automatic';
          row.charged_microusd = 5_000_000;
          row.cost_source = 'reserve';
          row.result = { generationIds: [generationId] };
          row.generationProgress = {
            total: 1,
            completed: 1,
            failed: 0,
            cancelled: 0,
            unknown: 0,
            unavailable: 0,
            pending: 0,
            running: 0,
            knownCandidates: 3,
            candidateCountComplete: true,
            active: false,
            readFailed: false,
            tasks: [
              {
                id: generationId,
                status: 'completed',
                progress_phase: 'completed',
                candidate_count: 3,
              },
            ],
          };
          await f.page.reload();
          await f.page.getByRole('button', { name: '查看采集详情', exact: true }).click();
          await expect(
            f.page.getByText('任务快照：检查合格后自动发布', { exact: true }),
          ).toBeVisible();
          await expect(
            f.page.getByRole('cell', { name: '候选已生成', exact: false }),
          ).toBeVisible();
          await expect(f.page.getByText('已确认生成 3 条候选', { exact: false })).toBeVisible();
          const costNote = f.page.getByText('实际费用未知，尚无供应商费用回执', {
            exact: true,
          });
          await expect(costNote).toBeVisible();
          for (const width of [390, 1150]) {
            await f.page.setViewportSize({ width, height: 844 });
            const bounds = await costNote.evaluate((element) => {
              const text = globalThis.document.createRange();
              text.selectNodeContents(element);
              return {
                textRight: text.getBoundingClientRect().right,
                cellRight: element.closest('td').getBoundingClientRect().right,
              };
            });
            assert.ok(
              bounds.textRight <= bounds.cellRight,
              `Cost explanation must not overlap the result column at ${width}px`,
            );
          }
          await f.page.setViewportSize({ width: 390, height: 844 });
          await f.page.getByText('关联生成任务（1 项）', { exact: true }).click();
          await expect(f.page.getByText('已生成 3 条候选', { exact: true })).toBeVisible();
          await expect(
            f.page.getByRole('link', { name: `查看生成任务 · ${generationId}` }),
          ).toHaveAttribute('href', `/admin/signal-generation/${generationId}`);
          await expect(f.page.getByText('请以最新发布状态为准。', { exact: false })).toBeVisible();
          await expect(f.page.getByText(/私有候选|已发布|未发布/)).toHaveCount(0);
          assert.equal(f.posts.length, 0, 'reading result labels never publishes or calls AI');
          await f.close();
        },
      );
      await t.test(
        'historical duplicate-only failures are completed in labels and filters without changing receipts',
        async () => {
          const f = await setup();
          const base = f.props.initial.runs[0];
          const duplicateResult = {
            failed: 1,
            sourceFailures: [
              {
                itemId: '00000000-0000-4000-8000-000000000001',
                phase: 'create_candidate',
                code: 'duplicate_source',
              },
            ],
          };
          f.props.initial.runs = [
            {
              ...base,
              id: 'historical-duplicate',
              snapshot: { ...base.snapshot, name: '历史重复任务' },
              status: 'failed',
              phase: 'source_failed',
              result: duplicateResult,
            },
            {
              ...base,
              id: 'unproven-failure',
              snapshot: { ...base.snapshot, name: '缺少结果凭据' },
              status: 'failed',
              phase: 'source_failed',
              result: { failed: 1 },
            },
            {
              ...base,
              id: 'uncertain-duplicate',
              snapshot: { ...base.snapshot, name: '结果未知任务' },
              status: 'unknown',
              phase: 'outcome_unknown',
              result: duplicateResult,
            },
            {
              ...base,
              id: 'all-rejected',
              snapshot: { ...base.snapshot, name: '全部拒绝任务' },
              status: 'completed',
              phase: 'no_new_sources',
              result: { discovery: { articleCount: 0, rejected: 8, duplicates: 0 } },
            },
          ];
          const before = globalThis.structuredClone(f.props.initial.runs);
          await f.page.reload();
          const table = f.page.getByRole('table', { name: /自动采集任务/ });
          const duplicate = table.getByRole('row').filter({ hasText: '历史重复任务' });
          await expect(
            duplicate.getByText('采集完成，重复来源已跳过', { exact: true }),
          ).toBeVisible();
          await expect(duplicate.locator('[data-status]')).toHaveAttribute(
            'data-status',
            'completed',
          );
          const status = f.page
            .getByRole('group', { name: '采集任务筛选', exact: true })
            .getByRole('combobox');
          await status.selectOption('completed');
          await expect(table.getByRole('rowheader')).toHaveCount(1);
          await expect(table.getByRole('rowheader')).toContainText('历史重复任务');
          await status.selectOption('failed');
          await expect(table.getByRole('rowheader')).toHaveCount(2);
          await expect(
            table.getByText('采集失败，来源全部未通过校验', { exact: true }),
          ).toBeVisible();
          await expect(
            table.getByRole('rowheader').filter({ hasText: '缺少结果凭据' }),
          ).toBeVisible();
          await status.selectOption('unknown');
          await expect(table.getByRole('rowheader')).toHaveCount(1);
          await expect(table.getByRole('rowheader')).toContainText('结果未知任务');
          assert.deepEqual(f.props.initial.runs, before);
          assert.deepEqual(f.detailReads, []);
          assert.deepEqual(f.posts, []);
          await f.close();
        },
      );
      await t.test(
        'compact collection runs filter and sort without reading details or starting tasks',
        async () => {
          const f = await setup();
          const base = f.props.initial.runs[0];
          f.props.initial.runs = [
            {
              ...base,
              id: 'run-alpha',
              snapshot: { ...base.snapshot, name: 'Alpha 配置' },
              created_at: '2026-10-20T00:00:00Z',
              charged_microusd: 30_000,
              phase: 'no_new_sources',
            },
            {
              ...base,
              id: 'run-beta',
              snapshot: { ...base.snapshot, name: 'Beta 配置' },
              created_at: '2026-10-21T00:00:00Z',
              charged_microusd: 10_000,
              status: 'failed',
              error_code: 'provider_rejected',
              phase: 'discovery_rejected',
            },
            {
              ...base,
              id: 'run-gamma',
              snapshot: { ...base.snapshot, name: 'Gamma 配置' },
              created_at: '2026-10-22T00:00:00Z',
              charged_microusd: 20_000,
              status: 'completed',
              phase: 'done',
              generationProgress: {
                total: 1,
                completed: 0,
                failed: 0,
                cancelled: 0,
                unknown: 1,
                unavailable: 0,
                pending: 0,
                running: 0,
                knownCandidates: 0,
                candidateCountComplete: false,
                active: false,
                readFailed: false,
                tasks: [
                  {
                    id: '33333333-3333-4333-8333-333333333333',
                    status: 'unknown',
                    progress_phase: null,
                    candidate_count: null,
                  },
                ],
              },
            },
          ];
          await f.page.reload();
          const table = f.page.getByRole('table', { name: /自动采集任务/ });
          // Reload and React updates can finish after the DOM load event.
          // Web-first assertions wait for the actual filtered/sorted rows.
          const names = table.getByRole('rowheader');
          await expect(names).toHaveText([/Gamma/, /Beta/, /Alpha/]);
          await f.page.setViewportSize({ width: 1280, height: 900 });
          await f.page
            .getByRole('region', { name: '运行记录', exact: true })
            .screenshot({ path: '/tmp/hzense-automation-compact-desktop.png' });
          await f.page.setViewportSize({ width: 390, height: 844 });
          assert.equal(
            await f.page.evaluate(() => globalThis.document.documentElement.scrollWidth <= 390),
            true,
          );
          await f.page.getByLabel('搜索采集任务', { exact: true }).fill('alpha');
          await expect(table.getByRole('rowheader')).toHaveCount(1);
          await expect(names.first()).toContainText(/Alpha/);
          await f.page.getByLabel('搜索采集任务', { exact: true }).fill('run-beta');
          await expect(names.first()).toContainText(/Beta/);
          await f.page.getByLabel('搜索采集任务', { exact: true }).fill('');
          await f.page
            .getByRole('group', { name: '采集任务筛选', exact: true })
            .getByRole('combobox')
            .selectOption('unknown');
          await expect(names.first()).toContainText(/Gamma/);
          await expect(table.getByRole('rowheader')).toHaveCount(1);
          await f.page
            .getByRole('group', { name: '采集任务筛选', exact: true })
            .getByRole('combobox')
            .selectOption('completed');
          await expect(names.first()).toContainText(/Alpha/);
          await f.page.getByRole('button', { name: '重置筛选与排序', exact: true }).click();
          await table.getByRole('button', { name: /费用/ }).click();
          await expect(names).toHaveText([/Beta/, /Gamma/, /Alpha/]);
          await expect(table.getByRole('columnheader', { name: /费用/ })).toHaveAttribute(
            'aria-sort',
            'ascending',
          );
          await table.getByRole('button', { name: /费用/ }).click();
          await expect(names).toHaveText([/Alpha/, /Gamma/, /Beta/]);
          await table.getByRole('button', { name: /任务 \/ 配置/ }).click();
          await expect(names).toHaveText([/Alpha/, /Beta/, /Gamma/]);
          assert.deepEqual(f.detailReads, []);
          assert.deepEqual(f.posts, []);
          await f.page.getByLabel('搜索采集任务', { exact: true }).fill('不存在');
          await expect(table.getByText('没有符合筛选条件的任务。', { exact: true })).toBeVisible();
          await f.page.getByRole('button', { name: '重置筛选与排序', exact: true }).click();
          await expect(table.getByRole('rowheader')).toHaveCount(3);
          await f.close();
        },
      );
      await t.test(
        'topic insights do not expose or write signal automatic publication settings',
        async () => {
          const f = await setup({ kind: 'topic_insight' });
          await expect(f.page.getByLabel('发布方式', { exact: true })).toHaveCount(0);
          await f.page.getByRole('button', { name: '编辑', exact: true }).click();
          await f.page.getByRole('button', { name: '保存配置', exact: true }).click();
          await expect(f.page.getByText(/配置已保存为 r2/)).toBeVisible();
          assert.equal(f.posts.length, 1);
          assert.equal(f.posts[0].request.config.insightWindowDays, 7);
          assert.equal(f.posts[0].request.config.publicationMode, undefined);
          await f.close();
        },
      );
      await t.test('new insight configs use weekly automatic topic selection', async () => {
        const f = await setup({
          kind: 'topic_insight',
          legacy: false,
          insightLeafTopicIds: ['language-models', 'low-sample-leaf', 'root-leaf'],
          insightTrackedTopicIds: ['language-models'],
        });
        f.props.topics = [
          { id: 'ai', name: '人工智能' },
          { id: 'language-models', name: '语言模型' },
          { id: 'low-sample-leaf', name: '未满十条的细分方向' },
          { id: 'root-leaf', name: '没有下级的一级领域' },
        ];
        await f.page.reload();
        await expect(f.page.getByRole('checkbox', { name: '人工智能', exact: true })).toHaveCount(
          0,
        );
        await expect(f.page.getByRole('checkbox', { name: '语言模型', exact: true })).toHaveCount(
          0,
        );
        await expect(
          f.page.getByRole('checkbox', { name: '未满十条的细分方向', exact: true }),
        ).toHaveCount(0);
        await expect(
          f.page.getByRole('checkbox', { name: '没有下级的一级领域', exact: true }),
        ).toHaveCount(0);
        await expect(f.page.getByText(/累计至少 10 条公开信号的最细专题/)).toBeVisible();
        await expect(f.page.getByText(/AI 自动选题/)).toBeVisible();
        await f.page.getByLabel('配置名称', { exact: true }).fill('语言模型观察');
        await f.page.getByLabel('分阶段模型配置', { exact: true }).selectOption(profileId);
        await expect(f.page.getByLabel('报告时间跨度', { exact: true })).toHaveValue('7');
        await f.page.getByRole('button', { name: '保存配置', exact: true }).click();
        await expect(f.page.getByText(/配置已保存为 r1/)).toBeVisible();
        assert.deepEqual(
          f.posts.map((body) => body.action),
          ['save'],
        );
        assert.deepEqual(f.posts[0].request.config.topicIds, []);
        assert.equal(f.posts[0].request.config.enabled, false);
        await f.close();
      });
      await t.test(
        'legacy schedules can be stopped exactly and revised for automatic weekly selection',
        async () => {
          const f = await setup({
            kind: 'topic_insight',
            insightLeafTopicIds: ['language-models'],
            localSchedulingAvailable: true,
            profileReady: false,
          });
          f.props.topics = [
            { id: 'ai', name: '人工智能' },
            { id: 'language-models', name: '语言模型' },
          ];
          const row = f.props.initial.configs[0];
          row.enabled = true;
          row.config.enabled = true;
          row.config.frequency = 'weekly';
          const originalConfig = globalThis.structuredClone(row.config);
          await f.page.reload();
          await expect(
            f.page.getByRole('button', { name: '立即运行', exact: true }),
          ).toBeDisabled();
          await f.page.getByRole('button', { name: '编辑', exact: true }).click();
          await expect(f.page.getByText('AI 自动选题', { exact: true })).toBeVisible();
          await f.page.getByRole('button', { name: '停用定时', exact: true }).click();
          await expect(f.page.getByText(/定时已停用，原专题范围和历史报告保留/)).toBeVisible();
          assert.deepEqual(f.posts[0].request.config, { ...originalConfig, enabled: false });
          assert.equal(f.posts[0].request.expectedRevision, 1);
          await expect(f.page.getByRole('button', { name: '停用定时', exact: true })).toHaveCount(
            0,
          );
          await f.page.getByRole('button', { name: '保存配置', exact: true }).click();
          await expect(f.page.getByText(/配置已保存为 r3/)).toBeVisible();
          assert.deepEqual(f.posts[1].request.config.topicIds, []);
          assert.equal(f.posts[1].request.expectedRevision, 2);
          assert.equal(f.posts[1].request.config.enabled, false);
          assert.deepEqual(
            f.posts.map((body) => body.action),
            ['save', 'save'],
          );
          await f.close();
        },
      );
      await t.test(
        'failed tracking reads block edits and execution without falling back to leaf topics',
        async () => {
          const f = await setup({
            kind: 'topic_insight',
            insightTopicsLoadError: true,
            localSchedulingAvailable: true,
          });
          await expect(f.page.getByRole('alert')).toContainText('跟踪专题目录或公开信号读取失败');
          await expect(f.page.getByRole('checkbox', { name: '人工智能', exact: true })).toHaveCount(
            0,
          );
          await expect(
            f.page.getByRole('button', { name: '立即运行', exact: true }),
          ).toBeDisabled();
          await f.page.getByRole('button', { name: '编辑', exact: true }).click();
          await expect(
            f.page.getByRole('button', { name: '保存配置', exact: true }),
          ).toBeDisabled();
          await expect(
            f.page.getByRole('button', { name: '删除配置 测试专题配置', exact: true }),
          ).toBeEnabled();
          f.props.insightTopicsLoadError = false;
          delete f.props.insightTrackedTopicIds;
          await f.page.reload();
          await expect(f.page.getByRole('alert')).toContainText('跟踪专题目录或公开信号读取失败');
          await expect(
            f.page.getByRole('button', { name: '立即运行', exact: true }),
          ).toBeDisabled();
          assert.deepEqual(f.posts, []);
          await f.close();
        },
      );
      for (const [scenario, options] of [
        ['a leaf below the tracking threshold', {}],
        ['an unavailable tracking catalog', { insightTopicsLoadError: true }],
      ]) {
        await t.test(
          `existing schedules for ${scenario} can still be stopped exactly`,
          async () => {
            const f = await setup({
              kind: 'topic_insight',
              insightLeafTopicIds: ['ai'],
              insightTrackedTopicIds: [],
              localSchedulingAvailable: true,
              profileReady: false,
              ...options,
            });
            const row = f.props.initial.configs[0];
            row.enabled = true;
            row.config.enabled = true;
            row.config.frequency = 'weekly';
            const originalConfig = globalThis.structuredClone(row.config);
            await f.page.reload();
            await expect(
              f.page.getByRole('button', { name: '立即运行', exact: true }),
            ).toBeDisabled();
            await f.page.getByRole('button', { name: '编辑', exact: true }).click();
            await expect(
              f.page.getByRole('button', { name: '保存配置', exact: true }),
            ).toBeDisabled();
            await expect(
              f.page.getByRole('button', { name: '删除配置 测试专题配置', exact: true }),
            ).toBeEnabled();
            if (!options.insightTopicsLoadError) {
              await expect(
                f.page.getByText('专题未达跟踪条件 · 不能运行', { exact: true }),
              ).toBeVisible();
              await expect(f.page.getByText(/暂无满足跟踪条件的专题/)).toBeVisible();
              await expect(f.page.getByRole('alert')).toHaveCount(0);
            }
            await f.page.getByRole('button', { name: '停用定时', exact: true }).click();
            await expect(f.page.getByText(/定时已停用，原专题范围和历史报告保留/)).toBeVisible();
            assert.deepEqual(f.posts, [
              {
                action: 'save',
                request: {
                  id: configId,
                  expectedRevision: 1,
                  config: { ...originalConfig, enabled: false },
                  consent: true,
                },
              },
            ]);
            await f.close();
          },
        );
      }
      await t.test(
        'server tracking eligibility changes explain the rejection without retrying',
        async () => {
          const f = await setup({
            kind: 'topic_insight',
            triggerError: 'insight_topic_not_tracked',
          });
          f.page.once('dialog', (dialog) => dialog.accept());
          await f.page.getByRole('button', { name: '立即运行', exact: true }).click();
          await expect(
            f.page
              .getByRole('status')
              .filter({ hasText: '专题未达跟踪条件：须为非一级的最细分专题' }),
          ).toBeVisible();
          assert.deepEqual(
            f.posts.map((body) => body.action),
            ['trigger'],
          );
          await f.close();
        },
      );
      await t.test(
        'existing parent reports keep their original label and are never relabeled as a leaf',
        async () => {
          const f = await setup({
            kind: 'topic_insight',
            insightLeafTopicIds: ['language-models'],
          });
          f.props.topics = [
            { id: 'ai', name: '人工智能' },
            { id: 'language-models', name: '语言模型' },
          ];
          f.props.initial.runs = [
            {
              id: 'parent-report',
              snapshot: {
                name: '旧父级范围报告',
                kind: 'topic_insight',
                topicIds: ['language-models'],
              },
              status: 'completed',
              phase: 'ready_for_review',
              publication_status: 'private',
              created_at: '2026-10-29T00:00:00Z',
              charged_microusd: 1200,
              cost_source: 'provider',
              result: {
                topicIds: ['ai', 'topic-unknown'],
                report: {
                  title: '旧报告',
                  summary: '原范围保持不变。',
                  sections: [],
                  uncertainties: [],
                },
              },
            },
          ];
          await f.page.reload();
          await f.page.getByRole('button', { name: '阅读私有报告', exact: true }).click();
          const labels = f.page.getByLabel(/^原生成范围（待细分）：/);
          await expect(labels).toContainText('人工智能');
          await expect(labels.getByText('topic-unknown', { exact: true })).toBeVisible();
          await expect(labels.getByRole('link')).toHaveCount(1);
          await expect(labels).not.toContainText('语言模型');
          await expect(
            f.page.getByRole('button', { name: '确认公开', exact: true }),
          ).toBeDisabled();
          await expect(f.page.getByText(/报告专题未达当前跟踪条件，或归属未确认/)).toBeVisible();
          assert.deepEqual(f.posts, []);
          await f.close();
        },
      );
      for (const [scenario, options, topicIds, message] of [
        [
          'parent result despite a leaf snapshot',
          {},
          ['ai'],
          /报告专题未达当前跟踪条件，或归属未确认/,
        ],
        [
          'missing result topic IDs despite a leaf snapshot',
          {},
          undefined,
          /报告专题未达当前跟踪条件，或归属未确认/,
        ],
        [
          'unavailable tracked topic directory',
          { insightTopicsLoadError: true },
          ['language-models'],
          /跟踪专题目录未就绪，暂不能确认公开/,
        ],
        [
          'a real leaf that no longer meets tracking conditions',
          { insightTrackedTopicIds: [] },
          ['language-models'],
          /报告专题未达当前跟踪条件，或归属未确认/,
        ],
      ]) {
        await t.test(`publication blocks ${scenario} while preserving withdrawal`, async () => {
          const f = await setup({
            kind: 'topic_insight',
            insightLeafTopicIds: ['language-models'],
            ...options,
          });
          f.props.topics = [
            { id: 'ai', name: '人工智能' },
            { id: 'language-models', name: '语言模型' },
          ];
          const row = {
            id: 'publication-scope',
            snapshot: { name: '历史报告', kind: 'topic_insight', topicIds: ['language-models'] },
            status: 'completed',
            phase: 'ready_for_review',
            publication_status: 'private',
            created_at: '2026-10-29T00:00:00Z',
            charged_microusd: 1200,
            cost_source: 'provider',
            result: { generationIds: [], failed: null, discovery: null },
          };
          f.props.initial.runs = [row];
          f.details.set(row.id, {
            ...row,
            result: {
              topicIds,
              report: {
                title: '旧报告',
                summary: '保留原始范围。',
                sections: [],
                uncertainties: [],
              },
            },
          });
          await f.page.reload();
          await expect(
            f.page.getByRole('button', { name: '确认公开', exact: true }),
          ).toBeDisabled();
          await f.page.getByRole('button', { name: '阅读私有报告', exact: true }).click();
          await expect(
            f.page.getByRole('button', { name: '确认公开', exact: true }),
          ).toBeDisabled();
          await expect(f.page.getByText(message)).toBeVisible();
          if (topicIds?.includes('language-models')) {
            await expect(f.page.getByLabel(/^所属专题：/)).toContainText('语言模型');
            await expect(f.page.getByLabel(/^原生成范围（待细分）：/)).toHaveCount(0);
          }
          assert.deepEqual(f.detailReads, [row.id]);
          assert.deepEqual(f.posts, []);
          row.publication_status = 'published';
          await f.page.reload();
          await expect(f.page.getByRole('button', { name: '撤回', exact: true })).toBeEnabled();
          f.page.once('dialog', (dialog) => dialog.accept());
          await f.page.getByRole('button', { name: '撤回', exact: true }).click();
          await expect(f.page.getByText('专题洞察已撤回。', { exact: true })).toBeVisible();
          assert.deepEqual(f.posts, [{ action: 'publish', id: row.id, confirm: false }]);
          await f.close();
        });
      }
    } finally {
      await browser.close();
      await new Promise((resolve) => server.close(resolve));
    }
  },
);
