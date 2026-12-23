import type { SeedEntity } from '@hzense/content';
import { createEditorialEntityProjector } from './editorial-entity-links.ts';
import { buildPublicEntityDirectory, recentResourceWindowMs } from './public-exploration-core.ts';
import type { createUnifiedSignalReader } from './unified-signal-reader-core.ts';

type Reader = Pick<
  ReturnType<typeof createUnifiedSignalReader>,
  'resourceRevision' | 'resourceRelations'
>;

async function buildIndex(reader: Reader, catalog: readonly SeedEntity[], now: Date) {
  const relations = await reader.resourceRelations({ includeTitles: true });
  const project = createEditorialEntityProjector(relations, catalog);
  const projected = relations.map(project);
  const entities = buildPublicEntityDirectory(projected, catalog, now);
  // A signal enters the rolling window at its event time and leaves just
  // after the inclusive 30-day cutoff, even without any publication changes.
  const start = now.getTime();
  let until = Infinity;
  for (const signal of relations) {
    const event = Date.parse(signal.occurred_at);
    const boundary = event > start ? event : event + recentResourceWindowMs + 1;
    if (boundary > start) until = Math.min(until, boundary);
  }
  return {
    entities,
    relationsById: new Map(projected.map((signal) => [signal.id, signal])),
    byId: new Map(entities.map((entity) => [entity.id, entity])),
    project,
    start,
    until,
  };
}

// One compact public projection per warm process. Never retain a client,
// authorization decision, report, or full Signal. Always check the live
// revision inside the caller's ACL-checked repeatable-read transaction.
export function createResourceIndexCache() {
  let last:
    | {
        revision: string;
        catalog: readonly SeedEntity[];
        index: Awaited<ReturnType<typeof buildIndex>>;
      }
    | undefined;

  return async (reader: Reader, catalog: readonly SeedEntity[], now = new Date()) => {
    const revision = await reader.resourceRevision();
    if (
      last &&
      last.revision === revision &&
      last.catalog === catalog &&
      last.index.start <= now.getTime() &&
      now.getTime() < last.index.until
    )
      return last.index;

    const index = await buildIndex(reader, catalog, now);
    last = { revision, catalog, index };
    return index;
  };
}
