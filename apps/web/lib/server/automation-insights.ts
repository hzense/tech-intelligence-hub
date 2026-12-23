import 'server-only';
import { insightReaderPool } from './automation-store-access';
export interface PublishedTopicInsight {
  id: string;
  result: unknown;
  published_at: string;
}

async function readPublishedTopicInsights(
  sql: string,
  parameters: readonly (string | string[])[] = [],
): Promise<PublishedTopicInsight[]> {
  if (process.env.HZENSE_TOPIC_INSIGHTS_ENABLED !== '1') return [];
  let client;
  try {
    client = await insightReaderPool.connect();
    await client.query('BEGIN READ ONLY');
    await client.query('SET LOCAL search_path=pg_catalog,pg_temp');
    await client.query("SET LOCAL statement_timeout='5s'");
    const rows = (await client.query(sql, [...parameters])).rows;
    await client.query('COMMIT');
    return rows.map((row) => ({ ...row, published_at: new Date(row.published_at).toISOString() }));
  } catch {
    await client?.query('ROLLBACK').catch(() => undefined);
    // An enabled reader failure is an outage, not evidence that no reports
    // exist. Do not silently render an apparently empty public catalog.
    throw new Error('published_insights_unavailable');
  } finally {
    client?.release();
  }
}

export async function getPublishedTopicInsights(): Promise<PublishedTopicInsight[]> {
  // Never silently hide older published reports from the public catalog.
  return readPublishedTopicInsights(
    'SELECT id,result,published_at FROM public.published_topic_insights ORDER BY published_at DESC,id',
  );
}

// This only narrows the candidate reports. Every input (including those
// outside the requested resource) still has to pass currentInsight validation.
export async function getRelatedPublishedTopicInsights(ids: string[]) {
  if (!ids.length) return [];
  return readPublishedTopicInsights(
    `SELECT id,result,published_at FROM public.published_topic_insights
     WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(
       CASE WHEN jsonb_typeof(result->'inputs')='array' THEN result->'inputs' ELSE '[]'::jsonb END
     ) AS input(item) WHERE item->>'id' = ANY($1::text[]))`,
    [ids],
  );
}

export async function getPublishedTopicInsight(id: string) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return null;
  return (
    (
      await readPublishedTopicInsights(
        'SELECT id,result,published_at FROM public.published_topic_insights WHERE id=$1 LIMIT 1',
        [id],
      )
    )[0] ?? null
  );
}
