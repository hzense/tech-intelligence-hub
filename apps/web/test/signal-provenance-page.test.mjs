import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath, URL } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
import { renderToStaticMarkup } from 'react-dom/server';
import { mapEditorialSignalRows } from '../lib/editorial-signal-reader-core.ts';
import { formatPublicationBasis } from '../lib/signal-presentation.ts';

test('the public detail page attributes publication and shows independent analysis only once', async () => {
  const compiled = await build({
    stdin: {
      contents:
        "export {default} from './app/signals/[id]/page'; export {set} from '@/lib/seed-runtime';",
      resolveDir: fileURLToPath(new URL('../', import.meta.url)),
    },
    bundle: true,
    packages: 'external',
    platform: 'node',
    format: 'cjs',
    write: false,
    jsx: 'automatic',
    plugins: [
      {
        name: 'public-detail-fixture',
        setup(builder) {
          const mocks = {
            '@/lib/seed-runtime':
              'export let entry; export function set(e){entry=e}; export function getSignalEntryById(){return entry}',
            '@/lib/content-runtime': 'export const formatZhDate = x => x',
            '@/components/site-shell': 'export const SiteShell = ({children})=>children',
          };
          builder.onResolve({ filter: /^@\// }, (args) =>
            args.path in mocks ? { path: args.path, namespace: 'fixture' } : undefined,
          );
          builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path }) => ({
            contents: mocks[path],
          }));
        },
      },
    ],
  });
  const module = { exports: {} };
  new Function('require', 'module', 'exports', compiled.outputFiles[0].text)(
    createRequire(import.meta.url),
    module,
    module.exports,
  );
  const fixture = {
    signal_id: 'editorial-' + '1'.repeat(32),
    revision: 1,
    published_at: new Date(),
    content: {
      title: '产品发布',
      summary: '公开摘要占位',
      eventDate: '2026-10-01',
      persons: ['人物'],
      organizations: ['机构'],
      topics: [{ id: 'ai', title: '人工智能' }],
      sourceUrls: [],
    },
  };
  const legacy = {
    id: 'legacy',
    title: '纪要',
    summary: fixture.content.summary,
    type: 'research',
    occurred_at: '2026-10-01',
    captured_at: '2026-10-02',
    source_id: '',
    source_url: '',
    topics: [],
    entities: [],
    importance: 3,
    confidence: 0.8,
    novelty: 0.5,
  };
  const render = async (entry) => {
    module.exports.set(entry);
    return renderToStaticMarkup(
      await module.exports.default({ params: Promise.resolve({ id: entry.id }) }),
    );
  };
  for (const [basis, label] of [
    ['manual_confirmation', '管理员确认发布'],
    ['automatic_checks', '自动检查发布'],
  ]) {
    const [entry] = mapEditorialSignalRows([{ ...fixture, publication_basis: basis }]);
    const html = await render({ ...entry, analysis: '  ' + entry.summary + '  ' });
    assert.ok(html.includes(label));
    assert.doesNotMatch(html, /为什么值得记录|重要度/);
    assert.equal(html.split(entry.summary).length, 2);
    if (basis === 'automatic_checks') assert.doesNotMatch(html, /管理员确认/);
  }
  assert.match(await render(legacy), /历史收录/);
  const qualified = await render({
    ...legacy,
    public_version: 1,
    publication_revision: 1,
    analysis: '独立分析占位',
  });
  assert.match(qualified, /依据来源证据发布/);
  assert.match(qualified, /为什么值得记录/);
  assert.match(qualified, /独立分析占位/);
  assert.match(qualified, /重要度/);
  assert.equal(formatPublicationBasis('unknown'), '发布依据未记录');
});
