import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import process from 'node:process';
import { URL } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { validateConnectionTarget } from '../src/connection-policy.mjs';
import { assertAutomationRole } from '../src/automation-role.mjs';
import { automationStableId } from '../src/automation-contract.mjs';
import {
  AutomationError,
  AutomationBudgetError,
  saveAutomationConfig,
  enqueueAutomation,
  claimAutomationRun,
  beginSourceDiscovery,
  authorizeTopicInsightBudget,
  beginTopicInsightExecution,
  readTopicInsightHistory,
  freezeAutomationInputs,
  updateAutomationRun,
  readCollectedSourceUrls,
  readAutomationRun,
  readAutomationDashboard,
  readAutomationRunDetail,
  readRecoverableAutomationImportBatches,
  deleteAutomationConfig,
  enqueueDueAutomations,
  readDueAutomationPage,
  enqueuePlannedAutomation,
  failAutomationDispatch,
  publishAutomationInsight,
  rejectAutomaticPublicationBeforeClaim,
  rejectInsightTopicsBeforeClaim,
} from '../src/automation-store.mjs';

const adminUrl = process.env.MIGRATION_TEST_ADMIN_URL;
if (adminUrl) validateConnectionTarget({ connectionString: adminUrl, profile: 'local-test' });
const suite = adminUrl ? describe.sequential : describe.skip;
const database = `hzense_automation_${randomUUID().replaceAll('-', '')}`;
const roleNames = ['hzense_automation_admin', 'hzense_insight_reader'];
const password = 'isolated-automation-fixture-only';
const sql = (name) => readFile(new URL(`../../../db/${name}`, import.meta.url), 'utf8');

suite('automation role isolation and publication boundary', () => {
  let administrator;
  let owner;
  let adminRole;
  let readerRole;
  let created = false;
  let rolesCreated = false;
  const ambient = [];
  const pool = {
    connect: async () => ({ query: (...args) => adminRole.query(...args), release() {} }),
  };
  const makeConfig = (overrides = {}) => ({
    name: 'Deletion fixture',
    kind: 'source_collection',
    enabled: false,
    frequency: 'manual',
    sourceUrls: [],
    topicIds: [],
    profileId: randomUUID(),
    profileRevision: 1,
    discovery: { keywords: [], lookbackDays: 2, maxSources: 5 },
    ...overrides,
  });
  async function save(ownerId, overrides = {}) {
    return saveAutomationConfig({
      pool,
      owner: ownerId,
      request: {
        id: randomUUID(),
        expectedRevision: 0,
        consent: true,
        config: makeConfig(overrides),
      },
    });
  }
  const deletion = (config, ownerId, overrides = {}) =>
    deleteAutomationConfig({
      pool,
      owner: ownerId,
      request: { id: config.id, expectedRevision: config.revision, consent: true, ...overrides },
    });
  // Model old, already-queued tasks for tests that exercise settlement and replay.
  async function insertQueuedInsight(config, id) {
    await owner.query(
      "INSERT INTO public.automation_runs(id,config_id,owner_id,config_revision,snapshot,slot,trigger,status,phase) VALUES($1,$2,$3,$4,$5::jsonb,$6,'manual','queued','queued')",
      [
        id,
        config.id,
        config.owner_id,
        config.revision,
        JSON.stringify(config.config),
        `manual:${id}`,
      ],
    );
  }
  // The budget ledger is global. Each case owns and removes only its synthetic
  // configuration/run fixtures; unrelated cases are never reset or backdated.
  async function withBudgetFixture(work) {
    const configIds = [];
    const newConfig = async (overrides = {}) => {
      const operator = `budget-${randomUUID()}`;
      const config = await save(operator, overrides);
      configIds.push(config.id);
      return { operator, config };
    };
    const queue = async ({ discovery = false } = {}) => {
      const { operator, config } = await newConfig(
        discovery
          ? {}
          : {
              kind: 'topic_insight',
              topicIds: ['topic-ai'],
              discovery: undefined,
            },
      );
      const id = randomUUID();
      if (!discovery) await insertQueuedInsight(config, id);
      else
        await enqueueAutomation({
          pool,
          owner: operator,
          request: { configId: config.id, expectedRevision: 1, requestId: id, consent: true },
        });
      return { owner: operator, id };
    };
    const record = async (changes = {}) => {
      const { operator, config } = await newConfig();
      const id = randomUUID();
      const row = {
        status: 'unknown',
        phase: 'source_failed',
        snapshot: config.config,
        result: {
          discovery: { articles: [] },
          discoveryCostSource: 'provider',
          discoveryCostMicrousd: 7903,
        },
        reserved: 5000000,
        charged: 7903,
        costSource: 'provider',
        dayOffset: 0,
        leaseToken: null,
        leaseUntil: null,
        finished: true,
        ...changes,
      };
      await owner.query(
        `INSERT INTO public.automation_runs(
          id,config_id,owner_id,config_revision,snapshot,slot,trigger,status,phase,
          result,reserved_microusd,charged_microusd,cost_source,budget_day,
          lease_token,lease_until,finished_at
        ) VALUES(
          $1,$2,$3,1,$4::jsonb,$5,'manual',$6,$7,$8::jsonb,$9,$10,$11,
          (clock_timestamp() AT TIME ZONE 'UTC')::date+$12::integer,$13,$14,
          CASE WHEN $15 THEN clock_timestamp() ELSE NULL END
        )`,
        [
          id,
          config.id,
          operator,
          JSON.stringify(row.snapshot),
          `manual:${id}`,
          row.status,
          row.phase,
          row.result === null ? null : JSON.stringify(row.result),
          row.reserved,
          row.charged,
          row.costSource,
          row.dayOffset,
          row.leaseToken,
          row.leaseUntil,
          row.finished,
        ],
      );
      return id;
    };
    try {
      return await work({ queue, record });
    } finally {
      if (configIds.length) {
        await owner.query('DELETE FROM public.automation_runs WHERE config_id=ANY($1::uuid[])', [
          configIds,
        ]);
        await owner.query('DELETE FROM public.automation_configs WHERE id=ANY($1::uuid[])', [
          configIds,
        ]);
      }
    }
  }

  async function prepareTopic(options) {
    const run = await claimAutomationRun(options);
    expect(run).toMatchObject({ status: 'running', reserved_microusd: 0 });
    const attempt = { ...options, token: run.lease_token };
    await freezeAutomationInputs({ ...attempt, snapshot: { inputs: [{ id: 'public-signal' }] } });
    return attempt;
  }

  async function admitTopic(options) {
    const attempt = await prepareTopic(options);
    try {
      await authorizeTopicInsightBudget({ ...attempt, estimateMicrousd: options.limits.reserve });
    } catch (error) {
      if (error instanceof AutomationBudgetError) return null;
      throw error;
    }
    return readAutomationRun(attempt);
  }

  async function withTopicFixture(work, operator = `topic-${randomUUID()}`) {
    const config = await save(operator, {
      kind: 'topic_insight',
      topicIds: ['topic-ai'],
      discovery: undefined,
    });
    const id = randomUUID();
    const token = randomUUID();
    try {
      await owner.query(
        `INSERT INTO public.automation_runs(
          id,config_id,owner_id,config_revision,snapshot,slot,trigger,status,phase,
          lease_token,lease_until,reserved_microusd
        ) VALUES($1,$2,$3,1,$4::jsonb,$5,'manual','running','preparing',$6,
          clock_timestamp()+interval '10 minutes',500000)`,
        [id, config.id, operator, JSON.stringify(config.config), `manual:${id}`, token],
      );
      return await work({ pool, owner: operator, id, token });
    } finally {
      await owner.query('DELETE FROM public.automation_runs WHERE config_id=$1', [config.id]);
      await owner.query('DELETE FROM public.automation_configs WHERE id=$1', [config.id]);
    }
  }

  async function completeInsight(attempt, topicId, ids) {
    const inputs = [...ids, 'unused'].map((id) => ({
      id,
      version: 1,
      revision: null,
      digest: createHash('sha256').update(id).digest('hex'),
    }));
    await beginTopicInsightExecution(attempt);
    await freezeAutomationInputs({ ...attempt, snapshot: { inputs } });
    const evidence = [
      { signalId: ids.at(-1), fact: 'one' },
      { signalId: ids.at(-1), fact: 'two' },
    ];
    const result = {
      kind: 'topic_insight',
      topicIds: [topicId],
      inputs,
      report: {
        title: 'Topic report',
        sections: [{ signalIds: ids.slice(0, -1) }],
        conclusions: [{ evidence }],
      },
    };
    await updateAutomationRun({
      ...attempt,
      phase: 'ready_for_review',
      status: 'completed',
      result,
      costMicrousd: 0,
      costSource: 'estimate',
    });
    return inputs;
  }

  function url(role) {
    const value = new URL(adminUrl);
    value.pathname = `/${database}`;
    if (role) {
      value.username = role;
      value.password = password;
    }
    return value.toString();
  }

  beforeAll(async () => {
    if (process.env.RUNTIME_READER_TEST_ISOLATED_CLUSTER !== '1')
      throw new Error('Disposable PostgreSQL cluster required');
    administrator = new pg.Client({ connectionString: adminUrl });
    await administrator.connect();
    if (
      (
        await administrator.query('SELECT rolname FROM pg_roles WHERE rolname=ANY($1::text[])', [
          roleNames,
        ])
      ).rows.length
    )
      throw new Error('Automation role already exists in the test cluster');
    const otherDatabases = (
      await administrator.query(
        "SELECT datname FROM pg_database WHERE datallowconn AND datname NOT IN ('postgres','template1')",
      )
    ).rows;
    if (otherDatabases.length) throw new Error('Refuse cluster containing unrelated databases');
    for (const name of ['postgres', 'template1']) {
      const privileges = (
        await administrator.query(
          "SELECT a.privilege_type FROM pg_database d CROSS JOIN LATERAL aclexplode(COALESCE(d.datacl,acldefault('d',d.datdba))) a WHERE d.datname=$1 AND a.grantee=0",
          [name],
        )
      ).rows.map((row) => row.privilege_type);
      ambient.push({ name, privileges });
      await administrator.query(`REVOKE ALL ON DATABASE "${name}" FROM PUBLIC`);
    }
    await administrator.query(`CREATE DATABASE "${database}" TEMPLATE template0`);
    created = true;
    owner = new pg.Client({ connectionString: url() });
    await owner.connect();
    await owner.query(
      'CREATE TABLE public.hzense_schema_migrations(name text PRIMARY KEY,checksum text)',
    );
    await owner.query(await sql('migrations/0026_automation_tasks.sql'));
    await owner.query(
      "INSERT INTO public.hzense_schema_migrations(name) VALUES('0026_automation_tasks.sql')",
    );
    await owner.query(`REVOKE CREATE,TEMPORARY ON DATABASE "${database}" FROM PUBLIC`);
    await owner.query('REVOKE USAGE ON SCHEMA public FROM PUBLIC');
    await owner.query(await sql('roles/create_automation_roles.sql'));
    rolesCreated = true;
    for (const role of roleNames)
      await administrator.query(`ALTER ROLE ${role} PASSWORD '${password}'`);
    await owner.query(await sql('roles/configure_automation_roles.sql'));
    adminRole = new pg.Client({ connectionString: url(roleNames[0]) });
    readerRole = new pg.Client({ connectionString: url(roleNames[1]) });
    await adminRole.connect();
    await readerRole.connect();
  }, 30_000);

  afterAll(async () => {
    await adminRole?.end();
    await readerRole?.end();
    await owner?.end();
    if (created) await administrator.query(`DROP DATABASE "${database}"`);
    if (rolesCreated) for (const role of roleNames) await administrator.query(`DROP ROLE ${role}`);
    for (const { name, privileges } of ambient) {
      if (privileges.length)
        await administrator.query(`GRANT ${privileges.join(',')} ON DATABASE "${name}" TO PUBLIC`);
    }
    await administrator?.end();
  }, 30_000);

  it('admits only the exact private admin and filtered public reader capabilities', async () => {
    await assertAutomationRole(adminRole, 'admin');
    await assertAutomationRole(readerRole, 'reader');
    await expect(readerRole.query('SELECT * FROM public.automation_runs')).rejects.toMatchObject({
      code: '42501',
    });
    await expect(readerRole.query('SELECT * FROM public.automation_configs')).rejects.toMatchObject(
      { code: '42501' },
    );
    await expect(
      adminRole.query('SELECT * FROM public.published_topic_insights'),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(adminRole.query('DELETE FROM public.automation_runs')).rejects.toMatchObject({
      code: '42501',
    });
    const configId = randomUUID();
    await adminRole.query(
      "INSERT INTO public.automation_configs(id,owner_id,revision,config,enabled) VALUES($1,'test-owner',1,'{}',false)",
      [configId],
    );
    const privateId = randomUUID();
    const publishedId = randomUUID();
    await adminRole.query(
      "INSERT INTO public.automation_runs(id,config_id,owner_id,config_revision,snapshot,slot,trigger,status,phase,result,publication_status) VALUES($1,$2,'test-owner',1,'{\"kind\":\"topic_insight\"}', $3,'manual','completed','completed','{}',$4)",
      [privateId, configId, 'manual:private', 'private'],
    );
    await adminRole.query(
      "INSERT INTO public.automation_runs(id,config_id,owner_id,config_revision,snapshot,slot,trigger,status,phase,result,publication_status) VALUES($1,$2,'test-owner',1,'{\"kind\":\"topic_insight\"}', $3,'manual','completed','completed','{}',$4)",
      [publishedId, configId, 'manual:published', 'published'],
    );
    expect((await readerRole.query('SELECT id FROM public.published_topic_insights')).rows).toEqual(
      [{ id: publishedId }],
    );
    await owner.query('GRANT SELECT(id) ON public.automation_runs TO hzense_insight_reader');
    await expect(assertAutomationRole(readerRole, 'reader')).rejects.toThrow(
      'automation_role_invalid',
    );
    await owner.query('REVOKE SELECT(id) ON public.automation_runs FROM hzense_insight_reader');
    await assertAutomationRole(readerRole, 'reader');
    await owner.query('DELETE FROM public.automation_runs WHERE config_id=$1', [configId]);
    await owner.query('DELETE FROM public.automation_configs WHERE id=$1', [configId]);
  });
  it('links only original import batches owned by a finished, unleased source run', async () => {
    const operator = 'import-recovery';
    const config = await save(operator);
    const runId = randomUUID();
    const primary = automationStableId({ runId, kind: 'import' });
    const primaryItemId = randomUUID();
    const fallback = (attempt) =>
      automationStableId({ runId, itemId: primaryItemId, kind: 'import_fallback', attempt });
    const itemId = randomUUID();
    const foreign = randomUUID();
    const result = {
      sourceFallbacks: [
        { primaryItemId, batchId: fallback(0), itemId },
        { primaryItemId, batchId: fallback(1) },
        { primaryItemId, batchId: foreign, itemId },
      ],
    };
    const batchIds = [primary, fallback(0), fallback(1), foreign];
    const lookup = (ownerId = operator) =>
      readRecoverableAutomationImportBatches({ pool, owner: ownerId, batchIds });
    await owner.query(
      `INSERT INTO public.automation_runs
        (id,config_id,owner_id,config_revision,snapshot,slot,trigger,status,phase,result,finished_at)
       VALUES ($1,$2,$3,1,$4,'daily:fixture','scheduled','unknown','source_failed',$5,now())`,
      [runId, config.id, operator, config.config, result],
    );
    // Early versions and lost batch-create acknowledgements may not have result.batchId.
    const expected = [
      { runId, batchId: primary, itemId: null },
      { runId, batchId: fallback(0), itemId },
      { runId, batchId: fallback(1), itemId: null },
    ];
    expect((await lookup()).sort((a, b) => a.batchId.localeCompare(b.batchId))).toEqual(
      expected.sort((a, b) => a.batchId.localeCompare(b.batchId)),
    );
    expect(await lookup('another-operator')).toEqual([]);
    for (const change of [
      "status='running'",
      "status='queued'",
      "status='cancelled'",
      "status='unknown',lease_token=gen_random_uuid()",
      'lease_token=NULL,lease_until=now()',
      'lease_until=NULL,finished_at=NULL',
      `finished_at=now(),snapshot='{"kind":"topic_insight"}'`,
    ]) {
      await owner.query(`UPDATE public.automation_runs SET ${change} WHERE id=$1`, [runId]);
      expect(await lookup()).toEqual([]);
    }
    await owner.query('DELETE FROM public.automation_runs WHERE id=$1', [runId]);
    await owner.query('DELETE FROM public.automation_configs WHERE id=$1', [config.id]);
  });
  it('completes after JSONB reorders frozen evidence and publishes only after confirmation', async () => {
    await withTopicFixture(async (attempt) => {
      const inputs = [
        { id: 'signal-one', version: 3, revision: null, digest: 'a'.repeat(64) },
        { id: 'signal-two', version: null, revision: 7, digest: 'b'.repeat(64) },
      ];
      await beginTopicInsightExecution(attempt);
      await expect(beginTopicInsightExecution(attempt)).rejects.toThrow('stale_attempt');
      await freezeAutomationInputs({ ...attempt, snapshot: { inputs } });
      const stored = (await readAutomationRun(attempt)).frozen_inputs.inputs;
      expect(stored).toEqual(inputs);
      expect(JSON.stringify(stored)).not.toBe(JSON.stringify(inputs));
      const budget = await authorizeTopicInsightBudget({
        ...attempt,
        estimateMicrousd: 75000,
        calculation: {
          inputTokens: 2000,
          outputTokens: 72000,
          inputPriceMicrousdPerMillion: 1000000,
          outputPriceMicrousdPerMillion: 1000000,
          requestFeeMicrousd: 1000,
        },
        limits: { batch: 1000000, daily: 50000000 },
      });
      const result = { kind: 'topic_insight', inputs, report: { title: 'JSONB roundtrip' } };
      const completed = await updateAutomationRun({
        ...attempt,
        phase: 'completed',
        status: 'completed',
        result: { ...result, insightBudget: budget },
        costMicrousd: 27000,
        costSource: 'provider',
      });
      expect(completed).toMatchObject({
        status: 'completed',
        publication_status: 'private',
        charged_microusd: 27000,
        lease_token: null,
        result,
      });
      const visible = () =>
        readerRole.query('SELECT id,result FROM public.published_topic_insights WHERE id=$1', [
          attempt.id,
        ]);
      expect((await visible()).rows).toEqual([]);
      await publishAutomationInsight({ ...attempt, confirm: true });
      expect((await visible()).rows).toEqual([{ id: attempt.id, result }]);
      expect((await readAutomationRunDetail(attempt)).result).toEqual({
        ...result,
        insightBudget: budget,
      });
      await expect(readAutomationRunDetail({ ...attempt, owner: 'another-owner' })).rejects.toThrow(
        'not_found',
      );
      await publishAutomationInsight({ ...attempt, confirm: false });
      expect((await visible()).rows).toEqual([]);
    });
  });

  it.each([
    ['failed', 'insight_output_truncated'],
    ['unknown', 'outcome_unknown'],
  ])('keeps the approved budget in private detail after a %s report', async (status, errorCode) => {
    await withTopicFixture(async (attempt) => {
      await freezeAutomationInputs({ ...attempt, snapshot: { inputs: [{ id: 'public-signal' }] } });
      const budget = await authorizeTopicInsightBudget({
        ...attempt,
        estimateMicrousd: 75000,
        limits: { batch: 1000000, daily: 50000000 },
      });
      const result = { diagnostic: { errorCode } };
      await updateAutomationRun({ ...attempt, phase: status, status, result, errorCode });
      expect((await readAutomationRun(attempt)).result).toEqual(result);
      expect((await readAutomationRunDetail(attempt)).result).toEqual({
        ...result,
        insightBudget: budget,
      });
      expect(
        (
          await readerRole.query('SELECT id FROM public.published_topic_insights WHERE id=$1', [
            attempt.id,
          ])
        ).rows,
      ).toEqual([]);
    });
  });
  it.each([
    ['id', { id: 'different-signal' }],
    ['version', { version: 4 }],
    ['revision', { revision: 8 }],
    ['digest', { digest: 'c'.repeat(64) }],
    ['value type', { version: '3' }],
  ])(
    'rejects a changed frozen evidence %s without completing the task',
    async (_field, changed) => {
      await withTopicFixture(async (attempt) => {
        const inputs = [{ id: 'signal-one', version: 3, revision: 7, digest: 'a'.repeat(64) }];
        await beginTopicInsightExecution(attempt);
        await freezeAutomationInputs({ ...attempt, snapshot: { inputs } });
        await expect(
          updateAutomationRun({
            ...attempt,
            phase: 'completed',
            status: 'completed',
            result: { kind: 'topic_insight', inputs: [{ ...inputs[0], ...changed }] },
          }),
        ).rejects.toThrow('inputs_mismatch');
        expect(await readAutomationRun(attempt)).toMatchObject({
          status: 'running',
          phase: 'analyzing',
          result: null,
          frozen_inputs: { inputs },
        });
      });
    },
  );

  it('settles an AI-selected weekly report only against the exact selected frozen topic', async () => {
    await withTopicFixture(async (attempt) => {
      const inputs = [
        { id: 'signal-one', version: 1, digest: 'a'.repeat(64) },
        { id: 'signal-two', version: 1, digest: 'b'.repeat(64) },
      ];
      const window = { windowStart: '2026-11-02T00:00:00Z', windowEnd: '2026-11-09T00:00:00Z' };
      await freezeAutomationInputs({
        ...attempt,
        snapshot: {
          selectionMode: 'ai',
          ...window,
          inputs: [
            { topicId: 'topic-first', inputs: [...inputs, { id: 'signal-three', version: 3 }] },
            { topicId: 'topic-selected', inputs },
          ],
        },
      });
      const result = {
        kind: 'topic_insight',
        ...window,
        topicIds: ['topic-selected'],
        inputs,
        selectionReason: '本周出现了相互印证的部署证据。',
      };
      const complete = (patch) =>
        updateAutomationRun({
          ...attempt,
          status: 'completed',
          phase: 'completed',
          result: { ...result, ...patch },
        });
      for (const patch of [
        { topicIds: ['topic-first'] },
        { topicIds: ['unknown'] },
        { topicIds: ['topic-first', 'topic-selected'] },
        { inputs: inputs.toReversed() },
        { windowEnd: '2026-12-01' },
      ])
        await expect(complete(patch)).rejects.toThrow('inputs_mismatch');
      expect((await complete({})).result).toEqual(result);
    });
  });

  it('rejects missing frozen evidence and changed evidence array order', async () => {
    await withTopicFixture(async (attempt) => {
      const inputs = [
        { id: 'signal-one', version: 3, revision: null, digest: 'a'.repeat(64) },
        { id: 'signal-two', version: 4, revision: null, digest: 'b'.repeat(64) },
      ];
      const complete = (value) =>
        updateAutomationRun({
          ...attempt,
          phase: 'completed',
          status: 'completed',
          result: { kind: 'topic_insight', inputs: value },
        });
      await expect(complete(inputs)).rejects.toThrow('inputs_mismatch');
      await freezeAutomationInputs({ ...attempt, snapshot: { inputs } });
      for (const value of [undefined, null, [], [...inputs].reverse()])
        await expect(complete(value)).rejects.toThrow('inputs_mismatch');
    });
  });

  it('fences topic execution by owner, lease, phase, kind and frozen inputs', async () => {
    await withTopicFixture(async (attempt) => {
      await expect(
        beginTopicInsightExecution({ ...attempt, owner: 'other-owner' }),
      ).rejects.toThrow('stale_attempt');
      await expect(beginTopicInsightExecution({ ...attempt, token: randomUUID() })).rejects.toThrow(
        'stale_attempt',
      );
      for (const assignment of [
        "lease_until=clock_timestamp()-interval '1 second'",
        "phase='analyzing'",
        "snapshot=jsonb_set(snapshot,'{kind}','\"source_collection\"'::jsonb)",
        'frozen_inputs=\'{"inputs":[]}\'::jsonb',
        "status='completed'",
      ]) {
        await owner.query(`UPDATE public.automation_runs SET ${assignment} WHERE id=$1`, [
          attempt.id,
        ]);
        await expect(beginTopicInsightExecution(attempt)).rejects.toThrow('stale_attempt');
        await owner.query(
          `UPDATE public.automation_runs SET lease_until=clock_timestamp()+interval '10 minutes',
            phase='preparing',snapshot=jsonb_set(snapshot,'{kind}','"topic_insight"'::jsonb),
            frozen_inputs=NULL,status='running' WHERE id=$1`,
          [attempt.id],
        );
      }
      await beginTopicInsightExecution(attempt);
      expect((await readAutomationRun(attempt)).phase).toBe('preparing_topic');
    });
  });

  it('admits only one of two concurrent topic configurations and settles the other without cost', async () => {
    await withTopicFixture(async (first) => {
      await withTopicFixture(async (second) => {
        const other = new pg.Pool({ connectionString: url(roleNames[0]), max: 1 });
        try {
          const outcomes = await Promise.all([
            beginTopicInsightExecution(first),
            beginTopicInsightExecution({ ...second, pool: other }),
          ]);
          expect(outcomes.filter((outcome) => outcome === false)).toHaveLength(1);
          const [busy, admitted] = outcomes[0] === false ? [first, second] : [second, first];
          expect(await readAutomationRun(busy)).toMatchObject({
            status: 'failed',
            error_code: 'insight_generation_busy',
            cost_source: 'estimate',
            reserved_microusd: 0,
            charged_microusd: 0,
            lease_token: null,
            lease_until: null,
          });
          await expect(beginTopicInsightExecution(busy)).rejects.toThrow('stale_attempt');
          expect(await readAutomationRun(admitted)).toMatchObject({
            status: 'running',
            phase: 'preparing_topic',
            lease_token: admitted.token,
          });
        } finally {
          await other.end();
        }
      }, first.owner);
    });
  });

  it('reads recent topic fingerprints, distinct citations and public titles without disclosing drafts', async () => {
    await withTopicFixture(async (attempt) => {
      const topic = `topic-${randomUUID()}`;
      const history = (operator = attempt.owner, topicIds = [topic]) =>
        readTopicInsightHistory({ pool, owner: operator, topicIds });
      const inputs = await completeInsight(attempt, topic, ['a', 'b', 'c']);
      const entry = {
        topicIds: [topic],
        inputs,
        citedSignalIds: ['a', 'b', 'c'],
        publishedTitle: null,
      };
      expect(await history()).toEqual([entry]);
      expect(await history('another-owner')).toEqual([]);
      expect(await history(attempt.owner, ['unrelated'])).toEqual([]);
      await publishAutomationInsight({ ...attempt, confirm: true });
      expect(await history('another-owner')).toEqual([
        { ...entry, publishedTitle: 'Topic report' },
      ]);
      await owner.query(
        "UPDATE public.automation_runs SET finished_at=now()-interval '91 days' WHERE id=$1",
        [attempt.id],
      );
      expect(await history()).toEqual([]);
      await owner.query('UPDATE public.automation_runs SET finished_at=now() WHERE id=$1', [
        attempt.id,
      ]);
      await publishAutomationInsight({ ...attempt, confirm: false });
      expect(await history()).toEqual([]);
    });
  });

  it('requires a conflict-bound confirmation for 80% same-topic citation overlap across owners', async () => {
    await withTopicFixture(async (prior) => {
      const topic = `topic-${randomUUID()}`;
      await completeInsight(prior, topic, ['a', 'b', 'c', 'd', 'e']);
      await publishAutomationInsight({ ...prior, confirm: true });
      await withTopicFixture(async (next) => {
        await completeInsight(next, topic, ['a', 'b', 'c', 'e', 'f']);
        const publish = (overlapConfirmation) =>
          publishAutomationInsight({ ...next, confirm: true, overlapConfirmation });
        const rejection = await publish().catch((error) => error);
        expect(rejection).toMatchObject({
          code: 'insight_publication_overlap',
          overlapConfirmation: expect.any(String),
        });
        await expect(publish(randomUUID())).rejects.toThrow('insight_publication_overlap');
        expect((await readAutomationRun(next)).publication_status).toBe('private');
        expect((await publish(rejection.overlapConfirmation)).publication_status).toBe('published');
        expect((await publish()).publication_status).toBe('published');
        await publishAutomationInsight({ ...next, confirm: false });
      });
      for (const [id, ids] of [
        [topic, ['a', 'b', 'c', 'f', 'g']],
        ['other-topic', ['a', 'b', 'c', 'd', 'e']],
      ]) {
        await withTopicFixture(async (next) => {
          await completeInsight(next, id, ids);
          expect(
            (await publishAutomationInsight({ ...next, confirm: true })).publication_status,
          ).toBe('published');
        });
      }
    });
  });

  it('does not let concurrent publications both bypass the overlap check', async () => {
    await withTopicFixture(async (first) => {
      await withTopicFixture(async (second) => {
        const topic = `topic-${randomUUID()}`;
        await completeInsight(first, topic, ['a', 'b', 'c']);
        await completeInsight(second, topic, ['a', 'b', 'c']);
        const other = new pg.Pool({ connectionString: url(roleNames[0]), max: 1 });
        try {
          const outcomes = await Promise.allSettled([
            publishAutomationInsight({ ...first, confirm: true }),
            publishAutomationInsight({ ...second, pool: other, confirm: true }),
          ]);
          expect(outcomes.map((item) => item.status).sort()).toEqual(['fulfilled', 'rejected']);
          expect(outcomes.find((item) => item.status === 'rejected').reason.code).toBe(
            'insight_publication_overlap',
          );
          const [published, blocked] =
            outcomes[0].status === 'fulfilled' ? [first, second] : [second, first];
          const saved = await readAutomationRun(published);
          expect(saved.publication_status).toBe('published');
          expect((await readAutomationRun(blocked)).publication_status).toBe('private');
          const replay = await publishAutomationInsight({ ...published, confirm: true });
          expect(replay.published_at).toEqual(saved.published_at);
        } finally {
          await other.end();
        }
      });
    });
  });

  it('settles old source-failure provider receipts across owners without rewriting the failed tasks', async () => {
    await withBudgetFixture(async ({ queue, record }) => {
      const ids = [];
      for (const [phase, charged] of [
        ['source_failed', 7903],
        ['candidate_tasks_queued', 7349],
      ]) {
        ids.push(
          await record({
            phase,
            charged,
            result: {
              discovery: { articles: [] },
              discoveryCostSource: 'provider',
              discoveryCostMicrousd: charged,
            },
          }),
        );
      }
      const before = (
        await owner.query(
          'SELECT * FROM public.automation_runs WHERE id=ANY($1::uuid[]) ORDER BY id',
          [ids],
        )
      ).rows;
      const next = await queue();
      const run = await admitTopic({
        pool,
        ...next,
        limits: { batch: 5000000, daily: 10000000, reserve: 5000000 },
      });
      expect(run).toMatchObject({ status: 'running', reserved_microusd: 5000000 });
      // Exact receipt boundary proves the two old reservations became 15,252,
      // not zero. The new running claim still consumes its complete reservation.
      const blocked = await queue();
      expect(
        await admitTopic({
          pool,
          ...blocked,
          limits: { batch: 4984749, daily: 10000000, reserve: 4984749 },
        }),
      ).toBeNull();
      expect(await readAutomationRun({ pool, ...blocked })).toMatchObject({
        status: 'failed',
        phase: 'insight_failed',
        error_code: 'insight_daily_budget_exceeded',
        reserved_microusd: 0,
      });
      expect(
        (
          await owner.query(
            'SELECT * FROM public.automation_runs WHERE id=ANY($1::uuid[]) ORDER BY id',
            [ids],
          )
        ).rows,
      ).toEqual(before);
    });
  });
  it.each([
    ['missing receipt', { result: {} }],
    ['null result', { result: null }],
    ['estimated charge', { costSource: 'estimate' }],
    ['reserve charge', { costSource: 'reserve' }],
    ['missing charge source', { costSource: null }],
    [
      'discovery estimate',
      { result: { discoveryCostSource: 'estimate', discoveryCostMicrousd: 7903 } },
    ],
    ['missing receipt source', { result: { discoveryCostMicrousd: 7903 } }],
    [
      'receipt amount mismatch',
      { result: { discoveryCostSource: 'provider', discoveryCostMicrousd: 7349 } },
    ],
    [
      'string receipt',
      { result: { discoveryCostSource: 'provider', discoveryCostMicrousd: '7903' } },
    ],
    ['null receipt', { result: { discoveryCostSource: 'provider', discoveryCostMicrousd: null } }],
    [
      'object receipt',
      { result: { discoveryCostSource: 'provider', discoveryCostMicrousd: { value: 7903 } } },
    ],
    [
      'array receipt',
      { result: { discoveryCostSource: 'provider', discoveryCostMicrousd: [7903] } },
    ],
    [
      'boolean receipt',
      { result: { discoveryCostSource: 'provider', discoveryCostMicrousd: true } },
    ],
    [
      'negative receipt',
      { result: { discoveryCostSource: 'provider', discoveryCostMicrousd: -7903 } },
    ],
    [
      'fractional receipt',
      { result: { discoveryCostSource: 'provider', discoveryCostMicrousd: 7903.5 } },
    ],
    [
      'invalid numeric text',
      { result: { discoveryCostSource: 'provider', discoveryCostMicrousd: 'not-a-number' } },
    ],
    ['missing discovery configuration', { snapshot: { kind: 'source_collection' } }],
    ['null discovery configuration', { snapshot: { kind: 'source_collection', discovery: null } }],
    ['array discovery configuration', { snapshot: { kind: 'source_collection', discovery: [] } }],
    ['discovery failure phase', { phase: 'discovery_failed' }],
    ['still running', { status: 'running' }],
    ['topic insight', { snapshot: { kind: 'topic_insight', discovery: {} } }],
    ['remaining lease token', { leaseToken: randomUUID() }],
    ['remaining lease expiry', { leaseUntil: new Date(0) }],
    ['no terminal timestamp', { finished: false }],
  ])('retains the reservation for %s without unsafe JSON casts', async (_name, changes) => {
    await withBudgetFixture(async ({ queue, record }) => {
      const id = await record(changes);
      const before = (await owner.query('SELECT * FROM public.automation_runs WHERE id=$1', [id]))
        .rows[0];
      const next = await queue();
      expect(
        await admitTopic({
          pool,
          ...next,
          limits: { batch: 5000000, daily: 5015252, reserve: 5000000 },
        }),
      ).toBeNull();
      expect(await readAutomationRun({ pool, ...next })).toMatchObject({
        status: 'failed',
        phase: 'insight_failed',
        error_code: 'insight_daily_budget_exceeded',
        charged_microusd: 0,
        reserved_microusd: 0,
      });
      expect(
        (await owner.query('SELECT * FROM public.automation_runs WHERE id=$1', [id])).rows[0],
      ).toEqual(before);
    });
  });
  it('accepts a genuine zero-cost provider receipt without retaining its reservation', async () => {
    await withBudgetFixture(async ({ queue, record }) => {
      await record({
        charged: 0,
        result: { discoveryCostSource: 'provider', discoveryCostMicrousd: 0 },
      });
      expect(
        await admitTopic({
          pool,
          ...(await queue()),
          limits: { batch: 5000000, daily: 5000000, reserve: 5000000 },
        }),
      ).toMatchObject({ status: 'running', reserved_microusd: 5000000 });
    });
  });
  it('settles a definite discovery refusal at zero, releases its reservation and prevents replay', async () => {
    await withBudgetFixture(async ({ queue }) => {
      const limits = { batch: 5000000, daily: 5000000, reserve: 5000000 };
      const task = await queue({ discovery: true });
      const run = await claimAutomationRun({ pool, ...task, limits });
      expect(run.reserved_microusd).toBe(0);
      const attempt = { pool, ...task, token: run.lease_token, estimateMicrousd: 5000000, limits };
      await beginSourceDiscovery(attempt);
      const result = {
        discoveryRejection: {
          version: 1,
          httpStatus: 403,
          accounting: 'request_rejected',
        },
      };
      await updateAutomationRun({
        ...attempt,
        status: 'failed',
        phase: 'discovery_rejected',
        errorCode: 'provider_rejected',
        result,
        costMicrousd: 0,
        costSource: 'estimate',
      });
      const saved = await readAutomationRun({ pool, ...task });
      expect(saved).toMatchObject({
        status: 'failed',
        phase: 'discovery_rejected',
        error_code: 'provider_rejected',
        result,
        // Preserve the original reservation as audit history, not settled spend.
        reserved_microusd: 5000000,
        charged_microusd: 0,
        cost_source: 'estimate',
        lease_token: null,
        lease_until: null,
      });
      expect(saved.finished_at).not.toBeNull();
      expect(await claimAutomationRun({ pool, ...task, limits })).toBeNull();
      await expect(beginSourceDiscovery(attempt)).rejects.toThrow('stale_attempt');
      expect(await readAutomationRun({ pool, ...task })).toEqual(saved);
      expect(await admitTopic({ pool, ...(await queue()), limits })).toMatchObject({
        status: 'running',
        reserved_microusd: 5000000,
      });
    });
  });
  it.each([
    [
      'unknown outcome without a receipt',
      {
        status: 'unknown',
        phase: 'discovery_failed',
        errorCode: 'provider_timeout',
        result: {},
      },
      5000000,
      'reserve',
    ],
    [
      'failed task with a confirmed provider charge',
      {
        status: 'failed',
        phase: 'discovery_failed',
        errorCode: 'provider_rejected',
        result: { discoveryCostMicrousd: 7293, discoveryCostSource: 'provider' },
        costMicrousd: 7293,
        costSource: 'provider',
      },
      7293,
      'provider',
    ],
  ])('does not free budget for %s', async (_name, settlement, charged, source) => {
    await withBudgetFixture(async ({ queue }) => {
      const limits = { batch: 5000000, daily: 5000000, reserve: 5000000 };
      const task = await queue({ discovery: true });
      const run = await claimAutomationRun({ pool, ...task, limits });
      expect(run.reserved_microusd).toBe(0);
      const attempt = { pool, ...task, token: run.lease_token, estimateMicrousd: 5000000, limits };
      await beginSourceDiscovery(attempt);
      await updateAutomationRun({ ...attempt, ...settlement });
      expect(await readAutomationRun({ pool, ...task })).toMatchObject({
        status: settlement.status,
        reserved_microusd: 5000000,
        charged_microusd: charged,
        cost_source: source,
      });
      const next = await queue();
      expect(await admitTopic({ pool, ...next, limits })).toBeNull();
      expect(await readAutomationRun({ pool, ...next })).toMatchObject({
        status: 'failed',
        phase: 'insight_failed',
        error_code: 'insight_daily_budget_exceeded',
        reserved_microusd: 0,
        charged_microusd: 0,
      });
    });
  });
  it.each(['unknown', 'running', 'completed'])(
    'accounts for a %s charge above its original reservation',
    async (status) => {
      await withBudgetFixture(async ({ queue, record }) => {
        await record({
          status,
          charged: 6000000,
          result: { discoveryCostSource: 'provider', discoveryCostMicrousd: 6000000 },
        });
        const next = await queue();
        expect(
          await admitTopic({
            pool,
            ...next,
            limits: { batch: 5000000, daily: 10000000, reserve: 5000000 },
          }),
        ).toBeNull();
        expect(await readAutomationRun({ pool, ...next })).toMatchObject({
          phase: 'insight_failed',
          error_code: 'insight_daily_budget_exceeded',
        });
      });
    },
  );
  it('uses the UTC budget day regardless of the database session timezone', async () => {
    await withBudgetFixture(async ({ queue, record }) => {
      await record({ charged: 10000000, dayOffset: -1 });
      await record({ charged: 10000000, dayOffset: 1 });
      await record();
      const timezone = (
        await adminRole.query(
          `SELECT CASE WHEN (clock_timestamp() AT TIME ZONE 'UTC')::time < time '12:00'
            THEN 'Etc/GMT+12' ELSE 'Pacific/Kiritimati' END AS timezone`,
        )
      ).rows[0].timezone;
      const previousTimezone = (await adminRole.query('SHOW TimeZone')).rows[0].TimeZone;
      await adminRole.query("SELECT set_config('TimeZone',$1,false)", [timezone]);
      try {
        expect(
          (
            await adminRole.query(
              "SELECT CURRENT_DATE<>(clock_timestamp() AT TIME ZONE 'UTC')::date AS different",
            )
          ).rows[0].different,
        ).toBe(true);
        const next = await queue();
        expect(
          await admitTopic({
            pool,
            ...next,
            limits: { batch: 5000000, daily: 5007903, reserve: 5000000 },
          }),
        ).toMatchObject({ status: 'running', reserved_microusd: 5000000 });
        expect(
          (
            await owner.query(
              "SELECT budget_day=(clock_timestamp() AT TIME ZONE 'UTC')::date AS utc_day FROM public.automation_runs WHERE id=$1",
              [next.id],
            )
          ).rows[0].utc_day,
        ).toBe(true);
      } finally {
        await adminRole.query("SELECT set_config('TimeZone',$1,false)", [previousTimezone]);
      }
    });
  });
  it('serializes paid admissions after receipt settlement instead of overspending freed reservations', async () => {
    await withBudgetFixture(async ({ queue, record }) => {
      await record();
      const tasks = [await queue(), await queue()];
      // Reuse the existing restricted-role connection plus exactly one new
      // connection to stay within that role's CONNECTION LIMIT 2.
      const concurrentPool = new pg.Pool({ connectionString: url(roleNames[0]), max: 1 });
      try {
        const runs = await Promise.all(
          tasks.map((task, index) =>
            admitTopic({
              pool: index === 0 ? pool : concurrentPool,
              ...task,
              limits: { batch: 5000000, daily: 10000000, reserve: 5000000 },
            }),
          ),
        );
        expect(runs.filter(Boolean)).toHaveLength(1);
        expect(runs.filter((run) => run === null)).toHaveLength(1);
        const saved = [];
        for (const task of tasks) saved.push(await readAutomationRun({ pool, ...task }));
        expect(saved.map((run) => run.status).sort()).toEqual(['failed', 'running']);
        expect(saved.find((run) => run.status === 'failed').error_code).toBe(
          'insight_daily_budget_exceeded',
        );
      } finally {
        await concurrentPool.end();
      }
    });
  });
  it('reserves the report estimate once after freezing evidence and protects the paid phase', async () => {
    await withBudgetFixture(async ({ queue }) => {
      const limits = { batch: 50, daily: 100, reserve: 1 };
      const task = await queue();
      const run = await claimAutomationRun({ pool, ...task, limits });
      const attempt = { pool, ...task, token: run.lease_token, limits, estimateMicrousd: 45 };
      expect(run.reserved_microusd).toBe(0);
      await expect(authorizeTopicInsightBudget(attempt)).rejects.toThrow('stale_attempt');
      const snapshot = { inputs: [{ id: 'public-signal' }] };
      await freezeAutomationInputs({ ...attempt, snapshot });
      await owner.query('UPDATE public.automation_runs SET reserved_microusd=60 WHERE id=$1', [
        task.id,
      ]);
      const budget = await authorizeTopicInsightBudget(attempt);
      expect(budget).toMatchObject({ estimatedMicrousd: 45, dailyUsedMicrousd: 0 });
      await expect(freezeAutomationInputs({ ...attempt, snapshot })).rejects.toThrow(
        'stale_attempt',
      );
      await expect(authorizeTopicInsightBudget(attempt)).rejects.toThrow('stale_attempt');
      expect(await readAutomationRun(attempt)).toMatchObject({
        phase: 'generating_topic',
        reserved_microusd: 45,
        result: null,
        frozen_inputs: { ...snapshot, insightBudget: budget },
      });
    });
  });
  it.each([
    [6, 0, 'insight_batch_budget_exceeded'],
    [3, 8, 'insight_daily_budget_exceeded'],
  ])(
    'persists a report refusal before any model charge (%s against %s used)',
    async (estimateMicrousd, used, code) => {
      await withBudgetFixture(async ({ queue, record }) => {
        await record({ status: 'completed', charged: used });
        const task = await queue();
        const attempt = await prepareTopic({ pool, ...task, limits: { batch: 5, daily: 10 } });
        const calculation = {
          inputTokens: 2,
          outputTokens: estimateMicrousd - 2,
          inputPriceMicrousdPerMillion: 1000000,
          outputPriceMicrousdPerMillion: 1000000,
          requestFeeMicrousd: 0,
        };
        await expect(
          authorizeTopicInsightBudget({ ...attempt, estimateMicrousd, calculation }),
        ).rejects.toMatchObject({
          code,
          budget: { estimatedMicrousd: estimateMicrousd, dailyRemainingMicrousd: 10 - used },
        });
        expect(await readAutomationRun(attempt)).toMatchObject({
          phase: 'insight_failed',
          status: 'failed',
          error_code: code,
          reserved_microusd: 0,
          charged_microusd: 0,
          cost_source: 'estimate',
          lease_token: null,
          result: { insightBudget: { estimatedMicrousd: estimateMicrousd, calculation } },
        });
        await expect(
          authorizeTopicInsightBudget({ ...attempt, estimateMicrousd: 0 }),
        ).rejects.toThrow('stale_attempt');
      });
    },
  );
  it('lists only the saved numeric pre-call estimate on failed reports and distinguishes a legacy reservation', async () => {
    await withBudgetFixture(async ({ queue }) => {
      const task = await queue();
      const summary = async () =>
        (await readAutomationDashboard({ pool, owner: task.owner })).runs.find(
          (run) => run.id === task.id,
        );
      await owner.query(
        `UPDATE public.automation_runs SET status='failed',error_code='budget_exceeded',
          result='{"providerDiagnostic":{"code":"budget_exceeded"}}',reserved_microusd=1250000 WHERE id=$1`,
        [task.id],
      );
      expect(await summary()).toMatchObject({
        insight_estimated_microusd: null,
        reserved_microusd: 1250000,
      });
      expect((await readAutomationRunDetail({ pool, ...task })).reserved_microusd).toBe(1250000);
      for (const [result, frozen, expected] of [
        [{ insightBudget: { version: 1, estimatedMicrousd: 5000001 } }, null, 5000001],
        [{}, { insightBudget: { version: 1, estimatedMicrousd: 0 } }, 0],
        [{}, { insightBudget: { version: 1, estimatedMicrousd: { private: 'input' } } }, null],
      ]) {
        await owner.query(
          'UPDATE public.automation_runs SET result=$2::jsonb,frozen_inputs=$3::jsonb WHERE id=$1',
          [task.id, JSON.stringify(result), frozen && JSON.stringify(frozen)],
        );
        const row = await summary();
        expect(row.insight_estimated_microusd).toBe(expected);
        expect(row.result).not.toHaveProperty('insightBudget');
        expect(row).not.toHaveProperty('frozen_inputs');
      }
    });
  });
  it('admits discovery using its model estimate above the old fixed reservation', async () => {
    await withBudgetFixture(async ({ queue }) => {
      const task = await queue({ discovery: true });
      const limits = { batch: 5000000, daily: 10000000, reserve: 1250000 };
      const run = await claimAutomationRun({ pool, ...task, limits });
      expect(run).toMatchObject({ status: 'running', phase: 'preparing', reserved_microusd: 0 });
      const attempt = { pool, ...task, token: run.lease_token, estimateMicrousd: 2500000, limits };
      expect(await beginSourceDiscovery(attempt)).toEqual({
        version: 1,
        estimatedMicrousd: 2500000,
        batchLimitMicrousd: 5000000,
        dailyLimitMicrousd: 10000000,
        dailyUsedMicrousd: 0,
        dailyRemainingMicrousd: 10000000,
      });
      expect(await readAutomationRun({ pool, ...task })).toMatchObject({
        status: 'running',
        phase: 'discovering',
        reserved_microusd: 2500000,
        charged_microusd: 0,
      });
      await expect(beginSourceDiscovery(attempt)).rejects.toThrow('stale_attempt');
    });
  });
  it.each([
    [5000001, 0, 'discovery_batch_budget_exceeded'],
    [2500000, 8000000, 'discovery_daily_budget_exceeded'],
  ])(
    'refuses estimate %s against spend %s before consuming the paid fence',
    async (estimateMicrousd, spent, code) => {
      await withBudgetFixture(async ({ queue, record }) => {
        if (spent) await record({ status: 'completed', charged: spent });
        const task = await queue({ discovery: true });
        const limits = { batch: 5000000, daily: 10000000, reserve: 1250000 };
        const run = await claimAutomationRun({ pool, ...task, limits });
        const before = await readAutomationRun({ pool, ...task });
        const error = await beginSourceDiscovery({
          pool,
          ...task,
          token: run.lease_token,
          estimateMicrousd,
          limits,
        }).catch((error) => error);
        expect(error).toBeInstanceOf(AutomationBudgetError);
        expect(error).toMatchObject({
          code,
          budget: {
            version: 1,
            estimatedMicrousd: estimateMicrousd,
            batchLimitMicrousd: 5000000,
            dailyLimitMicrousd: 10000000,
            dailyUsedMicrousd: spent,
            dailyRemainingMicrousd: 10000000 - spent,
          },
        });
        const refused = await readAutomationRun({ pool, ...task });
        expect(refused).toMatchObject({
          snapshot: before.snapshot,
          status: 'failed',
          phase: 'discovery_failed',
          error_code: code,
          charged_microusd: 0,
          cost_source: 'estimate',
          reserved_microusd: 0,
          lease_token: null,
          lease_until: null,
          result: { discoveryBudget: error.budget },
        });
        expect(refused.finished_at).not.toBeNull();
        await expect(
          beginSourceDiscovery({
            pool,
            ...task,
            token: run.lease_token,
            estimateMicrousd: 1,
            limits,
          }),
        ).rejects.toThrow('stale_attempt');
        expect(await readAutomationRun({ pool, ...task })).toEqual(refused);
      });
    },
  );
  it.each([0, -1])(
    'replaces an old preparing reservation from UTC day offset %s without double counting',
    async (dayOffset) => {
      await withBudgetFixture(async ({ queue, record }) => {
        await record({ status: 'completed', charged: 7000000 });
        const task = await queue({ discovery: true });
        const run = await claimAutomationRun({ pool, ...task });
        await owner.query(
          "UPDATE public.automation_runs SET reserved_microusd=5000000,budget_day=(clock_timestamp() AT TIME ZONE 'UTC')::date+$2::integer WHERE id=$1",
          [task.id, dayOffset],
        );
        const budget = await beginSourceDiscovery({
          pool,
          ...task,
          token: run.lease_token,
          estimateMicrousd: 3000000,
          limits: { batch: 5000000, daily: 10000000 },
        });
        expect(budget.dailyUsedMicrousd).toBe(7000000);
        expect(budget.dailyRemainingMicrousd).toBe(3000000);
        expect(await readAutomationRun({ pool, ...task })).toMatchObject({
          phase: 'discovering',
          reserved_microusd: 3000000,
        });
        expect(
          (
            await owner.query(
              "SELECT budget_day=(clock_timestamp() AT TIME ZONE 'UTC')::date AS current_day FROM public.automation_runs WHERE id=$1",
              [task.id],
            )
          ).rows[0].current_day,
        ).toBe(true);
      });
    },
  );
  it('checks discovery against current UTC usage when a preparing task crosses the budget day', async () => {
    await withBudgetFixture(async ({ queue, record }) => {
      await record({ status: 'completed', charged: 10000000, dayOffset: -1 });
      await record({ status: 'completed', charged: 10000000, dayOffset: 1 });
      await record({ status: 'completed', charged: 7500000 });
      const task = await queue({ discovery: true });
      const run = await claimAutomationRun({ pool, ...task });
      await owner.query(
        "UPDATE public.automation_runs SET budget_day=(clock_timestamp() AT TIME ZONE 'UTC')::date-1 WHERE id=$1",
        [task.id],
      );
      const previous = (await adminRole.query('SHOW TimeZone')).rows[0].TimeZone;
      const timezone = (
        await adminRole.query(
          "SELECT CASE WHEN (clock_timestamp() AT TIME ZONE 'UTC')::time < time '12:00' THEN 'Etc/GMT+12' ELSE 'Pacific/Kiritimati' END AS timezone",
        )
      ).rows[0].timezone;
      await adminRole.query("SELECT set_config('TimeZone',$1,false)", [timezone]);
      try {
        const budget = await beginSourceDiscovery({
          pool,
          ...task,
          token: run.lease_token,
          estimateMicrousd: 2500000,
          limits: { batch: 5000000, daily: 10000000 },
        });
        expect(budget.dailyUsedMicrousd).toBe(7500000);
        expect(
          (
            await owner.query(
              "SELECT budget_day=(clock_timestamp() AT TIME ZONE 'UTC')::date AS current_day FROM public.automation_runs WHERE id=$1",
              [task.id],
            )
          ).rows[0].current_day,
        ).toBe(true);
      } finally {
        await adminRole.query("SELECT set_config('TimeZone',$1,false)", [previous]);
      }
    });
  });
  it('serializes actual discovery estimates across owners at the paid fence', async () => {
    await withBudgetFixture(async ({ queue }) => {
      const tasks = [await queue({ discovery: true }), await queue({ discovery: true })];
      const attempts = [];
      for (const task of tasks) {
        const run = await claimAutomationRun({ pool, ...task });
        attempts.push({
          ...task,
          token: run.lease_token,
          estimateMicrousd: 3000000,
          limits: { batch: 5000000, daily: 5000000 },
        });
      }
      const concurrentPool = new pg.Pool({ connectionString: url(roleNames[0]), max: 1 });
      try {
        const outcomes = await Promise.allSettled(
          attempts.map((attempt, index) =>
            beginSourceDiscovery({ pool: index === 0 ? pool : concurrentPool, ...attempt }),
          ),
        );
        expect(outcomes.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
        const rejection = outcomes.find(({ status }) => status === 'rejected').reason;
        expect(rejection).toBeInstanceOf(AutomationBudgetError);
        expect(rejection).toMatchObject({
          code: 'discovery_daily_budget_exceeded',
          budget: { dailyUsedMicrousd: 3000000, dailyRemainingMicrousd: 2000000 },
        });
        const saved = [];
        for (const task of tasks) saved.push(await readAutomationRun({ pool, ...task }));
        expect(saved.map((row) => row.phase).sort()).toEqual(['discovering', 'discovery_failed']);
        expect(saved.map((row) => row.reserved_microusd).sort()).toEqual([0, 3000000]);
      } finally {
        await concurrentPool.end();
      }
    });
  });
  it('shares the same budget lock between insight and discovery admission', async () => {
    await withBudgetFixture(async ({ queue }) => {
      const source = await queue({ discovery: true });
      const insight = await queue();
      const run = await claimAutomationRun({ pool, ...source });
      const limits = { batch: 5000000, daily: 5000000, reserve: 3000000 };
      const concurrentPool = new pg.Pool({ connectionString: url(roleNames[0]), max: 1 });
      try {
        const result = await Promise.allSettled([
          beginSourceDiscovery({
            pool,
            ...source,
            token: run.lease_token,
            estimateMicrousd: 3000000,
            limits,
          }),
          admitTopic({ pool: concurrentPool, ...insight, limits }),
        ]);
        const admitted = result.filter((row) => row.status === 'fulfilled' && row.value !== null);
        expect(admitted).toHaveLength(1);
        const records = [
          await readAutomationRun({ pool, ...source }),
          await readAutomationRun({ pool, ...insight }),
        ];
        expect(records.reduce((sum, row) => sum + row.reserved_microusd, 0)).toBe(3000000);
      } finally {
        await concurrentPool.end();
      }
    });
  });
  it('atomically serializes a budget refusal against a competing admission of the same task', async () => {
    await withBudgetFixture(async ({ queue }) => {
      const task = await queue({ discovery: true });
      const run = await claimAutomationRun({ pool, ...task });
      const input = {
        ...task,
        token: run.lease_token,
        limits: { batch: 5000000, daily: 10000000 },
      };
      const concurrentPool = new pg.Pool({ connectionString: url(roleNames[0]), max: 1 });
      try {
        const [refusal, admission] = await Promise.allSettled([
          beginSourceDiscovery({ pool, ...input, estimateMicrousd: 5000001 }),
          beginSourceDiscovery({ pool: concurrentPool, ...input, estimateMicrousd: 2500000 }),
        ]);
        const saved = await readAutomationRun({ pool, ...task });
        if (admission.status === 'fulfilled') {
          expect(refusal.reason.code).toBe('stale_attempt');
          expect(saved).toMatchObject({
            status: 'running',
            phase: 'discovering',
            reserved_microusd: 2500000,
            cost_source: null,
          });
          expect(saved.lease_token).toBe(run.lease_token);
        } else {
          expect(refusal.reason).toBeInstanceOf(AutomationBudgetError);
          expect(admission.reason.code).toBe('stale_attempt');
          expect(saved).toMatchObject({
            status: 'failed',
            phase: 'discovery_failed',
            reserved_microusd: 0,
            charged_microusd: 0,
            cost_source: 'estimate',
            lease_token: null,
          });
        }
      } finally {
        await concurrentPool.end();
      }
    });
  });
  it('does not let an earlier pre-call failure overwrite an admitted discovery task', async () => {
    await withBudgetFixture(async ({ queue }) => {
      const task = await queue({ discovery: true });
      const run = await claimAutomationRun({ pool, ...task });
      const attempt = { pool, ...task, token: run.lease_token };
      await beginSourceDiscovery({
        ...attempt,
        estimateMicrousd: 2500000,
        limits: { batch: 5000000, daily: 10000000 },
      });
      const before = await readAutomationRun({ pool, ...task });
      await expect(
        updateAutomationRun({
          ...attempt,
          expectedPhase: 'preparing',
          phase: 'discovery_failed',
          status: 'failed',
          errorCode: 'profile_not_ready',
          costMicrousd: 0,
          costSource: 'estimate',
          result: {},
        }),
      ).rejects.toThrow('stale_attempt');
      expect(await readAutomationRun({ pool, ...task })).toEqual(before);
    });
  });
  it('rejects a delayed dispatch checkpoint after another receipt in the same phase', async () => {
    await withBudgetFixture(async ({ queue }) => {
      const task = await queue({ discovery: true });
      const run = await claimAutomationRun({ pool, ...task });
      const target = { pool, ...task, token: run.lease_token, phase: 'dispatching_candidates' };
      const initial = { batchId: randomUUID(), generationIds: [] };
      const first = { ...initial, generationIds: [randomUUID()] };
      await updateAutomationRun({ ...target, result: initial });
      await updateAutomationRun({
        ...target,
        expectedPhase: target.phase,
        expectedResult: { generationIds: [], batchId: initial.batchId },
        result: first,
      });
      await expect(
        updateAutomationRun({
          ...target,
          expectedPhase: target.phase,
          expectedResult: initial,
          result: { ...initial, failed: 1 },
        }),
      ).rejects.toThrow('stale_attempt');
      expect((await readAutomationRun({ pool, ...task })).result).toEqual(first);
    });
  });
  it('settles a genuine pre-call failure only while the task is still preparing', async () => {
    await withBudgetFixture(async ({ queue }) => {
      const task = await queue({ discovery: true });
      const run = await claimAutomationRun({ pool, ...task });
      await updateAutomationRun({
        pool,
        ...task,
        token: run.lease_token,
        expectedPhase: 'preparing',
        phase: 'discovery_failed',
        status: 'failed',
        errorCode: 'profile_not_ready',
        costMicrousd: 0,
        costSource: 'estimate',
        result: {},
      });
      expect(await readAutomationRun({ pool, ...task })).toMatchObject({
        status: 'failed',
        phase: 'discovery_failed',
        reserved_microusd: 0,
        charged_microusd: 0,
        cost_source: 'estimate',
        lease_token: null,
      });
    });
  });
  it.each([
    ['expired', "lease_until=clock_timestamp()-interval '1 second'"],
    ['paid phase', "phase='discovering'"],
    ['charged preparing task', 'charged_microusd=1'],
    ['settled preparing task', "cost_source='provider'"],
    ['missing discovery', "snapshot=snapshot-'discovery'"],
    ['null discovery', "snapshot=jsonb_set(snapshot,'{discovery}','null')"],
    ['wrong kind', "snapshot=jsonb_set(snapshot,'{kind}','\"topic_insight\"')"],
  ])('does not admit %s or release its historical reservation', async (_label, mutation) => {
    await withBudgetFixture(async ({ queue }) => {
      const task = await queue({ discovery: true });
      const run = await claimAutomationRun({ pool, ...task });
      await owner.query(
        `UPDATE public.automation_runs SET reserved_microusd=1250000,${mutation} WHERE id=$1`,
        [task.id],
      );
      const before = await readAutomationRun({ pool, ...task });
      await expect(
        beginSourceDiscovery({
          pool,
          ...task,
          token: run.lease_token,
          estimateMicrousd: 2500000,
          limits: { batch: 5000000, daily: 10000000 },
        }),
      ).rejects.toThrow('stale_attempt');
      expect(await readAutomationRun({ pool, ...task })).toEqual(before);
    });
  });
  it('discovery fences paid execution, preserves receipts and keeps source results private', async () => {
    const pool = {
      connect: async () => ({ query: (...args) => adminRole.query(...args), release() {} }),
    };
    const operator = 'discovery-test-owner';
    const configId = randomUUID(),
      id = randomUUID();
    await saveAutomationConfig({
      pool,
      owner: operator,
      request: {
        id: configId,
        expectedRevision: 0,
        consent: true,
        config: {
          name: 'Discovery',
          kind: 'source_collection',
          enabled: false,
          frequency: 'daily',
          sourceUrls: [],
          topicIds: ['topic-ai'],
          profileId: randomUUID(),
          profileRevision: 1,
          discovery: { keywords: [], lookbackDays: 2, maxSources: 5 },
        },
      },
    });
    const request = { configId, expectedRevision: 1, requestId: id, consent: true };
    expect((await enqueueAutomation({ pool, owner: operator, request })).created).toBe(true);
    expect((await enqueueAutomation({ pool, owner: operator, request })).created).toBe(false);
    const run = await claimAutomationRun({
      pool,
      owner: operator,
      id,
      limits: { batch: 1000000, daily: 5000000, reserve: 500000 },
    });
    expect(run.reserved_microusd).toBe(0);
    expect(await claimAutomationRun({ pool, owner: operator, id, limits: {} })).toBeNull();
    const args = {
      pool,
      owner: operator,
      id,
      token: run.lease_token,
      estimateMicrousd: 500000,
      limits: { batch: 1000000, daily: 5000000 },
    };
    await beginSourceDiscovery(args);
    await expect(beginSourceDiscovery(args)).rejects.toThrow('stale_attempt');
    await expect(beginSourceDiscovery({ ...args, owner: 'another-owner' })).rejects.toThrow(
      'stale_attempt',
    );
    const result = {
      discovery: {
        searchRequests: 1,
        articles: [{ url: 'https://example.com/discovered-only' }],
      },
      queuedSources: [
        { url: 'https://example.com/news', generationId: randomUUID() },
        {
          url: 'https://example.com/partner',
          originalUrl: 'https://example.com/blocked-original',
          generationId: randomUUID(),
        },
        {
          url: 'https://example.com/partner',
          originalUrl: 'https://example.com/news',
          generationId: randomUUID(),
        },
        ...[undefined, null, '', 'invalid-id', 123, { id: randomUUID() }].map((generationId) => ({
          url: 'https://example.com/not-queued',
          originalUrl: 'https://example.com/not-queued-original',
          generationId,
        })),
        { generationId: randomUUID() },
        { url: null, originalUrl: ' ', generationId: randomUUID() },
        {
          url: [],
          originalUrl: { url: 'https://example.com/invalid' },
          generationId: randomUUID(),
        },
      ],
      sourceFailures: [{ url: 'https://example.com/failed-source', generationId: randomUUID() }],
      sourceFallbacks: [
        { url: 'https://example.com/unconfirmed-fallback', generationId: randomUUID() },
      ],
    };
    await updateAutomationRun({
      ...args,
      phase: 'candidate_tasks_queued',
      result,
      status: 'completed',
      costMicrousd: 27000,
      costSource: 'provider',
    });
    const saved = await readAutomationRun({ pool, owner: operator, id });
    expect(saved.charged_microusd).toBe(27000);
    expect(saved.publication_status).toBe('private');
    expect(await readCollectedSourceUrls({ pool, owner: operator })).toEqual([
      'https://example.com/blocked-original',
      'https://example.com/news',
      'https://example.com/partner',
    ]);
    expect(await readCollectedSourceUrls({ pool, owner: 'another-owner' })).toEqual([]);
    expect(
      (await readerRole.query('SELECT id FROM public.published_topic_insights WHERE id=$1', [id]))
        .rows,
    ).toEqual([]);
  });
  it('keeps 0026 storage usable but refuses deletion before its separate migration', async () => {
    const config = await save('pre-migration-owner');
    const dashboard = await readAutomationDashboard({ pool, owner: 'pre-migration-owner' });
    expect(dashboard.configDeletionAvailable).toBe(false);
    expect(dashboard.configs.map((row) => row.id)).toContain(config.id);
    await expect(deletion(config, 'pre-migration-owner')).rejects.toThrow(
      'config_deletion_unavailable',
    );
    expect(
      (await readAutomationDashboard({ pool, owner: 'pre-migration-owner' })).configs,
    ).toHaveLength(1);
  });
  it('requires the new exact ACL after 0027 instead of silently using old permissions', async () => {
    const migration = await sql('migrations/0027_automation_config_deletion.sql');
    await owner.query(migration);
    await owner.query(
      "INSERT INTO public.hzense_schema_migrations(name,checksum) VALUES('0027_automation_config_deletion.sql',$1)",
      [createHash('sha256').update(migration).digest('hex')],
    );
    await expect(assertAutomationRole(adminRole, 'admin')).rejects.toThrow(
      'automation_role_invalid',
    );
    await expect(readAutomationDashboard({ pool, owner: 'pre-migration-owner' })).rejects.toThrow(
      'database_unavailable',
    );
    await owner.query(await sql('roles/upgrade_automation_config_deletion.sql'));
    await assertAutomationRole(adminRole, 'admin');
    await assertAutomationRole(readerRole, 'reader');
    expect(
      (await readAutomationDashboard({ pool, owner: 'pre-migration-owner' }))
        .configDeletionAvailable,
    ).toBe(true);
    await expect(adminRole.query('DELETE FROM public.automation_configs')).rejects.toMatchObject({
      code: '42501',
    });
    await expect(
      adminRole.query(
        "INSERT INTO public.automation_configs(id,owner_id,revision,config,enabled,deleted_at) VALUES($1,'forbidden',1,'{}',false,NULL)",
        [randomUUID()],
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });
  it('repeats the exact 0027 grant idempotently without changing configurations or widening authority', async () => {
    const before = await owner.query(
      'SELECT id,revision,enabled,deleted_at FROM public.automation_configs ORDER BY id',
    );
    const upgrade = await sql('roles/upgrade_automation_config_deletion.sql');
    await owner.query(upgrade);
    await owner.query(upgrade);
    await assertAutomationRole(adminRole, 'admin');
    await assertAutomationRole(readerRole, 'reader');
    expect(
      (
        await owner.query(
          'SELECT id,revision,enabled,deleted_at FROM public.automation_configs ORDER BY id',
        )
      ).rows,
    ).toEqual(before.rows);
    expect(
      (
        await owner.query(
          "SELECT has_column_privilege('hzense_automation_admin','public.automation_configs','deleted_at','SELECT') AS read, has_column_privilege('hzense_automation_admin','public.automation_configs','deleted_at','UPDATE') AS update, has_column_privilege('hzense_automation_admin','public.automation_configs','deleted_at','INSERT') AS insert, has_table_privilege('hzense_automation_admin','public.automation_configs','DELETE') AS delete",
        )
      ).rows[0],
    ).toEqual({ read: true, update: true, insert: false, delete: false });
  });
  it('rejects a partial deletion grant rather than silently repairing an unreviewed ACL', async () => {
    await owner.query(
      'REVOKE UPDATE(deleted_at) ON public.automation_configs FROM hzense_automation_admin',
    );
    try {
      await expect(
        owner.query(await sql('roles/upgrade_automation_config_deletion.sql')),
      ).rejects.toThrow('Automation admin effective column ACL mismatch');
      await owner.query('ROLLBACK');
      expect(
        (
          await owner.query(
            "SELECT has_column_privilege('hzense_automation_admin','public.automation_configs','deleted_at','UPDATE') AS update",
          )
        ).rows[0].update,
      ).toBe(false);
    } finally {
      await owner.query('ROLLBACK');
      await owner.query(
        'GRANT UPDATE(deleted_at) ON public.automation_configs TO hzense_automation_admin',
      );
    }
    await assertAutomationRole(adminRole, 'admin');
  });
  it('soft deletes once, stops scheduling, hides the configuration, and cannot be revived by stale edits', async () => {
    const operator = 'delete-owner';
    const config = await save(operator, { enabled: true, frequency: 'daily' });
    const result = await deletion(config, operator);
    expect(result).toMatchObject({ id: config.id, revision: 2 });
    expect(result.deleted_at).toBeInstanceOf(Date);
    expect(await deletion(config, operator)).toEqual(result);
    const stored = (
      await owner.query('SELECT * FROM public.automation_configs WHERE id=$1', [config.id])
    ).rows[0];
    expect(stored).toMatchObject({
      revision: 2,
      enabled: false,
      next_run_at: null,
      config: { enabled: false },
    });
    expect((await readAutomationDashboard({ pool, owner: operator })).configs).toEqual([]);
    await expect(
      saveAutomationConfig({
        pool,
        owner: operator,
        request: { id: config.id, expectedRevision: 2, consent: true, config: makeConfig() },
      }),
    ).rejects.toThrow('not_found');
    await expect(
      enqueueAutomation({
        pool,
        owner: operator,
        request: {
          configId: config.id,
          expectedRevision: 2,
          requestId: randomUUID(),
          consent: true,
        },
      }),
    ).rejects.toThrow('not_found');
    expect(await enqueueDueAutomations({ pool })).toEqual([]);
    await expect(
      owner.query('UPDATE public.automation_configs SET enabled=true WHERE id=$1', [config.id]),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      owner.query(
        'UPDATE public.automation_configs SET next_run_at=clock_timestamp() WHERE id=$1',
        [config.id],
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });
  it('requires explicit consent, exact fields, owner scope and the current revision', async () => {
    const config = await save('validation-owner');
    await expect(deletion(config, 'another-owner')).rejects.toThrow('not_found');
    for (const change of [
      { consent: false },
      { expectedRevision: 0 },
      { expectedRevision: 1.5 },
      { additional: true },
    ]) {
      await expect(deletion(config, 'validation-owner', change)).rejects.toThrow('invalid_request');
    }
    await expect(deletion(config, 'validation-owner', { expectedRevision: 2 })).rejects.toThrow(
      'revision_conflict',
    );
    await deletion(config, 'validation-owner');
    await expect(deletion(config, 'validation-owner', { expectedRevision: 2 })).rejects.toThrow(
      'revision_conflict',
    );
    await expect(deletion(config, 'another-owner')).rejects.toThrow('not_found');
  });
  it.each([
    ['queued', null, null],
    ['running', randomUUID(), new Date(Date.now() + 60_000)],
    ['running', randomUUID(), new Date(0)],
    ['unknown', null, null],
    ['completed', randomUUID(), new Date(0)],
    ['failed', null, new Date(Date.now() + 60_000)],
    ['cancelled', randomUUID(), null],
    ['unknown', randomUUID(), null, true],
    ['unknown', null, new Date(Date.now() + 60_000), true],
    ['unknown', null, new Date(0), true],
    ['unknown', randomUUID(), new Date(0), true],
    ['queued', null, null, true],
    ['running', null, null, true],
  ])(
    'refuses deletion while a %s task or unreleased lease requires reconciliation',
    async (status, leaseToken, leaseUntil, finished = false) => {
      const operator = `blocked-${randomUUID()}`;
      const config = await save(operator);
      const id = randomUUID();
      await owner.query(
        "INSERT INTO public.automation_runs(id,config_id,owner_id,config_revision,snapshot,slot,trigger,status,phase,lease_token,lease_until,created_at,finished_at) VALUES($1,$2,$3,1,$4::jsonb,$5,'manual',$6,'fixture',$7,$8,clock_timestamp()-interval '3 hours',CASE WHEN $9 THEN clock_timestamp() ELSE NULL END)",
        [
          id,
          config.id,
          operator,
          JSON.stringify(config.config),
          `manual:${id}`,
          status,
          leaseToken,
          leaseUntil,
          finished,
        ],
      );
      const before = (await owner.query('SELECT * FROM public.automation_runs WHERE id=$1', [id]))
        .rows[0];
      await expect(deletion(config, operator)).rejects.toThrow('config_in_use');
      expect((await readAutomationDashboard({ pool, owner: operator })).configs).toHaveLength(1);
      expect(
        (await owner.query('SELECT * FROM public.automation_runs WHERE id=$1', [id])).rows[0],
      ).toEqual(before);
      await owner.query(
        "UPDATE public.automation_runs SET status='failed',lease_token=NULL,lease_until=NULL WHERE id=$1",
        [id],
      );
      await deletion(config, operator);
    },
  );
  it.each([
    ['settled provider receipt', 'provider', 27000],
    ['unreconciled reservation', 'reserve', 500000],
  ])(
    'hides a finished unknown task configuration while preserving its %s and history',
    async (_label, costSource, expectedBudget) => {
      const operator = `finished-unknown-${randomUUID()}`;
      const config = await save(operator, { publicationMode: 'automatic', autoVerify: true });
      const probeConfig = await save(`${operator}-probe`, {
        kind: 'topic_insight',
        topicIds: ['topic-ai'],
        discovery: undefined,
      });
      const probeId = randomUUID();
      const id = randomUUID();
      const generationIds = [randomUUID(), randomUUID()];
      const result = {
        generationIds,
        failed: 1,
        discovery: { articles: [{ url: 'https://example.com/synthetic-source' }] },
        discoveryCostSource: costSource,
        discoveryCostMicrousd: 27000,
      };
      const frozenInputs = { sources: [{ id: randomUUID(), content: 'Synthetic private source' }] };
      try {
        await enqueueAutomation({
          pool,
          owner: probeConfig.owner_id,
          request: {
            configId: probeConfig.id,
            expectedRevision: probeConfig.revision,
            requestId: probeId,
            consent: true,
          },
        });
        const probe = await prepareTopic({
          pool,
          owner: probeConfig.owner_id,
          id: probeId,
          limits: { batch: 1, daily: 50000000 },
        });
        // Run the real admission query but roll back the probe's reservation.
        const budgetUsage = async () => {
          let used;
          const probePool = {
            connect: async () => ({
              query: async (statement, values) => {
                const output = await adminRole.query(
                  statement === 'COMMIT' ? 'ROLLBACK' : statement,
                  values,
                );
                if (statement.startsWith('SELECT COALESCE(sum(CASE'))
                  used = Number(output.rows[0].used);
                return output;
              },
              release() {},
            }),
          };
          await authorizeTopicInsightBudget({ ...probe, pool: probePool, estimateMicrousd: 1 });
          expect(used).toBeTypeOf('number');
          expect(
            await readAutomationRun({ pool, owner: probeConfig.owner_id, id: probeId }),
          ).toMatchObject({ status: 'running', phase: 'analyzing', reserved_microusd: 0 });
          return used;
        };
        const originalBudget = await budgetUsage();
        await owner.query(
          `INSERT INTO public.automation_runs(
            id,config_id,owner_id,config_revision,snapshot,slot,trigger,status,phase,
            result,frozen_inputs,reserved_microusd,charged_microusd,cost_source,
            budget_day,started_at,finished_at,error_code
          ) VALUES($1,$2,$3,1,$4::jsonb,$5,'manual','unknown','source_failed',
            $6::jsonb,$7::jsonb,500000,27000,$8,
            (clock_timestamp() AT TIME ZONE 'UTC')::date,
            clock_timestamp()-interval '2 hours',clock_timestamp(),'outcome_unknown')`,
          [
            id,
            config.id,
            operator,
            JSON.stringify(config.config),
            `manual:${id}`,
            JSON.stringify(result),
            JSON.stringify(frozenInputs),
            costSource,
          ],
        );
        const before = (await owner.query('SELECT * FROM public.automation_runs WHERE id=$1', [id]))
          .rows[0];
        const beforeBudget = await budgetUsage();
        expect(beforeBudget - originalBudget).toBe(expectedBudget);
        const deleted = await deletion(config, operator);
        expect(deleted.deleted_at).toBeInstanceOf(Date);
        expect(await deletion(config, operator)).toEqual(deleted);
        expect(
          (await owner.query('SELECT * FROM public.automation_runs WHERE id=$1', [id])).rows[0],
        ).toEqual(before);
        expect(await budgetUsage()).toBe(beforeBudget);
        const dashboard = await readAutomationDashboard({ pool, owner: operator });
        expect(dashboard.configs).toEqual([]);
        expect(dashboard.runs).toHaveLength(1);
        expect(dashboard.runs[0]).toMatchObject({
          id,
          status: 'unknown',
          phase: 'source_failed',
          error_code: 'outcome_unknown',
          charged_microusd: 27000,
          cost_source: costSource,
          snapshot: {
            name: config.config.name,
            kind: 'source_collection',
            publicationMode: 'automatic',
            autoVerify: true,
          },
          result: { generationIds, failed: 1 },
        });
        expect(await readAutomationRunDetail({ pool, owner: operator, id })).toMatchObject({
          status: 'unknown',
          snapshot: { autoVerify: true },
          result,
          charged_microusd: 27000,
          cost_source: costSource,
        });
        expect(await readAutomationRun({ pool, owner: operator, id })).toMatchObject({
          status: 'unknown',
          snapshot: config.config,
          result,
          frozen_inputs: frozenInputs,
          reserved_microusd: 500000,
          charged_microusd: 27000,
          cost_source: costSource,
        });
        await expect(
          readAutomationRunDetail({ pool, owner: `${operator}-other`, id }),
        ).rejects.toThrow('not_found');
      } finally {
        const configIds = [config.id, probeConfig.id];
        await owner.query('DELETE FROM public.automation_runs WHERE config_id=ANY($1::uuid[])', [
          configIds,
        ]);
        await owner.query('DELETE FROM public.automation_configs WHERE id=ANY($1::uuid[])', [
          configIds,
        ]);
      }
    },
  );
  it('preserves task results, frozen inputs, fees, owner access and publication after deletion', async () => {
    const operator = 'historical-owner';
    const config = await save(operator);
    const id = randomUUID();
    const snapshot = { ...config.config, kind: 'topic_insight' };
    const result = {
      kind: 'topic_insight',
      title: 'Retained report',
      inputs: [{ id: 'signal-1' }],
    };
    await owner.query(
      "INSERT INTO public.automation_runs(id,config_id,owner_id,config_revision,snapshot,slot,trigger,status,phase,result,frozen_inputs,reserved_microusd,charged_microusd,cost_source) VALUES($1,$2,$3,1,$4::jsonb,$5,'manual','completed','completed',$6::jsonb,$7::jsonb,500000,27000,'provider')",
      [
        id,
        config.id,
        operator,
        JSON.stringify(snapshot),
        `manual:${id}`,
        JSON.stringify(result),
        JSON.stringify({ inputs: result.inputs }),
      ],
    );
    const before = (await owner.query('SELECT * FROM public.automation_runs WHERE id=$1', [id]))
      .rows[0];
    await deletion(config, operator);
    expect(
      (await owner.query('SELECT * FROM public.automation_runs WHERE id=$1', [id])).rows[0],
    ).toEqual(before);
    expect((await readAutomationDashboard({ pool, owner: operator })).runs).toHaveLength(1);
    const summary = (await readAutomationDashboard({ pool, owner: operator })).runs[0];
    expect(summary.snapshot).toEqual({
      name: snapshot.name,
      kind: 'topic_insight',
      publicationMode: 'manual',
    });
    expect(summary.result).not.toHaveProperty('inputs');
    expect(summary.result).not.toHaveProperty('title');
    expect(summary).not.toHaveProperty('frozen_inputs');
    expect(summary).not.toHaveProperty('lease_token');
    expect(await readAutomationRunDetail({ pool, owner: operator, id })).toMatchObject({
      result,
      charged_microusd: 27000,
    });
    await expect(readAutomationRunDetail({ pool, owner: 'another-owner', id })).rejects.toThrow(
      'not_found',
    );
    expect(await readAutomationRun({ pool, owner: operator, id })).toMatchObject({
      result,
      reserved_microusd: 500000,
      charged_microusd: 27000,
    });
    await expect(readAutomationRun({ pool, owner: 'another-owner', id })).rejects.toThrow(
      'not_found',
    );
    await publishAutomationInsight({ pool, owner: operator, id, confirm: true });
    expect(
      (await readerRole.query('SELECT id FROM public.published_topic_insights WHERE id=$1', [id]))
        .rows,
    ).toEqual([{ id }]);
    await owner.query('DELETE FROM public.automation_runs WHERE id=$1', [id]);
    await owner.query('DELETE FROM public.automation_configs WHERE id=$1', [config.id]);
  });
  it('checks all tasks even when the blocking task is older than the dashboard history limit', async () => {
    const operator = 'old-blocking-task-owner';
    const config = await save(operator);
    const oldId = randomUUID();
    await owner.query(
      "INSERT INTO public.automation_runs(id,config_id,owner_id,config_revision,snapshot,slot,trigger,status,phase,created_at) VALUES($1,$2,$3,1,$4::jsonb,$5,'manual','unknown','outcome_unknown',clock_timestamp()-interval '1 day')",
      [oldId, config.id, operator, JSON.stringify(config.config), `manual:${oldId}`],
    );
    await owner.query(
      "INSERT INTO public.automation_runs(id,config_id,owner_id,config_revision,snapshot,slot,trigger,status,phase) SELECT gen_random_uuid(),$1,$2,1,$3::jsonb,'manual:history:'||n,'manual','completed','completed' FROM generate_series(1,101) n",
      [config.id, operator, JSON.stringify(config.config)],
    );
    const dashboard = await readAutomationDashboard({ pool, owner: operator });
    expect(dashboard.runs).toHaveLength(100);
    expect(dashboard.runs.some((run) => run.id === oldId)).toBe(false);
    await expect(deletion(config, operator)).rejects.toThrow('config_in_use');
  });
  it('keeps generation linkage and rejection counts while excluding large results from polling', async () => {
    const operator = 'summary-projection-owner';
    const config = await save(operator);
    const id = randomUUID();
    const generationIds = Array.from({ length: 10 }, () => randomUUID());
    const result = {
      generationIds: [
        'invalid',
        generationIds[0],
        generationIds[0],
        null,
        ...generationIds.slice(1),
      ],
      failed: 2,
      sourceFailures: [
        { itemId: generationIds[0], phase: 'create_candidate', code: 'unrecognized' },
        { itemId: generationIds[2], phase: 'import_source', code: 'fetch_failed' },
        { itemId: generationIds[2], phase: 'create_candidate', code: 'duplicate_source' },
        { itemId: `${generationIds[3]}\n`, phase: 'create_candidate', code: 'duplicate_source' },
        {
          itemId: generationIds[0],
          phase: 'create_candidate',
          code: 'duplicate_source',
          private: 'hidden',
        },
        { itemId: generationIds[0], phase: 'create_candidate', code: 'duplicate_source' },
        { itemId: generationIds[1], phase: 'import_source', code: 'outcome_unknown' },
      ],
      discoveryRejection: {
        version: 1,
        accounting: 'request_rejected',
        httpStatus: 402,
        raw: 'hidden',
      },
      discovery: { articles: [], rejected: 8, duplicates: 0 },
      report: { body: 'synthetic private result'.repeat(10000) },
      inputs: [{ body: 'synthetic source' }],
    };
    await owner.query(
      "INSERT INTO public.automation_runs(id,config_id,owner_id,config_revision,snapshot,slot,trigger,status,phase,result,frozen_inputs) VALUES($1,$2,$3,1,$4::jsonb,$5,'manual','completed','no_new_sources',$6::jsonb,$7::jsonb)",
      [
        id,
        config.id,
        operator,
        JSON.stringify(config.config),
        `manual:${id}`,
        JSON.stringify(result),
        JSON.stringify({ inputs: result.inputs }),
      ],
    );
    const summary = (await readAutomationDashboard({ pool, owner: operator })).runs[0];
    expect(summary.result).toEqual({
      generationIds: generationIds.slice(0, 8),
      failed: 2,
      skipped: null,
      unknown: 1,
      duplicateSourceCount: 1,
      discoveryRejection: { version: 1, accounting: 'request_rejected', httpStatus: 402 },
      discovery: { articleCount: 0, rejected: 8, duplicates: 0 },
    });
    expect(summary.result).not.toHaveProperty('sourceFailures');
    expect(summary.snapshot).toEqual({
      name: config.config.name,
      kind: 'source_collection',
      publicationMode: 'manual',
    });
    expect(JSON.stringify(summary).length).toBeLessThan(2000);
    const detail = await readAutomationRunDetail({ pool, owner: operator, id });
    expect(detail.result).toEqual(result);
    expect(detail).not.toHaveProperty('frozen_inputs');
    expect((await readAutomationRun({ pool, owner: operator, id })).frozen_inputs).toEqual({
      inputs: result.inputs,
    });
    for (const discovery of [
      { rejected: 8, duplicates: 0 },
      { articles: {}, rejected: 8, duplicates: 0 },
    ]) {
      await owner.query('UPDATE public.automation_runs SET result=$2::jsonb WHERE id=$1', [
        id,
        JSON.stringify({ discovery }),
      ]);
      const malformed = (await readAutomationDashboard({ pool, owner: operator })).runs[0];
      expect(malformed.result.discovery.articleCount).toBe(null);
      expect(malformed.result.generationIds).toEqual([]);
    }
  });
  it('bounds source counters and strips unrecognized provider rejection diagnostics', async () => {
    const operator = 'bounded-source-summary-owner';
    const config = await save(operator);
    const id = randomUUID();
    await owner.query(
      "INSERT INTO public.automation_runs(id,config_id,owner_id,config_revision,snapshot,slot,trigger,status,phase) VALUES($1,$2,$3,1,$4::jsonb,$5,'manual','completed','completed')",
      [id, config.id, operator, JSON.stringify(config.config), `manual:${id}`],
    );
    for (const rejected of [
      { version: 1, accounting: 'request_rejected', httpStatus: 500, raw: 'hidden' },
      { version: 1, accounting: 'request_rejected', httpStatus: '402' },
      { version: 2, accounting: 'request_rejected', httpStatus: 402 },
      { version: 1, accounting: 'outcome_unknown', httpStatus: 402 },
      null,
    ]) {
      await owner.query('UPDATE public.automation_runs SET result=$2::jsonb WHERE id=$1', [
        id,
        JSON.stringify({
          failed: 999,
          skipped: '1',
          unknown: -1,
          discoveryRejection: rejected,
          sourceFailures: [
            { itemId: 'private', phase: 'create_candidate', code: 'duplicate_source' },
          ],
        }),
      ]);
      const summary = (await readAutomationDashboard({ pool, owner: operator })).runs[0];
      expect(summary.result.failed).toBe(null);
      expect(summary.result.skipped).toBe(null);
      expect(summary.result.unknown).toBe(0);
      expect(summary.result.duplicateSourceCount).toBe(0);
      expect(summary.result.discoveryRejection).toBe(null);
    }
    await owner.query('UPDATE public.automation_runs SET result=$2::jsonb WHERE id=$1', [
      id,
      JSON.stringify({ failed: 2, skipped: 1, unknown: 1 }),
    ]);
    const summary = (await readAutomationDashboard({ pool, owner: operator })).runs[0];
    expect(summary.result).toMatchObject({ failed: 2, skipped: 1, unknown: 1 });
  });
  it('does not count deleted configurations against the 50 visible-configuration quota', async () => {
    const operator = 'quota-owner';
    const config = await save(operator);
    for (let index = 1; index < 50; index += 1) {
      await adminRole.query(
        'INSERT INTO public.automation_configs(id,owner_id,revision,config,enabled) VALUES($1,$2,1,$3::jsonb,false)',
        [randomUUID(), operator, JSON.stringify(makeConfig())],
      );
    }
    await expect(save(operator)).rejects.toThrow('config_limit');
    await deletion(config, operator);
    await save(operator);
    expect((await readAutomationDashboard({ pool, owner: operator })).configs).toHaveLength(50);
    expect(
      (
        await owner.query(
          'SELECT count(*)::integer AS count FROM public.automation_configs WHERE owner_id=$1',
          [operator],
        )
      ).rows[0].count,
    ).toBe(51);
  });
  it('serializes deletion against manual enqueue so only one operation succeeds', async () => {
    const operator = 'concurrent-owner';
    const config = await save(operator);
    // A distinct local-owner pool exercises real transaction/advisory-lock concurrency without
    // exceeding the intentionally small restricted-role connection allowance.
    const concurrentPool = new pg.Pool({ connectionString: url(), max: 2 });
    try {
      const outcomes = await Promise.allSettled([
        deleteAutomationConfig({
          pool: concurrentPool,
          owner: operator,
          request: { id: config.id, expectedRevision: 1, consent: true },
        }),
        enqueueAutomation({
          pool: concurrentPool,
          owner: operator,
          request: {
            configId: config.id,
            expectedRevision: 1,
            requestId: randomUUID(),
            consent: true,
          },
        }),
      ]);
      expect(outcomes.filter((entry) => entry.status === 'fulfilled')).toHaveLength(1);
      const rejected = outcomes.find((entry) => entry.status === 'rejected');
      expect(['not_found', 'config_in_use']).toContain(rejected.reason.code);
      const stored = (
        await owner.query('SELECT deleted_at FROM public.automation_configs WHERE id=$1', [
          config.id,
        ])
      ).rows[0];
      const runs = (
        await owner.query('SELECT id FROM public.automation_runs WHERE config_id=$1', [config.id])
      ).rows;
      expect(stored.deleted_at ? runs.length === 0 : runs.length === 1).toBe(true);
    } finally {
      await concurrentPool.end();
    }
  });
  it('defensively refuses to claim a queued task attached to a deleted configuration', async () => {
    const operator = 'claim-deleted-owner';
    const config = await save(operator);
    await deletion(config, operator);
    const id = randomUUID();
    // Owner-only synthetic corruption: ordinary enqueue is rejected by the store.
    await owner.query(
      "INSERT INTO public.automation_runs(id,config_id,owner_id,config_revision,snapshot,slot,trigger,status,phase) VALUES($1,$2,$3,1,$4::jsonb,$5,'manual','queued','queued')",
      [id, config.id, operator, JSON.stringify(config.config), `manual:${id}`],
    );
    expect(
      await claimAutomationRun({
        pool,
        owner: operator,
        id,
        limits: { batch: 1000000, daily: 5000000, reserve: 500000 },
      }),
    ).toBeNull();
    expect(await readAutomationRun({ pool, owner: operator, id })).toMatchObject({
      status: 'cancelled',
      phase: 'configuration_changed',
      reserved_microusd: 0,
      lease_token: null,
    });
  });
  it('filters ready scheduler kinds before LIMIT and does not advance an excluded source schedule', async () => {
    const operator = 'scheduler-readiness-owner';
    const sourceConfig = await save(operator, { enabled: true, frequency: 'daily' });
    const insightConfig = await save(operator, {
      kind: 'topic_insight',
      enabled: true,
      frequency: 'daily',
      topicIds: ['topic-ai'],
      discovery: undefined,
    });
    // The unavailable source is due earlier; LIMIT 1 must still admit the ready
    // insight rather than selecting/skipping the source and starving the queue.
    await owner.query(
      "UPDATE public.automation_configs SET next_run_at=clock_timestamp()-CASE WHEN id=$1 THEN interval '2 days' ELSE interval '1 day' END WHERE id=ANY($2::uuid[])",
      [sourceConfig.id, [sourceConfig.id, insightConfig.id]],
    );
    const before = (
      await owner.query('SELECT * FROM public.automation_configs WHERE id=$1', [sourceConfig.id])
    ).rows[0];
    const runs = await enqueueDueAutomations({ pool, limit: 1, kinds: ['topic_insight'] });
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      created: true,
      run: { config_id: insightConfig.id, trigger: 'scheduled', status: 'queued' },
    });
    expect(
      (await owner.query('SELECT * FROM public.automation_configs WHERE id=$1', [sourceConfig.id]))
        .rows[0],
    ).toEqual(before);
    expect(
      (
        await owner.query('SELECT id FROM public.automation_runs WHERE config_id=$1', [
          sourceConfig.id,
        ])
      ).rows,
    ).toEqual([]);
    expect(
      (
        await owner.query(
          'SELECT next_run_at>clock_timestamp() AS advanced FROM public.automation_configs WHERE id=$1',
          [insightConfig.id],
        )
      ).rows[0].advanced,
    ).toBe(true);
    expect(await enqueueDueAutomations({ pool, kinds: [] })).toEqual([]);
    expect(
      (await owner.query('SELECT * FROM public.automation_configs WHERE id=$1', [sourceConfig.id]))
        .rows[0],
    ).toEqual(before);
    await owner.query('DELETE FROM public.automation_runs WHERE config_id=$1', [insightConfig.id]);
    await owner.query('DELETE FROM public.automation_configs WHERE id=ANY($1::uuid[])', [
      [sourceConfig.id, insightConfig.id],
    ]);
  });
  it('drains twelve due configs once per UTC period across scheduler overlap, keeps deferred configs and counts budget skips', async () => {
    const operator = `schedule-${randomUUID()}`;
    const configs = [];
    const concurrentPool = new pg.Pool({ connectionString: url(roleNames[0]), max: 1 });
    try {
      for (let index = 0; index < 12; index++)
        configs.push(
          await save(operator, {
            enabled: true,
            frequency: 'daily',
            ...(index === 11 ? { publicationMode: 'automatic' } : {}),
          }),
        );
      const ids = configs.map((x) => x.id);
      await owner.query(
        "UPDATE public.automation_configs SET next_run_at=now()-interval '3 days' WHERE id=ANY($1::uuid[])",
        [ids],
      );
      const cutoff = (
        await owner.query('SELECT clock_timestamp() AS now')
      ).rows[0].now.toISOString();
      const options = {
        preparationId: 'step-a',
        pool: concurrentPool,
        cutoff,
        kinds: ['source_collection'],
        allowAutomaticPublication: false,
      };
      const original = await readAutomationDashboard({
        pool,
        owner: operator,
        includeSchedule: true,
      });
      expect(original.schedule).toMatchObject([
        { kind: 'source_collection', waiting: 12, budgetSkippedToday: 0 },
      ]);
      expect(original.schedule[0].oldestWaitSeconds).toBeGreaterThanOrEqual(3 * 86400);
      let cursor = null;
      const processed = [];
      let firstPlan;
      do {
        const page = await readDueAutomationPage({ pool, cutoff, cursor });
        expect(page.configs.length).toBeLessThanOrEqual(5);
        for (const plan of page.configs.filter((x) => ids.includes(x.id))) {
          const [first, second] = await Promise.all([
            enqueuePlannedAutomation({ ...options, pool, plan }),
            enqueuePlannedAutomation({ ...options, plan, preparationId: 'step-b' }),
          ]);
          if (plan.id === ids[11]) {
            expect(first.outcome).toBe('not_ready');
            expect(second.outcome).toBe('not_ready');
          } else {
            expect([first.outcome, second.outcome].sort()).toEqual(['queued', 'replayed']);
            const accepted = [first, second].find((result) => result.outcome === 'queued');
            const recovered = await enqueuePlannedAutomation({
              ...options,
              plan,
              preparationId: first.outcome === 'queued' ? 'step-a' : 'step-b',
            });
            expect(recovered).toEqual(accepted);
            const competingRetry = await enqueuePlannedAutomation({
              ...options,
              plan,
              preparationId: first.outcome === 'queued' ? 'step-b' : 'step-a',
            });
            expect(competingRetry).toEqual({ outcome: 'replayed' });
            firstPlan ??= plan;
          }
          processed.push(plan.id);
        }
        cursor = page.next;
      } while (cursor);
      expect(processed.sort()).toEqual([...ids].sort());
      const runs = (
        await owner.query('SELECT * FROM public.automation_runs WHERE owner_id=$1', [operator])
      ).rows;
      expect(runs).toHaveLength(11);
      expect(new Set(runs.map((row) => row.slot))).toEqual(
        new Set([`daily:${cutoff.slice(0, 10)}`]),
      );
      const task = runs.find((row) => row.config_id === firstPlan.id);
      const claims = await Promise.all(
        [pool, concurrentPool].map((connection) =>
          claimAutomationRun({ pool: connection, owner: operator, id: task.id }),
        ),
      );
      expect(claims.filter(Boolean)).toHaveLength(1);
      expect(await enqueuePlannedAutomation({ ...options, plan: firstPlan })).toEqual({
        outcome: 'replayed',
      });
      const stale = await enqueuePlannedAutomation({
        ...options,
        cutoff: new Date(Date.parse(cutoff) - 86400000).toISOString(),
        plan: firstPlan,
      });
      expect(stale.outcome).toBe('expired');
      const otherRuns = runs.filter((row) => row.id !== task.id);
      for (const run of otherRuns.slice(0, 2)) {
        const claimed = await claimAutomationRun({ pool, owner: operator, id: run.id });
        await expect(
          beginSourceDiscovery({
            pool,
            owner: operator,
            id: run.id,
            token: claimed.lease_token,
            estimateMicrousd: 2,
            limits: { batch: 1, daily: 1, reserve: 1 },
          }),
        ).rejects.toMatchObject({ code: 'discovery_batch_budget_exceeded' });
      }
      const delayed = otherRuns[2];
      await owner.query("UPDATE public.automation_runs SET slot='daily:2000-01-01' WHERE id=$1", [
        delayed.id,
      ]);
      expect(await claimAutomationRun({ pool, owner: operator, id: delayed.id })).toBeNull();
      expect(await readAutomationRun({ pool, owner: operator, id: delayed.id })).toMatchObject({
        status: 'cancelled',
        error_code: 'schedule_expired',
        charged_microusd: 0,
      });
      const refused = otherRuns[3];
      await failAutomationDispatch({
        pool,
        owner: operator,
        id: refused.id,
        preStartReason: 'profile_not_ready',
      });
      expect(await readAutomationRun({ pool, owner: operator, id: refused.id })).toMatchObject({
        status: 'failed',
        error_code: 'profile_not_ready',
        charged_microusd: 0,
      });
      await expect(
        failAutomationDispatch({
          pool,
          owner: operator,
          id: refused.id,
          preStartReason: 'private value',
        }),
      ).rejects.toMatchObject({ code: 'invalid_request' });
      const uncertain = otherRuns[4];
      await failAutomationDispatch({ pool, owner: operator, id: uncertain.id });
      expect(await readAutomationRun({ pool, owner: operator, id: uncertain.id })).toMatchObject({
        status: 'unknown',
        error_code: 'dispatch_unknown',
      });
      const after = await readAutomationDashboard({ pool, owner: operator, includeSchedule: true });
      expect(after.schedule).toMatchObject([
        { kind: 'source_collection', waiting: 1, budgetSkippedToday: 2 },
      ]);
    } finally {
      await concurrentPool.end();
      await owner.query('DELETE FROM public.automation_runs WHERE owner_id=$1', [operator]);
      await owner.query('DELETE FROM public.automation_configs WHERE owner_id=$1', [operator]);
    }
  });
  it('rolls back failed manual admission before inserting a task or mutating its schedule', async () => {
    const operator = 'manual-admission-failure-owner';
    const config = await save(operator);
    const id = randomUUID();
    const before = (
      await owner.query('SELECT * FROM public.automation_configs WHERE id=$1', [config.id])
    ).rows[0];
    let checks = 0;
    await expect(
      enqueueAutomation({
        pool,
        owner: operator,
        request: {
          configId: config.id,
          expectedRevision: config.revision,
          requestId: id,
          consent: true,
        },
        beforeEnqueue: async (current) => {
          checks++;
          expect(current).toEqual(config.config);
          throw new AutomationError('not_configured');
        },
      }),
    ).rejects.toThrow('not_configured');
    expect(checks).toBe(1);
    expect(
      (
        await owner.query('SELECT id FROM public.automation_runs WHERE id=$1 OR config_id=$2', [
          id,
          config.id,
        ])
      ).rows,
    ).toEqual([]);
    expect(
      (await owner.query('SELECT * FROM public.automation_configs WHERE id=$1', [config.id]))
        .rows[0],
    ).toEqual(before);
    await assertAutomationRole(adminRole, 'admin');
  });
  it('replays a saved request after a profile revision change without rerunning admission', async () => {
    const operator = 'manual-admission-replay-owner';
    const config = await save(operator);
    const request = {
      configId: config.id,
      expectedRevision: config.revision,
      requestId: randomUUID(),
      consent: true,
    };
    let checks = 0;
    const first = await enqueueAutomation({
      pool,
      owner: operator,
      request,
      beforeEnqueue: async () => {
        checks++;
      },
    });
    expect(first.created).toBe(true);
    expect(checks).toBe(1);
    const before = (
      await owner.query('SELECT * FROM public.automation_runs WHERE id=$1', [request.requestId])
    ).rows[0];
    await saveAutomationConfig({
      pool,
      owner: operator,
      request: {
        id: config.id,
        expectedRevision: config.revision,
        consent: true,
        config: { ...config.config, profileRevision: config.config.profileRevision + 1 },
      },
    });
    const replay = await enqueueAutomation({
      pool,
      owner: operator,
      request,
      beforeEnqueue: async () => {
        checks++;
        throw new AutomationError('profile_not_ready');
      },
    });
    expect(replay.created).toBe(false);
    expect(replay.run.id).toBe(request.requestId);
    expect(checks).toBe(1);
    expect(
      (await owner.query('SELECT * FROM public.automation_runs WHERE config_id=$1', [config.id]))
        .rows,
    ).toEqual([before]);
    await assertAutomationRole(adminRole, 'admin');
  });

  async function withPublicationFixtures(work) {
    const operator = `publication-${randomUUID()}`;
    const configIds = [];
    const createConfig = async (overrides = {}) => {
      const config = await save(operator, overrides);
      configIds.push(config.id);
      return config;
    };
    try {
      return await work({ operator, createConfig });
    } finally {
      // Only these synthetic rows in the suite's disposable database are removed.
      // Do not reset shared budgets, existing schedules, roles or unrelated fixtures.
      if (configIds.length) {
        await owner.query(
          'DELETE FROM public.automation_runs WHERE owner_id=$1 AND config_id=ANY($2::uuid[])',
          [operator, configIds],
        );
        await owner.query(
          'DELETE FROM public.automation_configs WHERE owner_id=$1 AND id=ANY($2::uuid[])',
          [operator, configIds],
        );
      }
    }
  }

  it('serializes competing weekly editions across connections and releases the slot next UTC week', async () => {
    await withPublicationFixtures(async ({ operator, createConfig }) => {
      const first = await createConfig({
        kind: 'topic_insight',
        topicIds: [],
        frequency: 'weekly',
        discovery: undefined,
      });
      const second = await createConfig({
        kind: 'topic_insight',
        topicIds: ['topic-ai'],
        frequency: 'daily',
        discovery: undefined,
      });
      const other = new pg.Pool({ connectionString: url(roleNames[0]), max: 1 });
      const submit = (connection, configId) =>
        enqueueAutomation({
          pool: connection,
          owner: operator,
          request: {
            configId,
            expectedRevision: 1,
            requestId: randomUUID(),
            consent: true,
          },
        });
      try {
        const attempts = await Promise.allSettled([
          submit(pool, first.id),
          submit(other, second.id),
        ]);
        const success = attempts.filter((x) => x.status === 'fulfilled');
        expect(success).toHaveLength(1);
        expect(attempts.find((x) => x.status === 'rejected').reason.code).toBe(
          'insight_week_already_taken',
        );
        const run = success[0].value.run;
        expect(run.snapshot).toMatchObject({ topicIds: [], frequency: 'weekly' });
        await owner.query("UPDATE public.automation_runs SET status='completed' WHERE id=$1", [
          run.id,
        ]);
        await expect(submit(pool, first.id)).rejects.toThrow('insight_week_already_taken');
        await owner.query(
          "UPDATE public.automation_runs SET created_at=created_at-interval '7 days' WHERE id=$1",
          [run.id],
        );
        expect((await submit(pool, first.id)).created).toBe(true);
      } finally {
        await other.end();
      }
    });
  });
  it('schedules a daily 30-day report, admits the next UTC day and keeps other windows independent', async () => {
    await withPublicationFixtures(async ({ operator, createConfig }) => {
      const config = {
        kind: 'topic_insight',
        topicIds: [],
        frequency: 'daily',
        insightWindowDays: 30,
        enabled: true,
        discovery: undefined,
      };
      const daily = await createConfig(config);
      const short = await createConfig({ ...config, insightWindowDays: 7 });
      const manual = (id) =>
        enqueueAutomation({
          pool,
          owner: operator,
          request: {
            configId: id,
            expectedRevision: 1,
            requestId: randomUUID(),
            consent: true,
          },
        });
      const cutoff = new Date().toISOString();
      await owner.query(
        "UPDATE public.automation_configs SET next_run_at=now()-interval '1 minute' WHERE id=$1",
        [daily.id],
      );
      const run = await enqueuePlannedAutomation({
        pool,
        plan: daily,
        cutoff,
        kinds: ['topic_insight'],
        allowAutomaticPublication: false,
        preparationId: randomUUID(),
      });
      expect(run.outcome).toBe('queued');
      const saved = await readAutomationRun({ pool, owner: operator, id: run.id });
      expect(saved.snapshot).toMatchObject({ frequency: 'daily', insightWindowDays: 30 });
      expect(saved.slot).toBe('daily:' + cutoff.slice(0, 10));
      const nextDay = new Date(cutoff);
      nextDay.setUTCHours(24, 0, 0, 0);
      const nextRun = await owner.query(
        'SELECT next_run_at FROM public.automation_configs WHERE id=$1',
        [daily.id],
      );
      expect(nextRun.rows[0].next_run_at.toISOString()).toBe(nextDay.toISOString());
      await expect(manual(daily.id)).rejects.toThrow('insight_day_already_taken');
      expect((await manual(short.id)).created).toBe(true);
      await owner.query(
        "UPDATE public.automation_runs SET created_at=created_at-interval '1 day', status='completed' WHERE id=$1",
        [run.id],
      );
      expect((await manual(daily.id)).created).toBe(true);
    });
  });
  it.each([undefined, 'insight_topic_not_leaf', 'insight_topic_not_tracked'])(
    'rejects an unclaimed topic scope with reason %s, zero charge and immutable replay',
    async (errorCode) => {
      await withPublicationFixtures(async ({ operator, createConfig }) => {
        const config = await createConfig({
          kind: 'topic_insight',
          topicIds: ['topic-old-parent'],
          discovery: undefined,
        });
        const request = {
          configId: config.id,
          expectedRevision: config.revision,
          requestId: randomUUID(),
          consent: true,
        };
        await insertQueuedInsight(config, request.requestId);
        const args = { pool, owner: operator, id: request.requestId, errorCode };
        expect(await rejectInsightTopicsBeforeClaim(args)).toBe(true);
        const settled = await readAutomationRun(args);
        expect(settled).toMatchObject({
          status: 'failed',
          phase: errorCode ?? 'insight_topic_not_leaf',
          error_code: errorCode ?? 'insight_topic_not_leaf',
          reserved_microusd: 0,
          charged_microusd: 0,
          cost_source: 'estimate',
          lease_token: null,
          lease_until: null,
          budget_day: null,
          started_at: null,
          result: null,
          frozen_inputs: null,
          publication_status: 'private',
          snapshot: config.config,
        });
        expect(settled.finished_at).not.toBeNull();
        expect(await rejectInsightTopicsBeforeClaim(args)).toBe(false);
        expect(await enqueueAutomation({ pool, owner: operator, request })).toEqual({
          run: settled,
          created: false,
        });
        expect(await claimAutomationRun(args)).toBeNull();
        expect(await readAutomationRun(args)).toEqual(settled);
      });
    },
  );

  it.each([
    ['another owner', null, true],
    ['source task', { snapshot: { kind: 'source_collection' } }],
    ['running task', { status: 'running' }],
    ['completed task', { status: 'completed' }],
    ['reserved budget', { reserved_microusd: 5000000 }],
    ['charged provider receipt', { charged_microusd: 73, cost_source: 'provider' }],
    ['zero provider receipt', { cost_source: 'provider' }],
    ['lease token', { lease_token: randomUUID() }],
    ['lease expiry', { lease_until: new Date(0) }],
    ['retained result', { result: { report: { title: 'Retained' } } }],
    ['frozen evidence', { frozen_inputs: { inputs: [] } }],
    ['published task', { publication_status: 'published' }],
  ])(
    'does not convert %s into a zero-charge topic refusal',
    async (_label, changes, wrongOwner) => {
      await withPublicationFixtures(async ({ operator, createConfig }) => {
        const config = await createConfig({
          kind: 'topic_insight',
          topicIds: ['topic-old-parent'],
          discovery: undefined,
        });
        const id = randomUUID();
        await enqueueAutomation({
          pool,
          owner: operator,
          request: {
            configId: config.id,
            expectedRevision: config.revision,
            requestId: id,
            consent: true,
          },
        });
        if (changes) {
          const entries = Object.entries(changes);
          await owner.query(
            `UPDATE public.automation_runs SET ${entries.map(([key], index) => `${key}=$${index + 2}`).join(',')} WHERE id=$1`,
            [id, ...entries.map(([, value]) => value)],
          );
        }
        const before = (await owner.query('SELECT * FROM public.automation_runs WHERE id=$1', [id]))
          .rows[0];
        expect(
          await rejectInsightTopicsBeforeClaim({
            pool,
            owner: wrongOwner ? `${operator}-other` : operator,
            id,
          }),
        ).toBe(false);
        expect(
          (await owner.query('SELECT * FROM public.automation_runs WHERE id=$1', [id])).rows[0],
        ).toEqual(before);
      });
    },
  );

  it('settles an explicit automatic capability refusal before claim with no charge and stable replay', async () => {
    await withPublicationFixtures(async ({ operator, createConfig }) => {
      const config = await createConfig({ publicationMode: 'automatic' });
      const request = {
        configId: config.id,
        expectedRevision: config.revision,
        requestId: randomUUID(),
        consent: true,
      };
      await enqueueAutomation({ pool, owner: operator, request });
      const args = { pool, owner: operator, id: request.requestId };
      expect(await rejectAutomaticPublicationBeforeClaim(args)).toBe(true);
      const settled = await readAutomationRun(args);
      expect(settled).toMatchObject({
        status: 'failed',
        phase: 'automatic_publication_unavailable',
        error_code: 'automatic_publication_unavailable',
        reserved_microusd: 0,
        charged_microusd: 0,
        cost_source: null,
        budget_day: null,
        lease_token: null,
        lease_until: null,
        started_at: null,
        snapshot: config.config,
      });
      expect(settled.finished_at).not.toBeNull();
      expect(await rejectAutomaticPublicationBeforeClaim(args)).toBe(false);
      const replay = await enqueueAutomation({ pool, owner: operator, request });
      expect(replay).toEqual({ run: settled, created: false });
      expect(await claimAutomationRun(args)).toBeNull();
      expect(await readAutomationRun(args)).toEqual(settled);
      await assertAutomationRole(adminRole, 'admin');
    });
  });

  it.each([
    ['different owner', null, true],
    ['historical snapshot', { snapshot: { kind: 'source_collection' } }],
    ['manual snapshot', { snapshot: { kind: 'source_collection', publicationMode: 'manual' } }],
    ['insight snapshot', { snapshot: { kind: 'topic_insight', publicationMode: 'automatic' } }],
    ['running outcome', { status: 'running' }],
    ['unknown outcome', { status: 'unknown' }],
    ['completed outcome', { status: 'completed' }],
    ['nonqueued phase', { phase: 'discovering' }],
    ['started timestamp', { started_at: new Date(0) }],
    ['finished timestamp', { finished_at: new Date(0) }],
    ['lease token', { lease_token: randomUUID() }],
    ['lease expiry', { lease_until: new Date(0) }],
    ['budget reservation', { reserved_microusd: 1 }],
    ['nonzero charge', { charged_microusd: 1 }],
    ['zero provider receipt', { cost_source: 'provider' }],
    ['budget day', { budget_day: '2026-10-21' }],
    ['saved result', { result: {} }],
    ['frozen inputs', { frozen_inputs: {} }],
    ['published row', { publication_status: 'published' }],
    ['publication timestamp', { published_at: new Date(0) }],
  ])('does not settle %s as an unpaid automatic refusal', async (_name, changes, wrongOwner) => {
    await withPublicationFixtures(async ({ operator, createConfig }) => {
      const config = await createConfig({ publicationMode: 'automatic' });
      const id = randomUUID();
      await enqueueAutomation({
        pool,
        owner: operator,
        request: { configId: config.id, expectedRevision: 1, requestId: id, consent: true },
      });
      if (changes) {
        // Keys are static fixture definitions above, never request-supplied SQL.
        const entries = Object.entries(changes);
        await owner.query(
          `UPDATE public.automation_runs SET ${entries.map(([key], index) => `${key}=$${index + 2}`).join(',')} WHERE id=$1`,
          [id, ...entries.map(([, value]) => value)],
        );
      }
      const before = (await owner.query('SELECT * FROM public.automation_runs WHERE id=$1', [id]))
        .rows[0];
      expect(
        await rejectAutomaticPublicationBeforeClaim({
          pool,
          owner: wrongOwner ? `${operator}-other` : operator,
          id,
        }),
      ).toBe(false);
      expect(
        (await owner.query('SELECT * FROM public.automation_runs WHERE id=$1', [id])).rows[0],
      ).toEqual(before);
    });
  });

  it('serializes a pre-claim refusal against a concurrent claim without rewriting a claimed run', async () => {
    await withPublicationFixtures(async ({ operator, createConfig }) => {
      const config = await createConfig({ publicationMode: 'automatic' });
      const id = randomUUID();
      await enqueueAutomation({
        pool,
        owner: operator,
        request: { configId: config.id, expectedRevision: 1, requestId: id, consent: true },
      });
      const other = new pg.Client({ connectionString: url('hzense_automation_admin') });
      await other.connect();
      const competingPool = {
        connect: async () => ({ query: (...args) => other.query(...args), release() {} }),
      };
      try {
        const [rejected, claimed] = await Promise.all([
          rejectAutomaticPublicationBeforeClaim({ pool, owner: operator, id }),
          claimAutomationRun({
            pool: competingPool,
            owner: operator,
            id,
            limits: { batch: 1, daily: 50000000, reserve: 1 },
          }),
        ]);
        expect(rejected).toBe(claimed === null);
        const final = await readAutomationRun({ pool, owner: operator, id });
        expect(final.status).toBe(rejected ? 'failed' : 'running');
        expect(final.charged_microusd).toBe(0);
        expect(await rejectAutomaticPublicationBeforeClaim({ pool, owner: operator, id })).toBe(
          false,
        );
        expect(await readAutomationRun({ pool, owner: operator, id })).toEqual(final);
      } finally {
        await other.end();
      }
    });
  });

  it.each([undefined, 'manual', 'automatic'])(
    'freezes publication mode %s across config edits and same-request replay with exact column ACL',
    async (mode) => {
      await withPublicationFixtures(async ({ operator, createConfig }) => {
        const config = await createConfig(mode === undefined ? {} : { publicationMode: mode });
        expect(Object.hasOwn(config.config, 'publicationMode')).toBe(mode !== undefined);
        const request = {
          configId: config.id,
          expectedRevision: config.revision,
          requestId: randomUUID(),
          consent: true,
        };
        const first = await enqueueAutomation({ pool, owner: operator, request });
        expect(first.run.snapshot).toEqual(config.config);
        const before = (
          await owner.query('SELECT * FROM public.automation_runs WHERE id=$1', [request.requestId])
        ).rows[0];
        const revisedMode = mode === 'automatic' ? 'manual' : 'automatic';
        const revised = await saveAutomationConfig({
          pool,
          owner: operator,
          request: {
            id: config.id,
            expectedRevision: config.revision,
            consent: true,
            config: { ...config.config, publicationMode: revisedMode },
          },
        });
        expect(revised.revision).toBe(config.revision + 1);
        expect(revised.config.publicationMode).toBe(revisedMode);
        const replay = await enqueueAutomation({
          pool,
          owner: operator,
          request,
          beforeEnqueue: () => {
            throw new Error('A replay must not receive fresh publication authorization');
          },
        });
        expect(replay.created).toBe(false);
        expect(replay.run.snapshot).toEqual(config.config);
        expect(replay.run.config_revision).toBe(config.revision);
        await expect(
          adminRole.query(
            "UPDATE public.automation_runs SET snapshot=jsonb_set(snapshot,'{publicationMode}','\"automatic\"'::jsonb) WHERE id=$1",
            [request.requestId],
          ),
        ).rejects.toMatchObject({ code: '42501' });
        expect(
          (
            await owner.query('SELECT * FROM public.automation_runs WHERE config_id=$1', [
              config.id,
            ])
          ).rows,
        ).toEqual([before]);

        const dashboard = await readAutomationDashboard({ pool, owner: operator });
        expect(dashboard.configs[0].config.publicationMode).toBe(revisedMode);
        const detail = await readAutomationRunDetail({
          pool,
          owner: operator,
          id: request.requestId,
        });
        for (const display of [dashboard.runs[0], detail]) {
          expect(display.snapshot).toEqual({
            name: config.config.name,
            kind: 'source_collection',
            publicationMode: mode ?? 'manual',
          });
          expect(Object.keys(display.snapshot).sort()).toEqual(['kind', 'name', 'publicationMode']);
          expect(display).not.toHaveProperty('config_snapshot');
          expect(display).not.toHaveProperty('frozen_inputs');
          expect(display).not.toHaveProperty('lease_token');
        }
        await assertAutomationRole(adminRole, 'admin');
      });
    },
  );

  it('filters unavailable automatic publication before scheduler LIMIT without starving a manual schedule', async () => {
    await withPublicationFixtures(async ({ operator, createConfig }) => {
      const automatic = await createConfig({
        enabled: true,
        frequency: 'daily',
        publicationMode: 'automatic',
      });
      const manual = await createConfig({
        enabled: true,
        frequency: 'daily',
        publicationMode: 'manual',
      });
      // Put only our two fixtures before all other suite schedules, without
      // disabling/backdating unrelated rows. The earlier automatic row is excluded.
      await owner.query(
        "UPDATE public.automation_configs SET next_run_at=clock_timestamp()-CASE WHEN id=$1 THEN interval '2 years' ELSE interval '1 year' END WHERE owner_id=$2 AND id=ANY($3::uuid[])",
        [automatic.id, operator, [automatic.id, manual.id]],
      );
      const beforeAutomatic = (
        await owner.query('SELECT * FROM public.automation_configs WHERE id=$1', [automatic.id])
      ).rows[0];
      const runs = await enqueueDueAutomations({
        pool,
        limit: 1,
        kinds: ['source_collection'],
        allowAutomaticPublication: false,
      });
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({
        created: true,
        run: { config_id: manual.id, snapshot: { publicationMode: 'manual' } },
      });
      expect(
        (await owner.query('SELECT * FROM public.automation_configs WHERE id=$1', [automatic.id]))
          .rows[0],
      ).toEqual(beforeAutomatic);
      expect(
        (
          await owner.query('SELECT id FROM public.automation_runs WHERE config_id=$1', [
            automatic.id,
          ])
        ).rows,
      ).toEqual([]);
      expect(
        (
          await owner.query(
            'SELECT next_run_at>clock_timestamp() AS advanced FROM public.automation_configs WHERE id=$1',
            [manual.id],
          )
        ).rows[0].advanced,
      ).toBe(true);

      const enabled = await enqueueDueAutomations({
        pool,
        limit: 1,
        kinds: ['source_collection'],
        allowAutomaticPublication: true,
      });
      expect(enabled).toHaveLength(1);
      expect(enabled[0]).toMatchObject({
        created: true,
        run: { config_id: automatic.id, snapshot: { publicationMode: 'automatic' } },
      });
      expect(
        (
          await owner.query(
            'SELECT count(*)::int AS n FROM public.automation_runs WHERE owner_id=$1',
            [operator],
          )
        ).rows[0].n,
      ).toBe(2);
      await assertAutomationRole(adminRole, 'admin');
    });
  });
});
