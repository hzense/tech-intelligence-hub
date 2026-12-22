import { sleep } from 'workflow';
import { isLocalRealAutomationEnabled } from '../lib/local-development';
import {
  executeCandidateEnrichment,
  failQueuedCandidateEnrichment,
} from '../lib/server/candidate-enrichment';
import { CandidateEnrichmentStoreError } from '../../../packages/database/src/candidate-enrichment-store.mjs';
import {
  finishVerification,
  prepareVerification,
  verificationStillAuthorized,
  type VerificationMode,
} from '../lib/server/publication-verification';
import { runEnrichmentWorker } from './candidate-enrichment';

async function prepareStep(owner: string, runId: string, index: number) {
  'use step';
  try {
    return await prepareVerification(owner, runId, index, 'collection');
  } catch {
    return { status: 'unconfirmed' } as const;
  }
}
prepareStep.maxRetries = 0;

async function canStartStep(
  owner: string,
  runId: string,
  index: number,
  id: string,
  mode: VerificationMode,
) {
  'use step';
  try {
    if (await verificationStillAuthorized(owner, runId, index, id, mode)) return true;
  } catch {
    // Never dispatch when eligibility is unknown.
  }
  await failQueuedCandidateEnrichment(owner, id);
  return false;
}
canStartStep.maxRetries = 0;

async function localWorkerStep(owner: string, id: string) {
  'use step';
  if (!isLocalRealAutomationEnabled()) throw new Error('local_execution_disabled');
  try {
    await executeCandidateEnrichment(owner, id);
    return 'finished';
  } catch (error) {
    if (error instanceof CandidateEnrichmentStoreError && error.code === 'worker_busy')
      return 'busy';
    await failQueuedCandidateEnrichment(owner, id);
    throw new Error('local_enrichment_unconfirmed');
  }
}
localWorkerStep.maxRetries = 0;

async function expireLocalStep(owner: string, id: string) {
  'use step';
  if (isLocalRealAutomationEnabled()) await failQueuedCandidateEnrichment(owner, id);
}
expireLocalStep.maxRetries = 0;

async function finishStep(
  owner: string,
  runId: string,
  index: number,
  id: string,
  mode: VerificationMode,
) {
  'use step';
  return finishVerification(owner, runId, index, id, mode);
}
finishStep.maxRetries = 2;

async function complete(
  owner: string,
  runId: string,
  index: number,
  id: string,
  local: boolean,
  mode: VerificationMode,
) {
  const canStart = () => canStartStep(owner, runId, index, id, mode);
  if (local) {
    for (let i = 0; i < 60; i++) {
      if (!(await canStart())) return 'not_eligible';
      if ((await localWorkerStep(owner, id)) !== 'busy') break;
      if (i === 59) {
        await expireLocalStep(owner, id);
        return 'queue_expired';
      }
      await sleep('60s');
    }
  } else if ((await runEnrichmentWorker(owner, id, canStart)) === 'not_eligible')
    return 'not_eligible';
  return finishStep(owner, runId, index, id, mode);
}

// Manual consent applies only to the single, server-prepared enrichment ID.
export async function candidateVerificationWorkflow(
  owner: string,
  runId: string,
  index: number,
  id: string,
  local: boolean,
) {
  'use workflow';
  return complete(owner, runId, index, id, local, 'operator');
}

// Called from generation workflows only. A free publication retry cannot reach
// the paid path. A failure on one candidate never replays generation or siblings.
export async function verifyHeldCandidates(
  owner: string,
  runId: string,
  rows: Array<{ index: number; status: string; canVerify?: true }>,
) {
  for (const row of rows) {
    if (row.status !== 'needs_attention' || row.canVerify !== true) continue;
    try {
      const prepared = await prepareStep(owner, runId, row.index);
      const status =
        prepared.status === 'queued'
          ? await complete(owner, runId, row.index, prepared.id, prepared.local, 'collection')
          : prepared.status;
      console.info(
        JSON.stringify({
          event: 'candidate_verification',
          run_id: runId,
          index: row.index,
          status,
        }),
      );
    } catch {
      console.info(
        JSON.stringify({
          event: 'candidate_verification',
          run_id: runId,
          index: row.index,
          status: 'unconfirmed',
        }),
      );
    }
  }
}
