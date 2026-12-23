import { vercelUsageStore } from '@/lib/server/vercel-usage';
import { createVercelUsageHandler } from '@/lib/vercel-usage-handlers';

export const runtime = 'nodejs';
export const POST = createVercelUsageHandler(
  { secret: () => process.env.HZENSE_VERCEL_USAGE_CRON_SECRET },
  vercelUsageStore,
);
