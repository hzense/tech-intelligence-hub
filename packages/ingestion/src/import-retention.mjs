// Temporary originals only; the worker deletes on completion/failure. This is the
// fallback read cutoff for abandoned uploads or interrupted cleanup, not archival retention.
export const IMPORT_RETENTION_MS = 24 * 60 * 60 * 1000;
export function originalExpired(uploadedAt, now = Date.now()) {
  if (
    !(uploadedAt instanceof Date) &&
    typeof uploadedAt !== 'number' &&
    typeof uploadedAt !== 'string'
  )
    throw new Error('invalid_retention_time');
  const time = new Date(uploadedAt).getTime();
  // The Blob SDK constructs Date objects even from null or boolean timestamps.
  if (!Number.isFinite(time) || time <= 1 || !Number.isFinite(now))
    throw new Error('invalid_retention_time');
  return time + IMPORT_RETENTION_MS <= now;
}
export function assertImportStore(token, storeId) {
  if (
    typeof storeId !== 'string' ||
    !/^[a-zA-Z0-9]+$/.test(storeId) ||
    typeof token !== 'string' ||
    !token.startsWith(`vercel_blob_rw_${storeId}_`)
  )
    throw new Error('import_store_mismatch');
}
