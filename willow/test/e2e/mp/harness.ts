// Shared plumbing of the two-browser online suites. Not a test file.
//
// Every suite runs the real app (Vite dev server in emulator mode), real Chrome
// contexts (one per player) and the real rules, loaded into this suite's own RTDB
// namespace with owner access and replaced by open rules again afterwards. The
// browser build and the rules must use the same limits: the production suites run
// a default build on database.rules.json; the short-limits suites run a build with
// VITE_FB_LIMITS=e2e on rules generated from the same object, E2E_LIMITS
// (src/net/limits.ts: TEST_LIMITS with 6 s setup windows and a turn clock of 4 s).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Browser, Page } from 'playwright-core';
import { expect } from 'vitest';
import { buildRulesText } from '../../../tools/rules/lib/rules.mjs';
import {
  GUEST_NAME_RE, UID_RE, matchOutcome,
  type Limits, type MatchNode, type Outcome,
} from '../../../src/net/contract.ts';
import { E2E_LIMITS } from '../../../src/net/limits.ts';
import { saveFailureArtifacts } from '../lib/artifacts.ts';
import { newE2EContext, type E2EContext } from '../lib/browser.ts';
import {
  KNOWN_PREEXISTING, assertNoUnexpectedConsole, formatEntry, type AllowRule, type ConsoleCapture,
} from '../lib/console.ts';
import { clickVisible } from '../lib/input.ts';

export const DB_HOST = process.env.FIREBASE_DATABASE_EMULATOR_HOST ?? '127.0.0.1:9100';
/** Where the Auth SDK keeps the signed-in user (firebase.ts uses the emulator's demo-key). */
export const AUTH_USER_KEY = 'firebase:authUser:demo-key:[DEFAULT]';
const MATCH_HASH = /^#\/match\/([-0-9A-Za-z_]{20})$/;
const PRODUCTION_RULES_FILE = fileURLToPath(new URL('../../../../database.rules.json', import.meta.url));
/** What a namespace holds before a suite loads its rules (the shared emulator has no rules file). */
const OPEN_RULES = JSON.stringify({
  rules: { '.read': true, '.write': true, presence: { '.indexOn': ['on'] }, mm: { q: { '.indexOn': ['at'] } } },
});

/** Which build and rules a suite needs: production LIMITS, or E2E_LIMITS (VITE_FB_LIMITS=e2e). */
export type LimitsKind = 'production' | 'e2e';

/** What a project override must be: a demo- project, so it can never name a real one. */
const PROJECT_ID_RE = /^demo-scape-[a-z0-9-]{1,34}$/;

/**
 * The project, and so the namespace, a suite runs in: the environment variable
 * `variable` when it is set, else `fallback`. Runners that share the emulator
 * each set their own, so no suite clears another runner's namespace. The npm
 * scripts pass the same value to the app as VITE_FB_PROJECT_ID, so suiteEnabled()
 * still matches. Throws, so the suite refuses to load, on anything but a
 * demo-scape- project id.
 */
export function projectFromEnv(variable: string, fallback: string): string {
  const value = process.env[variable];
  if (value === undefined || value === '') return fallback;
  if (!PROJECT_ID_RE.test(value)) {
    throw new Error(`${variable} must be a demo-scape- project id (${PROJECT_ID_RE.source}), not ${JSON.stringify(value)}`);
  }
  return value;
}

/**
 * The project of the mp suites built for these limits: E2E_MP_PROJECT (default
 * demo-scape-e2e) for the production ones, E2E_MP_SHORT_PROJECT (default
 * demo-scape-e2e-short) for the E2E_LIMITS ones.
 */
export function mpProject(kind: LimitsKind): string {
  return kind === 'e2e'
    ? projectFromEnv('E2E_MP_SHORT_PROJECT', 'demo-scape-e2e-short')
    : projectFromEnv('E2E_MP_PROJECT', 'demo-scape-e2e');
}

/**
 * True when this run serves the build the suite was written for: the suite's
 * project, emulator mode, and VITE_FB_LIMITS=e2e for the short-limits suites
 * (unset for the production ones).
 */
export function suiteEnabled(project: string, kind: LimitsKind): boolean {
  const env = process.env;
  return env.VITE_FB_PROJECT_ID === project && env.E2E_VITE_MODE === 'emulator'
    && (env.VITE_FB_LIMITS ?? '') === (kind === 'e2e' ? 'e2e' : '');
}

/** The rules text for these limits: the committed production file, or generated from E2E_LIMITS. */
export function rulesText(kind: LimitsKind): string {
  return kind === 'e2e' ? buildRulesText({ limits: E2E_LIMITS }) : readFileSync(PRODUCTION_RULES_FILE, 'utf8');
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function until<T>(what: string, read: () => Promise<T>, accept: (value: T) => boolean, timeoutMs = 15_000): Promise<T> {
  const stopAt = Date.now() + timeoutMs;
  let value = await read();
  while (!accept(value)) {
    if (Date.now() > stopAt) throw new Error(`timed out waiting for ${what}; last value ${JSON.stringify(value)}`);
    await sleep(100);
    value = await read();
  }
  return value;
}

/**
 * Passes for whoever the board asks for an answer now, but not in a play phase of their own, where End Turn stands beside
 * it. Every step of a turn ends with a pass of both players: auto-pass gives them, but it stops for a player whose hand
 * could answer, and which cards those are is chance.
 */
export async function passWhereAsked(...pages: Page[]): Promise<void> {
  for (const page of pages) {
    if (await page.$('#btn-pass-priority:enabled') && !(await page.$('#btn-end-turn'))) await clickVisible(page.locator('#btn-pass-priority'), { timeout: 300 }).catch(() => {});
  }
}

/** Owner access to one namespace of the shared emulator (rules bypassed): setup and checks only. */
export class Namespace {
  readonly project: string;
  readonly name: string;

  constructor(project: string) {
    this.project = project;
    this.name = `${project}-default-rtdb`;
  }

  async rest<T = unknown>(path: string, method = 'GET', body?: string): Promise<T> {
    const res = await fetch(`http://${DB_HOST}/${path}.json?ns=${this.name}`, {
      method,
      headers: { Authorization: 'Bearer owner' },
      body,
    });
    if (!res.ok) throw new Error(`${method} ${path}: HTTP ${res.status} ${await res.text()}`);
    return (await res.json()) as T;
  }

  /** Loads rules and checks they are the ones in force. */
  async putRules(text: string): Promise<void> {
    await this.rest('.settings/rules', 'PUT', text);
    expect(await this.rest('.settings/rules')).toEqual(JSON.parse(text));
  }

  /** Empties the namespace and loads `kind`'s rules. */
  async prepare(kind: LimitsKind): Promise<void> {
    await this.rest('', 'DELETE');
    await this.putRules(rulesText(kind));
  }

  /** Leaves the namespace as it was found: empty, with open rules. */
  async restore(): Promise<void> {
    // Let closed pages' presence onDisconnect handlers run before clearing.
    await until('presence rows offline', () => this.rest<Record<string, { on?: boolean } | null> | null>('presence'),
      (rows) => Object.values(rows ?? {}).every((row) => row?.on !== true), 10_000).catch(() => {});
    await this.rest('', 'DELETE');
    await this.putRules(OPEN_RULES);
  }

  match(mid: string): Promise<MatchNode> {
    return this.rest<MatchNode>(`matches/${mid}`);
  }

  /** The match's outcome as the rules see it now (matchOutcome over an owner read; server time ≈ local time here). */
  async outcome(mid: string, limits: Limits): Promise<Outcome> {
    const m = await this.match(mid);
    return matchOutcome(m.meta, m.result ?? null, Date.now(), limits);
  }
}

// ── Players ───────────────────────────────────────────────────────────────────

/** One player: a browser context (its own storage, so its own guest) and the page now open in it. */
export interface Player {
  readonly name: string;
  readonly ctx: E2EContext;
  page: Page;
  console: ConsoleCapture;
  /** Every page's capture, the first included (a player may open the app again). */
  readonly captures: ConsoleCapture[];
  uid: string;
  guest: string;
}

/** Opens the player's app again in a new page of the same context (same storage, so the same guest). */
export async function reopen(player: Player): Promise<Page> {
  const next = await player.ctx.newPage(`${player.name}#${player.captures.length + 1}`);
  player.page = next.page;
  player.console = next.console;
  player.captures.push(next.console);
  return next.page;
}

/**
 * Two players, each in its own context, made one after the other (the shared emulator
 * dislikes bursts). Saves failure artefacts of every open page when `play` throws;
 * always closes both contexts.
 */
export async function withPlayers(
  browser: Browser,
  suite: string,
  names: [string, string],
  play: (one: Player, two: Player) => Promise<void>,
): Promise<void> {
  const players: Player[] = [];
  try {
    for (const name of names) {
      const ctx = await newE2EContext(browser, { determinism: { seed: `${suite}-${name}` }, clock: false });
      const opened = await ctx.newPage(name);
      players.push({ name, ctx, page: opened.page, console: opened.console, captures: [opened.console], uid: '', guest: '' });
    }
    await play(players[0], players[1]);
  } catch (error) {
    for (const p of players) {
      await saveFailureArtifacts(p.page.isClosed() ? null : p.page, `${suite}-${p.name}`, { console: p.captures, error });
    }
    throw error;
  } finally {
    for (const p of players) await p.ctx.close();
  }
}

// ── The page ──────────────────────────────────────────────────────────────────

/** Text of the first match, '' when there is none (never waits). */
export async function text(page: Page, selector: string): Promise<string> {
  const handle = await page.$(selector);
  return ((await handle?.textContent()) ?? '').trim();
}

/**
 * Clicks like a person: pointer moved off first (hovered buttons shift by 2 px), then on a
 * visible point. The game screen redraws its whole tree on updates, so a button can be
 * replaced while clickVisible measures it: that is retried, since nothing was clicked yet.
 */
export async function press(page: Page, selector: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    await page.mouse.move(0, 0);
    try {
      await clickVisible(page.locator(selector));
      return;
    } catch (error) {
      if (attempt >= 5 || !/not attached to the DOM/.test(String(error))) throw error;
      await sleep(200);
    }
  }
}

export const hash = (page: Page) => page.evaluate(() => location.hash);

export async function matchRoute(page: Page): Promise<string | null> {
  return MATCH_HASH.exec(await hash(page))?.[1] ?? null;
}

/** The lobby's matchmaking view (idle, joining, searching, paired, error, active); null off the lobby. */
export async function lobbyPhase(page: Page): Promise<string | null> {
  const area = await page.$('#lobby-matchmaking');
  return area ? area.getAttribute('data-phase') : null;
}

/**
 * Brings a part of the lobby on screen as a player does: in a narrow window what isn't Play is behind
 * the People tab, and parts that share one place have a switch (src/screens/lobby/layout.ts). Presses
 * nothing when the part is there already. `go` presses as the player does (default: a click). Only a
 * narrow lobby has friends: elsewhere they are in the chat dock (openDock).
 */
export async function openLobbyPart(page: Page, part: 'play' | 'chat' | 'friends' | 'players', go: (selector: string) => Promise<void> = (selector) => press(page, selector)): Promise<void> {
  const shown = (selector: string) => page.locator(selector).isVisible();
  // A window that has just got another size: the lobby follows with the next frame.
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  for (const tab of part === 'play' ? ['play'] : ['people', part]) {
    if (await shown(`#lobby-section-${part}`)) return;
    if (await shown(`#lobby-tab-${tab}`)) await go(`#lobby-tab-${tab}`);
  }
}

/**
 * Opens the list of the chat dock (src/ui/ChatDock.ts), the bar at the foot of every online page but on a
 * phone. Outside a narrow lobby, which has People, the friends, their requests and the chats are there.
 * `go` presses as the player does (default: a click).
 */
export async function openDock(page: Page, go: (selector: string) => Promise<void> = (selector) => press(page, selector)): Promise<void> {
  await page.waitForSelector('#btn-chat-dock', { state: 'visible', timeout: 15_000 });
  if (!(await page.locator('#chat-dock-list').isVisible())) await go('#btn-chat-dock');
  await page.waitForSelector('#chat-dock-list', { state: 'visible', timeout: 15_000 });
}

/** The parts of the dock's window with the chat with `uid` (its thread is DmThread.ts's, with these ids). */
export const dockWindow = (uid: string) => ({
  window: `#chat-dock-${uid}-window`,
  input: `#chat-dock-${uid}-input`,
  lines: `#chat-dock-${uid}-log .chatlog-text`,
  note: `#chat-dock-${uid}-note`,
  close: `#btn-chat-dock-${uid}-close`,
});

/** The friends' rows of a list ('#chat-dock-friends', '#lobby-friends-list', '#friends-list'): name, what they do, the unread mark. */
export const friendRows = (page: Page, list: string): Promise<string[]> => page.$$eval(`${list} .friends-row`, (found) => found.map((row) =>
  ['.friends-name', '.friends-activity', '.friends-unread']
    .map((part) => row.querySelector<HTMLElement>(part))
    .filter((node): node is HTMLElement => node !== null && !node.hidden)
    .map((node) => node.textContent).join(' '))).catch(() => [] as string[]);

/**
 * From the lobby to the account page of a player who has an account: the name in the bar, then Account
 * on the profile. (A guest, and an account that still lacks something, has a box for it on Play too.)
 */
export async function openOwnAccount(page: Page, go: (selector: string) => Promise<void> = (selector) => press(page, selector)): Promise<void> {
  await go('#btn-lobby-me');
  await page.waitForSelector('#btn-pf-account');
  await go('#btn-pf-account');
}

/** A module of the page itself, imported by the URL the app uses (so the same instance). */
export function pageModule<T>(page: Page, base: string, path: string, expression: string): Promise<T> {
  // A string, not a function: vitest rewrites import() inside functions of this file.
  return page.evaluate(`import(${JSON.stringify(`${base}${path}`)}).then((m) => ${expression})`) as Promise<T>;
}

/**
 * The words about the player's time (src/ui/match/TimeNotice.ts) where they stand on the page of a match, as if they had
 * to be read now: in a match that takes a while. When they come, and what they say: test/ui/time-notice.test.ts.
 */
export const stageTimeNotice = (page: Page, base: string, words: string): Promise<void> => pageModule(page, base, 'src/ui/match/TimeNotice.ts', `(() => {
  const item = m.mountTimeNotice({ session: { state: () => null, viewerUid: '', serverNow: () => 0, phase: 'ended' } });
  item.dispose(); // it says what it is given here, and stays
  item.el.id = 'staged-time-notice';
  const box = item.el.querySelector('.match-time-notice');
  box.hidden = false;
  box.textContent = ${JSON.stringify(words)};
  document.querySelector('.match-chrome-top').append(item.el);
})()`);

/** The limits the page's build runs on (src/net/limits.ts). */
export const pageLimits = (page: Page, base: string) => pageModule<Limits>(page, base, 'src/net/limits.ts', 'm.onlineLimits()');

/** Opens #/lobby and waits until the lobby is connected; records the guest's uid and name. */
export async function openLobby(player: Player, url: string): Promise<void> {
  const page = player.page;
  await page.goto(`${url}#/lobby`);
  await until(`${player.name} connected`, () => text(page, '#lobby-connection'), (t) => t === 'Connected', 30_000);
  const uid = await page.evaluate((key) => {
    const raw = localStorage.getItem(key);
    return raw ? ((JSON.parse(raw) as { uid?: string }).uid ?? '') : '';
  }, AUTH_USER_KEY);
  const guest = (await text(page, '#lobby-you')).replace(/^You are /, '');
  expect(uid, `${player.name} uid`).toMatch(UID_RE);
  expect(guest, `${player.name} name`).toMatch(GUEST_NAME_RE);
  player.uid = uid;
  player.guest = guest;
}

/**
 * Both players open the lobby (one after the other) and press Play Online: `first`
 * queues first, so its entry is older and it creates the match (meta.a). Returns the
 * mid once both are on its match route.
 */
export async function meetInLobby(first: Player, second: Player, url: string): Promise<string> {
  await openLobby(first, url);
  await openLobby(second, url);
  await press(first.page, '#btn-lobby-play');
  await until(`${first.name} searching`, () => lobbyPhase(first.page), (p) => p === 'searching');
  await press(second.page, '#btn-lobby-play');
  const mid = (await until(`${first.name} on the match route`, () => matchRoute(first.page), (m) => m !== null, 30_000))!;
  expect(await until(`${second.name} on the match route`, () => matchRoute(second.page), (m) => m !== null, 30_000)).toBe(mid);
  return mid;
}

/** OnlineMatchScreen's data attributes (session, seq, turn, phase); {} off the match route. */
export type MatchView = { session?: string; seq?: string; turn?: string; phase?: string };
export const matchView = (page: Page): Promise<MatchView> =>
  page.evaluate(() => ({ ...document.getElementById('online-match')?.dataset }));
export const views = (x: Page, y: Page) => async (): Promise<[MatchView, MatchView]> => [await matchView(x), await matchView(y)];

/**
 * Waits until the match rests: no move for 1.5 s, so no page is about to make one by itself
 * (auto-pass answers after 0.8 s). Before a concede: that is a move for the next place in the log
 * too, and of two made in the same instant the rules take one and refuse the other. The game copes
 * with it, but its console names a refused write.
 */
export async function atRest(page: Page): Promise<void> {
  let seq: string | undefined;
  let since = Date.now();
  await until('a pause in the match', async () => {
    const now = (await matchView(page)).seq;
    if (now !== seq) [seq, since] = [now, Date.now()];
    return Date.now() - since;
  }, (ms) => ms >= 1_500, 30_000);
}

/**
 * Both players at the Ancient picker, then both picks pressed at once: the picks have
 * ancientMs from the later reveal (6 s in E2E_LIMITS), after which a player who picked
 * voids the match (noancient), so neither waits for the other.
 */
export async function pickAncients(one: Player, two: Player, picks: [string, string]): Promise<void> {
  for (const p of [one, two]) {
    await until(`${p.name} at the Ancient picker`, () => matchView(p.page), (m) => m.session === 'picking', 30_000);
    await p.page.waitForSelector('.ancient-select-card');
  }
  await Promise.all([
    press(one.page, `.ancient-select-card[data-id="${picks[0]}"]`),
    press(two.page, `.ancient-select-card[data-id="${picks[1]}"]`),
  ]);
}

export interface StartedMatch {
  readonly mid: string;
  /** The player to act at the start state (head.toAct of the start marker), and the other one. */
  readonly first: Player;
  readonly second: Player;
  /** How the handshake went against the setup windows (setupTimings). */
  readonly setup: string;
}

/**
 * The handshake's server times against the setup windows, in words: the commits after the
 * pairing (noShowMs), the reveals after the later commit (revealMs), the picks after the
 * later reveal (ancientMs), each with the time to spare. The lobby shows "Opponent found"
 * for 1.5 s before the match opens, so the commits come 1.5 s after the pairing at the
 * earliest; E2E_LIMITS give each window 6 s (TEST_LIMITS: 2 s).
 */
export async function setupTimings(ns: Namespace, mid: string, limits: Limits): Promise<string> {
  const m = await ns.match(mid);
  const ats = (rows: Record<string, { at: number }> | undefined) => Object.values(rows ?? {}).map((row) => row.at);
  const commits = ats(m.setup?.c);
  const reveals = ats(m.setup?.r);
  const picks = ats(m.setup?.anc);
  const step = (what: string, at: number[], from: number, since: string, name: string, windowMs: number) => {
    const d = at.map((x) => x - from).sort((x, y) => x - y);
    return `${what} ${d.map((x) => (x < 0 ? `${x}` : `+${x}`)).join(' ')} ms after ${since} `
      + `(${name} ${windowMs}: ${windowMs - Math.max(...d)} ms to spare)`;
  };
  return [
    step('commits', commits, m.meta.at, 'the pairing', 'noShowMs', limits.noShowMs),
    step('reveals', reveals, Math.max(...commits), 'the later commit', 'revealMs', limits.revealMs),
    step('picks', picks, Math.max(...reveals), 'the later reveal', 'ancientMs', limits.ancientMs),
  ].join('; ');
}

/**
 * Lobby → Play Online (one queues first) → both pick at once → both sessions playing.
 * Checks that the page runs on `limits` (the build and the loaded rules must agree).
 */
export async function startMatch(
  ns: Namespace,
  one: Player,
  two: Player,
  url: string,
  limits: Limits,
  picks: [string, string] = ['nest_of_swarm', 'misty_isle'],
): Promise<StartedMatch> {
  const mid = await meetInLobby(one, two, url);
  expect(await pageLimits(one.page, new URL(url).pathname), 'the build runs on the suite\'s limits').toEqual(limits);
  await pickAncients(one, two, picks);
  const [x, y] = await until('both playing', views(one.page, two.page),
    ([p, q]) => p.session === 'playing' && q.session === 'playing' && !!p.turn && p.turn === q.turn, 30_000);
  expect([one.uid, two.uid]).toContain(x.turn);
  expect(y.turn).toBe(x.turn);
  const [first, second] = x.turn === one.uid ? [one, two] : [two, one];
  return { mid, first, second, setup: await setupTimings(ns, mid, limits) };
}

/** The game-over overlay's title ('' while there is none). */
export const winTitle = (page: Page) => text(page, '#win-overlay .dialog-title');
export const noContestShown = (page: Page) => page.evaluate(() => document.getElementById('no-contest-overlay') !== null);
export const awayShown = (page: Page) =>
  page.evaluate(() => document.getElementById('match-opponent-away')?.hidden === false);

/** Return to Lobby from the game-over (or no-contest) overlay, then the lobby, connected and idle. */
export async function backToLobby(player: Player): Promise<void> {
  await press(player.page, '#btn-back-lobby');
  await until(`${player.name} back in the lobby`, () => text(player.page, '#lobby-connection'), (t) => t === 'Connected');
  await until(`${player.name} lobby idle`, () => lobbyPhase(player.page), (p) => p === 'idle');
}

// ── Console ───────────────────────────────────────────────────────────────────

/** The SDK's warning for a write the rules refused: "FIREBASE WARNING: <op> at <path> failed: permission_denied". */
const REFUSED_WRITE = /FIREBASE WARNING: \S+ at \S+ failed: permission_denied/;

/** CONTRACT.md §9: a client that disputes logs its finding with console.warn('[scape] no contest', …). */
export const NO_CONTEST_WARNING: AllowRule = {
  id: 'scape-no-contest',
  why: 'the honest client found a forged move and logs its no-contest finding (CONTRACT.md §9)',
  kind: 'console',
  type: 'warning',
  text: /^\[scape\] no contest\b/,
};

/**
 * No console problems at all (`extra` allows a suite's expected ones); in particular, not
 * one write the rules refused, whatever the allowances say.
 */
export function assertConsole(captures: ConsoleCapture[], extra: AllowRule[] = []): void {
  const refused = captures.flatMap((c) => c.entries).filter((e) => REFUSED_WRITE.test(e.text)).map(formatEntry);
  expect(refused, 'writes the rules refused').toEqual([]);
  assertNoUnexpectedConsole(captures, [...KNOWN_PREEXISTING, ...extra]);
}
