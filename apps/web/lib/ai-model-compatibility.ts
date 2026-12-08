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

function smallestCapacity(...values: unknown[]): number | undefined {
  const valid = values.filter(
    (value): value is number =>
      typeof value === 'number' && Number.isSafeInteger(value) && value > 0,
  );
  return valid.length ? Math.min(...valid) : undefined;
}

async function reportOutputBudget(
  modelCapacity: number | undefined,
  check: (tokens: number) => void,
  endpointUrl: string | undefined,
  modelId: string,
  transport: typeof fetch,
) {
  if (modelCapacity !== undefined) {
    try {
      check(modelCapacity);
      return;
    } catch (error) {
      if (!endpointUrl || !(error instanceof Error) || error.message !== 'budget_exceeded')
        throw error;
    }
  }
  // Only refine a missing or unaffordable model-wide bound. Include every
  // route, since the paid request does not pin the provider or forbid fallback.
  const unavailable =
    modelCapacity === undefined ? 'insight_model_capacity_unknown' : 'budget_exceeded';
  if (!endpointUrl) throw new Error(unavailable);
  const response = await transport(endpointUrl);
  const { data } = await response.json();
  if (data?.id !== modelId || !Array.isArray(data.endpoints) || !data.endpoints.length)
    throw new Error(unavailable);
  let max = 0;
  for (const endpoint of data.endpoints) {
    if (endpoint?.model_id != null && endpoint.model_id !== modelId) throw new Error(unavailable);
    const capacity = smallestCapacity(
      endpoint?.max_completion_tokens,
      endpoint?.context_length,
      modelCapacity,
    );
    if (capacity === undefined) throw new Error(unavailable);
    max = Math.max(max, capacity);
  }
  check(max);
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
        checkOutputBudget?: (outputTokens: number) => void;
      },
) {
  const isOpenRouter = new URL(baseUrl).hostname === 'openrouter.ai';
  const checkCapacity =
    budget?.outputTokens === 'provider-default' ? budget.checkOutputBudget : undefined;
  if (!isOpenRouter && !checkCapacity) return undefined;
  const response = await transport(`${baseUrl.replace(/\/$/, '')}/models`);
  const body = (await response.json()) as { data?: unknown };
  if (!Array.isArray(body?.data)) throw new AiProbeError('invalid_response');
  const model = body.data.find((entry) => entry?.id === modelId);
  if (!model) throw new AiProbeError('invalid_model');
  if (checkCapacity) {
    // Use model-wide limits: a router may send the request to a different
    // endpoint from the one described by top_provider. Estimated input is
    // deliberately not subtracted from the provider's context window.
    const capacity = smallestCapacity(
      model.context_length,
      model.max_model_len,
      model.max_output_tokens,
      model.max_completion_tokens,
    );
    const endpointPath = isOpenRouter ? openRouterModelEndpointsPath(modelId) : undefined;
    await reportOutputBudget(
      capacity,
      checkCapacity,
      endpointPath ? `${baseUrl.replace(/\/$/, '')}${endpointPath}` : undefined,
      modelId,
      transport,
    );
  }
  if (!isOpenRouter) return undefined;
  if (!Array.isArray(model.supported_parameters)) throw new AiProbeError('invalid_model');
  if (budget) {
    const topContext = model.top_provider?.context_length;
    const context =
      Number.isSafeInteger(topContext) && topContext > 0 ? topContext : model.context_length;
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
  const reasoning: Record<string, string | boolean | number> = { exclude: true };
  const info = model.reasoning;
  if (info && parameters.includes('reasoning')) {
    const efforts = info.supported_efforts;
    // Optional thinking must be disabled before considering effort levels.
    if (info.mandatory === false) {
      reasoning.enabled = false;
      return { provider: { require_parameters: true }, reasoning };
    }
    if (info.mandatory !== true && Array.isArray(efforts) && efforts.includes('none')) {
      reasoning.effort = 'none';
      return { provider: { require_parameters: true }, reasoning };
    }
    const effort = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'].find(
      (level) => efforts === null || (Array.isArray(efforts) && efforts.includes(level)),
    );
    if (effort) reasoning.effort = effort;
  }
  return { provider: { require_parameters: true }, reasoning };
}
