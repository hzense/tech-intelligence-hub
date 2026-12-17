'use client';

import { useEffect, useRef, useState, type CSSProperties } from 'react';
import type { RadarTopicSummary } from '@/lib/radar-public-view';
import { layoutRadarTreemap } from '@/lib/radar-treemap';
import { displayTrend } from '@/lib/radar-trend';
import styles from './radar-treemap.module.css';

function Sparkline({ counts }: { counts: number[] }) {
  const max = Math.max(1, ...counts);
  const points = counts.map((count, i) => `${i * 40},${51 - (count / max) * 44}`).join(' ');
  return (
    <svg viewBox="0 0 280 60" aria-hidden="true" preserveAspectRatio="none">
      <polygon points={`0,60 ${points} 280,60`} fill="currentColor" opacity=".11" />
      <polyline
        points={points}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinejoin="round"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}

export function RadarTreemap({
  topics,
  selected,
  onSelect,
  weekly,
  rangeLabel = '所选时段',
}: {
  topics: RadarTopicSummary[];
  selected: string;
  onSelect: (id: string) => void;
  weekly: boolean;
  rangeLabel?: string;
}) {
  const container = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      if (entry?.contentRect.width) setWidth(Math.floor(entry.contentRect.width));
    });
    observer.observe(container.current!);
    return () => observer.disconnect();
  }, []);

  const chartWidth = width || 720;
  const height = 480;
  const { tiles, compact } = layoutRadarTreemap(topics, chartWidth, height);
  const maxCount = Math.max(1, ...topics.map((topic) => topic.recentCount));
  const maxDelta = Math.max(
    1,
    ...topics.map((topic) => Math.abs(displayTrend(topic, weekly).delta ?? 0)),
  );

  function button(topic: RadarTopicSummary, position?: CSSProperties) {
    const { id, name, recentCount } = topic;
    const longName = [...name].length > 10;
    const { state, delta, label } = displayTrend(topic, weekly);
    const intensity = Math.abs(delta ?? 0) / maxDelta;
    const heat = recentCount / maxCount;
    const difference =
      delta === null ? '' : delta === 0 ? '±0' : delta > 0 ? `+${delta}` : `−${-delta}`;
    const description = `${name}，${rangeLabel} ${recentCount} 个事件，${weekly ? '周变化' : ''}${label}${delta ? ' ' + difference : ''}`;
    return (
      <button
        type="button"
        className={styles.item}
        key={id}
        style={position}
        data-hotspot-id={id}
        data-long={longName}
        data-trend={state}
        data-intensity={intensity > 0.75 ? 'high' : intensity > 0.28 ? 'medium' : 'low'}
        data-heat={
          state === 'unavailable'
            ? heat <= 0.25
              ? 'low'
              : heat <= 0.5
                ? 'medium'
                : heat <= 0.75
                  ? 'high'
                  : 'peak'
            : undefined
        }
        aria-label={description}
        aria-haspopup="dialog"
        title={description}
        aria-pressed={selected === id}
        onClick={() => onSelect(id)}
      >
        <span className={styles.inner}>
          <strong>{name}</strong>
          <span className={styles.values}>
            <b>{recentCount}</b>
            {difference && <span>{difference}</span>}
          </span>
          {position && !longName && <Sparkline counts={topic.counts} />}
        </span>
      </button>
    );
  }
  return (
    <div ref={container} role="group" aria-label="技术热度地图" data-layout-ready={width > 0}>
      {tiles.length > 0 && (
        <div className={styles.map} style={{ height }}>
          {tiles.map(({ topic, x, y, width: tileWidth, height: tileHeight }) =>
            button(topic, {
              left: `calc(${(x / chartWidth) * 100}% + 2px)`,
              top: y + 2,
              width: `calc(${(tileWidth / chartWidth) * 100}% - 4px)`,
              height: tileHeight - 4,
            }),
          )}
        </div>
      )}
      {compact.length > 0 && (
        <div className={styles.compact}>{compact.map((topic) => button(topic))}</div>
      )}
    </div>
  );
}
