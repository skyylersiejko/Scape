// Matchmaking against the Firebase emulators: four real clients with anonymous sign-in,
// presence, server time and onDisconnect, pairing through the actual queue.
//
// Skipped unless FIREBASE_DATABASE_EMULATOR_HOST is set, e.g. from bot-demo/:
//   FIREBASE_DATABASE_EMULATOR_HOST=127.0.0.1:9100 FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9199 \
//     nice -n 19 npx vitest run --maxWorkers=4 test/net/matchmaking.emulator.test.ts
// Rules: open by default. MM_RULES_FILE=<rules JSON built with TEST_LIMITS> loads those rules
// instead, e.g. the Phase 0 rules: `node tools/rules/build.mjs --print --test > rules.json`.
// The two race tests run only with rules, because only the rules make a race safe; so do the
// lobby review's regressions (C1, C6, C7, 3 Dec 2026), whose outcome the rules decide.
//
// Uses project demo-scape-mm and only its namespace, demo-scape-mm-default-rtdb, which it clears.
// MM_PROJECT_ID=demo-scape-<id> picks another project (and namespace), so that a worktree can run
// this suite in a namespace of its own.
// @firebase/rules-unit-testing loads rules into the namespace named by its projectId, so it is
// given that namespace (the one the clients use) as the projectId.
//
// Players join one after another. A burst of writes from several connections at once (four joins
// together, about 16 writes) tripped an emulator race on 3 Dec: a NullPointerException in
// RequestContext.addRuleResult that shut the namespace down for 30 s. The pairing race itself stays
// concurrent: two initiators fire their pairing update together.

import { readFileSync } from 'node:fs';
import net from 'node:net';
import { initializeTestEnvironment, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import type { DatabaseReference } from 'firebase/database';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION, TEST_LIMITS, pairUpdate } from '../../src/net/contract';
import {
  OFFLINE_GRACE_MS,
  createFirebaseClient,
  deleteFirebaseClient,
  resolveOnlineConfig,
  type FirebaseClient,
  type OnlineConfig,
} from '../../src/net/firebase';
import { GUEST_NAME_STORAGE_KEY, ensureGuest } from '../../src/net/auth';
import { startPresence, type PresenceHandle } from '../../src/net/presence';
import { isServerTimeKnown, serverNow, watchServerTime } from '../../src/net/serverTime';
import {
  QUEUE_QUERY_LIMIT,
  casualJoinUpdate,
  createMatchmaker,
  tryPair,
  type Matchmaker,
  type MatchmakerOptions,
  type MatchmakingState,
} from '../../src/net/matchmaking';
import { memoryStore } from './fakes';

const DB_HOST = process.env.FIREBASE_DATABASE_EMULATOR_HOST;
const AUTH_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST ?? '127.0.0.1:9199';
const RULES_FILE = process.env.MM_RULES_FILE ?? '';
const PROJECT_ID = process.env.MM_PROJECT_ID || 'demo-scape-mm';
if (!PROJECT_ID.startsWith('demo-scape-')) throw new Error(`MM_PROJECT_ID must start with demo-scape-, not ${PROJECT_ID}`);
const OPEN_RULES = JSON.stringify({
  rules: {
    '.read': true,
    '.write': true,
    presence: { '.indexOn': ['on'] },
    mm: { q: { '.indexOn': ['at'] } },
  },
});

type Paired = Extract<MatchmakingState, { phase: 'paired' }>;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function until<T>(what: string, read: () => T | Promise<T>, accept: (value: T) => boolean, timeoutMs = 10_000): Promise<T> {
  const stopAt = Date.now() + timeoutMs;
  let value = await read();
  while (!accept(value)) {
    if (Date.now() > stopAt) throw new Error(`timed out waiting for ${what}; last value ${JSON.stringify(value)}`);
    await sleep(50);
    value = await read();
  }
  return value;
}

/** A TCP proxy to `target` (host:port) that delays every chunk by `delayMs`, each way, in order. */
async function delayProxy(target: string, delayMs: number): Promise<{ port: number; close(): void }> {
  const [host, port] = target.split(':');
  const sockets = new Set<net.Socket>();
  const server = net.createServer((down) => {
    const up = net.connect(Number(port), host);
    for (const socket of [down, up]) {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.on('close', () => sockets.delete(socket));
    }
    down.on('data', (chunk) => setTimeout(() => up.write(chunk), delayMs));
    up.on('data', (chunk) => setTimeout(() => down.write(chunk), delayMs));
    down.on('close', () => setTimeout(() => up.destroy(), delayMs));
    up.on('close', () => setTimeout(() => down.destroy(), delayMs));
  });
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  return {
    port: (server.address() as net.AddressInfo).port,
    close() {
      for (const socket of sockets) socket.destroy();
      server.close();
    },
  };
}

function emulatorConfig(): OnlineConfig {
  const [dbHost, dbPort] = (DB_HOST ?? '').split(':');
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
  return resolved.config;
}

/** firebase.ts retainOnline() for one client: the last release goes offline after OFFLINE_GRACE_MS. */
interface Holds {
  retain(): () => void;
  count(): number;
  isOffline(): boolean;
  /** Forgets every hold and reconnects (between tests). */
  reset(): void;
}

function holdsFor(client: FirebaseClient): Holds {
  const { goOffline, goOnline } = client.sdk.database;
  let holds = 0;
  let offline = false;
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const clear = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  return {
    retain() {
      holds += 1;
      clear();
      if (offline) {
        goOnline(client.db);
        offline = false;
      }
      const mine = generation;
      let released = false;
      return () => {
        if (released || mine !== generation) return;
        released = true;
        holds -= 1;
        if (holds > 0) return;
        clear();
        timer = setTimeout(() => {
          timer = null;
          if (holds === 0 && !offline) {
            goOffline(client.db);
            offline = true;
          }
        }, OFFLINE_GRACE_MS);
      };
    },
    count: () => holds,
    isOffline: () => offline,
    reset() {
      generation += 1;
      holds = 0;
      clear();
      offline = false;
      goOnline(client.db);
    },
  };
}

interface Player {
  readonly label: string;
  readonly client: FirebaseClient;
  readonly uid: string;
  readonly name: string;
  readonly presence: PresenceHandle;
  readonly holds: Holds;
}

describe.skipIf(!DB_HOST)(`matchmaking on the emulators (${PROJECT_ID}, ${RULES_FILE ? 'rules loaded' : 'open rules'})`, { timeout: 30_000 }, () => {
  let config: OnlineConfig;
  const envs: RulesTestEnvironment[] = [];
  const players: Player[] = [];
  const matchmakers: Matchmaker[] = [];
  const reported: string[] = [];
  let stopClock: () => void = () => {};

  /** Owner access to this namespace (bypasses rules), for setup and for checking stored data. */
  async function rest(path: string, method = 'GET', body?: unknown): Promise<any> {
    const res = await fetch(`http://${DB_HOST}/${path}.json?ns=${config.namespace}`, {
      method,
      headers: { Authorization: 'Bearer owner' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`${method} ${path}: HTTP ${res.status} ${await res.text()}`);
    return res.json();
  }

  async function loadRules(rules: string): Promise<void> {
    const [host, port] = (DB_HOST ?? '').split(':');
    envs.push(await initializeTestEnvironment({
      projectId: config.namespace,
      database: { host, port: Number(port), rules },
    }));
  }

  function matchmaker(p: Player, extra: MatchmakerOptions = {}): Matchmaker {
    const mm = createMatchmaker(
      { client: p.client, uid: p.uid, presence: p.presence, serverNow },
      {
        limits: TEST_LIMITS,
        retainOnline: p.holds.retain,
        onError: (error, what) => reported.push(`${p.label} ${what}: ${String(error)}`),
        ...extra,
      },
    );
    matchmakers.push(mm);
    return mm;
  }

  async function paired(mm: Matchmaker): Promise<Paired> {
    return (await until('paired', () => mm.state(), (s) => s.phase === 'paired')) as Paired;
  }

  /** Two players join one after the other and are paired with each other. */
  async function pairUp(x: Player, y: Player): Promise<[Paired, Paired]> {
    const mx = matchmaker(x);
    const my = matchmaker(y);
    await mx.join();
    await my.join();
    const both = await Promise.all([paired(mx), paired(my)]);
    expect(both[0].mid).toBe(both[1].mid);
    return both;
  }

  /** p as its matchmaker sees it: `hook` sees every update() first; the update still runs. */
  function withUpdateHook(p: Player, hook: (values: Record<string, unknown>) => void): Player {
    const real = p.client.sdk.database;
    const update = ((target: DatabaseReference, values: object) => {
      hook(values as Record<string, unknown>);
      return real.update(target, values);
    }) as typeof real.update;
    return { ...p, client: { ...p.client, sdk: { ...p.client.sdk, database: { ...real, update } } } };
  }

  const isPairing = (values: Record<string, unknown>): string | null => {
    const meta = Object.keys(values).find((key) => /^matches\/[^/]+\/meta$/.test(key));
    return meta === undefined ? null : meta.split('/')[1];
  };

  /** A client besides the four, whose database connection goes to `databasePort` (a proxy). */
  async function extraPlayer(label: string, databasePort: number): Promise<Player> {
    const via: OnlineConfig = {
      ...config,
      databasePort,
      databaseURL: `http://${config.emulatorHost}:${databasePort}?ns=${config.namespace}`,
    };
    const client = await createFirebaseClient(via, { name: `mm-emulator-${label}`, persistence: 'memory' });
    const me = await ensureGuest(client, { store: memoryStore({ [GUEST_NAME_STORAGE_KEY]: 'Guest-1009' }) });
    const presence = startPresence(client, { uid: me.uid, name: me.name });
    await until(`${label} online`, () => rest(`presence/${me.uid}`), (row) => row?.on === true);
    return { label, client, uid: me.uid, name: me.name, presence, holds: holdsFor(client) };
  }

  /** Deletes a client from extraPlayer(), after disposing its matchmakers. */
  async function dropPlayer(p: Player): Promise<void> {
    p.holds.reset(); // no grace timer may call goOffline on the deleted client
    const bounded = (work: Promise<unknown>) => Promise.race([work.catch(() => {}), sleep(3_000)]);
    const db = p.client.sdk.database;
    await bounded(db.onDisconnect(db.ref(p.client.db, `mm/q/${p.uid}`)).cancel());
    await bounded(p.presence.stop());
    await bounded(deleteFirebaseClient(p.client));
  }

  /** Queue entries and presence rows for `uids`, as owners who hold no connection write them over REST. */
  async function seedEntries(uids: readonly string[], at: (i: number) => unknown): Promise<void> {
    const rows: Record<string, unknown> = {};
    uids.forEach((uid, i) => {
      rows[`presence/${uid}`] = { on: true, at: { '.sv': 'timestamp' }, n: `Guest-${9000 + i}` };
      rows[`mm/q/${uid}`] = { at: at(i), v: PROTOCOL_VERSION };
    });
    await rest('', 'PATCH', rows); // one owner write, not a burst
  }

  /** A casual join as the client writes it: the entry with its stamp (review quota Q1). */
  async function writeEntry(p: Player): Promise<void> {
    const db = p.client.sdk.database;
    await db.update(db.ref(p.client.db), casualJoinUpdate(p.uid, db.serverTimestamp()));
  }

  async function resetWorld(): Promise<void> {
    for (const mm of matchmakers.splice(0)) mm.dispose();
    reported.length = 0;
    for (const p of players) p.holds.reset();
    // Long enough for a namespace the emulator reset to come back (30 s) and the clients to reconnect.
    for (const p of players) await until(`${p.label} connected`, () => p.presence.isConnected(), Boolean, 60_000);
    for (const p of players) {
      // Matchmakers disposed while queued leave their onDisconnect armed on this connection.
      const db = p.client.sdk.database;
      await db.onDisconnect(db.ref(p.client.db, `mm/q/${p.uid}`)).cancel();
    }
    await rest('', 'DELETE');
    for (const p of players) await p.presence.setStatus('lobby');
    await until('all four players online', () => rest('presence'), (rows) =>
      players.every((p) => rows?.[p.uid]?.on === true && rows?.[p.uid]?.st === 'lobby'));
  }

  beforeAll(async () => {
    config = emulatorConfig();
    const rules = RULES_FILE ? readFileSync(RULES_FILE, 'utf8') : OPEN_RULES;
    await loadRules(rules);
    expect(await rest('.settings/rules')).toEqual(JSON.parse(rules)); // in force in this namespace
    await rest('', 'DELETE');
    for (let i = 0; i < 4; i += 1) {
      const client = await createFirebaseClient(config, { name: `mm-emulator-${i}`, persistence: 'memory' });
      if (i === 0) client.sdk.app.setLogLevel('error'); // lost races log a warning each; they are expected
      const me = await ensureGuest(client, { store: memoryStore({ [GUEST_NAME_STORAGE_KEY]: `Guest-${1001 + i}` }) });
      const presence = startPresence(client, { uid: me.uid, name: me.name });
      players.push({ label: 'ABCD'[i], client, uid: me.uid, name: me.name, presence, holds: holdsFor(client) });
      await until(`${'ABCD'[i]} online`, () => rest(`presence/${me.uid}`), (row) => row?.on === true);
    }
    stopClock = watchServerTime(players[0].client);
    await until('the server clock', () => isServerTimeKnown(), Boolean);
  }, 60_000);

  afterAll(async () => {
    for (const mm of matchmakers.splice(0)) mm.dispose();
    stopClock();
    for (const p of players) await p.presence.stop();
    for (const p of players) await deleteFirebaseClient(p.client);
    if (config) {
      await rest('', 'DELETE');
      if (RULES_FILE) await loadRules(OPEN_RULES); // leave the namespace as it was found
    }
    for (const env of envs) await env.cleanup();
  }, 60_000);

  beforeEach(resetWorld, 90_000);

  afterEach(() => {
    for (const mm of matchmakers) mm.dispose();
    expect(reported).toEqual([]);
  });

  it('two players: one match, and both see the same mid', async () => {
    const [a, b] = players;
    const ma = matchmaker(a);
    const mb = matchmaker(b);
    await ma.join();
    expect(ma.state()).toMatchObject({ phase: 'searching', willow: false });
    await mb.join();
    const [sa, sb] = await Promise.all([paired(ma), paired(mb)]);
    expect(sa.mid).toBe(sb.mid);
    expect(sa.opponent).toEqual({ uid: b.uid, name: b.name });
    expect(sb.opponent).toEqual({ uid: a.uid, name: a.name });
    // The older entry created the match.
    expect(await rest(`matches/${sa.mid}/meta`)).toMatchObject({ a: a.uid, b: b.uid, mode: 'casual', v: PROTOCOL_VERSION });
    expect(await rest(`active/${a.uid}`)).toBe(sa.mid);
    expect(await rest(`active/${b.uid}`)).toBe(sa.mid);
    await until('both entries deleted', () => rest('mm/q'), (q) => q === null);
    expect([a.holds.count(), b.holds.count()]).toEqual([1, 1]);
    ma.reset();
    mb.reset();
    expect([a.holds.count(), b.holds.count()]).toEqual([0, 0]);

    // Joining again while the match is active: the rules refuse the entry; the player is paired.
    const again = matchmaker(a);
    await again.join();
    expect(await paired(again)).toEqual(sa);
    await sleep(300);
    expect(await rest('mm/q')).toBeNull();
  });

  it('three players: one match, and the third keeps searching', async () => {
    const [a, b, c] = players;
    const [sa] = await pairUp(a, b);
    const mc = matchmaker(c);
    await mc.join();
    await sleep(1_500);
    expect(mc.state()).toMatchObject({ phase: 'searching' });
    const queue = await rest('mm/q');
    expect(Object.keys(queue ?? {})).toEqual([c.uid]);
    expect(queue[c.uid].claim).toBeUndefined();
    expect(await rest(`active/${c.uid}`)).toBeNull();
    expect(Object.keys(await rest('matches'))).toEqual([sa.mid]);
  });

  it('four players: two matches, and nobody is paired twice', async () => {
    const [a, b, c, d] = players;
    const states = [...(await pairUp(a, b)), ...(await pairUp(c, d))];
    const byMid = new Map<string, string[]>();
    states.forEach((s, i) => byMid.set(s.mid, [...(byMid.get(s.mid) ?? []), players[i].uid]));
    expect(byMid.size).toBe(2);
    for (const [mid, uids] of byMid) {
      expect(uids).toHaveLength(2);
      const meta = await rest(`matches/${mid}/meta`);
      expect([meta.a, meta.b].sort()).toEqual([...uids].sort());
      for (const uid of uids) expect(await rest(`active/${uid}`)).toBe(mid);
    }
    states.forEach((s, i) => {
      const opponent = players.findIndex((p) => p.uid === s.opponent.uid);
      expect(states[opponent].opponent.uid).toBe(players[i].uid);
    });
    expect(Object.keys(await rest('matches'))).toHaveLength(2);
  });

  it('cancel before pairing removes the entry and its onDisconnect, sets presence back to lobby, releases the hold', async () => {
    const [a] = players;
    const ma = matchmaker(a);
    await ma.join();
    expect(await rest(`mm/q/${a.uid}`)).toMatchObject({ v: PROTOCOL_VERSION });
    await until('presence queue', () => rest(`presence/${a.uid}`), (row) => row?.st === 'queue');
    expect(a.holds.count()).toBe(1);

    await ma.cancel();
    expect(ma.state()).toEqual({ phase: 'idle' });
    expect(await rest(`mm/q/${a.uid}`)).toBeNull();
    expect(a.holds.count()).toBe(0);
    await until('presence lobby', () => rest(`presence/${a.uid}`), (row) => row?.st === 'lobby');

    // The onDisconnect is cancelled as well: a disconnect no longer removes an entry there.
    await rest(`mm/q/${a.uid}`, 'PUT', { at: serverNow(), v: PROTOCOL_VERSION });
    a.client.sdk.database.goOffline(a.client.db);
    await until('A offline', () => rest(`presence/${a.uid}`), (row) => row?.on === false);
    await sleep(300);
    expect(await rest(`mm/q/${a.uid}`)).not.toBeNull();
  });

  it('goOffline removes the entry (onDisconnect); after the reconnect it is written again and pairing works', async () => {
    const [a, b] = players;
    const db = a.client.sdk.database;
    const ma = matchmaker(a);
    await ma.join();
    const first = (await rest(`mm/q/${a.uid}`)).at as number;

    db.goOffline(a.client.db);
    await until('the entry removed by onDisconnect', () => rest(`mm/q/${a.uid}`), (e) => e === null);
    expect(ma.state().phase).toBe('searching');
    db.goOnline(a.client.db);
    const again = await until('the entry written again', () => rest(`mm/q/${a.uid}`), (e) => e !== null);
    expect(again.at).toBeGreaterThan(first);

    // The onDisconnect was armed again on the new connection.
    db.goOffline(a.client.db);
    await until('removed again', () => rest(`mm/q/${a.uid}`), (e) => e === null);
    db.goOnline(a.client.db);
    await until('written once more', () => rest(`mm/q/${a.uid}`), (e) => e !== null);

    const mb = matchmaker(b);
    await mb.join();
    const [sa, sb] = await Promise.all([paired(ma), paired(mb)]);
    expect(sa.mid).toBe(sb.mid);
  });

  it('Willow while waiting: the entry outlives the lobby route\'s hold, and pairing still happens', async () => {
    const [a, b] = players;
    const lobbyRoute = a.holds.retain();
    const ma = matchmaker(a);
    await ma.join();
    ma.setWillow(true);
    lobbyRoute(); // into Willow: the lobby route lets go of the connection
    await sleep(OFFLINE_GRACE_MS + 1_000);
    expect(a.holds.isOffline()).toBe(false);
    expect(a.presence.isConnected()).toBe(true);
    expect(await rest(`mm/q/${a.uid}`)).toMatchObject({ v: PROTOCOL_VERSION });
    expect(await rest(`presence/${a.uid}`)).toMatchObject({ on: true, st: 'willow' });
    expect(ma.state()).toMatchObject({ phase: 'searching', willow: true });

    const mb = matchmaker(b);
    await mb.join();
    const [sa, sb] = await Promise.all([paired(ma), paired(mb)]);
    expect(sa.mid).toBe(sb.mid);

    // Without a route holding the connection, reset() lets it close after the grace period.
    ma.reset();
    await until('A offline', () => a.holds.isOffline(), Boolean, OFFLINE_GRACE_MS + 3_000);
  });

  it('skips entries whose owner is offline and deletes the stale ones', async () => {
    const [a, b] = players;
    const now = serverNow();
    await rest('presence/ghostOld', 'PUT', { on: false, at: now - 10_000, n: 'Guest-9001' });
    await rest('presence/ghostNew', 'PUT', { on: false, at: now - 1_000, n: 'Guest-9002' });
    await rest('mm/q/ghostOld', 'PUT', { at: now - 10_000, v: PROTOCOL_VERSION });
    await rest('mm/q/ghostNew', 'PUT', { at: now - 1_000, v: PROTOCOL_VERSION });

    const ma = matchmaker(a);
    await ma.join();
    await until('the stale entry deleted', () => rest('mm/q/ghostOld'), (e) => e === null);
    expect(await rest('mm/q/ghostNew')).not.toBeNull(); // offline but younger than queueStaleMs: skipped only
    expect(ma.state().phase).toBe('searching');

    const mb = matchmaker(b);
    await mb.join();
    const [sa, sb] = await Promise.all([paired(ma), paired(mb)]);
    expect(sa.mid).toBe(sb.mid);
    expect(await rest('active/ghostNew')).toBeNull();
    expect(Object.keys(await rest('matches'))).toEqual([sa.mid]);
  });

  it.skipIf(!RULES_FILE)('two initiators racing for the same partner: exactly one match', async () => {
    const [a, b, c] = players;
    for (const p of [b, a, c]) await writeEntry(p);
    const results = await Promise.all([tryPair(a.client, a.uid, b.uid), tryPair(c.client, c.uid, b.uid)]);
    const won = results.flatMap((r) => (r.ok ? [r.mid] : []));
    expect(won).toHaveLength(1);
    expect(results.find((r) => !r.ok)).toMatchObject({ ok: false, denied: true });
    const [mid] = won;
    const winner = results[0].ok ? a : c;
    const loser = winner === a ? c : a;
    expect(Object.keys(await rest('matches'))).toEqual([mid]);
    expect(await rest(`matches/${mid}/meta`)).toMatchObject({ a: winner.uid, b: b.uid });
    expect(await rest(`active/${b.uid}`)).toBe(mid);
    expect(await rest(`active/${winner.uid}`)).toBe(mid);
    expect(await rest(`active/${loser.uid}`)).toBeNull();
    expect(await rest(`mm/q/${b.uid}/claim`)).toEqual({ by: winner.uid, m: mid });
    expect(await rest(`mm/q/${loser.uid}/claim`)).toBeNull();
  });

  it.skipIf(!RULES_FILE)('both players initiating at once: exactly one match', async () => {
    const [a, b] = players;
    const ma = matchmaker(a, { newerInitiatesAfterMs: 0 });
    const mb = matchmaker(b, { newerInitiatesAfterMs: 0 });
    await ma.join();
    await mb.join(); // b's entry appears: a initiates (older), and so does b (no wait)
    const [sa, sb] = await Promise.all([paired(ma), paired(mb)]);
    expect(sa.mid).toBe(sb.mid);
    expect(Object.keys(await rest('matches'))).toEqual([sa.mid]);
  });

  // ── Lobby review regressions (3 Dec 2026) ──

  it.skipIf(!RULES_FILE)('C1: Play Online right after Cancel, while our pairing update is unsent, follows only a match the server holds', async () => {
    const [a, b] = players;
    let unsent: string | null = null;
    // A's link drops just as its pairing update goes out: the SDK keeps the update, and shows its
    // lock and meta locally, until the link is back.
    const ma = matchmaker(withUpdateHook(a, (values) => {
      const mid = isPairing(values);
      if (mid === null || unsent !== null) return;
      unsent = mid;
      a.client.sdk.database.goOffline(a.client.db);
    }));
    const states: MatchmakingState[] = [];
    ma.subscribe((s) => states.push(s));
    const mb = matchmaker(b);
    await ma.join();
    await mb.join(); // A is older: it initiates at once
    const phantom = await until('A sends its pairing update', () => unsent, (mid) => mid !== null);
    expect(a.presence.isConnected()).toBe(false);

    void ma.cancel(); // Cancel ...
    expect(ma.state()).toEqual({ phase: 'idle' });
    const joined = ma.join(); // ... and Play Online
    await sleep(1_000);
    expect(ma.state()).toEqual({ phase: 'joining' });

    // Back online, the server refuses the update (A's entry went with its onDisconnect). Before the
    // fix, the new search had taken the update's local lock and meta for a pairing: it opened the
    // match the server never had, and left B searching alone.
    a.client.sdk.database.goOnline(a.client.db);
    await joined;
    const sa = await paired(ma);
    expect(sa.mid, 'A followed its own unsent pairing').not.toBe(phantom);
    const sb = await paired(mb);
    expect(sb.mid).toBe(sa.mid);
    expect(states.filter((s) => s.phase === 'paired').map((s) => (s as Paired).mid)).toEqual([sa.mid]);
    expect(await rest(`matches/${phantom}/meta`)).toBeNull(); // the server refused it
    // A's new entry is the newer one now, so B created the match.
    expect(await rest(`matches/${sa.mid}/meta`)).toMatchObject({ a: b.uid, b: a.uid });
    expect(await rest(`active/${a.uid}`)).toBe(sa.mid);
  });

  it.skipIf(!RULES_FILE)('C6: a claim on our entry whose lock was cleared at once: the entry is written again, and pairing goes on', async () => {
    const [w, x] = players; // w writes raw, as an attacker could; x is an honest player
    const proxy = await delayProxy(DB_HOST ?? '', 40);
    const v = await extraPlayer('V', proxy.port); // 40 ms each way to the server
    try {
      let attempts = 0;
      const mv = matchmaker(withUpdateHook(v, (values) => {
        if (isPairing(values) !== null) attempts += 1;
      }));
      await mv.join();
      await sleep(1_500);

      // W, on one connection with nothing awaited in between: an entry, a pairing with V, a dispute
      // that clears both locks, and its entry removed. V, older, tries to pair with W's entry, and
      // its own update's local copy hides W's lock on it while it lasts.
      const db = w.client.sdk.database;
      const root = db.ref(w.client.db);
      const m = db.push(db.ref(w.client.db, 'matches')).key as string;
      const burst = await Promise.allSettled([
        db.update(root, casualJoinUpdate(w.uid, db.serverTimestamp())),
        db.update(root, pairUpdate(m, w.uid, v.uid, db.serverTimestamp())),
        db.update(root, {
          [`matches/${m}/result/dispute/${w.uid}`]: { seq: 0, why: 'start', at: db.serverTimestamp() },
          [`active/${v.uid}`]: null,
          [`active/${w.uid}`]: null,
        }),
        db.remove(db.ref(w.client.db, `mm/q/${w.uid}`)),
      ]);
      expect(burst.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled', 'fulfilled']);

      // V's entry carried W's claim with no lock behind it: V deleted it and wrote a new one.
      await until('V\'s entry written again without a claim', () => rest(`mm/q/${v.uid}`), (e) => e !== null && e.claim === undefined, 8_000);
      expect(attempts).toBe(1);
      expect(mv.state()).toMatchObject({ phase: 'searching' });
      expect(await rest(`active/${v.uid}`)).toBeNull();

      const mx = matchmaker(x);
      await mx.join();
      const [sv, sx] = await Promise.all([paired(mv), paired(mx)]);
      expect(sv.mid).toBe(sx.mid);
      expect(await rest(`matches/${sv.mid}/meta`)).toMatchObject({ a: v.uid, b: x.uid });
    } finally {
      for (const mm of matchmakers) mm.dispose();
      await dropPlayer(v);
      proxy.close();
    }
  });

  it.skipIf(!RULES_FILE)('C7: QUEUE_QUERY_LIMIT older entries whose owners only claim to be online: two newer players still pair', async () => {
    const [a, b] = players;
    const crowd = Array.from({ length: QUEUE_QUERY_LIMIT }, (_, i) => `crowd${String(i).padStart(3, '0')}`);
    await seedEntries(crowd, () => ({ '.sv': 'timestamp' }));
    const ma = matchmaker(a);
    const mb = matchmaker(b);
    await ma.join();
    await mb.join();
    // Both are outside the queue query (the crowd fills it); each reads from its own position.
    const both = (await Promise.all([ma, mb].map((mm) =>
      until('paired', () => mm.state(), (s) => s.phase === 'paired', 6_000)))) as Paired[];
    expect(both[0].mid).toBe(both[1].mid);
    // The older entry created the match, and nobody had to delete the crowd for it.
    expect(await rest(`matches/${both[0].mid}/meta`)).toMatchObject({ a: a.uid, b: b.uid });
    const queue = (await rest('mm/q')) ?? {};
    expect(crowd.filter((uid) => queue[uid] !== undefined)).toHaveLength(QUEUE_QUERY_LIMIT);
  });

  it.skipIf(!RULES_FILE)('C7: entries at least queueMaxAgeMs old are deleted, whatever their owners\' presence says', async () => {
    const [a] = players;
    const old = serverNow() - TEST_LIMITS.queueMaxAgeMs - 1_000;
    const aged = ['aged0', 'aged1', 'aged2'];
    await seedEntries(aged, (i) => old + i);
    const ma = matchmaker(a);
    await ma.join();
    for (const uid of aged) await until(`${uid} deleted`, () => rest(`mm/q/${uid}`), (e) => e === null, 5_000);
    expect(await rest(`presence/${aged[0]}`)).toMatchObject({ on: true });
    expect(ma.state()).toMatchObject({ phase: 'searching' });
    expect(await rest('matches')).toBeNull();
  });
});
