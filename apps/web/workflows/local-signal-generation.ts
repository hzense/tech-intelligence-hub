import { verifyHeldCandidates } from './candidate-verification';
import { sleep } from 'workflow';
import { SignalGenerationError } from '../../../packages/database/src/signal-generation-store.mjs';
import { isLocalDevelopment } from '../lib/local-development';
import { executeGeneration, failQueuedGeneration } from '../lib/server/signal-generation';
import { runAutomaticPublicationStep } from './automatic-publication';

/** Uses Workflow's local filesystem world; only task identifiers enter its log. */
export async function localSignalGenerationWorkflow(
  owner: string,
  id: string,
  queuedAt: string,
  autoVerify?: true,
) {
  'use workflow';
  for (let attempt = 0; attempt < 60; attempt++) {
    const result = await runLocalGenerationStep(owner, id, queuedAt, attempt < 59);
    if (result.status === 'busy') {
      await sleep('60s');
      continue;
    }
    if (result.status === 'completed') {
      const publication = await runAutomaticPublicationStep(owner, id);
      if (autoVerify && publication.state === 'processed')
        await verifyHeldCandidates(owner, id, publication.candidates);
    }
    return result;
  }
  throw new Error('local_generation_failed');
}

async function runLocalGenerationStep(
  owner: string,
  id: string,
  queuedAt: string,
  canWait: boolean,
) {
  'use step';
  if (!isLocalDevelopment() || process.env.WORKFLOW_TARGET_WORLD !== 'local')
    throw new Error('local_development_unavailable');
  try {
    const result = await executeGeneration(owner, { action: 'run', id }, queuedAt);
    console.info(
      JSON.stringify({ event: 'local_generation_completed', task_id: id, status: result.status }),
    );
    return { status: result.status };
  } catch (error) {
    // Only the store's pre-claim refusal proves no provider work started.
    const code = error instanceof SignalGenerationError ? error.code : null;
    if (canWait && code === 'worker_busy') return { status: 'busy' };
    if (code === 'budget_exceeded')
      await failQueuedGeneration(owner, id, queuedAt, code).catch(() => undefined);
    else await failQueuedGeneration(owner, id, queuedAt).catch(() => undefined);
    throw new Error('local_generation_failed');
  }
}
runLocalGenerationStep.maxRetries = 0;
