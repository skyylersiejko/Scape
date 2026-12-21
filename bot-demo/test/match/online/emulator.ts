// Emulator plumbing for the online match suites (not a test file).
//
// One demo project: demo-scape-match-core unless MATCH_CORE_PROJECT_ID names
// another demo-scape-* project (so parallel runners each get their own
// namespace, e.g. demo-scape-integrate-mc). Its RTDB namespace is
// <project>-default-rtdb, and the REAL generated rules are loaded into it
// through @firebase/rules-unit-testing. Players are anonymous guests on their
// own Node Firebase clients (createFirebaseClient, memory persistence).
// Writes stay sequential, from at most two clients at a time (the shared
// emulator has a race under bursts from many connections).
import { initializeTestEnvironment, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { setLogLevel } from 'firebase/app';
import { setTimeout as sleep } from 'node:timers/promises';
import { buildRulesText } from '../../../tools/rules/lib/rules.mjs';
import {
  createFirebaseClient, deleteFirebaseClient, resolveOnlineConfig, type EmulatorConfig, type FirebaseClient, type OnlineConfig,
} from '../../../src/net/firebase';
import { ensureGuest } from '../../../src/net/auth';
import { casualJoinUpdate, queueStampPath } from '../../../src/net/matchmaking';
import { startPresence, type PresenceHandle, type PresenceStatus } from '../../../src/net/presence';
import {
  activePath, pairUpdate, presencePath, queueEntryPath, type Limits, type MatchNode,
} from '../../../src/net/contract';
import { memoryStore } from '../../../src/net/store';
import { OnlineMatchSession, type OnlineMatchSessionOptions } from '../../../src/match/online/session';
import type { DigestProvider } from '../../../src/match/online/sha256';

// The SDK logs every refused write as a warning; the race and cheat tests expect them.
setLogLevel('error');

export const DB_HOST = process.env.FIREBASE_DATABASE_EMULATOR_HOST ?? '';
export const AUTH_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST ?? '127.0.0.1:9199';
export const PROJECT_ID = process.env.MATCH_CORE_PROJECT_ID ?? 'demo-scape-match-core';
if (!PROJECT_ID.startsWith('demo-scape-')) {
  throw new Error(`MATCH_CORE_PROJECT_ID must name a demo-scape-* project, not ${JSON.stringify(PROJECT_ID)}`);
}
export const NS = `${PROJECT_ID}-default-rtdb`;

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
  return resolved.config;
}

/** Loads the generator's rules for `limits` into this suite's namespace (size-checked by buildRulesText). */
export async function loadRules(limits: Limits): Promise<RulesTestEnvironment> {
  const [host, port] = DB_HOST.split(':');
  return initializeTestEnvironment({ projectId: NS, database: { host, port: Number(port), rules: buildRulesText({ limits }) } });
}

/** Owner access to this suite's namespace (rules bypassed), for setup and checks. */
export async function rest(path: string, method = 'GET', body?: unknown): Promise<any> {
  const p = path.replace(/^\/+|\/+$/g, '');
  const res = await fetch(`http://${DB_HOST}/${p}${p ? '/' : ''}.json?ns=${NS}`, {
    method,
    headers: { Authorization: 'Bearer owner' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`owner ${method} ${path}: ${res.status} ${await res.text()}`);
  return res.json();
}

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

export interface Player {
  readonly label: string;
  readonly client: FirebaseClient;
  readonly uid: string;
  readonly name: string;
  readonly presence: PresenceHandle;
  /** Lobby statuses the sessions asked for, in order. */
  readonly statuses: PresenceStatus[];
  /** Outstanding connection holds taken by this player's sessions. */
  holds: number;
  /** Secret and debug-log storage, kept across this player's sessions (a reload keeps localStorage). */
  readonly store: ReturnType<typeof memoryStore>;
  /** Warnings the sessions logged. */
  readonly warnings: string[];
  readonly digestProvider: DigestProvider | null | undefined;
  /** Server clock of this client (Date.now() + .info/serverTimeOffset). */
  now(): number;
  close(): Promise<void>;
}

export async function createPlayer(config: OnlineConfig, label: string, digestProvider?: DigestProvider | null): Promise<Player> {
  const client = await createFirebaseClient(config, { name: `match-core-${label}`, persistence: 'memory' });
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
    name: me.name,
    presence,
    statuses: [],
    holds: 0,
    store: memoryStore(),
    warnings: [],
    digestProvider,
    now: () => Date.now() + offset,
    close: async () => {
      offClock();
      await presence.stop().catch(() => {});
      await deleteFirebaseClient(client).catch(() => {});
    },
  };
  return player;
}

/** A session for `p` with the test's limits, clock, storage, hold counter and lobby-status recorder. */
export function sessionFor(p: Player, mid: string, limits: Limits, over: Partial<OnlineMatchSessionOptions> = {}): OnlineMatchSession {
  return new OnlineMatchSession({
    client: p.client,
    mid,
    uid: p.uid,
    limits,
    serverNow: p.now,
    store: p.store,
    presence: {
      setStatus: (st) => {
        p.statuses.push(st);
        return p.presence.setStatus(st);
      },
      getStatus: () => p.presence.getStatus(),
    },
    retain: () => {
      p.holds += 1;
      let released = false;
      return () => {
        if (!released) {
          released = true;
          p.holds -= 1;
        }
      };
    },
    ...(p.digestProvider !== undefined ? { digestProvider: p.digestProvider } : {}),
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
  // The pairing rule needs b's lobby presence on, and after a drop it is back a presence gap later.
  const stopAt = Date.now() + 10_000;
  while ((await rest(`${presencePath(b.uid)}/on`)) !== true) {
    if (Date.now() > stopAt) throw new Error(`${b.label}'s lobby presence is not on`);
    await sleep(50);
  }
  const ts = () => a.client.sdk.database.serverTimestamp();
  for (const p of [a, b]) {
    const db = p.client.sdk.database;
    await db.update(db.ref(p.client.db), casualJoinUpdate(p.uid, db.serverTimestamp()));
  }
  const db = a.client.sdk.database;
  const mid = db.push(db.ref(a.client.db, 'matches')).key!;
  await db.update(db.ref(a.client.db), pairUpdate(mid, a.uid, b.uid, ts()));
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
