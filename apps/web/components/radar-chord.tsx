'use client';

import { useId, type CSSProperties } from 'react';
import { chordArc, chordPoint, layoutRadarChord } from '@/lib/radar-chord';
import type { RadarPair, RadarTopicSummary } from '@/lib/radar-public-view';
import styles from './radar-chord.module.css';

const colors = [
  '#338ff1',
  '#9d71e2',
  '#de8a19',
  '#16aeaa',
  '#d8648e',
  '#4881d9',
  '#0cb694',
  '#e88d56',
  '#8279ed',
  '#349cbe',
  '#d35468',
  '#8ca934',
];
const tint = (i: number) => colors[i % colors.length]!;

export function RadarChord({
  topics,
  links,
  selected,
  focused,
  onSelect,
  onPair,
}: {
  topics: readonly RadarTopicSummary[];
  links: readonly RadarPair[];
  selected: string;
  focused: boolean;
  onSelect: (id: string) => void;
  onPair: (a: string, b: string) => void;
}) {
  const prefix = useId();
  const { groups, ribbons } = layoutRadarChord(topics, links);
  const touches = ({ pair }: (typeof ribbons)[number]) =>
    pair.a === selected || pair.b === selected;
  const visible = focused
    ? ribbons.filter(touches)
    : ribbons.sort((a, b) => Number(touches(a)) - Number(touches(b)));
  return (
    <div className={styles.chart} role="group" aria-label="方向关联弦图">
      <div className={styles.orbit} data-dense={groups.length > 8}>
        {groups.map(({ topic, index, angle }) => (
          <button
            type="button"
            key={topic.id}
            className={styles.label}
            data-hotspot-id={topic.id}
            aria-pressed={selected === topic.id}
            title={topic.name}
            onClick={() => onSelect(topic.id)}
            style={
              {
                '--x': Math.cos(angle),
                '--y': Math.sin(angle),
                '--tint': tint(index),
              } as CSSProperties
            }
          >
            <strong>{topic.name}</strong>
            <span>{topic.recentCount} 件</span>
          </button>
        ))}
        <svg
          className={styles.wheel}
          viewBox="-218 -218 436 436"
          role="group"
          aria-label="共同事件"
        >
          {groups.map(({ topic, index, arc, sector }) => (
            <g
              key={topic.id}
              aria-hidden="true"
              fill="none"
              stroke={tint(index)}
              onClick={() => onSelect(topic.id)}
              className={styles.rim}
            >
              <path d={chordArc(sector, 199)} strokeWidth={10} strokeOpacity={0.14} />
              <path d={chordArc(sector, 210)} strokeWidth={selected === topic.id ? 4 : 1.75} />
              {arc.end > arc.start && <path d={chordArc(arc, 199)} strokeWidth={10} />}
              <path d={chordArc(sector, 204)} stroke="transparent" strokeWidth={26} />
            </g>
          ))}
          {visible.map((band) => {
            const { left, right, path, pair } = band;
            const id = `${prefix}-${left.index}-${right.index}`;
            const title = `${left.topic.name} × ${right.topic.name} · ${pair.count} 个共同事件`;
            const from = chordPoint(left.angle, 190);
            const to = chordPoint(right.angle, 190);
            return (
              <g key={id}>
                <defs>
                  <linearGradient
                    id={id}
                    gradientUnits="userSpaceOnUse"
                    x1={from.x}
                    x2={to.x}
                    y1={from.y}
                    y2={to.y}
                  >
                    <stop stopColor={tint(left.index)} />
                    <stop offset="1" stopColor={tint(right.index)} />
                  </linearGradient>
                </defs>
                <path
                  className={styles.ribbon}
                  data-radar-pair={`${pair.a}:${pair.b}`}
                  d={path}
                  fill={`url(#${id})`}
                  stroke={`url(#${id})`}
                  strokeWidth={0.6}
                  opacity={touches(band) ? 0.91 : 0.44}
                  role="button"
                  tabIndex={0}
                  aria-haspopup="dialog"
                  aria-label={title}
                  onClick={() => onPair(pair.a, pair.b)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      if (!event.repeat) onPair(pair.a, pair.b);
                    }
                  }}
                >
                  <title>{title}</title>
                </path>
              </g>
            );
          })}
        </svg>
        {!visible.length && (
          <p role="status" className={styles.empty}>
            {focused ? '所选方向与图中其他方向暂无共同事件' : '图中方向暂无共同事件'}
          </p>
        )}
      </div>
    </div>
  );
}
