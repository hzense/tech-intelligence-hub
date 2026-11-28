import test from 'node:test';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import { build } from 'esbuild';
import { expect, chromium } from '@playwright/test';

test(
  'source directory separates cited sources from the uncited registry on desktop and mobile',
  {
    skip: process.env.HZENSE_SOURCE_DIRECTORY_BROWSER_TEST !== '1',
  },
  async (t) => {
    const { outputFiles } = await build({
      stdin: {
        contents: `
        import { createRoot } from 'react-dom/client';
        import { AdminSourceDirectory } from './components/admin-source-directory';
        import { buildSourceDirectory } from './lib/source-directory';
        const registry = [
          { id: 'research', name: '研究实验室', type: 'research_lab', active: true, allowed_hosts: ['research.org'] },
          { id: 'weekly', name: '每周通讯', type: 'newsletter', active: false, allowed_hosts: ['bulletin.weekly.net', 'partners.research.org'] },
        ];
        const signals = [
          { id: 'signal-one', title: '实验进展', date: '2026-11-18', topicIds: ['topic-language-models'], sources: [{ url: 'https://lab.research.org/post/1' }] },
          { id: 'signal-two', title: '论文发表', date: '2026-11-19', topicIds: ['topic-semiconductors'], sources: [{ url: 'https://news.research.org/post/2' }, { url: 'https://press.com/story' }] },
          { id: 'signal-three', title: '主题待识别的信号', date: '2026-11-20', topicIds: [], sources: [{ url: 'https://research.org/post/3' }] },
        ];
        if (new URLSearchParams(location.search).has('large')) {
          for (let i = 1; i <= 21; i++) {
            const id = 'fixture-' + String(i).padStart(2, '0');
            signals.push({ id, title: id, date: '2026-11-17', topicIds: [], sources: [{ url: 'https://' + id + '.org/article' }] });
          }
        }
        if (new URLSearchParams(location.search).has('identity')) {
          registry.push(
            { id: 'matched', name: 'Bravo', type: 'news_media', active: true, allowed_hosts: ['lab.z-team.net'] },
            { id: 'sibling', name: 'Zulu', type: 'newsletter', active: true, allowed_hosts: ['newsletter.a-cited.org'] },
          );
          signals.push(
            { id: 'matched-signal', title: '研究进展', date: '2026-11-21', topicIds: [], sources: [{ url: 'https://us.lab.z-team.net/a' }] },
            { id: 'sibling-signal', title: '独立专栏', date: '2026-11-21', topicIds: [], sources: [{ url: 'https://other.a-cited.org/b' }] },
          );
        }
        const topics = [
          { id: 'topic-artificial-intelligence', name: '人工智能', parentId: null },
          { id: 'topic-language-models', name: '语言模型', parentId: 'topic-artificial-intelligence' },
          { id: 'topic-semiconductors', name: '半导体', parentId: null },
          { id: 'topic-robotics', name: '机器人', parentId: null },
        ];
        createRoot(document.getElementById('root')).render(<AdminSourceDirectory directory={buildSourceDirectory(registry, signals, topics)}/>);
      `,
        resolveDir: fileURLToPath(new URL('..', import.meta.url)),
        loader: 'tsx',
      },
      outfile: 'directory.js',
      platform: 'browser',
      format: 'esm',
      jsx: 'automatic',
      bundle: true,
      write: false,
      define: { 'process.env': '{}', 'process.env.NODE_ENV': '"production"' },
    });
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.route('http://127.0.0.1/**', (route) => {
      const filename = new URL(route.request().url()).pathname.slice(1);
      const file = outputFiles.find((entry) => entry.path.endsWith('/' + filename));
      if (file)
        return route.fulfill({
          body: file.text,
          contentType: filename.endsWith('.js') ? 'text/javascript' : 'text/css',
        });
      return route.fulfill({
        contentType: 'text/html',
        body: '<meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/directory.css"><main id="root"></main><script type="module" src="/directory.js"></script>',
      });
    });
    await page.goto('http://127.0.0.1');

    const table = page.getByRole('table', { name: '信源站点' });
    const scopes = page.getByRole('group', { name: '信源范围' });
    const scope = (name) => scopes.getByRole('button', { name, exact: true });
    const fields = page.getByRole('group', { name: '按一级领域查看' });
    const field = (name) => fields.getByRole('button', { name });
    const search = page.getByRole('searchbox', { name: '搜索信源' });
    const registration = page.getByRole('combobox', { name: '登记状态' });
    const reset = page.getByRole('button', { name: '重置筛选与排序' });
    const mobileField = page.getByRole('combobox', { name: '技术领域' });
    const mobileSort = page.getByRole('combobox', { name: '排序方式' });
    const cited = scope('已引用，2 个站点');
    const uncited = scope('已登记未引用，1 个站点');
    const all = scope('全部站点，3 个站点');
    const details = (domain, expanded = false) =>
      page.getByRole('button', {
        name: `${expanded ? '收起' : '查看'} ${domain} 的详情`,
        exact: true,
      });

    async function expectSites(domains) {
      const rows = table.getByRole('rowheader');
      await expect(rows).toHaveCount(domains.length);
      for (const [index, domain] of domains.entries()) {
        await expect(rows.nth(index)).toContainText(domain);
      }
    }

    await t.test(
      'desktop starts with cited sites and expands the selected source evidence',
      async () => {
        await expect(cited).toHaveAttribute('aria-pressed', 'true');
        await expect(uncited).toBeVisible();
        await expect(all).toBeVisible();
        await expectSites(['research.org', 'press.com']);
        await expect(table.getByRole('columnheader')).toHaveCount(5);
        for (const name of ['信源', '关联信号数', '不同原文数', '最近信号日期']) {
          await expect(table.getByRole('button', { name, exact: true })).toBeVisible();
        }
        await expect(mobileField).toBeHidden();
        await expect(mobileSort).toBeHidden();
        await details('research.org').press('Enter');
        const references = table.getByRole('list', { name: 'research.org 的引用明细' });
        await expect(references.getByRole('link', { name: '实验进展' })).toHaveAttribute(
          'href',
          '/signals/signal-one',
        );
        const original = references.getByRole('link', { name: /lab\.research\.org\/post\/1/ });
        await expect(original).toHaveAttribute('target', '_blank');
        await expect(original).toHaveAttribute('rel', 'noopener noreferrer');
        await details('research.org', true).click();
        await expect(references).toBeHidden();
        await search.fill('partners.research.org');
        await expectSites(['research.org']);
        await search.fill('lab.research.org 研究实验室');
        await expectSites(['research.org']);
        await search.fill('bulletin.weekly.net');
        await expectSites([]);
        await reset.click();
      },
    );

    await t.test(
      'desktop combines domain, status and search and preserves sort across ranges',
      async () => {
        await page.reload();
        await field('人工智能，1 个站点').click();
        await expectSites(['research.org']);
        const research = table.getByRole('row').filter({ has: details('research.org') });
        await expect(research.getByRole('cell').nth(1)).toHaveText('1');
        await expect(research.getByRole('cell').nth(2)).toHaveText('1');
        await expect(research.getByRole('cell').last()).toHaveText('2026-11-18');
        await details('research.org').click();
        const references = table.getByRole('list', { name: 'research.org 的引用明细' });
        await expect(references.getByRole('link', { name: '实验进展' })).toBeVisible();
        await expect(references.getByRole('link', { name: '论文发表' })).toHaveCount(0);
        await details('research.org', true).click();

        await registration.selectOption('unregistered');
        await expectSites([]);
        await field('半导体，2 个站点').click();
        await expectSites(['press.com']);
        await search.fill('press.com');
        await table.getByRole('button', { name: '关联信号数', exact: true }).click();
        await all.click();
        await expect(all).toHaveAttribute('aria-pressed', 'true');
        await expect(field(/^全部领域/)).toHaveAttribute('aria-pressed', 'true');
        await expect(registration).toHaveValue('all');
        await expect(search).toHaveValue('press.com');
        await expectSites(['press.com']);
        await search.fill('');
        await expectSites(['weekly.net', 'press.com', 'research.org']);

        await field('待归类，1 个站点').click();
        await expectSites(['research.org']);
        await reset.click();
        await expect(all).toHaveAttribute('aria-pressed', 'true');
        await expect(field(/^全部领域/)).toHaveAttribute('aria-pressed', 'true');
        await expectSites(['research.org', 'press.com', 'weekly.net']);
      },
    );

    await t.test(
      'uncited registry exposes registration detail without irrelevant filters and counts',
      async () => {
        await page.reload();
        await all.click();
        await search.fill('bulletin.weekly.net');
        await uncited.click();
        await expect(search).toHaveValue('bulletin.weekly.net');
        await expectSites(['weekly.net']);
        await expect(registration).toBeHidden();
        await expect(fields).toBeHidden();
        await expect(table.getByRole('columnheader')).toHaveCount(3);
        await expect(table.getByRole('columnheader', { name: '登记主机' })).toBeVisible();
        await expect(table.getByRole('columnheader', { name: '信源类型' })).toBeVisible();
        await expect(table.getByRole('columnheader', { name: '关联信号数' })).toBeHidden();
        await details('每周通讯（weekly.net）').click();
        await expect(details('每周通讯（weekly.net）', true)).toHaveAttribute(
          'aria-expanded',
          'true',
        );
        await details('每周通讯（weekly.net）', true).click();
        await reset.click();
        await expect(uncited).toHaveAttribute('aria-pressed', 'true');
        await expect(search).toHaveValue('');
        await expectSites(['weekly.net']);
      },
    );

    await t.test(
      'mobile uses compact domain and sort selectors and keeps all ranges reachable',
      async () => {
        await page.setViewportSize({ width: 390, height: 844 });
        await page.reload();
        await expect(cited).toHaveAttribute('aria-pressed', 'true');
        await expect(mobileField).toBeVisible();
        await expect(mobileSort).toBeVisible();
        await expect(field('人工智能，1 个站点')).toBeHidden();
        await mobileField.selectOption('topic-artificial-intelligence');
        await expect(details('research.org')).toBeVisible();
        await expect(details('press.com')).toBeHidden();
        await mobileField.selectOption('all');
        await mobileSort.selectOption('signals-asc');
        const shownDetails = page.getByRole('button', { name: /^查看 .+ 的详情$/ });
        await expect(shownDetails.first()).toHaveAccessibleName('查看 press.com 的详情');
        await expect(shownDetails.last()).toHaveAccessibleName('查看 research.org 的详情');
        await uncited.click();
        await expect(mobileField).toBeHidden();
        await expect(registration).toBeHidden();
        await expect(details('每周通讯（weekly.net）')).toBeVisible();
        await mobileSort.selectOption('domain-asc');
        await all.click();
        await expect(mobileField).toHaveValue('all');
        await expect(mobileSort).toHaveValue('domain-asc');
        await expect(shownDetails).toHaveCount(3);
      },
    );

    await t.test(
      'site names, keyboard controls and sorting distinguish registration from a sibling host citation',
      async () => {
        await page.setViewportSize({ width: 1280, height: 900 });
        await page.goto('http://127.0.0.1/?identity');
        await table.getByRole('button', { name: '信源', exact: true }).click();
        await expectSites(['a-cited.org', 'z-team.net', 'press.com', 'research.org']);
        await expect(details('a-cited.org')).toContainText('登记名称：Zulu');
        await expect(details('Bravo（z-team.net）')).toContainText('Bravo');
        await details('Bravo（z-team.net）').press('Enter');
        await expect(details('Bravo（z-team.net）', true)).toHaveAttribute('aria-expanded', 'true');
      },
    );

    await t.test('pagination exposes every matching site and search spans pages', async () => {
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.goto('http://127.0.0.1/?large');
      const pager = page.getByRole('navigation', { name: '信源列表分页' });
      const rows = table.getByRole('rowheader');
      await expect(rows).toHaveCount(20);
      await expect(pager.getByRole('button', { name: '上一页' })).toBeDisabled();
      await pager.getByRole('button', { name: '下一页' }).click();
      await expect(rows).toHaveCount(3);
      await expect(details('fixture-21.org')).toBeVisible();
      await expect(pager.getByRole('button', { name: '下一页' })).toBeDisabled();
      await search.fill('fixture-01.org');
      await expectSites(['fixture-01.org']);
      await expect(pager).toBeHidden();
      await reset.click();
      await expect(rows).toHaveCount(20);
      await expect(pager.getByRole('button', { name: '上一页' })).toBeDisabled();
    });
  },
);
