// The rows of a match, read once for everybody: is this a match's meta, is this its head, and
// what does the server itself have.
import { MATCH_MODES, isUid, matchPath, type MatchHead, type MatchId, type MatchMeta } from './contract';
import type { FirebaseClient } from './firebase';
import { isObject } from './rows';

const numbers = (row: Record<string, unknown>, keys: readonly string[]): boolean => keys.every((k) => Number.isFinite(row[k]));
const texts = (row: Record<string, unknown>, keys: readonly string[]): boolean => keys.every((k) => typeof row[k] === 'string');

/** matches/{mid}/meta, or null for anything else: two players, the time, a known mode, and a ranked match's stakes. */
export function metaOf(v: unknown): MatchMeta | null {
  if (!isObject(v) || !isUid(v.a) || !isUid(v.b) || v.a === v.b || !numbers(v, ['at'])) return null;
  if (!(MATCH_MODES as readonly unknown[]).includes(v.mode)) return null;
  if (v.mode === 'ranked' && !(numbers(v, ['sa', 'sb', 'ra', 'rb', 'ga', 'gb']) && typeof v.pl === 'boolean')) return null;
  return v as unknown as MatchMeta;
}

/** matches/{mid}/head, or null for anything else. */
export function headOf(v: unknown): MatchHead | null {
  if (!isObject(v) || !numbers(v, ['seq', 'at', 'na', 'nb', 'ws']) || !texts(v, ['by', 'toAct', 'h'])) return null;
  return v as unknown as MatchHead;
}

/**
 * One child of matches/{mid} as the server has it. A plain get() answers from what a running
 * listener last heard, this page's own unanswered writes included; no listener covers this query
 * at the match's root, so the server answers it.
 */
export async function fromServer(client: FirebaseClient, mid: MatchId, key: 'meta' | 'head' | 'result'): Promise<unknown> {
  const db = client.sdk.database;
  const child = db.query(db.ref(client.db, matchPath(mid)), db.orderByKey(), db.equalTo(key));
  return (await db.get(child)).child(key).val();
}
