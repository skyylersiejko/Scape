// Ranked matchmaking against the emulators: real accounts, the real rules, one database namespace.
// Blocks are tried in the casual queue as well.
//
// Skipped unless FIREBASE_DATABASE_EMULATOR_HOST is set, e.g. from bot-demo/:
//   FIREBASE_DATABASE_EMULATOR_HOST=127.0.0.1:9100 FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9199 \
//     nice -n 19 npx vitest run --maxWorkers=1 test/net/matchmaking-ranked.emulator.test.ts
// MM_RANKED_PROJECT_ID=demo-scape-<id> picks another project (and namespace) than
// demo-scape-mm-ranked. It clears that namespace, and deletes the Auth users it made, by uid.
//
// Two players, who join one after the other. Only their pairing updates may meet.

import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import type { DatabaseReference } from 'firebase/database';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { accountOf } from '../../src/net/account';
import { GUEST_NAME_STORAGE_KEY, ensureGuest } from '../../src/net/auth';
import { PROTOCOL_VERSION, utcDay, type MatchMode, type RatingRow } from '../../src/net/contract';
import { createFirebaseClient, deleteFirebaseClient, resolveOnlineConfig, type FirebaseClient, type OnlineConfig } from '../../src/net/firebase';
import { createMatchmaker, type Matchmaker, type MatchmakerOptions, type MatchmakingState } from '../../src/net/matchmaking';
import { startPresence, type PresenceHandle } from '../../src/net/presence';
import { beginPlacement, endPlacement, readPlacement, type PlacementEnd } from '../../src/net/placementRecord';
import { isServerTimeKnown, serverNow, watchServerTime } from '../../src/net/serverTime';
import { memoryStore as deviceStore } from '../../src/net/store';
import { settlePlacement, startPlacement } from '../../src/net/willowPlacement';
import { AUTH_HOST, deleteUsers, verifyByMail } from './account-emulator';
import { memoryStore } from './fakes';

const DB_HOST = process.env.FIREBASE_DATABASE_EMULATOR_HOST ?? '';
const PROJECT_ID = process.env.MM_RANKED_PROJECT_ID || 'demo-scape-mm-ranked';
if (!PROJECT_ID.startsWith('demo-scape-')) throw new Error(`MM_RANKED_PROJECT_ID must start with demo-scape-, not ${PROJECT_ID}`);
const NS = `${PROJECT_ID}-default-rtdb`;
const read = (path: string): any => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const RULES = read('../../../database.rules.json');
const CONFIG = read('../../tools/config/config.test.json');
const SEED = read('../../tools/config/seed.json') as Record<string, unknown>;
/** Any match id, for rows that name one. */
const MID = '-NabcdefghijklmnopqZ';
/** Somebody who is in the rows only: online and in the queue, with no client. */
const CAROL = 'rankedQueueCarol1';
const CLOSED = 'Ranked is unavailable right now';

type Paired = Extract<MatchmakingState, { phase: 'paired' }>;

interface Player {
  readonly client: FirebaseClient;
  readonly uid: string;
  readonly name: string;
  readonly presence: PresenceHandle;
  /** Whom this player's pairing updates named, in order. */
  readonly tried: string[];
}

/**
 * Where the race test holds pairing updates: each player's first one waits until the other's has
 * come too, and then both go out together. Under load one update could otherwise reach the server
 * before the other player had even looked, and the two would never meet.
 */
interface Gate {
  /** The players whose first pairing update has come. */
  readonly from: Set<string>;
  /** The updates that wait, as the calls that send them. */
  readonly waiting: Array<() => void>;
  /** Both waited here at once, so they went out together. */
  met: boolean;
  timer?: ReturnType<typeof setTimeout>;
}
/** How long an update waits at most for the other: longer than a ranked pairing's reads may take (5 s). */
const GATE_MS = 8_000;

describe.skipIf(!DB_HOST)(`ranked matchmaking on the emulators (${PROJECT_ID})`, { timeout: 30_000 }, () => {
  let config: OnlineConfig;
  let alice: Player;
  let bob: Player;
  let stopClock = () => {};
  const players: Player[] = [];
  const matchmakers: Matchmaker[] = [];
  const reported: string[] = [];
  const uids = new Set<string>();
  const run = `${Date.now() % 100_000_000}`;
  /** Set by the race test only. */
  let gate: Gate | null = null;

  function openGate(held: Gate): void {
    clearTimeout(held.timer);
    for (const send of held.waiting.splice(0)) send();
  }

  /** Owner access to this namespace (bypasses rules), for setup and for checking stored data. */
  async function rest(path: string, method = 'GET', body?: unknown): Promise<any> {
    const res = await fetch(`http://${DB_HOST}/${path}.json?ns=${NS}`, {
      method, headers: { Authorization: 'Bearer owner' }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`owner ${method} ${path}: HTTP ${res.status} ${await res.text()}`);
    return res.json();
  }

  async function until<T>(what: string, look: () => T | Promise<T>, accept: (value: T) => boolean = Boolean, timeoutMs = 10_000): Promise<T> {
    const stopAt = Date.now() + timeoutMs;
    for (;;) {
      const value = await look();
      if (accept(value)) return value;
      if (Date.now() > stopAt) throw new Error(`timed out waiting for ${what}; last value ${JSON.stringify(value)}`);
      await sleep(40);
    }
  }

  /** A page of its own with an account that may play ranked: email verified, inbox claimed, username taken. */
  async function open(name: string): Promise<Player> {
    const made = await createFirebaseClient(config, { name: `mm-ranked-${name}`, persistence: 'memory' });
    made.sdk.app.setLogLevel('error'); // the SDK logs every refused write; they are the point here
    const tried: string[] = [];
    const real = made.sdk.database;
    const update = ((target: DatabaseReference, values: object) => {
      const meta = Object.entries(values).find(([path]) => /^matches\/[^/]+\/meta$/.test(path));
      if (!meta) return real.update(target, values);
      tried.push((meta[1] as { b: string }).b);
      const held = gate;
      if (held === null || held.from.has(name)) return real.update(target, values);
      held.from.add(name);
      return new Promise<void>((resolve, reject) => {
        held.waiting.push(() => void real.update(target, values).then(resolve, reject));
        if (held.waiting.length === 2) held.met = true;
        if (held.from.size === 2) openGate(held);
        else held.timer ??= setTimeout(() => openGate(held), GATE_MS);
      });
    }) as typeof real.update;
    const client: FirebaseClient = { ...made, sdk: { ...made.sdk, database: { ...real, update } } };
    const me = await ensureGuest(client, { store: memoryStore({ [GUEST_NAME_STORAGE_KEY]: `Guest-${3001 + players.length}` }), page: null });
    uids.add(me.uid);
    const presence = startPresence(client, { uid: me.uid, name: me.name });
    const player = { client, uid: me.uid, name, presence, tried };
    players.push(player);
    await until(`${name} online`, () => rest(`presence/${me.uid}/on`));

    const account = accountOf(player);
    const email = `ranked-queue-${run}-${name.toLowerCase()}@test.invalid`;
    expect(await account.create({ email, password: 'not-a-real-password', username: name })).toEqual({ mail: null, username: null });
    await verifyByMail(email);
    expect(await account.checkVerified()).toBe(true);
    await until(`${name}'s account`, () => account.state.step, (step) => step === 'ready');
    // Presence takes the username a gap after its last write: the opponent reads it there.
    await until(`${name} listed under the username`, () => rest(`presence/${me.uid}/n`), (n) => n === name);
    return player;
  }

  async function close(player: Player): Promise<void> {
    accountOf(player).stop();
    await Promise.race([player.presence.stop().catch(() => {}), sleep(3_000)]);
    await deleteFirebaseClient(player.client).catch(() => {});
  }

  function matchmaker(player: Player, options: MatchmakerOptions = {}): Matchmaker {
    const mm = createMatchmaker({ ...player, serverNow }, {
      retainOnline: () => () => {},
      onError: (error, what) => reported.push(`${player.name} ${what}: ${String(error)}`),
      ...options,
    });
    matchmakers.push(mm);
    return mm;
  }

  /** Alice searches, then Bob: hers is the older entry. The newer one waits 0.3 s here, not 5 s. */
  async function search(mode: MatchMode = 'ranked', newerInitiatesAfterMs = 300): Promise<[Matchmaker, Matchmaker]> {
    const both = [matchmaker(alice, { newerInitiatesAfterMs }), matchmaker(bob, { newerInitiatesAfterMs })] as const;
    for (const mm of both) await mm.join(mode);
    return [...both];
  }
  const paired = (mm: Matchmaker) => until('a match', () => mm.state(), (state) => state.phase === 'paired') as Promise<Paired>;
  const searching = (...all: Matchmaker[]) => all.map((mm) => mm.state().phase);

  /** The ratings row of somebody who has played `g` ranked games. */
  const rating = (r: number, g: number, changes: Partial<RatingRow> = {}): RatingRow =>
    ({ r, g, w: g, l: 0, st: g, bs: g, best: r, dd: 0, dn: 0, at: 1, ...changes });
  const rate = (player: { uid: string }, r: number, g = 20, changes: Partial<RatingRow> = {}) =>
    rest(`ratings/${player.uid}`, 'PUT', rating(r, g, changes));
  /** One row for a pair, in both directions. */
  const pairRow = (kind: 'pair' | 'pp', row: object) => rest('', 'PATCH', {
    [`rk/${kind}/${alice.uid}/${bob.uid}`]: row, [`rk/${kind}/${bob.uid}/${alice.uid}`]: row,
  });

  /** Nothing is left of the last test but the players and their accounts. */
  async function reset(): Promise<void> {
    for (const mm of matchmakers.splice(0)) {
      await mm.cancel();
      mm.dispose();
    }
    for (const { client } of players) { // a matchmaker that was paired has left nothing; one that was disposed may have
      const { onDisconnect, ref } = client.sdk.database;
      for (const root of ['mm/q', 'mm/r']) await onDisconnect(ref(client.db, `${root}/${client.auth.currentUser!.uid}`)).cancel();
    }
    await rest('', 'PATCH', { mm: null, active: null, matches: null, rk: null, ratings: null, blocks: null, mod: null, config: CONFIG });
    for (const player of players) {
      player.tried.length = 0;
      await player.presence.setStatus('lobby');
    }
    reported.length = 0;
  }

  beforeAll(async () => {
    const [host, dbPort] = DB_HOST.split(':');
    const resolved = resolveOnlineConfig({
      VITE_FB_MODE: 'emulator', VITE_FB_PROJECT_ID: PROJECT_ID, VITE_FB_EMULATOR_HOST: host,
      VITE_FB_DATABASE_PORT: dbPort, VITE_FB_AUTH_PORT: AUTH_HOST.split(':')[1],
    });
    if (!resolved.ok) throw new Error(resolved.reason);
    config = resolved.config;
    await rest('.settings/rules', 'PUT', RULES);
    expect(await rest('.settings/rules')).toEqual(RULES);
    await rest('', 'DELETE');
    await rest('', 'PATCH', { ...SEED, config: CONFIG });
    alice = await open('Alice');
    bob = await open('Bob');
    stopClock = watchServerTime(alice.client);
    await until('the server clock', () => isServerTimeKnown());
  }, 60_000);

  beforeEach(reset);

  afterEach(() => {
    expect(reported).toEqual([]);
  });

  afterAll(async () => {
    for (const mm of matchmakers.splice(0)) mm.dispose();
    stopClock();
    for (const player of players) await close(player);
    await sleep(200);
    if (config) await rest('', 'DELETE');
    await deleteUsers(uids);
  }, 60_000);

  it('two players find each other: one match, and each is told what is at stake', async () => {
    await rate(alice, 1250, 14);
    await rate(bob, 1180, 30);
    const [a, b] = await search();
    const [seenByA, seenByB] = [await paired(a), await paired(b)];
    const { mid } = seenByA;
    expect(seenByA).toEqual({ phase: 'paired', mid, opponent: { uid: bob.uid, name: 'Bob' }, ranked: { win: 13, lose: 19, placement: false } });
    expect(seenByB).toEqual({ phase: 'paired', mid, opponent: { uid: alice.uid, name: 'Alice' }, ranked: { win: 19, lose: 13, placement: false } });

    const now = await rest('');
    expect(Object.keys(now.matches)).toEqual([mid]);
    expect(now.matches[mid].meta).toMatchObject({ a: alice.uid, b: bob.uid, mode: 'ranked', ra: 1250, rb: 1180, ga: 14, gb: 30, pl: false });
    expect(now.active).toEqual({ [alice.uid]: mid, [bob.uid]: mid });
    expect(now.rk.pend).toEqual({ [alice.uid]: mid, [bob.uid]: mid });
    expect(now.rk.pp[alice.uid][bob.uid]).toMatchObject({ n: 1, m: mid });
    await until('both entries deleted', () => rest('mm'), (mm) => mm === null);
    expect([...alice.tried, ...bob.tried]).toEqual([bob.uid]);

    // While it runs, any search leads back to it. When it is over, the next one waits for its result.
    for (const mode of ['casual', 'ranked'] as const) {
      a.reset();
      await a.join(mode);
      expect(await paired(a)).toEqual(seenByA);
    }
    a.reset();
    await rest('active', 'DELETE');
    await expect(a.join('ranked')).rejects.toThrow('Your last ranked match is still being settled');
    expect(await rest('mm')).toBeNull();
  });

  it('the first ranked search makes the rating, and in placement nothing is at stake', async () => {
    const [a, b] = await search();
    expect((await paired(a)).ranked).toEqual({ win: 16, lose: 16, placement: true });
    expect((await paired(b)).ranked?.placement).toBe(true);
    for (const { uid } of [alice, bob]) {
      expect(await rest(`ratings/${uid}`)).toMatchObject({ r: 1200, g: 0, best: 1200, dn: 0 });
    }
  });

  it('both initiate at the same moment: exactly one match', async () => {
    // Every round races: the gate holds each pairing update until the other player's has been sent
    // as well, and both reach the server together. One is applied, the rules refuse the other.
    for (let round = 1; round <= 3; round += 1) {
      await reset();
      const held: Gate = (gate = { from: new Set(), waiting: [], met: false });
      try {
        const [a, b] = await search('ranked', 0);
        const [seenByA, seenByB] = [await paired(a), await paired(b)];
        expect([held.met, alice.tried, bob.tried], `round ${round}: both updates sent together, one each`).toEqual([true, [bob.uid], [alice.uid]]);
        expect(seenByA.mid).toBe(seenByB.mid);
        expect(Object.keys(await rest('matches'))).toEqual([seenByA.mid]);
        expect((await rest(`rk/pp/${alice.uid}/${bob.uid}`)).n).toBe(1);
      } finally {
        gate = null;
        openGate(held); // nothing stays held
      }
    }
  });

  it('too far apart: nobody is tried, and whoever fits is found past the one who does not', async () => {
    await rate(alice, 1250);
    await rate(bob, 1651);
    const [a, b] = await search();
    await sleep(1_200);
    expect(searching(a, b)).toEqual(['searching', 'searching']);
    expect([...alice.tried, ...bob.tried]).toEqual([]);

    const at = Date.now();
    await rest('', 'PATCH', {
      [`ratings/${CAROL}`]: rating(1300, 9),
      [`presence/${CAROL}`]: { on: true, at, n: 'Carol', st: 'queue' },
      [`mm/r/${CAROL}`]: { at, v: PROTOCOL_VERSION, r: 1300 },
    });
    expect((await paired(a)).opponent).toEqual({ uid: CAROL, name: 'Carol' });
    expect(searching(b)).toEqual(['searching']);
    await rest(`presence/${CAROL}`, 'DELETE');
  });

  it.each([
    ['as many ranked games as two players may have in a day', 'pair', CONFIG.limits.pairPerDay],
    ['as many pairings as two players may have in a day', 'pp', CONFIG.limits.pairingsPerDay],
  ] as const)('%s: each tries once, and leaves the other alone', async (_, kind, n) => {
    await pairRow(kind, { d: utcDay(serverNow()), n, m: MID });
    const [a, b] = await search();
    await until('both to have tried', () => alice.tried.length + bob.tried.length, (count) => count === 2);
    await sleep(1_500);
    expect([alice.tried, bob.tried]).toEqual([[bob.uid], [alice.uid]]);
    expect(searching(a, b)).toEqual(['searching', 'searching']);
    expect(await rest('matches')).toBeNull();
  });

  it("yesterday's games count no more, and today's pairings count on", async () => {
    const day = utcDay(serverNow());
    await pairRow('pair', { d: day - 1, n: CONFIG.limits.pairPerDay, m: MID });
    await pairRow('pp', { d: day, n: 1, m: MID });
    const [a, b] = await search();
    const { mid } = await paired(a);
    await paired(b);
    expect(await rest(`rk/pp/${bob.uid}/${alice.uid}`)).toEqual({ d: day, n: 2, m: mid });
  });

  it("after the day's last ranked game the search does not begin, and says when it can", async () => {
    await rate(alice, 1250, 14, { dd: utcDay(serverNow()), dn: CONFIG.limits.rankedPerDay });
    await expect(matchmaker(alice).join('ranked')).rejects.toThrow(/^You've played today's 4 ranked games\. More from /);
    expect(await rest('mm')).toBeNull();
  });

  describe.each(['ranked', 'casual'] as const)('a block, in %s', (mode) => {
    it.each([
      ['the one who waits longer', () => [alice, bob]],
      ['the newcomer', () => [bob, alice]],
    ] as const)('by %s: no match until it is taken back', async (_, who) => {
      const [blocker, other] = who();
      await rest(`blocks/${blocker.uid}/${other.uid}`, 'PUT', { at: Date.now() });
      const [a, b] = await search(mode);
      await until('the other to have tried', () => other.tried.length);
      await sleep(1_500);
      expect(searching(a, b)).toEqual(['searching', 'searching']);
      expect(await rest('matches')).toBeNull();
      expect(blocker.tried).toEqual([]);
      if (mode === 'ranked') expect(other.tried).toEqual([blocker.uid]);

      await rest(`blocks/${blocker.uid}`, 'DELETE');
      expect((await paired(a)).mid).toBe((await paired(b)).mid);
    });
  });

  it('ranked switched off in the middle of a search: it ends for both, with the reason, and nothing stays', async () => {
    await rate(alice, 1250);
    await rate(bob, 1700);
    const [a, b] = await search();
    b.setWillow(true);
    expect(Object.keys(await rest('mm/r')).sort()).toEqual([alice.uid, bob.uid].sort());
    await rest('config/flags/ranked', 'PUT', false);
    for (const mm of [a, b]) {
      await until('the end of the search', () => mm.state(), (state) => state.phase === 'error');
      expect(mm.state()).toEqual({ phase: 'error', mode: 'ranked', message: CLOSED });
    }
    await until('both entries deleted', () => rest('mm'), (mm) => mm === null);
    await until('both back in the lobby', () => rest('presence'), (rows) => [alice, bob].every(({ uid }) => rows[uid].st === 'lobby'));
    await expect(a.join('ranked')).rejects.toThrow(CLOSED);

    await rest('config/flags/ranked', 'PUT', true);
    await until('ranked open again', async () => a.join('ranked').then(() => true, () => false));
    expect(a.state()).toMatchObject({ phase: 'searching', mode: 'ranked' });
  });

  it('a ban in the middle of a search ends it, too', async () => {
    const mm = matchmaker(alice);
    await mm.join('ranked');
    await rest(`mod/rb/${alice.uid}`, 'PUT', { until: Date.now() + 3_600_000, why: 'a test', at: Date.now(), log: MID });
    await until('the end of the search', () => mm.state(), (state) => state.phase === 'error');
    expect(mm.state()).toMatchObject({ mode: 'ranked', message: expect.stringMatching(/^You can't play ranked until .* \(a test\)$/) });
    await until('the entry deleted', () => rest('mm'), (all) => all === null);
  });

  it('cancel(): the server has removed the entry by the time it answers', async () => {
    const mm = matchmaker(alice);
    await mm.join('ranked');
    expect(await rest(`mm/r/${alice.uid}`)).toMatchObject({ v: PROTOCOL_VERSION, r: 1200 });
    await mm.cancel();
    expect(await rest('mm')).toBeNull();
    expect(mm.state()).toEqual({ phase: 'idle' });
  });

  it('a lost connection takes the entry away, and the next one brings it back with the rating of then', async () => {
    const mm = matchmaker(alice);
    await mm.join('ranked');
    const { goOffline, goOnline } = alice.client.sdk.database;
    goOffline(alice.client.db);
    await until('the entry deleted', () => rest('mm'), (all) => all === null);
    await rate(alice, 1231, 15);
    goOnline(alice.client.db);
    expect(await until('the entry', () => rest(`mm/r/${alice.uid}`))).toMatchObject({ r: 1231 });
    expect(mm.state()).toMatchObject({ phase: 'searching', mode: 'ranked' });
  });

  // ── Placement games against Willow (N20.10) ──

  /** Alice's ranked search becomes a placement game, played on her device and ended `how`. */
  async function placementGame(how: PlacementEnd | null): Promise<{ store: ReturnType<typeof deviceStore>; at: number }> {
    const a = matchmaker(alice);
    await a.join('ranked');
    const store = deviceStore();
    expect(await startPlacement({ client: alice.client, uid: alice.uid, serverNow }, a, store)).toBe('started');
    expect(a.state()).toEqual({ phase: 'idle' });
    expect(await rest(`mm/r/${alice.uid}`)).toBeNull();
    const { at } = await rest(`rk/wt/${alice.uid}`);
    expect(readPlacement(store)).toEqual({ of: alice.uid, at, start: null, end: null, how: null });
    if (how !== null) {
      beginPlacement(store);
      endPlacement(store, how);
    }
    return { store, at };
  }
  const settle = (store: ReturnType<typeof deviceStore>) => settlePlacement({ client: alice.client, uid: alice.uid, serverNow }, store);

  it('a placement game against Willow: its ticket ends the search, and back in the lobby it counts once; the game that places goes on the board', async () => {
    await rate(alice, 1200, 0);
    const first = await placementGame('lost');
    expect(await settle(first.store)).toEqual({ game: 1, of: 2 });
    expect(await rest(`ratings/${alice.uid}`)).toMatchObject({ r: 1200, g: 1, w: 0, l: 0, st: 0, dd: utcDay(serverNow()), dn: 1 });
    expect(await rest(`ratings/${alice.uid}/m`)).toBeNull();
    expect(await rest(`rk/wt/${alice.uid}`)).toBeNull();
    expect(readPlacement(first.store)).toBeNull();
    expect(await settle(first.store)).toBeNull(); // once

    const second = await placementGame('won');
    expect(await settle(second.store)).toEqual({ game: 2, of: 2 });
    expect(await rest(`ratings/${alice.uid}`)).toMatchObject({ g: 2, w: 0, l: 0, dn: 2 });
    expect(await rest(`lb/S1/${alice.uid}`)).toEqual({ r: 1200, n: 'Alice' });
    await rest('lb', 'DELETE');
  });

  it('a placement game conceded does not count: its ticket goes, and the rating stays', async () => {
    await rate(alice, 1200, 0);
    const { store } = await placementGame('conceded');
    expect(await settle(store)).toBeNull();
    expect(await rest(`rk/wt/${alice.uid}`)).toBeNull();
    expect(await rest(`ratings/${alice.uid}`)).toMatchObject({ g: 0 });
  });

  it('a ticket left open goes with the next ranked join, and the search goes on', async () => {
    await rate(alice, 1200, 0);
    const { store } = await placementGame(null);
    const again = matchmaker(alice);
    await again.join('ranked');
    expect(again.state()).toMatchObject({ phase: 'searching', mode: 'ranked' });
    expect(await rest(`rk/wt/${alice.uid}`)).toBeNull();
    expect(await settle(store)).toBeNull();
    expect(readPlacement(store)).toBeNull();
  });

  it('a placed player gets no ticket: the rules refuse it and the search goes on', async () => {
    await rate(alice, 1200, 2);
    const a = matchmaker(alice);
    await a.join('ranked');
    const store = deviceStore();
    expect(await startPlacement({ client: alice.client, uid: alice.uid, serverNow }, a, store)).toBe('refused');
    expect(a.state()).toMatchObject({ phase: 'searching', mode: 'ranked' });
    expect(await rest(`rk/wt/${alice.uid}`)).toBeNull();
    expect(await rest(`mm/r/${alice.uid}`)).toMatchObject({ v: PROTOCOL_VERSION, r: 1200 });
    expect(readPlacement(store)).toBeNull();
  });

  it('signing out ends a ranked search on the server, and the account is offline', async () => {
    const dave = await open('Dave');
    const mm = matchmaker(dave);
    await mm.join('ranked');
    expect(Object.keys(await rest('mm/r'))).toEqual([dave.uid]);
    await accountOf(dave).signOut(mm);
    expect(dave.client.auth.currentUser).toBeNull();
    expect(await rest('mm')).toBeNull();
    expect(await rest(`presence/${dave.uid}/on`)).toBe(false);
    expect(mm.state()).toEqual({ phase: 'idle' });
    players.pop();
    matchmakers.pop()?.dispose();
    await close(dave);
  });
});
