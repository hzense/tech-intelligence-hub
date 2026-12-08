/** OpenRouter publishes token prices in USD/token; our ledger uses micro-USD/million tokens. */
export interface InsightRoutePricing {
  inputMicrousdPerMillion: number;
  outputMicrousdPerMillion: number;
  requestMicrousd: number;
}

type JsonObject = Record<string, unknown>;
function object(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function priceUnits(value: unknown, decimals: number): number | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const match = /^(\d{1,15})(?:\.(\d{1,24}))?(?:e([+-]?\d{1,2}))?$/i.exec(String(value));
  if (!match) return undefined;
  const [, whole, fraction = '', exponent = '0'] = match;
  const digits = BigInt(whole! + fraction);
  const shift = decimals + Number(exponent) - fraction.length;
  const power = 10n ** BigInt(Math.abs(shift));
  const result = shift >= 0 ? digits * power : (digits + power - 1n) / power;
  return result <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(result) : undefined;
}

// Overrides can change during generation (time-of-day tiers) or at a different
// prompt size. Bound every published tier, regardless of its qualifiers.
function textPricing(value: unknown): InsightRoutePricing | undefined {
  if (!object(value) || value.prompt == null || value.completion == null) return undefined;
  if (value.overrides !== undefined && !Array.isArray(value.overrides)) return undefined;
  const rates = { inputMicrousdPerMillion: 0, outputMicrousdPerMillion: 0, requestMicrousd: 0 };
  for (const tier of [value, ...(value.overrides ?? [])]) {
    if (!object(tier)) return undefined;
    for (const [field, raw] of Object.entries(tier)) {
      let key: keyof typeof rates;
      if (
        ['prompt', 'input_cache_read', 'input_cache_write', 'input_cache_write_1h'].includes(field)
      )
        key = 'inputMicrousdPerMillion';
      else if (field === 'completion' || field === 'internal_reasoning')
        key = 'outputMicrousdPerMillion';
      else if (field === 'request') key = 'requestMicrousd';
      else if (
        [
          'discount',
          'min_prompt_tokens',
          'max_prompt_tokens',
          'utc_start',
          'utc_end',
          'image',
          'image_output',
          'audio',
          'audio_output',
          'input_audio_cache',
          'web_search',
        ].includes(field)
      )
        continue;
      else if (tier === value && field === 'overrides') continue;
      // A new billable unit cannot be assumed free for a text-only request.
      else if (priceUnits(raw, 12) === 0) continue;
      else return undefined;
      const units = priceUnits(raw, key === 'requestMicrousd' ? 6 : 12);
      if (units === undefined) return undefined;
      rates[key] = Math.max(rates[key], units);
    }
  }
  return rates;
}

export function smallestCapacity(...values: unknown[]): number | undefined {
  const valid = values.filter(
    (value): value is number =>
      typeof value === 'number' && Number.isSafeInteger(value) && value > 0,
  );
  return valid.length ? Math.min(...valid) : undefined;
}

export function quoteInsightRoutes(
  data: unknown,
  id: string,
  modelCapacity: number | undefined,
  inputTokens: number,
  parameters: string[],
) {
  if (
    !object(data) ||
    data.id !== id ||
    !Array.isArray(data.endpoints) ||
    !data.endpoints.length ||
    !Number.isSafeInteger(inputTokens) ||
    inputTokens < 1
  )
    throw new Error('insight_model_pricing_unknown');
  const endpoints: JsonObject[] = [];
  for (const endpoint of data.endpoints) {
    if (
      !object(endpoint) ||
      (endpoint.model_id !== undefined && endpoint.model_id !== null && endpoint.model_id !== id) ||
      typeof endpoint.tag !== 'string' ||
      !/^[a-z0-9][a-z0-9.-]*(?:\/[a-z0-9][a-z0-9.-]*){0,3}$/.test(endpoint.tag)
    )
      throw new Error('insight_model_pricing_unknown');
    endpoints.push(endpoint);
  }
  const tags = endpoints.map((endpoint) => endpoint.tag as string);
  const quotes = endpoints.map((endpoint) => {
    const context = smallestCapacity(endpoint.context_length);
    const inputLimit = smallestCapacity(endpoint.max_prompt_tokens);
    const capacity = smallestCapacity(endpoint.max_completion_tokens, context, modelCapacity);
    const pricing = textPricing(endpoint.pricing);
    return capacity !== undefined && pricing
      ? { capacity, pricing, context, inputLimit }
      : undefined;
  });
  const routes = endpoints.flatMap((endpoint, index) => {
    const tag = tags[index]!;
    if (
      endpoint.service_tier != null ||
      (endpoint.status != null && endpoint.status !== 0 && endpoint.status !== -2)
    )
      return [];
    const supported = endpoint.supported_parameters;
    const candidate = quotes[index];
    if (
      !candidate ||
      !Array.isArray(supported) ||
      parameters.some((p) => !supported.includes(p)) ||
      (candidate.context !== undefined && inputTokens >= candidate.context) ||
      (candidate.inputLimit !== undefined && inputTokens > candidate.inputLimit)
    )
      return [];
    // A provider or variant slug can also select its descendants. Include their
    // cost envelopes, even for tier endpoints, before adding this slug to 'only'.
    let capacity = candidate.capacity;
    const pricing = { ...candidate.pricing };
    for (const [i, other] of tags.entries()) {
      if (i === index || !(other === tag || other.startsWith(`${tag}/`))) continue;
      const child = quotes[i];
      if (!child) return [];
      capacity = Math.max(capacity, child.capacity);
      pricing.inputMicrousdPerMillion = Math.max(
        pricing.inputMicrousdPerMillion,
        child.pricing.inputMicrousdPerMillion,
      );
      pricing.outputMicrousdPerMillion = Math.max(
        pricing.outputMicrousdPerMillion,
        child.pricing.outputMicrousdPerMillion,
      );
      pricing.requestMicrousd = Math.max(pricing.requestMicrousd, child.pricing.requestMicrousd);
    }
    const cost =
      BigInt(inputTokens) * BigInt(pricing.inputMicrousdPerMillion) +
      BigInt(capacity) * BigInt(pricing.outputMicrousdPerMillion) +
      1_000_000n * BigInt(pricing.requestMicrousd);
    return [{ tag, capacity, pricing, cost }];
  });
  if (!routes.length) throw new Error('insight_model_pricing_unknown');
  const best = routes.reduce((a, b) => (a.cost <= b.cost ? a : b));
  const pricing = best.pricing;
  // Retain every equivalent or cheaper compatible fallback covered by ONE authorization.
  const only = routes
    .filter(
      (r) =>
        r.capacity <= best.capacity &&
        r.pricing.inputMicrousdPerMillion <= pricing.inputMicrousdPerMillion &&
        r.pricing.outputMicrousdPerMillion <= pricing.outputMicrousdPerMillion &&
        r.pricing.requestMicrousd <= pricing.requestMicrousd,
    )
    .map((r) => r.tag);
  return {
    capacity: best.capacity,
    pricing,
    routing: {
      only,
      max_price: {
        prompt: pricing.inputMicrousdPerMillion / 1_000_000,
        completion: pricing.outputMicrousdPerMillion / 1_000_000,
        request: pricing.requestMicrousd / 1_000_000,
      },
    },
  };
}
