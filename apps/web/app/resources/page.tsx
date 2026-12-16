import type { Metadata } from 'next';
import { ResourceNetwork } from '@/components/resource-network';
import { SiteShell } from '@/components/site-shell';
import { buildResourceGraph } from '@/lib/build-resource-graph';
import { getPublicResourceDirectory } from '@/lib/public-list-runtime';
import { getSeedRelations } from '@/lib/seed-runtime';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = {
  title: '科技星图',
  description: '探索人物、组织和技术领域的关系，查阅登记资料与关联信号。',
  alternates: { canonical: '/resources' },
};

export default async function ResourcesPage() {
  const [directory, relations] = await Promise.all([
    getPublicResourceDirectory(),
    getSeedRelations(),
  ]);
  const graph = buildResourceGraph(directory.entities, directory.taxonomy.topics, relations);
  return (
    <SiteShell>
      <ResourceNetwork graph={graph} live={directory.live} />
    </SiteShell>
  );
}
