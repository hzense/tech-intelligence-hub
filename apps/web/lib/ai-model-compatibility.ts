import {
  quoteInsightRoutes,
  smallestCapacity,
  type InsightRoutePricing,
} from './insight-route-pricing.ts';
export type { InsightRoutePricing } from './insight-route-pricing.ts';
import { AiProbeError, openRouterModelEndpointsPath } from './ai-provider-transport.ts';

/** Provider-facing subset only. Business constraints remain in the local validator. */
export function portableJsonSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const hints: string[] = [];
  for (const [key, value] of Object.entries(schema)) {
    if (
      [
        'minLength',
        'maxLength',
        'minItems',
        'maxItems',
        'pattern',
        'format',
        'uniqueItems',
      ].includes(key)
    ) {
      hints.push(`${key}: ${String(value)}`);
    } else if (key === 'properties') {
      result[key] = Object.fromEntries(
        Object.entries(value as Record<string, Record<string, unknown>>).map(([name, child]) => [
          name,
          portableJsonSchema(child),
        ]),
      );
    } else if (key === 'items') {
      result[key] = portableJsonSchema(value as Record<string, unknown>);
    } else if (key === 'anyOf') {
      result[key] = (value as Record<string, unknown>[]).map(portableJsonSchema);
    } else if (key === 'const') {
      // String enums are portable; boolean enums are not supported by every endpoint.
      if (typeof value === 'string') result.enum = [value];
      else hints.push(`Required value: ${String(value)}`);
    } else result[key] = value;
  }
  if (hints.length) result.description = [result.description, ...hints].filter(Boolean).join('; ');
  return result;
}

/** Read-only capability discovery via the same bounded, DNS-pinned transport.
 * Never guess model families or silently downgrade JSON Schema to plain text.
 */
export async function openRouterOptions(
  baseUrl: string,
  modelId: string,
  transport: typeof fetch,
  required: 'text' | 'structured' | 'tools' | readonly ('text' | 'structured' | 'tools')[],
  budget?:
    | { inputTokens: number; outputTokens: number }
    | {
        inputTokens: number;
        outputTokens: 'provider-default';
        authorizeBudget: (outputTokens: number, pricing?: InsightRoutePricing) => Promise<void>;
      },
) {
  const isOpenRouter = new URL(baseUrl).hostname === 'openrouter.ai';
  const authorize =
    budget?.outputTokens === 'provider-default' ? budget.authorizeBudget : undefined;
  if (!isOpenRouter && !authorize) return undefined;
  const response = await transport(`${baseUrl.replace(/\/$/, '')}/models`);
  const body = (await response.json()) as { data?: unknown };
  if (!Array.isArray(body?.data)) throw new AiProbeError('invalid_response');
  const model = body.data.find((entry) => entry?.id === modelId);
  if (!model) throw new AiProbeError('invalid_model');
  const capacity = smallestCapacity(
    model.context_length,
    model.max_model_len,
    model.max_output_tokens,
    model.max_completion_tokens,
  );
  if (authorize && !isOpenRouter) {
    if (capacity === undefined) throw new Error('insight_model_capacity_unknown');
    await authorize(capacity);
    return undefined;
  }
  if (!isOpenRouter) return undefined;
  if (!Array.isArray(model.supported_parameters)) throw new AiProbeError('invalid_model');
  if (budget) {
    const topContext = model.top_provider?.context_length;
    const context =
      !authorize && Number.isSafeInteger(topContext) && topContext > 0
        ? topContext
        : model.context_length;
    const output = model.top_provider?.max_completion_tokens;
    if (
      (Number.isSafeInteger(context) &&
        context > 0 &&
        budget.inputTokens +
          (budget.outputTokens === 'provider-default' ? 1 : budget.outputTokens) >
          context) ||
      (typeof budget.outputTokens === 'number' &&
        Number.isSafeInteger(output) &&
        output > 0 &&
        budget.outputTokens > output)
    )
      throw new AiProbeError('capability_failed');
  }
  const parameters = model.supported_parameters as unknown[];
  const requirements = typeof required === 'string' ? [required] : required;
  if (
    (budget?.outputTokens !== 'provider-default' && !parameters.includes('max_tokens')) ||
    (requirements.includes('structured') &&
      (!parameters.includes('structured_outputs') || !parameters.includes('response_format'))) ||
    (requirements.includes('tools') &&
      (!parameters.includes('tools') || !parameters.includes('tool_choice')))
  )
    throw new AiProbeError('capability_failed');
  let provider: {
    require_parameters: boolean;
    only?: string[];
    max_price?: Record<string, number>;
  } = { require_parameters: true };
  if (authorize && budget) {
    const path = openRouterModelEndpointsPath(modelId);
    if (!path) throw new Error('insight_model_pricing_unknown');
    const endpointResponse = await transport(`${baseUrl.replace(/\/$/, '')}${path}`);
    const { data } = await endpointResponse.json();
    const requiredParameters = [
      ...(requirements.includes('structured') ? ['structured_outputs', 'response_format'] : []),
      ...(requirements.includes('tools') ? ['tools', 'tool_choice'] : []),
      ...(model.reasoning && parameters.includes('reasoning') ? ['reasoning'] : []),
    ];
    const quote = quoteInsightRoutes(
      data,
      modelId,
      capacity,
      budget.inputTokens,
      requiredParameters,
    );
    await authorize(quote.capacity, quote.pricing);
    provider = { ...provider, ...quote.routing };
  }
  const reasoning: Record<string, string | boolean | number> = { exclude: true };
  const info = model.reasoning;
  if (info && parameters.includes('reasoning')) {
    const efforts = info.supported_efforts;
    // Optional thinking must be disabled before considering effort levels.
    if (info.mandatory === false) {
      reasoning.enabled = false;
      return { provider, reasoning };
    }
    if (info.mandatory !== true && Array.isArray(efforts) && efforts.includes('none')) {
      reasoning.effort = 'none';
      return { provider, reasoning };
    }
    const effort = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'].find(
      (level) => efforts === null || (Array.isArray(efforts) && efforts.includes(level)),
    );
    if (effort) reasoning.effort = effort;
  }
  return { provider, reasoning };
}
