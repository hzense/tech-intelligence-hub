import { getAdminSession, getAdminOrigin } from '@/lib/server/admin-auth';
import { vercelUsageStore } from '@/lib/server/vercel-usage';
import { createVercelUsageHandler } from '@/lib/vercel-usage-handlers';

export const runtime = 'nodejs';
export const POST = createVercelUsageHandler(
  { authenticate: getAdminSession, origin: getAdminOrigin },
  vercelUsageStore,
);
