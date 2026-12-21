// Emulator plumbing for the match-resilience suite (not a test file).
//
// Project demo-scape-match-res only (or the demo-scape- project that
// MATCH_RES_PROJECT_ID names, e.g. to run beside another worktree): its RTDB
// namespace is <project>-default-rtdb, and the REAL generated rules
// (buildRulesText with the given limits) are loaded into it over REST and read
// back to check. Players are anonymous guests on their own Node Firebase
// clients (memory persistence), created one after the other; writes stay
// sequential, from at most two clients (bursts crash a shared namespace).
import { setTimeout as sleep } from 'node:timers/promises';
import { setLogLevel } from 'firebase/app';
import type { GameAction } from '../../../src/game/actions/types';
import { buildRulesText } from '../../../tools/rules/lib/rules.mjs';
import {
  createFirebaseClient, deleteFirebaseClient, resolveOnlineConfig, type EmulatorConfig, type FirebaseClient, type OnlineConfig,
} from '../../../src/net/firebase';
import { ensureGuest } from '../../../src/net/auth';
import { casualJoinUpdate, queueStampPath } from '../../../src/net/matchmaking';
import { startPresence, type PresenceHandle } from '../../../src/net/presence';
import {
  activePath, pairUpdate, presencePath, queueEntryPath, type Limits, type MatchNode,
} from '../../../src/net/contract';
import { memoryStore } from '../../../src/net/store';
import { OnlineMatchSession, type OnlineMatchSessionOptions } from '../../../src/match/online/session';
import type { SubmitResult } from '../../../src/match/online/types';

// The SDK logs every refused write as a warning; the early claims expect refusals.
setLogLevel('error');

export const DB_HOST = process.env.FIREBASE_DATABASE_EMULATOR_HOST ?? '';
export const AUTH_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST ?? '127.0.0.1:9199';
export const PROJECT_ID = projectId(process.env.MATCH_RES_PROJECT_ID);
export const NS = `${PROJECT_ID}-default-rtdb`;

/** demo-scape-match-res, or the override: a demo-scape- project id, so never a real project. */
function projectId(override: string | undefined): string {
  if (override === undefined || override === '') return 'demo-scape-match-res';
  if (!/^demo-scape-[a-z0-9-]{1,34}$/.test(override)) {
    throw new Error(`MATCH_RES_PROJECT_ID must be a demo-scape- project id, not ${JSON.stringify(override)}`);
  }
  return override;
}

export function emulatorConfig(): EmulatorConfig {
  const [dbHost, dbPort] = DB_HOST.split(':');
  const [authHost, authPort] = AUTH_HOST.split(':');
  if (dbHost !== authHost) throw new Error('auth and database emulators must share a host for these tests');
  const resolved = resolveOnlineConfig({
    VITE_FB_MODE: 'emulator',
    VITE_FB_PROJECT_ID: PROJECT_ID,
    VITE_FB_EMULATOR_HOST: dbHost,
    VITE_FB_DATABASE_PORT: dbPort,
    VITE_FB_AUTH_PORT: authPort,
  });
  if (!resolved.ok) throw new Error(resolved.reason);
  if (resolved.config.mode !== 'emulator') throw new Error('these tests need the emulators');
  if (resolved.config.namespace !== NS) throw new Error(`unexpected namespace ${resolved.config.namespace}`);
  return resolved.config;
}

async function owner(url: string, method: string, body?: string): Promise<Response> {
  const res = await fetch(url, { method, headers: { Authorization: 'Bearer owner' }, body });
  if (!res.ok) throw new Error(`owner ${method} ${url}: ${res.status} ${await res.text()}`);
  return res;
}

/**
 * Loads the generator's rules for `limits` into this suite's namespace, then
 * reads them back and checks they are the rules loaded. Returns the text.
 */
export async function loadRules(limits: Limits): Promise<string> {
  const text = buildRulesText({ limits });
  const url = `http://${DB_HOST}/.settings/rules.json?ns=${NS}`;
  await owner(url, 'PUT', text);
  const back = await (await owner(url, 'GET')).text();
  if (JSON.stringify(JSON.parse(back)) !== JSON.stringify(JSON.parse(text))) {
    throw new Error(`the rules read back from ${NS} differ from the rules loaded`);
  }
  return text;
}

/** Owner access to this suite's namespace (rules bypassed), for setup and checks. */
export async function rest(path: string, method = 'GET', body?: unknown): Promise<any> {
  const p = path.replace(/^\/+|\/+$/g, '');
  const res = await owner(`http://${DB_HOST}/${p}${p ? '/' : ''}.json?ns=${NS}`, method, body === undefined ? undefined : JSON.stringify(body));
  return res.json();
}

/** Polls `read` until `accept` holds, or throws after `timeoutMs`. */
export async function until<T>(what: string, read: () => T, accept: (v: T) => boolean = Boolean, timeoutMs = 15_000): Promise<T> {
  const stopAt = Date.now() + timeoutMs;
  for (;;) {
    const v = read();
    if (accept(v)) return v;
    if (Date.now() > stopAt) throw new Error(`timed out waiting for ${what}; last value ${safeJson(v)}`);
    await sleep(15);
  }
}

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v)?.slice(0, 300) ?? String(v);
  } catch {
    return String(v);
  }
}

/** One submit that named the seq it was decided on, as the watchers' claims do, and what came of it. */
export interface Claim {
  readonly action: GameAction['t'];
  readonly ifSeq: number;
  readonly result: SubmitResult;
}

/** Keeps every such submit of `session` from now on, once it has settled. Before the watchers are attached. */
export function claimsOf(session: OnlineMatchSession): Claim[] {
  const claims: Claim[] = [];
  const submit = session.submit.bind(session);
  session.submit = async (action, options) => {
    const result = await submit(action, options);
    if (options?.ifSeq !== undefined) claims.push({ action: action.t, ifSeq: options.ifSeq, result });
    return result;
  };
  return claims;
}

export interface Player {
  readonly label: string;
  readonly client: FirebaseClient;
  readonly uid: string;
  readonly presence: PresenceHandle;
  /** Kept across this player's sessions, like localStorage across a reload. */
  readonly store: ReturnType<typeof memoryStore>;
  readonly warnings: string[];
  /** Added to this player's server clock: a client whose clock estimate is off. */
  skew: number;
  /** This client's server clock (Date.now() + .info/serverTimeOffset) plus `skew`. */
  now(): number;
  /** The server clock without the skew. */
  serverNow(): number;
  goOffline(): void;
  goOnline(): void;
  close(): Promise<void>;
}

export async function createPlayer(config: OnlineConfig, label: string): Promise<Player> {
  const client = await createFirebaseClient(config, { name: `match-res-${label}`, persistence: 'memory' });
  const me = await ensureGuest(client, { store: null });
  const presence = startPresence(client, { uid: me.uid, name: me.name, onError: () => {} });
  const db = client.sdk.database;
  let offset = 0;
  const offClock = db.onValue(db.ref(client.db, '.info/serverTimeOffset'), (snap) => {
    const v: unknown = snap.val();
    if (typeof v === 'number') offset = v;
  });
  await until(`${label} connected`, () => presence.isConnected());
  const player: Player = {
    label,
    client,
    uid: me.uid,
    presence,
    store: memoryStore(),
    warnings: [],
    skew: 0,
    now: () => Date.now() + offset + player.skew,
    serverNow: () => Date.now() + offset,
    goOffline: () => db.goOffline(client.db),
    goOnline: () => db.goOnline(client.db),
    close: async () => {
      offClock();
      await presence.stop().catch(() => {});
      await deleteFirebaseClient(client).catch(() => {});
    },
  };
  return player;
}

/** A session for `p` with the test limits, the player's (skewable) clock and storage, no lobby status and no hold. */
export function sessionFor(p: Player, mid: string, limits: Limits, over: Partial<OnlineMatchSessionOptions> = {}): OnlineMatchSession {
  return new OnlineMatchSession({
    client: p.client,
    mid,
    uid: p.uid,
    limits,
    serverNow: () => p.now(),
    store: p.store,
    presence: null,
    retain: () => () => {},
    logger: {
      warn: (...args: unknown[]) => void p.warnings.push(args.map((a) => (typeof a === 'string' ? a : safeJson(a))).join(' ')),
      info: () => {},
    },
    ...over,
  });
}

/**
 * Pairs `a` with `b` as matchmaking would (CONTRACT.md §6.2): both queue, `a`
 * writes pairUpdate in one update, then both leave the queue. Clears both
 * active locks first, as the owner, in case an earlier test left a match open,
 * and both join stamps: an earlier test may have queued them less than
 * QUEUE_JOIN_GAP_MS ago, and the gap is the queue suites' business.
 */
export async function pair(a: Player, b: Player): Promise<string> {
  for (const p of [a, b]) {
    await rest(activePath(p.uid), 'DELETE');
    await rest(queueStampPath(p.uid), 'DELETE');
  }
  // The pairing rule needs b's lobby presence on.
  const stopAt = Date.now() + 10_000;
  while ((await rest(`${presencePath(b.uid)}/on`)) !== true) {
    if (Date.now() > stopAt) throw new Error(`${b.label}'s lobby presence is not on`);
    await sleep(50);
  }
  for (const p of [b, a]) {
    const db = p.client.sdk.database;
    await db.update(db.ref(p.client.db), casualJoinUpdate(p.uid, db.serverTimestamp()));
  }
  const db = a.client.sdk.database;
  const mid = db.push(db.ref(a.client.db, 'matches')).key!;
  await db.update(db.ref(a.client.db), pairUpdate(mid, a.uid, b.uid, db.serverTimestamp()));
  for (const p of [a, b]) {
    const pdb = p.client.sdk.database;
    await pdb.remove(pdb.ref(p.client.db, queueEntryPath(p.uid)));
  }
  return mid;
}

/** The match as the owner reads it. */
export async function readMatch(mid: string): Promise<MatchNode> {
  return (await rest(`matches/${mid}`)) as MatchNode;
}
