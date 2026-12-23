import 'server-only';
import { cache } from 'react';
import type { SignalEntry } from './public-signal-reader-core';
import { getResourceEntries, getSignalEntries, getSourceRegistryAndTaxonomy } from './seed-runtime';
import { buildPublicEntityDirectory } from './public-exploration-core';

// This facade preserves the configured public authority, including editorial
// publication and withdrawal checks. It never reads private candidate tables.
export const getPublicExploration = cache(async function getPublicExploration(
  currentSignals?: SignalEntry[],
) {
  const [signals, seedEntities, { taxonomy }] = await Promise.all([
    currentSignals ?? getSignalEntries(),
    getResourceEntries(),
    getSourceRegistryAndTaxonomy(),
  ]);
  return {
    signals,
    seedEntities,
    taxonomy,
    entities: buildPublicEntityDirectory(signals, seedEntities),
  };
});
