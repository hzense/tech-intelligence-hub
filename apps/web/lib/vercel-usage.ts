/** Vercel CLI 69 Hobby allowances. Do not mix rolling totals with calendar month costs. */
export const vercelUsageMetrics = {
  'active-cpu': ['函数活跃 CPU', 'hours', '小时'],
  'cdn-requests': ['CDN 请求', 'requests', '次'],
  'fast-origin-transfer': ['回源流量', 'GB', 'GB'],
  'function-invocations': ['函数调用', 'invocations', '次'],
  'provisioned-memory': ['函数预配内存', 'GB Hrs', 'GB·小时'],
  'fast-data-transfer': ['网站传输流量', 'GB', 'GB'],
} as const;

type Product = keyof typeof vercelUsageMetrics;
type Allowance = {
  product: Product;
  used: number;
  limit: number;
  unit: string;
  period: 'rolling_30_days';
};
export type VercelUsage = {
  plan: 'hobby';
  context: string;
  period: { from: string; to: string };
  allowances: Allowance[];
};
export type VercelDashboard = {
  snapshot: VercelUsage | null;
  stale: boolean;
  status: 'ready' | 'unconfigured' | 'unavailable' | 'local';
};

const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const amount = (value: unknown): value is number =>
  typeof value === 'number' && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
const instant = (value: unknown): value is string =>
  typeof value === 'string' &&
  Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString() === value;
export const validUsageTeam = (v: unknown): v is string =>
  typeof v === 'string' && /^[a-z0-9][a-z0-9-]{0,62}$/.test(v);
export const vercelUsageSize = 16384;
export const staleVercelUsage = (snapshot: VercelUsage, now: number) =>
  now - Date.parse(snapshot.period.to) > 30 * 3600000;

// Strip all provider metadata. Recheck both the pasted input and the stored snapshot.
export function parseVercelUsage(input: unknown, now: number): VercelUsage {
  if (
    !object(input) ||
    input.plan !== 'hobby' ||
    !validUsageTeam(input.context) ||
    !object(input.period) ||
    !instant(input.period.from) ||
    !instant(input.period.to) ||
    Date.parse(input.period.to) > now + 60_000 ||
    // CLI timestamps are sampled separately and can differ by a few milliseconds.
    Math.abs(Date.parse(input.period.to) - Date.parse(input.period.from) - 30 * 86400000) >
      60_000 ||
    !Array.isArray(input.allowances) ||
    input.allowances.length > 64
  )
    throw new Error('invalid_vercel_usage');
  const rows = new Map<Product, Allowance>();
  for (const row of input.allowances) {
    if (
      !object(row) ||
      typeof row.product !== 'string' ||
      !Object.hasOwn(vercelUsageMetrics, row.product)
    )
      continue;
    const product = row.product as Product;
    const unit = vercelUsageMetrics[product][1];
    if (
      rows.has(product) ||
      row.period !== 'rolling_30_days' ||
      row.unit !== unit ||
      !amount(row.used) ||
      !amount(row.limit) ||
      row.limit < 1 ||
      (['invocations', 'requests'].includes(unit) && !Number.isInteger(row.used))
    )
      throw new Error('invalid_vercel_usage');
    rows.set(product, { product, used: row.used, limit: row.limit, unit, period: row.period });
  }
  if (rows.size !== Object.keys(vercelUsageMetrics).length) throw new Error('invalid_vercel_usage');
  return {
    plan: 'hobby',
    context: input.context,
    period: { from: input.period.from, to: input.period.to },
    allowances: [...rows.values()].sort((a, b) => b.used / b.limit - a.used / a.limit),
  };
}
