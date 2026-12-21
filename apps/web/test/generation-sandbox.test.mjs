import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, URL } from 'node:url';
import { Buffer } from 'node:buffer';
import process from 'node:process';

test('Sandbox dispatch confines secrets, never waits for AI, and polling cannot resume execution', async () => {
  const source = await readFile(
    new URL('../lib/server/generation-sandbox.ts', import.meta.url),
    'utf8',
  );
  const code = await build({
    stdin: { contents: source, loader: 'ts' },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    plugins: [
      {
        name: 'sandbox-fixture',
        setup(b) {
          b.onResolve({ filter: /^\.\/sandbox-command$/ }, () => ({
            path: fileURLToPath(new URL('../lib/server/sandbox-command.ts', import.meta.url)),
          }));
          b.onResolve(
            { filter: /^(server-only|node:fs\/promises|@vercel\/sandbox|\.\/|\.\.\/)/ },
            ({ path }) => ({ path, namespace: 'fixture' }),
          );
          b.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path }) => ({
            contents:
              path === 'server-only'
                ? ''
                : path === 'node:fs/promises'
                  ? "export async function readFile(){return Buffer.from('trusted-code');}"
                  : path === '@vercel/sandbox'
                    ? `const f=globalThis.__sandboxTest; const sandbox={name:'test-sandbox',async writeFiles(files){if(f.writeFails)throw Error('setup');f.files=files;}, async runCommand(args){f.commands.push(args); if(f.fail)throw new Error('SECRET');return {cmdId:'cmd'};},async getCommand(id){f.polled.push(id);return {exitCode:null,async wait({signal}){f.observations++;if(f.exit===null){await new Promise(resolve=>setTimeout(resolve,1100));signal.throwIfAborted();}return {exitCode:f.exit};}};},async stop(){f.stops++;}}; export const Sandbox={async create(args){f.created.push(args);if(f.createFails)throw Error('setup');return sandbox;},async get(args){f.gets.push(args);return sandbox;}};`
                    : path.endsWith('/signal-generation')
                      ? "export const generationConfigured=()=>true;export async function generationQueueState(owner,id,at){const f=globalThis.__sandboxTest;if(f.readFails)throw Object.assign(Error('db'),{code:'database_unavailable'});return f.status==='pending'&&at==='2026-09-28T00:00:00.000Z'?f.busy?'busy':'ready':'stale'}"
                      : path.endsWith('/candidate-enrichment')
                        ? 'export const candidateEnrichmentConfigured=()=>true;export async function candidateEnrichmentDetail(){return {status:globalThis.__sandboxTest.enrichmentStatus};}'
                        : path.endsWith('/signal-generation-config')
                          ? "export const readGenerationConfiguration=()=>({connectionString:'postgresql://db.neon.tech/db'});"
                          : path.endsWith('/admin-ai-core')
                            ? "export const readAiBackendConfiguration=()=>({connectionString:'postgresql://db.neon.tech/db',allowedHosts:['provider.example.com']});"
                            : "export const generationImportConfiguration=()=>({connectionString:'postgresql://db.neon.tech/db'});",
          }));
        },
      },
    ],
  });
  const f = (globalThis.__sandboxTest = {
    status: 'pending',
    enrichmentStatus: 'pending',
    files: [],
    commands: [],
    created: [],
    gets: [],
    polled: [],
    observations: 0,
    stops: 0,
    exit: null,
  });
  const old = process.env;
  process.env = {
    HZENSE_AI_KEYRING: 'PRIVATE_KEYRING',
    HZENSE_GENERATION_DATABASE_URL: 'PRIVATE_DB',
    HZENSE_IMPORT_BLOB_TOKEN: 'BLOB_DO_NOT_FORWARD',
    AUTH_SECRET: 'DO_NOT_FORWARD',
    VERCEL_TOKEN: 'DO_NOT_FORWARD',
  };
  try {
    const worker = await import(
      'data:text/javascript;base64,' + Buffer.from(code.outputFiles[0].contents).toString('base64')
    );
    assert.equal(
      await worker.startGenerationSandbox('owner', 'task', '2026-09-27T00:00:00.000Z'),
      null,
    );
    assert.equal(await worker.startGenerationSandbox('owner', 'task'), null);
    assert.equal(f.created.length, 0);
    const handle = await worker.startGenerationSandbox('owner', 'task', '2026-09-28T00:00:00.000Z');
    assert.deepEqual(handle, { sandboxName: 'test-sandbox', commandId: 'cmd' });
    assert.equal(f.created[0].timeout, 1800000);
    assert.equal(f.created[0].persistent, false);
    assert.deepEqual(f.created[0].networkPolicy, {
      allow: ['db.neon.tech', 'provider.example.com'],
    });
    assert.equal(f.commands[0].detached, true);
    assert.doesNotMatch(JSON.stringify([f.created, f.commands]), /PRIVATE_|DO_NOT_FORWARD/);
    const task = JSON.parse(f.files[1].content.toString());
    assert.equal(task.kind, 'signal-generation');
    assert.equal(task.queuedAt, '2026-09-28T00:00:00.000Z');
    assert.equal(task.env.HZENSE_AI_KEYRING, 'PRIVATE_KEYRING');
    assert.doesNotMatch(JSON.stringify(task), /DO_NOT_FORWARD/);
    assert.equal(await worker.pollGenerationSandbox(handle), 'running');
    f.exit = 75;
    assert.equal(await worker.pollGenerationSandbox(handle), 'busy');
    f.exit = 1;
    assert.equal(await worker.pollGenerationSandbox(handle), 'finished');
    assert.ok(f.gets.every((get) => get.resume === false));
    assert.equal(f.commands.length, 1);
    assert.equal(f.observations, 3);
    await worker.stopGenerationSandbox(handle);
    assert.equal(f.stops, 1);
    f.status = 'completed';
    assert.equal(
      await worker.startGenerationSandbox('owner', 'task', '2026-09-28T00:00:00.000Z'),
      null,
    );
    assert.equal(f.created.length, 1);
    f.status = 'pending';
    const launch = () => worker.startGenerationSandbox('owner', 'task', '2026-09-28T00:00:00.000Z');
    f.busy = true;
    assert.equal(await launch(), 'busy');
    f.busy = false;
    f.readFails = true;
    assert.equal(await launch(), 'setup_failed');
    assert.equal(f.created.length, 1, 'no allocation while waiting on capacity or storage');
    f.readFails = false;
    f.createFails = true;
    assert.equal(await launch(), 'setup_failed');
    f.createFails = false;
    f.writeFails = true;
    assert.equal(await launch(), 'setup_failed');
    assert.equal(f.commands.length, 1, 'setup failure did not send a command');
    assert.equal(f.stops, 2, 'dispose a sandbox with incomplete files');
    f.writeFails = false;
    f.fail = true;
    await assert.rejects(
      worker.startGenerationSandbox('owner', 'task', '2026-09-28T00:00:00.000Z'),
      /generation_dispatch_failed/,
    );
    assert.equal(f.stops, 2, 'a command with unknown outcome must be left alone');
    f.fail = false;
    const enrichment = await worker.startCandidateEnrichmentSandbox('owner', 'enrichment');
    assert.deepEqual(enrichment, { sandboxName: 'test-sandbox', commandId: 'cmd' });
    assert.equal(JSON.parse(f.files[1].content.toString()).kind, 'candidate-enrichment');
  } finally {
    process.env = old;
    delete globalThis.__sandboxTest;
  }
});
