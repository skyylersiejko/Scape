// Taking over from another tab (src/net/tabLock.ts) with the real SDK, the real rules and the real
// server: two clients that are the same player, and an opponent who watches. What counts is what
// the opponent gets to see: never that the player has gone; and that nobody is paired with a search
// that nobody will open: the first tab ends it before it goes, and the new one opens what it made.
// The browser's part, the lock, is a stand-in (tabLock-fakes.ts); in real browsers: test/e2e/reconnect.
//
// Skipped unless FIREBASE_DATABASE_EMULATOR_HOST is set. Run by path, from bot-demo/:
//   FIREBASE_DATABASE_EMULATOR_HOST=127.0.0.1:9100 FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9199 \
//     nice -n 19 npx vitest run --maxWorkers=1 test/net/tabLock.emulator.test.ts
// Uses the demo project demo-scape-reconnect-tabs, or the one RECONNECT_TABS_PROJECT_ID names, and
// empties it.
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { toActOf } from '../../src/match/online/moves';
import { watchActiveMatch } from '../../src/match/online/rejoin';
import type { OnlineMatchSession } from '../../src/match/online/session';
import { memoryStore } from '../../src/match/online/storage';
import { ensureGuest } from '../../src/net/auth';
import {
  PROTOCOL_VERSION, SECRET_STORAGE_PREFIX, TEST_LIMITS, activePath, matchPresencePath, pairUpdate, presencePath, queueEntryPath,
  voidPath, type Limits,
} from '../../src/net/contract';
import { createFirebaseClient, deleteFirebaseClient } from '../../src/net/firebase';
import { createMatchmaker, type Matchmaker } from '../../src/net/matchmaking';
import { startPresence } from '../../src/net/presence';
import { LETTING_GO_MS, createTabGuard, webLock, type TabGuard } from '../../src/net/tabLock';
import {
  DB_HOST, PROJECT_ID, createPlayer, emulatorConfig, loadRules, pair, rest, sessionFor, until, type Player,
} from '../match/resilience/emulator';
import { FakeChannels, FakeLocks } from './tabLock-fakes';

// The helper takes its project from MATCH_RES_PROJECT_ID when it is loaded: this file's own,
// given back afterwards for the files that follow in this worker.
const usual = vi.hoisted(() => {
  const value = process.env.MATCH_RES_PROJECT_ID;
  process.env.MATCH_RES_PROJECT_ID = process.env.RECONNECT_TABS_PROJECT_ID || 'demo-scape-reconnect-tabs';
  return value;
});
afterAll(() => {
  if (usual === undefined) delete process.env.MATCH_RES_PROJECT_ID;
  else process.env.MATCH_RES_PROJECT_ID = usual;
});

/** Nothing here waits for a player's clock to run out: long turns, and a turn window to match (windowMs = 3 turnMs). */
const limits: Limits = Object.freeze({
  ...TEST_LIMITS, turnShownMs: 29_000, turnMs: 30_000, windowMs: 90_000, windowShownMs: 89_000,
  abandonMs: 30_000, ancientMs: 30_000, noShowMs: 30_000, revealMs: 30_000,
});
/** How long the server takes at most to notice a closed connection and tell the others. */
const SEEN_MS = 1_500;

interface Tab extends Player {
  readonly guard: TabGuard;
  readonly openMatch: Mock<(mid: string) => void>;
  readonly leave: Mock<() => void>;
  /** The page's mm.cancel() (main.ts); nothing until a test gives it a matchmaker. */
  readonly cancelSearch: Mock<() => Promise<void> | void>;
}

describe.skipIf(!DB_HOST)(`taking over from another tab, on the emulators (${PROJECT_ID})`, { timeout: 40_000 }, () => {
  let opponent: Player;
  let count = 0;
  /** This browser: its tabs are one player. */
  let locks: FakeLocks;
  let channels: FakeChannels;
  let tabs: Tab[] = [];
  let sessions: OnlineMatchSession[] = [];
  let offs: Array<() => void> = [];

  beforeAll(async () => {
    await loadRules(limits);
    await rest('', 'PUT', null);
    opponent = await createPlayer(emulatorConfig(), 'tabs-opponent');
  }, 60_000);

  beforeEach(() => {
    locks = new FakeLocks();
    channels = new FakeChannels();
  });

  afterEach(async () => {
    for (const off of offs.splice(0)) off();
    for (const session of sessions.splice(0)) await Promise.race([session.dispose(), sleep(1_000)]);
    for (const tab of tabs.splice(0)) await tab.close();
  });

  afterAll(async () => {
    await opponent?.close();
    await rest('', 'PUT', null);
  });

  const guardOf = () => createTabGuard({ lock: (onLost) => webLock(locks, onLost), channel: channels.port(), reload: () => {} });

  /** The first tab: it is online as a new player, and has the lock. */
  async function firstTab(): Promise<Tab> {
    const guard = guardOf();
    await guard.ask();
    const player = await createPlayer(emulatorConfig(), `tabs-${++count}`);
    const tab: Tab = Object.assign(player, {
      guard, openMatch: vi.fn<(mid: string) => void>(), leave: vi.fn<() => void>(), cancelSearch: vi.fn<() => Promise<void> | void>(),
    });
    tabs.push(tab);
    await guard.opened(tab);
    return tab;
  }

  /** The same player opens the game in another tab and goes on there, as main.ts and budget.ts do it. */
  async function takeOver(first: Tab): Promise<Tab> {
    const guard = guardOf();
    await guard.ask();
    expect(guard.state).toBe('elsewhere');
    guard.useHere();
    await until('the lock', () => guard.state === 'here');
    expect(first.guard.state).toBe('left');
    const tab = await signIn(first, guard);
    await guard.opened(tab);
    return tab;
  }

  /** The browser's sign-in on a page of another tab, which has `guard`. */
  async function signIn(first: Tab, guard: TabGuard): Promise<Tab> {
    const client = await createFirebaseClient(emulatorConfig(), { name: `tabs-${++count}`, persistence: 'memory' });
    await client.auth.authStateReady();
    await client.auth.updateCurrentUser(first.client.auth.currentUser); // the browser keeps one sign-in for all its tabs
    const me = await ensureGuest(client, { store: null });
    expect(me.uid).toBe(first.uid);
    const presence = startPresence(client, { uid: me.uid, name: me.name, status: 'lobby' });
    const db = client.sdk.database;
    const tab: Tab = {
      ...first, client, presence, guard, openMatch: vi.fn<(mid: string) => void>(), leave: vi.fn<() => void>(),
      cancelSearch: vi.fn<() => Promise<void> | void>(),
      goOffline: () => db.goOffline(client.db),
      close: async () => {
        await Promise.race([presence.stop(), sleep(1_000)]);
        await deleteFirebaseClient(client);
      },
    };
    tabs.push(tab);
    return tab;
  }

  /** The page's matchmaker (main.ts): searches in the casual queue; the tab's search is this one. */
  function searchIn(tab: Tab): Matchmaker {
    const mm = createMatchmaker({ client: tab.client, uid: tab.uid, presence: tab.presence, serverNow: tab.serverNow }, { limits, retainOnline: () => () => {} });
    offs.push(() => mm.dispose());
    tab.cancelSearch.mockImplementation(() => mm.cancel());
    tab.leave.mockImplementation(() => mm.dispose()); // endOnlineSession
    return mm;
  }

  /**
   * The opponent pairs with the player's search, as their matchmaker does: their entry, the pairing, their
   * entry gone. Their entry is made the older one (written as the owner), so the pairing is theirs to make
   * (CONTRACT.md §6.2): the player's own matchmaker, which still searches here, would pair first at times.
   */
  async function pairWith(uid: string): Promise<string> {
    await rest(activePath(opponent.uid), 'DELETE'); // the match of an earlier test
    const { at } = await rest(queueEntryPath(uid));
    await rest(queueEntryPath(opponent.uid), 'PUT', { at: at - 1, v: PROTOCOL_VERSION });
    const db = opponent.client.sdk.database;
    const mid = db.push(db.ref(opponent.client.db, 'matches')).key!;
    await db.update(db.ref(opponent.client.db), pairUpdate(mid, opponent.uid, uid, db.serverTimestamp()));
    await db.remove(db.ref(opponent.client.db, queueEntryPath(opponent.uid)));
    return mid;
  }

  /** Everything the opponent's client is told about a row. */
  function seen(path: string): unknown[] {
    const values: unknown[] = [];
    const db = opponent.client.sdk.database;
    offs.push(db.onValue(db.ref(opponent.client.db, path), (snap) => void values.push(snap.val())));
    return values;
  }

  function open(player: Player, mid: string): OnlineMatchSession {
    const session = sessionFor(player, mid, limits);
    sessions.push(session);
    return session;
  }

  const phases = (...all: OnlineMatchSession[]) => all.map((session) => session.phase);

  it('in a match: the opponent never sees the player go, and the match goes on in the new tab', async () => {
    const first = await firstTab();
    const mid = await pair(first, opponent);
    const mine = open(first, mid);
    const theirs = open(opponent, mid);
    await mine.start();
    await theirs.start();
    await until('both picking', () => phases(mine, theirs), (all) => all.every((phase) => phase === 'picking'));
    await mine.pick('misty_isle');
    await theirs.pick('nest_of_swarm');
    await until('both playing', () => phases(mine, theirs), (all) => all.every((phase) => phase === 'playing'));

    const inMatch = seen(`${matchPresencePath(mid, first.uid)}/on`);
    const inLobby = seen(`${presencePath(first.uid)}/on`);
    await until('what is there now', () => [inMatch.length, inLobby.length], ([a, b]) => a > 0 && b > 0);

    const second = await takeOver(first);
    expect(second.openMatch).toHaveBeenCalledWith(mid);
    await until('the first tab to leave', () => first.leave.mock.calls.length === 1);
    const resumed = open(second, mid);
    await resumed.start();
    await until('the match in the new tab', () => resumed.phase === 'playing');
    void mine.dispose(); // the first tab's screen is taken down: "off", into a closed connection
    await first.presence.setStatus('lobby');
    await sleep(SEEN_MS);

    expect([...new Set(inMatch)]).toEqual([true]);
    expect([...new Set(inLobby)]).toEqual([true]);
    expect(await rest(presencePath(first.uid))).toMatchObject({ on: true, st: 'match' });
    expect((await rest(matchPresencePath(mid, first.uid))).on).toBe(true);

    // The player who is to move moves, whichever of the two it is.
    const mover = toActOf(resumed.state()!) === first.uid ? resumed : theirs;
    expect(await mover.submit({ t: 'advancePhase' })).toMatchObject({ ok: true });
    await until('the move on both sides', () => [resumed.seq(), theirs.seq()], ([a, b]) => a === 1 && b === 1);

    // And what the opponent sees is what there is: the new tab goes, and nobody takes over.
    second.goOffline();
    await until('the opponent to hear of it', () => [inMatch.at(-1), inLobby.at(-1)], ([a, b]) => a === false && b === false);
  });

  it('in the queue: the player stays online, and the search ends at once, before the first tab goes', async () => {
    const first = await firstTab();
    const mm = searchIn(first);
    let ended = false;
    first.cancelSearch.mockImplementation(() => mm.cancel().then(() => void (ended = true)));
    let endedBeforeLeaving: boolean | null = null;
    first.leave.mockImplementation(() => {
      endedBeforeLeaving = ended;
      mm.dispose();
    });
    await mm.join();
    expect(await rest(queueEntryPath(first.uid))).not.toBeNull();
    const inLobby = seen(`${presencePath(first.uid)}/on`);

    const second = await takeOver(first);
    expect(first.cancelSearch).toHaveBeenCalledTimes(1);
    expect(second.openMatch).not.toHaveBeenCalled();
    await until('the first tab to leave', () => first.leave.mock.calls.length === 1);
    expect(endedBeforeLeaving).toBe(true); // the server had the entry out before the connection closed
    await sleep(SEEN_MS);
    expect(await rest(queueEntryPath(first.uid))).toBeNull();
    expect([...new Set(inLobby)]).toEqual([true]);
    expect(await rest(presencePath(first.uid))).toMatchObject({ on: true, st: 'lobby' });

    // Somebody who presses Play Online now finds no search of this player to pair with.
    await rest(activePath(opponent.uid), 'DELETE'); // the match of an earlier test
    const theirs = createMatchmaker({ client: opponent.client, uid: opponent.uid, presence: opponent.presence, serverNow: opponent.serverNow }, { limits, retainOnline: () => () => {} });
    try {
      await theirs.join();
      await sleep(SEEN_MS);
      expect(theirs.state().phase).toBe('searching');
      expect(await rest(activePath(first.uid))).toBeNull();
      expect(second.openMatch).not.toHaveBeenCalled();
    } finally {
      await theirs.cancel();
      theirs.dispose();
    }
  });

  it('a match made with the search before it has ended opens in the new tab (review client C1)', async () => {
    const first = await firstTab();
    const mm = searchIn(first);
    let endSearch!: () => void;
    const ending = new Promise<void>((resolve) => { endSearch = resolve; });
    first.cancelSearch.mockImplementation(async () => {
      await ending; // the server is slow to take the entry out: the opponent pairs with it meanwhile
      await mm.cancel();
    });
    await mm.join();
    await until('the search', () => mm.state().phase === 'searching');
    // The other tab was signed in before, and takes over with the session it has: it looks at once.
    const guard = guardOf();
    await guard.ask();
    expect(guard.state).toBe('elsewhere');
    const second = await signIn(first, guard);
    await guard.opened(second);
    const takenAt = Date.now();
    guard.useHere();
    await until('the new tab to arrive', () => channels.said.some((m) => (m as { t: string }).t === 'arrived'));
    expect(channels.said).toContainEqual({ t: 'arrived', mid: null }); // it looked before the pairing
    expect(first.leave).not.toHaveBeenCalled(); // still online: its search has not ended

    const mid = await pairWith(first.uid);
    // Within LETTING_GO_MS of the takeover, else the first tab has gone without waiting for its search.
    expect(Date.now() - takenAt).toBeLessThan(LETTING_GO_MS);
    endSearch();
    await until('the match in the new tab', () => second.openMatch.mock.calls.length > 0);
    expect(second.openMatch.mock.calls).toEqual([[mid]]);
    expect(first.leave).toHaveBeenCalledTimes(1);
    expect(channels.said.map((m) => (m as { t: string }).t).filter((t) => t === 'arrived' || t === 'gone')).toEqual(['arrived', 'gone']);
    expect(await rest(activePath(first.uid))).toBe(mid);
  });

  it("a match that no tab opens: the lobby's Match in progress goes once the opponent voids it (review client C1)", async () => {
    const first = await firstTab();
    const mid = await pair(first, opponent);
    const store = memoryStore({ [SECRET_STORAGE_PREFIX + mid]: 'a'.repeat(64) });
    const seen: Array<string | null> = [];
    offs.push(watchActiveMatch(first, (reported) => void seen.push(reported), { store }));
    await until('Match in progress', () => seen.at(-1) === mid);
    await rest(voidPath(mid), 'PUT', { why: 'noshow', by: opponent.uid, at: Date.now() }); // as the opponent's session, after noShowMs
    await until('the lobby without it', () => seen.at(-1) === null);
    expect(seen).toEqual([mid, null]);
    await until('the secret to go', () => store.keys().length === 0); // once the server has answered
    expect(await rest(activePath(first.uid))).toBeNull(); // the rules let the player delete it
    expect(await rest(activePath(opponent.uid))).toBe(mid); // the opponent's own lock is theirs
  });
});
