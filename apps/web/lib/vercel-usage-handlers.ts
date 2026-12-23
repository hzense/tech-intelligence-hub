import { importResponse, readImportJSON } from './import-io.ts';
import { hasUsageAuthorization } from './neon-usage-handlers.ts';
import type { PrivateUsageStore } from './neon-usage-blob.ts';
import { parseVercelUsage, vercelUsageSize, type VercelUsage } from './vercel-usage.ts';

type Access =
  | { authenticate: () => Promise<unknown>; origin: () => string | null }
  | { secret: () => string | undefined };

export function createVercelUsageHandler(
  access: Access,
  storage: () => (PrivateUsageStore<VercelUsage> & { team: string }) | null,
) {
  return async (request: Request) => {
    if (request.method !== 'POST') return importResponse({ error: 'method_not_allowed' }, 405);
    if ('authenticate' in access) {
      if (!(await access.authenticate())) return importResponse({ error: 'unauthorized' }, 401);
      const origin = access.origin();
      if (
        !origin ||
        request.headers.get('origin') !== origin ||
        request.headers.get('sec-fetch-site') === 'cross-site'
      )
        return importResponse({ error: 'forbidden' }, 403);
    } else if (!hasUsageAuthorization(request, access.secret())) {
      return importResponse({ error: 'unauthorized' }, 401);
    }
    const url = new URL(request.url);
    if (url.search || url.hash) return importResponse({ error: 'invalid_request' }, 400);
    let sample: VercelUsage;
    try {
      sample = parseVercelUsage(await readImportJSON(request, vercelUsageSize), Date.now());
    } catch {
      return importResponse({ error: 'invalid_metrics' }, 400);
    }
    try {
      const store = storage();
      if (!store) return importResponse({ error: 'not_configured' }, 503);
      if (sample.context !== store.team) return importResponse({ error: 'wrong_team' }, 409);
      const current = await store.read();
      if (
        current &&
        (current.history.context !== sample.context ||
          current.history.period.to >= sample.period.to)
      )
        return importResponse({ error: 'stale_or_wrong_team' }, 409);
      if (!(await store.compareAndSwap(sample, current?.version ?? null)))
        return importResponse({ error: 'storage_conflict' }, 409);
      return importResponse({ status: 'saved' });
    } catch {
      return importResponse({ error: 'storage_unavailable' }, 503);
    }
  };
}
