import assert from 'node:assert/strict';
import { automationStableId } from '../../../packages/database/src/automation-contract.mjs';
import { createRequire } from 'node:module';
import process from 'node:process';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';
import { build } from 'esbuild';
import {
  assessGeneratedCandidates,
  GENERATION_SOURCE_PUBLICATION_CONTRACT,
} from '../../../packages/ingestion/src/signal-generation-contract.mjs';
import { signalGenerationSourceHash } from '../../../packages/database/src/signal-generation-store.mjs';
import { normalizeEditorialRequest } from '../../../packages/database/src/editorial-signal-contract.mjs';
import { previewEditorialResources } from '../../../packages/database/src/editorial-resource-store.mjs';

const owner = 'synthetic-admin';
const runId = '11111111-1111-4111-8111-111111111111';
const sourceUrl = 'https://news.example.com/articles/research';
const topics = [{ id: 'topic-language-models', title: '语言模型' }];
const { structuredClone } = globalThis;

function fixture() {
  const source = {
    classification: 'private',
    fragments: [
      {
        id: 'fragment-1',
        text: 'Published October 20, 2026. Example Lab released a new model.',
        locator: { paragraph: 1 },
      },
    ],
  };
  const evidence = [{ fragment_id: 'fragment-1', quote: 'Example Lab released a new model.' }];
  const result = assessGeneratedCandidates(
    {
      candidates: [
        {
          title: 'Example Lab 发布模型',
          summary: 'Example Lab 发布新模型。',
          event_date: '2026-10-20',
          date_basis: 'source_published',
          event_date_evidence: [
            { fragment_id: 'fragment-1', quote: 'Published October 20, 2026.' },
          ],
          signal_type: 'product',
          topic_ids: ['topic-language-models'],
          organizations: ['Example Lab'],
          persons: [],
          resources: [
            {
              name: 'Example Lab',
              type: 'institution',
              introduction: null,
              event_role: '模型发布者',
              evidence,
            },
          ],
          claims: [{ text: 'Example Lab 发布新模型。', evidence }],
        },
      ],
      reason: 'Synthetic private result',
    },
    source,
    topics,
    GENERATION_SOURCE_PUBLICATION_CONTRACT,
  );
  assert.equal(result.candidates.length, 1);
  const state = {
    run: {
      id: runId,
      owner_id: owner,
      batch_id: runId,
      item_id: runId,
      source_fence: 1,
      source_hash: signalGenerationSourceHash(source),
      generation_version: 'private-candidate-v1',
      status: 'completed',
      deleted_at: null,
      snapshot: {
        source,
        topics,
        output_contract: GENERATION_SOURCE_PUBLICATION_CONTRACT,
        publication: { mode: 'automatic', policy: 'auto-publication-v1', sourceUrls: [sourceUrl] },
      },
      result,
    },
    saved: null,
    writes: [],
    enrichmentReads: 0,
    online: [],
    proposals: [],
    checks: [],
    enrichmentFailAfter: Infinity,
    enrichmentAfterPreview: null,
    race: null,
    previewEditorialResources,
    pool: {
      async connect() {
        return {
          async query(sql) {
            assert.equal(
              sql,
              'SELECT id,name,type,status,aliases FROM public.entities ORDER BY id LIMIT 10001',
            );
            return { rows: state.entities ?? [] };
          },
          release() {},
        };
      },
    },
    save(args) {
      // The transactional store's revision locking is covered by real PostgreSQL
      // integration tests. Preserve its preconditions at this service boundary.
      const request = normalizeEditorialRequest(args.request, args.material, {
        automatic: args.automatic,
      });
      if (state.race) {
        state.saved = {
          request_id: '22222222-2222-4222-8222-222222222222',
          revision: 1,
          action: state.race,
          content: { ...structuredClone(request.content), title: 'Manual revision must survive' },
          publication_basis: 'manual_confirmation',
        };
        state.race = null;
      }
      if (request.expectedRevision !== (state.saved?.revision ?? 0))
        throw Object.assign(new Error('revision_conflict'), { code: 'revision_conflict' });
      state.writes.push(args);
      state.saved = {
        request_id: request.requestId,
        revision: request.expectedRevision + 1,
        action: request.action,
        content: structuredClone(request.content),
        publication_basis: args.automatic ? 'automatic_checks' : 'manual_confirmation',
      };
      return structuredClone(state.saved);
    },
  };
  return state;
}

async function compile() {
  const modules = {
    'server-only': '',
    './signal-generation': `
      export async function generationRecord(owner,id){
        const f=globalThis.__automaticEditorialAdapter;
        if(owner!==f.run.owner_id || id!==f.run.id)throw Error('not_found');
        return structuredClone(f.run);
      }
    `,
    './import-fetch.ts': `
      export async function fetchImportURL(url){
        const f=globalThis.__automaticEditorialAdapter;
        f.online.push(url);
        f.onFetch?.();
        if(f.webResult==='source_unavailable') throw Error('private');
        const date=f.webResult==='date_conflict' ? '2026-10-19':'2026-10-20';
        const text=f.webResult==='source_changed'?'Unrelated article':f.run.snapshot.source.fragments[0].text.replace(/^Published October 20, 2026[.] /,'');
        const html='<meta name="datePublished" content="'+date+'"><article><p>'+text+'</p></article>';
        return {format:'html',bytes:Buffer.from(html)};
      }
    `,
    './automation-store-access': `
      export const automationPool={connect:async()=>({
        async query(sql,args){
          const f=globalThis.__automaticEditorialAdapter;
          f.checks.push({sql,args});
          return {rows:f.authorized?[{trigger:'scheduled'}]:[]};
        },release(){}
      })};
    `,
    './candidate-enrichment': `
      export const candidateEnrichmentConfigured=()=>true;
      export const failQueuedCandidateEnrichment=async()=>{};
      export async function createCandidateEnrichment(owner,args){
        const f=globalThis.__automaticEditorialAdapter;
        f.proposals.push(args);
        return f.enrichment={id:args.id,run_id:args.runId,candidate_index:args.candidateIndex,material_hash:args.materialHash,status:'pending'};
      }
      export async function candidateEnrichmentDetail(){return globalThis.__automaticEditorialAdapter.enrichment}
      export async function queueCandidateEnrichment(){return globalThis.__automaticEditorialAdapter.enrichment}

      export async function listCandidateEnrichmentDtos(owner,runId,index,materialHash){
        const f=globalThis.__automaticEditorialAdapter;
        if(f.enrichment) return [f.enrichment];
        if(++f.enrichmentReads>f.enrichmentFailAfter)throw Error('Supplement read unavailable');
        if(f.enrichmentReads>1 && f.enrichmentAfterPreview)
          return [{status:'completed',material_hash:materialHash,result:{candidate:structuredClone(f.enrichmentAfterPreview)}}];
        return [];
      }
    `,
    './material-registration':
      'export const materialPublicationPreview=async()=>({editorialPrefill:globalThis.__automaticEditorialAdapter.prefill});',
    './editorial-database': `
      export const editorialPool={};
      export const editorialPublicationEnabled=()=>true;
      export const editorialResourcePublicationReady=async()=>true;
    `,
    './candidate-review-database':
      'export const candidateReviewPool={connect:()=>globalThis.__automaticEditorialAdapter.pool.connect()};',
    './generation-import-reader': 'export const importPool={};',
    './editorial-topics': `export const editorialTopicOptions=async()=>${JSON.stringify(topics)};`,
    '../material-source-reader': `
      export async function readMaterialSupplement(_pool,owner,batchId,itemId){
        const f=globalThis.__automaticEditorialAdapter;
        if(owner!==f.run.owner_id)throw Error('not_found');
        return {batchId,itemId,fence:f.run.source_fence,contentHash:f.run.source_hash,sourceUrl:${JSON.stringify(sourceUrl)}};
      }
    `,
    '../seed-runtime':
      'export const getResourceEntries=async()=>globalThis.__automaticEditorialAdapter.seed ?? [];',
    '../../../../packages/database/src/editorial-signal-store.mjs': `
      export const readEditorialSignal=async()=>structuredClone(globalThis.__automaticEditorialAdapter.saved);
      export const saveEditorialSignal=async(args)=>globalThis.__automaticEditorialAdapter.save(args);
      export const previewEditorialResources=(args)=>globalThis.__automaticEditorialAdapter.previewEditorialResources(args);
    `,
  };
  const compiled = await build({
    stdin: {
      contents:
        "export {editorialDashboard,publishGeneratedSignals,writeEditorialReview} from './lib/server/editorial-review'; export {prepareVerification,finishVerification,verificationStillAuthorized} from './lib/server/publication-verification';",
      resolveDir: fileURLToPath(new URL('..', import.meta.url)),
      loader: 'ts',
    },
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    plugins: [
      {
        name: 'isolate-editorial-storage-not-dashboard',
        setup(builder) {
          builder.onResolve({ filter: /.*/ }, ({ path }) =>
            Object.hasOwn(modules, path) ? { path, namespace: 'fixture' } : undefined,
          );
          builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path }) => ({
            contents: modules[path],
            loader: 'js',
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
  return module.exports;
}
const compiled = compile();
async function setup(t) {
  const previous = process.env;
  process.env = {
    HZENSE_AUTOMATIC_PUBLICATION_ENABLED: '1',
    HZENSE_EDITORIAL_PUBLICATION_ENABLED: '1',
    HZENSE_UNIFIED_SIGNAL_ENABLED: '1',
  };
  const state = (globalThis.__automaticEditorialAdapter = fixture());
  t.after(() => {
    process.env = previous;
    delete globalThis.__automaticEditorialAdapter;
  });
  return { state, ...(await compiled) };
}

test('real server candidate material becomes automatically published and reports committed state', async (t) => {
  const { state, editorialDashboard, publishGeneratedSignals } = await setup(t);
  const ready = await editorialDashboard(owner, runId, 0);
  assert.deepEqual(ready.warnings, []);
  assert.equal(ready.automaticPublication.status, 'pending');
  assert.equal(ready.content.dateBasis, 'source_published');
  assert.deepEqual(ready.content.topics, topics);
  assert.deepEqual(ready.sourceOptions, [sourceUrl]);
  assert.equal(ready.resourceOptions[0].status, 'new');
  const result = await publishGeneratedSignals(owner, runId);
  assert.equal(result.candidates[0].status, 'published');
  assert.equal(state.writes.length, 1);
  assert.equal(state.writes[0].automatic, true);
  assert.equal(state.writes[0].unified, true);
  assert.equal(state.writes[0].request.expectedRevision, 0);
  assert.equal(state.writes[0].request.consent, false);
  const saved = await editorialDashboard(owner, runId, 0);
  assert.equal(saved.action, 'publish');
  assert.equal(saved.publicationBasis, 'automatic_checks');
  assert.equal(saved.automaticPublication.status, 'published');
  assert.match(saved.publicId, /^editorial-[a-f0-9]{32}$/);
  await publishGeneratedSignals(owner, runId);
  assert.equal(state.writes.length, 1, 'Retry reads the current revision without another write');
});

function articleWithSeparateMetadata(state, date = '2026-10-25') {
  const { run } = state;
  const quote = 'NASA launched a new mission.';
  run.snapshot.source.fragments = [
    {
      id: 'fragment-1',
      text: quote,
      locator: { paragraph: 1, region: 'html article 1; paragraphs 1-1' },
    },
    {
      id: 'fragment-2',
      text: `article:published_time: ${date}T10:00:00Z`,
      locator: { region: 'html article 1; publication metadata' },
    },
  ];
  run.source_hash = signalGenerationSourceHash(run.snapshot.source);
  run.snapshot.publication.collection = {
    runId,
    sourceUrl,
    windowStart: '2026-10-24T00:00:37.200Z',
    windowEnd: '2026-10-26T00:00:37.200Z',
    discoveredPublishedAt: '2026-10-24',
  };
  Object.assign(run.result.candidates[0], {
    title: 'NASA 发布新任务',
    summary: '美国宇航局公布了新的研究任务。',
    event_date: null,
    event_date_evidence: [],
    organizations: ['NASA'],
    resources: [],
    claims: [{ text: 'NASA 发布新任务。', evidence: [{ fragment_id: 'fragment-1', quote }] }],
  });
  state.entities = [
    { id: 'institution-nasa', name: 'NASA', type: 'institution', status: 'active', aliases: [] },
  ];
}

test('a seed publication alias cannot become a new company through a generated resource', async (t) => {
  const { state, editorialDashboard, publishGeneratedSignals } = await setup(t);
  state.seed = [
    {
      id: 'paper-example',
      name: 'Example publication',
      type: 'paper',
      status: 'active',
      aliases: ['Example Lab'],
    },
  ];
  const review = await editorialDashboard(owner, runId, 0);
  assert.equal(review.resourceOptions[0].status, 'ambiguous');
  assert.deepEqual(review.resourceOptions[0].matches, []);
  assert.equal(
    (await publishGeneratedSignals(owner, runId)).candidates[0].status,
    'needs_attention',
  );
  assert.equal(state.writes.length, 0);
});

test('historical publication reconciles a reviewed organization alias without editing the original or bypassing the catalog', async (t) => {
  const { state, editorialDashboard, publishGeneratedSignals } = await setup(t);
  articleWithSeparateMetadata(state);
  const { run } = state;
  const quote = 'Amazon Web Services launched a new service.';
  run.snapshot.source.fragments[0].text = quote;
  run.source_hash = signalGenerationSourceHash(run.snapshot.source);
  const candidate = run.result.candidates[0];
  Object.assign(candidate, {
    title: 'AWS 发布新服务',
    summary: 'AWS 公布了新服务。',
    organizations: ['AWS'],
    claims: [{ text: 'AWS 发布新服务。', evidence: [{ fragment_id: 'fragment-1', quote }] }],
  });
  const original = structuredClone(run);
  const entity = {
    id: 'company-aws',
    name: 'Amazon Web Services (AWS)',
    type: 'company',
    status: 'active',
    aliases: [],
  };
  state.entities = [entity, { ...entity, id: 'company-aws-copy', name: 'AWS' }];
  const blocked = await publishGeneratedSignals(owner, runId);
  assert.equal(blocked.candidates[0].status, 'needs_attention');
  assert.match(blocked.candidates[0].reasons.join(' '), /资源身份/);
  assert.equal(state.writes.length, 0);
  state.entities = [entity];
  const ready = await editorialDashboard(owner, runId, 0);
  assert.deepEqual(ready.missingResourceDetails, []);
  assert.equal(ready.automaticPublication.status, 'pending');
  assert.deepEqual(ready.content.organizations, ['Amazon Web Services']);
  assert.equal(ready.content.resources[0].entity_id, entity.id);
  assert.equal(ready.content.resources[0].evidence[0].quote, quote);
  assert.equal((await publishGeneratedSignals(owner, runId)).candidates[0].status, 'published');
  assert.equal(state.writes.length, 1);
  assert.deepEqual(run, original);
});

test('historical review uses the full pinned article date and exact participant evidence without mutating the run', async (t) => {
  const { state, editorialDashboard, publishGeneratedSignals } = await setup(t);
  articleWithSeparateMetadata(state);
  const original = structuredClone(state.run);
  const ready = await editorialDashboard(owner, runId, 0);
  assert.equal(ready.content.eventDate, null);
  assert.equal(ready.publicationDateSuggestion.date, '2026-10-25');
  assert.equal(ready.publicationDateSuggestion.evidence[0].fragment_id, 'fragment-2');
  assert.deepEqual(ready.automaticPublication.reasons, []);
  assert.equal(ready.automaticPublication.status, 'pending');
  assert.equal(ready.content.resources[0].entity_id, 'institution-nasa');
  assert.equal(ready.content.resources[0].evidence[0].fragment_id, 'fragment-1');
  assert.equal(ready.resourceOptions[0].matches.length, 1);
  assert.equal(state.writes.length, 0);
  const result = await publishGeneratedSignals(owner, runId);
  assert.equal(result.candidates[0].status, 'published');
  assert.equal(state.writes[0].request.content.eventDate, '2026-10-25');
  assert.equal(state.writes[0].request.content.resources[0].entity_id, 'institution-nasa');
  assert.deepEqual(state.run, original);
});

test('historical document date needs local corroboration and remains subject to the pinned window', async (t) => {
  const { state, editorialDashboard, publishGeneratedSignals } = await setup(t);
  articleWithSeparateMetadata(state);
  const { run } = state;
  const [body, metadata] = run.snapshot.source.fragments;
  const claim = body.text;
  body.locator.region = 'paragraphs 1-3';
  metadata.locator.region = 'html document; publication metadata';
  Object.assign(run.result.candidates[0], {
    event_date: '2026-10-25',
    event_date_evidence: [{ fragment_id: metadata.id, quote: metadata.text }],
  });
  run.source_hash = signalGenerationSourceHash(run.snapshot.source);
  const unbound = await publishGeneratedSignals(owner, runId);
  assert.match(unbound.candidates[0].reasons.join(' '), /发布日期证据/);
  body.text = ['Research news', 'Published: Oct 25, 2026', claim].join('\n\n');
  run.source_hash = signalGenerationSourceHash(run.snapshot.source);
  const pinned = run.snapshot.publication.collection;
  run.snapshot.publication.collection = {
    ...pinned,
    windowStart: '2026-10-22T00:00:37.200Z',
    windowEnd: '2026-10-24T00:00:37.200Z',
  };
  const stale = await publishGeneratedSignals(owner, runId);
  assert.match(stale.candidates[0].reasons.join(' '), /不在本次采集范围/);
  assert.equal(state.writes.length, 0);
  run.snapshot.publication.collection = pinned;
  const original = structuredClone(run);
  const preview = await editorialDashboard(owner, runId, 0);
  assert.equal(preview.automaticPublication.status, 'pending');
  assert.equal((await publishGeneratedSignals(owner, runId)).candidates[0].status, 'published');
  assert.equal(state.writes.length, 1);
  assert.deepEqual(run, original);
});

for (const field of ['person', 'date']) {
  test(`automatic completion rejects a ${field} quoted from another news card`, async (t) => {
    const { state, editorialDashboard, publishGeneratedSignals } = await setup(t);
    articleWithSeparateMetadata(state);
    const { run } = state;
    const candidate = run.result.candidates[0];
    const otherStory = 'Sam Example presented the drug results.';
    const text = [
      'Research news',
      candidate.claims[0].evidence[0].quote,
      '3 min read',
      // The person case has two same-day stories. In the date case only the
      // unrelated story is dated, so no direct date conflict hides the error.
      ...(field === 'person' ? ['Oct 25, 2026'] : []),
      'Another study',
      otherStory,
      '4 min read',
      'Oct 25, 2026',
    ].join('\n\n');
    run.snapshot.source.fragments = [{ id: 'fragment-1', text, locator: { paragraph: 1 } }];
    run.source_hash = signalGenerationSourceHash(run.snapshot.source);
    if (field === 'person') {
      const name = 'Sam Example';
      const evidence = [{ fragment_id: 'fragment-1', quote: otherStory }];
      candidate.persons = [{ name, role: 'researcher', organization: null, evidence }];
      candidate.resources = [
        { name, type: 'person', introduction: null, event_role: null, evidence },
      ];
    } else {
      candidate.event_date = '2026-10-25';
      candidate.event_date_evidence = [{ fragment_id: 'fragment-1', quote: 'Oct 25, 2026' }];
    }
    const preview = (await editorialDashboard(owner, runId, 0)).automaticPublication;
    const result = await publishGeneratedSignals(owner, runId);
    for (const check of [preview, result.candidates[0]]) {
      assert.equal(check.status, 'needs_attention');
      assert.match(check.reasons.join(' '), /核对/);
    }
    assert.equal(state.writes.length, 0);
    assert.equal(state.saved, null);
  });
}

test('a conflicting enrichment date arriving after preview prevents an automatic write', async (t) => {
  const { state, editorialDashboard, publishGeneratedSignals } = await setup(t);
  articleWithSeparateMetadata(state);
  const { run } = state;
  const candidate = run.result.candidates[0];
  const quote = 'The launch was on 2026-10-24.';
  run.snapshot.source.fragments[0].text += ` ${quote}`;
  run.source_hash = signalGenerationSourceHash(run.snapshot.source);
  // Keep the resources identical and both dates inside the collection window.
  candidate.resources = [
    {
      name: 'NASA',
      type: 'institution',
      introduction: null,
      event_role: null,
      evidence: candidate.claims[0].evidence,
    },
  ];
  state.enrichmentAfterPreview = {
    ...candidate,
    event_date: '2026-10-24',
    event_date_evidence: [{ fragment_id: 'fragment-1', quote }],
  };
  const result = await publishGeneratedSignals(owner, runId);
  assert.equal(state.enrichmentReads, 2);
  assert.equal(result.candidates[0].status, 'needs_attention');
  assert.equal(state.writes.length, 0);
  assert.equal(state.saved, null);
  const current = await editorialDashboard(owner, runId, 0);
  assert.equal(current.content.eventDate, '2026-10-24');
  assert.equal(current.publicationDateSuggestion.date, '2026-10-25');
  assert.match(current.automaticPublication.reasons.join(' '), /不一致/);
});

test('a draft retains a completed resource when saving trims its source quotation', async (t) => {
  const { state, editorialDashboard, writeEditorialReview } = await setup(t);
  articleWithSeparateMetadata(state);
  const { run } = state;
  const ref = run.result.candidates[0].claims[0].evidence[0];
  ref.quote += '\n';
  run.snapshot.source.fragments[0].text = `${ref.quote}More details.`;
  run.source_hash = signalGenerationSourceHash(run.snapshot.source);
  const before = await editorialDashboard(owner, runId, 0);
  assert.equal(before.content.resources[0].entity_id, 'institution-nasa');
  await writeEditorialReview(owner, {
    requestId: '33333333-3333-4333-8333-333333333333',
    runId,
    candidateIndex: 0,
    materialHash: before.materialHash,
    expectedRevision: 0,
    action: 'draft',
    consent: false,
    content: before.content,
  });
  const saved = state.saved.content.resources;
  assert.equal(saved[0].evidence[0].quote, 'NASA launched a new mission.');
  const restored = await editorialDashboard(owner, runId, 0);
  assert.deepEqual(restored.content.resources, saved);
  assert.deepEqual(restored.missingResourceDetails, []);
  assert.deepEqual(restored.warnings, []);
  assert.equal(restored.materialHash, before.materialHash);
  assert.equal(state.writes.length, 1);
});

test('a saved draft keeps its exact source-only resources when enrichment is temporarily unavailable', async (t) => {
  const { state, editorialDashboard, writeEditorialReview, publishGeneratedSignals } =
    await setup(t);
  articleWithSeparateMetadata(state);
  const saveDraft = (dashboard) =>
    writeEditorialReview(owner, {
      requestId: dashboard.revision
        ? '44444444-4444-4444-8444-444444444444'
        : '33333333-3333-4333-8333-333333333333',
      runId,
      candidateIndex: 0,
      materialHash: dashboard.materialHash,
      expectedRevision: dashboard.revision,
      action: 'draft',
      consent: false,
      content: dashboard.content,
    });
  const original = await editorialDashboard(owner, runId, 0);
  await saveDraft(original);
  state.enrichmentFailAfter = 0;
  const restored = await editorialDashboard(owner, runId, 0);
  assert.equal(restored.warnings.length, 1);
  assert.deepEqual(restored.content.resources, original.content.resources);
  assert.deepEqual(restored.missingResourceDetails, []);
  await saveDraft(restored);
  assert.equal(state.saved.revision, 2);
  assert.equal((await publishGeneratedSignals(owner, runId)).candidates[0].status, 'skipped');
  assert.equal(state.writes.length, 2);
});

test('an earlier manual organization is never converted into original evidence', async (t) => {
  const { state, editorialDashboard, writeEditorialReview } = await setup(t);
  articleWithSeparateMetadata(state);
  state.enrichmentFailAfter = 0;
  const before = await editorialDashboard(owner, runId, 0);
  assert.deepEqual(before.content.resources, []);
  const manual = {
    type: 'institution',
    name: 'NASA',
    introduction: null,
    event_role: null,
    basis: 'manual_confirmation',
    evidence: [],
    entity_id: 'institution-nasa',
  };
  await writeEditorialReview(owner, {
    requestId: '33333333-3333-4333-8333-333333333333',
    runId,
    candidateIndex: 0,
    materialHash: before.materialHash,
    expectedRevision: 0,
    action: 'draft',
    consent: false,
    content: { ...before.content, organizations: ['NASA'], resources: [manual] },
  });
  state.enrichmentFailAfter = Infinity;
  const after = await editorialDashboard(owner, runId, 0);
  assert.deepEqual(after.content.resources, [manual]);
  assert.equal(after.automaticPublication.status, 'skipped');
});

test('discovery cannot hide an older article, ambiguity or missing opt-in when rebuilding a proposal', async (t) => {
  const { state, editorialDashboard, publishGeneratedSignals } = await setup(t);
  articleWithSeparateMetadata(state, '2026-09-10');
  const issues = async () =>
    (await publishGeneratedSignals(owner, runId)).candidates[0].reasons.join(' ');
  assert.match(await issues(), /2026-09-10.*不在本次采集范围/);
  articleWithSeparateMetadata(state);
  for (const type of ['institution', 'company']) {
    state.entities.push({ ...state.entities[0], type, id: 'other-nasa', name: '美国宇航局' });
    assert.equal((await editorialDashboard(owner, runId, 0)).content.resources[0].entity_id, null);
    assert.match(await issues(), /NASA/);
    state.entities.pop();
  }
  articleWithSeparateMetadata(state);
  delete state.run.snapshot.publication;
  assert.equal((await publishGeneratedSignals(owner, runId)).state, 'ineligible');
  assert.equal(state.writes.length, 0);
});

test('an existing date which contradicts a pinned article is retained for manual review', async (t) => {
  const { state, editorialDashboard, publishGeneratedSignals } = await setup(t);
  articleWithSeparateMetadata(state, '2026-09-10');
  const source = state.run.snapshot.source;
  source.fragments[0].text += ' The launch was on 2026-10-25.';
  state.run.source_hash = signalGenerationSourceHash(source);
  Object.assign(state.run.result.candidates[0], {
    event_date: '2026-10-25',
    event_date_evidence: [{ fragment_id: 'fragment-1', quote: 'The launch was on 2026-10-25.' }],
  });
  const ready = await editorialDashboard(owner, runId, 0);
  assert.equal(ready.content.eventDate, '2026-10-25');
  assert.equal(ready.publicationDateSuggestion.date, '2026-09-10');
  assert.match(ready.automaticPublication.reasons.join(' '), /不一致/);
  assert.equal(
    (await publishGeneratedSignals(owner, runId)).candidates[0].status,
    'needs_attention',
  );
  assert.equal(state.writes.length, 0);
});

test('real server preserves manual drafts, edits and withdrawals that win after automatic preview', async (t) => {
  const { state, editorialDashboard, publishGeneratedSignals } = await setup(t);
  for (const action of ['draft', 'publish', 'withdraw']) {
    state.saved = null;
    state.race = action;
    const result = await publishGeneratedSignals(owner, runId);
    assert.equal(result.candidates[0].status, 'needs_attention');
    assert.equal(state.saved.action, action);
    assert.equal(state.saved.content.title, 'Manual revision must survive');
    const dashboard = await editorialDashboard(owner, runId, 0);
    assert.equal(
      dashboard.automaticPublication.status,
      action === 'publish' ? 'published' : 'skipped',
    );
    await publishGeneratedSignals(owner, runId);
    assert.equal(state.saved.content.title, 'Manual revision must survive');
  }
  assert.equal(state.writes.length, 0);
});

test('real extracted source date outside the discovery window stays private through dashboard and publication service', async (t) => {
  const { state, editorialDashboard, publishGeneratedSignals } = await setup(t);
  state.run.snapshot.publication.collection = {
    runId,
    windowStart: '2026-10-24T00:00:37.200Z',
    windowEnd: '2026-10-26T00:00:37.200Z',
    sourceUrl,
    discoveredPublishedAt: '2026-10-24',
  };
  const original = structuredClone(state.run.result);
  const dashboard = await editorialDashboard(owner, runId, 0);
  assert.equal(dashboard.content.eventDate, '2026-10-20');
  assert.equal(dashboard.automaticPublication.status, 'needs_attention');
  assert.match(
    dashboard.automaticPublication.reasons.join(' '),
    /2026-10-20.*2026-10-24.*2026-10-26/,
  );
  const result = await publishGeneratedSignals(owner, runId);
  assert.equal(result.candidates[0].status, 'needs_attention');
  assert.equal(state.writes.length, 0);
  assert.equal(state.saved, null);
  assert.deepEqual(state.run.result, original);
});

test('automatic server write does not publish when supplementary reads fail after a successful preview', async (t) => {
  const { state, publishGeneratedSignals } = await setup(t);
  state.enrichmentFailAfter = 1;
  const result = await publishGeneratedSignals(owner, runId);
  assert.equal(result.candidates[0].status, 'needs_attention');
  assert.equal(state.writes.length, 0);
});

test('unavailable supplementary reads still allow an explicitly manual draft', async (t) => {
  const { state, editorialDashboard, writeEditorialReview } = await setup(t);
  state.enrichmentFailAfter = 0;
  const dashboard = await editorialDashboard(owner, runId, 0);
  assert.equal(dashboard.warnings.length, 1);
  await writeEditorialReview(owner, {
    requestId: '33333333-3333-4333-8333-333333333333',
    runId,
    candidateIndex: 0,
    materialHash: dashboard.materialHash,
    expectedRevision: 0,
    action: 'draft',
    consent: false,
    content: dashboard.content,
  });
  assert.equal(state.saved.action, 'draft');
  assert.equal(state.saved.publication_basis, 'manual_confirmation');
  assert.equal(state.writes.length, 1);
  assert.equal(state.writes[0].automatic, undefined);
});

function missingOrganization(state) {
  const { run } = state;
  run.profile_id = runId;
  run.profile_revision = 1;
  run.snapshot.publication.collection = {
    runId,
    sourceUrl,
    discoveredPublishedAt: '2026-10-20',
    windowStart: '2026-10-19T00:00:00.000Z',
    windowEnd: '2026-10-21T00:00:00.000Z',
  };
  const proposal = structuredClone(run.result.candidates[0]);
  Object.assign(run.result.candidates[0], { organizations: [], resources: [] });
  return proposal;
}

test('online verification only writes a revalidated, completed same-material proposal once', async (t) => {
  const {
    state,
    editorialDashboard,
    prepareVerification,
    finishVerification,
    publishGeneratedSignals,
  } = await setup(t);
  const proposal = missingOrganization(state);
  const original = structuredClone(state.run);
  const initial = await publishGeneratedSignals(owner, runId, [0]);
  assert.equal(initial.candidates[0].canVerify, true);
  assert.deepEqual(state.online, []);
  const queued = await prepareVerification(owner, runId, 0, 'operator');
  assert.equal(queued.status, 'queued');
  assert.equal(queued.local, false);
  assert.deepEqual(state.online, [sourceUrl]);
  assert.equal((await editorialDashboard(owner, runId, 0)).verificationStatus, 'pending');
  assert.equal(await finishVerification(owner, runId, 0, queued.id, 'operator'), 'unconfirmed');
  assert.notEqual((await prepareVerification(owner, runId, 0, 'operator')).status, 'queued');
  assert.equal(state.proposals.length, 1);
  assert.equal(state.writes.length, 0);
  state.enrichment.status = 'completed';
  state.enrichment.result = { candidate: proposal };
  assert.equal((await editorialDashboard(owner, runId, 0)).automaticPublication.status, 'pending');
  assert.equal(state.online.length, 1, 'no web request on read');
  state.webResult = 'source_changed';
  assert.equal(await finishVerification(owner, runId, 0, queued.id, 'operator'), 'manual');
  assert.equal(state.writes.length, 0);
  assert.equal(state.online.length, 2);
  for (const [result, reason] of [
    ['source_changed', /无法在同一篇原文中唯一定位/],
    ['source_unavailable', /无法读取原文/],
    ['date_conflict', /发布日期与原文证据冲突/],
  ]) {
    state.webResult = result;
    const candidate = (await publishGeneratedSignals(owner, runId)).candidates[0];
    assert.equal(candidate.status, 'needs_attention');
    assert.match(candidate.reasons[0], reason);
  }
  assert.equal(state.writes.length, 0, 'free retry also checks the live proposal');
  state.webResult = 'verified';
  assert.equal(await finishVerification(owner, runId, 0, queued.id, 'operator'), 'published');
  assert.equal(await finishVerification(owner, runId, 0, queued.id, 'operator'), 'published');
  assert.equal(state.writes.length, 1);
  assert.deepEqual(state.writes[0].request.content.organizations, ['Example Lab']);
  assert.deepEqual(state.run, original);
});

test('verification rejects changed sources, expired articles, unknown jobs and intervening edits without a model', async (t) => {
  const { state, prepareVerification } = await setup(t);
  missingOrganization(state);
  const attempt = async () => (await prepareVerification(owner, runId, 0, 'operator')).status;
  const policy = state.run.snapshot.publication;
  delete state.run.snapshot.publication;
  assert.equal(await attempt(), 'ineligible');
  state.run.snapshot.publication = policy;
  const start = policy.collection.windowStart;
  policy.collection.windowStart = '2026-10-21T00:00:00.000Z';
  policy.collection.windowEnd = '2026-10-22T00:00:00.000Z';
  policy.collection.discoveredPublishedAt = '2026-10-21';
  assert.equal(await attempt(), 'manual');
  policy.collection.windowStart = start;
  state.enrichment = { status: 'unknown', id: 'manual' };
  assert.equal(await attempt(), 'manual');
  state.enrichment = null;
  assert.equal(state.online.length, 0);
  for (const status of ['source_unavailable', 'source_changed', 'date_conflict']) {
    state.webResult = status;
    assert.equal(await attempt(), status);
  }
  state.webResult = 'verified';
  state.onFetch = () => {
    state.run.snapshot.publication = undefined;
  };
  assert.equal(await attempt(), 'manual');
  assert.deepEqual(state.proposals, []);
  assert.deepEqual(state.writes, []);
});

test('oversize or supplemented sources require manual confirmation before any network request', async (t) => {
  const { state, editorialDashboard, prepareVerification } = await setup(t);
  missingOrganization(state);
  const review = () => editorialDashboard(owner, runId, 0);
  const attempt = async () => (await prepareVerification(owner, runId, 0, 'operator')).status;
  state.prefill = { sourceOptions: [sourceUrl] };
  assert.match((await review()).verificationBlocked, /独立补证/);
  assert.equal(await attempt(), 'manual');
  delete state.prefill;
  const source = state.run.snapshot.source;
  for (let i = 2; i < 53; i++)
    source.fragments.push({
      id: 'fragment-' + i,
      text: 'a'.repeat(1000),
      locator: { paragraph: i },
    });
  state.run.source_hash = signalGenerationSourceHash(source);
  assert.match((await review()).verificationBlocked, /48,000/);
  assert.equal(await attempt(), 'manual');
  assert.deepEqual(state.online, []);
  assert.deepEqual(state.proposals, []);
});

test('unattended spending checks both collection receipts again after fetching and binds the generated child', async (t) => {
  const { state, prepareVerification, verificationStillAuthorized } = await setup(t);
  missingOrganization(state);
  const attempt = async () =>
    (await prepareVerification(owner, state.run.id, 0, 'collection')).status;
  state.authorized = true;
  assert.equal(await attempt(), 'ineligible');
  assert.equal(state.checks.length, 0);
  state.run.id = automationStableId({ runId, itemId: runId, kind: 'generation' });
  state.authorized = false;
  assert.equal(await attempt(), 'ineligible');
  assert.equal(state.online.length, 0);
  state.authorized = true;
  state.onFetch = () => {
    state.authorized = false;
  };
  assert.equal(await attempt(), 'manual');
  assert.equal(state.proposals.length, 0);
  delete state.onFetch;
  state.authorized = true;
  assert.equal(await attempt(), 'queued');
  assert.equal(state.proposals.length, 1);
  assert.equal(state.checks.length, 5);
  const canStart = () =>
    verificationStillAuthorized(owner, state.run.id, 0, state.enrichment.id, 'collection');
  assert.equal(await canStart(), true);
  state.authorized = false;
  assert.equal(await canStart(), false);
  assert.deepEqual(state.checks[0].args, [owner, runId, runId, '1', state.run.id]);
});
