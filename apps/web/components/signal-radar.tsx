import type { RadarExplorerData } from '@/lib/radar-window';
import { radarSummary } from '@/lib/radar-public-view';
import { SignalRadarExplorer } from './signal-radar-explorer';

/** Only counts and display labels cross the initial client boundary. */
export function SignalRadar({ model }: { model: RadarExplorerData }) {
  return <SignalRadarExplorer initial={radarSummary(model)} />;
}
