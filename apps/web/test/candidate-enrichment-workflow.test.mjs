import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { URL, fileURLToPath } from 'node:url';
import { Buffer } from 'node:buffer';
import { build } from 'esbuild';

test('candidate enrichment uses a non-retrying billable dispatch step', async () => {
  const source = await readFile(
    new URL('../workflows/candidate-enrichment.ts', import.meta.url),
    'utf8',
  );
  assert.match(source, /runEnrichmentStep\.maxRetries = 0/);
  assert.match(source, /pollEnrichmentStep\.maxRetries = 3/);
  assert.doesNotMatch(source, /executeCandidateEnrichment\(/);
  assert.match(source, /startCandidateEnrichmentSandbox/);
});

test('enrichment observes a paid worker through a polling failure and keeps it alive if unconfirmed', async () => {
  const sources = {
    workflow: 'export async function sleep(){}',
    '../lib/server/candidate-enrichment':
      'export async function failQueuedCandidateEnrichment(){ globalThis.__enrichmentPoll.settlements++; }',
    '../lib/server/generation-sandbox': `
      export async function startCandidateEnrichmentSandbox(){ globalThis.__enrichmentPoll.starts++; return globalThis.__enrichmentPoll.noStart ? null : {}; }
      export async function pollGenerationSandbox(){ const f=globalThis.__enrichmentPoll; f.polls++; if(f.polls===1 || f.unavailable)throw Error('observation unavailable'); return 'finished'; }
      export async function stopGenerationSandbox(){ globalThis.__enrichmentPoll.stops++; }
    `,
  };
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL('../workflows/candidate-enrichment.ts', import.meta.url))],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    plugins: [
      {
        name: 'enrichment-fixtures',
        setup(builder) {
          builder.onResolve({ filter: /.*/ }, ({ path }) =>
            Object.hasOwn(sources, path) ? { path, namespace: 'fixture' } : undefined,
          );
          builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path }) => ({
            contents: sources[path],
          }));
        },
      },
    ],
  });
  const { candidateEnrichmentWorkflow } = await import(
    'data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64')
  );
  try {
    for (const unavailable of [false, true]) {
      const fixture = (globalThis.__enrichmentPoll = {
        unavailable,
        starts: 0,
        stops: 0,
        polls: 0,
        settlements: 0,
      });
      assert.equal(
        await candidateEnrichmentWorkflow('owner', 'task'),
        unavailable ? 'observation_unconfirmed' : 'finished',
      );
      assert.equal(fixture.starts, 1);
      assert.equal(fixture.stops, unavailable ? 0 : 1);
      assert.equal(fixture.polls, unavailable ? 64 : 2);
      assert.equal(fixture.settlements, 1);
    }
    const old = (globalThis.__enrichmentPoll = {
      noStart: true,
      starts: 0,
      stops: 0,
      polls: 0,
      settlements: 0,
    });
    assert.equal(await candidateEnrichmentWorkflow('owner', 'task'), 'already_started_or_finished');
    assert.equal(old.settlements, 1);
    assert.equal(old.polls, 0);
    assert.equal(old.stops, 0);
  } finally {
    delete globalThis.__enrichmentPoll;
  }
});
