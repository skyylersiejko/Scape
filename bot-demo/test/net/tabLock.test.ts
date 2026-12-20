// One online tab per browser (src/net/tabLock.ts), with a fake browser and a fake database
// (tabLock-fakes.ts): who has the lock, and above all the handover in the middle of a match, in
// which the opponent must never see the player leave. The same with the real SDK and server:
// tabLock.emulator.test.ts; in real browsers: test/e2e/reconnect.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activePath, matchPresencePath, metaPath, presencePath, queueEntryPath } from '../../src/net/contract';
import { PRESENCE_GAP_MS, ownPresence, startPresence } from '../../src/net/presence';
import {
  ARRIVAL_WAIT_MS,
  KEEP_KEY,
  KEEP_MS,
  LEFT_KEY,
  LETTING_GO_MS,
  TAKE_WAIT_MS,
  USE_HERE_KEY,
  channelLock,
  createTabGuard,
  webLock,
  type LockPort,
  type TabGuard,
  type TabStorage,
} from '../../src/net/tabLock';
import { FakeChannels, FakeLocks, FakeServer, LAG_MS, tabStorage, type FakeClient } from './tabLock-fakes';

const ME = 'u1';
const MID = '-Nx_9abcdefghijklmno';
const MATCH_ROW = matchPresencePath(MID, ME);
const LOBBY_ROW = presencePath(ME);
const QUEUE_ROW = queueEntryPath(ME);

const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const warn = vi.spyOn(console, 'warn');

beforeEach(() => {
  vi.useFakeTimers();
  warn.mockReset().mockImplementation(() => {});
  const marks = new Map<string, string>();
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => marks.get(key) ?? null,
    setItem: (key: string, value: string) => void marks.set(key, value),
    removeItem: (key: string) => void marks.delete(key),
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

// ── The lock ──────────────────────────────────────────────────────────────────

const KINDS: Array<[string, () => (onLost: () => void) => LockPort]> = [
  ['Web Locks', () => {
    const locks = new FakeLocks();
    return (onLost) => webLock(locks, onLost);
  }],
  ['a channel between the tabs', () => {
    const channels = new FakeChannels();
    return (onLost) => channelLock(channels.port(), onLost);
  }],
];

describe.each(KINDS)('the lock, over %s', (_name, browser) => {
  /** Two tabs of one browser. `lost` has the names of those the lock was taken from. */
  function tabs() {
    const open = browser();
    const lost: string[] = [];
    return { a: open(() => lost.push('a')), b: open(() => lost.push('b')), lost };
  }
  async function take(tab: LockPort): Promise<boolean> {
    const taken = tab.take(TAKE_WAIT_MS);
    await wait(TAKE_WAIT_MS + LAG_MS);
    return taken;
  }

  it('is free for the first tab and not for the second, until it is given back', async () => {
    const { a, b, lost } = tabs();
    expect(await take(a)).toBe(true);
    expect(await take(a)).toBe(true);
    expect(await take(b)).toBe(false);
    a.release();
    expect(await take(b)).toBe(true);
    expect(await take(a)).toBe(false);
    expect(lost).toEqual([]);
  });

  it('can be stolen, and the tab that had it hears of it once', async () => {
    const { a, b, lost } = tabs();
    await take(a);
    await Promise.all([b.steal(), wait(LAG_MS)]);
    await wait(10);
    expect(lost).toEqual(['a']);
    a.release(); // must not give away what is now b's
    expect(await take(a)).toBe(false);
    await Promise.all([a.steal(), wait(LAG_MS)]);
    await wait(10);
    expect(lost).toEqual(['a', 'b']);
    expect(await take(a)).toBe(true);
  });

  it('two tabs that ask at once: one gets it', async () => {
    const { a, b } = tabs();
    const both = Promise.all([a.take(TAKE_WAIT_MS), b.take(TAKE_WAIT_MS)]);
    await wait(TAKE_WAIT_MS * 2 + LAG_MS);
    expect((await both).filter(Boolean)).toHaveLength(1);
  });

  it('a tab that steals it before its question is answered has it', async () => {
    const { a, b, lost } = tabs();
    await take(a);
    const asked = b.take(TAKE_WAIT_MS);
    const stolen = b.steal();
    await wait(TAKE_WAIT_MS * 2);
    await stolen;
    expect(await asked).toBe(true);
    expect(lost).toEqual(['a']);
    expect(await take(a)).toBe(false);
  });
});

it('a page that is loaded again gets its lock back although the old page lets go of it late', async () => {
  const locks = new FakeLocks();
  const before = webLock(locks, () => {});
  const first = before.take(TAKE_WAIT_MS);
  await wait(LAG_MS);
  expect(await first).toBe(true);
  const after = webLock(locks, () => {}).take(TAKE_WAIT_MS);
  await wait(TAKE_WAIT_MS - 100);
  before.release();
  await wait(LAG_MS);
  expect(await after).toBe(true);
});

// ── The handover ──────────────────────────────────────────────────────────────

/** A browser, its tabs, and the database that the opponent watches. */
function browser() {
  const locks = new FakeLocks();
  const channels = new FakeChannels();
  const server = new FakeServer();
  let count = 0;

  /** A page in a new tab, or, given that tab's storage, the page that a tab has loaded again. */
  function tab(storage: TabStorage = tabStorage()) {
    const name = 'ABCDEF'[count++];
    const fake = server.client(name);
    const reload = vi.fn();
    const openMatch = vi.fn();
    const leave = vi.fn();
    /** The page's matchmaker: by default no search, which ends at once. */
    const cancelSearch = vi.fn<() => Promise<void> | void>();
    const channel = channels.port();
    const guard: TabGuard = createTabGuard({ lock: (onLost) => webLock(locks, onLost), channel, reload, storage });
    const opened = vi.fn();
    return {
      name, fake, guard, reload, openMatch, leave, cancelSearch, channel, opened, storage,
      /** Signs in and announces the player, as main.ts does once the tab is admitted. */
      async open(status: 'lobby' | 'match' = 'lobby'): Promise<void> {
        fake.connect();
        startPresence(fake.client, { uid: ME, name: 'Guest-1234', status });
        void guard.opened({ client: fake.client, uid: ME, openMatch, leave, cancelSearch }).then(opened);
        await wait(0);
      },
    };
  }
  type Tab = ReturnType<typeof tab>;

  /** The first tab, in a match. Its session has armed and announced the match presence. */
  async function inMatch(): Promise<Tab> {
    const a = tab();
    void a.guard.ask();
    await wait(LAG_MS);
    await a.open('match');
    server.rows.set(activePath(ME), MID);
    server.rows.set(metaPath(MID), { a: ME, b: 'u2' });
    await announce(a.fake);
    server.changes.length = 0;
    return a;
  }

  /** The first tab, in the lobby with a search going: its entry is in the queue. */
  async function searching(): Promise<Tab> {
    const a = tab();
    void a.guard.ask();
    await wait(LAG_MS);
    await a.open('lobby');
    await wait(200);
    server.rows.set(QUEUE_ROW, { t: 1 });
    server.changes.length = 0;
    return a;
  }

  return { locks, channels, server, tab, inMatch, searching };
}

/**
 * A search that ends when the test says so, as the matchmaker's cancel() does once the server has
 * the entry out of the queue (removed from the tab's own connection).
 */
function heldSearch(fake: FakeClient): { cancel: () => Promise<void>; end: () => void } {
  let ended: (() => void) | null = null;
  return {
    cancel: () => new Promise<void>((resolve) => { ended = resolve; }),
    end() {
      const { database } = fake.client.sdk;
      void database.remove(database.ref(fake.client.db, QUEUE_ROW)).then(() => ended?.());
    },
  };
}

/** The opponent's pairing lands: their match, and the player's lock on it. */
function pairedByOpponent(server: FakeServer): void {
  server.put(metaPath(MID), { a: 'u2', b: ME }, 'opponent');
  server.put(activePath(ME), MID, 'opponent');
}

const said = (channels: FakeChannels) => channels.said.map((m) => (m as { t: string }).t);

/** What the match session does on every connect (session.ts announce). */
async function announce(fake: FakeClient): Promise<void> {
  const { database } = fake.client.sdk;
  const row = database.ref(fake.client.db, MATCH_ROW);
  void database.onDisconnect(row).set({ on: false });
  void database.set(row, { on: true });
  await wait(200);
}

/** What its dispose() does when the screen is taken down: off, and nothing armed any more. */
function dispose(fake: FakeClient): void {
  const { database } = fake.client.sdk;
  const row = database.ref(fake.client.db, MATCH_ROW);
  void database.set(row, { on: false });
  void database.onDisconnect(row).cancel();
}

const isOn = (value: unknown) => (value as { on: boolean }).on;
/** Whose writes (or lost connections) changed a row, in order. */
const writersOf = (server: FakeServer, path: string) => server.changes.filter((c) => c.path === path).map((c) => c.by);

/** Asks, is told that another tab is online, and goes on here. */
async function useHere(tab: { guard: TabGuard }): Promise<void> {
  void tab.guard.ask();
  await wait(TAKE_WAIT_MS + LAG_MS);
  expect(tab.guard.state).toBe('elsewhere');
  tab.guard.useHere();
  await wait(LAG_MS);
  expect(tab.guard.state).toBe('here');
}

describe('taking over from another tab', () => {
  it('in a match: the opponent never sees the player go, whatever the old tab does afterwards', async () => {
    const { server, tab, inMatch } = browser();
    const a = await inMatch();
    const b = tab();
    await useHere(b);
    expect(a.guard.state).toBe('left');
    await wait(3_000); // the new tab is still loading
    expect(a.fake.online).toBe(true);
    await b.open();
    await wait(1_000);

    expect(b.openMatch).toHaveBeenCalledWith(MID);
    expect(b.opened).toHaveBeenCalledTimes(1);
    expect(a.fake.online).toBe(false);
    expect(a.leave).toHaveBeenCalledTimes(1);
    dispose(a.fake); // its screens are taken down
    void ownPresence(a.fake.client)?.setStatus('lobby');
    await wait(60_000);

    const seen = [...server.history(MATCH_ROW), ...server.history(LOBBY_ROW)];
    expect(seen.length).toBeGreaterThan(1);
    expect(seen.map(isOn)).not.toContain(false);
    expect(isOn(server.rows.get(MATCH_ROW))).toBe(true);
    expect(server.rows.get(LOBBY_ROW)).toMatchObject({ on: true, st: 'match' });
  });

  it('the old tab goes only after the new one has announced the player', async () => {
    const { server, channels, tab, inMatch } = browser();
    const a = await inMatch();
    const b = tab();
    await useHere(b);
    await b.open();
    let arrivedAt = 0;
    while (!channels.said.some((m) => (m as { t: string }).t === 'arrived')) {
      expect(a.fake.online).toBe(true);
      await wait(5);
      arrivedAt += 5;
      expect(arrivedAt).toBeLessThan(1_000);
    }
    expect(server.changes.filter((change) => change.by === 'B').map((change) => change.path)).toContain(MATCH_ROW);
    expect(b.fake.armedPaths).toContain(MATCH_ROW); // if the new tab closes now, the player is marked offline
    await wait(500);
    expect(a.fake.online).toBe(false);
  });

  it('outside a match only the presence is handed over, and nothing is opened', async () => {
    const { server, tab } = browser();
    const a = tab();
    void a.guard.ask();
    await wait(LAG_MS);
    await a.open();
    await wait(200);
    server.changes.length = 0;
    const b = tab();
    await useHere(b);
    await b.open();
    await wait(1_000);
    expect(b.openMatch).not.toHaveBeenCalled();
    expect(b.opened).toHaveBeenCalled();
    expect(a.fake.online).toBe(false);
    expect(server.history(LOBBY_ROW).map(isOn)).not.toContain(false);
    expect(server.rows.get(LOBBY_ROW)).toMatchObject({ on: true, st: 'lobby' });
  });

  it('a new tab that never comes online: the old one leaves by itself, and the player is offline', async () => {
    const { server, tab, inMatch } = browser();
    const a = await inMatch();
    const b = tab();
    await useHere(b);
    await wait(ARRIVAL_WAIT_MS - LAG_MS * 2);
    expect(a.fake.online).toBe(true);
    await wait(LAG_MS * 2);
    expect(a.fake.online).toBe(false);
    expect(isOn(server.rows.get(MATCH_ROW))).toBe(false);
    expect(isOn(server.rows.get(LOBBY_ROW))).toBe(false);
    expect(a.leave).toHaveBeenCalledTimes(1);
  });

  it('a server that does not answer holds the old tab up for two seconds at most', async () => {
    const { tab, inMatch } = browser();
    const a = await inMatch();
    const b = tab();
    await useHere(b);
    const { database } = a.fake.client.sdk;
    (database as { onDisconnect: unknown }).onDisconnect = () => ({ cancel: () => new Promise(() => {}) });
    await b.open();
    await wait(LETTING_GO_MS);
    expect(a.fake.online).toBe(true);
    await wait(1_000);
    expect(a.fake.online).toBe(false);
  });

  it('a tab that was still signing in when it was taken over opens nothing and goes as well', async () => {
    const { server, tab } = browser();
    const a = tab();
    void a.guard.ask();
    await wait(LAG_MS);
    const b = tab();
    await useHere(b);
    await b.open();
    await wait(1_000);
    server.changes.length = 0;
    await a.open(); // only now
    await wait(1_000);
    expect(a.opened).not.toHaveBeenCalled();
    expect(a.fake.online).toBe(false);
    expect(server.history(LOBBY_ROW).map(isOn)).not.toContain(false);
  });

  it('a tab that was still signing in, and the new one has not arrived yet: it never shows the player', async () => {
    const { server, tab } = browser();
    const a = tab();
    void a.guard.ask();
    await wait(LAG_MS);
    const b = tab();
    await useHere(b);
    await a.open();
    await wait(1_000);
    expect(server.history(LOBBY_ROW)).toEqual([]);
    await b.open();
    await wait(1_000);
    expect([a.fake.online, b.fake.online]).toEqual([false, true]);
    expect(writersOf(server, LOBBY_ROW)).toEqual([b.name]);
  });

  it('a third tab that takes over before the second has arrived: both others go', async () => {
    const { server, tab, inMatch } = browser();
    const a = await inMatch();
    const [b, c] = [tab(), tab()];
    await useHere(b);
    await useHere(c);
    expect([a.guard.state, b.guard.state, c.guard.state]).toEqual(['left', 'left', 'here']);
    await b.open();
    await c.open();
    await wait(1_000);
    expect([a.fake.online, b.fake.online, c.fake.online]).toEqual([false, false, true]);
    expect(b.openMatch).not.toHaveBeenCalled();
    expect(c.openMatch).toHaveBeenCalledWith(MID);
    expect(server.history(MATCH_ROW).map(isOn)).not.toContain(false);
    expect(isOn(server.rows.get(MATCH_ROW))).toBe(true);
  });

  it('a tab that was online before takes over with the session it has', async () => {
    const { tab, server, inMatch } = browser();
    const b = tab();
    void b.guard.ask();
    await wait(LAG_MS);
    await b.open();
    b.fake.close(); // it went back to the start screen
    b.guard.giveBack();
    expect(b.guard.state).toBe('idle');
    const a = await inMatch();
    await useHere(b);
    b.fake.connect();
    await wait(1_000);
    expect(b.openMatch).toHaveBeenCalledWith(MID);
    expect(a.fake.online).toBe(false);
    expect(server.history(MATCH_ROW).map(isOn)).not.toContain(false);
  });
});

describe('taking over from a tab that is searching (review client C1)', () => {
  it('the old tab ends its search at once, while it is still online, and goes only once the search has ended', async () => {
    const { server, channels, tab, searching } = browser();
    const a = await searching();
    const search = heldSearch(a.fake);
    a.cancelSearch.mockImplementation(search.cancel);
    const b = tab();
    await useHere(b);
    expect(a.cancelSearch).toHaveBeenCalledTimes(1);
    expect(a.fake.online).toBe(true);
    await b.open();
    await wait(500);
    expect(said(channels)).toContain('arrived');
    expect(a.fake.online).toBe(true); // the server has not yet answered
    search.end();
    await wait(200);
    expect(server.rows.get(QUEUE_ROW)).toBeNull();
    expect(server.history(QUEUE_ROW)).toEqual([null]);
    expect(a.fake.online).toBe(false);
    expect(said(channels).slice(-1)).toEqual(['gone']);
    expect(a.cancelSearch).toHaveBeenCalledTimes(1);
    expect(b.openMatch).not.toHaveBeenCalled();
  });

  it("the end of the search writes nothing in the player's row: the new tab's first write would meet the gap", async () => {
    const { server, tab, searching } = browser();
    const a = await searching();
    // As the matchmaker's cancel() does. The gap since A's own last write is over, so it would go out at once.
    a.cancelSearch.mockImplementation(() => void ownPresence(a.fake.client)!.setStatus('lobby'));
    await wait(PRESENCE_GAP_MS + 200);
    const b = tab();
    await useHere(b);
    await b.open();
    await wait(PRESENCE_GAP_MS * 2);
    expect(a.cancelSearch).toHaveBeenCalledTimes(1);
    expect([a.fake.online, b.fake.online]).toEqual([false, true]);
    expect(writersOf(server, LOBBY_ROW)).toEqual([b.name]);
  });

  it('a match made with the search before it ended opens in the new tab once the old one has gone', async () => {
    const { server, channels, tab, searching } = browser();
    const a = await searching();
    const search = heldSearch(a.fake);
    a.cancelSearch.mockImplementation(search.cancel);
    const b = tab();
    await useHere(b);
    await b.open();
    await wait(500);
    expect(channels.said).toContainEqual({ t: 'arrived', mid: null }); // it looked before the pairing
    pairedByOpponent(server); // just before the entry is out of the queue
    search.end();
    await wait(500);
    expect(a.fake.online).toBe(false);
    expect(b.openMatch).toHaveBeenCalledTimes(1);
    expect(b.openMatch).toHaveBeenCalledWith(MID);
    expect(b.guard.state).toBe('here');
  });

  it('a search that the server never answers for holds the old tab up for two seconds at most', async () => {
    const { tab, searching } = browser();
    const a = await searching();
    a.cancelSearch.mockImplementation(() => new Promise<void>(() => {}));
    const b = tab();
    await useHere(b); // the search was asked to end LAG_MS ago
    await b.open();
    await wait(LETTING_GO_MS - 200);
    expect(a.fake.online).toBe(true);
    await wait(400);
    expect(a.fake.online).toBe(false);
  });

  it('a search that fails to end: the old tab still goes, and says why', async () => {
    const { channels, tab, searching } = browser();
    const a = await searching();
    a.cancelSearch.mockRejectedValue(new Error('no answer'));
    const b = tab();
    await useHere(b);
    await b.open();
    await wait(500);
    expect(a.fake.online).toBe(false);
    expect(said(channels).slice(-1)).toEqual(['gone']);
    expect(warn).toHaveBeenCalledWith('[scape] ending the search in this tab:', expect.any(Error));
  });

  it('a running match that the new tab has opened is not opened again when the old one has gone', async () => {
    const { channels, tab, inMatch } = browser();
    const a = await inMatch();
    const b = tab();
    await useHere(b);
    await b.open();
    await wait(1_000);
    expect(said(channels)).toEqual(expect.arrayContaining(['arrived', 'gone']));
    expect(a.fake.online).toBe(false);
    expect(b.openMatch).toHaveBeenCalledTimes(1);
  });

  it('a page that takes over a second time opens the match again', async () => {
    const { tab, inMatch } = browser();
    const b = tab();
    void b.guard.ask();
    await wait(LAG_MS);
    await b.open();
    const toStart = () => {
      b.fake.close(); // the player went back to the start screen
      b.guard.giveBack();
    };
    toStart();
    const a = await inMatch();
    await useHere(b);
    b.fake.connect();
    await wait(1_000);
    expect(b.openMatch).toHaveBeenCalledTimes(1);
    expect(a.fake.online).toBe(false);
    toStart();
    const c = tab(); // the match goes on there
    void c.guard.ask();
    await wait(LAG_MS);
    expect(c.guard.state).toBe('here');
    await c.open('match');
    await announce(c.fake);
    await useHere(b);
    b.fake.connect();
    await wait(1_000);
    expect(b.openMatch).toHaveBeenCalledTimes(2);
    expect(b.openMatch).toHaveBeenLastCalledWith(MID);
    expect(c.fake.online).toBe(false);
  });
});

describe('one tab at a time', () => {
  it('a tab that is offline gives the lock back, and the next one is not asked', async () => {
    const { tab } = browser();
    const [a, b] = [tab(), tab()];
    void a.guard.ask();
    await wait(LAG_MS);
    a.guard.giveBack();
    void b.guard.ask();
    await wait(LAG_MS);
    expect(b.guard.state).toBe('here');
    void a.guard.ask();
    await wait(TAKE_WAIT_MS);
    expect(a.guard.state).toBe('elsewhere');
    b.guard.giveBack();
    void a.guard.ask();
    await wait(LAG_MS);
    expect(a.guard.state).toBe('here'); // nobody was taken over from
    await a.open();
    await wait(1_000);
    expect(a.openMatch).not.toHaveBeenCalled();
  });

  it('"Use here" in a tab that has left loads it again, and that takes over without a question', async () => {
    const { tab } = browser();
    const a = tab();
    void a.guard.ask();
    await wait(LAG_MS);
    const b = tab();
    await useHere(b);
    expect(a.reload).not.toHaveBeenCalled();
    a.guard.useHere();
    expect(a.reload).toHaveBeenCalledTimes(1);
    expect(a.guard.state).toBe('left'); // until then it stays offline

    const again = tab(a.storage); // the page that was loaded again
    void again.guard.ask();
    await wait(LAG_MS);
    expect(again.guard.state).toBe('here');
    expect(b.guard.state).toBe('left');
    expect(a.storage.getItem(USE_HERE_KEY)).toBeNull(); // once: the next load asks again
  });

  it('asks again and again without harm, and tells of every change once', async () => {
    const { tab } = browser();
    const a = tab();
    const states: string[] = [];
    const off = a.guard.subscribe(() => states.push(a.guard.state));
    for (let i = 0; i < 3; i++) void a.guard.ask();
    await wait(TAKE_WAIT_MS);
    await a.guard.ask();
    expect(states).toEqual(['here']);
    off();
    a.guard.giveBack();
    expect(states).toEqual(['here']);
  });

  it('a browser that refuses the lock does not keep the player from playing', async () => {
    const guard = createTabGuard({
      channel: null,
      lock: (onLost) => webLock({ request: (() => Promise.reject(new DOMException('no', 'SecurityError'))) as never }, onLost),
    });
    await guard.ask();
    expect(guard.state).toBe('here');
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

// ── Loaded again after a takeover ─────────────────────────────────────────────

describe('a tab that was taken over from, loaded again', () => {
  /** Tab A was online; B took over from it and is online now, A has handed over. */
  async function takenOver() {
    const all = browser();
    const a = all.tab();
    void a.guard.ask();
    await wait(LAG_MS);
    await a.open();
    const b = all.tab();
    await useHere(b);
    await b.open();
    await wait(1_000);
    expect([a.guard.state, a.fake.online, b.fake.online]).toEqual(['left', false, true]);
    return { ...all, a, b };
  }

  it('stays offline, so the tab the player is in keeps the lock, whichever new page asks first (E2E-4)', async () => {
    const { tab, a, b } = await takenOver();
    // The player signs in in B, and both tabs load again at once (auth.ts followSignIn). A's new page
    // asks first, while B's old page still holds the lock, which goes when that page is gone.
    const a2 = tab(a.storage);
    const asked = a2.guard.ask();
    await wait(LAG_MS);
    b.guard.giveBack();
    const b2 = tab(b.storage);
    void b2.guard.ask();
    await wait(TAKE_WAIT_MS + LAG_MS);
    await asked;
    expect([a2.guard.state, b2.guard.state]).toEqual(['left', 'here']);

    // Asked again, or loaded again once more: still offline, and nothing loads by itself.
    await a2.guard.ask();
    const a3 = tab(a.storage);
    await a3.guard.ask();
    expect([a2.guard.state, a3.guard.state, b2.guard.state]).toEqual(['left', 'left', 'here']);
    expect([a2.reload.mock.calls.length, a3.reload.mock.calls.length]).toEqual([0, 0]);
  });

  it('"Use here" still takes over there, and the other tab hands over without the player going', async () => {
    const { tab, server, a, b } = await takenOver();
    const a2 = tab(a.storage); // loaded again, say because the player signed in in B
    await a2.guard.ask();
    expect(a2.guard.state).toBe('left');
    server.changes.length = 0;

    a2.guard.useHere();
    expect(a2.reload).toHaveBeenCalledTimes(1);
    const a3 = tab(a.storage);
    void a3.guard.ask();
    await wait(LAG_MS);
    expect([a3.guard.state, b.guard.state]).toEqual(['here', 'left']);
    await a3.open();
    await wait(1_000);
    expect([a3.fake.online, b.fake.online, b.leave.mock.calls.length, a3.opened.mock.calls.length]).toEqual([true, false, 1, 1]);
    expect(server.history(LOBBY_ROW).map(isOn)).not.toContain(false);
    // Now B is the one that stays offline through a reload.
    expect([a.storage.getItem(LEFT_KEY), b.storage.getItem(LEFT_KEY)]).toEqual([null, '1']);
    const b2 = tab(b.storage);
    await b2.guard.ask();
    expect(b2.guard.state).toBe('left');
  });

  it("keeps the mark in the tab's sessionStorage", async () => {
    const locks = new FakeLocks();
    const channels = new FakeChannels();
    // All three share the stubbed sessionStorage: A, B in A's place (another tab would have its own), then A again.
    const guard = () => createTabGuard({ lock: (onLost) => webLock(locks, onLost), channel: channels.port(), reload: () => {} });
    const a = guard();
    void a.ask();
    await wait(LAG_MS);
    await useHere({ guard: guard() });
    expect([a.state, sessionStorage.getItem(LEFT_KEY)]).toEqual(['left', '1']);
    const again = guard();
    await again.ask();
    expect(again.state).toBe('left');
  });

  it('where the tab can keep nothing, a page loaded again asks for the lock as any other, and nothing fails', async () => {
    const { tab, locks } = browser();
    const refuse = () => { throw new DOMException('The operation is insecure.', 'SecurityError'); };
    const refusing: TabStorage = { getItem: refuse, setItem: refuse, removeItem: refuse };
    const a = tab(refusing);
    void a.guard.ask();
    await wait(LAG_MS);
    const b = tab();
    await useHere(b);
    expect(a.guard.state).toBe('left');
    b.guard.giveBack();
    const a2 = tab(refusing);
    void a2.guard.ask();
    await wait(LAG_MS);
    expect([a2.guard.state, locks.held]).toEqual(['here', true]);
    expect(warn).not.toHaveBeenCalled();
  });
});

// ── Signed in or out, loaded again ────────────────────────────────────────────

describe('the tab the player signs in or out with, loaded again', () => {
  /** Tab A is online, signed in; B has asked meanwhile and was told that another tab is online. */
  async function withAsking() {
    const all = browser();
    const a = all.tab();
    void a.guard.ask();
    await wait(LAG_MS);
    await a.open();
    const b = all.tab();
    void b.guard.ask();
    await wait(TAKE_WAIT_MS + LAG_MS);
    expect([a.guard.state, b.guard.state]).toEqual(['here', 'elsewhere']);
    return { ...all, a, b };
  }

  /** A page is gone: its lock, its connection and its channel with it. */
  function gone(page: { guard: TabGuard; fake: FakeClient; channel: { close(): void } }): void {
    page.guard.giveBack();
    page.fake.client.sdk.database.goOffline(page.fake.client.db);
    page.channel.close();
  }

  it("a tab that asks gets the lock while A loads again: A's new page takes it back, and the player's match opens there", async () => {
    const { tab, server, a, b } = await withAsking();
    server.rows.set(activePath(ME), MID); // the player of now has a match running
    server.rows.set(metaPath(MID), { a: ME, b: 'u2' });
    // The player signs in in A, which loads again (auth.ts) and marks itself as it goes. B asks
    // again (every 2 s, budget.ts) just before A's old page lets go of the lock, and gets it.
    a.guard.keep();
    void b.guard.ask();
    await wait(LAG_MS);
    gone(a);
    await wait(LAG_MS * 2);
    expect(b.guard.state).toBe('here');
    await b.open();

    // A's new page asks as any page that is loaded again, and, the lock being B's, takes it back.
    const a2 = tab(a.storage);
    void a2.guard.ask();
    await wait(TAKE_WAIT_MS + LAG_MS * 2);
    expect([a2.guard.state, b.guard.state]).toEqual(['here', 'left']);
    await a2.open();
    await wait(1_000);
    expect([a2.fake.online, b.fake.online, b.leave.mock.calls.length]).toEqual([true, false, 1]);
    expect(a2.openMatch).toHaveBeenCalledWith(MID);
    expect(b.openMatch).not.toHaveBeenCalled();
    expect(a.storage.getItem(KEEP_KEY)).toBeNull(); // for that load only

    // "Use here" in B still takes over.
    b.guard.useHere();
    const b2 = tab(b.storage);
    void b2.guard.ask();
    await wait(LAG_MS * 2);
    expect([a2.guard.state, b2.guard.state]).toEqual(['left', 'here']);
  });

  it('the other tab loads again as well, and its new page asks first: the same', async () => {
    const { tab, a, b } = await withAsking();
    a.guard.keep();
    b.guard.keep(); // B loads again for the new player too, but it was not the online tab
    expect([a.storage.getItem(KEEP_KEY) === null, b.storage.getItem(KEEP_KEY)]).toEqual([false, null]);
    const b2 = tab(b.storage);
    void b2.guard.ask();
    await wait(LAG_MS);
    gone(a);
    await wait(LAG_MS * 2);
    expect(b2.guard.state).toBe('here');
    const a2 = tab(a.storage);
    void a2.guard.ask();
    await wait(TAKE_WAIT_MS + LAG_MS * 2);
    expect([a2.guard.state, b2.guard.state]).toEqual(['here', 'left']);
  });

  it('alone it takes the lock as any page that is loaded again: nothing is taken over, and nothing waits', async () => {
    const { tab, server, channels } = browser();
    const a = tab();
    void a.guard.ask();
    await wait(LAG_MS);
    await a.open();
    server.rows.set(activePath(ME), MID);
    server.rows.set(metaPath(MID), { a: ME, b: 'u2' });
    a.guard.keep();
    const a2 = tab(a.storage);
    void a2.guard.ask();
    await wait(TAKE_WAIT_MS - 100);
    gone(a); // late, as a page that is loaded again may find its old one
    await wait(LAG_MS * 2);
    expect(a2.guard.state).toBe('here');
    await a2.open();
    expect(a2.opened).toHaveBeenCalledTimes(1); // at once: there is no other tab to hear from
    await wait(1_000);
    expect(a2.openMatch).not.toHaveBeenCalled(); // the lobby offers the match, as before (main.ts)
    expect(channels.said).toEqual([]); // nobody was told of a takeover
  });

  it('a mark from a load that never asked is not kept', async () => {
    const { tab, a, b } = await withAsking();
    a.guard.keep();
    gone(a);
    void b.guard.ask();
    await wait(LAG_MS * 2);
    expect(b.guard.state).toBe('here');
    await wait(KEEP_MS);
    const a2 = tab(a.storage);
    void a2.guard.ask();
    await wait(TAKE_WAIT_MS + LAG_MS * 2);
    expect([a2.guard.state, b.guard.state]).toEqual(['elsewhere', 'here']);
  });

  it('without Web Locks, over the channel between the tabs: the same', async () => {
    const channels = new FakeChannels();
    const page = (storage: TabStorage) => {
      const port = channels.port();
      return createTabGuard({ lock: (onLost) => channelLock(port, onLost), channel: port, reload: () => {}, storage });
    };
    const [aStorage, bStorage] = [tabStorage(), tabStorage()];
    const a = page(aStorage);
    void a.ask();
    await wait(TAKE_WAIT_MS + LAG_MS);
    const b = page(bStorage);
    void b.ask();
    await wait(TAKE_WAIT_MS + LAG_MS);
    expect([a.state, b.state]).toEqual(['here', 'elsewhere']);
    a.keep();
    a.giveBack(); // its old page is gone, and answers nobody any more
    void b.ask();
    await wait(TAKE_WAIT_MS + LAG_MS);
    expect(b.state).toBe('here');
    const a2 = page(aStorage);
    void a2.ask();
    await wait(TAKE_WAIT_MS + LAG_MS);
    expect([a2.state, b.state]).toEqual(['here', 'left']);
  });
});
