'use client';

import { useEffect, useRef, useState } from 'react';
import { layoutMomentum } from '@/lib/radar-momentum';
import type { RadarTopicSummary } from '@/lib/radar-public-view';
import styles from './radar-momentum.module.css';

type Props = {
  topics: RadarTopicSummary[];
  allTopics: RadarTopicSummary[];
  selected: string;
  onSelect: (id: string) => void;
  frame: number;
  trace: boolean;
  threshold: number;
};

const signed = (n: number) => (n > 0 ? `+${n}` : String(n));
const ink = (n: number) => (n > 0 ? 'var(--up)' : n < 0 ? 'var(--down)' : 'var(--muted)');

export function RadarMomentum({
  topics,
  allTopics,
  selected,
  onSelect,
  frame,
  trace,
  threshold,
}: Props) {
  const field = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setWidth(Math.floor(entry.contentRect.width));
    });
    observer.observe(field.current!);
    return () => observer.disconnect();
  }, []);

  const { height, split, zero, xTicks, yTicks, labels, marks } = layoutMomentum(
    topics,
    frame,
    threshold,
    width,
    allTopics,
  );
  const active = labels.find((p) => p.id === selected);
  const trail = trace ? (active?.trail ?? []) : [];
  return (
    <div className={styles.momentum} role="group" aria-label="热点动向象限图">
      <span>事件增减（件）</span>
      <div ref={field} className={styles.field} style={{ minHeight: height }}>
        {width > 0 && (
          <>
            <svg width={width} height={height} aria-hidden="true">
              <rect width={width} height={zero} className={styles.warm} />
              <rect width={width} y={zero} height={height - zero} className={styles.cool} />
              <rect width={split} height={height} fill="var(--surface)" opacity=".45" />
              {xTicks.map((tick) => (
                <g key={tick.value}>
                  <line
                    x1={tick.x}
                    y1={0}
                    x2={tick.x}
                    y2={height}
                    className={tick.value === threshold ? styles.split : styles.grid}
                  />
                  <text x={tick.x} y={height + 17} textAnchor="middle">
                    {tick.value}
                  </text>
                </g>
              ))}
              {yTicks.map((tick) => (
                <g key={tick.value}>
                  <line
                    y1={tick.y}
                    x2={width}
                    y2={tick.y}
                    className={tick.value === 0 ? styles.zero : styles.grid}
                  />
                  <text x={-6} y={tick.y + 4} textAnchor="end">
                    {signed(tick.value)}
                  </text>
                </g>
              ))}
              {split >= 62 && (
                <g className={styles.quadrant}>
                  <text x={8} y={17} fill="var(--up)">
                    低频升温
                  </text>
                  <text x={8} y={height - 8} fill="var(--down)">
                    低频回落
                  </text>
                </g>
              )}
              {width - split >= 62 && (
                <g className={styles.quadrant} textAnchor="end">
                  <text x={width - 8} y={17} fill="var(--up)">
                    高频升温
                  </text>
                  <text x={width - 8} y={height - 8} fill="var(--down)">
                    高频回落
                  </text>
                </g>
              )}
              {trail.length > 1 && (
                <g className={styles.path}>
                  <polyline points={trail.map((p) => `${p.x},${p.y}`).join(' ')} />
                  {trail.slice(0, -1).map((p, i) => (
                    <circle key={i} cx={p.x} cy={p.y} r="3" />
                  ))}
                </g>
              )}
              {labels.map(
                (p) =>
                  p.leader && (
                    <line
                      key={p.id}
                      x1={p.x}
                      y1={p.y}
                      x2={p.leader.x}
                      y2={p.leader.y}
                      stroke={ink(p.change)}
                      opacity={p.id === selected ? 1 : 0.55}
                    />
                  ),
              )}
              {marks.map((p) => (
                <g
                  key={p.ids[0]}
                  fill={ink(p.change)}
                  onClick={() => onSelect(p.ids[(p.ids.indexOf(selected) + 1) % p.ids.length]!)}
                  className={styles.mark}
                >
                  <circle cx={p.x} cy={p.y} r="12" opacity=".11" />
                  <circle
                    cx={p.x}
                    cy={p.y}
                    r={p.ids.length > 1 ? 9 : 6}
                    stroke="var(--surface)"
                    strokeWidth="1.5"
                  />
                  {p.ids.length > 1 && (
                    <text
                      x={p.x}
                      y={p.y + 3.5}
                      fontSize={10}
                      fill="var(--surface)"
                      textAnchor="middle"
                    >
                      {p.ids.length}
                    </text>
                  )}
                </g>
              ))}
              {active && (
                <circle
                  cx={active.x}
                  cy={active.y}
                  r="10"
                  stroke={ink(active.change)}
                  strokeWidth="2"
                  fill="none"
                  pointerEvents="none"
                />
              )}
            </svg>
            <span className={styles.bottom}>累计事件（件） →</span>
            {!labels.length && <span className={styles.empty}>截至此时，暂无相关事件。</span>}
            {labels.map(({ id, name, count, change, box }) => {
              const description = `${name}，累计 ${count} 件，增减 ${signed(change)} 件`;
              return (
                <button
                  key={id}
                  type="button"
                  className={box ? styles.pin : styles.row}
                  data-hotspot-id={id}
                  aria-pressed={id === selected}
                  style={box ?? undefined}
                  title={description}
                  aria-label={description}
                  onClick={() => onSelect(id)}
                >
                  {box ? name : description}
                </button>
              );
            })}
          </>
        )}
      </div>
    </div>
  );
}
