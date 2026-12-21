import type { PoolClient } from 'pg';
import { automationStableId } from '../../../packages/database/src/automation-contract.mjs';
import {
  automaticPublicationPolicy,
  type AutomaticPublicationResult,
} from './automatic-publication.ts';
import { readEditorialSignalStatuses } from '../../../packages/database/src/editorial-signal-store.mjs';

type Pool = { connect(): Promise<PoolClient> };
type Dependencies = {
  automation: Pool;
  generation: Pool;
  editorial: Pool;
  enabled(): boolean;
  publish(owner: string, id: string, indexes: number[]): Promise<AutomaticPublicationResult>;
};

// Never hold one of the small production pools across a call to another role.
async function rows<T extends Record<string, unknown>>(pool: Pool, sql: string, values: unknown[]) {
  const client = await pool.connect();
  try {
    const result = await client.query<T>(sql, values);
    client.release();
    return result.rows;
  } catch (error) {
    client.release(true);
    throw error;
  }
}

// A scheduled tick has no power to upgrade old consent. Require the current
// enabled config, this tick and the earlier collection to share one revision.
const receipts = `
  SELECT prior.id, prior.result->'generationIds' AS children
  FROM public.automation_runs tick
  JOIN public.automation_configs cfg ON cfg.id=tick.config_id AND cfg.owner_id=tick.owner_id
    AND cfg.revision=tick.config_revision AND cfg.enabled AND cfg.deleted_at IS NULL
  JOIN public.automation_runs prior ON prior.owner_id=tick.owner_id
    AND prior.config_id=tick.config_id AND prior.config_revision=tick.config_revision
  WHERE tick.owner_id=$1 AND tick.id=$2 AND tick.trigger='scheduled'
    AND tick.created_at >= now() - interval '1 day'
    AND cfg.config->>'frequency' IN ('daily','weekly') AND cfg.config->>'kind'='source_collection' AND cfg.config->>'publicationMode'='automatic'
    AND tick.snapshot->>'publicationMode'='automatic' AND tick.snapshot->>'kind'='source_collection'
    AND prior.trigger='scheduled' AND prior.status='completed'
    AND prior.snapshot->>'kind'='source_collection' AND prior.snapshot->>'publicationMode'='automatic'
    AND prior.created_at < tick.created_at
    AND prior.created_at >= now() - CASE WHEN cfg.config->>'frequency'='weekly'
      THEN interval '8 days' ELSE interval '3 days' END
  ORDER BY prior.created_at DESC, prior.id DESC LIMIT 2`;

// Only IDs and policy metadata cross roles. No document text, prompts, model
// configuration or generated body leaves PostgreSQL to discover pending work.
const children = `
  SELECT id, item_id, snapshot->'publication' AS policy,
    (SELECT jsonb_agg(c->'index') FROM jsonb_array_elements(result->'candidates') AS c) AS indexes
  FROM public.signal_generation_runs
  WHERE owner_id=$1 AND id=ANY($2::uuid[]) AND deleted_at IS NULL AND status='completed'
    AND result->>'classification'='private' AND jsonb_typeof(result->'candidates')='array'
    AND snapshot->'publication'->>'mode'='automatic'
  ORDER BY finished_at DESC, id DESC`;

type Child = { id: string; item_id: string; policy: unknown; indexes: unknown };

export async function recheckRecentPublications(owner: string, tickId: string, deps: Dependencies) {
  const summary = { checked: 0, published: 0, blocked: 0, failed: 0 };
  if (!deps.enabled()) return summary;
  const readReceipts = () =>
    rows<{ id: string; children: unknown }>(deps.automation, receipts, [owner, tickId]);
  const prior = await readReceipts();
  const parents = new Map<string, string>();
  for (const receipt of prior) {
    if (!Array.isArray(receipt.children) || receipt.children.length > 8) continue;
    for (const id of receipt.children) {
      if (typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id))
        parents.set(id, receipt.id);
    }
  }
  if (!parents.size) return summary;
  const sourceRuns = await rows<Child>(deps.generation, children, [owner, [...parents.keys()]]);
  const valid = sourceRuns.filter(({ id, item_id, policy }) => {
    const runId = parents.get(id);
    return (
      runId &&
      automaticPublicationPolicy(policy)?.collection?.runId === runId &&
      automationStableId({ runId, itemId: item_id, kind: 'generation' }) === id
    );
  });
  if (!valid.length) return summary;
  const states = await readEditorialSignalStatuses({
    pool: deps.editorial,
    owner,
    runIds: valid.map((r) => r.id),
  });
  for (const run of valid) {
    if (summary.checked >= 3 || !deps.enabled()) break;
    const state = states.find((s) => s.run_id === run.id);
    if (!state || !Array.isArray(run.indexes) || run.indexes.length > 5) continue;
    const pending = run.indexes.filter(
      (i): i is number =>
        Number.isInteger(i) &&
        i >= 0 &&
        i < 5 &&
        !state.candidates.some((c) => c.candidate_index === i),
    );
    if (!pending.length) continue;
    // The operator may have disabled or revised the schedule during a previous write.
    const current = await readReceipts();
    if (
      !current.some(
        (r) =>
          r.id === parents.get(run.id) && Array.isArray(r.children) && r.children.includes(run.id),
      )
    )
      break;
    summary.checked++;
    try {
      const result = await deps.publish(owner, run.id, pending);
      summary.published += result.candidates.filter((c) => c.status === 'published').length;
      summary.blocked += result.candidates.filter((c) => c.status === 'needs_attention').length;
    } catch {
      // An uncertain commit will be reconciled by its stable request ID on a later tick.
      summary.failed++;
    }
  }
  return summary;
}
