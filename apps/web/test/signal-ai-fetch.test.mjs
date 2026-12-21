import assert from 'node:assert/strict';
import test from 'node:test';
import { AiProbeError } from '../lib/ai-provider-transport.ts';
import { createSignalAiFetch } from '../lib/signal-ai-fetch.ts';

const { AbortController, Response } = globalThis;
const baseUrl = 'https://openrouter.ai/api/v1';
function transport(request, pause) {
  const controller = new AbortController();
  const waits = [];
  let lookups = 0;
  const fetch = createSignalAiFetch(
    {
      baseUrl,
      allowedHosts: ['openrouter.ai'],
      apiKey: 'synthetic-key',
      signal: controller.signal,
    },
    {
      resolve: async () => {
        lookups++;
        return [{ address: '8.8.8.8', family: 4 }];
      },
      request,
      pause: async (ms, signal) => {
        waits.push(ms);
        await pause?.(controller, signal);
      },
    },
  );
  return { fetch, waits, attempts: () => lookups };
}
test('catalog retries are bounded, recheck DNS and do not consume a model attempt', async () => {
  let n = 0;
  const h = transport(async ({ method }) => {
    assert.equal(method, 'GET');
    if (++n === 1) throw new AiProbeError('network_error');
    if (n === 2) return new Response('unavailable', { status: 503 });
    return Response.json({ data: [] });
  });
  assert.deepEqual(await (await h.fetch(baseUrl + '/models')).json(), { data: [] });
  assert.equal(h.attempts(), 3);
  assert.deepEqual(h.waits, [2000, 6000]);
});
test('catalog respects long retry headers even when the response is not JSON', async () => {
  for (const status of [429, 503]) {
    const h = transport(
      async () => new Response('busy', { status, headers: { 'retry-after': '90' } }),
    );
    await assert.rejects(h.fetch(baseUrl + '/models'), { code: 'provider_rejected' });
    assert.equal(h.attempts(), 1);
    assert.deepEqual(h.waits, []);
  }
});
test('cancellation during the original timeout prevents the next attempt', async () => {
  const h = transport(
    async () => Response.json({ error: { code: 429 } }, { status: 429 }),
    (controller, signal) => {
      controller.abort();
      assert.equal(signal.aborted, true);
    },
  );
  await assert.rejects(h.fetch(baseUrl + '/chat/completions', { method: 'POST', body: '{}' }), {
    code: 'timeout',
  });
  assert.equal(h.attempts(), 1);
});
