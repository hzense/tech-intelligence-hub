import 'server-only';
import { connection } from 'next/server';
import { withEditorialPublicReader } from './editorial-signals';
import { createUnifiedSignalReader } from '../unified-signal-reader-core';
import type { SignalStreamAnchor } from '../public-list-pagination';
import {
  projectEditorialEntityLinks,
  type EditorialEntityCatalogEntry,
} from '../editorial-entity-links';
import { PublicSignalReaderError, isEditorialSignal } from '../public-signal-reader-core';

async function read<T>(
  operation: (reader: ReturnType<typeof createUnifiedSignalReader>) => Promise<T>,
  snapshot = false,
) {
  try {
    // Readiness and content share one connection and one fresh ACL check. Nothing
    // is retained after this operation, including successful role validation.
    return await withEditorialPublicReader(async (client) => {
      const reader = createUnifiedSignalReader(client);
      if (!snapshot) return operation(reader);
      // All keyset batches in this request see the same public revisions.
      // The pool wrapper discards this connection on any error, rolling it back.
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY', []);
      const result = await operation(reader);
      await client.query('COMMIT', []);
      return result;
    });
  } catch {
    throw new PublicSignalReaderError();
  }
}
export async function readUnifiedSignalsForTask() {
  return read((reader) => reader.list(), true);
}
export async function getUnifiedSignals() {
  await connection();
  return readUnifiedSignalsForTask();
}
export async function getUnifiedSourceDirectorySignals() {
  await connection();
  return read((reader) => reader.sourceDirectory(), true);
}
export async function getUnifiedSignalPage(
  anchor: SignalStreamAnchor | undefined,
  loadCatalog: () => Promise<readonly EditorialEntityCatalogEntry[]>,
) {
  await connection();
  return read(async (reader) => {
    const page = await reader.page(anchor);
    // Legacy name-only revisions resolve against reviewed identities from the same public snapshot.
    const nameOnly = page.entries.filter(
      (entry) => isEditorialSignal(entry) && entry.public_resources === undefined,
    );
    if (nameOnly.length) {
      const names = nameOnly.flatMap((entry) =>
        [...(entry.public_people ?? []), ...(entry.public_organizations ?? [])].map(
          (person) => person.name,
        ),
      );
      const [catalog, identities] = await Promise.all([
        loadCatalog(),
        reader.matchingIdentities(names),
      ]);
      page.entries = projectEditorialEntityLinks(page.entries, [...catalog, ...identities]);
    }
    return page;
  }, true);
}
export async function getUnifiedResourceRelations() {
  await connection();
  return read((reader) => reader.resourceRelations({ includeTitles: true }), true);
}
export async function getUnifiedSignalById(id: string) {
  await connection();
  return read((reader) => reader.byId(id));
}
export async function probeUnifiedSignals() {
  return read((reader) => reader.probe());
}

export async function withUnifiedRadarSnapshot<T>(
  operation: (reader: ReturnType<typeof createUnifiedSignalReader>) => Promise<T>,
) {
  await connection();
  return read(operation, true);
}
