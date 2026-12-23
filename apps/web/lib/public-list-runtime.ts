import 'server-only';
import process from 'node:process';
import { buildPublicEntityDirectory } from './public-exploration-core';
import {
  getResourceEntries,
  getSignalEntries,
  getSourceRegistryAndTaxonomy,
  usesLiveSignalData,
} from './seed-runtime';
import { legacySignalPage, type SignalStreamAnchor } from './public-list-pagination';
import { createResourceIndexCache } from './resource-index';
import { unifiedSignalEnabled } from './unified-signal-mode';

export async function getPublicSignalPage(anchor?: SignalStreamAnchor) {
  if (unifiedSignalEnabled(process.env)) {
    const { getUnifiedSignalPage } = await import('./server/unified-signals');
    return getUnifiedSignalPage(anchor, getResourceEntries);
  }
  return legacySignalPage(await getSignalEntries(), anchor);
}

export const getPublicResourceIndex = createResourceIndexCache();
// The deployed Seed registry is static. Scope this stable catalog to the
// unified index so legacy readers continue to resolve their own current data.
let unifiedCatalog: ReturnType<typeof getResourceEntries> | undefined;
export function getUnifiedResourceCatalog() {
  return (unifiedCatalog ??= getResourceEntries());
}

export async function getPublicResourceDirectory() {
  const unified = unifiedSignalEnabled(process.env);
  const [catalog, { taxonomy }] = await Promise.all([
    unified ? getUnifiedResourceCatalog() : getResourceEntries(),
    getSourceRegistryAndTaxonomy(),
  ]);
  const live = usesLiveSignalData(process.env);
  if (unified) {
    const { withUnifiedPublicSnapshot } = await import('./server/unified-signals');
    const { entities } = await withUnifiedPublicSnapshot((reader) =>
      getPublicResourceIndex(reader, catalog),
    );
    return { entities, taxonomy, live };
  }
  const entities = buildPublicEntityDirectory(await getSignalEntries(), catalog, new Date(), {
    includeCooccurrences: false,
  });
  return { entities, taxonomy, live };
}
