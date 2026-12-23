import { expect, test, type Locator, type Page } from '@playwright/test';

test('Radar treemap renders with canonical metadata and opens details on demand', async ({
  page,
}) => {
  await page.goto('/');
  await expect(page).toHaveTitle('技术雷达');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('技术雷达');
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute('href', 'https://hzense.com');
  const treemap = page.getByRole('group', { name: '技术热度地图' });
  const detail = page.getByRole('dialog', { name: '热点详情' });
  await expect(page.getByRole('group', { name: '雷达视图' }).getByRole('button')).toHaveCount(3);
  await expect(detail).toHaveCount(0);
  await expect(page.locator('footer.site-footer')).toHaveCount(0);
  await expect(page.getByRole('heading', { level: 2, name: '最近发生的信号' })).toHaveCount(0);
  await expect(treemap).toHaveAttribute('data-layout-ready', 'true');
  const tiles = treemap.locator('button[data-hotspot-id]');
  await expect(tiles.first()).toBeVisible();
  const labels = await tiles.evaluateAll((nodes) =>
    nodes.map((node) => node.getAttribute('aria-label')),
  );
  expect(labels.every((label) => / [1-9]\d* 个事件/.test(label ?? ''))).toBe(true);
  const tile = tiles.first();
  const name = (await tile.getAttribute('aria-label'))!.split('，')[0];
  await tile.click();
  await expect(detail).toBeVisible();
  await expect(detail.getByRole('heading', { level: 2 })).toHaveText(name!);
  await expect(detail.getByRole('heading', { name: '技术趋势研判', exact: true })).toBeVisible();
  await expect(detail.getByRole('heading', { name: '相关组织', exact: true })).toBeVisible();
  await expect(detail.getByRole('heading', { name: '代表人物', exact: true })).toBeVisible();
  await detail.getByRole('button', { name: /^查看相关信号/ }).click();
  await expect(detail.locator('#radar-signal-list a[href^="/signals/"]').first()).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(detail).toHaveCount(0);
  await expect(tile).toBeFocused();
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    .toBe(true);
  if ((page.viewportSize()?.width ?? 0) > 700) {
    await expect(
      page
        .getByRole('navigation', { name: '主导航' })
        .getByRole('link', { name: '雷达', exact: true }),
    ).toHaveAttribute('href', '/');
    await expect(
      page.getByRole('link', { name: '前往 HZense GitHub 代码仓库（在新窗口打开）' }),
    ).toHaveAttribute('href', 'https://github.com/hzense/tech-intelligence-hub');
  }
});

test('metadata routes and custom 404 are available', async ({ page, request }) => {
  const sitemapResponse = await request.get('/sitemap.xml');
  expect(sitemapResponse.ok()).toBeTruthy();
  const sitemap = await sitemapResponse.text();
  expect(sitemap).toContain('https://hzense.com/signals');
  expect(sitemap).not.toContain('https://hzense.com/daily');
  expect(sitemap).not.toContain('https://hzense.com/weekly');
  for (const retiredPath of ['/daily', '/daily/2026-09-12', '/weekly', '/weekly/2024-W25']) {
    expect((await request.get(retiredPath)).status()).toBe(404);
  }

  const robotsResponse = await request.get('/robots.txt');
  expect(robotsResponse.ok()).toBeTruthy();
  const robots = await robotsResponse.text();
  expect(robots).toContain('Sitemap: https://hzense.com/sitemap.xml');
  expect(robots).toContain('User-Agent: GoogleOther\nUser-Agent: SemrushBot\nDisallow: /\n');
  expect(robots).toContain(
    'User-Agent: *\nAllow: /\nDisallow: /admin\nDisallow: /api/admin\nDisallow: /api/auth\n',
  );
  expect(robots).not.toContain('User-Agent: Googlebot');

  const response = await page.goto('/this-route-does-not-exist');
  expect(response?.status()).toBe(404);
  await expect(page.getByRole('heading', { level: 1 })).toContainText('这个页面还没有形成情报');
});

test('baseline security headers are returned', async ({ request }) => {
  const response = await request.get('/');
  expect(response.headers()['x-content-type-options']).toBe('nosniff');
  expect(response.headers()['x-frame-options']).toBe('DENY');
  expect(response.headers()['referrer-policy']).toBe('strict-origin-when-cross-origin');
  expect(response.headers()['permissions-policy']).toContain('camera=()');
});

test('only static branding is reusable while live content must be rechecked', async ({
  request,
}) => {
  for (const asset of ['/hzense-logo.png', '/og.png']) {
    const response = await request.head(asset);
    expect(response.ok()).toBeTruthy();
    expect(response.headers()['cache-control']).toBe('public, max-age=3600, must-revalidate');
    expect(response.headers()['vercel-cdn-cache-control']).toBe(
      'public, max-age=3600, must-revalidate',
    );
  }
  const signals = await request.get('/signals');
  expect(signals.ok()).toBeTruthy();
  expect(signals.headers()['cache-control']).toContain('no-store');
});

test('legacy Insights index redirects to Topic insights', async ({ page }) => {
  await page.goto('/insights');
  await expect(page).toHaveURL(/\/topics$/);
  await expect(page).toHaveTitle('专题洞察 · HZense');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('专题洞察');
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
    'href',
    'https://hzense.com/topics',
  );
});

test('Topics list and detail routes connect related intelligence', async ({ page, request }) => {
  await page.goto('/topics');
  await expect(page).toHaveTitle('专题洞察 · HZense');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('专题洞察');
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
    'href',
    'https://hzense.com/topics',
  );
  await expect(page.getByRole('heading', { level: 2, name: '洞察报告' })).toBeVisible();
  await expect(page.getByRole('heading', { level: 2, name: '跟踪专题' })).toBeVisible();

  const detailHref = await page
    .locator('section[aria-labelledby="tracking-heading"] a[href^="/topics/"]')
    .first()
    .getAttribute('href');
  expect(detailHref).toMatch(/^\/topics\/[^/]+$/);

  const sitemapResponse = await request.get('/sitemap.xml');
  expect(await sitemapResponse.text()).toContain(`https://hzense.com${detailHref}`);

  await page.goto(detailHref as string);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await expect(page.getByRole('heading', { level: 2, name: '专题报告' })).toBeVisible();
  await expect(page.getByRole('heading', { level: 2, name: '关联信号' })).toBeVisible();
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
    'href',
    `https://hzense.com${detailHref}`,
  );
});

test('Signals show one chronological card stream with reachable detail pages', async ({
  page,
  request,
}) => {
  const speculativeRequests: string[] = [];
  page.on('request', (req) => {
    if (req.headers()['next-router-prefetch']) speculativeRequests.push(req.url());
  });
  await page.goto('/signals');
  await expect(page).toHaveTitle('信号 · HZense');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('每一个变化，都有迹可循。');
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
    'href',
    'https://hzense.com/signals',
  );
  await expect(page.getByRole('heading', { level: 2, name: '全部信号' })).toBeVisible();
  await expect(page.getByRole('navigation', { name: '信号范围' })).toHaveCount(0);
  await expect(page.locator('main form')).toHaveCount(0);
  const signalCards = page.locator('section[aria-label="信号列表"] article');
  expect(await signalCards.count()).toBeGreaterThan(0);
  const dates = await signalCards
    .locator('time')
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('datetime') ?? ''));
  expect(dates.map(Date.parse)).toEqual(dates.map(Date.parse).sort((left, right) => right - left));
  const detailHref = await page
    .locator('section[aria-label="信号列表"] article h3 a[href^="/signals/"]')
    .first()
    .getAttribute('href');
  expect(detailHref).toMatch(/^\/signals\/[^/]+$/);
  expect(await signalCards.count()).toBeLessThanOrEqual(24);
  const nextSignals = page
    .getByRole('navigation', { name: '信号翻页' })
    .getByRole('link', { name: /下一页/ });
  if (await nextSignals.count()) {
    await nextSignals.click();
    await expect(page).toHaveURL(/\/signals\?cursor=/);
    await expect(signalCards.first()).toBeVisible();
    await expect(signalCards.locator(`a[href="${detailHref}"]`)).toHaveCount(0);
    await page.getByRole('link', { name: '返回最新信号' }).click();
    await expect(signalCards.first().locator('h3 a')).toHaveAttribute('href', detailHref!);
  }
  const sitemapResponse = await request.get('/sitemap.xml');
  expect(await sitemapResponse.text()).toContain('https://hzense.com' + detailHref);
  await page.goto(detailHref as string);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await expect(page.locator('article.signal-detail-body')).toBeVisible();
  await expect(page.locator('aside.signal-context-panel')).toBeVisible();
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
    'href',
    'https://hzense.com' + detailHref,
  );
  expect(speculativeRequests).toEqual([]);
});

async function disableWebGL(page: Page) {
  await page.addInitScript(() => {
    HTMLCanvasElement.prototype.getContext = new Proxy(HTMLCanvasElement.prototype.getContext, {
      apply(getContext, canvas, args) {
        if (['webgl2', 'webgl', 'experimental-webgl'].includes(args[0])) return null;
        return Reflect.apply(getContext, canvas, args);
      },
    });
  });
}

test('Resource graph links organizations and people to their indexed profiles', async ({
  page,
  request,
}) => {
  await page.goto('/resources');
  await expect(page).toHaveTitle('科技星图 · HZense');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('科技星图');
  const canonical = page.locator('link[rel="canonical"]');
  await expect(canonical).toHaveAttribute('href', 'https://hzense.com/resources');
  const focus = page.getByRole('combobox', { name: '聚焦节点' });
  await expect(focus).toBeVisible();

  const sitemap = await (await request.get('/sitemap.xml')).text();
  const profile = page.getByRole('link', { name: '查看资源档案' });
  for (const [label, path, anchor] of [
    ['组织', '/resources/', '#organizations'],
    ['人物', '/persons/', '#people'],
  ] as const) {
    await page.getByRole('button', { name: label, exact: true }).click();
    await expect(profile).toHaveAttribute('href', new RegExp('^' + path + '[^/]+$'));
    const href = (await profile.getAttribute('href'))!;
    expect(sitemap).toContain(`<loc>https://hzense.com${href}</loc>`);
    await profile.click();
    await expect(canonical).toHaveAttribute('href', 'https://hzense.com' + href);
    await expect(page.getByRole('heading', { name: '技术发展趋势观察' })).toBeVisible();
    await expect(page.getByRole('heading', { name: /关联信号/ })).toBeVisible();
    await expect(page.getByRole('heading', { name: /关联洞察/ })).toBeVisible();
    await page.locator(`main a[href="/resources${anchor}"]`).click();
    await expect(page).toHaveURL(new RegExp('/resources' + anchor + '$'));
    await expect(profile).toHaveAttribute('href', href);
  }

  await page.goto('/persons');
  await expect(page).toHaveURL(/\/resources#people$/);
  await expect(profile).toHaveAttribute('href', /^\/persons\/[^/]+$/);
});

function graphLabelPositions(diagram: Locator) {
  return diagram
    .locator('button[data-resource-node]')
    .evaluateAll((labels) => labels.map((label) => label.style.transform));
}

function pageBackground(page: Page) {
  return page.evaluate(() => getComputedStyle(document.body).backgroundColor);
}

test('Resource graph follows the page theme on the same 3D canvas', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await page.goto('/resources');
  const figure = page.getByRole('figure', { name: '全局资源关系图' });
  await expect(figure).toHaveAttribute('data-renderer', '3d');
  const canvas = (await figure.locator('canvas').elementHandle())!;
  const toggle = page.getByRole('button', { name: '切换亮色或暗色主题' });
  const clearColor = () =>
    canvas.evaluate((node) => {
      const gl = (node as HTMLCanvasElement).getContext('webgl2')!;
      const rgba = gl.getParameter(gl.COLOR_CLEAR_VALUE) as Float32Array;
      const rgb = Array.from(rgba.slice(0, 3), (channel) => Math.round(channel * 255));
      return `rgb(${rgb.join(', ')})`;
    });
  const expectTheme = async (theme: string, previous?: string) => {
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    if (previous) await expect(page.locator('body')).not.toHaveCSS('background-color', previous);
    const background = await pageBackground(page);
    await expect(figure).toHaveCSS('background-color', background);
    await expect.poll(clearColor).toBe(background);
    return background;
  };
  const light = await expectTheme('light');
  await toggle.click();
  const dark = await expectTheme('dark', light);
  await toggle.click();
  expect(await expectTheme('light', dark)).toBe(light);
});

// Observe the time sent to the shader independently of camera motion and frame rate.
function observeSignalClock(page: Page) {
  return page.addInitScript(() => {
    if (!window.WebGL2RenderingContext) return;
    const gl = WebGL2RenderingContext.prototype;
    const { getUniformLocation, uniform1f } = gl;
    const clocks = new WeakSet<WebGLUniformLocation>();
    gl.getUniformLocation = function (this: WebGL2RenderingContext, program, name) {
      const location = getUniformLocation.call(this, program, name);
      if (location && name === 'uSignalTime') clocks.add(location);
      return location;
    };
    gl.uniform1f = function (this: WebGL2RenderingContext, location, value) {
      uniform1f.call(this, location, value);
      if (location && clocks.has(location)) Reflect.set(this.canvas, 'playwrightSignalTime', value);
    };
  });
}

function graphSignalTime(diagram: Locator) {
  return diagram
    .locator('canvas')
    .evaluate((canvas) => Number(Reflect.get(canvas, 'playwrightSignalTime') ?? 0));
}

async function expectGraphPaused(page: Page, diagram: Locator, signal: Locator) {
  // Flush queued camera projections on either side of a full signal interval.
  await page.clock.runFor(64);
  const positions = await graphLabelPositions(diagram);
  const time = await graphSignalTime(diagram);
  const href = (await signal.getAttribute('href'))!;
  await page.clock.fastForward(8000);
  await page.clock.runFor(64);
  expect(await graphLabelPositions(diagram)).toEqual(positions);
  expect(await graphSignalTime(diagram)).toBe(time);
  await expect(signal).toHaveAttribute('href', href);
  return { positions, href, time };
}

test('Resource graph rotates and cycles signals until paused without selecting a node', async ({
  page,
  isMobile,
}) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.clock.install();
  await observeSignalClock(page);
  await page.goto('/resources');
  const diagram = page.getByRole('figure', { name: '全局资源关系图' });
  await expect(diagram).toHaveAttribute('data-renderer', '3d');
  await diagram.scrollIntoViewIfNeeded();
  const signal = page.getByRole('region', { name: '最新信号' }).getByRole('link');
  const spotlight = diagram.locator('button[data-resource-node][data-spotlight="true"]');
  await expect(spotlight.first()).toBeVisible();
  await expect(signal).toHaveAttribute('href', /^\/signals\/[^/]+$/);
  const first = (await signal.getAttribute('href'))!;
  const original = await graphLabelPositions(diagram);
  const initialTime = await graphSignalTime(diagram);
  await expect.poll(() => graphLabelPositions(diagram)).not.toEqual(original);
  await expect.poll(() => graphSignalTime(diagram)).toBeGreaterThan(initialTime);
  await expect(signal).toHaveAttribute('href', first);

  await page.clock.fastForward(8000);
  await expect(signal).not.toHaveAttribute('href', first);
  await expect(signal).toHaveAttribute('href', /^\/signals\/[^/]+$/);
  await expect(spotlight.first()).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByRole('combobox', { name: '聚焦节点' })).toHaveValue('');
  await expect(page).toHaveURL(/\/resources$/);

  await page.getByRole('button', { name: '暂停轮播' }).click();
  const start = page.getByRole('button', { name: '开始轮播' });
  await expect(start).toBeVisible();
  const paused = await expectGraphPaused(page, diagram, signal);
  await start.click();
  await expect.poll(() => graphLabelPositions(diagram)).not.toEqual(paused.positions);
  await expect.poll(() => graphSignalTime(diagram)).toBeGreaterThan(paused.time);
  await page.clock.fastForward(8000);
  await expect(signal).not.toHaveAttribute('href', paused.href);

  // Reading a node should not leave a stale hover lock on the unmounted card.
  await page.getByRole('group', { name: '关联资源与领域' }).getByRole('button').first().click();
  await expect(signal).toBeHidden();
  await page.getByRole('button', { name: '全部', exact: true }).click();
  await expect(signal).toBeVisible();
  const restored = (await signal.getAttribute('href'))!;
  await page.clock.fastForward(8050);
  await expect(signal).not.toHaveAttribute('href', restored);

  // A touch-generated focusin after pointerup must not prevent resuming.
  const beforeZoom = (await signal.getAttribute('href'))!;
  const zoom = diagram.getByRole('button', { name: '放大', exact: true });
  if (isMobile) await zoom.tap();
  else await zoom.click();
  await page.clock.fastForward(6100);
  await expect(signal).toHaveAttribute('href', beforeZoom);
  const zoomed = await graphLabelPositions(diagram);
  const zoomedTime = await graphSignalTime(diagram);
  await expect.poll(() => graphLabelPositions(diagram)).not.toEqual(zoomed);
  await expect.poll(() => graphSignalTime(diagram)).toBeGreaterThan(zoomedTime);
  await page.clock.fastForward(8100);
  await expect(signal).not.toHaveAttribute('href', beforeZoom);
});

test('Resource graph keeps every node in the 3D scene while following signal evidence', async ({
  page,
  isMobile,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.clock.install();
  await observeSignalClock(page);
  await page.goto('/resources');
  const diagram = page.getByRole('figure', { name: '全局资源关系图' });
  await expect(diagram).toHaveAttribute('data-renderer', '3d');
  const canvas = diagram.locator('canvas');
  const focus = page.getByRole('combobox', { name: '聚焦节点' });
  const panel = page.getByRole('complementary', { name: '节点与关系详情' });
  await expect(focus).toHaveValue('');
  await expect(panel.getByRole('heading', { name: '按领域探索' })).toBeVisible();
  await expect(diagram.locator('[data-resource-node][aria-pressed="true"]')).toHaveCount(0);

  const allIds = await focus
    .locator('optgroup option')
    .evaluateAll((options) => options.map((option) => (option as HTMLOptionElement).value));
  expect(new Set(allIds).size).toBe(allIds.length);
  for (const label of ['组织', '人物', '领域']) {
    const stat = page
      .locator('main header dl div')
      .filter({ has: page.getByText(label, { exact: true }) });
    const count = Number(await stat.locator('dd').innerText());
    expect(count).toBeGreaterThan(0);
    await expect(focus.locator(`optgroup[label="${label}"] option`)).toHaveCount(count);
  }
  const network = page.getByRole('region', { name: '关系网络' });
  const counts = (await network.getByText(/\d+ 个节点 · \d+ 条连线/).innerText()).match(
    /(\d+) 个节点 · (\d+) 条连线/,
  )!;
  expect(Number(counts[1])).toBe(allIds.length);
  expect(Number(counts[2])).toBeGreaterThan(0);
  await expect(canvas).toHaveAttribute('data-node-count', String(allIds.length));
  await expect(canvas).toHaveAttribute('data-edge-count', counts[2]!);

  const latest = page.getByRole('region', { name: '最新信号' });
  const link = latest.getByRole('link');
  const marker = diagram.locator('button[data-resource-node][data-spotlight="true"]').first();
  await expect(marker).toBeVisible();
  const markerId = (await marker.getAttribute('data-resource-node'))!;
  await expect(page.getByRole('button', { name: '开始轮播' })).toBeVisible();
  await expect(link).toHaveAttribute('href', /^\/signals\/[^/]+$/);
  const { href: first } = await expectGraphPaused(page, diagram, link);
  await latest.getByRole('button', { name: '下一条信号' }).click();
  await expect(link).not.toHaveAttribute('href', first);
  await latest.getByRole('button', { name: '上一条信号' }).click();
  await expect(link).toHaveAttribute('href', first);
  await expect(focus).toHaveValue('');
  await expect(page).toHaveURL(/\/resources$/);

  const highlighted = diagram.locator(`[data-resource-node="${markerId}"][data-spotlight="true"]`);
  if (isMobile) await highlighted.tap();
  else await highlighted.click();
  await expect(focus).toHaveValue(markerId);
  await expect(latest).toBeHidden();
  await expect(panel.locator(`a[href="${first}"]`)).toBeVisible();
  await expect(diagram.locator(`[data-resource-node="${markerId}"]`)).toHaveAttribute(
    'aria-pressed',
    'true',
  );

  await page.getByRole('button', { name: '领域', exact: true }).click();
  await expect(page).toHaveURL(/#domains$/);
  const domain = (await focus
    .locator('optgroup[label="领域"] option')
    .last()
    .getAttribute('value'))!;
  await focus.selectOption(domain);
  await expect(diagram.locator(`[data-resource-node="${domain}"]`)).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(canvas).toHaveAttribute('data-node-count', String(allIds.length));

  const neighbor = panel.locator('[data-neighbor-id]').first();
  const resource = await neighbor.getAttribute('data-neighbor-id');
  const name = await neighbor.locator('span').innerText();
  const count = (await neighbor.locator('small').innerText()).match(/(\d+) 条/)![1];
  await neighbor.click();
  await expect(panel.getByRole('heading', { level: 2 })).toContainText(name);
  await expect(panel.getByRole('heading', { name: /关联信号/ })).toHaveText('关联信号 ' + count);
  const signal = panel.locator('a[href^="/signals/"]').first();
  const href = await signal.getAttribute('href');
  await signal.click();
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
    'href',
    'https://hzense.com' + href,
  );
  await expect(page.locator('article.signal-detail-body')).toBeVisible();

  await page.goBack();
  await expect(panel.getByRole('heading', { name: /关联信号/ })).toBeVisible();
  await panel.getByRole('button', { name: `查看${name}的节点` }).press('Enter');
  await expect(focus).toHaveValue(resource!);
  await expect(diagram.locator(`[data-resource-node="${resource}"]`)).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(panel.getByRole('heading', { level: 2 })).toHaveText(name);
  await expect(panel.getByRole('link', { name: '查看资源档案' })).toBeVisible();
  await expect(canvas).toHaveAttribute('data-node-count', String(allIds.length));
  await expect(canvas).toHaveAttribute('data-edge-count', counts[2]!);

  await page.getByRole('button', { name: '全部', exact: true }).click();
  await expect(focus).toHaveValue('');
  await expect(latest).toBeVisible();
  await expect(panel.getByRole('heading', { name: '按领域探索' })).toBeVisible();
  await expect(diagram.locator('[data-resource-node][aria-pressed="true"]')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('Resource graph fallback edges link co-occurring participants to their common signals', async ({
  page,
}) => {
  await disableWebGL(page);
  await page.goto('/resources#resource-company-openai');
  const panel = page.getByRole('complementary', { name: '节点与关系详情' });
  await expect(panel.getByRole('heading', { level: 2 })).toHaveText('OpenAI');
  const neighbor = panel
    .locator('[data-neighbor-id^="resource-"]')
    .filter({ hasText: /[1-9]\d* 条/ })
    .first();
  const id = await neighbor.getAttribute('data-neighbor-id');
  const count = (await neighbor.locator('small').innerText()).match(/(\d+) 条/)![1];
  const diagram = page.getByRole('figure', { name: '全局资源关系图' });
  await expect(diagram).toHaveAttribute('data-renderer', 'fallback');
  const edge = diagram.locator(
    `[data-relation-source="${id}"][data-relation-target="resource-company-openai"], [data-relation-target="${id}"][data-relation-source="resource-company-openai"]`,
  );
  await edge.press('Enter');
  await expect(panel.getByText(`两者在 ${count} 条公开信号中共同出现。`)).toBeVisible();
  await expect(panel.getByRole('heading', { name: /关联信号/ })).toHaveText('关联信号 ' + count);
  await expect(panel.locator('a[href^="/signals/"]').first()).toBeVisible();
});

test('Resource graph preserves the recorded direction of the Figure AI partnership', async ({
  page,
}) => {
  await page.goto('/resources#resource-company-openai');
  const panel = page.getByRole('complementary', { name: '节点与关系详情' });
  const neighbor = panel.locator('[data-neighbor-id="resource-company-figure-ai"]');
  await expect(neighbor).toContainText('已登记');
  const sharedSignals = (await neighbor.locator('small').innerText()).match(/(\d+) 条/);
  await neighbor.click();
  await expect(panel.getByText('已登记：Figure AI → 合作 → OpenAI')).toBeVisible();
  if (sharedSignals) {
    await expect(panel.getByRole('heading', { name: /关联信号/ })).toHaveText(
      '关联信号 ' + sharedSignals[1],
    );
    await expect(panel.locator('a[href^="/signals/"]').first()).toBeVisible();
  } else {
    await expect(panel.getByText('该登记关系暂无共同信号。')).toBeVisible();
    await expect(panel.locator('a[href^="/signals/"]')).toHaveCount(0);
  }
  await panel.getByRole('button', { name: /查看Figure AI的节点/ }).click();
  await expect(panel.getByRole('link', { name: '查看资源档案' })).toHaveAttribute(
    'href',
    '/resources/company-figure-ai',
  );
});

test('Resource graph draws WebGL meshes and rotates, zooms and restores their projections', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript(() => {
    if (!window.WebGL2RenderingContext) return;
    const gl = WebGL2RenderingContext.prototype;
    const observeDraw = <T extends (...args: number[]) => void>(method: T) =>
      new Proxy(method, {
        apply(draw, context: WebGL2RenderingContext, args: number[]) {
          const result = Reflect.apply(draw, context, args);
          const canvas = context.canvas;
          if (
            args[0] === context.TRIANGLES &&
            args[1]! > 0 &&
            canvas instanceof HTMLCanvasElement &&
            !canvas.hasAttribute('data-playwright-drew-mesh')
          ) {
            canvas.setAttribute('data-playwright-drew-mesh', 'true');
          }
          return result;
        },
      });
    // The grid and edges use line primitives. Observe indexed mesh draws on the graph's own canvas.
    gl.drawElements = observeDraw(gl.drawElements);
    gl.drawElementsInstanced = observeDraw(gl.drawElementsInstanced);
  });
  await page.goto('/resources');
  const diagram = page.getByRole('figure', { name: '全局资源关系图' });
  await expect(diagram).toHaveAttribute('data-renderer', '3d');
  const canvas = diagram.locator('canvas');
  await expect(canvas).toHaveAttribute('data-playwright-drew-mesh', 'true');
  await canvas.scrollIntoViewIfNeeded();
  const labels = diagram.locator('button[data-resource-node]:visible');
  await expect.poll(() => labels.count()).toBeGreaterThan(1);
  const projected = () =>
    labels.evaluateAll((elements) =>
      elements.map((element) => {
        const rect = element.getBoundingClientRect();
        return { id: element.getAttribute('data-resource-node'), x: rect.x, y: rect.y };
      }),
    );
  const original = await projected();
  // Pair distances measure a change in the projected graph and ignore page scrolling.
  const projectedChange = async () => {
    const current = new Map((await projected()).map((point) => [point.id, point]));
    const shared = original.filter((point) => current.has(point.id));
    if (shared.length < 2) return null;
    let change = 0;
    for (const [index, a] of shared.entries()) {
      for (const b of shared.slice(index + 1)) {
        const c = current.get(a.id)!,
          d = current.get(b.id)!;
        const before = Math.hypot(a.x - b.x, a.y - b.y);
        change = Math.max(change, Math.abs(Math.hypot(c.x - d.x, c.y - d.y) - before));
      }
    }
    return change;
  };
  await diagram.getByRole('button', { name: '放大', exact: true }).click();
  await expect.poll(projectedChange).toBeGreaterThan(3);
  await diagram.getByRole('button', { name: '缩小', exact: true }).click();
  await expect.poll(projectedChange).toBeLessThan(2);

  const box = (await canvas.boundingBox())!;
  // The latest participants' clickable labels can cover any fixed drag origin.
  const { x, y } = await canvas.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const x = box.x + box.width * 0.1;
    for (let y = box.y + box.height * 0.25; y < box.y + box.height * 0.7; y += 12) {
      if (document.elementFromPoint(x, y) === element) return { x, y };
    }
    throw new Error('No visible canvas area for the drag gesture');
  });
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + box.width * 0.2, y + box.height * 0.15, { steps: 8 });
  await page.mouse.up();
  await page.mouse.move(0, 0);
  await expect.poll(projectedChange).toBeGreaterThan(3);
  await diagram.getByRole('button', { name: '适应全图', exact: true }).click();
  await expect.poll(projectedChange).toBeLessThan(2);
});

async function expectGraphToFillViewport(workspace: Locator) {
  const background = await pageBackground(workspace.page());
  await expect(workspace).toHaveCSS('background-color', background);
  await expect(workspace.getByRole('figure')).toHaveCSS('background-color', background);
  await expect
    .poll(() =>
      workspace.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        return (
          Math.abs(rect.left) < 2 &&
          Math.abs(rect.top) < 2 &&
          rect.width >= innerWidth * 0.97 &&
          rect.height >= innerHeight * 0.97
        );
      }),
    )
    .toBe(true);
}

test('Resource graph fullscreen keeps the live 3D canvas, picker and relationship through both native exits', async ({
  page,
  isMobile,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/resources#resource-company-openai~resource-company-figure-ai');
  const figure = page.getByRole('figure', { name: '全局资源关系图' });
  await expect(figure).toHaveAttribute('data-renderer', '3d');
  const pair = figure.locator('button[data-resource-node][aria-pressed="true"]');
  await expect(pair).toHaveCount(2);
  const canvas = figure.locator('canvas');
  // The graph library starts at window size and then applies its host dimensions
  // asynchronously. Measure the settled inline canvas before requesting fullscreen.
  const canvasFitsHost = () =>
    canvas.evaluate((node) => {
      const host = node.closest('figure > div');
      return host?.clientWidth === node.clientWidth && host.clientHeight === node.clientHeight;
    });
  await expect.poll(canvasFitsHost).toBe(true);
  const originalCanvas = (await canvas.elementHandle())!;
  const originalSize = (await canvas.boundingBox())!;
  const enter = page.getByRole('button', { name: '全屏', exact: true });
  const workspace = page.locator('[data-fullscreen="true"]');
  const registration = '已登记：Figure AI → 合作 → OpenAI';
  const panel = page.getByRole('complementary', { name: '节点与关系详情' });
  await expect(panel.getByText(registration)).toBeVisible();

  if (isMobile) await enter.tap();
  else await enter.click();
  await expectGraphToFillViewport(workspace);
  await expect
    .poll(() => workspace.evaluate((element) => document.fullscreenElement === element))
    .toBe(true);
  await expect(workspace.getByRole('combobox', { name: '聚焦节点' })).toHaveValue(
    'resource-company-openai',
  );
  await expect(
    workspace.getByRole('complementary', { name: '节点与关系详情' }).getByText(registration),
  ).toBeVisible();
  expect(
    await workspace
      .locator('canvas')
      .evaluate((node, original) => node === original, originalCanvas),
  ).toBe(true);
  await expect
    .poll(async () => {
      const size = (await canvas.boundingBox())!;
      return size.width > originalSize.width + 2 || size.height > originalSize.height + 2;
    })
    .toBe(true);
  await expect.poll(canvasFitsHost).toBe(true);
  await expect(pair).toHaveCount(2);
  await expect(pair.first()).toBeInViewport();
  await expect(pair.last()).toBeInViewport();

  // Exiting from browser chrome also fires fullscreenchange.
  await page.evaluate(() => document.exitFullscreen());
  await expect(workspace).toHaveCount(0);
  await expect(enter).toBeVisible();
  await enter.click();
  const exit = workspace.getByRole('button', { name: '退出全屏', exact: true });
  if (isMobile) await exit.tap();
  else await exit.click();
  await expect(workspace).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => document.fullscreenElement === null)).toBe(true);
  expect(await canvas.evaluate((node, original) => node === original, originalCanvas)).toBe(true);
  await expect(panel.getByText(registration)).toBeVisible();
});

test('Resource graph SVG fallback opens in-page fullscreen and Escape restores the surrounding page', async ({
  page,
  isMobile,
}) => {
  await disableWebGL(page);
  await page.addInitScript((unsupported) => {
    Object.defineProperty(Element.prototype, 'requestFullscreen', {
      configurable: true,
      value: unsupported
        ? undefined
        : () => Promise.reject(new DOMException('Fullscreen denied', 'NotAllowedError')),
    });
  }, isMobile);
  await page.goto('/resources#people');
  const figure = page.getByRole('figure', { name: '全局资源关系图' });
  await expect(figure).toHaveAttribute('data-renderer', 'fallback');
  const svg = figure.locator('svg[data-viewport]');
  const originalSvg = (await svg.elementHandle())!;
  const picker = page.getByRole('combobox', { name: '聚焦节点' });
  const person = await picker.inputValue();
  const enter = page.getByRole('button', { name: '全屏', exact: true });
  await enter.click();

  const workspace = page.locator('[data-fullscreen="true"]');
  await expectGraphToFillViewport(workspace);
  expect(await page.evaluate(() => document.fullscreenElement)).toBeNull();
  const exit = workspace.getByRole('button', { name: '退出全屏', exact: true });
  await expect(exit).toBeVisible();
  await expect(workspace.getByRole('combobox', { name: '聚焦节点' })).toHaveValue(person);
  await workspace.getByRole('heading', { name: '全局关系网络' }).click();
  await page.keyboard.press('Escape');

  await expect(workspace).toHaveCount(0);
  await expect(enter).toBeFocused();
  await expect(picker).toHaveValue(person);
  expect(await svg.evaluate((node, original) => node === original, originalSvg)).toBe(true);
  await page.getByRole('banner').getByRole('link', { name: '搜索', exact: true }).click();
  await expect(page.getByRole('searchbox', { name: '关键词' })).toBeVisible();
});

test('Resource graph fallback fits all nodes and supports zoom, pan and reset without WebGL', async ({
  page,
}) => {
  await disableWebGL(page);
  await page.goto('/resources');
  const diagram = page.getByRole('figure', { name: '全局资源关系图' });
  await expect(diagram).toHaveAttribute('data-renderer', 'fallback');
  const focus = page.getByRole('combobox', { name: '聚焦节点' });
  await expect(
    diagram.locator('[data-resource-node][data-spotlight="true"]').first(),
  ).toBeVisible();
  const nodeIds = await focus
    .locator('optgroup option')
    .evaluateAll((options) => options.map((option) => (option as HTMLOptionElement).value).sort());
  const allVisibleIds = () =>
    diagram
      .locator('[data-resource-node]:visible')
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-resource-node')).sort());
  expect(await allVisibleIds()).toEqual(nodeIds);
  const marker = diagram.locator('[data-resource-node][data-kind="domain"]').first();
  const id = (await marker.getAttribute('data-resource-node'))!;
  await marker.press('Enter');
  await expect(focus).toHaveValue(id);
  await expect(marker).toHaveAttribute('aria-pressed', 'true');
  expect(await allVisibleIds()).toEqual(nodeIds);
  const viewport = diagram.locator('svg[data-viewport]');
  const world = viewport.locator('g[data-world]');
  const camera = () =>
    world.evaluate((group: SVGGElement) => {
      const { a: scale, e: x, f: y } = group.getCTM()!;
      return { scale, x, y };
    });
  // The graph fits to its measured screen size after hydration.
  await expect
    .poll(() =>
      viewport.evaluate(
        (svg: SVGSVGElement) =>
          Math.abs(svg.viewBox.baseVal.width - svg.clientWidth) <= 1 &&
          Math.abs(svg.viewBox.baseVal.height - svg.clientHeight) <= 1,
      ),
    )
    .toBe(true);
  const original = await camera();
  const outsideView = await viewport.evaluate((svg: SVGSVGElement) => {
    const bounds = svg.getBoundingClientRect();
    return Array.from(svg.querySelectorAll('[data-resource-node]'))
      .filter((node) => {
        const marker = node.getBoundingClientRect();
        const x = marker.x + marker.width / 2;
        const y = marker.y + marker.height / 2;
        return x < bounds.left || x > bounds.right || y < bounds.top || y > bounds.bottom;
      })
      .map((node) => node.getAttribute('data-resource-node'));
  });
  expect(outsideView).toEqual([]);
  const zoomIn = diagram.getByRole('button', { name: '放大', exact: true });
  const zoomOut = diagram.getByRole('button', { name: '缩小', exact: true });
  await zoomIn.click();
  await expect.poll(async () => (await camera()).scale).toBeGreaterThan(original.scale);
  const enlarged = await camera();
  await zoomOut.click();
  await expect.poll(async () => (await camera()).scale).toBeLessThan(enlarged.scale);

  await zoomIn.click();
  const beforeDrag = await camera();
  await viewport.scrollIntoViewIfNeeded();
  const box = (await viewport.boundingBox())!;
  const x = box.x + 10;
  const y = box.y + 10;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 70, y + 45, { steps: 6 });
  await page.mouse.up();
  await expect.poll(async () => (await camera()).x).toBeGreaterThan(beforeDrag.x);
  await expect.poll(async () => (await camera()).y).toBeGreaterThan(beforeDrag.y);
  expect((await camera()).scale).toBeCloseTo(beforeDrag.scale);

  await diagram.getByRole('button', { name: '适应全图', exact: true }).click();
  await expect.poll(camera).toEqual(original);
});

test('legacy Radar route redirects to the interactive treemap', async ({ page, request }) => {
  await page.goto('/radar');
  await expect(page).toHaveURL(/\/$/);
  await expect(page).toHaveTitle('技术雷达');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('技术雷达');
  await expect(page.getByRole('group', { name: '技术热度地图' })).toBeVisible();
  const range = page.getByLabel('时间范围', { exact: true });
  await expect(range).toHaveValue(/^(30|90|180|365|all)$/);
  if ((await range.inputValue()) !== '30')
    await expect(page.getByText(/近 30 日没有公开事件/)).toBeVisible();
  await expect(page.getByText(/面积代表事件数/)).toBeVisible();
  await expect(page.getByRole('dialog', { name: '热点详情' })).toHaveCount(0);
  await expect(page.locator('nav.desktop-nav a[href="/"]')).toHaveAttribute('href', '/');
  const sitemapResponse = await request.get('/sitemap.xml');
  expect(await sitemapResponse.text()).toContain('https://hzense.com');
  await expect(page.getByRole('navigation', { name: '热点时间窗口' })).toHaveCount(0);
});

test('mobile navigation keeps every primary route reachable', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/signals');

  const desktopNavigation = page.getByRole('navigation', { name: '主导航' });
  const menuButton = page.locator('.mobile-menu-toggle');
  const mobileNavigation = page.getByRole('navigation', { name: '移动导航' });

  await expect(desktopNavigation).toBeHidden();
  await expect(menuButton).toBeVisible();
  await expect(menuButton).toHaveAttribute('aria-expanded', 'false');
  await expect(mobileNavigation).toBeHidden();

  await menuButton.click();
  await expect(menuButton).toHaveAttribute('aria-expanded', 'true');
  await expect(mobileNavigation).toBeVisible();
  await expect(mobileNavigation.getByRole('link', { name: '资源' })).toBeVisible();
  await expect(mobileNavigation.getByRole('link', { name: '雷达' })).toBeVisible();

  await mobileNavigation.getByRole('link', { name: '雷达' }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('技术雷达');
  await expect(menuButton).toHaveAttribute('aria-expanded', 'false');
  await expect(mobileNavigation).toBeHidden();
  await menuButton.click();
  await expect(
    page.locator('#mobile-menu').getByRole('link', {
      name: '前往 HZense GitHub 代码仓库（在新窗口打开）',
    }),
  ).toHaveAttribute('href', 'https://github.com/hzense/tech-intelligence-hub');
});

test('search finds and filters published intelligence', async ({ page }) => {
  await page.goto('/search');

  await expect(page.getByRole('heading', { level: 1, name: '搜索结构化科技情报。' })).toBeVisible();
  await page.getByRole('searchbox', { name: '关键词' }).fill('OpenAI');
  await page.getByRole('button', { name: '搜索' }).click();

  await expect(page).toHaveURL(/\/search\?q=OpenAI/);
  await expect(page.getByText(/条结果 · “OpenAI”/)).toBeVisible();
  await expect(page.getByRole('list', { name: '搜索结果' })).toBeVisible();
  await expect(page.getByRole('link', { name: /OpenAI/ }).first()).toBeVisible();

  await page
    .getByRole('navigation', { name: '搜索结果类型' })
    .getByRole('link', { name: '资源', exact: true })
    .click();
  await expect(page).toHaveURL(/type=resource/);
  await expect(page.getByRole('link', { name: /OpenAI/ }).first()).toBeVisible();
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
    'href',
    'https://hzense.com/search',
  );
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute('content', /noindex/);
});

test('search explains invalid queries without a server error and allows correction', async ({
  page,
}) => {
  const inputError = page.locator('#search-input-error');
  const tooManyTerms = Array.from({ length: 25 }, (_, i) => String.fromCharCode(97 + i)).join(' ');
  for (const [query, message] of [
    [tooManyTerms, '24 个不同关键词'],
    ['x'.repeat(121), '120 个字符'],
  ] as const) {
    const response = await page.goto(`/search?q=${encodeURIComponent(query)}`);
    expect(response?.status()).toBe(200);
    await expect(inputError).toContainText(message);
    await expect(inputError).toHaveAttribute('role', 'alert');
    await expect(page.getByRole('searchbox', { name: '关键词' })).toHaveAttribute(
      'aria-invalid',
      'true',
    );
    await expect(page.getByRole('list', { name: '搜索结果' })).toHaveCount(0);
  }
  await page.getByRole('searchbox', { name: '关键词' }).fill('OpenAI');
  await page.getByRole('button', { name: '搜索' }).click();
  await expect(inputError).toHaveCount(0);
  await expect(page.getByRole('list', { name: '搜索结果' })).toBeVisible();
});
