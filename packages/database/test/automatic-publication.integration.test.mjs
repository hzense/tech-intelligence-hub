import { readFile, readdir } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { URL } from 'node:url';
import process from 'node:process';
import pg from 'pg';
import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import { validateConnectionTarget } from '../src/connection-policy.mjs';
import {
  saveEditorialSignal,
  readEditorialSignal,
  readEditorialSignalStatuses,
} from '../src/editorial-signal-store.mjs';
import { editorialUnifiedContent } from '../src/unified-signal-plan.mjs';
import { normalizeEditorialRequest } from '../src/editorial-signal-contract.mjs';

const url = process.env.MIGRATION_TEST_ADMIN_URL;
if (url) validateConnectionTarget({ connectionString: url, profile: 'local-test' });
const suite = url ? describe.sequential : describe.skip;
suite('automatic publication: pinned opt-in and append-only post-publication changes', () => {
  const name = `hzense_auto_publication_${process.pid}_${Date.now()}`;
  let admin,
    pool,
    created = false;
  beforeAll(async () => {
    admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${name}" TEMPLATE template0`);
    created = true;
    const target = new URL(url);
    target.pathname = `/${name}`;
    pool = new pg.Pool({ connectionString: target.toString(), max: 4 });
    const dir = new URL('../../../db/migrations/', import.meta.url);
    for (const file of (await readdir(dir)).filter((n) => /^\d{4}_.*\.sql$/.test(n)).sort())
      await pool.query(await readFile(new URL(file, dir), 'utf8'));
    await pool.query(
      "UPDATE unified_signal_cutover SET ready=true,plan_hash=repeat('a',64); INSERT INTO topics(id,title,runtime_enabled,status) VALUES('ai','AI',true,'watching')",
    );
  }, 60000);
  afterAll(async () => {
    await pool?.end();
    if (created) await admin.query(`DROP DATABASE "${name}"`);
    await admin?.end();
  });
  let publicationNumber = 0;
  async function fixture({
    pinned = true,
    sourceUrls = ['https://example.com/news'],
    collection,
    eventDate = '2026-10-21',
    title = `机构发布第${++publicationNumber}款新产品`,
  } = {}) {
    const id = randomUUID();
    const content = {
      title,
      summary: '该机构发布新产品，并介绍相关能力与应用方向。',
      eventDate,
      dateBasis: 'source_published',
      signalType: 'product',
      organizations: ['Example'],
      persons: ['Researcher'],
      topics: [{ id: 'ai', title: 'AI' }],
      sourceUrls,
    };
    const snapshot = pinned
      ? {
          publication: {
            mode: 'automatic',
            policy: 'auto-publication-v1',
            sourceUrls,
            ...(collection === undefined ? {} : { collection }),
          },
        }
      : {};
    await pool.query(
      `INSERT INTO signal_generation_runs(id,owner_id,batch_id,item_id,source_fence,source_hash,profile_id,profile_revision,generation_version,fingerprint,snapshot,configuration,status,result)
      VALUES($1,'owner',$1,$1,1,$2,$1,1,'test',$2,$3,'{}','completed',$4)`,
      [
        id,
        'a'.repeat(64),
        snapshot,
        {
          classification: 'private',
          candidates: [{ index: 0, title: content.title, summary: content.summary }],
        },
      ],
    );
    const material = {
      materialHash: 'b'.repeat(64),
      title: content.title,
      summary: content.summary,
      dateBasis: content.dateBasis,
      sourceUrls,
    };
    return {
      pool,
      owner: 'owner',
      automatic: true,
      unified: true,
      material,
      request: {
        requestId: randomUUID(),
        runId: id,
        candidateIndex: 0,
        expectedRevision: 0,
        materialHash: material.materialHash,
        action: 'publish',
        content,
        consent: false,
      },
    };
  }
  const collection = {
    runId: 'e5d586c2-d573-cc8c-0913-db0e7869fab1',
    windowStart: '2026-10-24T00:00:37.200Z',
    windowEnd: '2026-10-26T00:00:37.200Z',
    sourceUrl: 'https://example.com/news',
    discoveredPublishedAt: '2026-10-24',
  };
  it.each(['2026-10-16', '2025-10-20', '2026-10-22', '2026-10-27'])(
    'blocks original date %s before any automatic publication write, preserving the candidate',
    async (eventDate) => {
      const args = await fixture({ collection, eventDate });
      await expect(saveEditorialSignal(args)).rejects.toMatchObject({
        code: 'automatic_publication_date_out_of_window',
      });
      expect(
        (
          await pool.query(
            'SELECT count(*)::int AS n FROM editorial_signal_revisions WHERE run_id=$1',
            [args.request.runId],
          )
        ).rows[0].n,
      ).toBe(0);
      const saved = (
        await pool.query('SELECT status,result,snapshot FROM signal_generation_runs WHERE id=$1', [
          args.request.runId,
        ])
      ).rows[0];
      expect(saved.status).toBe('completed');
      expect(saved.result.candidates).toHaveLength(1);
      expect(saved.snapshot.publication.collection).toEqual(collection);
    },
  );
  it.each(['2026-10-24', '2026-10-25', '2026-10-26'])(
    'publishes date %s in the pinned UTC-date window and acknowledges replay once',
    async (eventDate) => {
      const args = await fixture({ collection, eventDate });
      const first = await saveEditorialSignal(args);
      expect(first.content.eventDate).toBe(eventDate);
      expect(await saveEditorialSignal(args)).toEqual(first);
      expect(
        (
          await pool.query(
            'SELECT count(*)::int AS n FROM editorial_signal_revisions WHERE run_id=$1',
            [args.request.runId],
          )
        ).rows[0].n,
      ).toBe(1);
    },
  );
  it('rejects malformed pinned windows and selected source changes before publishing', async () => {
    for (const [value, code] of [
      [null, 'automatic_publication_invalid'],
      [{ ...collection, windowEnd: collection.windowStart }, 'automatic_publication_invalid'],
      [
        { ...collection, sourceUrl: 'https://example.com/other' },
        'automatic_publication_source_invalid',
      ],
    ]) {
      const args = await fixture({ collection: value, eventDate: '2026-10-24' });
      await expect(saveEditorialSignal(args)).rejects.toMatchObject({ code });
    }
  });
  it('allows an explicit manual publication of an old collected candidate', async () => {
    const args = await fixture({ collection, eventDate: '2025-10-20' });
    const saved = await saveEditorialSignal({
      ...args,
      automatic: false,
      request: { ...args.request, consent: true },
    });
    expect(saved.content.eventDate).toBe('2025-10-20');
    expect(saved.publication_basis).toBe('manual_confirmation');
  });
  it('acknowledges a previously committed out-of-window receipt without another publication', async () => {
    const args = await fixture({ collection, eventDate: '2026-10-16' });
    const normalized = normalizeEditorialRequest(args.request, args.material, { automatic: true });
    const requestHash = createHash('sha256')
      .update(
        JSON.stringify({ owner: args.owner, ...normalized, publicationBasis: 'automatic_checks' }),
      )
      .digest('hex');
    // Simulate a receipt committed before the application date check existed.
    await pool.query(
      `INSERT INTO editorial_signal_revisions(request_id,run_id,owner_id,candidate_index,revision,material_hash,action,content,request_hash,unified_content,publication_basis)
       VALUES($1,$2,'owner',0,1,$3,'publish',$4,$5,$6,'automatic_checks')`,
      [
        args.request.requestId,
        args.request.runId,
        args.request.materialHash,
        args.request.content,
        requestHash,
        editorialUnifiedContent(args.request.content),
      ],
    );
    const receipt = await saveEditorialSignal(args);
    expect(receipt.content.eventDate).toBe('2026-10-16');
    expect(receipt.revision).toBe(1);
    expect(
      (
        await pool.query(
          'SELECT count(*)::int AS n FROM editorial_signal_revisions WHERE run_id=$1',
          [args.request.runId],
        )
      ).rows[0].n,
    ).toBe(1);
  });
  it('publishes once with truthful basis in audit, unified and public projections', async () => {
    const args = await fixture();
    const [one, two] = await Promise.all([saveEditorialSignal(args), saveEditorialSignal(args)]);
    expect(one).toEqual(two);
    expect(one.publication_basis).toBe('automatic_checks');
    const rows = (
      await pool.query(
        'SELECT publication_basis,content FROM unified_public_signals WHERE signal_id=$1',
        [
          `editorial-${(await pool.query("SELECT md5($1||':0') AS id", [args.request.runId])).rows[0].id}`,
        ],
      )
    ).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0].publication_basis).toBe('automatic_checks');
    expect(rows[0].content.title).toBe(args.request.content.title);
    const statuses = await readEditorialSignalStatuses({
      pool,
      owner: 'owner',
      runIds: [args.request.runId],
    });
    expect(statuses[0].candidates[0].publication_basis).toBe('automatic_checks');
  });
  it('supports genuine manual text edits and withdrawal without auto overwriting or resurrecting', async () => {
    const args = await fixture();
    await saveEditorialSignal(args);
    const edited = {
      ...args.request.content,
      title: '人工修订标题',
      summary: '人工修订后的中文摘要。',
    };
    await saveEditorialSignal({
      ...args,
      automatic: false,
      request: {
        ...args.request,
        requestId: randomUUID(),
        expectedRevision: 1,
        content: edited,
        consent: true,
      },
    });
    await expect(
      saveEditorialSignal({ ...args, request: { ...args.request, requestId: randomUUID() } }),
    ).rejects.toThrow('revision_conflict');
    const withdrawn = await saveEditorialSignal({
      ...args,
      automatic: false,
      request: {
        ...args.request,
        requestId: randomUUID(),
        expectedRevision: 2,
        action: 'withdraw',
        content: edited,
        consent: true,
      },
    });
    expect(withdrawn.content.title).toBe('人工修订标题');
    expect(withdrawn.publication_basis).toBe('manual_confirmation');
    // A replay acknowledges the original write but cannot create a new revision.
    expect((await saveEditorialSignal(args)).revision).toBe(1);
    expect(
      (
        await readEditorialSignal({
          pool,
          owner: 'owner',
          runId: args.request.runId,
          candidateIndex: 0,
        })
      ).action,
    ).toBe('withdraw');
    expect(
      (
        await pool.query(
          'SELECT count(*)::int AS n FROM editorial_public_signals WHERE signal_id=$1',
          [
            `editorial-${(await pool.query("SELECT md5($1||':0') AS id", [args.request.runId])).rows[0].id}`,
          ],
        )
      ).rows[0].n,
    ).toBe(0);
  });
  it('serializes competing request IDs so only one publication can commit', async () => {
    const args = await fixture();
    const results = await Promise.allSettled([
      saveEditorialSignal(args),
      saveEditorialSignal({ ...args, request: { ...args.request, requestId: randomUUID() } }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')[0].reason.code).toBe('revision_conflict');
  });
  it('serializes matching events in different runs and keeps edited or withdrawn history protected', async () => {
    const title = '机构发布 AI 模型';
    const first = await fixture({ title });
    const second = await fixture({
      title: '机构发布　ａｉ  模型',
      sourceUrls: ['https://example.com/other', 'https://example.com/news'],
    });
    // Both connections may have a stricter session default. The lock wait must
    // not leave the second writer with a snapshot taken before the first commit.
    const isolated = {
      async connect() {
        const client = await pool.connect();
        await client.query("SET default_transaction_isolation='repeatable read'");
        return { query: client.query.bind(client), release: () => client.release(true) };
      },
    };
    const pair = [first, second];
    const results = await Promise.allSettled(
      pair.map((args) => saveEditorialSignal({ ...args, pool: isolated })),
    );
    expect(results.filter((row) => row.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((row) => row.status === 'rejected')?.reason.code).toBe(
      'automatic_publication_duplicate',
    );
    const winner = results[0].status === 'fulfilled' ? first : second;
    const blocked = winner === first ? second : first;
    const previous = await saveEditorialSignal(winner);
    expect(previous.revision).toBe(1);
    await saveEditorialSignal({
      ...winner,
      automatic: false,
      request: {
        ...winner.request,
        requestId: randomUUID(),
        expectedRevision: 1,
        consent: true,
        action: 'withdraw',
      },
    });
    await expect(saveEditorialSignal(blocked)).rejects.toThrow('automatic_publication_duplicate');
    expect(
      (
        await readEditorialSignalStatuses({
          pool,
          owner: blocked.owner,
          runIds: [blocked.request.runId],
        })
      )[0].candidates,
    ).toEqual([]);
    expect(await saveEditorialSignal(winner)).toEqual(previous);
    const manual = await saveEditorialSignal({
      ...blocked,
      automatic: false,
      request: { ...blocked.request, consent: true },
    });
    expect(manual.publication_basis).toBe('manual_confirmation');
  });
  it('distinguishes stories, dates and original links, including earlier manual publication', async () => {
    const title = '研究机构发布年度报告';
    const args = await fixture({ title });
    await saveEditorialSignal({
      ...args,
      automatic: false,
      request: { ...args.request, consent: true },
    });
    await expect(saveEditorialSignal(await fixture({ title }))).rejects.toThrow(
      'automatic_publication_duplicate',
    );
    for (const other of [
      { title: '研究机构公布资助项目' },
      { title, eventDate: '2026-10-20' },
      { title, sourceUrls: ['https://example.com/different-article'] },
    ])
      expect((await saveEditorialSignal(await fixture(other))).revision).toBe(1);
  });
  it('does not upgrade historical tasks or overwrite human drafts', async () => {
    await expect(saveEditorialSignal(await fixture({ pinned: false }))).rejects.toThrow(
      'automatic_publication_not_authorized',
    );
    const args = await fixture();
    await saveEditorialSignal({
      ...args,
      automatic: false,
      request: { ...args.request, requestId: randomUUID(), action: 'draft' },
    });
    await expect(saveEditorialSignal(args)).rejects.toThrow('revision_conflict');
  });
  it('rejects missing dates, changed automatic text, unapproved sources, forged request flags and lost ownership', async () => {
    const args = await fixture();
    for (const content of [
      { ...args.request.content, eventDate: null },
      { ...args.request.content, title: 'Injected' },
      { ...args.request.content, sourceUrls: ['https://private.example/file'] },
    ])
      await expect(
        saveEditorialSignal({ ...args, request: { ...args.request, content } }),
      ).rejects.toBeDefined();
    await expect(
      saveEditorialSignal({
        ...args,
        automatic: false,
        request: { ...args.request, automatic: true },
      }),
    ).rejects.toThrow('invalid_request');
    await expect(saveEditorialSignal({ ...args, owner: 'intruder' })).rejects.toThrow('not_found');
    await expect(saveEditorialSignal(await fixture({ sourceUrls: [] }))).rejects.toThrow(
      'automatic_publication_source_invalid',
    );
    expect(
      (
        await pool.query(
          'SELECT count(*)::int AS n FROM editorial_signal_revisions WHERE run_id=$1',
          [args.request.runId],
        )
      ).rows[0].n,
    ).toBe(0);
  });
  it('enforces pinned task and original text against direct SQL bypass', async () => {
    for (const pinned of [false, true]) {
      const args = await fixture({ pinned });
      const content = pinned
        ? { ...args.request.content, summary: 'Forged output' }
        : args.request.content;
      await expect(
        pool.query(
          `INSERT INTO editorial_signal_revisions(request_id,run_id,owner_id,candidate_index,revision,material_hash,action,content,request_hash,unified_content,publication_basis)
        VALUES($1,$2,'owner',0,1,$3,'publish',$4,$3,$5,'automatic_checks')`,
          [
            args.request.requestId,
            args.request.runId,
            'b'.repeat(64),
            content,
            editorialUnifiedContent(content),
          ],
        ),
      ).rejects.toMatchObject({ code: '23514' });
    }
  });
  it('checks a derived publication date again before writing and keeps committed receipts valid', async () => {
    const args = await fixture({ collection, eventDate: '2026-10-25' });
    args.material.automaticEventDate = '2026-10-24';
    await expect(saveEditorialSignal(args)).rejects.toThrow('material_changed');
    args.material.automaticEventDate = '2026-10-25';
    const saved = await saveEditorialSignal(args);
    args.material.automaticEventDate = null;
    expect(await saveEditorialSignal(args)).toEqual(saved);
  });
  it('uses the verified organization type and rechecks aliases under lock without changing receipts', async () => {
    const resource = {
      type: 'company',
      name: 'NASA',
      introduction: null,
      event_role: null,
      evidence: [{ fragment_id: 'f1', quote: 'NASA launched a mission.' }],
    };
    async function prepare(input = resource, id = 'institution-nasa') {
      const args = await fixture();
      args.material.resources = [input];
      args.material.resourceSourceOptions = [
        { name: input.name, type: input.type, sourceUrls: args.request.content.sourceUrls },
      ];
      Object.assign(args.request.content, {
        organizations: [input.name],
        persons: [],
        resources: [{ ...input, entity_id: id }],
      });
      return args;
    }
    await pool.query(
      "INSERT INTO entities(id,type,name,status) VALUES('company-nasa','company','NASA','active'),('institution-nasa','institution','NASA','active')",
    );
    const args = await prepare();
    const pending = await prepare();
    const wrongId = await prepare(resource, 'company-nasa');
    await expect(saveEditorialSignal(wrongId)).rejects.toThrow('resource_identity_ambiguous');
    const wrongType = await prepare();
    wrongType.request.content.resources[0].type = 'institution';
    await expect(saveEditorialSignal(wrongType)).rejects.toThrow('material_changed');
    const saved = await saveEditorialSignal(args);
    expect(saved.content.resources).toMatchObject([
      { type: 'institution', entity_id: 'institution-nasa' },
    ]);
    await pool.query(
      "INSERT INTO entities(id,type,name,status) VALUES('second-nasa','institution','美国宇航局','active')",
    );
    expect(await saveEditorialSignal(args)).toEqual(saved);
    await expect(saveEditorialSignal(pending)).rejects.toThrow('resource_identity_ambiguous');
    expect(
      (
        await pool.query('SELECT 1 FROM editorial_signal_revisions WHERE run_id=$1', [
          pending.request.runId,
        ])
      ).rowCount,
    ).toBe(0);
    const manual = await saveEditorialSignal({
      ...pending,
      automatic: false,
      request: { ...pending.request, consent: true },
    });
    expect(manual.content.resources[0].entity_id).toBe('institution-nasa');

    const newEntry = await prepare(
      {
        ...resource,
        name: 'QuTech',
        evidence: [{ fragment_id: 'f1', quote: 'QuTech released a new study.' }],
      },
      '__new__',
    );
    const created = await saveEditorialSignal(newEntry);
    expect(created.content.resources[0].type).toBe('institution');
    expect((await pool.query("SELECT type FROM entities WHERE name='QuTech'")).rows).toEqual([
      { type: 'institution' },
    ]);
  });
  it('does not turn an automatic no-match preview into permission to duplicate a new catalog match', async () => {
    const args = await fixture();
    const resource = {
      type: 'company',
      name: 'Example',
      introduction: 'Example company',
      event_role: 'Developer',
      evidence: [{ fragment_id: 'f1', quote: 'Example launches' }],
    };
    args.material.resources = [resource];
    args.material.resourceSourceOptions = [
      { name: 'Example', type: 'company', sourceUrls: args.request.content.sourceUrls },
    ];
    args.request.content = {
      ...args.request.content,
      persons: [],
      resources: [{ ...resource, entity_id: '__new__' }],
    };
    // Another publication inserts a matching organization after our preview.
    await pool.query(
      "INSERT INTO entities(id,type,name,status) VALUES('concurrent-example','company','Example','active')",
    );
    await expect(saveEditorialSignal(args)).rejects.toThrow('resource_identity_ambiguous');
    expect(
      (await pool.query("SELECT count(*)::int AS n FROM entities WHERE name='Example'")).rows[0].n,
    ).toBe(1);
    expect(
      (
        await pool.query(
          'SELECT count(*)::int AS n FROM editorial_signal_revisions WHERE run_id=$1',
          [args.request.runId],
        )
      ).rows[0].n,
    ).toBe(0);
  });
});
