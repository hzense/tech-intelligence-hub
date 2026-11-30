'use client';

import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent } from 'react';
import type { RadarTimeRange } from '@/lib/radar-window';
import type { RadarContinuation, RadarDetail, RadarSummary } from '@/lib/radar-public-view';
import { radarRequestParams } from '@/lib/radar-request';
import { RadarWordCloud } from './radar-word-cloud';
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

export function SignalRadarExplorer({ initial }: { initial: RadarSummary }) {
  const compact = useSyncExternalStore(subscribeCompact, isCompact, serverCompact);
  const cloudLimit = compact ? 12 : 30;
  const [range, setRange] = useState<RadarTimeRange>({ kind: 'days', days: 30 });
  const [rangeChoice, setRangeChoice] = useState('30');
  const [startDate, setStartDate] = useState(date(initial.period.rangeStart));
  const [endDate, setEndDate] = useState(date(initial.period.asOf));
  const [error, setError] = useState('');
  const [summary, setSummary] = useState(initial);
  const [detail, setDetail] = useState<RadarDetail | null>(null);
  const [pending, setPending] = useState<'range' | 'detail' | 'more' | null>(null);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const [showAllWords, setShowAllWords] = useState(false);
  const { period: data, words: hotspots } = summary;
  const words = useMemo(
    () => (showAllWords ? hotspots : hotspots.slice(0, cloudLimit)),
    [hotspots, showAllWords, cloudLimit],
  );
  async function load(
    next: RadarTimeRange,
    selection?: { topic: string | null; after?: RadarDetail['next'] },
  ) {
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
  const open = (topic: string | null) => {
    if (pending !== 'range') void load(range, { topic });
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
            <h1>技术热点词云</h1>
            <p>热点汇聚中央，点击探索技术动向与关键人物。</p>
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
        <div className={styles.rangeSummary}>
          <span role="status">
            当前：{data.rangeLabel} · {data.recentCount} 个独立事件 · {data.reportCount} 篇报道 ·{' '}
            {data.sourceCount} 个来源站点
          </span>
          <span>
            {date(data.rangeStart)} —{' '}
            {range.kind === 'custom' ? range.endDate : date(data.rangeEnd)} UTC · 累计{' '}
            {data.totalCount} 个事件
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
        <div inert={pending === 'range'}>
          <RadarWordCloud hotspots={words} rangeLabel={data.rangeLabel} onSelect={open} />
        </div>
        <div className={styles.cloudActions}>
          <span>热点居中 · 点击词语探索</span>
          {hotspots.length > cloudLimit && (
            <button
              type="button"
              aria-expanded={showAllWords}
              onClick={() => setShowAllWords((value) => !value)}
            >
              {showAllWords ? '收起更多热点' : `显示全部热点（${hotspots.length}）`}
            </button>
          )}
          <button type="button" aria-haspopup="dialog" onClick={() => open(null)}>
            全部信号
          </button>
        </div>
        <div className={styles.legend}>
          {data.previousLabel === null ? (
            <>
              <span>字号与颜色：累计独立事件数</span>
              <span data-heat="low">较少</span>
              <span data-heat="medium">中等</span>
              <span data-heat="high">较多</span>
              <span data-heat="peak">最多</span>
              <span>按事件数分档</span>
            </>
          ) : (
            <>
              <span>字号：所选时段独立事件数</span>
              <span data-trend="rising">↗ 升温／新收录</span>
              <span data-trend="steady">→ 平稳</span>
              <span data-trend="falling">↘ 降温</span>
              <span>灰色：样本较少</span>
            </>
          )}
        </div>
        {detail && (
          <RadarHotspotDialog
            hotspot={detail.hotspot}
            signals={detail.signals}
            signalCount={detail.signalCount}
            assessment={detail.assessment}
            data={detail.period}
            loadingMore={pending === 'more'}
            moreError={error}
            hasMore={detail.next !== null}
            onMore={() => {
              if (detail.next)
                void load(range, { topic: detail.hotspot?.id ?? null, after: detail.next });
            }}
            onClose={close}
          />
        )}
      </section>
    </main>
  );
}
