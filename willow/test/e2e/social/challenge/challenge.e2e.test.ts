import { readFileSync } from 'node:fs';
import type { Browser } from 'playwright-core';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { PROTOCOL_VERSION, type MatchMeta } from '../../../../src/net/contract.ts';
import { deleteUsers } from '../../../net/account-emulator.ts';
import { launchChrome } from '../../lib/browser.ts';
import {
  Namespace, assertConsole, atRest, backToLobby, lobbyPhase, matchRoute, openLobby, pageModule, pickAncients, press, projectFromEnv, sleep, suiteEnabled, text,
  until, views, winTitle, withPlayers, type Player,
} from '../../mp/harness.ts';
import { becomeAccount } from '../chat/players.ts';

/**
 * Challenges to friends in two real browsers, by the buttons that the players press, with real accounts
 * and the production rules (CONTRACT.md §4.20 and §6.13).
 *
 * 1. The key beside "Friends" in the list of who is online, the popup with its call, and a yes: both pages
 *    show both marks and open the same match, which is played, conceded, and counted as what it is, a quick
 *    match. Nobody can search for a match while a challenge is open. Then another one, which finds the friend
 *    on the page of the result.
 * 2. What ends a challenge without a match: a no, and its sender taking it back. Nobody can be challenged
 *    during a search. Then two friends who press at the same moment.
 * 3. A game against Willow that was begun in the lobby: a friend's challenge comes up over its board, and so
 *    does the match, also when it is the challenger who plays there while they wait.
 *
 * It clears the database namespace of its project, demo-scape-challenge-e2e unless E2E_CHALLENGE_PROJECT
 * names another one, and deletes the Auth users it made, by uid. From willow/:
 *   nice -n 19 npm run test:e2e:challenge
 */

const PROJECT = projectFromEnv('E2E_CHALLENGE_PROJECT', 'demo-scape-challenge-e2e');
const tool = (file: string) => JSON.parse(readFileSync(new URL(`../../../../tools/config/${file}`, import.meta.url), 'utf8'));
/** The short gaps of the test values, and enough challenges for the second test. */
const CONFIG = tool('config.test.json');
CONFIG.limits.chalDay = 100;
/** A challenge takes no press in its first moment, nor does a key that has just changed (ui/ChallengePopup.ts, ui/ChallengeKey.ts). */
const SETTLES_MS = 700;

/** Writes down every note that the page has played to its end: one that is asked for while the sound may not run never gets there. */
const NOTES = `(() => {
  window.__notes = [];
  const make = AudioContext.prototype.createOscillator;
  AudioContext.prototype.createOscillator = function () {
    const node = make.call(this);
    const set = node.frequency.setValueAtTime.bind(node.frequency);
    let pitch = 0;
    node.frequency.setValueAtTime = (hz, at) => { pitch ||= Math.round(hz); return set(hz, at); };
    node.addEventListener('ended', () => window.__notes.push(pitch));
    return node;
  };
})()`;

describe.skipIf(!suiteEnabled(PROJECT, 'production'))(`challenges in the browser (${PROJECT})`, () => {
  const url = inject('e2eBaseURL');
  const ns = new Namespace(PROJECT);
  const uids = new Set<string>();
  let browser: Browser;

  beforeAll(async () => {
    await ns.prepare('production');
    browser = await launchChrome();
  });
  beforeEach(async () => {
    await ns.rest('', 'DELETE');
    await ns.rest('', 'PATCH', JSON.stringify({ ...tool('seed.json'), config: CONFIG }));
  });
  afterAll(async () => {
    await browser?.close();
    await ns.restore();
    await deleteUsers(uids);
  });

  /** Two accounts that are friends, both in the lobby. */
  async function meet(ann: Player, ben: Player): Promise<void> {
    for (const [player, name] of [[ann, 'Wren'], [ben, 'Juno']] as const) {
      await player.ctx.context.addInitScript(NOTES);
      player.ctx.context.on('response', (res) => {
        if (res.url().includes('accounts:signUp')) void res.json().then(({ localId }: { localId: string }) => uids.add(localId), () => {});
      });
      await openLobby(player, url);
      await becomeAccount(player, name, 'challenge', 'example.com');
    }
    await ns.rest('friends', 'PUT', JSON.stringify({ [ann.uid]: { [ben.uid]: { at: 1 } }, [ben.uid]: { [ann.uid]: { at: 1 } } }));
    // A match takes the opponent's name from the presence row, which gets the new one a gap later.
    await until('both online by their new names', () => ns.rest<Record<string, { n?: string }>>('presence'), (rows) => rows[ann.uid]?.n === 'Wren' && rows[ben.uid]?.n === 'Juno');
  }

  /** What stands there in words, '' while it is not to be seen. */
  const words = ({ page }: Player, selector: string): Promise<string> => page.evaluate((s) => {
    const found = document.querySelector<HTMLElement>(s);
    return found && found.getClientRects().length > 0 ? found.innerText.replace(/\s+/g, ' ').trim() : '';
  }, selector);
  const says = (player: Player, selector: string, what: RegExp): Promise<string> => until(`${player.name}: ${selector} says ${what}`, () => words(player, selector), (now) => what.test(now), 20_000);
  const LINE = '#lobby-matchmaking .lobby-search-text';
  const POPUP = '#challenge-asks';
  const answer = (player: Player, action: 'accept' | 'decline') => press(player.page, `${POPUP} [data-action="${action}"]`);
  const rowOf = (friend: Player) => `.lobby-online .lobby-player-row[data-uid="${friend.uid}"]`;
  const keyOf = (friend: Player) => `${rowOf(friend)} .challenge-key`;

  /** The key of a friend who can be challenged, once the friend may be asked again and the key takes a press. */
  async function ready(player: Player, friend: Player): Promise<void> {
    await until(`${player.name} can challenge ${friend.name}`, () => player.page.evaluate((s) => {
      const key = document.querySelector<HTMLElement>(s);
      return key && key.getClientRects().length > 0 ? `${key.innerText.trim()} ${key.getAttribute('aria-disabled')}` : 'none';
    }, keyOf(friend)), (now) => now === 'Challenge false', 30_000);
    await sleep(SETTLES_MS);
  }
  async function challenge(from: Player, to: Player): Promise<void> {
    await ready(from, to);
    await press(from.page, keyOf(to));
  }
  /** The popup has come, and takes an answer. */
  async function asked(player: Player, by: Player): Promise<string> {
    const popup = await says(player, POPUP, new RegExp(`^${by.guest} challenges you to a Game\\b`));
    await sleep(SETTLES_MS);
    return popup;
  }
  const left = () => until('no challenge left', () => ns.rest('chal'), (rows) => rows === null);
  /** The match that they are in now, another one than `last`. */
  const inMatch = async (players: readonly Player[], last: string | null = null): Promise<string> => {
    const mids = await Promise.all(players.map((player) => until(`${player.name} on the match route`, () => matchRoute(player.page), (mid) => mid !== null && mid !== last, 30_000)));
    expect(new Set(mids).size).toBe(1);
    return mids[0]!;
  };
  /** A match like every other one: both pick, both boards are in step, `loser` concedes. */
  async function playOut(loser: Player, winner: Player): Promise<void> {
    await pickAncients(loser, winner, ['nest_of_swarm', 'misty_isle']);
    await until('both playing', views(loser.page, winner.page), ([x, y]) => x.session === 'playing' && y.session === 'playing' && !!x.turn && x.turn === y.turn, 30_000);
    expect([await text(loser.page, '.wp-label-opp'), await text(winner.page, '.wp-label-opp')]).toEqual([winner.guest, loser.guest]);
    expect([await words(loser, '#challenge-popup'), await words(winner, '#challenge-popup')]).toEqual(['', '']);
    const { page } = loser;
    await atRest(page);
    if (await page.$('#btn-turn-popup-okay')) await press(page, '#btn-turn-popup-okay').catch(() => {}); // it covers the board, and closes by itself
    await page.waitForSelector('#turn-popup-overlay', { state: 'detached', timeout: 10_000 });
    await press(page, '#btn-settings');
    await press(page, '#btn-settings-concede');
    await press(page, '#btn-question-confirm');
    await until(`defeat for ${loser.name}`, () => winTitle(page), (title) => title.includes('DEFEAT'));
    await until(`victory for ${winner.name}`, () => winTitle(winner.page), (title) => title.includes('VICTORY'));
  }

  it('the key beside "Friends", the popup with its call, and a yes start one match, which counts as a quick match', () => withPlayers(browser, 'challenge-yes', ['ann', 'ben'], async (ann, ben) => {
    await meet(ann, ben);
    const before = await ns.rest<Record<string, unknown>>('wallet');

    // The key stands beside the box "Friends", and Ann's press is her yes. Nothing starts before Ben's.
    await ready(ann, ben);
    expect(await ann.page.evaluate((row) => [...document.querySelectorAll<HTMLElement>(`${row} button`)].filter((key) => key.getClientRects().length > 0).map((key) => key.innerText.trim().toLowerCase()), rowOf(ben)))
      .toEqual(['challenge', 'friends']);
    await ben.page.evaluate(() => { (window as unknown as { __notes: number[] }).__notes = []; });
    await press(ann.page, keyOf(ben));
    expect(await asked(ben, ann)).toMatch(/^Wren challenges you to a Game (1:00|0:5\d) Accept Decline$/);
    expect(await ns.rest(`chal/${ann.uid}`)).toEqual({ to: ben.uid, n: 'Wren', at: expect.any(Number), v: PROTOCOL_VERSION });
    // The call is on the page of whoever is challenged: three short notes and a long one above them, each with its octave.
    const notes = await until('the call', () => ben.page.evaluate(() => (window as unknown as { __notes: number[] }).__notes), (all) => all.length >= 12);
    expect([...new Set(notes)].sort((x, y) => x - y)).toEqual([196, 294, 392, 587]);
    // Ann waits, and can't search for another match meanwhile; nor has anything begun.
    expect(await words(ann, LINE)).toMatch(/^Waiting for Juno (1:00|0:5\d) /);
    expect(await ann.page.evaluate(() => ['#btn-lobby-play', '#btn-lobby-ranked'].map((s) => document.querySelector<HTMLButtonElement>(s)?.disabled))).toEqual([true, true]);
    expect([await lobbyPhase(ben.page), await ns.rest('active'), await ns.rest('matches')]).toEqual(['idle', null, null]);

    await answer(ben, 'accept');
    await Promise.all([ann, ben].map(async (player) => {
      await says(player, '#challenge-both', /^Both have accepted!/);
      expect(await player.page.locator('#challenge-both .is-in').count()).toBe(2);
    }));
    const mid = await inMatch([ann, ben]);
    expect(await ns.rest<MatchMeta>(`matches/${mid}/meta`)).toEqual({ a: ben.uid, b: ann.uid, mode: 'casual', v: PROTOCOL_VERSION, at: expect.any(Number) });
    expect(await ns.rest('active')).toEqual({ [ann.uid]: mid, [ben.uid]: mid });
    await left();

    await playOut(ann, ben);

    // Both lists of past games have it as a quick match. No rating, no SP, no row of ranked history.
    const row = (player: Player) => until(`${player.name}'s past game`, () => ns.rest<Record<string, unknown> | null>(`past/${player.uid}`), (rows) => rows !== null).then((rows) => Object.values(rows!)[0]);
    expect(await row(ann)).toMatchObject({ m: mid, k: 'casual', o: ben.uid, n: 'Juno', r: 'lost' });
    expect(await row(ben)).toMatchObject({ m: mid, k: 'casual', o: ann.uid, n: 'Wren', r: 'won' });
    expect([await ns.rest('wallet'), await ns.rest('ratings'), await ns.rest('history'), await ns.rest(`matches/${mid}/result/applied`)]).toEqual([before, null, null, null]);
    // The achievement for a first match online comes from it as from any other.
    for (const { name, uid } of [ann, ben]) await until(`${name}'s first match`, () => ns.rest(`ach/${uid}/first`), (first) => first === mid);

    // Another one: the popup lies over the result that Ben still looks at, and his yes opens the next match from there.
    await backToLobby(ann);
    await challenge(ann, ben);
    expect(await asked(ben, ann)).toMatch(/^Wren challenges you to a Game (1:00|0:5\d) Accept Decline$/);
    expect([await matchRoute(ben.page), await winTitle(ben.page)]).toEqual([mid, expect.stringContaining('VICTORY')]);
    await answer(ben, 'accept');
    await says(ben, '#challenge-both', /^Both have accepted!/);
    await inMatch([ann, ben], mid);
    assertConsole([...ann.captures, ...ben.captures]);
  }));

  it('a no and a challenge taken back start none, a search and a challenge keep each other out, and two who press at once play one match', () => withPlayers(browser, 'challenge-ends', ['ann', 'ben'], async (ann, ben) => {
    await meet(ann, ben);

    await challenge(ann, ben);
    await asked(ben, ann);
    await answer(ben, 'decline');
    await says(ann, LINE, /^Juno declined\./);
    expect(await words(ben, '#challenge-popup')).toBe('');
    await left();
    await press(ann.page, '#btn-lobby-challenge-ok');

    await challenge(ann, ben);
    await asked(ben, ann);
    await press(ann.page, '#btn-lobby-challenge-back');
    await says(ben, POPUP, /^Wren's challenge has ended\.$/);
    await until('nothing left at the challenger', () => words(ann, LINE), (now) => now === '');
    await left();

    // Whoever searches can't be challenged, and can't challenge.
    await press(ben.page, '#btn-lobby-play');
    await until('Ben searching', () => lobbyPhase(ben.page), (phase) => phase === 'searching');
    await until('no key for a friend who searches', () => words(ann, keyOf(ben)), (now) => now === '');
    await sleep(SETTLES_MS); // it said Accept a moment ago
    await ben.page.click(keyOf(ann), { force: true }); // it is dimmed, and says why
    await says(ben, '#friends-notice', /^You're searching for a match\./);
    expect([await ns.rest('chal'), await lobbyPhase(ben.page)]).toEqual([null, 'searching']);
    await press(ben.page, '#btn-lobby-cancel');
    await until('Ben out of the queue', () => lobbyPhase(ben.page), (phase) => phase === 'idle');
    expect(await ns.rest('active')).toBeNull();

    // Both press at once: each has said yes, so one match starts without another press.
    await Promise.all([ready(ann, ben), ready(ben, ann)]);
    await Promise.all([press(ann.page, keyOf(ben)), press(ben.page, keyOf(ann))]);
    const mid = await inMatch([ann, ben]);
    expect(await ns.rest('active')).toEqual({ [ann.uid]: mid, [ben.uid]: mid });
    expect(Object.keys(await ns.rest<object>('matches'))).toEqual([mid]);
    assertConsole([...ann.captures, ...ben.captures]);
  }));

  it('a game against Willow that was begun in the lobby: friends are reached there, and the match opens from there', () => withPlayers(browser, 'challenge-willow', ['ann', 'ben'], async (ann, ben) => {
    await meet(ann, ben);
    const offlineAfter = await pageModule<number>(ann.page, url, 'src/net/firebase.ts', 'm.OFFLINE_GRACE_MS') + 1_000;
    const playWillow = async (player: Player) => {
      await press(player.page, '#btn-lobby-willow');
      await press(player.page, '.ancient-select-card[data-id="misty_isle"]');
      await sleep(offlineAfter); // a game that needs no connection would have given it back by now
    };

    // Ben plays Willow when Ann asks: her list says so, and has the key beside it.
    await playWillow(ben);
    expect(await words(ann, `${rowOf(ben)} .lobby-player-status`)).toBe('playing Willow');
    await challenge(ann, ben);
    expect(await asked(ben, ann)).toMatch(/^Wren challenges you to a Game Accepting ends your game against Willow\./);
    await answer(ben, 'accept');
    const first = await inMatch([ann, ben]);
    await playOut(ben, ann);
    for (const player of [ann, ben]) await backToLobby(player);

    // Ann plays Willow while her own challenge waits.
    await challenge(ann, ben);
    await asked(ben, ann);
    await playWillow(ann);
    expect(await ns.rest(`presence/${ann.uid}/on`)).toBe(true);
    await answer(ben, 'accept');
    await inMatch([ann, ben], first);
    assertConsole([...ann.captures, ...ben.captures]);
  }));
});
