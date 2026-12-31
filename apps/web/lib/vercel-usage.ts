/** Vercel CLI resource allowlist. Paid plans report costs, not Hobby limits. */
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
type PaidService = {
  product: Product;
  quantity: number;
  unit: string;
  cost: number;
  included: boolean;
  category: 'usage';
};
type Window = {
  context: string;
  period: { from: string; to: string };
};
export type VercelUsage = Window &
  (
    | { plan: 'hobby'; allowances: Allowance[] }
    | { plan: 'paid'; costUnit: 'USD'; services: PaidService[] }
  );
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
// Full CLI exports may include many unrelated services. Only the small, sanitized
// snapshot is sent to the server or saved to disk.
export const vercelUsagePasteSize = 256 * 1024;
export const staleVercelUsage = (snapshot: VercelUsage, now: number) =>
  now - Date.parse(snapshot.period.to) > 30 * 3600000;

// CLI JSON preserves raw units on paid plans; normalize only compatible units.
const storageUnits = { byte: 1e9, kilobyte: 1e6, megabyte: 1e3, gigabyte: 1, GB: 1 };
const divisors: Record<Product, Record<string, number>> = {
  'active-cpu': {
    microsecond: 3.6e9,
    millisecond: 3.6e6,
    second: 3600,
    minute: 60,
    hour: 1,
    hours: 1,
  },
  'cdn-requests': { Requests: 1, requests: 1, request: 1 },
  'fast-origin-transfer': storageUnits,
  'fast-data-transfer': storageUnits,
  'function-invocations': { Invocations: 1, invocations: 1, invocation: 1 },
  'provisioned-memory': {
    'byte-millisecond': 3.6e15,
    'megabyte-millisecond': 3.6e9,
    'gigabyte-hour': 1,
    'GB Hrs': 1,
  },
};

function paidServices(input: Record<string, unknown>): PaidService[] {
  // Paid CLI output has no plan field. Require its documented USD cost schema,
  // or our normalized 'paid' snapshot; never treat an unknown plan as Pro.
  if (
    (input.plan !== 'paid' &&
      (input.plan !== undefined || !object(input.totals) || !amount(input.totals.cost))) ||
    input.costUnit !== 'USD' ||
    input.allowances !== undefined ||
    !Array.isArray(input.services) ||
    input.services.length > 512
  )
    throw new Error('invalid_vercel_usage');
  const rows = new Map<string, PaidService>();
  for (const row of input.services) {
    if (
      !object(row) ||
      typeof row.product !== 'string' ||
      !Object.hasOwn(vercelUsageMetrics, row.product)
    )
      continue;
    const product = row.product as Product;
    const unit = vercelUsageMetrics[product][1];
    const key = `${product}:${row.included}`;
    const count = unit === 'requests' || unit === 'invocations';
    const sourceUnit = row.unit === undefined && count ? unit : row.unit;
    if (
      rows.has(key) ||
      row.category !== 'usage' ||
      typeof row.included !== 'boolean' ||
      typeof sourceUnit !== 'string' ||
      !Object.hasOwn(divisors[product], sourceUnit) ||
      typeof row.quantity !== 'number' ||
      !amount(row.cost)
    )
      throw new Error('invalid_vercel_usage');
    const quantity = row.quantity / divisors[product][sourceUnit]!;
    if (!amount(quantity) || (count && !Number.isInteger(quantity)))
      throw new Error('invalid_vercel_usage');
    rows.set(key, {
      product,
      quantity,
      unit,
      cost: row.cost,
      included: row.included,
      category: 'usage',
    });
  }
  if (!rows.size) throw new Error('invalid_vercel_usage');
  return [...rows.values()].sort((a, b) => b.cost - a.cost);
}

// Strip all provider metadata. Recheck both the pasted input and the stored snapshot.
export function parseVercelUsage(input: unknown, now: number): VercelUsage {
  if (
    !object(input) ||
    !validUsageTeam(input.context) ||
    !object(input.period) ||
    !instant(input.period.from) ||
    !instant(input.period.to) ||
    Date.parse(input.period.to) > now + 60_000 ||
    // CLI timestamps are sampled separately and can differ by a few milliseconds.
    Math.abs(Date.parse(input.period.to) - Date.parse(input.period.from) - 30 * 86400000) > 60_000
  )
    throw new Error('invalid_vercel_usage');
  const window = {
    context: input.context,
    period: { from: input.period.from, to: input.period.to },
  };
  if (input.plan !== 'hobby')
    return { ...window, plan: 'paid', costUnit: 'USD', services: paidServices(input) };
  if (
    !Array.isArray(input.allowances) ||
    input.allowances.length > 64 ||
    input.services !== undefined ||
    input.costUnit !== undefined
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
    ...window,
    allowances: [...rows.values()].sort((a, b) => b.used / b.limit - a.used / a.limit),
  };
}
