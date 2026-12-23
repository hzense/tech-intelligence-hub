import { AiProbeError, openRouterModelEndpointsPath } from './ai-provider-transport.ts';
import { discoveryOutputTokens } from './source-discovery-core.ts';
import { discoveryInputTokens } from './source-discovery-plan.ts';

const requiredParameters = [
  'tools',
  'tool_choice',
  'response_format',
  'structured_outputs',
  'max_tokens',
];

function fits(limit: unknown, minimum: number) {
  return (
    limit == null || (typeof limit === 'number' && Number.isSafeInteger(limit) && limit >= minimum)
  );
}

function supportsForcedSearch(value: unknown, modelId: string): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const route = value as Record<string, unknown>;
  const choice = route.supports_tool_choice;
  const parameters = route.supported_parameters;
  return (
    (route.model_id == null || route.model_id === modelId) &&
    route.service_tier == null &&
    (route.status == null || route.status === 0 || route.status === -2) &&
    choice !== null &&
    typeof choice === 'object' &&
    'required' in choice &&
    choice.required === true &&
    Array.isArray(parameters) &&
    requiredParameters.every((name) => parameters.includes(name)) &&
    fits(route.context_length, discoveryInputTokens + discoveryOutputTokens) &&
    fits(route.max_prompt_tokens, discoveryInputTokens) &&
    fits(route.max_completion_tokens, discoveryOutputTokens)
  );
}

/** A model listing tool_choice may only accept auto. Require positive endpoint
 * evidence for this combination of search and structured output. */
export async function discoveryToolChoice(
  baseUrl: string,
  modelId: string,
  transport: typeof fetch,
): Promise<'required' | 'auto'> {
  const path = openRouterModelEndpointsPath(modelId);
  const base = baseUrl.replace(/\/$/, '');
  if (!path || base !== 'https://openrouter.ai/api/v1') return 'auto';
  try {
    const response = await transport(`${base}${path}`);
    if (!response.ok) throw new AiProbeError('provider_rejected', response.status);
    const { data } = await response.json();
    return data?.id === modelId &&
      Array.isArray(data.endpoints) &&
      data.endpoints.some((route: unknown) => supportsForcedSearch(route, modelId))
      ? 'required'
      : 'auto';
  } catch (error) {
    // Missing metadata can be tolerated. Never send a paid request after a
    // credential, quota or rate-limit refusal on the same connection.
    if (error instanceof AiProbeError && [401, 402, 403, 429].includes(error.httpStatus ?? 0))
      throw error;
    return 'auto';
  }
}
