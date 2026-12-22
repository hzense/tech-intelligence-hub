import { matchesAdminOrigin, isLowercaseUuid } from './admin-request.ts';
import { importResponse, readImportJSON } from './import-io.ts';

/** Explicit one-candidate authorization, distinct from the free batch endpoint. */
export function createPublicationVerificationHandler(deps: {
  session(): Promise<{ user: { id: string } } | null>;
  origin(): string | undefined;
  verify(owner: string, runId: string, index: number): Promise<string>;
}) {
  return async (request: Request) => {
    try {
      const session = await deps.session();
      if (!session) return importResponse({ error: 'unauthorized' }, 401);
      if (request.method !== 'POST') return importResponse({ error: 'method_not_allowed' }, 405);
      if (!matchesAdminOrigin(request, deps.origin()))
        return importResponse({ error: 'forbidden' }, 403);
      const url = new URL(request.url);
      const body = await readImportJSON(request, 1024).catch(() => null);
      if (
        url.search ||
        url.hash ||
        !body ||
        typeof body !== 'object' ||
        Object.keys(body).sort().join(',') !== 'candidateIndex,consent,runId' ||
        !('consent' in body) ||
        body.consent !== true ||
        !('runId' in body) ||
        !isLowercaseUuid(body.runId) ||
        !('candidateIndex' in body) ||
        typeof body.candidateIndex !== 'number' ||
        !Number.isInteger(body.candidateIndex) ||
        body.candidateIndex < 0 ||
        body.candidateIndex > 4
      )
        return importResponse({ error: 'invalid_request' }, 400);
      const status = await deps.verify(session.user.id, body.runId, body.candidateIndex);
      return importResponse({ status }, status === 'queued' ? 202 : 200);
    } catch {
      return importResponse({ error: 'unconfirmed' }, 503);
    }
  };
}
