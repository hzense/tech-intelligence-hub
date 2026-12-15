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
import { projectEditorialEntityLinks } from './editorial-entity-links';
import { unifiedSignalEnabled } from './unified-signal-mode';

export async function getPublicSignalPage(anchor?: SignalStreamAnchor) {
  if (unifiedSignalEnabled(process.env)) {
    const { getUnifiedSignalPage } = await import('./server/unified-signals');
    return getUnifiedSignalPage(anchor, getResourceEntries);
  }
  return legacySignalPage(await getSignalEntries(), anchor);
}

export async function getPublicResourceDirectory() {
  const unified = unifiedSignalEnabled(process.env);
  const [catalog, { taxonomy }, current] = await Promise.all([
    getResourceEntries(),
    getSourceRegistryAndTaxonomy(),
    unified
      ? import('./server/unified-signals').then((reader) => reader.getUnifiedResourceRelations())
      : getSignalEntries(),
  ]);
  const relations = unified ? projectEditorialEntityLinks(current, catalog) : current;
  const entities = buildPublicEntityDirectory(relations, catalog, new Date(), {
    includeCooccurrences: false,
  });
  return { entities, taxonomy, live: usesLiveSignalData(process.env) };
}
