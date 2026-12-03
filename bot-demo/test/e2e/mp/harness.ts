// Shared plumbing of the two-browser online suites (Phase 0, `e2e`). Not a test file.
//
// Every suite runs the real app (Vite dev server in emulator mode), real Chrome
// contexts (one per player) and the real rules, loaded into this suite's own RTDB
// namespace with owner access and replaced by open rules again afterwards. The
// browser build and the rules must use the same limits: the production suites run
// a default build on database.rules.json; the short-limits suites run a build with
// VITE_FB_LIMITS=test (src/net/limits.ts) on rules generated from TEST_LIMITS.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Browser, Page } from 'playwright-core';
import { expect } from 'vitest';
import { buildRulesText } from '../../../tools/rules/lib/rules.mjs';
import {
  GUEST_NAME_RE, LIMITS, TEST_LIMITS, UID_RE, matchOutcome,
  type Limits, type MatchNode, type Outcome,
} from '../../../src/net/contract.ts';
import { saveFailureArtifacts } from '../lib/artifacts.ts';
import { newE2EContext, type E2EContext } from '../lib/browser.ts';
import {
  KNOWN_PREEXISTING, assertNoUnexpectedConsole, formatEntry, ruleMatches,
  type AllowRule, type ConsoleCapture, type ConsoleEntry,
} from '../lib/console.ts';
import { clickVisible } from '../lib/input.ts';

export const DB_HOST = process.env.FIREBASE_DATABASE_EMULATOR_HOST ?? '127.0.0.1:9000';
/** Where the Auth SDK keeps the signed-in user (firebase.ts uses the emulator's demo-key). */
export const AUTH_USER_KEY = 'firebase:authUser:demo-key:[DEFAULT]';
const MATCH_HASH = /^#\/match\/([-0-9A-Za-z_]{20})$/;
const PRODUCTION_RULES_FILE = fileURLToPath(new URL('../../../../database.rules.json', import.meta.url));
/** What a namespace holds before a suite loads its rules (the shared emulator has no rules file). */
const OPEN_RULES = JSON.stringify({
  rules: { '.read': true, '.write': true, presence: { '.indexOn': ['on'] }, mm: { q: { '.indexOn': ['at'] } } },
});

/** Which build and rules a suite needs: production LIMITS, or TEST_LIMITS (VITE_FB_LIMITS=test). */
export type LimitsKind = 'production' | 'test';

export const limitsOf = (kind: LimitsKind): Limits => (kind === 'test' ? TEST_LIMITS : LIMITS);

/**
 * True when this run serves the build the suite was written for: the suite's
 * project, emulator mode, and VITE_FB_LIMITS=test exactly for the short-limits suites.
 */
export function suiteEnabled(project: string, kind: LimitsKind): boolean {
  const env = process.env;
  return env.VITE_FB_PROJECT_ID === project && env.E2E_VITE_MODE === 'emulator'
    && (env.VITE_FB_LIMITS === 'test') === (kind === 'test');
}

/** The rules text for these limits: the committed production file, or generated from TEST_LIMITS. */
export function rulesText(kind: LimitsKind): string {
  return kind === 'test' ? buildRulesText({ limits: TEST_LIMITS }) : readFileSync(PRODUCTION_RULES_FILE, 'utf8');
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

  /** The match log as [by, t], in seq order. */
  async moves(mid: string): Promise<Array<[string, string]>> {
    const log = (await this.rest<Record<string, { by: string; t: string }> | null>(`matches/${mid}/actions`)) ?? {};
    return Object.keys(log).sort().map((key): [string, string] => [log[key].by, log[key].t]);
  }

  /** The match's outcome as the rules see it now (matchOutcome over an owner read; server time ≈ local time here). */
  async outcome(mid: string, limits: Limits): Promise<Outcome> {
    const m = await this.match(mid);
    return matchOutcome(m.meta, m.result ?? null, m.presence ?? null, Date.now(), limits);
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

/** A module of the page itself, imported by the URL the app uses (so the same instance). */
export function pageModule<T>(page: Page, base: string, path: string, expression: string): Promise<T> {
  // A string, not a function: vitest rewrites import() inside functions of this file.
  return page.evaluate(`import(${JSON.stringify(`${base}${path}`)}).then((m) => ${expression})`) as Promise<T>;
}

/** The limits the page's build runs on (src/net/limits.ts). */
export const pageLimits = (page: Page, base: string) => pageModule<Limits>(page, base, 'src/net/limits.ts', 'm.onlineLimits()');

/** Opens #/lobby (or `hashPath`) and waits until the lobby is connected; records the guest's uid and name. */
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
 * Both players at the Ancient picker, then both picks pressed at once. TEST_LIMITS give
 * the picks 2 s from the later reveal (ancientMs), after which a player who picked voids
 * the match (noancient), so neither waits for the other.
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
  /** Each player's console entry count once both were playing (for assertConsole). */
  readonly started: number[];
  /** How the handshake went against the setup windows (setupTimings). */
  readonly setup: string;
}

/**
 * The handshake's server times against the setup windows, in words: the commits after the
 * pairing (noShowMs), the picks after the later reveal (ancientMs). Under TEST_LIMITS both
 * windows are 2 s, and the lobby shows "Opponent found" for 1.5 s before the match opens.
 */
export async function setupTimings(ns: Namespace, mid: string, limits: Limits): Promise<string> {
  const m = await ns.match(mid);
  const after = (at: number[], from: number) => at.map((x) => x - from).sort((x, y) => x - y).map((d) => `+${d}`).join(' ');
  const commits = Object.values(m.setup?.c ?? {}).map((c) => c.at);
  const reveals = Object.values(m.setup?.r ?? {}).map((r) => r.at);
  const picks = Object.values(m.setup?.anc ?? {}).map((p) => p.at);
  return `commits ${after(commits, m.meta.at)} ms after the pairing (noShowMs ${limits.noShowMs}); `
    + `picks ${after(picks, Math.max(...reveals))} ms after the later reveal (ancientMs ${limits.ancientMs})`;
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
  const started = entryCounts([one.console, two.console]);
  return { mid, first, second, started, setup: await setupTimings(ns, mid, limits) };
}

/** The game-over overlay's title ('' while there is none). */
export const winTitle = (page: Page) => text(page, '#win-overlay .modal-title');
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

/**
 * Known, bounded and reported to match-core: when the server delivers the second Ancient pick
 * (setup) before the start marker merged into it (head), the first picker's session writes the
 * marker too; the rules refuse that write and the SDK warns. Only the first picker can lose
 * that race, so at most once per match, and only before the start state.
 * TODO(match-core start-marker fix): remove
 */
export const START_MARKER_RACE: AllowRule = {
  id: 'match-core-start-marker-race',
  why: 'the first picker writes a start marker the second picker already merged; refused (benign)',
  kind: 'console',
  type: 'warning',
  text: /FIREBASE WARNING: update at \/ failed: permission_denied/,
};

/** CONTRACT.md §9: a client that disputes logs its finding with console.warn('[scape] no contest', …). */
export const NO_CONTEST_WARNING: AllowRule = {
  id: 'scape-no-contest',
  why: 'the honest client found a forged move and logs its no-contest finding (CONTRACT.md §9)',
  kind: 'console',
  type: 'warning',
  text: /^\[scape\] no contest\b/,
};

/**
 * No console problems except the start marker race, at most once per match (TODO(match-core
 * start-marker fix): remove that allowance). With `started` (each capture's entry count once
 * the match had its start state), the race is not allowed after it either. `extra` allows
 * more, per suite.
 */
export function assertConsole(captures: ConsoleCapture[], started?: number[], extra: AllowRule[] = []): void {
  const raced = captures.flatMap((c, i) => c.entries
    .map((e: ConsoleEntry, at: number) => ({ e, late: started !== undefined && at >= (started[i] ?? 0) }))
    .filter(({ e }) => ruleMatches(START_MARKER_RACE, e)));
  expect(raced.filter(({ late }) => late).map(({ e }) => formatEntry(e)), 'refused writes after the start').toEqual([]);
  expect(raced.length, 'the start marker race, at most once per match').toBeLessThanOrEqual(1);
  assertNoUnexpectedConsole(captures, [...KNOWN_PREEXISTING, START_MARKER_RACE, ...extra]);
}

/** Each capture's entry count now (for assertConsole's `started`). */
export const entryCounts = (captures: ConsoleCapture[]) => captures.map((c) => c.entries.length);
