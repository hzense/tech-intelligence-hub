import 'server-only';
import { isLocalDevelopment } from '../local-development';
import { readLocalVercelUsage } from '../vercel-usage-local';
import { createPrivateUsageStore } from '../neon-usage-blob';
import {
  validUsageTeam,
  parseVercelUsage,
  staleVercelUsage,
  vercelUsageSize,
  type VercelDashboard,
} from '../vercel-usage';

export function vercelUsageStore() {
  const team = process.env.HZENSE_VERCEL_TEAM_SLUG;
  const token = process.env.HZENSE_NEON_USAGE_BLOB_TOKEN;
  const project = process.env.VERCEL_PROJECT_ID;
  if (
    process.env.HZENSE_LOCAL_DEVELOPMENT === '1' ||
    process.env.VERCEL_ENV !== 'production' ||
    !validUsageTeam(team) ||
    !project ||
    !/^prj_[a-zA-Z0-9]+$/.test(project) ||
    !token ||
    !/^[\x21-\x7e]{1,2048}$/.test(token)
  )
    return null;
  // Keep the original per-project, per-team key across plan changes so a later
  // snapshot replaces the previous one using the same conditional write.
  const store = createPrivateUsageStore(
    `vercel-usage/${project}/${team}/hobby-v1.json`,
    token,
    vercelUsageSize,
    (data) => {
      const sample = parseVercelUsage(data, Date.now());
      if (sample.context !== team) throw new Error('wrong_team');
      return sample;
    },
  );
  return { ...store, team };
}

export async function getVercelUsageDashboard(): Promise<VercelDashboard> {
  try {
    if (isLocalDevelopment()) {
      const snapshot = await readLocalVercelUsage(process.env.HZENSE_LOCAL_STATE_DIR);
      return {
        status: 'local',
        snapshot,
        stale: !!snapshot && staleVercelUsage(snapshot, Date.now()),
      };
    }
    const store = vercelUsageStore();
    if (!store) return { status: 'unconfigured', snapshot: null, stale: false };
    const snapshot = (await store.read())?.history ?? null;
    return {
      status: 'ready',
      snapshot,
      stale: !!snapshot && staleVercelUsage(snapshot, Date.now()),
    };
  } catch {
    return { status: 'unavailable', snapshot: null, stale: false };
  }
}
