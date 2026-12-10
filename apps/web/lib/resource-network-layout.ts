import type { ResourceGraph, ResourceGraphSignal } from './resource-graph.ts';

export interface ResourceNetworkNode {
  id: string;
  name: string;
  kind: 'person' | 'organization' | 'domain';
  x: number;
  y: number;
  r: number;
  signalCount: number;
  primaryDomainId?: string;
}

export interface ResourceNetworkEdge {
  source: string;
  target: string;
  count: number;
  registered: boolean;
}

export interface ResourceNetworkLayout {
  nodes: ResourceNetworkNode[];
  edges: ResourceNetworkEdge[];
  width: number;
  height: number;
}

const compareId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const goldenAngle = Math.PI * (3 - Math.sqrt(5));
const clusterGap = 40;
const padding = 44;
const orbitRadius = (i: number) => (i === 0 ? 0 : 7 + 34 * Math.sqrt(i));

function makeNode(
  entry: { id: string; name: string; signalCount: number },
  kind: ResourceNetworkNode['kind'],
): ResourceNetworkNode {
  const domain = kind === 'domain';
  return {
    id: `${domain ? 'domain' : 'resource'}-${entry.id}`,
    name: entry.name,
    signalCount: entry.signalCount,
    kind,
    x: 0,
    y: 0,
    r: (domain ? 11 : 5) + Math.min(6, Math.log2(entry.signalCount + 1)),
  };
}

function collectEdges(
  graph: ResourceGraph,
  resources: Map<string, ResourceNetworkNode>,
  domains: Map<string, ResourceNetworkNode>,
) {
  const edges: ResourceNetworkEdge[] = [];
  const outgoing = new Map<string, Map<string, ResourceNetworkEdge>>();
  const primary = new Map<string, ResourceNetworkEdge>();
  function edgeBetween(source: string, target: string) {
    if (source > target) [source, target] = [target, source];
    let neighbors = outgoing.get(source);
    if (!neighbors) {
      neighbors = new Map();
      outgoing.set(source, neighbors);
    }
    let edge = neighbors.get(target);
    if (!edge) {
      edge = { source, target, count: 0, registered: false };
      edges.push(edge);
      neighbors.set(target, edge);
    }
    return edge;
  }

  // One line per pair. Its orientation follows a unilateral record, or ID order
  // for reciprocal records. All their original directions remain in graph.relations.
  for (const relation of graph.relations) {
    const source = resources.get(relation.source);
    const target = resources.get(relation.target);
    if (!source || !target || source === target) continue;
    const edge = edgeBetween(source.id, target.id);
    if (!edge.registered || source.id < target.id) {
      edge.source = source.id;
      edge.target = target.id;
    }
    edge.registered = true;
  }

  const signals = new Map<string, ResourceGraphSignal[]>();
  for (const signal of graph.signals) {
    const rows = signals.get(signal.id);
    if (rows) rows.push(signal);
    else signals.set(signal.id, [signal]);
  }
  for (const rows of signals.values()) {
    const participants = new Set<string>();
    const topics = new Set<string>();
    for (const row of rows) {
      for (const id of row.resourceIds) {
        const node = resources.get(id);
        if (node) participants.add(node.id);
      }
      for (const id of row.domainIds) {
        const node = domains.get(id);
        if (node) topics.add(node.id);
      }
    }
    const ids = [...participants];
    for (const [i, source] of ids.entries()) {
      for (const domain of topics) {
        const edge = edgeBetween(domain, source);
        edge.count++;
        const best = primary.get(source);
        if (!best || edge.count > best.count || (edge.count === best.count && domain < best.source))
          primary.set(source, edge);
      }
      for (let j = i + 1; j < ids.length; j++) {
        edgeBetween(source, ids[j]!).count++;
      }
    }
  }
  edges.sort((a, b) => compareId(a.source, b.source) || compareId(a.target, b.target));
  return { primary, edges };
}

/** Pack largest clusters first, filling gaps beside each one with smaller clusters. */
function placeClusters(groups: ResourceNetworkNode[][]) {
  const clusters = groups
    .sort((a, b) => b.length - a.length || compareId(a[0]!.id, b[0]!.id))
    .map((members) => {
      const radius = orbitRadius(members.length - 1);
      return { members, width: radius * 2.3 + 40, height: radius * 2 + 40, x: 0, y: 0 };
    });
  const area = clusters.reduce(
    (sum, c) => sum + (c.width + clusterGap) * (c.height + clusterGap),
    0,
  );
  const targetWidth = Math.ceil(
    Math.max(
      Math.sqrt(area * 1.65),
      (clusters[0]?.width ?? 0) + clusterGap + (clusters[1]?.width ?? 0),
    ),
  );
  const space = [{ x: 0, y: 0, width: targetWidth, height: Infinity }];
  let contentWidth = 0;
  let contentHeight = 0;
  for (const cluster of clusters) {
    // The full-width strip below the last row always fits. Prefer the highest
    // suitable rectangle so small domains also occupy space beside larger ones.
    let best = -1;
    for (const [i, rect] of space.entries()) {
      if (rect.width < cluster.width || rect.height < cluster.height) continue;
      const previous = space[best];
      if (!previous || rect.y < previous.y || (rect.y === previous.y && rect.x < previous.x))
        best = i;
    }
    const rect = space.splice(best, 1)[0]!;
    cluster.x = rect.x;
    cluster.y = rect.y;
    const right = rect.x + cluster.width;
    const bottom = rect.y + cluster.height;
    const spareWidth = rect.width - cluster.width - clusterGap;
    const spareHeight = rect.height - cluster.height - clusterGap;
    if (spareWidth > 0) {
      space.push({ x: right + clusterGap, y: rect.y, width: spareWidth, height: cluster.height });
    }
    if (spareHeight > 0) {
      space.push({ x: rect.x, y: bottom + clusterGap, width: rect.width, height: spareHeight });
    }
    contentWidth = Math.max(contentWidth, right);
    contentHeight = Math.max(contentHeight, bottom);
  }

  const width = Math.max(360, Math.ceil(contentWidth + padding * 2));
  const height = Math.max(220, Math.ceil(contentHeight + padding * 2));
  const nodes: ResourceNetworkNode[] = [];
  for (const [index, cluster] of clusters.entries()) {
    const cx = (width - contentWidth + cluster.width) / 2 + cluster.x;
    const cy = (height - contentHeight + cluster.height) / 2 + cluster.y;
    for (const [i, node] of cluster.members.entries()) {
      const radius = orbitRadius(i);
      const angle = (index + i) * goldenAngle;
      node.x = Math.round((cx + 1.15 * radius * Math.cos(angle)) * 10) / 10;
      node.y = Math.round((cy + radius * Math.sin(angle)) * 10) / 10;
      nodes.push(node);
    }
  }
  return { nodes, width, height };
}

export function buildResourceNetworkLayout(graph: ResourceGraph): ResourceNetworkLayout {
  const domains = new Map(graph.domains.map((d) => [d.id, makeNode(d, 'domain')]));
  const resources = new Map(
    graph.resources.map((r) => [
      r.id,
      makeNode(r, r.type === 'person' ? 'person' : 'organization'),
    ]),
  );
  const { primary, edges } = collectEdges(graph, resources, domains);
  const groups = new Map([...domains.values()].map((domain) => [domain.id, [domain]]));
  const unassigned: ResourceNetworkNode[] = [];
  const ranked = [...resources.values()].sort(
    (a, b) => b.signalCount - a.signalCount || compareId(a.id, b.id),
  );
  for (const resource of ranked) {
    const domain = primary.get(resource.id)?.source;
    if (domain !== undefined) resource.primaryDomainId = domain;
    const group = domain === undefined ? unassigned : groups.get(domain)!;
    group.push(resource);
  }
  const clusters = [...groups.values()];
  if (unassigned.length) clusters.push(unassigned);
  return { ...placeClusters(clusters), edges };
}
