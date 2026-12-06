import { fileURLToPath, URL } from 'node:url';
import { loadSeedCatalog } from '../../../content/src/seed.ts';
import { projectLegacySignalEntries } from '../../../../apps/web/lib/legacy-signal-projection.ts';
import { buildLegacySignalArchivePlan } from '../../src/legacy-signal-archive.mjs';

export async function archiveFixture() {
  const catalog = await loadSeedCatalog(
    fileURLToPath(new URL('../../../../data/seed/', import.meta.url)),
    fileURLToPath(new URL('../../../../data/taxonomy/taxonomy.yaml', import.meta.url)),
  );
  const projections = projectLegacySignalEntries(catalog);
  return { catalog, projections, plan: buildLegacySignalArchivePlan(catalog, projections) };
}
