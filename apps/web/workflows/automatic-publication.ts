import { publishGeneratedSignals } from '../lib/server/editorial-review';

/** Separate from paid generation: retries only inspect/write publication receipts. */
export async function runAutomaticPublicationStep(
  owner: string,
  runId: string,
  indexes?: number[],
) {
  'use step';
  const result = await publishGeneratedSignals(owner, runId, indexes);
  console.info(
    JSON.stringify({
      event: 'automatic_publication',
      run_id: runId,
      state: result.state,
      published: result.candidates.filter((candidate) => candidate.status === 'published').length,
      needs_attention: result.candidates.filter(
        (candidate) => candidate.status === 'needs_attention',
      ).length,
    }),
  );
  // No source contents, candidate text, credentials or owner enter Workflow events.
  return {
    state: result.state,
    candidates: result.candidates.map(({ index, status, writeRejected, canVerify }) => ({
      index,
      status,
      ...(writeRejected ? { writeRejected } : {}),
      ...(canVerify ? { canVerify } : {}),
    })),
  };
}
runAutomaticPublicationStep.maxRetries = 3;

/** Project operators can reconcile a fixed page without starting a generation worker. */
export async function publicationRecheckWorkflow(
  owner: string,
  selection: Array<{ runId: string; indexes: number[] }>,
) {
  'use workflow';
  // Validate the entire selection before any write. No implicit whole-task retries.
  if (
    typeof owner !== 'string' ||
    !owner.trim() ||
    owner.length > 200 ||
    !Array.isArray(selection) ||
    !selection.length ||
    selection.length > 25
  )
    throw new Error('invalid_selection');
  const seen = new Set<string>();
  let count = 0;
  for (const item of selection) {
    if (
      !item ||
      typeof item.runId !== 'string' ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(item.runId) ||
      seen.has(item.runId) ||
      !Array.isArray(item.indexes) ||
      !item.indexes.length ||
      item.indexes.length > 5 ||
      new Set(item.indexes).size !== item.indexes.length ||
      item.indexes.some((i) => !Number.isInteger(i) || i < 0 || i > 4)
    )
      throw new Error('invalid_selection');
    seen.add(item.runId);
    count += item.indexes.length;
  }
  if (count > 25) throw new Error('invalid_selection');
  const results = [];
  for (const { runId, indexes } of selection) {
    try {
      results.push(await runAutomaticPublicationStep(owner, runId, indexes));
    } catch {
      results.push({ state: 'unknown', candidates: [] });
    }
  }
  return results;
}
