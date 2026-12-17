'use client';

import { useEffect, useRef, useState, useSyncExternalStore, type FormEvent } from 'react';
import type { RadarTimeRange } from '@/lib/radar-window';
import type { RadarContinuation, RadarDetail, RadarSummary } from '@/lib/radar-public-view';
import { radarRequestParams, type RadarSelection } from '@/lib/radar-request';
import { RadarViews, radarViews, type RadarView } from './radar-views';
import { RadarHotspotDialog } from './radar-hotspot-dialog';
import styles from './signal-radar.module.css';

const date = (value: string) => value.slice(0, 10);
const compactQuery = '(max-width: 720px)';
const subscribeCompact = (listener: () => void) => {
  const query = window.matchMedia(compactQuery);
  query.addEventListener('change', listener);
  return () => query.removeEventListener('change', listener);
};
const isCompact = () => window.matchMedia(compactQuery).matches;
const serverCompact = () => false;

const rangeValue = (r: RadarTimeRange) => (r.kind === 'days' ? String(r.days) : r.kind);
export function SignalRadarExplorer({
  initial,
  initialRange = { kind: 'days', days: 30 },
}: {
  initial: RadarSummary;
  initialRange?: RadarTimeRange;
}) {
  const [view, setView] = useState<RadarView>('map');
  const [playing, setPlaying] = useState(false);
  const selectionRef = useRef<RadarSelection>({ topic: null });
  const compact = useSyncExternalStore(subscribeCompact, isCompact, serverCompact);

  const [range, setRange] = useState<RadarTimeRange>(initialRange);
  const [rangeChoice, setRangeChoice] = useState(rangeValue(initialRange));
  const [startDate, setStartDate] = useState(date(initial.period.rangeStart));
  const [endDate, setEndDate] = useState(date(initial.period.asOf));
  const [error, setError] = useState('');
  const [summary, setSummary] = useState(initial);
  const [detail, setDetail] = useState<RadarDetail | null>(null);
  const [pending, setPending] = useState<'range' | 'detail' | 'more' | null>(null);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const { period: data } = summary;
  async function load(next: RadarTimeRange, selection?: RadarSelection) {
    setPlaying(false);
    if (selection) selectionRef.current = selection;
    request.current?.abort();
    const active = new AbortController();
    request.current = active;
    const more = Boolean(selection?.after);
    if (!more) setDetail(null);
    setError('');
    setPending(selection ? (more ? 'more' : 'detail') : 'range');
    try {
      const params = radarRequestParams(next, initial.period.asOf, selection);
      const response = await fetch(`/api/radar?${params}`, {
        cache: 'no-store',
        signal: active.signal,
      });
      if (active.signal.aborted) return;
      if (selection && response.status === 404) {
        setDetail(null);
        await load(next);
        return;
      }
      if (!response.ok) {
        if (response.status === 400) {
          const problem = await response.json();
          throw new Error(problem.message);
        }
        throw new Error('雷达数据暂时无法读取，请重试。');
      }
      if (selection) {
        const result: RadarDetail | RadarContinuation = await response.json();
        if (!active.signal.aborted)
          setDetail((previous) => {
            if (!('append' in result)) return result;
            if (!previous || previous.revision !== result.revision) return null;
            return {
              ...previous,
              next: result.next,
              signals: [...previous.signals, ...result.signals],
            };
          });
      } else {
        const result: RadarSummary = await response.json();
        if (!active.signal.aborted) {
          setSummary(result);
          setRange(next);
        }
      }
    } catch (cause) {
      if (!active.signal.aborted) {
        setError(
          cause instanceof TypeError
            ? '雷达数据暂时无法读取，请重试。'
            : cause instanceof Error
              ? cause.message
              : '雷达数据暂时无法读取，请重试。',
        );
        if (!selection && next.kind !== 'custom')
          setRangeChoice(range.kind === 'days' ? String(range.days) : range.kind);
      }
    } finally {
      if (!active.signal.aborted) setPending(null);
    }
  }
  const open = (selection: RadarSelection) => {
    if (pending !== 'range') void load(range, selection);
  };
  const close = () => {
    request.current?.abort();
    setPending(null);
    setDetail(null);
    setError('');
  };
  const applyRange = (next: RadarTimeRange) => {
    void load(next);
  };
  const applyCustomRange = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    applyRange({ kind: 'custom', startDate, endDate });
  };
  return (
    <main className={`page-main section-shell ${styles.radar}`}>
      <section className={styles.stage} aria-label="技术热点与趋势">
        <header className={styles.stageHeader}>
          <div>
            <p className={styles.eyebrow}>HZENSE / TECHNOLOGY RADAR</p>
            <h1>技术雷达</h1>
          </div>
          <div className={styles.tabs} role="group" aria-label="雷达视图">
            {Object.entries(radarViews).map(([id, label]) => (
              <button
                type="button"
                aria-pressed={view === id}
                key={id}
                onClick={() => {
                  if (view !== id && pending !== 'range') {
                    close();
                    setPlaying(false);
                    setView(id as RadarView);
                  }
                }}
              >
                {label}
              </button>
            ))}
          </div>
          <div className={styles.timeControls}>
            <label htmlFor="radar-time-range">时间范围</label>
            <select
              id="radar-time-range"
              value={rangeChoice}
              onChange={(event) => {
                const choice = event.target.value;
                setRangeChoice(choice);
                if (choice === 'custom') {
                  setPlaying(false);
                  request.current?.abort();
                  setPending(null);
                  setDetail(null);
                }
                setError('');
                if (choice !== 'custom')
                  applyRange(
                    choice === 'all' ? { kind: 'all' } : { kind: 'days', days: Number(choice) },
                  );
              }}
            >
              {[7, 30, 90, 180, 365].map((days) => (
                <option key={days} value={days}>
                  近 {days} 天
                </option>
              ))}
              <option value="all">全部时间</option>
              <option value="custom">自定义日期</option>
            </select>
          </div>
        </header>
        {rangeChoice === 'custom' && (
          <form className={styles.customRange} onSubmit={applyCustomRange}>
            <label>
              开始日期
              <input
                type="date"
                required
                value={startDate}
                max={date(initial.period.asOf)}
                onChange={(event) => setStartDate(event.target.value)}
                aria-describedby={error ? 'radar-range-error' : undefined}
              />
            </label>
            <label>
              结束日期
              <input
                type="date"
                required
                value={endDate}
                max={date(initial.period.asOf)}
                onChange={(event) => setEndDate(event.target.value)}
                aria-describedby={error ? 'radar-range-error' : undefined}
              />
            </label>
            <button type="submit">应用日期</button>
          </form>
        )}
        {error && !detail && (
          <p id="radar-range-error" className={styles.error} role="alert">
            {error}
          </p>
        )}
        {summary === initial && rangeValue(initialRange) !== '30' && (
          <p className={styles.notice}>近 30 日没有公开事件，已自动展示{data.rangeLabel}。</p>
        )}
        <div className={styles.rangeSummary}>
          <span role="status">
            当前：{data.rangeLabel} · {data.recentCount} 个独立事件 · {data.reportCount} 篇报道 ·{' '}
            {data.sourceCount} 个来源站点
          </span>
          <span>
            {date(data.rangeStart)} —{' '}
            {range.kind === 'custom'
              ? range.endDate
              : date(new Date(Date.parse(data.rangeEnd) - 1).toISOString())}{' '}
            UTC · 累计 {data.totalCount} 个事件
          </span>
        </div>
        {data.recentCount === 0 && (
          <p className={styles.empty} role="status">
            所选时间范围暂无公开信号，请扩大范围或选择全部时间。
          </p>
        )}

        {(pending === 'range' || pending === 'detail') && (
          <p role="status">正在读取{pending === 'range' ? '热点' : '详情'}…</p>
        )}
        {data.recentCount > 0 && (
          <div inert={pending === 'range'}>
            <RadarViews
              key={JSON.stringify([range, data.rangeStart, data.rangeEnd])}
              summary={summary}
              compact={compact}
              view={view}
              playing={playing}
              setPlaying={setPlaying}
              onOpen={open}
              onCancel={close}
              busy={pending !== null || detail !== null}
            />
          </div>
        )}
        {detail && (
          <RadarHotspotDialog
            hotspot={detail.hotspot}
            intersection={detail.intersection}
            signals={detail.signals}
            signalCount={detail.signalCount}
            assessment={detail.assessment}
            data={detail.period}
            loadingMore={pending === 'more'}
            moreError={error}
            hasMore={detail.next !== null}
            onMore={() => {
              if (detail.next) void load(range, { ...selectionRef.current, after: detail.next });
            }}
            onClose={close}
          />
        )}
      </section>
    </main>
  );
}
