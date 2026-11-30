import type { Metadata } from 'next';
import { SiteShell } from '@/components/site-shell';
import { SignalRadar } from '@/components/signal-radar';
import { getPublicRadarModel } from '@/lib/server/public-radar';
import { defaultRadarRange } from '@/lib/radar-public-view';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = {
  title: '技术热点词云',
  description: '通过交互词云查看技术热点、热度趋势，以及热点相关的组织、人物和公开信号。',
  alternates: { canonical: '/' },
};

export default async function Home() {
  const model = await getPublicRadarModel(new Date(), defaultRadarRange);
  return (
    <SiteShell showFooter={false}>
      <SignalRadar model={model} />
    </SiteShell>
  );
}
