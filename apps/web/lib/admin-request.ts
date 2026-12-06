export function matchesAdminOrigin(request: Request, origin: string | undefined): boolean {
  // Next can reconstruct an internal URL, so compare the received Host with the configured origin.
  if (!origin || request.headers.get('host') !== new URL(origin).host) return false;
  const site = request.headers.get('sec-fetch-site');
  if (site !== null && site !== 'same-origin') return false;
  const incoming = request.headers.get('origin');
  return incoming === origin || (request.method === 'GET' && incoming === null);
}

export function isLowercaseUuid(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
}

export function parseCandidateQuery(params: URLSearchParams) {
  const runId = params.get('runId');
  const index = params.get('candidateIndex') ?? '';
  if (params.size !== 2 || !isLowercaseUuid(runId) || !/^[0-4]$/.test(index)) return null;
  return { runId, candidateIndex: Number(index) };
}
