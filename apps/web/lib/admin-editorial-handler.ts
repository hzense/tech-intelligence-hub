import { matchesAdminOrigin, parseCandidateQuery } from './admin-request.ts';
import { importResponse, readImportJSON } from './import-io.ts';

const safeErrors = new Set([
  'invalid_request',
  'not_found',
  'not_configured',
  'material_changed',
  'revision_conflict',
  'request_id_conflict',
  'confirmation_required',
  'chinese_content_required',
  'excluded_person',
  'review_incomplete',
  'topic_reference_invalid',
  'entity_reference_invalid',
  'resource_identity_ambiguous',
  'resource_source_required',
  'resource_details_incomplete',
  'published_draft_forbidden',
  'already_published',
  'not_published',
  'commit_unknown',
  'limit_exceeded',
]);
export function createEditorialHandler(deps: {
  session(): Promise<{ user: { id: string } } | null>;
  origin(): string | undefined;
  read(owner: string, runId: string, candidateIndex: number): Promise<unknown>;
  write(owner: string, request: unknown): Promise<unknown>;
  previewOrganization?(owner: string, request: unknown): Promise<unknown>;
}) {
  return async (request: Request) => {
    try {
      const session = await deps.session();
      if (!session) return importResponse({ error: 'unauthorized' }, 401);
      if (!matchesAdminOrigin(request, deps.origin()))
        return importResponse({ error: 'forbidden' }, 403);
      const url = new URL(request.url);
      if (request.method === 'GET') {
        const query = parseCandidateQuery(url.searchParams);
        if (!query) return importResponse({ error: 'invalid_request' }, 400);
        return importResponse(await deps.read(session.user.id, query.runId, query.candidateIndex));
      }
      if (request.method !== 'POST') return importResponse({ error: 'method_not_allowed' }, 405);
      if (url.search || url.hash) return importResponse({ error: 'invalid_request' }, 400);
      // Resource evidence is bounded by the content contract (36 resources,
      // at most 8 excerpts each). Keep room for maximum-length UTF-8 text.
      const body = await readImportJSON(request, 1048576);
      if (
        body &&
        typeof body === 'object' &&
        'action' in body &&
        body.action === 'preview_organization'
      ) {
        if (!deps.previewOrganization) return importResponse({ error: 'not_configured' }, 503);
        return importResponse(await deps.previewOrganization(session.user.id, body));
      }
      return importResponse(await deps.write(session.user.id, body));
    } catch (error) {
      const raw = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
      const code = safeErrors.has(raw) ? raw : 'unavailable';
      return importResponse(
        { error: code },
        code === 'not_found'
          ? 404
          : code === 'invalid_request'
            ? 400
            : code === 'limit_exceeded'
              ? 413
              : ['unavailable', 'not_configured', 'commit_unknown'].includes(code)
                ? 503
                : 409,
      );
    }
  };
}
