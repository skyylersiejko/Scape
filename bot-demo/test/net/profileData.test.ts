// net/profileData.ts without a screen: which rows a profile is made of and how they are read (single
// gets, the games by the server's time), what a malformed row becomes, and the page's copy of each
// player, kept a minute. On the fake database of chat-fakes.ts; the real rules are in
// profile.emulator.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FirebaseClient } from '../../src/net/firebase';
import {
  PROFILES_KEPT,
  PROFILE_GAMES,
  PROFILE_KEEP_MS,
  PROFILE_READ_MS,
  profileOf,
  profilesOf,
  ratingOf,
  readProfile,
  seenOf,
  type ProfileData,
} from '../../src/net/profileData';
import { walletOf } from '../../src/ui/SpPill';
import { productionConfig } from '../../tools/config/lib/config.mjs';
import { FakeServer, guest, settle, type FakePage } from './chat-fakes';

const NOON = Date.UTC(2026, 11, 17, 12, 0);
const HOUR = 3_600_000;
const MID = (i: number) => `-Nmatch${String(i).padStart(13, '0')}`;
/** A match id that sorts after every push id, and one that sorts before them all. */
const LAST_KEY = 'z'.repeat(20);
const FIRST_KEY = '-'.repeat(20);
const RATING = { r: 1480, g: 14, w: 9, l: 5, st: 3, bs: 5, best: 1502, dd: 20_439, dn: 2, at: 1 };

let server: FakeServer;

/** A history row of ann1's: a game against bob1 at `at`. */
const game = (at: number, more: object = {}) => ({ o: 'bob1', n: 'Bob', w: true, d: 16, r: 1480, why: 'game', at, ...more });
const gets = (page: FakePage) => page.log.filter((entry) => entry.startsWith('get '));

/** What a promise has come to after the fake's latencies; it must have settled by then. */
async function after<T>(promise: Promise<T>, ms = 1_000): Promise<T> {
  let done = false;
  let value: T | undefined;
  let failure: unknown;
  promise.then((v) => { done = true; value = v; }, (e: unknown) => { done = true; failure = e; });
  await vi.advanceTimersByTimeAsync(0);
  await settle(ms);
  if (!done) throw new Error('still waiting');
  if (failure !== undefined) throw failure;
  return value as T;
}

/** ann1 with a username, a rating, two games and a presence row; and me1's wallet. */
function seedAnn(): void {
  server.put({
    'profiles/ann1': { n: 'Ann', k: 'ann', at: NOON - 30 * 24 * HOUR, i: 'c2' },
    'ratings/ann1': RATING,
    'history/ann1': { [MID(1)]: game(NOON - 2 * HOUR), [MID(2)]: game(NOON - HOUR, { o: 'cat1', n: 'Cat', w: false, d: -14, r: 1464, why: 'concede' }) },
    'presence/ann1': { on: false, at: NOON - 3 * HOUR, n: 'Ann', st: 'lobby' },
    'wallet/ann1': { sp: 340, fw: 20_439, m: MID(2) },
  });
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOON });
  vi.spyOn(console, 'error');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  server = new FakeServer();
  server.put({ config: productionConfig() });
});
afterEach(() => {
  expect(console.error).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('rows as the profile reads them', () => {
  it('a profile: the name as stored, the picture only when it is one, member since', () => {
    expect(profileOf({ n: 'Ann', k: 'ann', at: 5, i: 'c2' })).toEqual({ name: 'Ann', picture: 'c2', since: 5 });
    expect(profileOf({ n: 'Ann', k: 'ann', at: 5 })).toEqual({ name: 'Ann', picture: null, since: 5 });
    for (const i of ['', 'C2', 'c', 'c7', 'g0', 'c22', 'url(x)', 7]) expect([i, profileOf({ n: 'Ann', at: 5, i })?.picture]).toEqual([i, null]);
    expect(profileOf({ n: '<b>x</b>', at: 5 })?.name).toBe('<b>x</b>'); // shown as text by the screen
  });

  it('a profile that is not one: none', () => {
    for (const raw of [null, undefined, 'Ann', 7, [], {}, { n: 'Ann' }, { at: 5 }, { n: '', at: 5 }, { n: 7, at: 5 }, { n: 'Ann', at: '5' }, { n: 'Ann', at: Number.NaN }]) {
      expect([raw, profileOf(raw)]).toEqual([raw, null]);
    }
  });

  it('a ratings row: the numbers the profile shows; any of them missing or not a number: no rating', () => {
    expect(ratingOf(RATING)).toEqual({ r: 1480, g: 14, w: 9, l: 5, st: 3, bs: 5, best: 1502 });
    expect(ratingOf({ ...RATING, st: -2 })?.st).toBe(-2);
    for (const key of ['r', 'g', 'w', 'l', 'st', 'bs', 'best'] as const) {
      expect([key, ratingOf({ ...RATING, [key]: undefined })]).toEqual([key, null]);
      expect([key, ratingOf({ ...RATING, [key]: '1' })]).toEqual([key, null]);
      expect([key, ratingOf({ ...RATING, [key]: Number.POSITIVE_INFINITY })]).toEqual([key, null]);
    }
    expect([ratingOf(null), ratingOf(1480), ratingOf([])]).toEqual([null, null, null]);
  });

  it('a presence row: online only when on is true; the time of its last write; a status and a picture it knows', () => {
    expect(seenOf({ on: true, at: 9, n: 'Ann', st: 'match', i: 'a5' })).toEqual({ online: true, at: 9, status: 'match', picture: 'a5' });
    expect(seenOf({ on: false, at: 9 })).toEqual({ online: false, at: 9, status: null, picture: null }); // the onDisconnect fragment
    expect(seenOf({ on: 'true', at: '9', st: 'dancing', i: 'z9' })).toEqual({ online: false, at: null, status: null, picture: null });
    expect([seenOf(null), seenOf(true), seenOf([])]).toEqual([null, null, null]);
  });

  it('a wallet: SP and the day of the last bonus, whole numbers from 0; anything else is none', () => {
    expect(walletOf({ sp: 340, fw: 20_439, m: MID(1) })).toEqual({ sp: 340, fw: 20_439 });
    expect(walletOf({ sp: 0, fw: 0 })).toEqual({ sp: 0, fw: 0 });
    for (const raw of [null, 340, { sp: 340 }, { fw: 1 }, { sp: -10, fw: 0 }, { sp: 1.5, fw: 0 }, { sp: '340', fw: 0 }, { sp: 340, fw: -1 }]) {
      expect([raw, walletOf(raw)]).toEqual([raw, null]);
    }
  });
});

describe('readProfile', () => {
  it('another player: four single reads and the games, newest first', async () => {
    seedAnn();
    server.put({ 'ach/ann1': { win1: 5, giant: MID(1), days: { n: 2, d: 9 }, other: 'x' } });
    const page = guest(server, 'me1');
    const data = await after(readProfile(page.client, 'ann1', false));
    expect(gets(page).sort()).toEqual([
      'get ach/ann1', `get history/ann1?orderByChild=at&limitToLast=${PROFILE_GAMES}`, 'get presence/ann1', 'get profiles/ann1', 'get ratings/ann1',
    ]);
    expect(data).toEqual({
      uid: 'ann1',
      profile: { name: 'Ann', picture: 'c2', since: NOON - 30 * 24 * HOUR },
      rating: { r: 1480, g: 14, w: 9, l: 5, st: 3, bs: 5, best: 1502 },
      games: [
        { mid: MID(2), opponent: 'cat1', name: 'Cat', won: false, change: -14, rating: 1464, why: 'concede', at: NOON - HOUR },
        { mid: MID(1), opponent: 'bob1', name: 'Bob', won: true, change: 16, rating: 1480, why: 'game', at: NOON - 2 * HOUR },
      ],
      seen: { online: false, at: NOON - 3 * HOUR, status: 'lobby', picture: null },
      achievements: { win1: 5, giant: MID(1), days: { n: 2, d: 9 } },
      at: expect.any(Number), // when the answers came
    });
    expect('wallet' in data).toBe(false); // another player's SP are not read
  });

  it('the own profile has the wallet instead of the achievements, which the page has', async () => {
    seedAnn();
    const page = guest(server, 'ann1');
    const data = await after(readProfile(page.client, 'ann1', true));
    expect(gets(page)).toContain('get wallet/ann1');
    expect(data.wallet).toEqual({ sp: 340, fw: 20_439 });
    expect([gets(page).length, 'achievements' in data]).toEqual([5, false]);
    server.put({ 'wallet/ann1': null });
    expect((await after(readProfile(page.client, 'ann1', true))).wallet).toBeNull();
  });

  it('nobody: no profile, no rating, no games, never seen', async () => {
    const page = guest(server, 'me1');
    expect(await after(readProfile(page.client, 'zed9', false))).toEqual({ uid: 'zed9', profile: null, rating: null, games: [], seen: null, achievements: {}, at: expect.any(Number) });
  });

  it('the games by the time the server stamped, not by key: a chosen match id pins nothing and hides nothing', async () => {
    // 25 games an hour apart, stored in a shuffled order. The newest has the smallest key there can
    // be, the oldest the greatest.
    const rows: Record<string, unknown> = {};
    for (let k = 0; k < 25; k++) {
      const i = (k * 7) % 25;
      rows[i === 0 ? LAST_KEY : i === 24 ? FIRST_KEY : MID(i)] = game(NOON - (25 - i) * HOUR, { r: 1200 + i });
    }
    server.put({ 'history/ann1': rows });
    const { games } = await after(readProfile(guest(server, 'me1').client, 'ann1', false));
    expect(games).toHaveLength(PROFILE_GAMES);
    expect(games.map(({ rating }) => rating)).toEqual(Array.from({ length: PROFILE_GAMES }, (_, i) => 1224 - i));
    expect(games[0].mid).toBe(FIRST_KEY);
    expect(games.some(({ mid }) => mid === LAST_KEY)).toBe(false);
  });

  it('a malformed game is left out, and the others keep their order', async () => {
    server.put({
      'history/ann1': {
        [MID(1)]: game(NOON - 3 * HOUR),
        [MID(2)]: game(NOON - 2 * HOUR, { why: 'magic' }),
        [MID(3)]: game(NOON - HOUR, { o: 'not/a/uid' }),
        [MID(4)]: game(NOON - 30 * 60_000),
        'short-id': game(NOON - 60_000),
      },
    });
    const { games } = await after(readProfile(guest(server, 'me1').client, 'ann1', false));
    expect(games.map(({ mid }) => mid)).toEqual([MID(4), MID(1)]);
  });

  it('rejects when a read fails', async () => {
    seedAnn();
    const page = guest(server, 'me1');
    page.failReads.set('ratings/ann1', new Error('Permission denied'));
    await expect(after(readProfile(page.client, 'ann1', false))).rejects.toThrow('Permission denied');
  });
});

describe('the page\'s copy', () => {
  /** A client whose reads of `path` never get an answer. */
  function silent(page: FakePage, path: string): FirebaseClient {
    const database = page.client.sdk.database;
    const get = (target: { path: string }) => (target.path === path ? new Promise(() => {}) : database.get(target as never));
    return { ...page.client, sdk: { ...page.client.sdk, database: { ...database, get } } } as unknown as FirebaseClient;
  }

  it('a player is read once a minute at most, by whichever screen asks', async () => {
    seedAnn();
    const page = guest(server, 'me1');
    const first = await after(profilesOf(page.ctx).load('ann1'));
    expect(first.ok).toBe(true);
    const reads = gets(page).length;
    expect(reads).toBe(5);

    await vi.advanceTimersByTimeAsync(PROFILE_KEEP_MS - 1_100); // the read took a few latencies
    const again = await after(profilesOf(page.ctx).load('ann1'), 0);
    expect(again).toEqual(first);
    expect(gets(page)).toHaveLength(reads);
    expect(profilesOf(page.ctx).peek('ann1')).toBe((first as { data: ProfileData }).data);

    await vi.advanceTimersByTimeAsync(1_100);
    server.put({ 'ratings/ann1': { ...RATING, r: 1496, g: 15 } });
    const later = await after(profilesOf(page.ctx).load('ann1'));
    expect(gets(page)).toHaveLength(2 * reads);
    expect(later.ok && later.data.rating?.r).toBe(1496);
  });

  it('two screens asking at once share one read; another player is a read of its own', async () => {
    seedAnn();
    const page = guest(server, 'me1');
    const profiles = profilesOf(page.ctx);
    const [one, two] = await after(Promise.all([profiles.load('ann1'), profiles.load('ann1')]));
    expect(one).toBe(two);
    expect(gets(page)).toHaveLength(5);
    await after(profiles.load('bob1'));
    expect(gets(page)).toHaveLength(10);
    expect(profiles.peek('cat1')).toBeNull();
  });

  it('only the page\'s own player has a wallet read', async () => {
    seedAnn();
    const page = guest(server, 'ann1');
    const mine = await after(profilesOf(page.ctx).load('ann1'));
    expect(mine.ok && mine.data.wallet).toEqual({ sp: 340, fw: 20_439 });
    await after(profilesOf(page.ctx).load('bob1'));
    expect(gets(page).filter((entry) => entry.startsWith('get wallet/'))).toEqual(['get wallet/ann1']);
  });

  it('a failed read keeps no copy: the next one reads again', async () => {
    seedAnn();
    const page = guest(server, 'me1');
    page.failReads.set('history/ann1', new Error('Permission denied'));
    expect(await after(profilesOf(page.ctx).load('ann1'))).toEqual({ ok: false });
    expect(console.warn).toHaveBeenCalledWith('[scape] a profile could not be read:', expect.any(Error));
    expect(profilesOf(page.ctx).peek('ann1')).toBeNull();
    expect(await after(profilesOf(page.ctx).load('ann1'))).toMatchObject({ ok: true, data: { uid: 'ann1' } });
  });

  it('a read without an answer fails after PROFILE_READ_MS', async () => {
    seedAnn();
    const page = guest(server, 'me1');
    const load = profilesOf({ client: silent(page, 'presence/ann1'), uid: 'me1' }).load('ann1');
    await expect(after(load, PROFILE_READ_MS - 100)).rejects.toThrow('still waiting');
    expect(await after(load, 200)).toEqual({ ok: false });
  });

  it(`keeps at most ${PROFILES_KEPT} players: the one read longest ago goes first`, async () => {
    const page = guest(server, 'me1');
    const profiles = profilesOf(page.ctx);
    const uid = (i: number) => `p${String(i).padStart(3, '0')}`;
    for (let i = 0; i <= PROFILES_KEPT; i++) await after(profiles.load(uid(i)));
    expect(profiles.peek(uid(0))).toBeNull();
    expect([profiles.peek(uid(1))?.uid, profiles.peek(uid(PROFILES_KEPT))?.uid]).toEqual([uid(1), uid(PROFILES_KEPT)]);
  });
});
