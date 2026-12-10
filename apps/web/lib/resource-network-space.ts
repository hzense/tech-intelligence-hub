import type { ResourceNetworkLayout, ResourceNetworkNode } from './resource-network-layout';

export type SpaceNode = ResourceNetworkNode & {
  index: number;
  z: number;
  radius: number;
};

const goldenAngle = Math.PI * (3 - Math.sqrt(5));
const centers = [
  [-59, 12, 23],
  [74, 28, -30],
  [-71, -64, -23],
  [15, -53, 43],
  [91, -42, 5],
  [-79, 68, -60],
  [8, 71, 22],
  [111, 61, 38],
  [-9, -85, -41],
] as const;

function fraction(id: string) {
  let hash = 2166136261;
  for (const char of id) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return (hash >>> 0) / 4294967296;
}

/** A stable three-dimensional cluster for each primary domain, plus unassigned resources. */
export function buildResourceSpace(layout: ResourceNetworkLayout) {
  const nodes: SpaceNode[] = layout.nodes.map((node, index) => ({
    ...node,
    index,
    z: 0,
    radius:
      node.kind === 'domain'
        ? 2.45 + Math.min(1.05, Math.log2(node.signalCount + 1) * 0.14)
        : 0.93 + Math.min(1.2, Math.log2(node.signalCount + 1) * 0.27),
  }));
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const neighbors = nodes.map(() => new Set<number>());
  const edges = layout.edges.map((edge) => {
    const a = byId.get(edge.source)!;
    const b = byId.get(edge.target)!;
    neighbors[a.index]!.add(b.index);
    neighbors[b.index]!.add(a.index);
    return { ...edge, a, b };
  });

  const ranked = [...nodes].sort(
    (a, b) =>
      Number(b.kind === 'domain') - Number(a.kind === 'domain') ||
      b.signalCount - a.signalCount ||
      a.id.localeCompare(b.id),
  );
  const domains = ranked.filter((node) => node.kind === 'domain');
  const groups = new Map<string, SpaceNode[]>(domains.map((node) => [node.id, []]));
  groups.set('', []);
  for (const node of ranked) {
    if (node.kind !== 'domain') groups.get(node.primaryDomainId ?? '')!.push(node);
  }
  let index = 0;
  for (const [id, members] of groups) {
    const [x, y, z] = centers[index] ?? [
      Math.cos(index * goldenAngle) * 117,
      Math.sin(index * goldenAngle) * 76,
      35 * Math.cos(index),
    ];
    const domain = byId.get(id);
    if (domain) Object.assign(domain, { x, y, z });
    const radius = 13 + 10 * Math.cbrt(members.length);
    members.forEach((node, j) => {
      const h = 2 * fraction(node.id + '/latitude') - 1;
      const longitude = j * goldenAngle + 0.35 * fraction(node.id);
      const distance = radius * (0.29 + 0.7 * Math.sqrt((j + 0.6) / members.length));
      const plane = distance * Math.sqrt(1 - h * h);
      node.x = x + plane * Math.cos(longitude);
      node.y = y + h * distance * 0.85;
      node.z = z + plane * Math.sin(longitude) * 0.93;
    });
    index++;
  }
  return { nodes, byId, edges, ranked, neighbors };
}
