import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { URL, fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { createPublicationVerificationHandler } from '../lib/admin-publication-verification-handler.ts';
import { verificationRequestId } from '../lib/automatic-publication.ts';
import { aiUuid } from '../../../packages/database/src/ai-config-contract.mjs';

const origin = 'https://hzense.test';
const runId = '11111111-2222-0333-4444-555555555555';
const owner = 'synthetic-private-owner';

test('paid verification binds owner, candidate and explicit consent; no arbitrary links, edits or batch scope', async () => {
  let loggedIn = true;
  const calls = [];
  const handler = createPublicationVerificationHandler({
    session: async () => (loggedIn ? { user: { id: owner } } : null),
    origin: () => origin,
    verify: async (...args) => {
      calls.push(args);
      if (calls.length > 1) throw Error('private-error');
      return 'queued';
    },
  });
  const body = { runId, candidateIndex: 0, consent: true };
  const post = (value, headers = {}, method = 'POST', query = '') =>
    handler(
      new globalThis.Request(origin + '/api/admin/signals/verify' + query, {
        method,
        headers: { 'content-type': 'application/json', origin, host: 'hzense.test', ...headers },
        ...(method === 'GET' ? {} : { body: JSON.stringify(value) }),
      }),
    );
  for (const payload of [
    { ...body, url: 'https://example.com' },
    { ...body, owner: 'stranger' },
    { ...body, indexes: [1] },
    { ...body, candidateIndex: 5 },
    { ...body, candidateIndex: '0' },
    { ...body, consent: false },
    { ...body, consent: undefined },
    { ...body, runId: 'abc' },
  ])
    assert.equal((await post(payload)).status, 400);
  assert.equal((await post(body, {}, 'GET')).status, 405);
  assert.equal((await post(body, {}, 'POST', '?mode=collection')).status, 400);
  assert.equal((await post(body, { origin: 'https://other.example' })).status, 403);
  loggedIn = false;
  assert.equal((await post(body)).status, 401);
  assert.deepEqual(calls, []);
  loggedIn = true;
  const response = await post(body);
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { status: 'queued' });
  assert.match(response.headers.get('cache-control'), /no-store/);
  assert.deepEqual(calls, [[owner, runId, 0]]);
  const error = await post(body);
  assert.equal(error.status, 503);
  assert.deepEqual(await error.json(), { error: 'unconfirmed' });
});

test('one valid verification receipt per immutable material even for non-RFC generation identifiers', () => {
  const id = verificationRequestId(runId, 0, 'a'.repeat(64));
  assert.equal(aiUuid(id), id);
  assert.equal(verificationRequestId(runId, 0, 'a'.repeat(64)), id);
  assert.notEqual(verificationRequestId(runId, 1, 'a'.repeat(64)), id);
  assert.notEqual(verificationRequestId(runId, 0, 'b'.repeat(64)), id);
});

async function harness(t) {
  const state = (globalThis.__verifyWorkflow = {
    logs: [],
    calls: [],
    allowed: true,
    busy: false,
    cloud: 0,
  });
  t.after(() => delete globalThis.__verifyWorkflow);
  const modules = {
    workflow: 'export async function sleep(){f.calls.push("wait")}',
    '../lib/local-development': 'export function isLocalRealAutomationEnabled(){return true}',
    '../lib/server/publication-verification': `
      export async function prepareVerification(owner,runId,index){
        f.calls.push('prepare'+index);
        if(index===1) throw Error('PRIVATE');
        return index===2 ? {status:'source_changed'} : {status:'queued',id:'id'+index,local:f.local};
      }
      export async function verificationStillAuthorized(owner,runId,index,id,mode){f.calls.push('authorize'+mode);return f.allowed}
      export async function finishVerification(owner,runId,index,id,mode){f.calls.push('finish'+mode);return 'published'}
    `,
    '../lib/server/candidate-enrichment': `
      import {CandidateEnrichmentStoreError} from '../../../packages/database/src/candidate-enrichment-store.mjs';
      export async function executeCandidateEnrichment(){
        f.calls.push('local');
        if(f.busy){f.busy=false;throw new CandidateEnrichmentStoreError('worker_busy')}
        if(f.unknown) throw Error('PRIVATE');
      }
      export async function failQueuedCandidateEnrichment(){f.calls.push('settle')}
    `,
    '../lib/server/generation-sandbox': `
      export async function startCandidateEnrichmentSandbox(){f.cloud++;return {}}
      export async function pollGenerationSandbox(){return 'finished'}
      export async function stopGenerationSandbox(){}
    `,
  };
  const output = await build({
    entryPoints: [
      fileURLToPath(new URL('../workflows/candidate-verification.ts', import.meta.url)),
    ],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'esm',
    define: { 'console.info': 'globalThis.__verifyWorkflow.log' },
    plugins: [
      {
        name: 'mock-io',
        setup(builder) {
          builder.onResolve({ filter: /.*/ }, ({ path }) =>
            Object.hasOwn(modules, path) ? { path, namespace: 'mock' } : undefined,
          );
          builder.onLoad({ filter: /.*/, namespace: 'mock' }, ({ path }) => ({
            contents: 'const f=globalThis.__verifyWorkflow;' + modules[path],
            resolveDir: fileURLToPath(new URL('../workflows', import.meta.url)),
          }));
        },
      },
    ],
  });
  state.log = (line) => state.logs.push(JSON.parse(line));
  return {
    state,
    ...(await import(
      'data:text/javascript;base64,' +
        Buffer.from(output.outputFiles[0].contents).toString('base64') +
        '#' +
        t.name
    )),
  };
}

test('only eligible siblings are checked; a failed check cannot leak text or replay model calls', async (t) => {
  const { state, verifyHeldCandidates } = await harness(t);
  await verifyHeldCandidates(owner, runId, [
    { index: 0, status: 'published', canVerify: true },
    { index: 1, status: 'needs_attention', canVerify: true },
    { index: 2, status: 'needs_attention', canVerify: true },
    { index: 3, status: 'needs_attention' },
    { index: 4, status: 'needs_attention', canVerify: true },
  ]);
  assert.deepEqual(state.calls, [
    'prepare1',
    'prepare2',
    'prepare4',
    'authorizecollection',
    'wait',
    'settle',
    'finishcollection',
  ]);
  assert.equal(state.cloud, 1);
  assert.deepEqual(
    state.logs.map((x) => x.status),
    ['unconfirmed', 'source_changed', 'published'],
  );
  assert.doesNotMatch(JSON.stringify(state.logs), /PRIVATE|synthetic-private-owner/);
});

test('local and cloud launch guards, and only explicit pre-claim busy retries', async (t) => {
  const { state, candidateVerificationWorkflow } = await harness(t);
  const run = (local) => candidateVerificationWorkflow(owner, runId, 0, 'id0', local);
  state.allowed = false;
  assert.equal(await run(false), 'not_eligible');
  assert.equal(await run(true), 'not_eligible');
  assert.equal(state.cloud, 0);
  assert.deepEqual(state.calls, ['authorizeoperator', 'settle', 'authorizeoperator', 'settle']);
  state.calls = [];
  state.allowed = true;
  state.busy = true;
  assert.equal(await run(true), 'published');
  assert.deepEqual(state.calls, [
    'authorizeoperator',
    'local',
    'wait',
    'authorizeoperator',
    'local',
    'finishoperator',
  ]);
  state.calls = [];
  state.unknown = true;
  await assert.rejects(run(true), /local_enrichment_unconfirmed/);
  assert.deepEqual(state.calls, ['authorizeoperator', 'local', 'settle']);
});
