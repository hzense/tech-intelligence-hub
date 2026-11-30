import { start } from 'workflow/api';
import { readScheduledPage } from '@/lib/server/automation-schedule';
import { automationScheduleWorkflow } from '@/workflows/automation-schedule';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;
export async function GET(request: Request) {
  const token = process.env.CRON_SECRET;
  if (!token || token.length < 24 || request.headers.get('authorization') !== `Bearer ${token}`)
    return new Response(null, { status: 401 });
  try {
    const cutoff = new Date().toISOString();
    const page = await readScheduledPage(cutoff, null);
    const headers = { 'Cache-Control': 'private, no-store' };
    if (!page.configs.length) return Response.json({ dispatched: 0, failed: 0 }, { headers });
    const run = await start(automationScheduleWorkflow, [cutoff, page]);
    return Response.json(
      { status: 'accepted', schedulerRunId: run.runId },
      { status: 202, headers },
    );
  } catch {
    return Response.json(
      { error: 'unavailable' },
      { status: 503, headers: { 'Cache-Control': 'private, no-store' } },
    );
  }
}
