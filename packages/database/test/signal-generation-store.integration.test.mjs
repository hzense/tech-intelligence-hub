import { readFile } from 'node:fs/promises';
import process from 'node:process';
import { randomUUID } from 'node:crypto';
import { URL } from 'node:url';
import pg from 'pg';
import {
  REJECTED_CANDIDATES_REASON,
  GENERATION_RESOURCES_CONTRACT,
  assessGeneratedCandidates,
} from '../../ingestion/src/signal-generation-contract.mjs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { validateConnectionTarget } from '../src/connection-policy.mjs';
import {
  createSignalGeneration,
  deleteSignalGeneration,
  getSignalGeneration,
  getSignalGenerationDailyUsage,
  getSignalGenerationDisplay,
  listSignalGenerationDisplays,
  readSignalGenerationProgress,
  readSignalGenerationQueueState,
  listSignalGenerations,
  claimSignalGeneration,
  finishSignalGeneration,
  cancelSignalGeneration,
  queueSignalGeneration,
  updateSignalGenerationProgress,
  failQueuedSignalGeneration,
  resolveQueuedSignalGeneration,
  signalGenerationSourceHash,
} from '../src/signal-generation-store.mjs';
import {
  signalGenerationChecks,
  signalGenerationIdentityPredicates,
} from '../src/signal-generation-catalog.mjs';
import { canonicalPublicationControlCheck } from '../src/signal-publication-control-catalog.mjs';
import {
  assertGenerationRole,
  signalGenerationRoleColumns,
} from '../src/signal-generation-role.mjs';

const adminUrl = process.env.MIGRATION_TEST_ADMIN_URL;
const { structuredClone } = globalThis;
if (adminUrl) validateConnectionTarget({ connectionString: adminUrl, profile: 'local-test' });
const suite = adminUrl ? describe.sequential : describe.skip;
const name = `hzense_generation_${process.pid}_${Date.now()}`;
const owner = 'test-generation-owner';
let admin, pool, rolePool;
let createdRole = false;
let databaseCreated = false;
const isolatedDatabases = [];
const baseDdl = await readFile(
  new URL('../../../db/migrations/0015_signal_generation.sql', import.meta.url),
  'utf8',
);
const identityDdl =
  baseDdl +
  (await readFile(
    new URL('../../../db/migrations/0016_generation_cancelled_recreation.sql', import.meta.url),
    'utf8',
  ));
const ddl =
  identityDdl +
  (await readFile(
    new URL('../../../db/migrations/0018_generation_task_visibility.sql', import.meta.url),
    'utf8',
  )) +
  (await readFile(
    new URL('../../../db/migrations/0019_generation_progress.sql', import.meta.url),
    'utf8',
  ));
function input(overrides = {}) {
  const source = {
    classification: 'private',
    fragments: [{ id: 'fragment-1', text: 'Synthetic source', locator: { paragraph: 1 } }],
  };
  const connection = {
    id: randomUUID(),
    revision: 1,
    protocol: 'openai-compatible',
    base_url: 'https://provider.example/v1',
    settings: {},
  };
  const profile = {
    id: randomUUID(),
    revision: 1,
    stages: { extract: { connection_id: connection.id, connection_revision: 1 } },
  };
  return {
    pool,
    owner,
    request: {
      id: randomUUID(),
      batchId: randomUUID(),
      itemId: randomUUID(),
      sourceFence: 1,
      sourceHash: signalGenerationSourceHash(source),
      profileId: profile.id,
      profileRevision: 1,
    },
    snapshot: { source, profile, connection },
    configuration: {
      version: 'test-v1',
      reserveMicrousd: 10,
      batchLimitMicrousd: 100,
      dailyLimitMicrousd: 100,
    },
    ...overrides,
  };
}
const args = (run) => ({
  pool,
  owner,
  id: run.id,
  currentLimits: { batchLimitMicrousd: 100, dailyLimitMicrousd: 100 },
});
const result = {
  classification: 'private',
  candidates: [{ title: 'Synthetic candidate' }],
  usage: { input_tokens: 1, output_tokens: 1 },
};
async function claimed(value = input()) {
  const run = await createSignalGeneration(value);
  return (await claimSignalGeneration(args(run))).run;
}
function uncertainCommit(basePool) {
  return {
    connect: async () => {
      const client = await basePool.connect();
      return {
        query: async (text, values) => {
          const answer = await client.query(text, values);
          if (text === 'COMMIT') throw new Error('synthetic lost commit reply');
          return answer;
        },
        release: () => client.release(),
      };
    },
  };
}
suite('private AI generation PostgreSQL ledger', () => {
  it('local mock and real ledgers preserve independent budgets; production still counts everything', async () => {
    const make = async (version) => {
      const value = input();
      value.configuration = { ...value.configuration, version, reserveMicrousd: 100 };
      return createSignalGeneration(value);
    };
    const mock = await make('local-simulation-v1');
    const m = await claimSignalGeneration({ ...args(mock), budgetMode: 'local-mock' });
    await finishSignalGeneration({
      ...args(mock),
      token: m.run.lease_token,
      outcome: 'failed',
      errorCode: 'provider_failed',
    });
    const real = await make('local-real-ai-v1');
    const r = await claimSignalGeneration({ ...args(real), budgetMode: 'local-real' });
    expect(r.claimed).toBe(true);
    await finishSignalGeneration({
      ...args(real),
      token: r.run.lease_token,
      outcome: 'failed',
      errorCode: 'provider_failed',
    });
    for (const budgetMode of ['local-mock', 'local-real']) {
      expect(await getSignalGenerationDailyUsage({ pool, owner, budgetMode })).toMatchObject({
        charged_microusd: '100',
        budget_used_microusd: '100',
      });
      const next = await make(
        budgetMode === 'local-mock' ? 'local-simulation-v1' : 'local-real-ai-v1',
      );
      await expect(claimSignalGeneration({ ...args(next), budgetMode })).rejects.toMatchObject({
        code: 'budget_exceeded',
      });
    }
    expect(await getSignalGenerationDailyUsage({ pool, owner })).toMatchObject({
      charged_microusd: '200',
      budget_used_microusd: '200',
    });
    const production = await make('private-candidate-v1');
    await expect(claimSignalGeneration(args(production))).rejects.toMatchObject({
      code: 'budget_exceeded',
    });
  });
  beforeAll(async () => {
    if (process.env.RUNTIME_READER_TEST_ISOLATED_CLUSTER !== '1')
      throw new Error('Generation role tests require an explicitly isolated disposable cluster');
    admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    if (
      (await admin.query("SELECT 1 FROM pg_roles WHERE rolname='hzense_generation_admin'")).rowCount
    )
      throw new Error('Refusing to modify pre-existing fixture role hzense_generation_admin');
    await admin.query(`CREATE DATABASE "${name}" TEMPLATE template0 ENCODING 'UTF8'`);
    databaseCreated = true;
    const url = new URL(adminUrl);
    url.pathname = `/${name}`;
    pool = new pg.Pool({ connectionString: url.toString(), max: 5 });
    await pool.query(ddl);
  });
  beforeEach(async () => {
    await pool.query('TRUNCATE public.signal_generation_runs');
  });
  it('reads saved candidates without snapshots for display while retaining full execution and evidence records', async () => {
    const task = await claimed();
    await finishSignalGeneration({
      ...args(task),
      token: task.lease_token,
      outcome: 'completed',
      result,
      chargedMicrousd: 3,
    });
    const full = await getSignalGeneration({ ...args(task), readOnly: true });
    const detail = await getSignalGenerationDisplay(args(task));
    const rows = await listSignalGenerationDisplays({ pool, owner, batchId: task.batch_id });
    expect(rows).toEqual([detail]);
    expect(detail.result).toEqual(full.result);
    expect(detail.generation_version).toBe(full.generation_version);
    expect(detail.automatic_publication).toBe(false);
    expect(detail.charged_microusd).toBe(full.charged_microusd);
    expect(detail).not.toHaveProperty('snapshot');
    expect(detail).not.toHaveProperty('configuration');
    expect(detail).not.toHaveProperty('lease_token');
    expect(full.snapshot.source.fragments[0].text).toBe('Synthetic source');
    expect(full.configuration.reserveMicrousd).toBe(10);
    await expect(
      getSignalGenerationDisplay({ ...args(task), owner: 'other-owner' }),
    ).rejects.toMatchObject({ code: 'not_found' });
    expect(await listSignalGenerationDisplays({ pool, owner: 'other-owner' })).toEqual([]);
    await deleteSignalGeneration(args(task));
    await expect(getSignalGenerationDisplay(args(task))).rejects.toMatchObject({
      code: 'not_found',
    });
    expect(await listSignalGenerationDisplays({ pool, owner })).toEqual([]);
  });
  it('reads bounded owner-scoped progress without exposing source, results or expiring leases', async () => {
    const task = await createSignalGeneration(input());
    const second = await createSignalGeneration(input());
    const claimed = await claimSignalGeneration(args(task));
    await pool.query(
      "UPDATE public.signal_generation_runs SET lease_until=clock_timestamp()-interval '1 minute' WHERE id=$1",
      [task.id],
    );
    const [progress] = await readSignalGenerationProgress({
      pool,
      owner,
      ids: [task.id, task.id],
    });
    expect(progress.id).toBe(task.id);
    expect(progress.status).toBe('running');
    expect(progress.progress_phase).toBe('preparing');
    expect(progress.reserved_microusd).toBe(claimed.run.reserved_microusd);
    expect(progress).not.toHaveProperty('snapshot');
    expect(progress).not.toHaveProperty('result');
    expect(progress).not.toHaveProperty('configuration');
    expect(progress).not.toHaveProperty('lease_token');
    const legacy = await readSignalGenerationProgress({
      pool,
      owner,
      ids: [task.id],
      legacyReadOnly: true,
    });
    expect(legacy[0].progress_phase).toBeNull();
    expect(legacy[0].progress_at).toBeNull();
    expect(legacy[0].started_at).toBeNull();
    await expect(
      readSignalGenerationProgress({
        pool,
        owner: 'other-owner',
        ids: [task.id],
      }),
    ).rejects.toMatchObject({ code: 'not_found' });
    await deleteSignalGeneration(args(second));
    await expect(
      readSignalGenerationProgress({
        pool,
        owner,
        ids: [task.id, second.id],
      }),
    ).rejects.toMatchObject({ code: 'not_found' });
    const saved = await getSignalGeneration({ ...args(task), readOnly: true });
    expect(saved.status).toBe('running');
    expect(saved.error_code).toBeNull();
    expect(saved.reserved_microusd).toBe(claimed.run.reserved_microusd);
  });
  it('derives the pinned automatic policy as a boolean without returning its source snapshot', async () => {
    const value = input();
    value.snapshot.publication = {
      mode: 'automatic',
      policy: 'auto-publication-v1',
      sourceUrls: ['https://example.com/news'],
    };
    const task = await createSignalGeneration(value);
    const detail = await getSignalGenerationDisplay(args(task));
    expect(detail.automatic_publication).toBe(true);
    expect(detail).not.toHaveProperty('snapshot');
    expect(JSON.stringify(detail)).not.toContain('https://example.com/news');
    expect((await listSignalGenerationDisplays({ pool, owner }))[0].automatic_publication).toBe(
      true,
    );
  });
  it('queues without spending and fences monotonic progress across duplicate delivery and completion', async () => {
    const task = await createSignalGeneration(input());
    const args = { pool, owner, id: task.id };
    await expect(queueSignalGeneration({ ...args, owner: 'another-owner' })).rejects.toThrow();
    const queued = await queueSignalGeneration(args);
    expect(queued.status).toBe('pending');
    expect(queued.progress_phase).toBe('queued');
    expect(Number(queued.reserved_microusd)).toBe(0);
    const claim = await claimSignalGeneration({
      ...args,
      queuedAt: queued.progress_at.toISOString(),
      currentLimits: { batchLimitMicrousd: 5000000, dailyLimitMicrousd: 10000000 },
    });
    expect(claim.claimed).toBe(true);
    expect(claim.run.progress_phase).toBe('preparing');
    expect(new Date(claim.run.lease_until) - new Date(claim.run.started_at)).toBeGreaterThan(
      1800000,
    );
    const duplicate = await claimSignalGeneration({
      ...args,
      currentLimits: { batchLimitMicrousd: 5000000, dailyLimitMicrousd: 10000000 },
    });
    expect(duplicate.claimed).toBe(false);
    const progress = { ...args, token: claim.run.lease_token };
    await expect(
      updateSignalGenerationProgress({ ...progress, token: randomUUID(), phase: 'generating' }),
    ).rejects.toThrow('stale_attempt');
    await updateSignalGenerationProgress({ ...progress, phase: 'generating' });
    await updateSignalGenerationProgress({ ...progress, phase: 'validating' });
    await expect(
      updateSignalGenerationProgress({ ...progress, phase: 'generating' }),
    ).rejects.toThrow('stale_attempt');
    await failQueuedSignalGeneration(args);
    expect((await getSignalGeneration({ ...args, readOnly: true })).status).toBe('running');
    await finishSignalGeneration({
      ...progress,
      outcome: 'failed',
      errorCode: 'synthetic_failure',
    });
    await expect(updateSignalGenerationProgress({ ...progress, phase: 'saving' })).rejects.toThrow(
      'stale_attempt',
    );
  });
  it('fences superseded dispatches, including late failures and concurrent claims', async () => {
    const task = await createSignalGeneration(input());
    const owned = args(task);
    const first = await queueSignalGeneration(owned);
    const second = await queueSignalGeneration(owned);
    const a = { ...owned, queuedAt: first.progress_at.toISOString() };
    const b = { ...owned, queuedAt: second.progress_at.toISOString() };
    expect(new Date(b.queuedAt).getTime()).toBeGreaterThan(new Date(a.queuedAt).getTime());
    expect(await readSignalGenerationQueueState(a)).toBe('stale');
    expect(await readSignalGenerationQueueState({ ...b, owner: 'other' })).toBe('stale');
    expect(await readSignalGenerationQueueState(b)).toBe('ready');
    await failQueuedSignalGeneration(a);
    await failQueuedSignalGeneration(owned); // Legacy dispatch has no authority.
    expect((await getSignalGeneration({ ...owned, readOnly: true })).status).toBe('pending');
    expect((await claimSignalGeneration(a)).claimed).toBe(false);
    expect((await claimSignalGeneration(owned)).claimed).toBe(false);
    const claims = await Promise.all([claimSignalGeneration(b), claimSignalGeneration(b)]);
    expect(claims.filter((claim) => claim.claimed)).toHaveLength(1);
    expect(await readSignalGenerationQueueState(b)).toBe('stale');
    await failQueuedSignalGeneration(b);
    expect((await getSignalGeneration({ ...owned, readOnly: true })).status).toBe('running');
  });
  it('only the current queued dispatch can record a confirmed failure', async () => {
    const task = await createSignalGeneration(input());
    const queued = await queueSignalGeneration(args(task));
    await failQueuedSignalGeneration({ ...args(task), queuedAt: queued.progress_at.toISOString() });
    expect((await getSignalGeneration({ ...args(task), readOnly: true })).status).toBe('failed');
  });
  it('records a pre-claim budget refusal only for its own queue and preserves it on cleanup', async () => {
    const task = await createSignalGeneration(input());
    const first = await queueSignalGeneration(args(task));
    const current = await queueSignalGeneration(args(task));
    const request = { ...args(task), queuedAt: current.progress_at.toISOString() };
    const refusal = { ...request, errorCode: 'budget_exceeded' };
    await failQueuedSignalGeneration({ ...refusal, queuedAt: first.progress_at.toISOString() });
    await expect(
      claimSignalGeneration({
        ...request,
        currentLimits: { batchLimitMicrousd: 9, dailyLimitMicrousd: 100 },
      }),
    ).rejects.toMatchObject({ code: 'budget_exceeded' });
    await failQueuedSignalGeneration(refusal);
    await failQueuedSignalGeneration(request);
    const resolved = await resolveQueuedSignalGeneration(request);
    expect(resolved).toEqual({
      ...current,
      status: 'failed',
      error_code: 'budget_exceeded',
      finished_at: expect.any(Date),
    });
    expect((await claimSignalGeneration(request)).claimed).toBe(false);
    expect(await getSignalGeneration({ ...args(task), readOnly: true })).toEqual(resolved);
  });
  it('resolves a never-claimed dispatch idempotently, retains its ledger, and fences late workers', async () => {
    const task = await createSignalGeneration(input());
    const queued = await queueSignalGeneration(args(task));
    const request = { ...args(task), queuedAt: queued.progress_at.toISOString() };
    const resolved = await resolveQueuedSignalGeneration(request);
    expect(resolved).toEqual({
      ...queued,
      status: 'failed',
      error_code: 'generation_dispatch_failed',
      finished_at: expect.any(Date),
    });
    expect(await resolveQueuedSignalGeneration(request)).toEqual(resolved);
    expect((await claimSignalGeneration(request)).claimed).toBe(false);
    expect(await getSignalGeneration({ ...args(task), readOnly: true })).toEqual(resolved);
  });
  it('does not resolve another owner, a superseded dispatch, or a hidden task', async () => {
    const task = await createSignalGeneration(input());
    const first = await queueSignalGeneration(args(task));
    const request = { ...args(task), queuedAt: first.progress_at.toISOString() };
    await expect(
      resolveQueuedSignalGeneration({ ...request, owner: 'another-owner' }),
    ).rejects.toThrow('not_found');
    const second = await queueSignalGeneration(args(task));
    await expect(resolveQueuedSignalGeneration(request)).rejects.toThrow('stale_attempt');
    expect(await getSignalGeneration({ ...args(task), readOnly: true })).toEqual(second);
    await deleteSignalGeneration(args(task));
    await expect(
      resolveQueuedSignalGeneration({ ...request, queuedAt: second.progress_at.toISOString() }),
    ).rejects.toThrow('not_found');
  });
  it('compares the full database dispatch timestamp instead of rounding to JavaScript milliseconds', async () => {
    const task = await createSignalGeneration(input());
    const queued = await queueSignalGeneration(args(task));
    await pool.query(
      "UPDATE public.signal_generation_runs SET progress_at=progress_at+interval '1 microsecond' WHERE id=$1",
      [task.id],
    );
    await expect(
      resolveQueuedSignalGeneration({ ...args(task), queuedAt: queued.progress_at.toISOString() }),
    ).rejects.toThrow('stale_attempt');
    expect((await getSignalGeneration({ ...args(task), readOnly: true })).status).toBe('pending');
  });
  it.each([
    ['started_at=clock_timestamp()', 'task_active'],
    ["lease_token='00000000-0000-0000-0000-000000000001'", 'task_active'],
    ["lease_until=clock_timestamp()-interval '1 hour'", 'task_active'],
    ['budget_day=current_date', 'task_active'],
    ['reserved_microusd=1', 'task_active'],
    ['charged_microusd=1', 'task_active'],
    ["status='running'", 'task_active'],
    ["status='completed'", 'stale_attempt'],
    ["status='unknown'", 'stale_attempt'],
    ["status='cancelled'", 'stale_attempt'],
    ["status='failed',error_code='generation_invalid_output'", 'stale_attempt'],
  ])('preserves an ineligible database receipt (%s)', async (assignment, code) => {
    const task = await createSignalGeneration(input());
    const queued = await queueSignalGeneration(args(task));
    await pool.query(`UPDATE public.signal_generation_runs SET ${assignment} WHERE id=$1`, [
      task.id,
    ]);
    const before = await getSignalGeneration({ ...args(task), readOnly: true });
    await expect(
      resolveQueuedSignalGeneration({ ...args(task), queuedAt: queued.progress_at.toISOString() }),
    ).rejects.toThrow(code);
    expect(await getSignalGeneration({ ...args(task), readOnly: true })).toEqual(before);
  });
  it('serializes resolution and a concurrent worker claim without erasing a reservation', async () => {
    const task = await createSignalGeneration(input());
    const queued = await queueSignalGeneration(args(task));
    const request = { ...args(task), queuedAt: queued.progress_at.toISOString() };
    const [resolution, claim] = await Promise.allSettled([
      resolveQueuedSignalGeneration(request),
      claimSignalGeneration(request),
    ]);
    expect(claim.status).toBe('fulfilled');
    const saved = await getSignalGeneration({ ...args(task), readOnly: true });
    if (resolution.status === 'fulfilled') {
      expect(claim.value.claimed).toBe(false);
      expect(saved).toEqual(resolution.value);
      expect(saved.reserved_microusd).toBe('0');
    } else {
      expect(claim.value.claimed).toBe(true);
      expect(['stale_attempt', 'task_active']).toContain(resolution.reason.code);
      expect(saved).toEqual(claim.value.run);
      expect(saved.reserved_microusd).toBe('10');
    }
  });
  it('permits an idempotent read after a committed resolution loses its acknowledgment', async () => {
    const task = await createSignalGeneration(input());
    const queued = await queueSignalGeneration(args(task));
    const request = { ...args(task), queuedAt: queued.progress_at.toISOString() };
    await expect(
      resolveQueuedSignalGeneration({ ...request, pool: uncertainCommit(pool) }),
    ).rejects.toThrow('commit_unknown');
    const stored = await getSignalGeneration({ ...args(task), readOnly: true });
    expect(stored.status).toBe('failed');
    expect(await resolveQueuedSignalGeneration(request)).toEqual(stored);
  });
  it('retries an expired running task without requiring deletion or changing its ledger', async () => {
    const value = input();
    const parent = await claimed(value);
    await pool.query(
      "UPDATE signal_generation_runs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",
      [parent.id],
    );
    const child = await createSignalGeneration({
      ...value,
      request: { ...value.request, id: randomUUID() },
      retryOf: parent.id,
    });
    expect(child.status).toBe('pending');
    const old = await getSignalGeneration({ ...args(parent), readOnly: true });
    expect(old.status).toBe('unknown');
    expect(old.deleted_at).toBeNull();
    expect(old.reserved_microusd).toBe(parent.reserved_microusd);
  });
  afterAll(async () => {
    await rolePool?.end();
    await pool?.end();
    if (admin) {
      // All test pools must be closed before cleanup. A forced drop can race a
      // client's graceful shutdown and surface PostgreSQL 57P01 as an
      // unhandled pg event after every assertion has already passed.
      if (databaseCreated) await admin.query(`DROP DATABASE IF EXISTS "${name}"`);
      if (createdRole) await admin.query('DROP ROLE IF EXISTS hzense_generation_admin');
      for (const database of isolatedDatabases) {
        for (const privilege of database.privileges) {
          if (!['CONNECT', 'CREATE', 'TEMPORARY'].includes(privilege))
            throw new Error('Unexpected fixture privilege');
          await admin.query(`GRANT ${privilege} ON DATABASE "${database.name}" TO PUBLIC`);
        }
      }
      await admin.end();
    }
  });
  it('matches real PostgreSQL CHECK expressions to the independent catalog', async () => {
    const rows = (
      await pool.query(
        "SELECT pg_get_constraintdef(oid,false) AS definition FROM pg_constraint WHERE conrelid='public.signal_generation_runs'::regclass AND contype='c'",
      )
    ).rows;
    expect(rows).toHaveLength(signalGenerationChecks.signal_generation_runs.length);
    for (const alternatives of signalGenerationChecks.signal_generation_runs)
      expect(
        rows.some((r) => alternatives.includes(canonicalPublicationControlCheck(r.definition))),
      ).toBe(true);
  });
  it('deletes from history without dropping budget records or permitting another AI call', async () => {
    const value = input();
    const row = await createSignalGeneration(value);
    const claimed = await claimSignalGeneration(args(row));
    await expect(deleteSignalGeneration(args(row))).rejects.toMatchObject({ code: 'task_active' });
    await finishSignalGeneration({
      ...args(row),
      token: claimed.run.lease_token,
      outcome: 'completed',
      result,
    });
    // Completion is terminal even though its original lease timestamp has not elapsed.
    await deleteSignalGeneration(args(row));
    await deleteSignalGeneration(args(row));
    expect(await listSignalGenerations({ pool, owner, readOnly: true })).toEqual([]);
    await expect(getSignalGeneration({ ...args(row), readOnly: true })).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(
      createSignalGeneration({ ...value, request: { ...value.request, id: randomUUID() } }),
    ).rejects.toMatchObject({ code: 'task_deleted' });
    const saved = (
      await pool.query('SELECT charged_microusd FROM public.signal_generation_runs WHERE id=$1', [
        row.id,
      ])
    ).rows[0];
    expect(BigInt(saved.charged_microusd)).toBeGreaterThan(0n);
  });
  it('deletes expired unknown outcomes as failed tasks without releasing costs or admitting replay', async () => {
    const value = input();
    const row = await createSignalGeneration(value);
    const claimed = await claimSignalGeneration(args(row));
    await finishSignalGeneration({
      ...args(row),
      token: claimed.run.lease_token,
      outcome: 'unknown',
      errorCode: 'generation_timeout',
    });
    await expect(deleteSignalGeneration(args(row))).rejects.toMatchObject({ code: 'task_active' });
    await pool.query(
      "UPDATE public.signal_generation_runs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",
      [row.id],
    );
    await expect(deleteSignalGeneration({ ...args(row), owner: 'other' })).rejects.toMatchObject({
      code: 'not_found',
    });
    const before = (
      await pool.query('SELECT * FROM public.signal_generation_runs WHERE id=$1', [row.id])
    ).rows[0];
    await deleteSignalGeneration(args(row));
    await deleteSignalGeneration(args(row));
    expect(await listSignalGenerations({ pool, owner, readOnly: true })).toEqual([]);
    await expect(getSignalGeneration({ ...args(row), readOnly: true })).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(
      createSignalGeneration({ ...value, request: { ...value.request, id: randomUUID() } }),
    ).rejects.toMatchObject({ code: 'task_deleted' });
    const after = (
      await pool.query('SELECT * FROM public.signal_generation_runs WHERE id=$1', [row.id])
    ).rows[0];
    expect(after.deleted_at).not.toBeNull();
    expect({ ...after, deleted_at: null }).toEqual(before);
    const blocked = await createSignalGeneration(
      input({ configuration: { ...value.configuration, dailyLimitMicrousd: 10 } }),
    );
    await expect(claimSignalGeneration(args(blocked))).rejects.toMatchObject({
      code: 'budget_exceeded',
    });
  });
  it('explicit retries preserve deleted completed receipts and deduplicate concurrent requests', async () => {
    const value = input();
    const parent = await claimed(value);
    await finishSignalGeneration({
      ...args(parent),
      token: parent.lease_token,
      outcome: 'completed',
      result,
    });
    await pool.query(
      "UPDATE public.signal_generation_runs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",
      [parent.id],
    );
    await deleteSignalGeneration(args(parent));
    const before = (
      await pool.query('SELECT * FROM public.signal_generation_runs WHERE id=$1', [parent.id])
    ).rows[0];
    const retry = { ...value, request: { ...value.request, id: randomUUID() }, retryOf: parent.id };
    await expect(createSignalGeneration({ ...retry, retryOf: undefined })).rejects.toMatchObject({
      code: 'task_deleted',
      previousId: parent.id,
    });
    await expect(createSignalGeneration({ ...retry, owner: 'other' })).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(
      createSignalGeneration({ ...retry, request: { ...retry.request, itemId: randomUUID() } }),
    ).rejects.toMatchObject({ code: 'request_id_conflict' });
    const [a, b] = await Promise.all([
      createSignalGeneration(retry),
      createSignalGeneration({ ...retry, request: { ...retry.request, id: randomUUID() } }),
    ]);
    expect(a.id).toBe(b.id);
    expect(a.id).not.toBe(parent.id);
    expect(a.status).toBe('pending');
    expect(a.generation_version).toBe(`test-v1/retry/${parent.id}`);
    expect((await createSignalGeneration(retry)).id).toBe(a.id);
    expect(
      (await pool.query('SELECT * FROM public.signal_generation_runs WHERE id=$1', [parent.id]))
        .rows[0],
    ).toEqual(before);
    await expect(
      claimSignalGeneration({
        ...args(a),
        currentLimits: { batchLimitMicrousd: 10, dailyLimitMicrousd: 100 },
      }),
    ).rejects.toMatchObject({ code: 'budget_exceeded' });
    await expect(
      claimSignalGeneration({
        ...args(a),
        currentLimits: { batchLimitMicrousd: 100, dailyLimitMicrousd: 10 },
      }),
    ).rejects.toMatchObject({ code: 'budget_exceeded' });
    expect((await claimSignalGeneration(args(a))).claimed).toBe(true);
    expect((await claimSignalGeneration(args(a))).claimed).toBe(false);
  });
  it('retry requires a terminal predecessor with an expired lease and recovers uncertain create commits', async () => {
    const value = input();
    const parent = await createSignalGeneration(value);
    const retry = { ...value, request: { ...value.request, id: randomUUID() }, retryOf: parent.id };
    await expect(createSignalGeneration(retry)).rejects.toMatchObject({ code: 'task_active' });
    const admission = await claimSignalGeneration(args(parent));
    await expect(createSignalGeneration(retry)).rejects.toMatchObject({ code: 'task_active' });
    await finishSignalGeneration({
      ...args(parent),
      token: admission.run.lease_token,
      outcome: 'unknown',
    });
    await expect(createSignalGeneration(retry)).rejects.toMatchObject({ code: 'task_active' });
    await pool.query(
      "UPDATE public.signal_generation_runs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",
      [parent.id],
    );
    await expect(
      createSignalGeneration({ ...retry, pool: uncertainCommit(pool) }),
    ).rejects.toMatchObject({ code: 'commit_unknown' });
    const recovered = await createSignalGeneration(retry);
    expect(recovered.id).toBe(retry.request.id);
    expect(
      (await pool.query('SELECT count(*) FROM public.signal_generation_runs')).rows[0].count,
    ).toBe('2');
    await expect(createSignalGeneration({ ...retry, retryOf: undefined })).rejects.toMatchObject({
      code: 'request_id_conflict',
    });
  });
  it('explicit automatic retry cannot shed or widen a saved collection date window', async () => {
    const value = input();
    const collection = {
      runId: 'e5d586c2-d573-cc8c-0913-db0e7869fab1',
      windowStart: '2026-10-24T00:00:37.200Z',
      windowEnd: '2026-10-26T00:00:37.200Z',
      sourceUrl: 'https://example.com/news',
      discoveredPublishedAt: '2026-10-24',
    };
    value.snapshot.publication = {
      mode: 'automatic',
      policy: 'auto-publication-v1',
      sourceUrls: [collection.sourceUrl],
      collection,
    };
    const parent = await claimed(value);
    await finishSignalGeneration({
      ...args(parent),
      token: parent.lease_token,
      outcome: 'failed',
      errorCode: 'provider_failed',
    });
    await pool.query(
      "UPDATE public.signal_generation_runs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",
      [parent.id],
    );
    const retry = { ...value, request: { ...value.request, id: randomUUID() }, retryOf: parent.id };
    for (const changed of [undefined, { ...collection, windowStart: '2026-10-23T00:00:37.200Z' }]) {
      const publication = { ...value.snapshot.publication };
      if (changed === undefined) delete publication.collection;
      else publication.collection = changed;
      await expect(
        createSignalGeneration({ ...retry, snapshot: { ...value.snapshot, publication } }),
      ).rejects.toMatchObject({ code: 'request_id_conflict' });
    }
    const restored = await createSignalGeneration(retry);
    expect(restored.snapshot.publication.collection).toEqual(collection);
    expect((await createSignalGeneration(retry)).id).toBe(restored.id);
    expect((await getSignalGeneration(args(parent))).snapshot.publication.collection).toEqual(
      collection,
    );
  });
  it('owner-bound deletion of pending runs permits a fresh request but never replays a deleted UUID', async () => {
    const value = input();
    const row = await createSignalGeneration(value);
    await expect(deleteSignalGeneration({ ...args(row), owner: 'other' })).rejects.toMatchObject({
      code: 'not_found',
    });
    await deleteSignalGeneration(args(row));
    await expect(createSignalGeneration(value)).rejects.toMatchObject({ code: 'task_deleted' });
    const next = await createSignalGeneration({
      ...value,
      request: { ...value.request, id: randomUUID() },
    });
    expect(next.status).toBe('pending');
    expect(next.id).not.toBe(row.id);
  });
  it('deduplicates identical source/profile with concurrent different UUIDs', async () => {
    const first = input();
    const second = { ...first, request: { ...first.request, id: randomUUID() } };
    const [a, b] = await Promise.all([
      createSignalGeneration(first),
      createSignalGeneration(second),
    ]);
    expect(a.id).toBe(b.id);
    const claims = await Promise.all([
      claimSignalGeneration(args(a)),
      claimSignalGeneration(args(a)),
    ]);
    expect(claims.filter((entry) => entry.claimed)).toHaveLength(1);
    expect(
      (await pool.query('SELECT count(*)::int AS n FROM public.signal_generation_runs')).rows[0].n,
    ).toBe(1);
  });
  for (const legacy of [false, true]) {
    it(`ignores live readiness in ${legacy ? 'legacy' : 'new'} identity without rewriting receipts`, async () => {
      const value = input();
      value.snapshot.profile.readiness = { ready: true, reasons: [] };
      const row = await createSignalGeneration(value);
      if (legacy) {
        const request = { ...value.request };
        delete request.id;
        const fingerprint = signalGenerationSourceHash({
          owner,
          ...request,
          snapshot: value.snapshot,
          configuration: value.configuration,
        });
        await pool.query('UPDATE public.signal_generation_runs SET fingerprint=$2 WHERE id=$1', [
          row.id,
          fingerprint,
        ]);
      }
      const before = (
        await pool.query('SELECT * FROM public.signal_generation_runs WHERE id=$1', [row.id])
      ).rows[0];
      const changed = {
        ...value,
        snapshot: structuredClone(value.snapshot),
      };
      changed.snapshot.profile.readiness.warnings = ['extract:connection_test_old'];
      expect((await createSignalGeneration(changed)).id).toBe(row.id);
      const semantic = { ...changed, request: { ...changed.request, id: randomUUID() } };
      expect((await createSignalGeneration(semantic)).id).toBe(row.id);
      expect(
        (await pool.query('SELECT * FROM public.signal_generation_runs WHERE id=$1', [row.id]))
          .rows[0],
      ).toEqual(before);
      const admission = await claimSignalGeneration(args(row));
      await finishSignalGeneration({
        ...args(row),
        token: admission.run.lease_token,
        outcome: 'failed',
      });
      await deleteSignalGeneration(args(row));
      for (const replay of [changed, semantic]) {
        await expect(createSignalGeneration(replay)).rejects.toMatchObject({
          code: 'task_deleted',
          previousId: row.id,
        });
      }
      const deletedBefore = (
        await pool.query('SELECT * FROM public.signal_generation_runs WHERE id=$1', [row.id])
      ).rows[0];
      for (const replay of [changed, semantic]) {
        const updatedEstimate = {
          ...replay,
          configuration: { ...replay.configuration, reserveMicrousd: 11 },
        };
        await expect(createSignalGeneration(updatedEstimate)).rejects.toMatchObject({
          code: 'task_deleted',
          previousId: row.id,
        });
        for (const forbidden of [
          {
            ...updatedEstimate,
            owner: 'another-owner',
            request: { ...updatedEstimate.request, id: row.id },
          },
          {
            ...updatedEstimate,
            configuration: { ...updatedEstimate.configuration, batchLimitMicrousd: 90 },
          },
          {
            ...updatedEstimate,
            configuration: { ...updatedEstimate.configuration, dailyLimitMicrousd: 90 },
          },
          {
            ...updatedEstimate,
            snapshot: {
              ...updatedEstimate.snapshot,
              profile: { ...updatedEstimate.snapshot.profile, name: 'changed config' },
            },
          },
          { ...updatedEstimate, request: { ...updatedEstimate.request, batchId: randomUUID() } },
        ])
          await expect(createSignalGeneration(forbidden)).rejects.toMatchObject({
            code: 'request_id_conflict',
          });
      }
      expect(
        (await pool.query('SELECT * FROM public.signal_generation_runs WHERE id=$1', [row.id]))
          .rows[0],
      ).toEqual(deletedBefore);
      await pool.query(
        "UPDATE public.signal_generation_runs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",
        [row.id],
      );
      const retry = {
        ...semantic,
        retryOf: row.id,
        configuration: { ...semantic.configuration, reserveMicrousd: 11 },
      };
      const recreated = await createSignalGeneration(retry);
      expect(recreated.status).toBe('pending');
      expect(Number(recreated.charged_microusd)).toBe(0);
      expect(recreated.configuration.reserveMicrousd).toBe(11);
      changed.snapshot.profile.readiness.warnings = [];
      expect((await createSignalGeneration(retry)).id).toBe(recreated.id);
      expect(
        (await pool.query('SELECT count(*)::int AS n FROM public.signal_generation_runs')).rows[0]
          .n,
      ).toBe(2);
    });
  }
  it('retains conflict protection for actual input/configuration changes and corrupt legacy hashes', async () => {
    const value = input();
    value.snapshot.profile.readiness = { ready: true, reasons: [] };
    const row = await createSignalGeneration(value);
    for (const mutate of [
      (v) => {
        v.snapshot.profile.stages.extract.model_id = 'another-model';
      },
      (v) => {
        v.snapshot.profile.stages.extract.prompt = 'another prompt';
      },
      (v) => {
        v.snapshot.profile.stages.extract.max_output_tokens = 123;
      },
      (v) => {
        v.snapshot.connection.revision = 2;
        v.snapshot.profile.stages.extract.connection_revision = 2;
      },
      (v) => {
        v.snapshot.connection.base_url = 'https://other.example/v1';
      },
      (v) => {
        v.configuration.reserveMicrousd += 1;
      },
      (v) => {
        v.request.batchId = randomUUID();
      },
      (v) => {
        v.snapshot.source.fragments[0].text = 'Different source';
      },
    ]) {
      for (const sameId of [true, false]) {
        const changed = {
          ...value,
          request: structuredClone(value.request),
          snapshot: structuredClone(value.snapshot),
          configuration: { ...value.configuration },
        };
        if (!sameId) changed.request.id = randomUUID();
        mutate(changed);
        // Source hash changes represent a new semantic input; a forged unchanged
        // hash is rejected before the database, not normalized away.
        await expect(createSignalGeneration(changed)).rejects.toMatchObject({
          code:
            changed.snapshot.source.fragments[0].text === 'Different source'
              ? 'invalid_snapshot'
              : 'request_id_conflict',
        });
      }
    }
    await pool.query(
      "UPDATE public.signal_generation_runs SET fingerprint=repeat('0',64) WHERE id=$1",
      [row.id],
    );
    await expect(createSignalGeneration(value)).rejects.toMatchObject({
      code: 'request_id_conflict',
    });
    expect(
      (await pool.query('SELECT count(*)::int AS n FROM public.signal_generation_runs')).rows[0].n,
    ).toBe(1);
  });
  it('upgrades the existing index without changing cancelled records and pins its catalog predicate', async () => {
    await pool.query(
      'DROP INDEX public.signal_generation_source_profile_idx; CREATE UNIQUE INDEX signal_generation_source_profile_idx ON public.signal_generation_runs(owner_id,item_id,source_fence,source_hash,profile_id,profile_revision,generation_version)',
    );
    const first = input();
    const row = await createSignalGeneration(first);
    const cancelled = await cancelSignalGeneration(args(row));
    await pool.query(
      await readFile(
        new URL('../../../db/migrations/0016_generation_cancelled_recreation.sql', import.meta.url),
        'utf8',
      ),
    );
    expect(await getSignalGeneration(args(row))).toEqual(cancelled);
    const replacement = await createSignalGeneration({
      ...first,
      request: { ...first.request, id: randomUUID() },
    });
    expect(replacement.id).not.toBe(row.id);
    const { rows } = await pool.query(
      "SELECT pg_get_expr(indpred,indrelid) AS predicate FROM pg_index WHERE indexrelid='public.signal_generation_source_profile_idx'::regclass",
    );
    expect(signalGenerationIdentityPredicates).toContain(
      canonicalPublicationControlCheck(rows[0].predicate),
    );
  });
  it('recreates only never-claimed cancelled tasks, preserving UUID replay and concurrent deduplication', async () => {
    const first = input();
    const cancelled = await createSignalGeneration(first);
    await cancelSignalGeneration(args(cancelled));
    expect((await createSignalGeneration(first)).id).toBe(cancelled.id);
    const replacement = () =>
      createSignalGeneration({ ...first, request: { ...first.request, id: randomUUID() } });
    const [a, b] = await Promise.all([replacement(), replacement()]);
    expect(a.id).not.toBe(cancelled.id);
    expect(b.id).toBe(a.id);
    expect(a.status).toBe('pending');
    expect((await getSignalGeneration(args(cancelled))).status).toBe('cancelled');
    expect((await claimSignalGeneration(args(cancelled))).claimed).toBe(false);
    await claimSignalGeneration(args(a));
    await cancelSignalGeneration(args(a));
    expect((await replacement()).id).toBe(a.id);
    await pool.query(
      "UPDATE public.signal_generation_runs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",
      [a.id],
    );
    expect((await replacement()).id).toBe(a.id);
  });
  it('binds request UUID and every read/cancel/claim to the authenticated owner', async () => {
    const value = input();
    const row = await createSignalGeneration(value);
    await expect(createSignalGeneration({ ...value, owner: 'another' })).rejects.toMatchObject({
      code: 'request_id_conflict',
    });
    for (const operation of [getSignalGeneration, claimSignalGeneration, cancelSignalGeneration])
      await expect(operation({ ...args(row), owner: 'another' })).rejects.toMatchObject({
        code: 'not_found',
      });
    expect(await listSignalGenerations({ pool, owner: 'another' })).toEqual([]);
  });
  it('refuses changed request snapshot under the same source/profile identity', async () => {
    const value = input();
    await createSignalGeneration(value);
    value.request.id = randomUUID();
    value.configuration.dailyLimitMicrousd = 200;
    await expect(createSignalGeneration(value)).rejects.toMatchObject({
      code: 'request_id_conflict',
    });
  });
  it('holds global concurrency during cancellation until the original lease expires', async () => {
    const a = await claimed();
    const b = await createSignalGeneration(input());
    await cancelSignalGeneration(args(a));
    await expect(claimSignalGeneration(args(b))).rejects.toMatchObject({ code: 'worker_busy' });
    await expect(
      finishSignalGeneration({ ...args(a), token: a.lease_token, outcome: 'completed', result }),
    ).rejects.toMatchObject({ code: 'stale_attempt' });
    await pool.query(
      "UPDATE public.signal_generation_runs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",
      [a.id],
    );
    expect((await claimSignalGeneration(args(b))).claimed).toBe(true);
    expect((await getSignalGeneration(args(a))).reserved_microusd).toBe('10');
  });
  it('turns expired running requests into unknown instead of invoking again', async () => {
    const a = await claimed();
    await pool.query(
      "UPDATE public.signal_generation_runs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",
      [a.id],
    );
    const after = await claimSignalGeneration(args(a));
    expect(after.claimed).toBe(false);
    expect(after.run.status).toBe('unknown');
    expect(after.run.reserved_microusd).toBe('10');
    expect((await claimSignalGeneration(args(a))).claimed).toBe(false);
  });
  it('recovers an expired worker through owner detail queries while retaining its lease and budget', async () => {
    const a = await claimed();
    const expired = (
      await pool.query(
        `UPDATE public.signal_generation_runs SET lease_until=clock_timestamp()-interval '1 second'
        WHERE id=$1 RETURNING *`,
        [a.id],
      )
    ).rows[0];
    await expect(getSignalGeneration({ ...args(a), owner: 'another-owner' })).rejects.toMatchObject(
      {
        code: 'not_found',
      },
    );
    expect(
      (await pool.query('SELECT status FROM public.signal_generation_runs WHERE id=$1', [a.id]))
        .rows[0].status,
    ).toBe('running');
    const recovered = await getSignalGeneration(args(a));
    expect(recovered.status).toBe('unknown');
    expect(recovered.error_code).toBe('outcome_unknown');
    for (const key of [
      'lease_token',
      'lease_until',
      'budget_day',
      'reserved_microusd',
      'charged_microusd',
    ])
      expect(recovered[key]).toEqual(expired[key]);
    expect(recovered.finished_at).not.toBeNull();
    expect((await getSignalGeneration(args(a))).finished_at).toEqual(recovered.finished_at);
    expect((await claimSignalGeneration(args(a))).claimed).toBe(false);
    await expect(
      finishSignalGeneration({ ...args(a), token: a.lease_token, outcome: 'completed', result }),
    ).rejects.toMatchObject({ code: 'stale_attempt' });
  });
  it('list recovery respects owner and filters while preserving cancelled, pending and live runs', async () => {
    const expired = await claimed();
    await pool.query(
      "UPDATE public.signal_generation_runs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",
      [expired.id],
    );
    const cancelled = await claimed();
    await cancelSignalGeneration(args(cancelled));
    await pool.query(
      "UPDATE public.signal_generation_runs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",
      [cancelled.id],
    );
    const other = await createSignalGeneration(input({ owner: 'another-owner' }));
    await claimSignalGeneration({ ...args(other), owner: 'another-owner' });
    await pool.query(
      "UPDATE public.signal_generation_runs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",
      [other.id],
    );
    const live = await claimed();
    const pending = await createSignalGeneration(input());
    expect(
      await listSignalGenerations({ pool, owner, batchId: live.batch_id, itemId: live.item_id }),
    ).toMatchObject([{ id: live.id, status: 'running' }]);
    expect(
      (
        await pool.query('SELECT status FROM public.signal_generation_runs WHERE id=$1', [
          expired.id,
        ])
      ).rows[0].status,
    ).toBe('running');
    const listed = await listSignalGenerations({ pool, owner });
    expect(new Map(listed.map((run) => [run.id, run.status]))).toEqual(
      new Map([
        [expired.id, 'unknown'],
        [cancelled.id, 'cancelled'],
        [live.id, 'running'],
        [pending.id, 'pending'],
      ]),
    );
    expect(
      (await pool.query('SELECT status FROM public.signal_generation_runs WHERE id=$1', [other.id]))
        .rows[0].status,
    ).toBe('running');
    const cancelledAfter = await getSignalGeneration(args(cancelled));
    expect(cancelledAfter.status).toBe('cancelled');
    expect(cancelledAfter.lease_token).toBe(cancelled.lease_token);
    expect(cancelledAfter.reserved_microusd).toBe(cancelled.reserved_microusd);
  });
  it('persists private candidate receipts and token usage without publication writes', async () => {
    const a = await claimed();
    const completed = await finishSignalGeneration({
      ...args(a),
      token: a.lease_token,
      outcome: 'completed',
      result,
      chargedMicrousd: 15,
    });
    expect(completed.result).toEqual(result);
    expect(completed.charged_microusd).toBe('15');
    expect((await claimSignalGeneration(args(a))).claimed).toBe(false);
    expect(
      (await listSignalGenerations({ pool, owner, batchId: a.batch_id, itemId: a.item_id })).map(
        (r) => r.id,
      ),
    ).toEqual([a.id]);
  });
  it.each([0, 1, 25])(
    'persists API cost %s independently of budget reservation',
    async (amount) => {
      const a = await claimed();
      const saved = await finishSignalGeneration({
        ...args(a),
        token: a.lease_token,
        outcome: 'failed',
        errorCode: 'generation_invalid_output',
        chargedMicrousd: 100,
        providerCostMicrousd: amount,
      });
      expect(saved.charged_microusd).toBe(String(amount));
      expect(saved.reserved_microusd).toBe('10');
    },
  );
  it.each([
    { errorCode: 'preflight_failed', providerNotInvoked: true },
    { errorCode: 'generation_invalid_model', providerNotInvoked: true },
    { errorCode: 'generation_provider_rejected', providerRejected: true },
  ])(
    'confirmed $errorCode records zero and releases budget without erasing the reservation',
    async (evidence) => {
      const value = input();
      value.configuration.reserveMicrousd = 100;
      const a = await claimed(value);
      const saved = await finishSignalGeneration({
        ...args(a),
        token: a.lease_token,
        outcome: 'failed',
        ...evidence,
      });
      expect(saved.charged_microusd).toBe('0');
      expect(saved.reserved_microusd).toBe('100');
      expect(await getSignalGenerationDailyUsage({ pool, owner })).toMatchObject({
        charged_microusd: '0',
        budget_used_microusd: '0',
      });
      const next = input();
      next.request.batchId = a.batch_id;
      next.configuration.reserveMicrousd = 100;
      expect((await claimSignalGeneration(args(await createSignalGeneration(next)))).claimed).toBe(
        true,
      );
    },
  );
  it.each(['completed', 'failed'])(
    'settled %s API cost frees batch/day capacity in production and local-real scopes',
    async (outcome) => {
      for (const budgetMode of [undefined, 'local-real']) {
        await pool.query('TRUNCATE public.signal_generation_runs');
        const value = input();
        value.configuration.reserveMicrousd = 100;
        const a = await claimed(value);
        await finishSignalGeneration({
          ...args(a),
          token: a.lease_token,
          outcome,
          ...(outcome === 'completed' ? { result } : { errorCode: 'generation_invalid_output' }),
          providerCostMicrousd: 1,
        });
        expect(await getSignalGenerationDailyUsage({ pool, owner, budgetMode })).toMatchObject({
          charged_microusd: '1',
          budget_used_microusd: '1',
        });
        const next = input();
        next.request.batchId = a.batch_id;
        next.configuration.reserveMicrousd = 99;
        const task = await createSignalGeneration(next);
        expect((await claimSignalGeneration({ ...args(task), budgetMode })).claimed).toBe(true);
      }
    },
  );
  it('unknown and cancelled calls retain budget even when their recorded charge is smaller', async () => {
    for (const status of ['unknown', 'cancelled']) {
      await pool.query('TRUNCATE public.signal_generation_runs');
      const value = input();
      value.configuration.reserveMicrousd = 100;
      const a = await claimed(value);
      if (status === 'unknown') {
        await finishSignalGeneration({
          ...args(a),
          token: a.lease_token,
          outcome: 'unknown',
          errorCode: 'generation_postflight_failed',
          providerCostMicrousd: 1,
        });
      } else await cancelSignalGeneration(args(a));
      await pool.query(
        "UPDATE public.signal_generation_runs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",
        [a.id],
      );
      expect(await getSignalGenerationDailyUsage({ pool, owner })).toMatchObject({
        budget_used_microusd: '100',
      });
      const next = await createSignalGeneration(input());
      await expect(claimSignalGeneration(args(next))).rejects.toMatchObject({
        code: 'budget_exceeded',
      });
    }
  });
  it('retains max(reserved, estimate) for failures and prohibits a new paid retry', async () => {
    const a = await claimed();
    const failed = await finishSignalGeneration({
      ...args(a),
      token: a.lease_token,
      outcome: 'failed',
      errorCode: 'configuration_changed',
      chargedMicrousd: 0,
    });
    expect(failed.charged_microusd).toBe('10');
    expect(failed.result).toBeNull();
    expect((await claimSignalGeneration(args(a))).claimed).toBe(false);
  });
  it('persists all-rejected private diagnostics through the actual failed-result constraint', async () => {
    const a = await claimed();
    const rejectedResult = {
      classification: 'private',
      validation_version: 1,
      candidates: [],
      reason: REJECTED_CANDIDATES_REASON,
      rejected: [
        {
          index: 0,
          classification: 'private',
          status: 'rejected',
          errors: [{ field: 'title', code: 'title_too_long' }],
        },
      ],
      usage: { input_tokens: 200, output_tokens: 100 },
    };
    const completion = {
      ...args(a),
      token: a.lease_token,
      outcome: 'failed',
      errorCode: 'generation_invalid_output',
      result: rejectedResult,
      chargedMicrousd: 1,
    };
    const failed = await finishSignalGeneration(completion);
    expect(failed.status).toBe('failed');
    expect(failed.charged_microusd).toBe('10');
    expect((await getSignalGeneration(args(a))).result).toEqual(rejectedResult);
    expect((await finishSignalGeneration(completion)).result).toEqual(rejectedResult);
    expect((await claimSignalGeneration(args(a))).claimed).toBe(false);
    expect(
      await getSignalGeneration({ ...args(a), owner: 'another' }).catch((error) => error.code),
    ).toBe('not_found');
  });
  it('persists v1 mixed and deliberate zero-candidate completions with exact diagnostics', async () => {
    const candidate = {
      index: 1,
      classification: 'private',
      status: 'needs_review',
      issues: ['needs_public_evidence', 'needs_person_evidence', 'needs_event_time'],
      title: 'Synthetic',
      summary: 'Synthetic summary',
      event_date: null,
      event_date_evidence: [],
      persons: [],
      organizations: [],
      claims: [
        {
          text: 'Synthetic claim',
          evidence: [{ fragment_id: 'fragment-1', quote: 'Synthetic source' }],
        },
      ],
    };
    const rejected = {
      index: 0,
      classification: 'private',
      status: 'rejected',
      errors: [{ field: 'title', code: 'title_too_long' }],
    };
    for (const mixed of [true, false]) {
      const a = await claimed();
      const result = {
        classification: 'private',
        validation_version: 1,
        candidates: mixed ? [candidate] : [],
        rejected: mixed ? [rejected] : [],
        reason: mixed ? REJECTED_CANDIDATES_REASON : 'synthetic',
        usage: { input_tokens: 1, output_tokens: null },
      };
      const saved = await finishSignalGeneration({
        ...args(a),
        token: a.lease_token,
        outcome: 'completed',
        result,
        chargedMicrousd: 1,
      });
      expect(saved.status).toBe('completed');
      expect((await getSignalGeneration(args(a))).result).toEqual(result);
      expect((await claimSignalGeneration(args(a))).claimed).toBe(false);
    }
  });
  it('persists incomplete private resource candidates without weakening evidence or derived-issue validation', async () => {
    const value = input();
    value.snapshot.output_contract = GENERATION_RESOURCES_CONTRACT;
    value.snapshot.topics = [];
    const a = await claimed(value);
    const candidate = {
      title: 'Synthetic',
      summary: 'Synthetic summary',
      event_date: null,
      event_date_evidence: [],
      persons: [],
      organizations: ['Synthetic'],
      claims: [
        {
          text: 'Synthetic claim',
          evidence: [{ fragment_id: 'fragment-1', quote: 'Synthetic source' }],
        },
      ],
      signal_type: 'research',
      resources: [],
      topic_ids: [],
    };
    const result = {
      ...assessGeneratedCandidates(
        { candidates: [candidate], reason: 'Synthetic fixture' },
        value.snapshot.source,
        value.snapshot.topics,
        GENERATION_RESOURCES_CONTRACT,
      ),
      usage: { input_tokens: 10, output_tokens: 10 },
    };
    const completion = {
      ...args(a),
      token: a.lease_token,
      outcome: 'completed',
      result,
      chargedMicrousd: 10,
      providerCostMicrousd: 1,
    };
    expect(result.candidates[0].issues).toContain('needs_resource_details');
    for (const mutation of [
      { issues: result.candidates[0].issues.filter((issue) => issue !== 'needs_resource_details') },
      {
        claims: [
          { text: 'Synthetic claim', evidence: [{ fragment_id: 'fragment-1', quote: 'Forged' }] },
        ],
      },
    ]) {
      await expect(
        finishSignalGeneration({
          ...completion,
          result: { ...result, candidates: [{ ...result.candidates[0], ...mutation }] },
        }),
      ).rejects.toMatchObject({ code: 'invalid_result' });
    }
    const saved = await finishSignalGeneration(completion);
    expect(saved.status).toBe('completed');
    expect(saved.charged_microusd).toBe('1');
    expect((await getSignalGeneration(args(a))).result).toEqual(result);
    expect((await finishSignalGeneration(completion)).result).toEqual(result);
    expect((await claimSignalGeneration(args(a))).claimed).toBe(false);
  });
  it('revalidates every v1 candidate field and quotation against its frozen source before saving', async () => {
    const value = input();
    const a = await claimed(value);
    const candidate = {
      title: 'Synthetic',
      summary: 'Synthetic summary',
      event_date: null,
      event_date_evidence: [{ fragment_id: 'fragment-1', quote: 'Synthetic source' }],
      persons: [],
      organizations: [],
      claims: [
        {
          text: 'Synthetic claim',
          evidence: [{ fragment_id: 'fragment-1', quote: 'Synthetic source' }],
        },
      ],
    };
    const result = {
      ...assessGeneratedCandidates(
        { candidates: [candidate], reason: 'test' },
        value.snapshot.source,
      ),
      usage: { input_tokens: 1, output_tokens: 1 },
    };
    expect(result.candidates[0].issues).toContain('needs_event_time');
    expect(result.candidates[0].event_date).toBeNull();
    expect(result.candidates[0].event_date_evidence).toEqual(candidate.event_date_evidence);
    const mutations = [
      { title: 7 },
      { title: 'x'.repeat(81) },
      { summary: 'x'.repeat(501) },
      { event_date: '2026-02-30' },
      { event_date_evidence: [{ fragment_id: 'fragment-1', quote: 'invented date' }] },
      { issues: ['verified'] },
      { organizations: ['duplicate', 'duplicate'] },
      {
        persons: [
          {
            name: 'Alice',
            role: 'speaker',
            organization: null,
            evidence: candidate.claims[0].evidence,
            extra: 'raw',
          },
        ],
      },
      { claims: [{ ...candidate.claims[0], extra: 'raw' }] },
      { claims: [{ text: 'claim', evidence: [{ fragment_id: 'fragment-1', quote: 'invented' }] }] },
      {
        claims: [
          {
            text: 'claim',
            evidence: [{ fragment_id: 'fragment-1', quote: 'Synthetic source', extra: 'raw' }],
          },
        ],
      },
    ];
    for (const mutation of mutations) {
      await expect(
        finishSignalGeneration({
          ...args(a),
          token: a.lease_token,
          outcome: 'completed',
          result: { ...result, candidates: [{ ...result.candidates[0], ...mutation }] },
        }),
      ).rejects.toMatchObject({ code: 'invalid_result' });
      expect((await getSignalGeneration(args(a))).status).toBe('running');
    }
    expect(
      (
        await finishSignalGeneration({
          ...args(a),
          token: a.lease_token,
          outcome: 'completed',
          result,
        })
      ).result,
    ).toEqual(result);
  });
  it('counts pending external/unknown costs in the global UTC daily cap across owners', async () => {
    const value = input();
    value.configuration.dailyLimitMicrousd = 10;
    const a = await claimed(value);
    await finishSignalGeneration({
      ...args(a),
      token: a.lease_token,
      outcome: 'failed',
      errorCode: 'generation_provider_rejected',
    });
    const b = await createSignalGeneration(
      input({ owner: 'second', configuration: value.configuration }),
    );
    await expect(claimSignalGeneration({ ...args(b), owner: 'second' })).rejects.toMatchObject({
      code: 'budget_exceeded',
    });
  });
  it('limits all items and later UTC days in the same batch using its full AI ledger', async () => {
    const value = input();
    value.configuration.batchLimitMicrousd = 10;
    const a = await claimed(value);
    await finishSignalGeneration({
      ...args(a),
      token: a.lease_token,
      outcome: 'completed',
      result,
    });
    await pool.query(
      'UPDATE public.signal_generation_runs SET budget_day=budget_day-1 WHERE id=$1',
      [a.id],
    );
    const next = input({ configuration: value.configuration });
    next.request.batchId = a.batch_id;
    const b = await createSignalGeneration(next);
    await expect(claimSignalGeneration(args(b))).rejects.toMatchObject({ code: 'budget_exceeded' });
  });
  it('never treats a lost claim COMMIT reply as authorization to call a model', async () => {
    const a = await createSignalGeneration(input());
    await expect(
      claimSignalGeneration({ ...args(a), pool: uncertainCommit(pool) }),
    ).rejects.toMatchObject({ code: 'commit_unknown' });
    expect((await claimSignalGeneration(args(a))).claimed).toBe(false);
  });
  it('honors budget reductions made after a run was queued', async () => {
    const a = await createSignalGeneration(input());
    for (const currentLimits of [
      { batchLimitMicrousd: 9, dailyLimitMicrousd: 100 },
      { batchLimitMicrousd: 100, dailyLimitMicrousd: 9 },
    ])
      await expect(claimSignalGeneration({ ...args(a), currentLimits })).rejects.toMatchObject({
        code: 'budget_exceeded',
      });
    expect((await getSignalGeneration(args(a))).status).toBe('pending');
  });
  it('retains completed data when the finish COMMIT response is unknown', async () => {
    const a = await claimed();
    await expect(
      finishSignalGeneration({
        ...args(a),
        pool: uncertainCommit(pool),
        token: a.lease_token,
        outcome: 'completed',
        result,
      }),
    ).rejects.toMatchObject({ code: 'commit_unknown' });
    expect((await getSignalGeneration(args(a))).result).toEqual(result);
    expect((await claimSignalGeneration(args(a))).claimed).toBe(false);
  });
  it('enforces result privacy at the SQL boundary too', async () => {
    const a = await createSignalGeneration(input());
    for (const invalid of [{}, { classification: 'public' }, []])
      await expect(
        pool.query('UPDATE public.signal_generation_runs SET result=$2::jsonb WHERE id=$1', [
          a.id,
          JSON.stringify(invalid),
        ]),
      ).rejects.toMatchObject({ code: '23514' });
  });
  it('requires the exact restricted service role and denies unrelated/private access', async () => {
    const ambient = (
      await admin.query(
        `SELECT d.datname AS name,array_agg(a.privilege_type) AS privileges
        FROM pg_database d CROSS JOIN LATERAL aclexplode(COALESCE(d.datacl,acldefault('d',d.datdba))) a
        WHERE d.datname<>$1 AND d.datallowconn AND a.grantee=0 GROUP BY d.datname`,
        [name],
      )
    ).rows;
    if (ambient.some((row) => !['postgres', 'template1'].includes(row.name)))
      throw new Error('Refuse to change unrelated database ACLs');
    for (const database of ambient) {
      isolatedDatabases.push(database);
      await admin.query(`REVOKE ALL ON DATABASE "${database.name}" FROM PUBLIC`);
    }
    const rolePassword = randomUUID();
    await pool.query(
      `CREATE ROLE hzense_generation_admin LOGIN NOINHERIT CONNECTION LIMIT 2 PASSWORD '${rolePassword}'`,
    );
    createdRole = true;
    await pool.query(`REVOKE ALL ON SCHEMA public FROM PUBLIC; REVOKE TEMPORARY ON DATABASE "${name}" FROM PUBLIC;
      GRANT CONNECT ON DATABASE "${name}" TO hzense_generation_admin;
      GRANT USAGE ON SCHEMA public TO hzense_generation_admin;
      CREATE TABLE public.unrelated_private(secret text)`);
    for (const [privilege, names] of Object.entries(signalGenerationRoleColumns))
      await pool.query(
        `GRANT ${privilege}(${names.join(',')}) ON public.signal_generation_runs TO hzense_generation_admin`,
      );
    const url = new URL(adminUrl);
    url.pathname = `/${name}`;
    url.username = 'hzense_generation_admin';
    url.password = rolePassword;
    rolePool = new pg.Pool({ connectionString: url.toString(), max: 1 });
    await expect(assertGenerationRole(rolePool)).resolves.toBeUndefined();
    const value = input({ pool: rolePool });
    const a = await createSignalGeneration(value);
    expect((await claimSignalGeneration({ ...args(a), pool: rolePool })).claimed).toBe(true);
    await pool.query(
      "UPDATE public.signal_generation_runs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",
      [a.id],
    );
    expect((await getSignalGeneration({ ...args(a), pool: rolePool })).status).toBe('unknown');
    expect(await listSignalGenerations({ pool: rolePool, owner })).toMatchObject([
      { id: a.id, status: 'unknown' },
    ]);
    await deleteSignalGeneration({ ...args(a), pool: rolePool });
    expect(await listSignalGenerations({ pool: rolePool, owner, readOnly: true })).toEqual([]);
    const retry = await createSignalGeneration({
      ...value,
      request: { ...value.request, id: randomUUID() },
      retryOf: a.id,
    });
    expect(retry.status).toBe('pending');
    expect(retry.generation_version).toBe(`test-v1/retry/${a.id}`);
    for (const sql of [
      'SELECT * FROM public.unrelated_private',
      'DELETE FROM public.signal_generation_runs',
      "UPDATE public.signal_generation_runs SET owner_id='hijacked'",
      'CREATE TABLE public.nope(id integer)',
    ])
      await expect(rolePool.query(sql)).rejects.toMatchObject({ code: '42501' });
    await pool.query('GRANT SELECT(secret) ON public.unrelated_private TO hzense_generation_admin');
    await expect(assertGenerationRole(rolePool)).rejects.toThrow('generation_role_invalid');
    await pool.query(
      'REVOKE SELECT(secret) ON public.unrelated_private FROM hzense_generation_admin',
    );
    await expect(assertGenerationRole(pool)).rejects.toThrow('generation_role_invalid');
  });
});
