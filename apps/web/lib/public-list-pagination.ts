import { Buffer } from 'node:buffer';

export const signalStreamPageSize = 24;
export const resourceDirectoryPageSize = 12;
export interface SignalStreamAnchor {
  date: string;
  id: string;
}
type SignalKey = { occurred_at: string; id: string };

export function compareSignalKeys(left: SignalKey, right: SignalKey) {
  return (
    Date.parse(right.occurred_at) - Date.parse(left.occurred_at) ||
    (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
  );
}

export function decodeSignalCursor(value?: string | string[]): SignalStreamAnchor | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'string' && value.length <= 360 && /^[\w-]+$/.test(value)) {
    try {
      const [date, id] = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
      if (
        typeof date === 'string' &&
        /^(?!0000)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(date) &&
        new Date(date).toISOString() === date &&
        typeof id === 'string' &&
        id.length <= 200 &&
        /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) &&
        encodeSignalCursor({ occurred_at: date, id }) === value
      )
        return { date, id };
    } catch {
      /* Malformed public links have no valid position. */
    }
  }
  throw new RangeError('Invalid signal page');
}

function encodeSignalCursor(row: SignalKey) {
  return Buffer.from(JSON.stringify([new Date(row.occurred_at).toISOString(), row.id])).toString(
    'base64url',
  );
}

export function signalStreamPage<T extends SignalKey>(window: T[]) {
  const entries = window.slice(0, signalStreamPageSize);
  return {
    entries,
    nextCursor:
      window.length > entries.length ? encodeSignalCursor(entries[entries.length - 1]!) : undefined,
  };
}

export function legacySignalPage<T extends SignalKey>(
  signals: readonly T[],
  anchor?: SignalStreamAnchor,
) {
  const key = anchor && { occurred_at: anchor.date, id: anchor.id };
  return signalStreamPage(
    signals.filter((row) => !key || compareSignalKeys(row, key) > 0).sort(compareSignalKeys),
  );
}

export function resourcePage<T>(entries: T[], requested?: string | string[]) {
  const pages = Math.max(1, Math.ceil(entries.length / resourceDirectoryPageSize));
  const number =
    typeof requested === 'string' && /^[1-9]\d{0,8}$/.test(requested)
      ? Math.min(Number(requested), pages)
      : 1;
  return {
    entries: entries.slice(
      (number - 1) * resourceDirectoryPageSize,
      number * resourceDirectoryPageSize,
    ),
    number,
    pages,
    total: entries.length,
  };
}
