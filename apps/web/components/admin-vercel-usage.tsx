import { useRef, useState, type FormEvent } from 'react';
import {
  parseVercelUsage,
  staleVercelUsage,
  vercelUsageMetrics,
  vercelUsagePasteSize,
  type VercelDashboard,
  type VercelUsage,
} from '../lib/vercel-usage';
import controls from './admin-controls.module.css';
import styles from './admin-neon-usage.module.css';

const number = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 3 });
const displayQuantity = (value: number) =>
  value > 0 && value < 0.001 ? '<0.001' : number.format(value);
const date = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Europe/Berlin',
  dateStyle: 'short',
  timeStyle: 'short',
});

export function AdminVercelUsage({
  data,
  onChange,
}: {
  data: VercelDashboard;
  onChange: (value: VercelDashboard) => void;
}) {
  const paste = useRef<HTMLTextAreaElement>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const { snapshot, stale, status } = data;
  const persist = status === 'ready';

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    let sample: VercelUsage;
    try {
      sample = parseVercelUsage(JSON.parse(paste.current?.value ?? ''), Date.now());
    } catch {
      setNote(
        '请粘贴完整的近 30 天用量 JSON，核对团队、时间和单位。支持 Hobby 额度及付费团队的美元计量。',
      );
      return;
    }
    setBusy(true);
    setNote('');
    try {
      if (persist) {
        const response = await fetch('/api/admin/vercel-usage', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(sample),
          signal: AbortSignal.timeout(20000),
        });
        if (response.status === 409) {
          setNote('未保存。请刷新记录，确认团队一致并使用较新的用量数据。');
          return;
        }
        if (!response.ok || (await response.json()).status !== 'saved')
          throw new Error('unconfirmed');
      }
      onChange({ status, snapshot: sample, stale: staleVercelUsage(sample, Date.now()) });
      form.reset();
      setNote(persist ? '已保存团队用量。' : '仅在当前页面预览，刷新后清除。');
    } catch {
      setNote('保存结果未确认，请刷新记录并核对登录状态。');
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className={styles.panel} aria-labelledby="usage-vercel-title">
      <div className={styles.panelHeading}>
        <div>
          <h2 id="usage-vercel-title">Vercel 用量</h2>
          <p className={styles.muted}>
            {snapshot?.plan === 'hobby'
              ? 'Hobby · 团队近 30 天滚动额度'
              : snapshot
                ? '付费团队 · 近 30 天用量及折扣前费用'
                : '团队近 30 天用量'}
            {snapshot &&
              ` · ${snapshot.context} · 截至 ${date.format(new Date(snapshot.period.to))}（柏林）`}
          </p>
        </div>
        <a
          className={controls.button}
          href={
            snapshot
              ? `https://vercel.com/${snapshot.context}/~/usage`
              : 'https://vercel.com/dashboard'
          }
          target="_blank"
          rel="noopener noreferrer"
        >
          查看 Vercel 控制台 ↗
        </a>
      </div>
      {status === 'unconfigured' && (
        <p className={styles.sideNote}>
          保存用量需在生产环境配置团队标识 HZENSE_VERCEL_TEAM_SLUG 和监控用私有 Blob。
        </p>
      )}
      {status === 'unavailable' && (
        <p className={styles.warning}>暂时无法读取 Vercel 记录，请稍后刷新。</p>
      )}
      {stale && <p className={styles.warning}>数据已超过 30 小时，请核对最新用量。</p>}
      {snapshot?.plan === 'paid' ? (
        <>
          <dl className={styles.allowances}>
            {snapshot.services.map(({ product, quantity, included, cost }) => {
              const [label, , unit] = vercelUsageMetrics[product];
              return (
                <div key={`${product}:${included}`}>
                  <dt>
                    {label} · {included ? '套餐内' : '按量'}
                  </dt>
                  <dd>
                    {displayQuantity(quantity)} {unit}
                  </dd>
                  <dd>折扣前 {displayQuantity(cost)} USD</dd>
                </div>
              );
            })}
          </dl>
          <p className={styles.sideNote}>
            仅列出数据源返回的监控项，套餐内与按量用量分列。费用未扣减抵扣金与折扣，不代表最终账单。
          </p>
        </>
      ) : snapshot ? (
        <dl className={styles.allowances}>
          {snapshot.allowances.map(({ product, used, limit }) => {
            const [label, , unit] = vercelUsageMetrics[product];
            const percent = (used / limit) * 100;
            const level = percent >= 100 ? 'critical' : percent >= 80 ? 'warning' : 'normal';
            return (
              <div key={product} data-level={level}>
                <dt>{label}</dt>
                <dd>
                  {level === 'critical' ? '已达上限 · ' : level === 'warning' ? '预警 · ' : ''}
                  {number.format(percent)}%
                </dd>
                <dd>
                  <span aria-hidden="true">
                    <i style={{ width: `${Math.min(100, percent)}%` }} />
                  </span>
                  {number.format(used)} / {number.format(limit)} {unit}
                </dd>
              </div>
            );
          })}
        </dl>
      ) : (
        <p className={styles.sideNote}>
          尚无可用记录。
          {status === 'local'
            ? '可从 .hzense-local/vercel-usage.json 读取本地快照。'
            : '可导入 Vercel CLI 数据，或启用每日自动同步。'}
        </p>
      )}
      <details className={styles.method}>
        <summary>
          {persist ? '导入团队用量' : '预览团队用量'}
          {snapshot?.plan === 'hobby' ? ' · 达到 80% 时预警' : ''}
        </summary>
        <p>
          使用已登录的 Vercel CLI 获取团队数据。只粘贴 JSON 输出，请勿输入令牌。
          {!persist && '当前环境仅预览，不保存。'}
        </p>
        <code>
          npx vercel@69.8.0 billing usage --scope {snapshot?.context ?? '<团队标识>'} --since 30d
          --json
        </code>
        <form method="post" className={styles.usageImport} onSubmit={submit}>
          <textarea
            aria-label="Vercel CLI 用量 JSON"
            ref={paste}
            autoComplete="off"
            placeholder="粘贴用量 JSON"
            required
            rows={3}
            maxLength={vercelUsagePasteSize}
            readOnly={busy}
            spellCheck={false}
          />
          <button type="submit" disabled={busy}>
            {busy ? '正在导入…' : persist ? '保存用量' : '预览用量'}
          </button>
        </form>
      </details>
      {note && (
        <p className={styles.sideNote} role="status">
          {note}
        </p>
      )}
    </section>
  );
}
