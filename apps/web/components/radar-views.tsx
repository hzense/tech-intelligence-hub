'use client';

import { useEffect, useState } from 'react';
import { displayTrend, radarReplay, radarTrend } from '@/lib/radar-trend';
import type { RadarTopicSummary, RadarSummary } from '@/lib/radar-public-view';
import type { RadarSelection } from '@/lib/radar-request';
import { RadarTreemap } from './radar-treemap';
import { RadarChord } from './radar-chord';
import { RadarMomentum } from './radar-momentum';
import styles from './radar-views.module.css';

export const radarViews = { map: '全景', motion: '趋势', links: '关联' };
export type RadarView = keyof typeof radarViews;
const md = (ms: number) => new Date(ms - 1).toISOString().slice(5, 10).replace('-', '/');
const date = (ms: number) => new Date(ms - 1).toISOString().slice(0, 10);
const signed = (value: number) => (value > 0 ? '+' + value : String(value));
const endpoint = (topic: string, pair: { a: string; b: string }) =>
  pair.a === topic ? pair.b : pair.a;
function Switch({
  labels,
  second,
  onChange,
}: {
  labels: [string, string];
  second: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <div className={styles.toggle}>
      {labels.map((label, i) => (
        <button
          type="button"
          key={label}
          aria-pressed={i === Number(second)}
          onClick={() => onChange(i === 1)}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

function ChartBars({
  counts,
  first,
  last,
  label,
}: {
  counts: number[];
  first: string;
  last: string;
  label: string;
}) {
  const top = Math.max(1, ...counts),
    bottom = Math.min(0, ...counts),
    scale = 100 / (top - bottom);
  return (
    <div>
      <div className={styles.bars} role="img" aria-label={label + '，' + counts.join('、')}>
        {counts.map((n, i) => (
          <span
            key={i}
            style={{
              height: Math.max(1, Math.abs(n) * scale) + '%',
              bottom: (Math.min(0, n) - bottom) * scale + '%',
              background: n < 0 ? 'var(--down)' : n === 0 ? 'var(--line)' : undefined,
            }}
            title={String(n)}
          />
        ))}
      </div>
      <div className={styles.barLabels}>
        <span>{first}</span>
        <span>{label}</span>
        <span>{last}</span>
      </div>
    </div>
  );
}

function Observation({
  topic,
  summary,
  weekly,
  frame,
  view,
}: {
  topic: RadarTopicSummary;
  summary: RadarSummary;
  weekly: boolean;
  frame: number;
  view: RadarView;
}) {
  const { period } = summary;
  const { ends, label } = radarReplay(period);
  const [total, latest, prior] = topic.frames[frame]!;
  const moving = view === 'motion',
    short = moving || weekly;
  const status = moving ? radarTrend(latest, prior) : displayTrend(topic, weekly);
  const previous = short ? prior : topic.previousCount;
  const first = short ? latest : topic.recentCount;
  const labels = label === '半段' ? ['后半段', '前半段'] : ['近 ' + label, '此前 ' + label];
  const counts = moving
    ? topic.frames.slice(0, frame + 1).map(([, curr, prev]) => curr - prev)
    : topic.counts;
  return (
    <>
      <div className={styles.overview}>
        <h2>{topic.name}</h2>
        <span data-trend={status.state}>
          {status.label}
          {status.delta !== null && status.delta !== 0 ? ' ' + signed(status.delta) : ''}
        </span>
      </div>
      <dl className={styles.stats}>
        <div>
          <dt>{short ? labels[0] : '本期'}</dt>
          <dd>{first}</dd>
        </div>
        <div>
          <dt>{short ? labels[1] : '上期'}</dt>
          <dd>{previous ?? '—'}</dd>
        </div>
        <div>
          <dt>{moving ? '截至当日' : weekly ? '时段总计' : '活跃分段'}</dt>
          <dd>{short ? total : counts.filter(Boolean).length + ' / 8'}</dd>
        </div>
      </dl>
      <ChartBars
        counts={counts}
        label={moving ? '各回放点增减' : '时段等分 8 段'}
        first={moving ? md(ends[0]!) : md(Date.parse(period.rangeStart) + 1)}
        last={md(ends[frame]!)}
      />
      <p className={styles.note}>
        {moving ? '截至 ' + date(ends[frame]!) + '，累计 ' + total + ' 件。' : ''}
        {previous === null
          ? '全时段累计事件数按颜色深浅分档。'
          : short
            ? labels[1] + ' ' + previous + ' 件，' + labels[0] + ' ' + first + ' 件。'
            : '上一等长时段 ' + previous + ' 件，本期 ' + first + ' 件。'}
        {status.state === 'insufficient'
          ? '样本较少，暂不判断趋势。'
          : status.state === 'new'
            ? '此前没有收录，暂不计算增长率。'
            : ''}
      </p>
    </>
  );
}

export function RadarViews({
  summary,
  compact,
  view,
  playing,
  setPlaying,
  onOpen,
  busy,
  onCancel,
}: {
  summary: RadarSummary;
  compact: boolean;
  view: RadarView;
  playing: boolean;
  setPlaying: (playing: boolean) => void;
  onOpen: (selection: RadarSelection) => void;
  busy: boolean;
  onCancel: () => void;
}) {
  const { period, words, links } = summary;
  const replay = radarReplay(period);
  const last = replay.ends.length - 1;
  const [frame, setFrame] = useState(last);
  const [trace, setTrace] = useState(true);
  const [focused, setFocused] = useState(false);
  const [picked, setPicked] = useState('');
  const allowWeek = replay.weekly && period.previousLabel !== null;
  const [compareWeek, setCompareWeek] = useState(
    allowWeek && words.some((t) => t.frames[last]![1] + t.frames[last]![2] >= 4),
  );
  const weekly = view === 'map' && compareWeek;
  const moving = view === 'motion';
  const current = moving ? Math.min(frame, last) : last;
  const limit = compact ? 8 : 12;
  useEffect(() => {
    if (!playing || !moving || busy || frame >= last) return;
    const timer = setTimeout(() => {
      setFrame(frame + 1);
      if (frame + 1 === last) setPlaying(false);
    }, 950);
    return () => clearTimeout(timer);
  }, [frame, playing, moving, last, busy, setPlaying]);
  const shown = words
    .filter((t) => t.frames[current]![0] > 0)
    .sort((a, b) => b.frames[current]![0] - a.frames[current]![0]);
  const selected = shown.find((t) => t.id === picked) ?? shown[0];
  const related = links.filter((link) => link.a === selected?.id || link.b === selected?.id);
  const byId = new Map(words.map((w) => [w.id, w]));
  const top = shown.slice(0, limit);
  if (selected && !top.includes(selected)) top[top.length - 1] = selected;
  // A selected direction outside the top group must still expose its connections.
  const visible = new Set<string>();
  if (selected && view === 'links') {
    visible.add(selected.id);
    for (const link of related) {
      if (visible.size === limit) break;
      visible.add(endpoint(selected.id, link));
    }
    for (const topic of top) {
      if (visible.size === limit) break;
      visible.add(topic.id);
    }
  }
  const topics = view === 'links' ? shown.filter((t) => visible.has(t.id)) : top;
  const edges = links.filter((l) => visible.has(l.a) && visible.has(l.b));
  const threshold = Math.max(1, Math.round((words[0]?.recentCount ?? 0) * 0.4));
  const open = (topic: string | null, withTopic?: string) => {
    onOpen({
      topic,
      ...(withTopic ? { withTopic } : {}),
      ...(current < last
        ? {
            frame: current,
            ...(period.previousLabel === null ? { frameStart: period.rangeStart } : {}),
          }
        : {}),
    });
  };
  const pause = () => {
    setPlaying(false);
    if (busy) onCancel();
  };
  const select = (id: string) => {
    pause();
    setPicked(id);
  };
  const chart = {
    topics,
    selected: selected?.id ?? '',
    onSelect: (id: string) => {
      select(id);
      open(id);
    },
  };
  const caption =
    period.previousLabel === null
      ? '颜色越深，累计事件越多'
      : weekly
        ? '最近 7 天对比此前 7 天'
        : '与上一等长时段比较';
  const pairList = selected
    ? related.map((pair) => ({ topic: byId.get(endpoint(selected.id, pair))!, count: pair.count }))
    : [];
  const visibleRanks = shown.map((t) => ({ topic: t, count: t.frames[current]![0] }));
  const ranking = view === 'links' ? pairList : visibleRanks;
  return (
    <>
      <div className={styles.board}>
        <div className={styles.panel}>
          <div className={styles.chartHeader}>
            <h2>
              {view === 'map' ? '技术热度地图' : moving ? '热点动向象限图' : '跨方向关联弦图'}
            </h2>
            {view === 'map' && allowWeek && (
              <Switch
                labels={['周变化', '时段变化']}
                second={!weekly}
                onChange={(v) => setCompareWeek(!v)}
              />
            )}
            {view === 'links' && (
              <Switch labels={['全图', '仅看所选']} second={focused} onChange={setFocused} />
            )}
            {moving && last > 0 && (
              <Switch
                labels={['显示轨迹', '仅看当日']}
                second={!trace}
                onChange={(v) => setTrace(!v)}
              />
            )}
          </div>
          {view === 'map' && (
            <>
              <RadarTreemap {...chart} weekly={weekly} rangeLabel={period.rangeLabel} />
              <div className={styles.legend}>
                <span>面积代表事件数</span>
                {period.previousLabel !== null && (
                  <span className={styles.scale}>
                    降温 <i /> 升温
                  </span>
                )}
                <span>{caption}</span>
                {period.previousLabel !== null && <span>灰色表示样本较少</span>}
              </div>
            </>
          )}
          {view === 'links' && (
            <>
              <RadarChord {...chart} links={edges} focused={focused} onPair={open} />
              <div className={styles.legend}>
                数字为方向事件数，色带越宽，共同事件越多。点击色带查看共同信号。
              </div>
            </>
          )}
          {moving && (
            <>
              <RadarMomentum
                {...chart}
                allTopics={words}
                frame={frame}
                trace={trace}
                threshold={threshold}
              />
              {last > 0 && (
                <div className={styles.replay}>
                  <button
                    type="button"
                    aria-label={playing ? '暂停回放' : '播放趋势'}
                    disabled={busy}
                    onClick={() => {
                      if (frame === last) setFrame(0);
                      setPlaying(!playing);
                    }}
                  >
                    {playing ? 'Ⅱ' : '▶'}
                  </button>
                  <time>{date(replay.ends[frame]!)}</time>
                  <input
                    type="range"
                    min={0}
                    max={last}
                    step={1}
                    value={frame}
                    aria-label="回放截止日期"
                    aria-valuetext={date(replay.ends[frame]!)}
                    onKeyDown={pause}
                    onPointerDown={pause}
                    onChange={(e) => {
                      pause();
                      setFrame(Number(e.target.value));
                    }}
                  />
                  <span>{md(replay.ends[last]!)}</span>
                </div>
              )}
              <div className={styles.legend}>
                横轴为本期累计事件数，以所选时段最高值的 40%（{threshold} 件）分区。纵轴比较
                {replay.label === '半段' ? '前后半段' : '相邻两个 ' + replay.label}
                的事件数。圆点内数字表示重合的方向数。
              </div>
            </>
          )}
        </div>
        <aside className={styles.side} aria-label="方向观察">
          {selected ? (
            <>
              <div className={styles.sideHead}>
                <span>方向观察</span>
                <select
                  aria-label="切换技术方向"
                  value={selected.id}
                  onChange={(e) => select(e.target.value)}
                >
                  {shown.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name} · {t.frames[current]![0]} 件
                    </option>
                  ))}
                </select>
              </div>
              <Observation {...{ topic: selected, summary, weekly, frame: current, view }} />
              <button
                type="button"
                className={styles.detail}
                aria-haspopup="dialog"
                onClick={() => open(selected.id)}
              >
                查看研判、组织与人物 <span>↗</span>
              </button>
              <div className={styles.ranks}>
                <h3>{view === 'links' ? '与该方向的共同事件' : '事件数排名'}</h3>
                {ranking.length === 0 && <p>所选方向暂无与其他方向共同收录的事件。</p>}
                {ranking.slice(0, 5).map(({ topic, count }, i) => (
                  <button
                    type="button"
                    key={topic.id}
                    aria-haspopup={view === 'links' ? 'dialog' : undefined}
                    onClick={() =>
                      view === 'links' ? open(selected.id, topic.id) : select(topic.id)
                    }
                  >
                    <span>{String(i + 1).padStart(2, '0')}</span>
                    <strong>{topic.name}</strong>
                    <i>
                      <b style={{ width: (100 * count) / ranking[0]!.count + '%' }} />
                    </i>
                    <span>
                      {count} 件 {view === 'links' ? '↗' : ''}
                    </span>
                  </button>
                ))}
              </div>
            </>
          ) : (
            <p className={styles.note}>截至此回放日期还没有收录事件。</p>
          )}
        </aside>
      </div>
      <div className={styles.bottom}>
        <span>
          {view === 'links' ? '全部方向有 ' + summary.sharedCount + ' 个跨方向事件。' : ''}图中展示{' '}
          {topics.length} / {shown.length} 个方向，点击方向查看信号。多标签事件可同时出现。
        </span>
        <button type="button" onClick={() => open(null)} aria-haspopup="dialog">
          全部信号
        </button>
      </div>
      {selected && (
        <details className={styles.all}>
          <summary>
            {view === 'links'
              ? '全部关联方向（' + pairList.length + '）'
              : '全部方向（' + shown.length + '）'}
          </summary>
          <div>
            {ranking.map(({ topic, count }) => (
              <button
                type="button"
                key={topic.id}
                onClick={() => (view === 'links' ? open(selected.id, topic.id) : select(topic.id))}
              >
                {topic.name} · {count} 件
              </button>
            ))}
          </div>
        </details>
      )}
    </>
  );
}
