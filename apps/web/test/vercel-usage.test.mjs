import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readLocalVercelUsage } from '../lib/vercel-usage-local.ts';
import { URL } from 'node:url';
import { parse } from 'yaml';
import { parseVercelUsage, staleVercelUsage } from '../lib/vercel-usage.ts';
import { createVercelUsageHandler } from '../lib/vercel-usage-handlers.ts';

const now = Date.parse('2026-03-16T08:00:00.001Z');
const origin = 'https://admin.example.com';
const secret = 'a'.repeat(48);
function report() {
  return {
    plan: 'hobby',
    context: 'example-team',
    ignored: 'never-store',
    period: { from: '2026-02-14T08:00:00.000Z', to: new Date(now).toISOString() },
    allowances: [
      ['cdn-requests', 'requests', 100, 125],
      ['function-invocations', 'invocations', 0, 200],
      ['fast-origin-transfer', 'GB', 0.001, 10],
      ['active-cpu', 'hours', 5, 4],
      ['provisioned-memory', 'GB Hrs', 1, 5],
      ['fast-data-transfer', 'GB', 10, 100],
    ].map(([product, unit, used, limit]) => ({
      product,
      unit,
      used,
      limit,
      period: 'rolling_30_days',
      percentUsed: 0,
      private: 'never-store',
    })),
  };
}

// Paid CLI output has no plan marker; included and metered rows can share a slug.
function paidReport() {
  const { context, period } = report();
  return {
    context,
    period,
    costUnit: 'USD',
    totals: { cost: 15.125 },
    creditBalance: { private: 'never-store' },
    services: [
      {
        product: 'active-cpu',
        quantity: 1_800_000,
        unit: 'millisecond',
        cost: 0.125,
        included: false,
        category: 'usage',
        name: 'never-store',
      },
      {
        product: 'active-cpu',
        quantity: 1,
        unit: 'hour',
        cost: 0,
        included: true,
        category: 'usage',
      },
      {
        product: 'fast-data-transfer',
        quantity: 2_000_000_000,
        unit: 'byte',
        cost: 0,
        included: true,
        category: 'usage',
      },
      { product: 'function-invocations', quantity: 35, cost: 0, included: true, category: 'usage' },
      {
        product: 'pro',
        quantity: 1,
        unit: 'licenses',
        cost: 15,
        included: false,
        category: 'subscription',
      },
    ],
  };
}

test('paid USD services retain actual units and costs without inventing Hobby limits or exposing the bill', () => {
  const sample = parseVercelUsage(paidReport(), now);
  assert.equal(sample.plan, 'paid');
  assert.equal(sample.services.length, 4);
  assert.deepEqual(
    sample.services.map((r) => [r.product, r.included, r.quantity, r.unit, r.cost]),
    [
      ['active-cpu', false, 0.5, 'hours', 0.125],
      ['active-cpu', true, 1, 'hours', 0],
      ['fast-data-transfer', true, 2, 'GB', 0],
      ['function-invocations', true, 35, 'invocations', 0],
    ],
  );
  assert.doesNotMatch(
    JSON.stringify(sample),
    /never-store|creditBalance|totals|allowances|limit|licenses/,
  );
  assert.deepEqual(parseVercelUsage(sample, now), sample);
});

test('rejects unknown, mixed, duplicate and unpriced paid reports', () => {
  const base = paidReport();
  for (const invalid of [
    { plan: 'unknown' },
    { totals: undefined },
    { costUnit: 'managed_infrastructure_units' },
    { allowances: [] },
    { services: [] },
    { services: [base.services.at(-1)] },
    { services: [...base.services, base.services[0]] },
    { period: { ...base.period, to: new Date(now + 86400_000).toISOString() } },
  ])
    assert.throws(() => parseVercelUsage({ ...base, ...invalid }, now));
  for (const row of [
    { unit: 'byte' },
    { unit: '__proto__' },
    { quantity: -1 },
    { quantity: Infinity },
    { included: 'false' },
    { cost: null },
    { cost: NaN },
    { category: 'subscription' },
  ])
    assert.throws(() =>
      parseVercelUsage({ ...base, services: [{ ...base.services[0], ...row }] }, now),
    );
});

test('rolling team usage uses only official units and quantities, including zero and overages', () => {
  const snapshot = parseVercelUsage(report(), now);
  assert.equal(snapshot.allowances[0].product, 'active-cpu');
  assert.equal(snapshot.allowances[0].used, 5);
  assert.equal(snapshot.allowances.at(-1).used, 0);
  assert.doesNotMatch(JSON.stringify(snapshot), /never-store|percentUsed/);
  assert.deepEqual(parseVercelUsage(snapshot, now), snapshot);
  assert.equal(staleVercelUsage(snapshot, now + 24 * 3600000), false);
  assert.equal(staleVercelUsage(snapshot, now + 31 * 3600000), true);
});

test('rejects unsupported teams, bad or missing counters, dates, duplicates and incompatible units', () => {
  for (const invalid of [
    { context: '../bad' },
    { plan: 'pro' },
    { period: { ...report().period, from: '2026-02-13T08:00:00.000Z' } },
    { allowances: report().allowances.slice(1) },
    { allowances: [...report().allowances, report().allowances[1]] },
  ])
    assert.throws(() => parseVercelUsage({ ...report(), ...invalid }, now));
  assert.throws(() => parseVercelUsage(report(), now - 65000));
  for (const invalid of [
    { unit: 'bytes' },
    { used: null },
    { used: -1 },
    { used: 0.01 },
    { used: NaN },
    { limit: 0 },
    { limit: Infinity },
    { period: 'month' },
  ]) {
    const data = report();
    Object.assign(data.allowances[0], invalid);
    assert.throws(() => parseVercelUsage(data, now));
  }
});

function post(headers = {}, data = report(), query = '') {
  return new globalThis.Request(origin + '/api/admin/vercel-usage' + query, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json', ...headers },
    body: JSON.stringify(data),
  });
}

test('separate admin and machine authentication, conditional writes, no raw import retained', async () => {
  let session;
  let stored = null;
  let writes = 0;
  const store = () => ({
    team: 'example-team',
    read: async () => stored,
    compareAndSwap: async (history, version) => {
      assert.equal(version, stored?.version ?? null);
      writes++;
      stored = { history, version: 'v' + writes };
      return true;
    },
  });
  const admin = createVercelUsageHandler(
    { authenticate: async () => session, origin: () => origin },
    store,
  );
  const automatic = createVercelUsageHandler({ secret: () => secret }, store);
  const headers = { authorization: 'Bearer ' + secret };
  assert.equal((await admin(post(headers))).status, 401);
  session = { user: { id: 'admin' } };
  assert.equal((await admin(post({ origin: 'https://other.invalid' }))).status, 403);
  assert.equal((await admin(post({ 'sec-fetch-site': 'cross-site' }))).status, 403);
  assert.equal((await automatic(post())).status, 401);
  for (const invalid of [undefined, 'short', ' '.repeat(48), 'b'.repeat(513)]) {
    const disabled = createVercelUsageHandler({ secret: () => invalid }, store);
    assert.equal((await disabled(post({ authorization: 'Bearer ' + invalid }))).status, 401);
  }
  assert.equal((await automatic(post({ authorization: 'Bearer ' + 'b'.repeat(48) }))).status, 401);
  assert.equal((await automatic(post(headers, report(), '?token=wrong'))).status, 400);
  assert.equal(
    (await automatic(post(headers, { ...report(), extra: 'x'.repeat(20000) }))).status,
    400,
  );
  assert.equal((await admin(post({}, { ...report(), context: 'wrong-team' }))).status, 409);
  assert.equal(writes, 0);
  const result = await automatic(post(headers));
  assert.deepEqual(await result.json(), { status: 'saved' });
  assert.match(result.headers.get('cache-control'), /no-store/);
  assert.doesNotMatch(JSON.stringify(stored), /never-store/);
  assert.equal((await admin(post())).status, 409);
  const newer = report();
  newer.period.to = new Date(now + 5).toISOString();
  assert.equal((await admin(post({}, { ...newer, context: 'other' }))).status, 409);
  assert.equal((await admin(post({}, newer))).status, 200);
  assert.equal(writes, 2);
  assert.equal((await automatic(post(headers))).status, 409);
});

test('a missing store or a concurrent write cannot be mistaken for a saved snapshot', async () => {
  const headers = { authorization: 'Bearer ' + secret };
  const receive = (store) => createVercelUsageHandler({ secret: () => secret }, () => store);
  assert.equal((await receive(null)(post(headers))).status, 503);
  const conflict = receive({
    team: 'example-team',
    read: async () => null,
    compareAndSwap: async () => false,
  });
  assert.equal((await conflict(post(headers))).status, 409);
});

test('storage failures suppress private errors', async () => {
  const receive = createVercelUsageHandler({ secret: () => secret }, () => ({
    team: 'example-team',
    read: async () => {
      throw new Error('never-show');
    },
  }));
  const result = await receive(post({ authorization: 'Bearer ' + secret }));
  assert.equal(result.status, 503);
  assert.deepEqual(await result.json(), { error: 'storage_unavailable' });
});

test('opt-in Action separates credential scopes and never checks out code', async () => {
  const workflow = parse(
    await readFile(new URL('../../../.github/workflows/vercel-usage.yml', import.meta.url), 'utf8'),
  );
  const { steps, if: guard } = workflow.jobs.sample;
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.deepEqual(workflow.jobs.sample.permissions, {});
  assert.match(guard, /refs\/heads\/main/);
  assert.match(guard, /VERCEL_USAGE_MONITOR_ENABLED == 'true'/);
  assert.equal(steps.length, 4);
  assert.match(steps[0].uses, /^actions\/setup-node@[0-9a-f]{40}$/);
  assert.equal(steps[0].env, undefined);
  assert.equal(steps[1].env, undefined);
  assert.match(steps[1].run, /vercel@69\.8\.0/);
  assert.deepEqual(Object.keys(steps[2].env), ['TEAM', 'VERCEL_TOKEN']);
  assert.doesNotMatch(steps[2].run, /--token\b/);
  assert.match(steps[2].run, /env -u VERCEL_TOKEN jq/);
  assert.match(steps[2].run, /--since 30d/);
  assert.deepEqual(Object.keys(steps[3].env), ['SECRET']);
  assert.match(steps[2].run, /\.context == env\.TEAM/);
  assert.match(steps[3].run, /https:\/\/hzense\.com\/api\/internal\/vercel-usage/);
});

test('the actual Actions filter sends only the selected metrics for both plans', (t) => {
  if (spawnSync('jq', ['--version']).error?.code === 'ENOENT') return t.skip('jq not installed');
  return readFile(
    new URL('../../../.github/workflows/vercel-usage.yml', import.meta.url),
    'utf8',
  ).then((text) => {
    const step = parse(text).jobs.sample.steps[2];
    const filter = step.run.match(/jq -e '([\s\S]+)' >/)[1];
    const run = (data) =>
      spawnSync('jq', ['-e', filter], {
        input: JSON.stringify(data),
        encoding: 'utf8',
        env: { TEAM: 'example-team' },
      });
    for (const input of [report(), paidReport()]) {
      const result = run(input);
      assert.equal(result.status, 0, result.stderr);
      assert.doesNotMatch(result.stdout, /never-store|creditBalance|totals|licenses/);
      assert.deepEqual(
        parseVercelUsage(JSON.parse(result.stdout), now),
        parseVercelUsage(input, now),
      );
      assert.notEqual(run({ ...input, context: 'other-team' }).status, 0);
    }
    assert.notEqual(run({ ...paidReport(), costUnit: 'EUR' }).status, 0);
  });
});

test('local dashboard only reads a private, bounded CLI export in local state', async (t) => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'usage-dashboard-')));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, '.hzense-local');
  const file = join(root, 'vercel-usage.json');
  await mkdir(root, { mode: 0o700 });
  assert.equal(await readLocalVercelUsage(root), null);
  await assert.rejects(readLocalVercelUsage(parent));
  await writeFile(file, JSON.stringify(report()), { mode: 0o600 });
  assert.deepEqual(await readLocalVercelUsage(root), parseVercelUsage(report(), now));
  await chmod(file, 0o644);
  await assert.rejects(readLocalVercelUsage(root));
  await chmod(file, 0o600);
  await writeFile(file, ' '.repeat(16500));
  await assert.rejects(readLocalVercelUsage(root));
  await rm(file);
  const external = join(parent, 'other.json');
  await writeFile(external, JSON.stringify(report()), { mode: 0o600 });
  await symlink(external, file);
  await assert.rejects(readLocalVercelUsage(root));
});
