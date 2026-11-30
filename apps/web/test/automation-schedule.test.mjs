import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { URL } from 'node:url';
import { setImmediate } from 'node:timers';
import { transform } from 'esbuild';

const source = await readFile(
  new URL('../workflows/automation-schedule.ts', import.meta.url),
  'utf8',
);
const { code } = await transform(source, { loader: 'ts', format: 'cjs', target: 'node22' });

function fixture({ reject = false } = {}) {
  const ids = Array.from({ length: 12 }, (_, n) => String(n + 1));
  const prepared = [],
    started = [],
    cursors = [];
  const cutoff = '2026-11-30T01:00:00.000Z';
  let active = 0,
    maxConcurrent = 0;
  const page = (from) => {
    const group = ids.slice(from, from + 5);
    return {
      configs: group.map((id) => ({ id, revision: 1 })),
      next: from + 5 < ids.length ? { id: group.at(-1), dueAt: cutoff } : null,
    };
  };
  const mod = { exports: {} };
  const services = {
    workflow: { getStepMetadata: () => ({ stepId: 'durable-fixture-step' }) },
    '../lib/server/automation-schedule': {
      async readScheduledPage(at, cursor) {
        cursors.push(cursor.id);
        assert.equal(at, cutoff);
        return page(ids.indexOf(cursor.id) + 1);
      },
      async prepareScheduledRun(plan, at, preparationId) {
        assert.equal(preparationId, 'durable-fixture-step');
        prepared.push(plan.id);
        assert.equal(at, cutoff);
        active++;
        maxConcurrent = Math.max(maxConcurrent, active);
        await new Promise((resolve) => setImmediate(resolve));
        active--;
        if (reject && plan.id === '2') return { outcome: 'not_ready' };
        if (reject && plan.id === '3') throw new Error('private detail');
        if (reject && plan.id === '4')
          throw Object.assign(new Error('private detail'), { code: 'invalid_request' });
        return { outcome: 'queued', id: plan.id, owner: 'fixture' };
      },
    },
    '../lib/server/automation': {
      async dispatchAutomationRun(_owner, id) {
        started.push(id);
        if (reject && id === '7')
          throw Object.assign(new Error('private detail'), { code: 'insight_topic_not_tracked' });
      },
    },
  };
  new Function('module', 'require', code)(mod, (id) => services[id]);
  return {
    run: () => mod.exports.automationScheduleWorkflow(cutoff, page(0)),
    ids,
    prepared,
    started,
    cursors,
    maxConcurrent: () => maxConcurrent,
  };
}

test('one daily tick drains twelve due schedules in three bounded pages', async () => {
  const f = fixture();
  assert.deepEqual(await f.run(), {
    batches: 3,
    examined: 12,
    dispatched: 12,
    failed: 0,
    outcomes: { dispatched: 12 },
  });
  assert.deepEqual(f.cursors, ['5', '10']);
  assert.deepEqual(f.started, f.ids);
  assert.equal(f.maxConcurrent(), 1);
});

test('isolates per-config failure, dispatches later pages and reports safe counts', async () => {
  const f = fixture({ reject: true });
  await assert.rejects(f.run(), (error) => {
    const report = JSON.parse(error.message.slice('automation_schedule_partial: '.length));
    assert.deepEqual(report, {
      batches: 3,
      examined: 12,
      dispatched: 8,
      failed: 3,
      outcomes: {
        dispatched: 8,
        not_ready: 1,
        step_failed: 1,
        invalid_request: 1,
        insight_topic_not_tracked: 1,
      },
    });
    return true;
  });
  assert.deepEqual(f.prepared, f.ids);
  assert.ok(f.started.includes('12'));
});

test('production Cron authenticates, distinguishes empty, accepted and unavailable dispatches', async () => {
  const route = await readFile(
    new URL('../app/api/cron/automation/route.ts', import.meta.url),
    'utf8',
  );
  const { code } = await transform(route, { loader: 'ts', format: 'cjs', target: 'node22' });
  let reads = 0;
  let starts = 0;
  let configs = [];
  let startFails = false;
  const secret = 'scheduler-fixture-secret-at-least-24';
  const services = {
    '@/lib/server/automation-schedule': {
      async readScheduledPage() {
        reads++;
        return { configs, next: null };
      },
    },
    '@/workflows/automation-schedule': { automationScheduleWorkflow() {} },
    'workflow/api': {
      async start() {
        starts++;
        if (startFails) throw new Error('private failure');
        return { runId: 'wf-test' };
      },
    },
  };
  const mod = { exports: {} };
  new Function('module', 'require', 'process', code)(mod, (id) => services[id], {
    env: { CRON_SECRET: secret },
  });
  const call = (auth) =>
    mod.exports.GET(
      new globalThis.Request('https://example.test/api/cron/automation', {
        headers: { authorization: `Bearer ${auth}` },
      }),
    );
  assert.equal((await call('wrong')).status, 401);
  assert.equal(reads, 0);
  assert.equal((await call(secret)).status, 200);
  assert.equal(starts, 0);
  configs = [{ id: 'one', revision: 1 }];
  const accepted = await call(secret);
  assert.equal(accepted.status, 202);
  assert.deepEqual(await accepted.json(), { status: 'accepted', schedulerRunId: 'wf-test' });
  startFails = true;
  const failed = await call(secret);
  assert.equal(failed.status, 503);
  assert.deepEqual(await failed.json(), { error: 'unavailable' });
});
