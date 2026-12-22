import { failQueuedCandidateEnrichment } from '@/lib/server/candidate-enrichment';
import { start } from 'workflow/api';
import { createPublicationVerificationHandler } from '@/lib/admin-publication-verification-handler';
import { getAdminSession, getAdminOrigin } from '@/lib/server/admin-auth';
import { prepareVerification } from '@/lib/server/publication-verification';
import { candidateVerificationWorkflow } from '@/workflows/candidate-verification';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 120;
export const POST = createPublicationVerificationHandler({
  session: getAdminSession,
  origin: () => getAdminOrigin() ?? undefined,
  async verify(owner, runId, index) {
    const prepared = await prepareVerification(owner, runId, index, 'operator');
    if (prepared.status === 'queued') {
      try {
        await start(candidateVerificationWorkflow, [
          owner,
          runId,
          index,
          prepared.id,
          prepared.local,
        ]);
      } catch {
        // Only a never-claimed pending job can be failed. A lost receipt may
        // conceal a real worker, which keeps its original fenced lease.
        await failQueuedCandidateEnrichment(owner, prepared.id);
        throw new Error('dispatch_unconfirmed');
      }
    }
    return prepared.status;
  },
});
