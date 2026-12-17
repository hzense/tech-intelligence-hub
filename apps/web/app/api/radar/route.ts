import { getPublicRadarModel } from '@/lib/server/public-radar';
import { radarDetail, radarSummary } from '@/lib/radar-public-view';
import { parseRadarRequest, RadarRequestError } from '@/lib/radar-request';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const headers = { 'Cache-Control': 'no-store' };
  try {
    const { asOf, range, selection } = parseRadarRequest(new URL(request.url).searchParams);
    const model = await getPublicRadarModel(
      asOf,
      range,
      selection?.withTopic ? null : selection?.topic,
      selection?.after,
      selection ?? {},
    );
    const result = selection
      ? radarDetail(model, range, selection.topic, selection.after, selection)
      : radarSummary(model, range);
    return result
      ? Response.json(result, { headers })
      : Response.json({ message: '该热点已无公开事件，请重新选择。' }, { status: 404, headers });
  } catch (error) {
    if (error instanceof RadarRequestError)
      return Response.json({ message: error.message }, { status: 400, headers });
    return Response.json({ message: '雷达暂时无法读取，请重试。' }, { status: 503, headers });
  }
}
