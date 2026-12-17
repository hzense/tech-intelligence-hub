import type { Metadata } from 'next';
import { SiteShell } from '@/components/site-shell';
import { SignalRadar } from '@/components/signal-radar';
import { getPublicRadarModel } from '@/lib/server/public-radar';
import { defaultRadarRange } from '@/lib/radar-public-view';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = {
  title: '技术雷达',
  description: '用热度地图、趋势象限和关联弦图观察技术热点，追踪相关组织、人物与公开信号。',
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
