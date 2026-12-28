// account.ts, what a player may do: firstMissing() and watchMissing(). The order is the one of
// CONTRACT.md §6.12; the conditions of chat, messages, requests and reports are those of SOCIAL.md.
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  accountOf,
  firstMissing,
  watchMissing,
  type Account,
  type Feature,
  type GateFacts,
  type Missing,
} from '../../src/net/account';
import { CLOSED_CONFIG, readConfig } from '../../src/net/config';
import { DAY_MS, utcDay } from '../../src/net/contract';
import { timeText } from '../../src/net/rate';
import { FEATURE_LIMITS, SANCTION_FOREVER } from '../../src/net/social-contract';
import { FakeWorld } from './account-fakes';

const RAW_CONFIG = JSON.parse(readFileSync(new URL('../../tools/config/config.prod.json', import.meta.url), 'utf8')) as Record<string, any>;
const CONFIG = readConfig(RAW_CONFIG);
const FEATURES: Feature[] = ['ranked', 'cup', 'chat', 'dm', 'matchText', 'friends', 'report'];
/** Signing up for the cup has none. */
const LIMITS_OF = [['ranked', 'ranked'], ['chat', 'chat'], ['dm', 'dm'], ['matchText', 'mchat'], ['friends', 'fr'], ['report', 'rep']] as const satisfies ReadonlyArray<readonly [Feature, keyof typeof FEATURE_LIMITS]>;
const NOW = Date.UTC(2026, 11, 17, 12, 0);
const HOUR = 3_600_000;

const guest: Account = { step: 'guest', username: null, picture: null, skin: null, shownSkin: null, email: null, verified: false, inbox: 'checking', signedOut: false };
const noName: Account = { ...guest, step: 'username', email: 'fox@test.invalid' };
const notVerified: Account = { ...noName, step: 'verify', username: 'Fox' };
const refused: Account = { ...notVerified, step: 'inbox', verified: true, inbox: 'taken' };
const ready: Account = { ...refused, step: 'ready', inbox: 'mine' };

/** A player with nothing in the way: every row read, none there, and premium for good. */
const facts = (change: Partial<GateFacts> = {}): GateFacts => ({
  account: ready, config: CONFIG, now: NOW,
  mute: null, ban: null, disputes: null, pending: null, rating: null, premium: { until: SANCTION_FOREVER },
  ...change,
});
const what = (feature: Feature, change: Partial<GateFacts> = {}) => firstMissing(feature, facts(change))?.what ?? null;
/** config.prod.json with one value taken out. */
const without = (...path: string[]) => {
  const raw = structuredClone(RAW_CONFIG);
  const last = path.pop()!;
  delete path.reduce((node, key) => node[key], raw)[last];
  return readConfig(raw);
};

describe('firstMissing', () => {
  it.each(FEATURES)('%s: a full account with nothing in the way may go ahead', (feature) => {
    expect(firstMissing(feature, facts())).toBeNull();
  });

  it('ranked names one thing at a time, in the order of CONTRACT.md §6.12', () => {
    const everything: GateFacts = {
      account: guest,
      config: CLOSED_CONFIG,
      now: NOW,
      ban: { until: NOW + HOUR, why: 'cheating' },
      disputes: { n: 3 },
      pending: '-NabcdefghijklmnopqZ',
      rating: { dd: utcDay(NOW), dn: 20 },
    };
    const solved: Array<Partial<GateFacts>> = [
      { config: CONFIG }, { account: noName }, { account: notVerified }, { account: refused }, { account: ready },
      { ban: null }, { disputes: { n: 2 } }, { pending: null }, { rating: { dd: utcDay(NOW), dn: 19 } },
    ];
    let now = everything;
    const order = [firstMissing('ranked', now)?.what];
    for (const step of solved) {
      now = { ...now, ...step };
      order.push(firstMissing('ranked', now)?.what);
    }
    expect(order).toEqual(['closed', 'account', 'username', 'verify', 'inbox', 'ban', 'disputes', 'pending', 'limit', undefined]);
  });

  it('each feature needs what its rules ask for, and nothing else', () => {
    const muted = { mute: { mu: NOW + HOUR, why: 'spam' } };
    const banned = { ban: { until: NOW + HOUR, why: 'cheating' } };
    const table = Object.fromEntries(FEATURES.map((feature) => [feature, {
      guest: what(feature, { account: guest }),
      noName: what(feature, { account: noName }),
      // A verified account with its inbox but without a username may type in a match and report.
      posterWithoutName: what(feature, { account: { ...ready, step: 'username', username: null } }),
      notVerified: what(feature, { account: notVerified }),
      inbox: what(feature, { account: refused }),
      muted: what(feature, muted),
      banned: what(feature, banned),
      noPremium: what(feature, { premium: null }),
      premiumOver: what(feature, { premium: { until: NOW } }),
    }]));
    const row = (changes: object) => ({
      guest: 'account', noName: 'username', posterWithoutName: 'username', notVerified: 'verify', inbox: 'inbox', muted: null, banned: null, noPremium: null, premiumOver: null, ...changes,
    });
    expect(table).toEqual({
      ranked: row({ banned: 'ban' }),
      cup: row({ banned: 'ban' }),
      chat: row({ muted: 'mute' }),
      dm: row({ muted: 'mute' }),
      // Typed words to the opponent are for premium members; muted, a member is muted all the same.
      matchText: row({ noName: 'verify', posterWithoutName: null, muted: 'mute', noPremium: 'premium', premiumOver: 'premium' }),
      friends: row({}),
      report: row({ noName: 'verify', posterWithoutName: null }),
    });
  });

  it.each<[Feature, string[]]>([
    ['ranked', ['flags', 'ranked']], ['ranked', ['elo', 'rows', 'r16']], ['ranked', ['season']], ['ranked', ['sp', 'game']],
    ['cup', ['cup']], ['chat', ['flags', 'chat']], ['dm', ['flags', 'dm']],
    ...LIMITS_OF.flatMap(([feature, limits]) => FEATURE_LIMITS[limits].map((name): [Feature, string[]] => [feature, ['limits', name]])),
  ])('%s is closed when %j is missing in /config, and nothing else is', (feature, path) => {
    const config = without(...path);
    expect(what(feature, { config })).toBe('closed');
    expect(FEATURES.filter((other) => what(other, { config }) === 'closed')).toEqual([feature]);
  });

  it('says "one moment" for what has not been read yet, but only when it comes to that', () => {
    expect(what('ranked', { config: undefined })).toBe('loading');
    expect(what('ranked', { account: { ...guest, step: 'loading' } })).toBe('loading');
    expect(what('ranked', { account: { ...refused, inbox: 'checking' } })).toBe('loading');
    for (const row of ['ban', 'disputes', 'pending', 'rating'] as const) expect(what('ranked', { [row]: undefined })).toBe('loading');
    expect(what('chat', { mute: undefined })).toBe('loading');
    expect(what('matchText', { premium: undefined })).toBe('loading');
    expect(what('matchText', { premium: undefined, account: guest })).toBe('account');
    expect(what('ranked', { account: guest, ban: undefined, rating: undefined })).toBe('account');
    expect(what('friends', { mute: undefined, ban: undefined })).toBeNull();
  });

  it('a mute and a ban end by themselves', () => {
    expect(what('chat', { mute: { mu: NOW, why: '' } })).toBeNull();
    expect(what('chat', { mute: { mu: NOW + 1, why: '' } })).toBe('mute');
    expect(what('ranked', { ban: { until: NOW, why: '' } })).toBeNull();
  });

  it('a ban or a mute with nothing but its end, as the console can write one, is said without a reason', () => {
    const text = (feature: Feature, change: Partial<GateFacts>) => firstMissing(feature, facts(change))?.text;
    const end = timeText(NOW + HOUR, NOW);
    expect(text('ranked', { ban: { until: NOW + HOUR } })).toBe(`You can't play ranked until ${end}`);
    expect(text('ranked', { ban: { until: SANCTION_FOREVER } })).toBe("You can't play ranked any more");
    expect(text('chat', { mute: { mu: NOW + HOUR } })).toBe(`You're muted until ${end}`);
    expect(text('dm', { mute: { mu: SANCTION_FOREVER } })).toBe("You're muted permanently");
    expect([what('ranked', { ban: { until: NOW } }), what('chat', { mute: { mu: NOW } })]).toEqual([null, null]);
  });

  it('an end typed in the console in quotes is a text, and no sanction, as for the rules: never "until Invalid Date"', () => {
    for (const end of [String(NOW + HOUR), '2027-01-01', '']) {
      expect(what('ranked', { ban: { until: end as unknown as number, why: 'cheating' } }), end).toBeNull();
      expect(what('chat', { mute: { mu: end as unknown as number, why: 'spam' } }), end).toBeNull();
    }
  });

  it('the day\'s limit counts applied games of this UTC day only', () => {
    expect(what('ranked', { rating: { dd: utcDay(NOW), dn: 19 } })).toBeNull();
    expect(what('ranked', { rating: { dd: utcDay(NOW), dn: 20 } })).toBe('limit');
    expect(what('ranked', { rating: { dd: utcDay(NOW) - 1, dn: 20 } })).toBeNull();
  });

  it('sends the player to the account page for what is done there, and nowhere for the rest', () => {
    const route = (change: Partial<GateFacts>) => firstMissing('ranked', facts(change))?.route;
    for (const account of [guest, noName, notVerified, refused]) expect(route({ account })).toEqual({ name: 'account' });
    expect(route({ config: CLOSED_CONFIG })).toBeNull();
    expect(route({ ban: { until: NOW + HOUR, why: '' } })).toBeNull();
    expect(route({ rating: { dd: utcDay(NOW), dn: 20 } })).toBeNull();
  });

  it('says it in the player\'s words', () => {
    const text = (feature: Feature, change: Partial<GateFacts>) => firstMissing(feature, facts(change))?.text;
    const at = (ms: number, options: Intl.DateTimeFormatOptions = {}) =>
      new Date(ms).toLocaleString(undefined, { hour: '2-digit', minute: '2-digit', ...options }).replaceAll('\u202f', ' ');
    expect(text('ranked', { account: guest })).toBe('Create an account to play ranked');
    expect(text('ranked', { account: { ...guest, signedOut: true } })).toBe('Sign in again to play ranked');
    expect(text('cup', { account: guest })).toBe('Create an account to sign up for the cup');
    expect(text('chat', { account: noName })).toBe('Choose a username to chat');
    expect(text('dm', { account: notVerified })).toBe('Verify your email to write messages');
    expect(text('friends', { account: refused })).toBe("You can't add friends with this email address");
    expect(text('ranked', { config: CLOSED_CONFIG })).toBe('Ranked is unavailable right now');
    expect(text('chat', { config: CLOSED_CONFIG })).toBe('The chat is closed right now');
    expect(text('chat', { mute: { mu: NOW + 60_000, why: 'spam ' } })).toBe(`You're muted until ${at(NOW + 60_000)} (spam)`);
    expect(text('chat', { mute: { mu: NOW + 7 * DAY_MS, why: '' } }))
      .toBe(`You're muted until ${at(NOW + 7 * DAY_MS, { day: 'numeric', month: 'short' })}`);
    expect(text('chat', { mute: { mu: SANCTION_FOREVER, why: 'spam' } })).toBe("You're muted permanently (spam)");
    expect(text('ranked', { ban: { until: SANCTION_FOREVER, why: 'cheating' } })).toBe("You can't play ranked any more (cheating)");
    const in2028 = Date.UTC(2028, 2, 1, 12);
    expect(text('ranked', { ban: { until: in2028, why: 'farming' } }))
      .toBe(`You can't play ranked until ${at(in2028, { day: 'numeric', month: 'short', year: 'numeric' })} (farming)`);
    expect(text('ranked', { disputes: { n: 3 } })).toBe('Ranked is paused while 3 of your games are being reviewed');
    expect(text('ranked', { pending: '-NabcdefghijklmnopqZ' })).toBe('Your last ranked match is still being settled');
    expect(text('ranked', { rating: { dd: utcDay(NOW), dn: 20 } }))
      .toMatch(/^You've played today's 20 ranked games\. More from /);
  });
});

describe('watchMissing', () => {
  beforeEach(() => { vi.useFakeTimers({ now: NOW }); });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function watch(world: FakeWorld, feature: Feature) {
    const seen: Array<Missing['what'] | null> = [];
    const ctx = { client: world.client, uid: 'u1', serverNow: () => Date.now() };
    const stop = watchMissing(ctx, feature, (missing) => seen.push(missing?.what ?? null));
    await vi.advanceTimersByTimeAsync(0);
    return { seen, stop, account: accountOf(ctx) };
  }
  const FOX = { 'usernames/fox': 'u1', 'profiles/u1': { n: 'Fox', k: 'fox', at: 1 } };

  it('follows the player from a guest to a ranked game', async () => {
    const world = new FakeWorld({ uid: 'u1' });
    const { seen, account } = await watch(world, 'ranked');
    expect(seen).toEqual(['loading', 'closed']); // the server's answer: no /config at all
    world.put({ config: RAW_CONFIG });
    expect(seen.splice(0)).toEqual(['loading', 'closed', 'account']);
    expect(world.listenerCount('mod/rb/u1')).toBe(0); // a guest's rows are not worth a read

    const created = account.create({ email: 'fox@test.invalid', password: 'eight chars', username: 'Fox' });
    await vi.advanceTimersByTimeAsync(0);
    await created;
    expect(seen.splice(0)).toEqual(['username', 'verify']);

    world.records.get('fox@test.invalid')!.verified = true;
    void account.checkVerified();
    await vi.advanceTimersByTimeAsync(0);
    expect(seen.splice(0)).toEqual(['loading', null]); // the inbox, then the player's own rows
    world.put({ 'rk/pend/u1': '-NabcdefghijklmnopqZ' });
    world.put({ 'rk/pend/u1': null });
    expect(seen).toEqual(['pending', null]);
  });

  it('notices by itself that a mute has ended', async () => {
    const world = new FakeWorld({ uid: 'u1', email: 'fox@test.invalid', verified: true });
    world.put({ config: RAW_CONFIG, ...FOX, 'em/fox@test,invalid': 'u1', 'mod/s/u1': { mu: NOW + 40_000, why: 'spam', at: NOW, log: 'x' } });
    const { seen, stop } = await watch(world, 'chat');
    expect(seen.at(-1)).toBe('mute');
    await vi.advanceTimersByTimeAsync(45_000);
    expect(seen.at(-1)).toBeNull();
    stop();
    world.put({ 'mod/s/u1': { mu: SANCTION_FOREVER, why: 'spam', at: NOW, log: 'y' } });
    expect(seen.at(-1)).toBeNull();
    expect(world.listenerCount('mod/s/u1')).toBe(0);
  });

  it('hears of a ban that the owner sets in the console while the page is open, and of its end', async () => {
    const world = new FakeWorld({ uid: 'u1', email: 'fox@test.invalid', verified: true });
    world.put({ config: RAW_CONFIG, ...FOX, 'em/fox@test,invalid': 'u1' });
    const { seen } = await watch(world, 'ranked');
    expect(seen.at(-1)).toBeNull();
    world.put({ 'mod/rb/u1/until': NOW + HOUR });
    expect(seen.at(-1)).toBe('ban');
    await vi.advanceTimersByTimeAsync(HOUR + 15_000);
    expect(seen.at(-1)).toBeNull();
  });

  it('typed match messages wait for premium that an admin gives while the page is open, and stop when it ends', async () => {
    const world = new FakeWorld({ uid: 'u1', email: 'fox@test.invalid', verified: true });
    world.put({ config: RAW_CONFIG, ...FOX, 'em/fox@test,invalid': 'u1' });
    const { seen } = await watch(world, 'matchText');
    expect(seen.at(-1)).toBe('premium');
    world.put({ 'premium/u1': { until: NOW + HOUR, by: 'u9', why: 'tester', at: NOW, log: 'x' } });
    expect(seen.at(-1)).toBeNull();
    await vi.advanceTimersByTimeAsync(HOUR + 15_000);
    expect(seen.at(-1)).toBe('premium');
  });

  it('a row that cannot be read stands in nobody\'s way: the rules have the last word', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const world = new FakeWorld({ uid: 'u1', email: 'fox@test.invalid', verified: true });
    world.put({ config: RAW_CONFIG, ...FOX, 'em/fox@test,invalid': 'u1', 'mod/s/u1': { mu: SANCTION_FOREVER, why: '', at: NOW, log: 'x' } });
    const { seen } = await watch(world, 'chat');
    expect(seen.at(-1)).toBe('mute');
    world.failListener('mod/s/u1');
    expect(seen.at(-1)).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('tells its listener only when the answer changes', async () => {
    const world = new FakeWorld({ uid: 'u1' });
    world.put({ config: RAW_CONFIG });
    const { seen } = await watch(world, 'chat');
    world.emitToken();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(seen).toEqual(['loading', 'account']);
  });
});
