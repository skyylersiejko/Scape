// Client storage for online matches (CONTRACT.md §9): the commit secret and
// the no-contest debug logs. Owner during Phase 0: `match-core`.
import type { MatchId } from '../../net/contract';
import { DEBUG_LOGS_KEPT, DEBUG_STORAGE_PREFIX, SECRET_STORAGE_PREFIX, isHex64 } from '../../net/contract';

/** The storage calls the match client needs; localStorage in the browser. */
export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  /** Every key currently stored. */
  keys(): string[];
}

/** localStorage as a KeyValueStore, or null where it is missing or unusable. Calls may still throw (quota). */
export function browserStore(): KeyValueStore | null {
  let ls: Storage;
  try {
    if (typeof localStorage === 'undefined' || localStorage === null) return null;
    ls = localStorage;
  } catch {
    return null; // disabled storage throws on access
  }
  return {
    getItem: (k) => ls.getItem(k),
    setItem: (k, v) => ls.setItem(k, v),
    removeItem: (k) => ls.removeItem(k),
    keys: () => {
      const out: string[] = [];
      for (let i = 0; i < ls.length; i++) {
        const k = ls.key(i);
        if (k !== null) out.push(k);
      }
      return out;
    },
  };
}

/** An in-memory KeyValueStore (tests, and pages without localStorage). */
export function memoryStore(initial: Record<string, string> = {}): KeyValueStore & { readonly data: Map<string, string> } {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    data,
    getItem: (k) => (data.has(k) ? data.get(k)! : null),
    setItem: (k, v) => void data.set(k, String(v)),
    removeItem: (k) => void data.delete(k),
    keys: () => [...data.keys()],
  };
}

function safely<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

/** The stored commit secret for `mid`, if it is well formed. */
export function loadSecret(store: KeyValueStore | null, mid: MatchId): string | null {
  if (!store) return null;
  const v = safely(() => store.getItem(SECRET_STORAGE_PREFIX + mid), null);
  return isHex64(v) ? v : null;
}

/** Stores the commit secret before the commit is written. False when it could not be stored. */
export function saveSecret(store: KeyValueStore | null, mid: MatchId, secret: string): boolean {
  if (!store) return false;
  return safely(() => {
    store.setItem(SECRET_STORAGE_PREFIX + mid, secret);
    return store.getItem(SECRET_STORAGE_PREFIX + mid) === secret;
  }, false);
}

/** Deletes the secret once the match has a result. */
export function forgetSecret(store: KeyValueStore | null, mid: MatchId): void {
  if (store) safely(() => store.removeItem(SECRET_STORAGE_PREFIX + mid), undefined);
}

/**
 * Saves a debug log under DEBUG_STORAGE_PREFIX + mid and deletes all but the
 * newest `kept` logs (by their `savedAt`; unreadable logs count as oldest).
 * Returns false when the log could not be stored.
 */
export function saveDebugLog(
  store: KeyValueStore | null,
  mid: MatchId,
  log: { readonly savedAt: number },
  kept: number = DEBUG_LOGS_KEPT,
): boolean {
  if (!store) return false;
  const stored = safely(() => {
    store.setItem(DEBUG_STORAGE_PREFIX + mid, JSON.stringify(log));
    return true;
  }, false);
  pruneDebugLogs(store, kept);
  return stored;
}

/** Keeps the newest `kept` debug logs. */
export function pruneDebugLogs(store: KeyValueStore, kept: number = DEBUG_LOGS_KEPT): void {
  const keys = safely(() => store.keys().filter((k) => k.startsWith(DEBUG_STORAGE_PREFIX)), [] as string[]);
  if (keys.length <= kept) return;
  const savedAt = (k: string): number => safely(() => {
    const v = JSON.parse(store.getItem(k) ?? 'null') as { savedAt?: unknown } | null;
    return typeof v?.savedAt === 'number' && Number.isFinite(v.savedAt) ? v.savedAt : Number.NEGATIVE_INFINITY;
  }, Number.NEGATIVE_INFINITY);
  const ranked = keys
    .map((k) => ({ k, at: savedAt(k) }))
    .sort((x, y) => (y.at - x.at) || (x.k < y.k ? -1 : x.k > y.k ? 1 : 0));
  for (const { k } of ranked.slice(Math.max(0, kept))) safely(() => store.removeItem(k), undefined);
}
