// @vitest-environment happy-dom
// Ranked in the real lobby screen, with the real account.ts and config.ts on their stand-in servers
// and a matchmaker that the test drives.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { watchActiveMatch } from '../../src/match/online/rejoin';
import { accountOf } from '../../src/net/account';
import { readConfig } from '../../src/net/config';
import { RANK_TITLES, utcDay, type MatchMode } from '../../src/net/contract';
import { stakesOf } from '../../src/net/elo';
import type { MatchmakingState } from '../../src/net/matchmaking';
import { timeText } from '../../src/net/rate';
import { LobbyScreen } from '../../src/screens/LobbyScreen';
import * as panelItems from '../../src/screens/lobby/panel-items';
import { rankedPanel, stakesText, streakText } from '../../src/screens/lobby/RankedPanel';
import { titleOf } from '../../src/ui/titles';
import { accountPanel } from '../../src/screens/lobby/AccountPanel';
import { FakeWorld } from '../net/account-fakes';
import { FakeMatchmaker, HOSTILE, MID, fakeContext, fakeOnline } from './lobby-fakes';

const RAW_CONFIG = JSON.parse(readFileSync(resolve(__dirname, '../../tools/config/config.prod.json'), 'utf8')) as Record<string, any>;
const EMAIL = 'fox@test.invalid';
/** A full account: username, verified address, its inbox. */
const FOX = { 'usernames/fox': 'me1', 'profiles/me1': { n: 'Fox', k: 'fox', at: 1 }, 'em/fox@test,invalid': 'me1' };
const NOW = Date.UTC(2026, 11, 17, 12, 0);
const HOUR = 3_600_000;
const rating = (r: number, g: number, more: object = {}) => ({ r, g, w: Math.ceil(g / 2), l: Math.floor(g / 2), st: 0, bs: 0, best: r, dd: 0, dn: 0, at: 1, ...more });

/** The page's one matchmaker as far as the lobby can tell, with the modes of mm.ts. */
class RankedMatchmaker extends FakeMatchmaker {
  readonly modes: Array<MatchMode | undefined> = [];
  override join(mode?: MatchMode): Promise<void> {
    this.modes.push(mode);
    const joined = super.join();
    if (mode === 'ranked' && this.state().phase === 'joining') this.set({ phase: 'joining', mode: 'ranked' });
    return joined;
  }
  /** As mm.ts: error → idle too. */
  override reset(): void {
    super.reset();
    if (this.state().phase === 'error') this.set({ phase: 'idle' });
  }
}

let opened: Array<() => void> = [];
const settle = () => vi.advanceTimersByTimeAsync(0);

/** The lobby with the ranked and account panels, for a player whose rows are `data`. */
async function lobby(user: { email?: string; verified?: boolean } = { email: EMAIL, verified: true }, data: Record<string, unknown> = FOX) {
  const world = new FakeWorld({ uid: 'me1', ...user });
  world.put({ config: structuredClone(RAW_CONFIG), ...data }); // the world keeps what it is given
  const { ctx, navigate } = fakeContext();
  const mine = { ...ctx, client: world.client };
  const mm = new RankedMatchmaker();
  const screen = new LobbyScreen(mine, mm, {
    subscribeOnline: fakeOnline().subscribe,
    watchActiveMatch: (listener) => watchActiveMatch(mine, listener), // as main.ts does
    panels: [rankedPanel, accountPanel],
  });
  document.body.replaceChildren(screen.getElement());
  opened.push(() => {
    screen.destroy();
    accountOf(mine).stop();
  });
  await settle();
  return { world, navigate, mm, screen };
}

const $ = (selector: string) => document.querySelector<HTMLElement>(selector);
const text = (selector: string) => {
  const node = $(selector);
  return node && !node.hidden ? node.textContent : null;
};
/** The button (and whether it can be pressed), the note and the error line. */
const says = () => {
  const button = $('#btn-lobby-ranked') as HTMLButtonElement;
  return [`${button.textContent}${button.disabled ? ' (disabled)' : ''}`, text('#lobby-ranked-note'), text('#lobby-ranked-error')];
};
const card = () => ['#lobby-ranked-rating', '#lobby-ranked-title', '#lobby-ranked-games', '#lobby-ranked-streak', '#lobby-ranked-placement'].map(text);

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  localStorage.clear();
  vi.spyOn(console, 'error');
});
afterEach(() => {
  for (const close of opened.splice(0)) close();
  expect(console.error).not.toHaveBeenCalled(); // a panel that fails is taken down with an error
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('the button names the first thing that is missing', () => {
  it('and goes where it can be done', async () => {
    const { world, navigate } = await lobby({}, {});
    expect(says()).toEqual(['Create an account to play ranked', null, null]);
    $('#btn-lobby-ranked')!.click();
    expect(navigate).toHaveBeenCalledExactlyOnceWith({ name: 'account' });

    await world.client.sdk.auth.linkWithCredential(world.user as never, { email: EMAIL, password: 'eight chars' } as never);
    await settle();
    expect(says()).toEqual(['Choose a username to play ranked', null, null]);
    world.put({ 'usernames/fox': 'me1', 'profiles/me1': { n: 'Fox', k: 'fox', at: 1 } });
    expect(says()).toEqual(['Verify your email to play ranked', null, null]);
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['ranked is switched off', { 'config/flags/ranked': false }, 'Ranked is unavailable right now'],
    ['a part of /config is missing', { 'config/limits/rankedPerDay': null }, 'Ranked is unavailable right now'],
    ['a ban', { 'mod/rb/me1': { until: NOW + HOUR, why: 'cheating', at: 1, log: 'x' } },
      `You can't play ranked until ${timeText(NOW + HOUR, NOW)} (cheating)`],
    ['a ban that the owner set in the console, without a reason', { 'mod/rb/me1': { until: NOW + HOUR } }, `You can't play ranked until ${timeText(NOW + HOUR, NOW)}`],
    ['games under review', { 'rk/dz/me1': { n: 3, m: MID } }, 'Ranked is paused while 3 of your games are being reviewed'],
    ['a result that is not settled', { 'rk/pend/me1': MID }, 'Your last ranked match is still being settled'],
  ])('that only time or somebody else can change: %s', async (_, rows, expected) => {
    await lobby(undefined, { ...FOX, ...rows });
    expect(says()).toEqual([`${expected} (disabled)`, null, null]);
    $('#btn-lobby-ranked')!.click();
    expect(says()[0]).toBe(`${expected} (disabled)`);
  });

  it("the day's limit, with the time it ends in the player's own zone", async () => {
    await lobby(undefined, { ...FOX, 'ratings/me1': rating(1250, 30, { dd: utcDay(NOW), dn: 20 }) });
    const reset = timeText((utcDay(NOW) + 1) * 86_400_000, NOW);
    expect(says()[0]).toBe(`You've played today's 20 ranked games. More from ${reset} (disabled)`);
  });

  it('a reason from staff is text, never markup', async () => {
    await lobby(undefined, { ...FOX, 'mod/rb/me1': { until: NOW + HOUR, why: HOSTILE, at: 1, log: 'x' } });
    expect(says()[0]).toContain(HOSTILE);
    expect(document.querySelector('#lobby-ranked img')).toBeNull();
  });

  it('a running match comes first', async () => {
    const { world } = await lobby(undefined, { ...FOX, 'rk/pend/me1': MID, [`matches/${MID}/meta`]: { a: 'me1', b: 'opp1' }, 'active/me1': MID });
    await settle();
    expect(says()).toEqual(['Play Ranked (disabled)', 'Return to your match first.', null]);
    expect($('#btn-lobby-return')).not.toBeNull(); // the lobby's own way back
    world.put({ 'active/me1': null });
    await settle();
    expect(says()).toEqual(['Your last ranked match is still being settled (disabled)', null, null]);
  });
});

describe('a ranked search', () => {
  it('starts with the button, and the lobby shows it with Cancel and Willow', async () => {
    const { mm } = await lobby(undefined, { ...FOX, 'ratings/me1': rating(1250, 14) });
    expect(says()).toEqual(['Play Ranked', 'You meet players within 400 points of your rating.', null]);
    $('#btn-lobby-ranked')!.click();
    expect(mm.modes).toEqual(['ranked']);
    expect(says()).toEqual(['Joining… (disabled)', 'Looking for an opponent within 400 points of your rating.', null]);
    mm.set({ phase: 'searching', mode: 'ranked', since: NOW, willow: false });
    expect(says()).toEqual(['Searching… (disabled)', 'Looking for an opponent within 400 points of your rating.', null]);
    expect($('#btn-lobby-cancel')).not.toBeNull();
    expect($('#btn-lobby-willow-wait')).not.toBeNull();
  });

  it.each<[string, MatchmakingState & { phase: 'paired' }, string]>([
    ['what is at stake', { phase: 'paired', mid: MID, opponent: { uid: 'opp1', name: 'Bob' }, ranked: { win: 13, lose: 19, placement: false } },
      'Opponent found: win +13 / lose −19'],
    ['that nothing is, in placement', { phase: 'paired', mid: MID, opponent: { uid: 'opp1', name: 'Bob' }, ranked: { win: 16, lose: 16, placement: true } },
      'Placement game: no rating change'],
  ])('found: says %s, next to the opponent', async (_, state, expected) => {
    const { mm } = await lobby();
    mm.set({ phase: 'searching', mode: 'ranked', since: NOW, willow: false });
    mm.set(state);
    expect(says()).toEqual(['Play Ranked (disabled)', expected, null]);
    expect($('#lobby-opponent')?.textContent).toBe('Opponent found: Bob');
  });

  it('that ends in an error says so here, and the lobby offers no casual Try again', async () => {
    const { mm } = await lobby();
    $('#btn-lobby-ranked')!.click();
    mm.failJoin("Couldn't join the queue. Try again.");
    mm.set({ phase: 'error', mode: 'ranked', message: "Couldn't join the queue. Try again." });
    await settle();
    expect(mm.state()).toEqual({ phase: 'idle' });
    expect($('#btn-lobby-retry')).toBeNull();
    expect($('#btn-lobby-play')).not.toBeNull();
    expect(says()).toEqual(['Play Ranked', "Ratings don't change while you or your opponent are in placement.", "Couldn't join the queue. Try again."]);
    $('#btn-lobby-ranked')!.click();
    expect(says()[2]).toBeNull();
  });

  it('that something missing has ended says it once', async () => {
    const { world, mm } = await lobby();
    mm.set({ phase: 'searching', mode: 'ranked', since: NOW, willow: false });
    world.put({ 'config/flags/ranked': false });
    mm.set({ phase: 'error', mode: 'ranked', message: 'Ranked is unavailable right now' });
    await settle();
    expect(says()).toEqual(['Ranked is unavailable right now (disabled)', null, null]);
    world.put({ 'config/flags/ranked': true }); // back on: now it says why the search ended
    expect(says()[2]).toBe('Ranked is unavailable right now');
  });

  it('ends when the player leaves the lobby, unless it is for Willow while waiting', async () => {
    for (const willow of [false, true]) {
      const { mm, screen } = await lobby();
      mm.set({ phase: 'searching', mode: 'ranked', since: NOW, willow });
      screen.destroy();
      expect(mm.calls.includes('cancel')).toBe(!willow);
    }
  });

  it('waits for a casual search to end, or for the account page, which ends it', async () => {
    const { mm } = await lobby();
    mm.set({ phase: 'searching', since: NOW, willow: false });
    expect(says()).toEqual(["Play Ranked (disabled)", "You're searching for a casual game. Cancel it to play ranked.", null]);
    $('#btn-lobby-ranked')!.click();
    expect(mm.modes).toEqual([]);

    opened.pop()!();
    localStorage.clear(); // a browser where nobody has signed in yet
    const guest = await lobby({});
    guest.mm.set({ phase: 'searching', since: NOW, willow: false });
    expect(says()).toEqual(['Create an account to play ranked', 'Going there ends your search.', null]);
    $('#btn-lobby-ranked')!.click();
    expect(guest.navigate).toHaveBeenCalledExactlyOnceWith({ name: 'account' });
  });
});

describe('the card', () => {
  it('before the first ranked game', async () => {
    await lobby();
    expect(card()).toEqual(['1200', 'Provisional', 'No ranked games yet', null, 'Placement 0/10']);
  });

  it('in placement, and after it', async () => {
    const { world } = await lobby(undefined, { ...FOX, 'ratings/me1': rating(1216, 4, { st: 2 }) });
    expect(card()).toEqual(['1216', 'Provisional', '4 games: 2 won, 2 lost', '2 wins in a row', 'Placement 4/10']);
    world.put({ 'ratings/me1': rating(1250, 9, { st: -1 }) });
    expect(card()).toEqual(['1250', 'Provisional', '9 games: 5 won, 4 lost', 'Lost the last game', 'Placement 9/10']);
    world.put({ 'ratings/me1': rating(1250, 10, { st: -2 }) });
    expect(card()).toEqual(['1250', 'Adept', '10 games: 5 won, 5 lost', '2 losses in a row', null]);
  });

  it('counts the placement games against Willow apart: every game against a player is a win or a loss (N20.10)', async () => {
    const { world } = await lobby(undefined, { ...FOX, 'ratings/me1': rating(1200, 5, { w: 2, l: 1 }) });
    expect(card()).toEqual(['1200', 'Provisional', '5 games: 2 won, 1 lost, 2 against Willow', null, 'Placement 5/10']);
    world.put({ 'ratings/me1': rating(1200, 10, { w: 0, l: 0 }) });
    expect(card()[2]).toBe('10 games: 0 won, 0 lost, 10 against Willow');
  });

  it("follows the titles in /config, and says when the rating can't be read", async () => {
    const { world } = await lobby(undefined, { ...FOX, 'ratings/me1': rating(1500, 30) });
    expect(card()[1]).toBe('Expert');
    world.put({ 'config/titles/t3/name': 'Knight' });
    expect(card()[1]).toBe('Knight');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    world.failListener('ratings/me1');
    expect(card()).toEqual(['—', '', "Your rating can't be read right now.", null, null]);
  });
});

describe('words', () => {
  it('what is at stake', () => {
    expect(stakesText({ win: 19, lose: 13, placement: false })).toBe('Opponent found: win +19 / lose −13');
    expect(stakesText({ win: 19, lose: 13, placement: true })).toBe('Placement game: no rating change');
    expect(stakesOf({ win: 13, lose: 19, placement: false })).toBe('win +13 / lose −19');
    expect(stakesOf({ win: 13, lose: 19, placement: true })).toBe('Placement game: no rating change');
    expect(stakesOf({ win: 19, lose: 0, placement: false })).toBe('win +19 / lose 0'); // at the rating floor
  });

  it('streaks', () => {
    expect([3, 2, 1, 0, -1, -2].map(streakText)).toEqual(['3 wins in a row', '2 wins in a row', 'Won the last game', '', 'Lost the last game', '2 losses in a row']);
  });

  it('titles, by the highest band reached', () => {
    const config = readConfig(RAW_CONFIG);
    const names = [0, 1099, 1100, 1250, 1399, 1400, 1600, 1800, 2400].map((r) => titleOf(config, { r, g: 30 }).name);
    expect(names).toEqual(['Novice', 'Novice', 'Apprentice', 'Adept', 'Adept', 'Expert', 'Master', 'Grand Master', 'Grand Master']);
    expect(titleOf(config, { r: 1800, g: 9 }).name).toBe('Provisional');
    expect(titleOf(readConfig({ ...RAW_CONFIG, titles: null }), { r: 1250, g: 30 }).name).toBe(RANK_TITLES.t2.name); // the built-in copy
  });
});

it("is in the lobby's list, and stops with the lobby", async () => {
  expect(Object.values(panelItems)).toContain(rankedPanel);
  const { world, screen } = await lobby();
  const button = $('#btn-lobby-ranked')!;
  expect(world.listenerCount('ratings/me1')).toBeGreaterThan(0);
  screen.destroy();
  for (const path of ['ratings/me1', 'active/me1', 'rk/pend/me1', 'mod/rb/me1']) expect([path, world.listenerCount(path)]).toEqual([path, 0]);
  world.put({ 'config/flags/ranked': false });
  await vi.advanceTimersByTimeAsync(20_000);
  expect(button.textContent).toBe('Play Ranked'); // nobody draws it any more
});
