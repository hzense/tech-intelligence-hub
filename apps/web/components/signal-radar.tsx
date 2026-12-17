import type { RadarExplorerData } from '@/lib/radar-window';
import { radarSummary } from '@/lib/radar-public-view';
import { SignalRadarExplorer } from './signal-radar-explorer';

/** Only counts and display labels cross the initial client boundary. */
export function SignalRadar({ model }: { model: RadarExplorerData }) {
  // Sparse local archives may have aged out of the default window. Widen only
  // on initial load, keeping user-selected windows (including empty ones) exact.
  const asOf = Date.parse(model.asOf);
  const days =
    model.totalCount === 0
      ? 30
      : [30, 90, 180, 365].find((n) =>
          model.signalIndex.some(
            (s) =>
              Date.parse(s.occurredAt) >= asOf - n * 86_400_000 && Date.parse(s.occurredAt) < asOf,
          ),
        );
  const initialRange = days ? { kind: 'days' as const, days } : { kind: 'all' as const };
  return (
    <SignalRadarExplorer initial={radarSummary(model, initialRange)} initialRange={initialRange} />
  );
}
