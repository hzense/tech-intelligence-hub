import 'server-only';
import { automationStableId } from '../../../../packages/database/src/automation-contract.mjs';
import { normalizePrivateSource } from '../../../../packages/ingestion/src/signal-generation-contract.mjs';
import {
  automaticPublicationAvailable,
  automaticPublicationPolicy,
  automaticPublicationPreview,
  verificationRequestId,
} from '../automatic-publication';
import { buildCandidateReview } from '../candidate-review';
import {
  isLocalRealAutomationEnabled,
  isLocalAutomationSchedulerEnabled,
} from '../local-development';
import { verifyOnlineSource } from '../online-verification-source';
import { automationPool } from './automation-store-access';
import { generationRecord } from './signal-generation';
import { editorialDashboard, publishGeneratedSignals } from './editorial-review';
import {
  candidateEnrichmentConfigured,
  candidateEnrichmentDetail,
  createCandidateEnrichment,
  queueCandidateEnrichment,
  failQueuedCandidateEnrichment,
} from './candidate-enrichment';

export type VerificationMode = 'collection' | 'operator';

// Only the original collection can authorize unattended spending. A later
// configuration must never upgrade an older snapshot, or revive a deleted one.
async function authorizedCollection(
  owner: string,
  parentId: string,
  run: Awaited<ReturnType<typeof generationRecord>>,
) {
  if (automationStableId({ runId: parentId, itemId: run.item_id, kind: 'generation' }) !== run.id)
    return false;
  const client = await automationPool.connect();
  try {
    const { rows } = await client.query<{ trigger: string }>(
      `
      SELECT r.trigger FROM public.automation_runs r JOIN public.automation_configs c
        ON c.id=r.config_id AND c.owner_id=r.owner_id AND c.revision=r.config_revision
      WHERE r.owner_id=$1 AND r.id=$2 AND r.status IN ('running','completed')
        AND c.deleted_at IS NULL AND (r.trigger='manual' OR (r.trigger='scheduled' AND c.enabled))
        AND r.snapshot @> '{"kind":"source_collection","publicationMode":"automatic","autoVerify":true}'
        AND c.config @> '{"kind":"source_collection","publicationMode":"automatic","autoVerify":true}'
        AND r.snapshot->>'profileId'=$3 AND r.snapshot->>'profileRevision'=$4
        AND r.result->'generationIds' @> jsonb_build_array($5::text)`,
      [owner, parentId, run.profile_id, String(run.profile_revision), run.id],
    );
    return (
      rows.length === 1 &&
      (process.env.HZENSE_LOCAL_DEVELOPMENT !== '1' ||
        rows[0]?.trigger === 'manual' ||
        isLocalAutomationSchedulerEnabled())
    );
  } finally {
    client.release();
  }
}

export async function prepareVerification(
  owner: string,
  runId: string,
  index: number,
  mode: VerificationMode,
) {
  const local = process.env.HZENSE_LOCAL_DEVELOPMENT === '1';
  if (
    !automaticPublicationAvailable(process.env) ||
    !candidateEnrichmentConfigured() ||
    (local && !isLocalRealAutomationEnabled())
  )
    return { status: 'disabled' } as const;
  const run = await generationRecord(owner, runId);
  const policy = automaticPublicationPolicy(run.snapshot.publication);
  if (
    !policy?.collection ||
    policy.sourceUrls.length !== 1 ||
    run.owner_id !== owner ||
    run.id !== runId
  )
    return { status: 'ineligible' } as const;
  const { sourceUrl, runId: parentId } = policy.collection;
  const authorized = () =>
    mode === 'operator' || (mode === 'collection' && authorizedCollection(owner, parentId, run));
  if (!(await authorized())) return { status: 'ineligible' } as const;
  const { candidate, materialHash } = buildCandidateReview(run, index);
  const eligible = async () => {
    const dashboard = await editorialDashboard(owner, runId, index);
    return (
      dashboard.materialHash === materialHash &&
      dashboard.revision === 0 &&
      dashboard.action === null &&
      dashboard.automaticPublication.canVerify === true &&
      dashboard.sourceOptions?.includes(sourceUrl)
    );
  };
  if (!(await eligible())) return { status: 'manual' } as const;
  const id = verificationRequestId(runId, index, materialHash);
  const check = await verifyOnlineSource(
    sourceUrl,
    normalizePrivateSource(run.snapshot.source),
    candidate,
  );
  if (check !== 'verified') return { status: check } as const;
  if (!(await eligible()) || !(await authorized())) return { status: 'manual' } as const;
  const created = await createCandidateEnrichment(owner, {
    id,
    runId,
    candidateIndex: index,
    materialHash,
    consent: true,
  });
  if (created.id !== id || created.status !== 'pending' || created.progress_phase === 'queued')
    return { status: 'existing' } as const;
  const queued = await queueCandidateEnrichment(owner, id).catch(async () => {
    await failQueuedCandidateEnrichment(owner, id);
    throw new Error('queue_unconfirmed');
  });
  if (queued.status !== 'pending') return { status: 'existing' } as const;
  return { status: 'queued', id, local } as const;
}

// Capacity contention can defer a worker for minutes. Re-read the current
// revision, publication permission and approved configuration before launch.
export async function verificationStillAuthorized(
  owner: string,
  runId: string,
  index: number,
  id: string,
  mode: VerificationMode,
) {
  if (!automaticPublicationAvailable(process.env) || !candidateEnrichmentConfigured()) return false;
  const run = await generationRecord(owner, runId);
  const policy = automaticPublicationPolicy(run.snapshot.publication);
  if (
    !policy?.collection ||
    policy.sourceUrls.length !== 1 ||
    run.owner_id !== owner ||
    run.id !== runId
  )
    return false;
  if (mode === 'collection' && !(await authorizedCollection(owner, policy.collection.runId, run)))
    return false;
  const review = await editorialDashboard(owner, runId, index);
  // Re-evaluate the same allowed missing fields while disregarding only
  // our own pending receipt. New blockers must prevent a delayed charge.
  const { verificationStatus, ...withoutPending } = review;
  const preview = automaticPublicationPreview(
    withoutPending,
    policy,
    automaticPublicationAvailable(process.env),
  );
  return (
    verificationStatus === 'pending' &&
    preview.state.canVerify === true &&
    id === verificationRequestId(runId, index, review.materialHash)
  );
}

export async function finishVerification(
  owner: string,
  runId: string,
  index: number,
  id: string,
  mode: VerificationMode,
) {
  const row = await candidateEnrichmentDetail(owner, id);
  if (
    row.run_id !== runId ||
    row.candidate_index !== index ||
    id !== verificationRequestId(runId, index, row.material_hash) ||
    row.status !== 'completed' ||
    !row.result?.candidate
  )
    return 'unconfirmed';
  if (mode === 'collection') {
    const run = await generationRecord(owner, runId);
    const parent = automaticPublicationPolicy(run.snapshot.publication)?.collection;
    if (!parent || !(await authorizedCollection(owner, parent.runId, run))) return 'manual';
  }
  const review = await editorialDashboard(owner, runId, index);
  if (
    review.materialHash !== row.material_hash ||
    review.automaticPublication.status !== 'pending' ||
    review.verificationStatus !== 'completed' ||
    review.verificationBlocked
  )
    return review.automaticPublication.status === 'published' ? 'published' : 'manual';
  // The normal publisher checks permissions, the window, evidence and revision
  // again and uses the same deterministic publication receipt as a free retry.
  const result = await publishGeneratedSignals(owner, runId, [index]);
  return result.candidates[0]?.status === 'published' ? 'published' : 'manual';
}
