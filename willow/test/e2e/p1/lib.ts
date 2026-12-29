// The shared parts of these end-to-end suites: the world they run in, players
// on desktops and touch screens, accounts, ranked pairing, both boards played by people who
// read only their own screen (with a mouse or a finger), and looks at a screen. Not a test file.
//
// Every suite here runs the real app (Vite dev server in emulator mode) on the production limits
// and rules, with /config from tools/config/config.test.json (ranked placement after 2 games,
// 2 ranked games a day per pair) and roomier chat limits, in its own project: demo-scape-p1-e2e
// unless E2E_P1_PROJECT names another one. It clears that namespace before and after, and
// deletes the Auth users its browsers made, by uid.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser, Page } from 'playwright-core';
import { expect } from 'vitest';
import type { GameState } from '../../../src/types';
import type { Limits, MatchNode } from '../../../src/net/contract.ts';
import { LIMITS } from '../../../src/net/contract.ts';
import { SANCTION_FOREVER, premiumPath } from '../../../src/net/social-contract.ts';
import { AUTH_HOST, deleteUsers } from '../../net/account-emulator.ts';
import { resultsDir, saveFailureArtifacts } from '../lib/artifacts.ts';
import { launchChrome, newE2EContext } from '../lib/browser.ts';
import { KNOWN_PREEXISTING, assertNoUnexpectedConsole, formatEntry, type AllowRule, type ConsoleCapture } from '../lib/console.ts';
import { clickInBox } from '../lib/input.ts';
import { TEST_RESULTS_DIR } from '../lib/paths.ts';
import type { Device } from '../mobile/devices.ts';
import { devicePlayer } from '../mobile/players.ts';
import { PROBE_SCRIPT, decideOnline, finalBlowShown, snapshot, stateKey } from '../mp/duel.ts';
import {
  AUTH_USER_KEY, Namespace, atRest, lobbyPhase, matchRoute, matchView, openDock, openLobbyPart, openOwnAccount, press, projectFromEnv, reopen, sleep,
  suiteEnabled, text, until, type Player,
} from '../mp/harness.ts';
import { rebuild } from '../mp/replay.ts';
import { becomeAccount } from '../social/chat/players.ts';
import { newTurnMemory, type Action, type TurnMemory } from '../sp/willow/policy.ts';
import type { GameView } from '../sp/willow/probe.ts';

// ── The world ─────────────────────────────────────────────────────────────────

export const PROJECT = projectFromEnv('E2E_P1_PROJECT', 'demo-scape-p1-e2e');
/** The run serves this suite's build: its project, emulator mode, production limits. */
export const ENABLED = suiteEnabled(PROJECT, 'production');
/** becomeAccount()'s password (../social/chat/players.ts). */
export const PASSWORD = 'not-a-real-password';
export const DESKTOP = { width: 1280, height: 800 } as const;
export const PHONE_SIDE: Device = { name: 'phone-844x390', width: 844, height: 390, dpr: 3 };
export const TABLET_SIDE: Device = { name: 'tablet-1024x768', width: 1024, height: 768, dpr: 2 };
/** Before every page: auto-pass off (test/e2e/README.md), for players who must keep a window open. */
export const NO_AUTOPASS = `localStorage.setItem('scape.autopass.v1', '{"on":false,"explained":true}')`;

const tool = (file: string) => JSON.parse(readFileSync(new URL(`../../../tools/config/${file}`, import.meta.url), 'utf8'));

/** config.test.json, with chat limits that a long story does not run into (as the chat and mod suites do). */
export function testConfig(limits: Record<string, number> = {}): Record<string, any> {
  const config = tool('config.test.json');
  Object.assign(config.limits, { chatDay: 50, mchatDay: 50, mchatOpenMs: 3_600_000, dmDay: 50, frDay: 20, repDay: 20, ...limits });
  return config;
}

/** One suite's database namespace, browser and the Auth users it made. */
export class World {
  readonly ns = new Namespace(PROJECT);
  readonly uids = new Set<string>();
  browser!: Browser;
  constructor(readonly url: string) {}

  /** Gives the player premium for good, as an admin does on the Premium tab: words to the opponent in a match need it. */
  async premium(player: { readonly uid: string }): Promise<void> {
    await this.ns.rest(premiumPath(player.uid), 'PUT', JSON.stringify({ until: SANCTION_FOREVER, by: player.uid, why: 'tester', at: Date.now(), log: '-Np1premium000000001' }));
  }

  /** The app's base path, e.g. /willow/. */
  get base(): string {
    return new URL(this.url).pathname;
  }

  async open(config: Record<string, any> = testConfig()): Promise<void> {
    await this.ns.prepare('production');
    await this.reset(config);
    this.browser = await launchChrome();
  }

  /** An empty namespace again, with the seed and `config`. */
  async reset(config: Record<string, any> = testConfig()): Promise<void> {
    await this.ns.rest('', 'DELETE');
    await this.ns.rest('', 'PATCH', JSON.stringify({ ...tool('seed.json'), config }));
  }

  async close(): Promise<void> {
    await this.browser?.close();
    await this.ns.restore();
    await deleteUsers(this.uids);
  }
}

// ── Players ───────────────────────────────────────────────────────────────────

export interface PlayerOptions {
  readonly viewport?: { width: number; height: number };
  /** Scripts run before every page of the player's browser. */
  readonly init?: readonly string[];
  /** This computer's clock is this far ahead of the real time (negative: behind). */
  readonly clockOffsetMs?: number;
}

/** The players of one test, closed at its end; on a failure each open page leaves its artefacts. */
export class Cast {
  readonly players: Player[] = [];
  constructor(readonly world: World, readonly label: string) {}

  /** A desktop browser (a mouse, a fine pointer), 1280x800 unless said otherwise. */
  async desktop(name: string, opts: PlayerOptions = {}): Promise<Player> {
    const ctx = await newE2EContext(this.world.browser, {
      determinism: { seed: `p1-${this.label}-${name}` }, clock: false, viewport: opts.viewport ?? DESKTOP,
    });
    ctx.context.on('response', (res) => {
      if (res.url().includes('accounts:signUp')) void res.json().then(({ localId }: { localId: string }) => this.world.uids.add(localId), () => {});
    });
    // The Willow suite's probe of the board (sp/willow/probe.ts), in every page.
    await ctx.context.addInitScript(PROBE_SCRIPT);
    for (const script of opts.init ?? []) await ctx.context.addInitScript(script);
    // Playwright's clock, installed and not paused, runs at the real pace from the time it is given:
    // Date, the timers and performance, as a computer whose clock is set wrong.
    if (opts.clockOffsetMs) await ctx.context.clock.install({ time: Date.now() + opts.clockOffsetMs });
    const opened = await ctx.newPage(name);
    const player: Player = { name, ctx, page: opened.page, console: opened.console, captures: [opened.console], uid: '', guest: '' };
    this.players.push(player);
    return player;
  }

  /** A phone or a tablet: its size and pixel ratio, a touch screen, a phone's browser. */
  async device(device: Device, name: string, init: readonly string[] = []): Promise<Player> {
    const player = await devicePlayer(this.world.browser, device, name, this.world.uids, [PROBE_SCRIPT, ...init]);
    TOUCH.add(player);
    this.players.push(player);
    return player;
  }

  async closeAll(): Promise<void> {
    for (const p of this.players) await p.ctx.close();
  }
}

/** Runs `play` with a new cast; saves the artefacts of every open page when it fails; always closes the cast. */
export async function scene(world: World, label: string, play: (cast: Cast) => Promise<void>): Promise<void> {
  const cast = new Cast(world, label);
  try {
    await play(cast);
  } catch (error) {
    for (const p of cast.players) {
      await saveFailureArtifacts(p.page.isClosed() ? null : p.page, `p1-${label}-${p.name}`, { console: p.captures, error });
    }
    throw error;
  } finally {
    await cast.closeAll();
  }
}

/** The players on a touch screen: they tap. */
const TOUCH = new WeakSet<Player>();
export const isTouch = (player: Player): boolean => TOUCH.has(player);

/** A finger on `selector` once it is on screen (tried again while something lies over it). */
export async function tap(page: Page, selector: string, ms = 10_000): Promise<void> {
  await page.waitForSelector(selector, { state: 'visible', timeout: ms });
  const stopAt = Date.now() + ms;
  let by = '';
  while (Date.now() < stopAt) {
    if (await tapAt(page, selector, (cover) => { by = cover; })) return;
    await sleep(200);
  }
  throw new Error(`could not tap ${selector}${by ? `: ${by} lies over it` : ''}`);
}

/** A press as the player makes it: a tap on a touch screen, else a click. */
export async function pressAs(player: Player, selector: string): Promise<void> {
  if (isTouch(player)) await tap(player.page, selector);
  else await press(player.page, selector);
}

/** Brings a part of the lobby on screen, where the window is too small for all of them. */
export const lobbyTab = (player: Player, part: 'play' | 'players' | 'chat' | 'friends'): Promise<void> =>
  openLobbyPart(player.page, part, (selector) => pressAs(player, selector));

/**
 * A friend request by username, `key` as typed, where the player's screen has the box: the lobby's People
 * on a narrow screen, else #/friends (the chat dock's "All friends"), and back to the lobby. Returns what
 * the page answered.
 */
export async function askFriend(player: Player, key: string): Promise<string> {
  const { page } = player;
  await lobbyTab(player, 'friends');
  const narrow = await visible(page, '#lobby-section-friends');
  if (!narrow) {
    await openDock(page, (selector) => pressAs(player, selector));
    await pressAs(player, '#btn-chat-dock-all');
  }
  const box = narrow ? '#lobby-friends-add' : '#friends-add';
  await page.waitForSelector(`${box}-input`, { state: 'visible' });
  await page.fill(`${box}-input`, key);
  await page.press(`${box}-input`, 'Enter');
  const answer = await until('the answer', () => read(page, `${box}-note`), (now) => now !== '', 15_000);
  if (!narrow) {
    await pressAs(player, '#btn-friends-back');
    await inLobby(page);
  }
  return answer;
}

/** Accepts the friend request of `from`: in People on a narrow screen, else in the chat dock's list, closed again after. */
export async function acceptFriend(player: Player, from: Player): Promise<void> {
  await lobbyTab(player, 'friends');
  if (await visible(player.page, '#lobby-section-friends')) {
    await pressAs(player, `#lobby-friends-requests [data-uid="${from.uid}"] [data-action="accept"]`);
    return;
  }
  await openDock(player.page, (selector) => pressAs(player, selector));
  await pressAs(player, `#chat-dock-requests [data-uid="${from.uid}"] [data-action="accept"]`);
  await pressAs(player, '#btn-chat-dock');
}

/** Whether `other` is among the player's friends on screen: People's list on a narrow screen, else the chat dock's. */
export async function showsFriend(player: Player, other: Player): Promise<boolean> {
  await lobbyTab(player, 'friends');
  const narrow = await visible(player.page, '#lobby-section-friends');
  if (!narrow) await openDock(player.page, (selector) => pressAs(player, selector));
  return (await player.page.locator(`${narrow ? '#lobby-friends-list' : '#chat-dock-friends'} [data-uid="${other.uid}"]`).count()) === 1;
}

/** Opens the app again in a new tab of the same browser (same storage, so the same player). */
export async function newTab(player: Player, label = `${player.name}#${player.captures.length + 1}`): Promise<{ page: Page; console: ConsoleCapture }> {
  const opened = await player.ctx.newPage(label);
  player.captures.push(opened.console);
  return opened;
}

// ── Reading the page ─────────────────────────────────────────────────────────

/** '' while the page loads or navigates. */
export const read = (page: Page, selector: string): Promise<string> => text(page, selector).catch(() => '');
export const visible = (page: Page, selector: string): Promise<boolean> => page.locator(selector).first().isVisible().catch(() => false);
export const hashOf = (page: Page): Promise<string> => page.evaluate(() => location.hash).catch(() => '');
/** The signed-in user of the page's browser (the Auth SDK's record), or null. */
export const uidOf = (page: Page): Promise<string | null> => page.evaluate((key) => {
  const user = JSON.parse(localStorage.getItem(key) ?? 'null') as { uid?: string } | null;
  return user?.uid ?? null;
}, AUTH_USER_KEY).catch(() => null);
/** The cover over the page's online screens (net/budget.ts): 'elsewhere', 'left', …; null for none, '?' while it loads. */
export const coverOf = (page: Page): Promise<string | null> =>
  page.evaluate(() => document.getElementById('online-cover')?.dataset.cover || null).catch(() => '?');
export const covered = (page: Page, kind: string | null, ms = 30_000) =>
  until(`the cover ${kind}`, () => coverOf(page), (now) => now === kind, ms);

export async function inLobby(page: Page, name?: string, ms = 30_000): Promise<void> {
  await until('the lobby, connected', () => read(page, '#lobby-connection'), (now) => now === 'Connected', ms);
  if (name) await until(`You are ${name}`, () => read(page, '#lobby-you'), (now) => now === `You are ${name}`, ms);
}

/** The lobby's list of the others: "<name>" for each row, as the player reads it. */
export const lobbyNames = (page: Page): Promise<string[]> => page.$$eval('.lobby-player-row:not(.is-me) .lobby-player-name-text',
  (nodes) => nodes.map((node) => node.textContent ?? '')).catch(() => []);

/** The Ranked panel's button, its note, and the card's lines. */
export const rankedButton = (page: Page) => read(page, '#btn-lobby-ranked');
export const rankedCard = (page: Page): Promise<string[]> => page.$$eval(
  '#lobby-ranked-card .ranked-card-top > *, #lobby-ranked-card .ranked-line:not([hidden])', (nodes) => nodes.map((node) => node.textContent ?? ''),
).catch(() => []);
export const panelSays = (page: Page, button: string, ms = 30_000) =>
  until(`the Ranked button "${button}"`, () => rankedButton(page), (now) => now === button, ms);

/** Whether the lobby's box for the staff is on screen. */
export const staffPanelShown = (page: Page): Promise<boolean> =>
  page.evaluate(() => {
    const panel = document.getElementById('lobby-staff');
    return panel !== null && !panel.hidden && panel.getClientRects().length > 0;
  }).catch(() => false);

// ── Accounts ─────────────────────────────────────────────────────────────────

/** The address the Auth emulator holds for `uid` (an e2e-<n>@test.invalid one). */
export async function emailOf(uid: string): Promise<string> {
  const res = await fetch(`http://${AUTH_HOST}/identitytoolkit.googleapis.com/v1/projects/demo-scape/accounts:lookup`, {
    method: 'POST', headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' }, body: JSON.stringify({ localId: [uid] }),
  });
  if (!res.ok) throw new Error(`accounts:lookup: HTTP ${res.status}`);
  const { users } = (await res.json()) as { users?: Array<{ email?: string }> };
  const email = users?.[0]?.email;
  if (!email) throw new Error(`no address for ${uid}`);
  return email;
}

/** The guest in the lobby becomes an account in the app (becomeAccount, prefix e2e); returns its address. */
export async function account(player: Player, username: string): Promise<string> {
  await becomeAccount(player, username, 'e2e');
  return emailOf(player.uid);
}

export const accountView = (page: Page): Promise<string> =>
  page.evaluate(() => document.getElementById('account-screen')?.dataset.view ?? '').catch(() => '');
export const atAccount = (page: Page, wanted: string) =>
  until(`the account page: ${wanted}`, () => accountView(page), (now) => now === wanted, 30_000);

/** From the lobby: the account page, Sign out; back in the lobby as the new guest. Returns the guest's uid. */
export async function signOut(player: Player): Promise<string> {
  const { page } = player;
  const before = await uidOf(page);
  await openOwnAccount(page, (selector) => pressAs(player, selector));
  await until('the account page', () => accountView(page), (now) => ['ready', 'verify', 'inbox'].includes(now), 30_000);
  await pressAs(player, '#btn-account-sign-out');
  await atAccount(page, 'create');
  const guest = (await until('a new guest', () => uidOf(page), (uid) => uid !== null && uid !== before, 30_000))!;
  await pressAs(player, '#btn-account-back');
  await inLobby(page);
  player.uid = guest;
  player.guest = (await read(page, '#lobby-you')).replace(/^You are /, '');
  return guest;
}

/** From the lobby: the account page, Sign in with `email`; back in the lobby as `username`. */
export async function signIn(player: Player, email: string, username: string): Promise<void> {
  const { page } = player;
  await lobbyTab(player, 'play');
  await pressAs(player, '#btn-lobby-account');
  await atAccount(page, 'create');
  await pressAs(player, '#btn-account-sign-in');
  await page.fill('#account-email', email);
  await page.fill('#account-password', PASSWORD);
  await pressAs(player, '#btn-account-sign-in-go');
  await atAccount(page, 'ready');
  await pressAs(player, '#btn-account-back');
  await inLobby(page, username);
  player.uid = (await uidOf(page))!;
  player.guest = username;
}

// ── Ranked ───────────────────────────────────────────────────────────────────

/** Play Ranked, `one` first (so it is meta.a); returns the match id once both are on its route. */
export async function pairRanked(one: Player, two: Player): Promise<string> {
  await panelSays(one.page, 'Play Ranked');
  await panelSays(two.page, 'Play Ranked');
  for (const p of [one, two]) await lobbyTab(p, 'play');
  await pressAs(one, '#btn-lobby-ranked');
  await until(`${one.name} searching`, () => lobbyPhase(one.page), (phase) => phase === 'searching');
  await pressAs(two, '#btn-lobby-ranked');
  const mid = (await until(`${one.name} in the match`, () => matchRoute(one.page), (m) => m !== null, 30_000))!;
  expect(await until(`${two.name} in the match`, () => matchRoute(two.page), (m) => m !== null, 30_000)).toBe(mid);
  return mid;
}

/** Back to the match from the start screen ("A match is waiting for you"), in a new tab of the same browser. */
export async function comeBack(url: string, player: Player): Promise<Page> {
  const page = await reopen(player);
  await page.goto(url);
  await until(`${player.name}: the waiting match`, () => visible(page, '#btn-return-match'), Boolean, 15_000);
  await pressAs(player, '#btn-return-match');
  return page;
}

/** Both in the lobby (guests or not): one presses Play Online, then the other; both on the same match. */
export async function pairCasual(one: Player, two: Player): Promise<string> {
  for (const p of [one, two]) await lobbyTab(p, 'play');
  await pressAs(one, '#btn-lobby-play');
  await until(`${one.name} searching`, () => lobbyPhase(one.page), (phase) => phase === 'searching');
  await pressAs(two, '#btn-lobby-play');
  const mid = (await until(`${one.name} in the match`, () => matchRoute(one.page), (m) => m !== null, 30_000))!;
  expect(await until(`${two.name} in the match`, () => matchRoute(two.page), (m) => m !== null, 30_000)).toBe(mid);
  return mid;
}

/** Both at the Ancient picker; each picks; both playing. Returns who acts first. */
export async function pick(one: Player, two: Player, picks: [string, string]): Promise<{ first: Player; second: Player }> {
  for (const p of [one, two]) {
    await until(`${p.name} at the Ancient picker`, () => matchView(p.page), (m) => m.session === 'picking', 30_000);
    await p.page.waitForSelector(`.ancient-select-card[data-id="${picks[p === one ? 0 : 1]}"]`);
  }
  await Promise.all([one, two].map((p, i) => pressAs(p, `.ancient-select-card[data-id="${picks[i]}"]`)));
  const [x] = await until('both playing', async () => [await matchView(one.page), await matchView(two.page)],
    ([p, q]) => p.session === 'playing' && q.session === 'playing' && !!p.turn && p.turn === q.turn, 30_000);
  return x.turn === one.uid ? { first: one, second: two } : { first: two, second: one };
}

/** Settings, Concede, and yes to the game's question. What covers the board is closed or answered first: the scripted players may have stopped in the middle of a move. */
export async function concede(player: Player): Promise<void> {
  const { page } = player;
  await atRest(page);
  if (await page.$('#btn-turn-popup-okay')) await pressAs(player, '#btn-turn-popup-okay').catch(() => {});
  await page.waitForSelector('#turn-popup-overlay', { state: 'detached', timeout: 10_000 });
  if (await page.$('#ancient-choice-overlay')) {
    await sleep(600); // that window takes no press in its first half second
    await pressAs(player, '#ancient-choice-overlay .btn-ancient-choice >> nth=0');
    await page.waitForSelector('#ancient-choice-overlay', { state: 'detached', timeout: 10_000 });
  }
  await page.keyboard.press('Escape'); // a card's box, or its targets
  await pressAs(player, '#btn-settings');
  await pressAs(player, '#btn-settings-concede');
  await pressAs(player, '#btn-question-confirm');
}

export const winTitle = (page: Page) => read(page, '#win-overlay .dialog-title');

/** The match as the server holds it, played again with the app's own modules (every check). */
export async function replayed(world: World, mid: string, limits: Limits = LIMITS): Promise<{ m: MatchNode; state: GameState; states: readonly GameState[]; moves: ReturnType<typeof movesOf> }> {
  const m = await world.ns.match(mid);
  const r = await rebuild(mid, m, limits);
  if (r.replayed.finding) throw new Error(`match ${mid}: ${JSON.stringify(r.replayed.finding)}`);
  return { m, state: r.state, states: r.replayed.states, moves: movesOf(r.replayed.moves) };
}
const movesOf = (moves: ReadonlyArray<{ seq: number; by: string; action: { t: string } & Record<string, unknown> }>) =>
  moves.map(({ seq, by, action }) => ({ seq, by, action }));

/** Blocks that were declared: each declareBlockers with at least one blocker. */
export const blocksIn = (moves: ReturnType<typeof movesOf>) =>
  moves.filter((m) => m.action.t === 'declareBlockers' && Array.isArray(m.action.pairs) && (m.action.pairs as unknown[]).length > 0);

// ── People at their boards ────────────────────────────────────────────────────

/** Something that lay over a player's own cards, or over what they wanted to press. */
export interface CoverNote {
  /** ms since the board was first seen. */
  readonly at: number;
  /** 'hint' (auto-pass's explanation), 'bubble' (the opponent's words), or what lay on a press's spot. */
  readonly by: string;
  /** The player's own cards it covered (their middles), or the press it took. */
  readonly what: string;
}

export interface Person {
  readonly player: Player;
  /** Taps with a finger (a touch screen), else clicks with a mouse. */
  readonly touch: boolean;
  /** Decides from the board alone; decideOnline (the Willow suite's scripted player) by default. */
  readonly decide: (g: GameView, mem: TurnMemory) => Action[];
  result: 'victory' | 'defeat' | 'unknown' | null;
  inputs: number;
  /** Presses that found their spot covered, and the samples of covers over the own cards. */
  readonly covers: CoverNote[];
  /** When the auto-pass explanation was first seen and when its OK was pressed (ms since the board), or null. */
  hint: { seen: number; ok: number | null } | null;
  /** How long the opponent's words were up, in all (ms), and how often they covered own cards. */
  bubble: { shownMs: number; coveringMs: number };
}

export const person = (player: Player, opts: { touch?: boolean; decide?: Person['decide'] } = {}): Person => ({
  player, touch: opts.touch ?? false, decide: opts.decide ?? decideOnline, result: null, inputs: 0, covers: [], hint: null,
  bubble: { shownMs: 0, coveringMs: 0 },
});

/** A press is given up after this long, and the board is looked at again (see mp/duel.ts). */
const CLICK_MS = 300;
/**
 * A finger's taps come this far apart: within 350 ms (SHEET_GUARD_MS) a second one in the same spot is the other half
 * of a double tap, and the board doesn't take it once the game has gone on (guardDoubleClick in GameScreen). A move is
 * often back sooner than that, and the next button stands where the last one was.
 */
const TAP_APART_MS = 400;
const PASS_BUTTONS = ['#btn-pass-priority', '#btn-pass-in-stack', '#btn-done-blocks'];

export interface PlayOptions {
  /** With auto-pass on, a person waits this long before passing by hand. */
  readonly patienceMs?: number;
  /** Asked again and again: true stops both. */
  readonly enough?: () => Promise<boolean>;
  /** Fail when one board shows the same thing this long. */
  readonly stuckMs?: number;
  /** Fail after this long in all. */
  readonly limitMs?: number;
}

/**
 * Both people play their boards at once until both show the end of the game (or `enough`). Each
 * reads only its own screen; online rules as in mp/duel.ts (the final-blow popup first, a priority
 * window on the opponent's turn passed). A press whose spot is covered is not made: it is written
 * down with what covered it, and the board is looked at again.
 */
export async function playBoth(people: readonly [Person, Person], opts: PlayOptions = {}): Promise<void> {
  let stop = false;
  const limitAt = Date.now() + (opts.limitMs ?? 10 * 60_000);
  const watch = async () => {
    while (!stop && people.some((p) => p.result === null)) {
      if (Date.now() > limitAt) throw new Error(`no end within ${(opts.limitMs ?? 600_000) / 1000} s`);
      if (opts.enough && await opts.enough()) stop = true;
      else await sleep(100);
    }
  };
  const all = await Promise.allSettled([...people.map((p) => playOne(p, opts, () => stop)), watch()].map((part) => part.catch((error: unknown) => {
    stop = true;
    throw error;
  })));
  for (const part of all) {
    if (part.status !== 'rejected') continue;
    const boards = await Promise.all(people.map(({ player }) => boardNow(player)));
    throw new Error(`${part.reason instanceof Error ? part.reason.message : String(part.reason)}\n${boards.join('\n')}`, { cause: part.reason });
  }
}

/** What a player's page shows and knows, for a failure: whom the game waits for there, and what they could press. */
async function boardNow({ name, page }: Player): Promise<string> {
  const match = await matchView(page).catch(() => null);
  const g = await look(page).catch(() => null);
  const open = g ? Object.entries(g.overlays).filter(([, value]) => (Array.isArray(value) ? value.length > 0 : value !== null)) : [];
  return `${name}: ${JSON.stringify({ ...match, board: g && {
    turn: g.turn, phase: g.phase, priority: g.priority, timer: g.timer, stack: g.stack.map((e) => `${e.owner}: ${e.card}`), buttons: Object.keys(g.buttons),
    open: Object.fromEntries(open), hand: g.hand.map((c) => c.name),
  }, autoPass: await read(page, '.auto-pass'), said: await read(page, '.match-chrome-top') })}`;
}

async function playOne(p: Person, opts: PlayOptions, over: () => boolean): Promise<void> {
  const { page } = p.player;
  const began = Date.now();
  const patience = opts.patienceMs ?? 1_500;
  const stuckMs = opts.stuckMs ?? 60_000;
  let memory = newTurnMemory();
  let turn: string | null = null;
  let key = '';
  let since = 0;
  let changed = Date.now();
  let tried = new Set<string>();
  let looked = Date.now();
  let tapped = 0;
  while (!over()) {
    const g = await look(page);
    const now = Date.now();
    if (g?.overlays.win) {
      p.result = g.overlays.win.result;
      return;
    }
    await notice(p, now - began, now - looked);
    looked = now;
    if (g && g.overlays.other.length > 0) {
      // A card's action sheet that a tap opened by itself (a card without a tap action): closed again.
      if (p.touch && g.overlays.other.every((o) => o.id === 'card-sheet')) {
        await tapAt(page, '#card-sheet-close').catch(() => {});
        await sleep(200);
        continue;
      }
      throw new Error(`${p.player.name}: unexpected overlay ${JSON.stringify(g.overlays.other)}`);
    }
    if (g && stateKey(g) !== key) {
      key = stateKey(g);
      since = changed = now;
      tried = new Set();
      if (g.turn !== turn) {
        turn = g.turn;
        memory = newTurnMemory();
      }
    }
    if (now - changed > stuckMs) throw new Error(`${p.player.name}: nothing changed for ${stuckMs / 1000} s`);
    const action = g ? p.decide(g, memory).find((a) => !tried.has(a.key)) : undefined;
    const isPass = action !== undefined && PASS_BUTTONS.includes(action.selector);
    if (!g || !action || (isPass && now - since < patience) || (p.touch && now - tapped < TAP_APART_MS)) {
      await sleep(60);
      continue;
    }
    tried.add(action.key);
    if (action.selector.includes('.btn-ancient-choice')) await sleep(600); // that window takes no press in its first half second
    const done = p.touch ? await tapAction(p, action, now - began) : await clickAction(page, action);
    tapped = Date.now();
    if (!done) {
      tried.delete(action.key); // nothing was pressed: look again
      await sleep(100);
      continue;
    }
    action.remember?.(memory);
    p.inputs++;
    // The move comes back from the database. A final blow can be several moves: until its popup is gone.
    const striking = finalBlowShown(g);
    const before = key;
    const waitUntil = Date.now() + (striking ? 10_000 : 3_000);
    for (let after: GameView | null = g; after && Date.now() < waitUntil; after = await look(page)) {
      if (striking ? !finalBlowShown(after) || after.overlays.win : stateKey(after) !== before) break;
      await sleep(80);
    }
  }
}

/** The board as the page shows it, or null. */
async function look(page: Page): Promise<GameView | null> {
  const { screen, game } = await snapshot(page);
  return screen === 'game' && game ? game : null;
}

async function clickAction(page: Page, action: Action): Promise<boolean> {
  try {
    await page.mouse.move(0, 0);
    const target = page.locator(action.selector);
    await target.scrollIntoViewIfNeeded({ timeout: CLICK_MS });
    const spot = await target.evaluate(spotOf, null, { timeout: CLICK_MS });
    if (!spot || 'by' in spot) return false;
    const options = { position: { x: spot.x, y: spot.y }, timeout: CLICK_MS, button: action.how === 'rightclick' ? 'right' as const : 'left' as const };
    await target.click(options);
    return action.then ? await clickInBox(page, action.then, CLICK_MS) : true;
  } catch {
    return false;
  }
}

/**
 * Where on the element a press lands on the element itself (its middle first, then towards the
 * edges), from inside its border as Playwright counts, and in the window; or what covers every such
 * point. Runs in the page.
 */
function spotOf(el: Element): { x: number; y: number; vx: number; vy: number } | { by: string } | null {
  const grid = [0.5, 0.3, 0.7, 0.15, 0.85, 0.05, 0.95];
  (el as HTMLElement).scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  const r = el.getBoundingClientRect();
  if (r.width === 0 || r.height === 0) return null;
  let top: Element | null = null;
  for (const fy of grid) {
    for (const fx of grid) {
      const x = r.left + r.width * fx;
      const y = r.top + r.height * fy;
      if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) continue;
      const hit = document.elementFromPoint(x, y);
      if (hit && (hit === el || el.contains(hit))) return { x: x - r.left - el.clientLeft, y: y - r.top - el.clientTop, vx: x, vy: y };
      top ??= hit;
    }
  }
  if (!top) return null;
  const owner = top.closest('[id]');
  return { by: owner ? `#${owner.id}` : `${top.tagName.toLowerCase()}.${String((top as HTMLElement).className).split(' ')[0]}` };
}

/** A finger on the element's first free spot. False when it is gone or covered (the cover is written down). */
async function tapAt(page: Page, selector: string, onCovered?: (by: string) => void): Promise<boolean> {
  const spot = await page.locator(selector).first().evaluate(spotOf, null, { timeout: CLICK_MS }).catch(() => null);
  if (!spot) return false;
  if ('by' in spot) {
    onCovered?.(spot.by);
    return false;
  }
  await page.touchscreen.tap(spot.vx, spot.vy);
  return true;
}

/**
 * The action with a finger. One that takes an item of the card's box (an Ancient's use, a landscape's
 * sacrifice): a tap on the card opens its action sheet, and the item is tapped.
 */
async function tapAction(p: Person, action: Action, at: number): Promise<boolean> {
  const { page } = p.player;
  const onCovered = (by: string) => void p.covers.push({ at, by, what: action.label });
  // The hand of a phone held upright: a tap brings it up over the board before one of its cards is taken, and one beside
  // it puts it away. (Sideways it lies there whole, and a tap plays a card.)
  const inHand = action.selector.startsWith('#hand-cards') && await page.evaluate(() => matchMedia('(orientation: portrait)').matches);
  const other = await page.$(inHand ? '.game-screen.phone:not(.hand-up)' : '.game-screen.phone.hand-up');
  if (other) {
    if (!(await tapAt(page, inHand ? action.selector : '.center-turn-label', onCovered))) return false;
    await sleep(450); // it moves for .15 s, and two taps at once are a double tap
  }
  if (!action.then) return tapAt(page, action.selector, onCovered);
  if (!(await tapAt(page, action.selector, onCovered))) return false;
  const opened = await page.waitForSelector('#card-sheet', { timeout: 2_000 }).then(() => true, () => false);
  if (!opened) return false;
  await sleep(400); // the sheet ignores presses in its first 350 ms (a double tap's second)
  if (!(await tapAt(page, action.then, onCovered))) {
    await tapAt(page, '#card-sheet-close').catch(() => false);
    return false;
  }
  return true;
}

/**
 * What lies over the player's own cards now: auto-pass's explanation (pressed OK by the player
 * after reading it for 2 s) and the opponent's words. Each sample is written down for the report.
 */
async function notice(p: Person, at: number, sinceLast: number): Promise<void> {
  const { page } = p.player;
  const seen = await page.evaluate(() => {
    const shown = (el: HTMLElement | null) => !!el && !el.hidden && getComputedStyle(el).display !== 'none'
      && getComputedStyle(el).visibility !== 'hidden' && el.getClientRects().length > 0 && el.textContent!.trim() !== '';
    const mine = [...document.querySelectorAll<HTMLElement>('#hand-cards .hand-card, #my-being-zone .card, #attack-zone .card, #my-landscapes .card, .player-area .ancient-col .card')];
    const over = (cover: HTMLElement) => mine.filter((card) => {
      const r = card.getBoundingClientRect();
      if (r.width === 0) return false;
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return hit !== null && cover.contains(hit);
    }).map((card) => card.dataset.def ?? card.className.split(' ')[0]);
    const hint = document.getElementById('auto-pass-hint');
    const bubble = document.getElementById('match-chat-bubble');
    return {
      hint: shown(hint) ? over(hint!) : null,
      bubble: shown(bubble) ? over(bubble!) : null,
    };
  }).catch(() => ({ hint: null, bubble: null }));
  if (seen.hint) {
    p.hint ??= { seen: at, ok: null };
    if (seen.hint.length > 0) p.covers.push({ at, by: 'hint', what: seen.hint.join(', ') });
    if (at - p.hint.seen > 2_000 && p.hint.ok === null) {
      const done = p.touch ? await tapAt(page, '#btn-auto-pass-ok') : await page.click('#btn-auto-pass-ok', { timeout: 1_000 }).then(() => true, () => false);
      if (done) p.hint.ok = at;
    }
  }
  if (seen.bubble) {
    p.bubble.shownMs += sinceLast;
    if (seen.bubble.length > 0) {
      p.bubble.coveringMs += sinceLast;
      p.covers.push({ at, by: 'bubble', what: seen.bubble.join(', ') });
    }
  }
}

// ── Looks and pictures ───────────────────────────────────────────────────────

export const SHOTS = resultsDir('p1');

/** A picture of the page as it is, test-results/p1/<name>.png; returns its path. */
export async function shot(page: Page, name: string): Promise<string> {
  mkdirSync(SHOTS, { recursive: true });
  const path = join(SHOTS, `${name}.png`);
  await page.screenshot({ path, animations: 'disabled' });
  return path;
}

/**
 * What doesn't fit, in `root` (the whole page by default): the page scrolls sideways; an element
 * sticks out of the window sideways; text that runs past its box without being cut (an ellipsis or
 * hidden overflow); `names` (players' names) whose box is cut without an ellipsis. What is clipped
 * away is there for a screen reader only and takes no place.
 */
export async function misfits(page: Page, root = 'body', names: readonly string[] = []): Promise<string[]> {
  return page.evaluate(({ selector, names }) => {
    const out: string[] = [];
    const label = (node: HTMLElement) => node.id ? `#${node.id}` : `${node.tagName.toLowerCase()}.${String(node.className).split(' ')[0]}`;
    const clipped = (node: Element | null): boolean => node !== null && (getComputedStyle(node).clipPath === 'inset(50%)' || clipped(node.parentElement));
    if (document.documentElement.scrollWidth > innerWidth + 1) out.push(`the page scrolls sideways (${document.documentElement.scrollWidth} > ${innerWidth})`);
    const scope = document.querySelector(selector);
    if (!scope) return [`${selector} is not there`];
    for (const node of scope.querySelectorAll<HTMLElement>('*')) {
      if (node.getClientRects().length === 0 || node.closest('[hidden]')) continue;
      const style = getComputedStyle(node);
      if (style.visibility === 'hidden' || style.display === 'none' || clipped(node)) continue;
      const box = node.getBoundingClientRect();
      const own = [...node.childNodes].filter((c) => c.nodeType === Node.TEXT_NODE).map((c) => c.textContent ?? '').join('').trim();
      if (box.width > 0 && own !== '' && (box.left < -0.5 || box.right > innerWidth + 0.5)) out.push(`${label(node)} sticks out: ${Math.round(box.left)}..${Math.round(box.right)} "${own.slice(0, 40)}"`);
      const cut = style.textOverflow === 'ellipsis' || style.overflowX === 'hidden' || style.overflowX === 'clip' || style.overflowX === 'auto' || style.overflowX === 'scroll';
      if (own !== '' && node.scrollWidth > node.clientWidth + 1 && node.clientWidth > 0 && !cut && style.display !== 'inline') {
        out.push(`${label(node)} runs past its box: ${node.scrollWidth} > ${node.clientWidth} "${own.slice(0, 40)}"`);
      }
      for (const name of names) {
        if (!own.includes(name)) continue;
        if (node.scrollWidth > node.clientWidth + 1 && node.clientWidth > 0 && style.textOverflow !== 'ellipsis' && style.overflowWrap !== 'anywhere'
          && style.wordBreak !== 'break-all' && cut) out.push(`${label(node)} cuts the name without an ellipsis: "${own.slice(0, 40)}"`);
      }
    }
    return out;
  }, { selector: root, names });
}

/**
 * How much of each `under` element each `over` element lies on, as e2e measures it: the share of
 * the covered element's area, in whole per cent, from the boxes on screen. Every pair is there
 * (0 when they don't touch); an element hidden, invisible or not in the page counts as nowhere.
 */
export function lieOn<O extends string, U extends string>(page: Page, over: Record<O, string>, under: Record<U, string>): Promise<Record<O, Record<U, number>>> {
  return page.evaluate(({ over, under }) => {
    const box = (selector: string) => {
      const found = document.querySelector<HTMLElement>(selector);
      if (!found || found.closest('[hidden]') || found.getClientRects().length === 0 || getComputedStyle(found).visibility === 'hidden') return null;
      return found.getBoundingClientRect();
    };
    const share = (a: DOMRect | null, b: DOMRect | null) => {
      if (!a || !b || b.width * b.height === 0) return 0;
      const w = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
      const h = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
      return Math.round((w * h) / (b.width * b.height) * 100);
    };
    return Object.fromEntries(Object.entries(over).map(([o, os]) => [o,
      Object.fromEntries(Object.entries(under).map(([u, us]) => [u, share(box(os), box(us))]))]));
  }, { over: over as Record<string, string>, under: under as Record<string, string> }) as Promise<Record<O, Record<U, number>>>;
}

/**
 * The ranked stakes on a touch screen once play is under way (ui/match/StakesLine.ts): the line
 * folded into its chip at the left. Returns what the chip says, line by line ("+13", "−19").
 */
export async function stakesChip(page: Page, ms = 20_000): Promise<string[]> {
  await until('the stakes chip', () => visible(page, '#btn-match-stakes'), Boolean, ms);
  return page.$$eval('#btn-match-stakes > span', (lines) => lines.map((line) => line.textContent ?? ''));
}

// ── The console ──────────────────────────────────────────────────────────────

/** The SDK's warning for a write the rules refused. */
const REFUSED_WRITE = /FIREBASE WARNING: \S+ at \S+ failed: permission_denied/;
/** Every write the rules refused, as lines. */
export const refusedWrites = (captures: readonly ConsoleCapture[]): string[] =>
  captures.flatMap((c) => c.entries).filter((e) => REFUSED_WRITE.test(e.text)).map(formatEntry);

/**
 * No console problem at all, warnings included (also "Using an unspecified index"), but the
 * `allowed` ones, which each say why; and exactly `refused` writes refused by the rules (0 unless a
 * test makes one on purpose).
 */
export function quiet(captures: readonly ConsoleCapture[], allowed: readonly AllowRule[] = [], refused = 0): void {
  expect(refusedWrites(captures), 'writes the rules refused').toHaveLength(refused);
  const rules = [...KNOWN_PREEXISTING, ...allowed];
  if (refused > 0) rules.push({ id: 'refused-on-purpose', why: 'the test makes this write, which the rules must refuse', kind: 'console', text: REFUSED_WRITE });
  assertNoUnexpectedConsole([...captures], rules);
}

/** test-results/p1/ for this run. */
export const RESULTS = join(TEST_RESULTS_DIR, 'p1');

/** Writes what a suite measured to test-results/p1/<name>.json, for the report (vitest keeps a passing test's console to itself). */
export function note(name: string, data: unknown): void {
  mkdirSync(RESULTS, { recursive: true });
  writeFileSync(join(RESULTS, `${name}.json`), `${JSON.stringify(data, null, 1)}\n`);
}
