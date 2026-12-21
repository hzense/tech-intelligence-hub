import { setTimeout as wait } from 'node:timers/promises';
import { AiProbeError, createPinnedAiFetch } from './ai-provider-transport.ts';

type Options = Parameters<typeof createPinnedAiFetch>[0];
export type SignalAiDependencies = NonNullable<Parameters<typeof createPinnedAiFetch>[1]> & {
  pause?: (ms: number, signal: AbortSignal) => Promise<void>;
};

export function confirmedRefusal(error: AiProbeError) {
  return (
    error.code === 'provider_rejected' &&
    error.rejectionConfirmed === true &&
    !error.providerCostMicrousd &&
    !error.inputTokens &&
    !error.outputTokens
  );
}

// Only discovery and signal extraction opt in. Never replay a completed model
// response or a POST whose execution or billing is ambiguous.
export function createSignalAiFetch(
  config: Options,
  dependencies: SignalAiDependencies = {},
  canRetry?: () => Promise<boolean>,
): typeof fetch {
  const request = createPinnedAiFetch(
    { ...config, captureRejectionDiagnostics: true },
    dependencies,
  );
  const pause = dependencies.pause ?? ((ms, signal) => wait(ms, undefined, { signal }));
  return async (url, init) => {
    const signal = init?.signal ? AbortSignal.any([config.signal, init.signal]) : config.signal;
    const catalog = (init?.method ?? 'GET') === 'GET';
    for (let attempt = 0; ; attempt++) {
      if (signal.aborted) throw new AiProbeError('timeout');
      try {
        return await request(url, init);
      } catch (error) {
        if (!(error instanceof AiProbeError) || attempt >= 2 || signal.aborted) throw error;
        const limited = error.code === 'provider_rejected' && error.httpStatus === 429;
        const transient = catalog
          ? limited ||
            error.code === 'dns_failed' ||
            error.code === 'network_error' ||
            (error.code === 'provider_rejected' && (error.httpStatus ?? 0) >= 500)
          : limited && confirmedRefusal(error);
        if (!transient) throw error;
        const delay = Math.max(error.retryAfterMs ?? 0, attempt === 0 ? 2000 : 6000);
        if (delay > 15000) throw error;
        console.info('signal_request_retry', {
          stage: catalog ? 'catalog' : 'rate_limited',
          retry: attempt + 1,
          delay,
        });
        // The original timeout, pinned target policy and budget apply to every attempt.
        await pause(delay, signal).catch(() => {
          throw error;
        });
        // A cancellation, lost lease or failed read during backoff must not
        // send another request. Retain the previous provider receipt.
        if (canRetry && (signal.aborted || !(await canRetry().catch(() => false)))) throw error;
      }
    }
  };
}
