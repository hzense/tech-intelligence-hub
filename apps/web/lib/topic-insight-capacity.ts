import { isValidAiModelId } from '../../../packages/database/src/ai-model-id.mjs';

export interface InsightModelCapacity {
  connectionId: string;
  connectionRevision: number;
  modelId: string;
  maxOutputTokens: number;
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const keys = ['connectionId', 'connectionRevision', 'modelId', 'maxOutputTokens'];

/** Server-owned capacity declarations are budget bounds, never request parameters. */
export function parseInsightModelCapacities(raw: string | undefined): InsightModelCapacity[] {
  if (raw === undefined || raw === '') return [];
  if (typeof raw !== 'string' || raw.length > 16_384)
    throw new Error('invalid_insight_configuration');
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error('invalid_insight_configuration');
  }
  if (!Array.isArray(value) || value.length > 50) throw new Error('invalid_insight_configuration');
  const seen = new Set<string>();
  return value.map((entry) => {
    if (
      !entry ||
      typeof entry !== 'object' ||
      Array.isArray(entry) ||
      Object.keys(entry).length !== keys.length ||
      keys.some((key) => !Object.hasOwn(entry, key))
    )
      throw new Error('invalid_insight_configuration');
    const item = entry as Record<string, unknown>;
    if (
      typeof item.connectionId !== 'string' ||
      !uuid.test(item.connectionId) ||
      !Number.isSafeInteger(item.connectionRevision) ||
      (item.connectionRevision as number) < 1 ||
      (item.connectionRevision as number) > 2_147_483_647 ||
      !isValidAiModelId(item.modelId) ||
      !Number.isSafeInteger(item.maxOutputTokens) ||
      (item.maxOutputTokens as number) < 1
    )
      throw new Error('invalid_insight_configuration');
    const capacity = item as unknown as InsightModelCapacity;
    const identity = JSON.stringify([
      capacity.connectionId,
      capacity.connectionRevision,
      capacity.modelId,
    ]);
    if (seen.has(identity)) throw new Error('invalid_insight_configuration');
    seen.add(identity);
    return capacity;
  });
}

export function readInsightModelCapacity(
  raw: string | undefined,
  connectionId: string,
  connectionRevision: number,
  modelId: string,
): number | undefined {
  return parseInsightModelCapacities(raw).find(
    (capacity) =>
      capacity.connectionId === connectionId &&
      capacity.connectionRevision === connectionRevision &&
      capacity.modelId === modelId,
  )?.maxOutputTokens;
}
