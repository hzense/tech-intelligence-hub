import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fileURLToPath, URL } from 'node:url';
import process from 'node:process';
import { build } from 'esbuild';
import { chromium, expect } from '@playwright/test';
import { automaticPublicationPreview } from '../lib/automatic-publication.ts';
const { structuredClone } = globalThis;
/* global document */

async function serveFixture(contents) {
  const compiled = await build({
    stdin: {
      contents,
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
    plugins: [
      {
        name: 'standalone-link',
        setup(builder) {
          builder.onResolve({ filter: /^next\/navigation$/ }, () => ({
            path: 'navigation',
            namespace: 'navigation',
          }));
          builder.onLoad({ filter: /.*/, namespace: 'navigation' }, () => ({
            contents:
              "export function useRouter(){return {refresh(){document.body.dataset.refreshed='true'}}}",
          }));
          builder.onResolve({ filter: /^next\/link$/ }, () => ({
            path: 'link',
            namespace: 'fixture',
          }));
          builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
            contents:
              "import React from 'react'; export default function Link({prefetch,...props}){return React.createElement('a',props)}",
            loader: 'js',
            resolveDir: fileURLToPath(new URL('..', import.meta.url)),
          }));
        },
      },
    ],
  });
  const assets = new Map(
    compiled.outputFiles.map((f) => [`/${f.path.split('/').at(-1)}`, f.contents]),
  );
  const server = createServer((req, res) => {
    if (assets.has(req.url)) {
      res.setHeader('Content-Type', req.url.endsWith('.css') ? 'text/css' : 'text/javascript');
      res.end(assets.get(req.url));
      return;
    }
    res.setHeader('Content-Type', 'text/html');
    res.end(
      '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/entry.css"><div id="root"></div><script type="module" src="/entry.js"></script>',
    );
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server;
}

const paidButton = (scope) =>
  scope.getByRole('button', { name: '联网核查并用 AI 补全（计费）', exact: true });

// Intercept the only paid endpoint before opening either view. Keep the
// response outstanding until the test checks the in-flight double-click lock.
async function mockVerification(page) {
  const calls = [];
  const prompts = [];
  const endpoint = '**/api/admin/signals/verify';
  const intercept = (route) => calls.push(route);
  await page.route(endpoint, intercept);
  const dialog = (prompt) => {
    prompts.push(prompt.message());
    return prompts.length === 1 ? prompt.dismiss() : prompt.accept();
  };
  page.on('dialog', dialog);
  return async (scope, title, runId, candidateIndex, response, message) => {
    const button = paidButton(scope);
    await expect(button).toBeVisible();
    assert.equal(calls.length, 0);
    await button.click();
    assert.equal(prompts.length, 1);
    assert.ok(prompts[0].includes(title));
    assert.match(prompts[0], /计入生成预算/);
    assert.match(prompts[0], /直接公开/);
    assert.equal(calls.length, 0);
    await expect(button).toBeEnabled();
    await button.evaluate((node) => {
      node.click();
      node.click();
    });
    await expect(scope.getByText('正在核对原文…', { exact: true })).toBeVisible();
    await expect(button).toHaveCount(0);
    await expect.poll(() => calls.length).toBe(1);
    const request = calls[0].request();
    assert.equal(request.method(), 'POST');
    assert.deepEqual(request.postDataJSON(), { runId, candidateIndex, consent: true });
    await calls[0].fulfill(response);
    await expect(scope.getByText(message)).toBeVisible();
    await expect(button).toHaveCount(0);
    assert.equal(calls.length, 1);
    assert.deepEqual(prompts, [prompts[0], prompts[0]]);
    page.off('dialog', dialog);
    await page.unroute(endpoint, intercept);
  };
}

test(
  'publication metadata UI: manual completion, one-click publication, reread, withdrawal and same-key recovery',
  { skip: process.env.HZENSE_CANDIDATE_REVIEW_BROWSER_TEST !== '1' },
  async (t) => {
    const server = await serveFixture(
      `import {createRoot} from 'react-dom/client';import {EditorialPublicationEditor} from './components/editorial-publication-editor';createRoot(document.getElementById('root')).render(<EditorialPublicationEditor runId="11111111-1111-4111-8111-111111111111" candidateIndex={0}/>);`,
    );
    let browser;
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      let data = {
        configured: true,
        materialHash: 'a'.repeat(64),
        revision: 0,
        action: null,
        content: {
          title: '测试信号标题',
          summary: '合成资料，不涉及生产发布或 AI 调用。',
          eventDate: null,
          signalType: null,
          organizations: [],
          persons: [],
          topics: [{ id: 'ai', title: '人工智能' }],
          sourceUrls: [],
        },
        topicOptions: [{ id: 'ai', title: '人工智能' }],
        sourceOptions: ['https://example.com/article?id=42'],
        warnings: [],
        requestId: null,
        publicId: null,
      };
      const posts = [];
      let unknown = false;
      let concurrentWithdraw = false;
      let historicalReceipt = null;
      let hangNext = false;
      let hangingRoute;
      const organizationPreviews = [];
      let failOrganizationPreview = false;
      let manualPreview = null;
      await page.route('**/api/admin/editorial-signals**', async (route) => {
        if (route.request().method() === 'GET') {
          await route.fulfill({ json: data });
          return;
        }
        const body = route.request().postDataJSON();
        if (body.action === 'preview_organization') {
          organizationPreviews.push(body);
          if (failOrganizationPreview) {
            failOrganizationPreview = false;
            await route.fulfill({ status: 503, json: { error: 'unavailable' } });
            return;
          }
          manualPreview = {
            resource: {
              ...body.organization,
              basis: 'manual_confirmation',
              introduction: null,
              event_role: null,
              evidence: [],
              entity_id: 'example-university',
            },
            option: {
              ...body.organization,
              status: 'reuse',
              matches: [
                { id: 'example-university', type: 'institution', name: 'Example University' },
              ],
            },
            sourceUrls: ['https://example.com/article?id=42'],
          };
          // Preview only matches metadata; it does not persist a revision or draft.
          await route.fulfill({ json: manualPreview });
          return;
        }
        posts.push(body);
        if (hangNext) {
          hangNext = false;
          hangingRoute = route;
          return;
        }
        if (historicalReceipt?.requestId === body.requestId) {
          await route.fulfill({ json: historicalReceipt });
          return;
        }
        if (unknown) {
          unknown = false;
          await route.fulfill({ status: 503, json: { error: 'commit_unknown' } });
          return;
        }
        data = {
          ...data,
          revision: data.revision + 1,
          action: body.action,
          requestId: body.requestId,
          content: body.action === 'withdraw' ? data.content : body.content,
          publicId: body.action === 'publish' ? `editorial-${'b'.repeat(32)}` : null,
        };
        if (
          manualPreview &&
          data.content.resources?.some((resource) => resource.basis === 'manual_confirmation')
        ) {
          data = {
            ...data,
            resourceOptions: [manualPreview.option],
            resourceSourceOptions: [
              {
                name: manualPreview.resource.name,
                type: manualPreview.resource.type,
                sourceUrls: manualPreview.sourceUrls,
              },
            ],
            sourceOptions: manualPreview.sourceUrls,
          };
        }
        if (concurrentWithdraw) {
          concurrentWithdraw = false;
          historicalReceipt = {
            revision: data.revision,
            action: data.action,
            requestId: data.requestId,
            publicId: data.publicId,
            content: data.content,
          };
          data = {
            ...data,
            revision: data.revision + 1,
            action: 'withdraw',
            publicId: null,
            requestId: '33333333-3333-4333-8333-333333333333',
          };
          await route.fulfill({ status: 503, json: { error: 'commit_unknown' } });
          return;
        }
        await route.fulfill({
          json: {
            revision: data.revision,
            action: data.action,
            requestId: data.requestId,
            publicId: data.publicId,
            content: data.content,
          },
        });
      });
      await page.goto(`http://127.0.0.1:${server.address().port}`);
      await expect(page.getByRole('button', { name: '确认发布', exact: true }))
        .toBeDisabled()
        .catch(async (error) => {
          throw new Error(
            `${error.message}\n${errors.join('\n')}\n${await page.locator('body').innerText()}`,
          );
        });
      await expect(page.getByRole('checkbox', { name: '人工智能' })).toBeChecked();
      const eventTypes = page.getByLabel('事件类型', { exact: true });
      for (const retired of ['technology', 'security', 'market', 'open_source', 'supply_chain']) {
        await expect(eventTypes.locator(`option[value="${retired}"]`)).toHaveCount(0);
      }
      for (const added of ['disclosure', 'operations', 'incident']) {
        await expect(eventTypes.locator(`option[value="${added}"]`)).toHaveCount(1);
      }
      await page.getByRole('checkbox', { name: '人工智能' }).uncheck();
      await expect(page.getByRole('checkbox', { name: '人工智能' })).not.toBeChecked();
      await page.getByLabel('事件日期', { exact: true }).fill('2026-09-25');
      await page.getByLabel('事件类型', { exact: true }).selectOption('product');
      const sourceChoice = page.getByRole('checkbox', {
        name: '公开来源：https://example.com/article?id=42',
      });
      await expect(sourceChoice).not.toBeChecked();
      await sourceChoice.check();
      await page.getByLabel('组织', { exact: true }).fill('测试组织');
      await page.getByLabel('人物', { exact: true }).fill('测试人物');
      await page.getByLabel('领域', { exact: true }).fill('人工');
      await page.getByRole('checkbox', { name: '人工智能' }).check();
      await expect(page.getByRole('button', { name: '确认发布', exact: true })).toBeEnabled();
      await page.getByLabel('标题', { exact: true }).fill('OpenAI launches a new model');
      await page.getByLabel('摘要', { exact: true }).fill('The new model improves reasoning.');
      await expect(page.getByRole('button', { name: '确认发布', exact: true })).toBeDisabled();
      await expect(page.getByRole('button', { name: '保存补充', exact: true })).toBeEnabled();
      await expect(page.getByLabel('标题', { exact: true })).toHaveAttribute(
        'aria-invalid',
        'true',
      );
      await expect(page.getByLabel('摘要', { exact: true })).toHaveAttribute(
        'aria-invalid',
        'true',
      );
      await expect(page.getByText(/以中文为主的标题/)).toBeVisible();
      await page.getByLabel('标题', { exact: true }).fill('OpenAI 发布 GPT-6');
      await page
        .getByLabel('摘要', { exact: true })
        .fill('OpenAI 发布 GPT-6，介绍模型能力及评估结果。');
      await expect(page.getByRole('button', { name: '确认发布', exact: true })).toBeEnabled();
      await page.getByRole('button', { name: '确认发布', exact: true }).click();
      await expect(page.getByText('已确认发布。', { exact: true })).toBeVisible();
      assert.equal(posts.length, 1);
      assert.equal(posts[0].consent, true);
      assert.equal(posts[0].action, 'publish');
      assert.equal(posts[0].content.signalType, 'product');
      assert.deepEqual(posts[0].content.sourceUrls, ['https://example.com/article?id=42']);
      assert.deepEqual(posts[0].content.persons, ['测试人物']);
      await page.reload();
      await expect(page.getByRole('button', { name: '保存修改' })).toBeVisible();
      // An old public record stays withdrawable, but cannot silently republish a retired category.
      data = { ...data, content: { ...data.content, signalType: 'security' } };
      await page.reload();
      await expect(eventTypes).toHaveValue('security');
      await expect(eventTypes.locator('option[value="security"]')).toHaveAttribute('disabled', '');
      await expect(page.getByRole('button', { name: '保存修改' })).toBeDisabled();
      await expect(page.getByRole('button', { name: '撤回发布', exact: true })).toBeEnabled();
      await eventTypes.selectOption('incident');
      await expect(page.getByRole('button', { name: '保存修改' })).toBeEnabled();
      data = { ...data, content: { ...data.content, signalType: 'product' } };
      await page.reload();
      assert.deepEqual(errors, []);
      await page.screenshot({ path: '/tmp/hzense-editorial-before-withdraw.png', fullPage: true });
      // A local incomplete edit must not prevent withdrawing the saved public revision.
      await page
        .getByLabel('人物', { exact: true })
        .fill('', { timeout: 3000 })
        .catch(async (error) => {
          throw new Error(
            `${error.message}\n${errors.join('\n')}\n${await page.locator('body').innerText()}\n${await page.locator('label').allTextContents()}`,
          );
        });
      page.once('dialog', (dialog) => dialog.accept());
      await page.getByRole('button', { name: '撤回发布', exact: true }).click();
      await expect(page.getByText('已撤回发布。', { exact: true })).toBeVisible();
      assert.equal(posts.length, 2);
      await page.getByLabel('人物', { exact: true }).fill('再次确认人物');
      unknown = true;
      await page.getByRole('button', { name: '确认发布', exact: true }).click();
      await expect(page.getByRole('button', { name: '重试原请求' })).toBeVisible();
      await expect(page.getByLabel('人物', { exact: true })).toBeDisabled();
      await page.getByRole('button', { name: '核对已保存状态' }).click();
      await expect(
        page.getByText('尚未查到本次保存；可以重试原请求，不会重复创建记录。'),
      ).toBeVisible();
      await page.getByRole('button', { name: '重试原请求' }).click();
      await expect(page.getByText('已确认发布。', { exact: true })).toBeVisible();
      assert.deepEqual(posts[2], posts[3]);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= 390), true);
      await page.screenshot({ path: '/tmp/hzense-editorial-mobile.png', fullPage: true });
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.screenshot({ path: '/tmp/hzense-editorial-desktop.png', fullPage: true });
      concurrentWithdraw = true;
      await page.getByRole('button', { name: '保存修改' }).click();
      await expect(page.getByRole('button', { name: '重试原请求' })).toBeEnabled();
      await page.getByRole('button', { name: '重试原请求' }).click();
      await expect(
        page.getByText('原请求已保存；已读取后续修订，请以当前状态为准。'),
      ).toBeVisible();
      await expect(page.getByRole('link', { name: '查看正式信号' })).toHaveCount(0);
      await expect(page.getByRole('button', { name: '确认发布', exact: true })).toBeEnabled();
      data.topicOptions = [{ id: 'new-ai', title: '新领域' }];
      await page.reload();
      await expect(page.getByRole('button', { name: '移除 人工智能' })).toBeVisible();
      await expect(page.getByRole('button', { name: '确认发布', exact: true })).toBeDisabled();
      await page.getByRole('button', { name: '移除 人工智能' }).click();
      await page.getByRole('checkbox', { name: '新领域' }).check();
      await expect(page.getByRole('button', { name: '确认发布', exact: true })).toBeEnabled();
      await page.clock.install();
      hangNext = true;
      await page.getByRole('button', { name: '确认发布', exact: true }).click();
      await expect.poll(() => Boolean(hangingRoute)).toBe(true);
      await page.clock.runFor(31_000);
      await expect(page.getByRole('button', { name: '重试原请求' })).toBeEnabled();
      await expect(page.getByRole('button', { name: '核对已保存状态' })).toBeEnabled();
      await hangingRoute.abort().catch(() => {});
      await page.clock.resume();
      data.configured = false;
      await page.reload();
      await expect(page.getByRole('button', { name: '确认发布', exact: true })).toBeDisabled();
      // New generation carries resource drafts through the same one-click publication.
      const generatedResources = [
        {
          type: 'company',
          name: 'Example, Inc.',
          introduction: '开发云工具的公司。',
          event_role: '发布新工具',
          evidence: [{ fragment_id: 'f1', quote: 'Example, Inc. 发布新工具。' }],
          entity_id: null,
        },
        {
          type: 'person',
          name: 'Alex Example',
          introduction: null,
          event_role: '介绍新工具',
          evidence: [{ fragment_id: 'f2', quote: 'Alex Example 介绍新工具。' }],
          entity_id: null,
        },
        {
          type: 'institution',
          name: '示例研究所',
          introduction: null,
          event_role: null,
          evidence: [{ fragment_id: 'f3', quote: '示例研究所参与测试。' }],
          entity_id: 'institution-existing',
        },
      ];
      data = {
        ...data,
        configured: true,
        resourcePublicationReady: true,
        revision: 0,
        action: null,
        requestId: null,
        publicId: null,
        content: {
          ...data.content,
          organizations: ['Example, Inc.', '示例研究所'],
          persons: ['Alex Example'],
          topics: data.topicOptions,
          sourceUrls: [],
          resources: generatedResources,
        },
        sourceOptions: ['https://example.com/article?id=42', 'https://example.com/person-evidence'],
        resourceSourceOptions: generatedResources.map((resource) => ({
          name: resource.name,
          type: resource.type,
          sourceUrls: [
            resource.type === 'person'
              ? 'https://example.com/person-evidence'
              : 'https://example.com/article?id=42',
          ],
        })),
        resourceOptions: [
          { type: 'company', name: 'Example, Inc.', matches: [], status: 'new' },
          {
            type: 'person',
            name: 'Alex Example',
            matches: [
              { id: 'person-alex-one', type: 'person', name: 'Alex Example' },
              { id: 'person-alex-two', type: 'person', name: 'Alex Example' },
            ],
            status: 'ambiguous',
          },
          {
            type: 'institution',
            name: '示例研究所',
            matches: [{ id: 'institution-existing', type: 'institution', name: '示例研究所' }],
            status: 'reuse',
          },
        ],
      };
      const resourceScenario = structuredClone(data);
      data.resourcePublicationReady = false;
      data.content.sourceUrls = [...data.sourceOptions];
      data.content.resources = data.content.resources.map((resource) => ({
        ...resource,
        entity_id: resource.type === 'person' ? 'person-alex-two' : resource.entity_id,
      }));
      await page.reload();
      await expect(
        page.getByRole('heading', { name: data.content.title, exact: true }),
      ).toBeVisible();
      await expect(page.getByText(/资源发布尚未启用。候选资料可正常核对并保存补充/)).toBeVisible();
      await expect(page.getByText('资料已就绪，等待启用资源发布', { exact: true })).toBeVisible();
      await expect(page.getByLabel('Alex Example 的资源身份')).toHaveValue('person-alex-two');
      await expect(page.getByRole('button', { name: '确认发布', exact: true })).toBeDisabled();
      await expect(page.getByRole('button', { name: '保存补充', exact: true })).toBeEnabled();
      const blockedPosts = posts.length;
      await page.getByRole('button', { name: '保存补充', exact: true }).click();
      await expect(page.getByText('补充信息已保存，尚未发布。', { exact: true })).toBeVisible();
      assert.equal(posts.length, blockedPosts + 1);
      assert.equal(posts.at(-1).action, 'draft');
      assert.equal(posts.at(-1).consent, false);
      // Missing capability evidence is not permission to publish either.
      delete data.resourcePublicationReady;
      await page.reload();
      await expect(page.getByRole('button', { name: '确认发布', exact: true })).toBeDisabled();
      await expect(page.getByRole('button', { name: '保存补充', exact: true })).toBeEnabled();
      data.resourcePublicationReady = true;
      data.missingResourceDetails = [{ type: 'organization', name: '缺失组织' }];
      await page.reload();
      await expect(page.getByText(/候选正文已保留，但关联资源资料尚未齐全/)).toBeVisible();
      await expect(page.getByText(/待补充：.*缺失组织 的组织资源资料/)).toBeVisible();
      await expect(page.getByRole('button', { name: '确认发布', exact: true })).toBeDisabled();
      await expect(page.getByRole('button', { name: '保存补充', exact: true })).toBeEnabled();
      assert.equal(
        posts.length,
        blockedPosts + 1,
        'missing-resource check does not call AI or publish',
      );
      data.missingResourceDetails = [];
      await page.reload();
      await expect(page.getByRole('button', { name: '确认发布', exact: true })).toBeEnabled();
      data = resourceScenario;
      const previousPosts = posts.length;
      await page.reload();
      await expect(page.getByLabel('组织', { exact: true })).toHaveAttribute('readonly', '');
      await expect(page.getByLabel('人物', { exact: true })).toHaveAttribute('readonly', '');
      await expect(page.getByText('发布时新建资源', { exact: true })).toBeVisible();
      await expect(page.getByText('复用资源：示例研究所', { exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: '确认发布', exact: true })).toBeDisabled();
      await page
        .getByRole('checkbox', { name: '公开来源：https://example.com/article?id=42' })
        .check();
      await expect(page.getByRole('button', { name: '确认发布', exact: true })).toBeDisabled();
      await page.getByLabel('Alex Example 的资源身份').selectOption('person-alex-two');
      await expect(page.getByRole('button', { name: '确认发布', exact: true })).toBeDisabled();
      await expect(page.getByText(/待补充：.*Alex Example 的公开来源/)).toBeVisible();
      const personCard = page
        .locator('article')
        .filter({ has: page.getByRole('heading', { name: 'Alex Example · 人物' }) });
      await expect(
        personCard.getByRole('link', { name: 'https://example.com/person-evidence', exact: true }),
      ).toBeVisible();
      await expect(
        personCard.getByRole('link', { name: 'https://example.com/article?id=42', exact: true }),
      ).toHaveCount(0);
      await page
        .getByRole('checkbox', { name: '公开来源：https://example.com/person-evidence' })
        .check();
      await expect(page.getByRole('button', { name: '确认发布', exact: true })).toBeEnabled();
      await expect(personCard.getByText('已选择此资源的公开来源。', { exact: true })).toBeVisible();
      // Even a single name match needs an explicit selection if cleared. The
      // administrator can choose a separate identity instead of forcing a merge.
      await page.getByLabel('示例研究所 的资源身份').selectOption('');
      await expect(page.getByRole('button', { name: '确认发布', exact: true })).toBeDisabled();
      await expect(page.getByText(/待补充：.*示例研究所 的资源身份/)).toBeVisible();
      await page.getByLabel('示例研究所 的资源身份').selectOption('__new__');
      await expect(page.getByText('发布时新建独立身份', { exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: '确认发布', exact: true })).toBeEnabled();
      await page.locator('details').first().locator('summary').click();
      await expect(page.getByText('Example, Inc. 发布新工具。', { exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: '确认发布', exact: true })).toBeEnabled();
      await page.getByRole('button', { name: '确认发布', exact: true }).click();
      await expect(page.getByText('已确认发布。', { exact: true })).toBeVisible();
      assert.equal(posts.length, previousPosts + 1);
      const generatedPost = posts.at(-1);
      assert.equal(generatedPost.action, 'publish');
      assert.equal(generatedPost.consent, true);
      assert.deepEqual(generatedPost.content.organizations, ['Example, Inc.', '示例研究所']);
      assert.deepEqual(
        generatedPost.content.resources,
        generatedResources.map((resource) => ({
          ...resource,
          entity_id:
            resource.type === 'person'
              ? 'person-alex-two'
              : resource.type === 'institution'
                ? '__new__'
                : resource.entity_id,
        })),
      );
      assert.deepEqual(generatedPost.content.sourceUrls, [
        'https://example.com/article?id=42',
        'https://example.com/person-evidence',
      ]);
      data.content = {
        ...data.content,
        persons: [],
        resources: data.content.resources.filter((resource) => resource.type !== 'person'),
      };
      data.resourceOptions = data.resourceOptions.filter((option) => option.type !== 'person');
      await page.reload();
      await expect(page.getByText('原文未提取到可支持的人物', { exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: '保存修改', exact: true })).toBeEnabled();
      await page.setViewportSize({ width: 390, height: 844 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= 390), true);
      data.resourceSourceOptions = [];
      await page.reload();
      await expect(page.getByRole('button', { name: '保存修改', exact: true })).toBeDisabled();
      await expect(
        page.getByText('没有可供公开的对应来源，请补充资料或核对来源状态后重新读取。').first(),
      ).toBeVisible();

      // Automatic publication is truthfully labeled, and title/summary edits
      // operate on the saved public version rather than the AI snapshot.
      data = {
        ...resourceScenario,
        revision: 1,
        action: 'publish',
        publicationBasis: 'automatic_checks',
        publicId: `editorial-${'b'.repeat(32)}`,
        content: {
          ...resourceScenario.content,
          resources: [],
          persons: [],
          sourceUrls: [...resourceScenario.sourceOptions],
        },
        resourceOptions: [],
        resourceSourceOptions: [],
        automaticPublication: { eligible: true, status: 'published', reasons: [] },
      };
      await page.reload();
      await expect(page.getByText('已发布 · 自动检查通过', { exact: true })).toBeVisible();
      await expect(page.getByLabel('标题', { exact: true })).toHaveValue(data.content.title);
      await page.getByLabel('标题', { exact: true }).fill('改'.repeat(81));
      await expect(page.getByRole('button', { name: '保存修改', exact: true })).toBeDisabled();
      await page.getByLabel('标题', { exact: true }).fill('修改后的正式信号');
      await page.getByLabel('摘要', { exact: true }).fill('摘'.repeat(501));
      await expect(page.getByRole('button', { name: '保存修改', exact: true })).toBeDisabled();
      await page.getByLabel('摘要', { exact: true }).fill('更新后的公开摘要。');
      await expect(page.getByRole('button', { name: '保存修改', exact: true })).toBeEnabled();
      await page.getByRole('button', { name: '保存修改', exact: true }).click();
      await expect(page.getByText('修改已保存，正式信号已更新。', { exact: true })).toBeVisible();
      assert.equal(posts.at(-1).content.title, '修改后的正式信号');
      assert.equal(posts.at(-1).content.summary, '更新后的公开摘要。');
      await t.test(
        'publication trims boundary whitespace consistently with displayed text limits',
        async () => {
          const title = '题'.repeat(80);
          const summary = '摘'.repeat(500);
          await page.getByLabel('标题', { exact: true }).fill(`  ${title}  `);
          await page.getByLabel('摘要', { exact: true }).fill(` \n${summary}\n `);
          await expect(page.getByText('80 / 80 字符', { exact: true })).toBeVisible();
          await expect(page.getByText('500 / 500 字符', { exact: true })).toBeVisible();
          await expect(page.getByRole('button', { name: '保存修改', exact: true })).toBeEnabled();
          const previousPosts = posts.length;
          await page.getByRole('button', { name: '保存修改', exact: true }).click();
          await expect(page.getByLabel('标题', { exact: true })).toHaveValue(title);
          await expect(page.getByLabel('摘要', { exact: true })).toHaveValue(summary);
          assert.equal(posts.length, previousPosts + 1);
          assert.equal(posts.at(-1).content.title, title);
          assert.equal(posts.at(-1).content.summary, summary);
        },
      );
      const savedContent = structuredClone(data.content);
      await page.getByLabel('标题', { exact: true }).fill('');
      page.once('dialog', (dialog) => dialog.accept());
      await page.getByRole('button', { name: '撤回发布', exact: true }).click();
      await expect(page.getByText('已撤回 · 不会自动重新发布', { exact: true })).toBeVisible();
      assert.deepEqual(
        posts.at(-1).content,
        savedContent,
        'withdraw uses saved data, not invalid unsaved edits',
      );
      await expect(
        page.getByRole('button', { name: '重新检查本任务并发布（不调用 AI）' }),
      ).toHaveCount(0);

      // Opening/refreshing only reads. A dedicated POST retries publication
      // without creating or running an AI task, then confirms the stored state.
      let automaticPosts = 0;
      let failAutomatic = false;
      await page.route('**/api/admin/signals/auto-publish', async (route) => {
        assert.equal(route.request().method(), 'POST');
        assert.deepEqual(route.request().postDataJSON(), {
          runId: '11111111-1111-4111-8111-111111111111',
        });
        automaticPosts++;
        if (failAutomatic) {
          await route.fulfill({ status: 503, json: { error: 'commit_unknown' } });
          return;
        }
        data = {
          ...data,
          revision: 1,
          action: 'publish',
          publicationBasis: 'automatic_checks',
          publicId: `editorial-${'b'.repeat(32)}`,
          automaticPublication: { eligible: true, status: 'published', reasons: [] },
        };
        await route.fulfill({
          json: {
            state: 'processed',
            candidates: [{ index: 0, status: 'published', reasons: [] }],
          },
        });
      });
      data = {
        ...data,
        revision: 0,
        action: null,
        publicId: null,
        automaticPublication: {
          eligible: true,
          status: 'needs_attention',
          reasons: ['原文发布日期缺失'],
        },
      };
      await page.reload();
      await expect(page.getByText('原文发布日期缺失', { exact: true })).toBeVisible();
      assert.equal(automaticPosts, 0);
      await page.getByRole('button', { name: '重新检查本任务并发布（不调用 AI）' }).click();
      await expect(page.getByText('已核对最新发布状态。', { exact: true })).toBeVisible();
      await expect(page.getByText('已发布 · 自动检查通过', { exact: true })).toBeVisible();
      assert.equal(automaticPosts, 1);

      data = {
        ...data,
        revision: 0,
        action: null,
        publicId: null,
        automaticPublication: { eligible: true, status: 'pending', reasons: [] },
      };
      failAutomatic = true;
      await page.reload();
      await page.getByRole('button', { name: '重新检查本任务并发布（不调用 AI）' }).click();
      await expect(
        page.getByText('重新检查的结果尚未确认。请核对已保存状态；不会再次调用 AI。', {
          exact: true,
        }),
      ).toBeVisible();
      await expect(page.getByRole('button', { name: '确认发布', exact: true })).toBeDisabled();
      await page.getByRole('button', { name: '核对已保存状态' }).click();
      await expect(page.getByRole('button', { name: '确认发布', exact: true }))
        .toBeEnabled()
        .catch(async (error) => {
          throw new Error(`${error.message}\n${await page.locator('body').innerText()}`);
        });
      data.automaticPublication = {
        eligible: false,
        status: 'skipped',
        reasons: ['历史任务不自动发布'],
      };
      await page.reload();
      await expect(page.getByText('历史任务不自动发布', { exact: true })).toBeVisible();
      await expect(
        page.getByRole('button', { name: '重新检查本任务并发布（不调用 AI）' }),
      ).toHaveCount(0);
      assert.equal(automaticPosts, 2);
      await t.test(
        'source date and manually confirmed organization can complete an empty candidate without hidden writes',
        async () => {
          data = {
            configured: true,
            resourcePublicationReady: true,
            materialHash: 'c'.repeat(64),
            revision: 0,
            action: null,
            requestId: null,
            publicId: null,
            warnings: [],
            content: {
              title: '研究机构公开模型评估报告',
              summary: '隔离测试资料，用于验证管理员补充发布日期和组织。',
              eventDate: null,
              dateBasis: 'source_published',
              signalType: 'research',
              organizations: [],
              persons: [],
              resources: [],
              sourceUrls: [],
              topics: [{ id: 'ai', title: '人工智能' }],
            },
            topicOptions: [{ id: 'ai', title: '人工智能' }],
            sourceOptions: [],
            resourceOptions: [],
            resourceSourceOptions: [],
            missingResourceDetails: [{ type: 'organization', name: 'Example University' }],
            publicationDateSuggestion: {
              date: '2026-10-23',
              evidence: [{ fragment_id: 'f1', quote: 'Published on October 23, 2026' }],
            },
          };
          const previousPosts = posts.length;
          await page.reload();
          await expect(page.getByLabel('原文发布日期', { exact: true })).toHaveValue('');
          await expect(
            page.getByText('Published on October 23, 2026', { exact: true }),
          ).toBeVisible();
          await page.getByRole('button', { name: '采用原文发布日期', exact: true }).click();
          await expect(page.getByLabel('原文发布日期', { exact: true })).toHaveValue('2026-10-23');
          await expect(
            page.getByRole('button', { name: '采用原文发布日期', exact: true }),
          ).toHaveCount(0);
          assert.equal(data.content.eventDate, null, 'adopting a suggestion only changes the form');
          assert.equal(posts.length, previousPosts);
          assert.equal(organizationPreviews.length, 0);

          await page.getByLabel('补录组织名称', { exact: true }).fill('Example University');
          await page.getByLabel('补录组织类型', { exact: true }).selectOption('institution');
          failOrganizationPreview = true;
          await page.getByRole('button', { name: '添加组织', exact: true }).click();
          await expect(
            page.getByText('组织匹配失败，输入仍保留。请重试或重新读取。', { exact: true }),
          ).toBeVisible();
          await expect(page.getByLabel('补录组织名称', { exact: true })).toHaveValue(
            'Example University',
          );
          await expect(page.getByLabel('原文发布日期', { exact: true })).toHaveValue('2026-10-23');
          await expect(page.getByRole('button', { name: '重试原请求' })).toHaveCount(0);
          assert.equal(
            posts.length,
            previousPosts,
            'preview failure does not issue a publication request',
          );
          assert.equal(Object.hasOwn(organizationPreviews[0], 'requestId'), false);
          await page.getByRole('button', { name: '添加组织', exact: true }).click();
          await expect(page.getByLabel('组织', { exact: true })).toHaveValue('Example University');
          await expect(page.getByText('管理员补录 · 人工确认', { exact: true })).toBeVisible();
          await expect(page.getByLabel('Example University 的资源身份')).toHaveValue(
            'example-university',
          );
          await expect(page.getByText(/候选正文已保留，但关联资源资料尚未齐全/)).toHaveCount(0);
          await expect(page.locator('summary').filter({ hasText: '查看原文证据' })).toHaveCount(0);
          assert.deepEqual(data.content.resources, [], 'matching does not save a draft');
          assert.deepEqual(organizationPreviews[1], {
            action: 'preview_organization',
            runId: '11111111-1111-4111-8111-111111111111',
            candidateIndex: 0,
            materialHash: data.materialHash,
            organization: { name: 'Example University', type: 'institution' },
          });
          const source = page.getByRole('checkbox', {
            name: '公开来源：https://example.com/article?id=42',
          });
          await expect(source).not.toBeChecked();
          await expect(page.getByRole('button', { name: '确认发布', exact: true })).toBeDisabled();
          await page
            .getByLabel('补录组织名称', { exact: true })
            .fill('  ＥＸＡＭＰＬＥ UNIVERSITY  ');
          await page.getByLabel('补录组织类型', { exact: true }).selectOption('company');
          await page.getByRole('button', { name: '添加组织', exact: true }).click();
          await expect(
            page.getByText('该组织已在关联资源中，请核对现有资料，无需重复添加。', { exact: true }),
          ).toBeVisible();
          assert.equal(
            organizationPreviews.length,
            2,
            'normalized duplicates do not call the preview endpoint',
          );
          await page.getByRole('button', { name: '移除人工组织 Example University' }).click();
          await expect(page.getByLabel('组织', { exact: true })).toHaveValue('');
          await expect(page.getByLabel('Example University 的资源身份')).toHaveCount(0);
          await expect(page.getByText(/待补充：.*Example University 的组织资源资料/)).toBeVisible();
          await page.getByLabel('补录组织名称', { exact: true }).fill('Example University');
          await page.getByLabel('补录组织类型', { exact: true }).selectOption('institution');
          await page.getByRole('button', { name: '添加组织', exact: true }).click();
          await expect(source).not.toBeChecked();
          await source.check();
          await expect(page.getByRole('button', { name: '确认发布', exact: true })).toBeEnabled();
          assert.equal(
            posts.length,
            previousPosts,
            'date and organization completion never autosave',
          );
          await page.getByRole('button', { name: '确认发布', exact: true }).click();
          await expect(page.getByText('已确认发布。', { exact: true })).toBeVisible();
          assert.equal(posts.length, previousPosts + 1);
          assert.equal(posts.at(-1).action, 'publish');
          assert.equal(posts.at(-1).consent, true);
          assert.equal(posts.at(-1).content.eventDate, '2026-10-23');
          assert.deepEqual(posts.at(-1).content.organizations, ['Example University']);
          assert.deepEqual(posts.at(-1).content.resources, [manualPreview.resource]);
          assert.deepEqual(posts.at(-1).content.sourceUrls, manualPreview.sourceUrls);
          await page.reload();
          await expect(page.getByLabel('组织', { exact: true })).toHaveValue('Example University');
          await expect(page.getByText('管理员补录 · 人工确认', { exact: true })).toBeVisible();
          await expect(source).toBeChecked();
          await expect(page.getByLabel('Example University 的资源身份')).toHaveValue(
            'example-university',
          );
          await expect(page.getByLabel('原文发布日期', { exact: true })).toHaveValue('2026-10-23');
          await expect(
            page.getByRole('button', { name: '采用原文发布日期', exact: true }),
          ).toHaveCount(0);
          assert.equal(
            await page.evaluate(() => document.documentElement.scrollWidth <= 390),
            true,
          );

          data.publicationDateSuggestion.date = '2026-10-22';
          await page.reload();
          await expect(page.getByLabel('原文发布日期', { exact: true })).toHaveValue('2026-10-23');
          await expect(
            page.getByRole('button', { name: '采用原文发布日期', exact: true }),
          ).toHaveCount(0);
          unknown = true;
          await page.getByRole('button', { name: '保存修改', exact: true }).click();
          await expect(page.getByRole('button', { name: '重试原请求' })).toBeVisible();
          await expect(page.getByLabel('补录组织名称', { exact: true })).toBeDisabled();
          await expect(page.getByLabel('补录组织类型', { exact: true })).toBeDisabled();
          await expect(
            page.getByRole('button', { name: '移除人工组织 Example University' }),
          ).toBeDisabled();
          await page.getByRole('button', { name: '重试原请求' }).click();
          await expect(
            page.getByText('修改已保存，正式信号已更新。', { exact: true }),
          ).toBeVisible();
          assert.deepEqual(posts.at(-1), posts.at(-2));
        },
      );
      await t.test(
        'candidate editor gates paid verification on the server decision and uses only the saved identity',
        async () => {
          const before = data;
          const previousPosts = posts.length;
          const verify = await mockVerification(page);
          data = {
            ...data,
            revision: 0,
            action: null,
            requestId: null,
            publicId: null,
            warnings: [],
            content: { ...data.content, title: '已保存的候选' },
            automaticPublication: {
              eligible: true,
              status: 'needs_attention',
              reasons: ['待补充：人物'],
            },
          };
          const section = page.getByRole('region', { name: '自动发布状态' });
          for (const flag of [undefined, false, 'false']) {
            data.automaticPublication.canVerify = flag;
            await page.reload();
            await expect(section.getByText('待补充：人物', { exact: true })).toBeVisible();
            await expect(paidButton(section)).toHaveCount(0);
          }
          data.automaticPublication.canVerify = true;
          await page.reload();
          await page.getByLabel('标题', { exact: true }).fill('尚未保存的编辑');
          await verify(
            section,
            '已保存的候选',
            '11111111-1111-4111-8111-111111111111',
            0,
            { json: { status: 'queued' } },
            /原文核查通过，已提交 AI 补全/,
          );
          await expect(page.getByLabel('标题', { exact: true })).toHaveValue('尚未保存的编辑');
          assert.equal(posts.length, previousPosts);
          data = before;
        },
      );
      await t.test(
        'shows only this unchanged candidate’s write refusal after a pending reread',
        async () => {
          const before = data;
          const pending = {
            ...data,
            action: null,
            revision: 0,
            requestId: null,
            publicId: null,
            sourceOptions: ['https://example.com/news'],
            automaticPublication: { eligible: true, status: 'pending', reasons: [] },
          };
          data = pending;
          const reject = async (route) =>
            route.fulfill({
              json: {
                state: 'processed',
                candidates: [
                  {
                    index: 1,
                    status: 'needs_attention',
                    writeRejected: true,
                    reasons: ['另一条候选的提示'],
                  },
                  {
                    index: 0,
                    status: 'needs_attention',
                    writeRejected: true,
                    reasons: ['阻止重复自动发布', '需人工核对'],
                  },
                ],
              },
            });
          await page.route('**/api/admin/signals/auto-publish', reject);
          await page.reload();
          const section = page.getByRole('region', { name: '自动发布状态' });
          const retry = section.getByRole('button', { name: '重新检查本任务并发布（不调用 AI）' });
          await retry.click();
          await expect(section.getByText('阻止重复自动发布')).toBeVisible();
          await expect(section.getByText('需人工核对')).toBeVisible();
          await expect(section.getByText('另一条候选的提示')).toHaveCount(0);
          data = { ...pending, sourceOptions: ['https://example.com/changed'] };
          await retry.click();
          await expect(section.getByText('等待执行自动发布检查。')).toBeVisible();
          await expect(section.getByText('阻止重复自动发布')).toHaveCount(0);
          data = {
            ...data,
            action: 'withdraw',
            revision: 2,
            automaticPublication: { eligible: true, status: 'skipped', reasons: ['已有撤回记录'] },
          };
          await retry.click();
          await expect(section.getByText('已有撤回记录')).toBeVisible();
          await expect(section.getByText('需人工核对')).toHaveCount(0);
          await page.unroute('**/api/admin/signals/auto-publish', reject);
          data = before;
        },
      );
      await t.test(
        'collection date refusal explains the old date and keeps the candidate on recheck',
        async () => {
          data = {
            ...data,
            revision: 0,
            action: null,
            requestId: null,
            publicId: null,
            warnings: [],
            content: { ...data.content, eventDate: '2026-10-16', dateBasis: 'source_published' },
          };
          const policy = {
            mode: 'automatic',
            policy: 'auto-publication-v1',
            sourceUrls: ['https://example.com/article?id=42'],
            collection: {
              runId: '11111111-1111-4111-8111-111111111111',
              windowStart: '2026-10-24T00:00:37.200Z',
              windowEnd: '2026-10-26T00:00:37.200Z',
              sourceUrl: 'https://example.com/article?id=42',
              discoveredPublishedAt: '2026-10-24',
            },
          };
          data.automaticPublication = automaticPublicationPreview(data, policy, true).state;
          assert.equal(data.automaticPublication.status, 'needs_attention');
          let rechecks = 0;
          await page.route('**/api/admin/signals/auto-publish', async (route) => {
            assert.deepEqual(route.request().postDataJSON(), { runId: policy.collection.runId });
            rechecks++;
            await route.fulfill({
              json: {
                state: 'processed',
                candidates: [
                  {
                    index: 0,
                    status: 'needs_attention',
                    reasons: data.automaticPublication.reasons,
                  },
                ],
              },
            });
          });
          const previousPosts = posts.length;
          await page.reload();
          const section = page.getByRole('region', { name: '自动发布状态' });
          await expect(
            section.getByText(/原文发布日期 2026-10-16 不在本次采集范围 2026-10-24 至 2026-10-26/),
          ).toBeVisible();
          await expect(page.getByLabel('原文发布日期', { exact: true })).toHaveValue('2026-10-16');
          await section.getByRole('button', { name: '重新检查本任务并发布（不调用 AI）' }).click();
          await expect(section.getByText(/保留为候选，不自动发布/)).toBeVisible();
          assert.equal(rechecks, 1);
          assert.equal(posts.length, previousPosts, 'recheck does not issue a manual publication');
          assert.equal(data.content.eventDate, '2026-10-16');
          assert.equal(data.action, null);
        },
      );
      await t.test(
        'shows the preferred identity type, permits correction and keeps date suggestions opt-in',
        async () => {
          const before = posts.length;
          const matches = ['company', 'institution'].map((type) => ({
            id: `${type}-nasa`,
            name: 'NASA',
            type,
          }));
          data = {
            ...data,
            action: null,
            revision: 0,
            content: {
              ...data.content,
              dateBasis: 'source_published',
              eventDate: '2026-10-16',
              organizations: ['NASA'],
              persons: [],
            },
          };
          data.content.resources = [
            {
              type: 'company',
              name: 'NASA',
              introduction: null,
              event_role: null,
              entity_id: 'institution-nasa',
              evidence: [{ fragment_id: 'fragment-1', quote: 'NASA launched a mission.' }],
            },
          ];
          data.resourceOptions = [
            {
              name: 'NASA',
              type: 'company',
              status: 'reuse',
              matches,
              preferredId: 'institution-nasa',
            },
          ];
          data.resourceSourceOptions = [
            { name: 'NASA', type: 'company', sourceUrls: data.content.sourceUrls },
          ];
          data.publicationDateSuggestion = {
            date: '2026-10-22',
            evidence: [{ fragment_id: 'fragment-2', quote: 'datePublished: 2026-10-22' }],
          };
          await page.reload();
          await expect(page.getByRole('heading', { name: 'NASA · 机构' })).toBeVisible();
          const select = page.getByLabel('NASA 的资源身份');
          await expect(select).toHaveValue('institution-nasa');
          await select.selectOption('company-nasa');
          await expect(page.getByRole('heading', { name: 'NASA · 公司' })).toBeVisible();
          await expect(page.getByLabel('原文发布日期', { exact: true })).toHaveValue('2026-10-16');
          await page.getByRole('button', { name: '采用原文发布日期', exact: true }).click();
          await expect(page.getByLabel('原文发布日期', { exact: true })).toHaveValue('2026-10-22');
          assert.equal(posts.length, before);
        },
      );
      assert.deepEqual(errors, []);
    } finally {
      await browser?.close();
      await new Promise((resolve) => server.close(resolve));
    }
  },
);

test(
  'publication recheck invalidates stale confirmations and submits only the displayed non-draft candidates',
  { skip: process.env.HZENSE_CANDIDATE_REVIEW_BROWSER_TEST !== '1' },
  async (t) => {
    const runId = '11111111-1111-4111-8111-111111111111';
    const oldRun = '22222222-2222-4222-8222-222222222222';
    const server = await serveFixture(`
      import {createRoot} from 'react-dom/client';
      import {useState} from 'react';
      import {PublicationRecheck} from './components/publication-recheck';
      function Parent() {
        const [page, setPage] = useState(1);
        const [changed, setChanged] = useState(false);
        const runId = page === 1 ? '${oldRun}' : '${runId}';
        const candidates = [
          {runId, index: changed ? 3 : 1, title: '当前候选', status: 'unpublished'},
          {runId, index: 2, title: '我的草稿', status: 'draft'},
          {runId, index: 4, title: '另一候选', status: 'unpublished'},
        ];
        return <>
          <button onClick={()=>setPage(2)}>下一页</button>
          <button onClick={()=>setChanged(true)}>更新本页</button>
          <PublicationRecheck key={page} candidates={candidates}/>
        </>;
      }
      createRoot(document.getElementById('root')).render(<Parent/>);
    `);
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    const posts = [];
    await page.route('**/api/admin/signals/auto-publish', async (route) => {
      posts.push({ method: route.request().method(), body: route.request().postDataJSON() });
      await route.fulfill({
        json: {
          state: 'processed',
          candidates: [
            { index: 3, status: 'published', reasons: [] },
            { index: 4, status: 'needs_attention', reasons: ['同名信号曾经发布'] },
          ],
        },
      });
    });
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    const button = (name) => page.getByRole('button', { name, exact: true });
    const prepare = button('复检并发布本页合格信号（2）');
    const confirm = button('确认复检并发布');
    for (const change of ['取消', '下一页', '更新本页']) {
      await prepare.click();
      await expect(confirm).toBeVisible();
      await button(change).click();
      await expect(confirm).toHaveCount(0);
    }
    await prepare.click();
    await expect(confirm).toBeVisible();
    assert.deepEqual(posts, []);
    await confirm.click();
    await expect(page.getByRole('status')).toContainText(
      '复检结束，已发布 1 条，待处理 1 条，结果待核对 0 条',
    );
    await expect(page.locator('body')).toHaveAttribute('data-refreshed', 'true');
    assert.deepEqual(posts, [{ method: 'POST', body: { runId, indexes: [3, 4] } }]);
    await page.getByText('查看本次逐条结果').click();
    await expect(page.getByRole('listitem')).toHaveText([
      '当前候选 · 已发布',
      '另一候选 · 同名信号曾经发布',
    ]);
  },
);

test(
  'free recheck never spends and only offers verification on a flagged held candidate',
  { skip: process.env.HZENSE_CANDIDATE_REVIEW_BROWSER_TEST !== '1' },
  async (t) => {
    const runId = '22222222-2222-4222-8222-222222222222';
    const server = await serveFixture(`
    import {createRoot} from 'react-dom/client';
    import {PublicationRecheck} from './components/publication-recheck';
    const rows=[0,1,2,4].map(index=>({runId:'${runId}',index,title:'候选第'+index+'项',status:'unpublished'}));
    createRoot(document.getElementById('root')).render(<PublicationRecheck candidates={rows}/>);
  `);
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const browser = await chromium.launch();
    t.after(() => browser.close());
    for (const [response, expected] of [
      [{ json: { status: 'date_conflict' } }, /原文发布日期有冲突，需人工核对。未调用 AI/],
      [{ status: 403, json: { error: 'private_reason' } }, /提交结果未确认，请先查看原任务/],
    ]) {
      const page = await browser.newPage();
      const verify = await mockVerification(page);
      const free = [];
      await page.route('**/api/admin/signals/auto-publish', async (route) => {
        free.push(route.request().postDataJSON());
        await route.fulfill({
          json: {
            state: 'processed',
            candidates: [
              { index: 0, status: 'needs_attention', reasons: ['需人工确认'], canVerify: false },
              { index: 1, status: 'needs_attention', reasons: ['异常标志'], canVerify: 'false' },
              { index: 2, status: 'needs_attention', reasons: ['缺少组织'], canVerify: true },
              { index: 4, status: 'published', reasons: [] },
            ],
          },
        });
      });
      await page.goto(`http://127.0.0.1:${server.address().port}`);
      await expect(paidButton(page)).toHaveCount(0);
      await page.getByRole('button', { name: '复检并发布本页合格信号（4）' }).click();
      await page.getByRole('button', { name: '确认复检并发布' }).click();
      await page.getByText('查看本次逐条结果').click();
      await expect(paidButton(page)).toHaveCount(1);
      const row = page.getByRole('listitem').filter({ hasText: '候选第2项' });
      await verify(row, '候选第2项', runId, 2, response, expected);
      await expect(page.getByText('private_reason')).toHaveCount(0);
      assert.deepEqual(free, [{ runId, indexes: [0, 1, 2, 4] }]);
      await page.close();
    }
  },
);
