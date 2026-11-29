import type { SeedSource } from '@hzense/content';
import type { SignalEntry } from './public-signal-reader-core.ts';
import { discoveryUrl } from './source-discovery-core.ts';

export interface DiscoverySourceHint {
  name: string;
  hosts: string[];
}

type RegisteredSource = Pick<SeedSource, 'id' | 'name' | 'type' | 'active' | 'allowed_hosts'>;
type CitedSignal = Pick<SignalEntry, 'topics' | 'public_sources' | 'source_id' | 'source_url'>;
type Topic = { id: string; parentId: string | null };

const maxHints = 12;
const maxHintBytes = 1536;

function topicAncestors(taxonomy: readonly Topic[]) {
  const parents = new Map(taxonomy.map((topic) => [topic.id, topic.parentId]));
  return new Map(
    taxonomy.map(({ id }) => {
      const chain = new Set<string>();
      let current: string | null = id;
      while (current && !chain.has(current)) {
        chain.add(current);
        current = parents.get(current) ?? null;
      }
      return [id, chain];
    }),
  );
}

/** Attribute a citation only to its registered host or a descendant. Shared distribution
 * hosts require the public source ID to distinguish the actual registered publisher. */
function citedPublisher(
  url: string,
  id: string,
  owners: Map<string, string[]>,
): string | undefined {
  if (!URL.canParse(url)) return;
  const parsed = new URL(url);
  if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) return;
  const labels = parsed.hostname.toLowerCase().replace(/\.$/, '').split('.');
  for (let i = 0; i < labels.length - 1; i++) {
    const registered = owners.get(labels.slice(i).join('.'));
    if (registered) {
      if (registered.length === 1) return registered[0];
      return registered.includes(id) ? id : undefined;
    }
  }
}

export function selectDiscoverySourceHints(
  sources: readonly RegisteredSource[],
  topics: readonly { id: string }[],
  taxonomy: readonly Topic[],
  keywords: readonly string[],
  now: Date | string,
  signals: readonly CitedSignal[],
): DiscoverySourceHint[] {
  const selectedTopics = [...new Set(topics.map(({ id }) => id))];
  if (!selectedTopics.length) return [];
  const ancestors = topicAncestors(taxonomy);
  const scopes = new Map(
    taxonomy.map(({ id }) => [
      id,
      selectedTopics.filter(
        (selected) => ancestors.get(id)?.has(selected) || ancestors.get(selected)?.has(id),
      ),
    ]),
  );
  const owners = new Map<string, string[]>();
  const eligible = sources
    .flatMap((source) => {
      const hosts = [...new Set(source.allowed_hosts.map((host) => host.toLowerCase()))].filter(
        (host) => {
          const url = discoveryUrl(`https://${host}/`);
          return url !== null && new URL(url).hostname === host;
        },
      );
      for (const host of hosts) {
        const ids = owners.get(host) ?? [];
        ids.push(source.id);
        owners.set(host, ids);
      }
      return source.active && hosts.length ? [{ ...source, hosts, scope: new Set<string>() }] : [];
    })
    .sort((a, b) => a.id.localeCompare(b.id));

  const byId = new Map(eligible.map((source) => [source.id, source]));
  const cited = new Set<string>();
  for (const signal of signals) {
    const matchedTopics = signal.topics.flatMap((id) => scopes.get(id) ?? []);
    const citations = signal.public_sources ?? [{ id: signal.source_id, url: signal.source_url }];
    for (const { url, id } of citations) {
      const publisher = citedPublisher(url, id, owners);
      const source = publisher && byId.get(publisher);
      if (!source) continue;
      cited.add(source.id);
      for (const topic of matchedTopics) source.scope.add(topic);
    }
  }

  // Rotate within each pool, so an installation's first registry entries never monopolise a topic.
  const day = Math.floor(new Date(now).getTime() / 86400000);
  function rotate<T>(pool: T[]) {
    if (!pool.length) return pool;
    const start = ((day % pool.length) + pool.length) % pool.length;
    return [...pool.slice(start), ...pool.slice(0, start)];
  }
  // Match whole Latin words even in mixed Chinese/English phrases: "AI" must not match "Akamai".
  const words = (text: string) =>
    ` ${text
      .replace(/[a-z0-9]+/g, ' $& ')
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim()} `;
  const terms = keywords.map((term) => term.trim().toLowerCase()).filter(Boolean);
  const named = eligible.filter((source) => {
    const name = words(source.name.toLowerCase());
    return terms.some((term) => {
      const phrase = words(term);
      return source.hosts.includes(term) || name.includes(phrase) || phrase.includes(name);
    });
  });
  const byTopic = selectedTopics.map((id) =>
    rotate(eligible.filter((source) => source.scope.has(id))),
  );
  const fullScope = taxonomy
    .filter((topic) => !topic.parentId)
    .every(({ id }) => selectedTopics.includes(id));
  const unclassified = rotate(
    eligible.filter(
      (source) =>
        !cited.has(source.id) &&
        (fullScope || source.type === 'paper' || source.type === 'news_media'),
    ),
  );

  // A full-scope run reserves a rotating discovery slot for a newly registered outlet.
  // Narrow runs use general-purpose outlets only if no registered source has matching evidence.
  const candidates = [...rotate(named)];
  const includeUnclassified = fullScope || byTopic.every((pool) => !pool.length);
  if (includeUnclassified) candidates.push(...unclassified.slice(0, 1));
  for (let i = 0; byTopic.some((pool) => i < pool.length); i++) {
    for (const pool of byTopic) {
      const source = pool[i];
      if (source) candidates.push(source);
    }
  }
  if (includeUnclassified) candidates.push(...unclassified);

  const hints: DiscoverySourceHint[] = [];
  const seen = new Set<string>();
  let bytes = 2;
  for (const source of candidates) {
    if (seen.has(source.id)) continue;
    seen.add(source.id);
    const hint = { name: source.name, hosts: source.hosts.slice(0, 3) };
    const size = Buffer.byteLength(JSON.stringify(hint), 'utf8') + (hints.length ? 1 : 0);
    if (bytes + size > maxHintBytes) continue;
    hints.push(hint);
    bytes += size;
    if (hints.length === maxHints) break;
  }
  return hints;
}
