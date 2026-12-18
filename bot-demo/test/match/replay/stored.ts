// Matches as the database stores them, for the replay model's tests (not a test file): real
// secrets, their commits, the seed derived from them, and the node matches/{mid} around a log.
import type { Uid } from '../../../src/game/actions/types';
import {
  PROTOCOL_VERSION,
  type MatchHead,
  type MatchMode,
  type MatchResult,
  type MatchSetup,
} from '../../../src/net/contract';
import { commitFor, deriveSeed } from '../../../src/match/online/handshake';
import { bytesToHex, sha256Sync, utf8Bytes } from '../../../src/match/online/sha256';

/** Both players' secrets: 64 lowercase hex characters each, the same for the same tag. */
export interface Secrets {
  readonly a: string;
  readonly b: string;
}

export function secretsFor(tag: string): Secrets {
  const secret = (who: string) => bytesToHex(sha256Sync(utf8Bytes(`replay-model-${tag}-${who}`)));
  return { a: secret('a'), b: secret('b') };
}

/** The seed both clients derive from `secrets` (§6.4 step 4). */
export function seedOf(secrets: Secrets, mid: string): Promise<string> {
  return deriveSeed(secrets.a, secrets.b, mid, null);
}

export interface Picks {
  readonly [uid: string]: { readonly d: string; readonly at: number };
}

/** matches/{mid}/setup once both players have committed, revealed and picked. */
export async function setupOf(a: Uid, b: Uid, secrets: Secrets, picks: Picks, at: number): Promise<MatchSetup> {
  return {
    c: { [a]: { h: await commitFor(secrets.a, null), at: at + 100 }, [b]: { h: await commitFor(secrets.b, null), at: at + 150 } },
    r: { [a]: { s: secrets.a, at: at + 300 }, [b]: { s: secrets.b, at: at + 350 } },
    anc: { [a]: { d: picks[a].d, at: picks[a].at }, [b]: { d: picks[b].d, at: picks[b].at } },
  };
}

export interface StoredParts {
  readonly a: Uid;
  readonly b: Uid;
  readonly at: number;
  readonly mode?: MatchMode;
  readonly v?: number;
  readonly setup: MatchSetup;
  readonly head?: MatchHead | null;
  /** The actions node, or (the fuzz harness's hostile logs) [n, entry] pairs. */
  readonly actions?: unknown;
  readonly result?: MatchResult | null;
}

/** matches/{mid} as read with val(): parts that are null or absent are left out, as the database does. */
export function storedMatch(p: StoredParts): Record<string, unknown> {
  const node: Record<string, unknown> = {
    meta: { a: p.a, b: p.b, mode: p.mode ?? 'casual', v: p.v ?? PROTOCOL_VERSION, at: p.at },
    setup: p.setup,
  };
  if (p.head) node.head = p.head;
  if (p.actions !== undefined && p.actions !== null) node.actions = p.actions;
  if (p.result) node.result = p.result;
  return node;
}

/** `value` through JSON with every object's keys sorted, as the database hands a node back. */
export function sortedKeys<T>(value: T): T {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort);
    if (v === null || typeof v !== 'object') return v;
    return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort((v as Record<string, unknown>)[k])]));
  };
  return sort(JSON.parse(JSON.stringify(value))) as T;
}
