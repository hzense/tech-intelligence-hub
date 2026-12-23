import assert from 'node:assert/strict';
import test from 'node:test';
import { createResourceIndexCache } from '../lib/resource-index.ts';

const event = Date.parse('2026-11-01T12:00:00Z');
const signal = {
  id: 'release',
  occurred_at: new Date(event).toISOString(),
  captured_at: new Date(event).toISOString(),
  entities: [],
  topics: [],
  publication_basis: 'manual_confirmation',
  public_people: [{ id: 'person-0', name: 'Researcher A' }],
};
const person = {
  type: 'person',
  status: 'active',
  id: 'author',
  name: '作者',
  aliases: ['Researcher A'],
};

test('resource counts change at event time and just after the inclusive 30-day window', async () => {
  const load = createResourceIndexCache();
  const catalog = [person];
  let checks = 0;
  let reads = 0;
  const reader = {
    async resourceRevision() {
      checks++;
      return 'v1';
    },
    async resourceRelations() {
      reads++;
      return [signal];
    },
  };
  const at = async (ms) =>
    (await load(reader, catalog, new Date(ms))).byId.get(person.id).recentCount;
  const end = event + 30 * 86400000;
  assert.equal(await at(event - 1), 0);
  assert.equal(await at(event), 1);
  assert.equal(await at(end), 1);
  assert.equal(await at(end + 1), 0);
  assert.equal(reads, 3);
  assert.equal(await at(event), 1, 'a backward clock change must not reuse a later index');
  assert.equal(checks, 5);
});

test('same-count revisions invalidate identity matches, including withdrawn and ambiguous names', async () => {
  const load = createResourceIndexCache();
  const catalog = [];
  let identity = 'author';
  const reader = {
    async resourceRevision() {
      return identity;
    },
    async resourceRelations() {
      return [
        signal,
        {
          ...signal,
          id: 'reviewed',
          public_people: [],
          public_resources: [
            { type: 'person', id: identity, name: 'Researcher A', source_urls: [] },
          ],
        },
      ];
    },
  };
  const first = await load(reader, catalog);
  assert.deepEqual(first.project(signal).entities, ['author']);
  identity = 'second-author';
  const changed = await load(reader, catalog);
  assert.equal(changed.byId.has('author'), false);
  assert.deepEqual(changed.project(signal).entities, ['second-author']);
  const ambiguous = await load(reader, [person]);
  assert.deepEqual(ambiguous.project(signal).entities, []);
  reader.resourceRevision = async () => {
    throw new Error('unavailable');
  };
  await assert.rejects(load(reader, catalog), /unavailable/);
});
