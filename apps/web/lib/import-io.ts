import {
  readImportFetchDiagnostic,
  type ImportFetchDiagnostic,
} from '../../../packages/ingestion/src/import-fetch-diagnostic.mjs';
export type { ImportFetchDiagnostic } from '../../../packages/ingestion/src/import-fetch-diagnostic.mjs';

export class ImportIOError extends Error {
  readonly code: string;
  readonly diagnostic: ImportFetchDiagnostic | undefined;
  constructor(code: string, diagnostic?: ImportFetchDiagnostic) {
    super(code);
    this.code = code;
    this.diagnostic = diagnostic;
  }
}
/** Never forward arbitrary exception properties, messages, URLs, headers or response bodies. */
export function importFetchDiagnostic(error: unknown): ImportFetchDiagnostic | undefined {
  if (!(error instanceof ImportIOError) || error.code !== 'fetch_failed') return undefined;
  return readImportFetchDiagnostic(error.diagnostic);
}
/** Limits apply to actual bytes, including absent or dishonest Content-Length. */
export async function readImportBytes(
  stream: ReadableStream<Uint8Array> | null,
  limit: number,
  timeout = 15000,
): Promise<Buffer> {
  if (!stream) throw new ImportIOError('invalid_request');
  const reader = stream.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      void reader.cancel().catch(() => {});
      reject(new ImportIOError('limit_exceeded'));
    }, timeout);
  });
  try {
    return await Promise.race([
      expired,
      (async () => {
        const chunks: Uint8Array[] = [];
        let size = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > limit) throw new ImportIOError('limit_exceeded');
          if (value.byteLength) chunks.push(value);
        }
        return Buffer.concat(chunks);
      })(),
    ]);
  } finally {
    clearTimeout(timer);
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
export async function readBoundedJSON(request: Request, limit: number): Promise<unknown> {
  const length = request.headers.get('content-length');
  if (length !== null && !/^\d+$/.test(length)) throw new ImportIOError('invalid_request');
  if (length !== null && Number(length) > limit) throw new ImportIOError('limit_exceeded');
  try {
    const bytes = await readImportBytes(request.body, limit, 10000);
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch (error) {
    if (error instanceof ImportIOError) throw error;
    throw new ImportIOError('invalid_request');
  }
}
export async function readImportJSON(request: Request, limit = 262144): Promise<unknown> {
  if (request.headers.get('content-type')?.split(';')[0] !== 'application/json')
    throw new ImportIOError('invalid_request');
  return readBoundedJSON(request, limit);
}
export const importHeaders = {
  'Cache-Control': 'private, no-store, max-age=0',
  'X-Robots-Tag': 'noindex, nofollow',
  'Referrer-Policy': 'no-referrer',
};
export function importResponse(value: unknown, status = 200) {
  return Response.json(value, { status, headers: importHeaders });
}
