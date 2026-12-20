import { initializeTestEnvironment, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser, Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type { GameAction } from '../../../src/game/actions/types.ts';
import { encodeAction } from '../../../src/game/actions/parse.ts';
import { getPlayerState } from '../../../src/game/engine.ts';
import { stateDigest, toActOf } from '../../../src/match/online/moves.ts';
import {
  achievementsPath, actionKey, cupRowPath, cupTopPath, moveUpdate, utcDay,
  type AchievementRows, type ActionEntry, type MatchHead, type MatchNode, type MatchResult, type MoveWrite, type RankedMeta, type RatingRow,
} from '../../../src/net/contract.ts';
import { E2E_LIMITS } from '../../../src/net/limits.ts';
import { seatOf } from '../../lib/log.ts';
import { deleteUsers, verifyByMail } from '../../net/account-emulator.ts';
import { resultsDir } from '../lib/artifacts.ts';
import { launchChrome } from '../lib/browser.ts';
import { HOUR, cupFrom } from '../lib/cups.ts';
import {
  DB_HOST, NO_CONTEST_WARNING, Namespace, assertConsole, atRest, lobbyPhase, matchRoute, matchView, noContestShown, openLobby,
  pageLimits, pickAncients, press, projectFromEnv, reopen, suiteEnabled, text, until, views, winTitle, withPlayers,
  type Player,
} from '../mp/harness.ts';
import { rebuild } from '../mp/replay.ts';

/**
 * Ranked results in two real browsers, with accounts made in the app, the rules generated from
 * E2E_LIMITS and a build with VITE_FB_LIMITS=e2e (a 6 s dispute window, a 15 s turn window):
 * PLAN §7.4 E2, E3 up to the dispute, and E5 (CONTRACT.md §6.12).
 *
 * - E2: two verified accounts press Play Ranked, are paired, and each match screen shows the
 *   player's own stakes; one concedes. The winner's page sends its ok with the whole apply in one
 *   update (the conceder has nothing left to send): both ratings, both histories, both board rows
 *   and both wallets (10 SP, and 30 more for the first win of the day) change once, and the lobby
 *   shows the new rating. What the game unlocks for each of them is in the database, with the match
 *   that proves it, and the winner's screen says so over the result.
 * - E3: a ranked cheat. The cheater's tab is muted (it stays connected, so its presence stays on,
 *   but nothing it writes arrives) and a forged move goes in with its credentials, through
 *   @firebase/rules-unit-testing on the same rules. The honest page finds it and disputes at once: in one update its dispute, its record,
 *   both dispute counters and the pair marker; no contest, and no rating moves.
 * - E5: a sore loser. The player to act is muted after the picks, so it never moves and never
 *   sends its ok. The other page times out each of its steps and wins by afk; its result
 *   reads "confirming" until claim.at + disputeWindowMs, then that page applies it. The loser
 *   comes back to its result and the rating it lost.
 * - A ranked win while the Saturday Cup is on: the winner's page hands it in, and its result says how
 *   many points that made; the badges they earn; the table on both sides; a conceded game brings the
 *   loser nothing. Once the cup is over, its winner has the crown on both pages, and "Champion".
 *
 * Every page also runs the pending-lock resolver with the call main.ts is to make at the first
 * online start (resolvePending(client, {uid, serverNow, limits: onlineLimits()})): it stays out
 * of the way of an open match screen and ends idle. Neither page has a write refused.
 *
 * It clears the database namespace of its project, demo-scape-ranked-result-e2e unless
 * E2E_RANKED_RESULT_PROJECT names another one, and deletes the Auth users it made, by uid. From
 * bot-demo/:
 *   VITE_FB_PROJECT_ID=demo-scape-ranked-result-e2e VITE_FB_LIMITS=e2e E2E_VITE_MODE=emulator E2E_PORT=5660 \
 *     nice -n 19 npx vitest run --config test/e2e/lib/vitest.e2e.config.ts test/e2e/ranked-result
 */

const PROJECT = projectFromEnv('E2E_RANKED_RESULT_PROJECT', 'demo-scape-ranked-result-e2e');
const L = E2E_LIMITS;
const PASSWORD = 'not-a-real-password';
const SERVER_TIMESTAMP = { '.sv': 'timestamp' };
const tool = (file: string) => JSON.parse(readFileSync(new URL(`../../../tools/config/${file}`, import.meta.url), 'utf8'));
/** CONTRACT.md §6.12's worked example: the player who queues first is Alice, the other Bob. */
const FIRST_ROW: RatingRow = { r: 1250, g: 14, w: 9, l: 5, st: 2, bs: 4, best: 1262, dd: 0, dn: 0, at: 1 };
const SECOND_ROW: RatingRow = { r: 1180, g: 30, w: 14, l: 16, st: -1, bs: 3, best: 1240, dd: 0, dn: 0, at: 1 };

type Kinded = { kind: string; [key: string]: unknown };

describe.skipIf(!suiteEnabled(PROJECT, 'e2e'))(`ranked results in two browsers (${PROJECT}, E2E_LIMITS rules)`, () => {
  const url = inject('e2eBaseURL');
  const base = new URL(url).pathname;
  const ns = new Namespace(PROJECT);
  const uids = new Set<string>();
  const run = `${Date.now() % 100_000_000}`;
  let made = 0;
  let browser: Browser;
  let rules: RulesTestEnvironment | undefined;

  beforeAll(async () => {
    await ns.prepare('e2e');
    await ns.rest('', 'PATCH', JSON.stringify({ ...tool('seed.json'), config: tool('config.test.json') }));
    const [host, port] = DB_HOST.split(':');
    // The loaded rules, through the testing library: its contexts write as a given uid.
    rules = await initializeTestEnvironment({ projectId: ns.name, database: { host, port: Number(port) } });
    browser = await launchChrome();
  });
  afterAll(async () => {
    await browser?.close();
    await rules?.cleanup();
    await ns.restore();
    await deleteUsers(uids);
  });

  // ── The page ──────────────────────────────────────────────────────────────

  /** '' while the page loads. */
  const read = (page: Page, selector: string) => text(page, selector).catch(() => '');
  const panel = (page: Page, button: string) =>
    until(`the button "${button}"`, () => read(page, '#btn-lobby-ranked'), (now) => now === button, 20_000);

  /**
   * Runs `body` in the page as the body of an async function, with the app's own modules (the
   * same instances: imported by the URLs the app uses) and its Firebase client as `client`.
   * A string, not a function: vitest rewrites import() inside the functions of this file.
   */
  function inPage<T>(page: Page, body: string): Promise<T> {
    const mod = (path: string) => JSON.stringify(`${base}${path}`);
    return page.evaluate(`(async () => {
      const ranked = await import(${mod('src/match/online/ranked.ts')});
      const resolver = await import(${mod('src/match/online/resolver.ts')});
      const sessions = await import(${mod('src/match/online/openSessions.ts')});
      const limits = await import(${mod('src/net/limits.ts')});
      const time = await import(${mod('src/net/serverTime.ts')});
      const client = await (await import(${mod('src/net/firebase.ts')})).getFirebase();
      ${body}
    })()`) as Promise<T>;
  }

  /**
   * Starts the pending-lock resolver as main.ts is to start it in openOnlineSession() (the page's
   * one, at the first online start) and records its states.
   */
  const startResolver = (page: Page) => inPage<Kinded>(page, `
    const me = client.auth.currentUser;
    const pending = resolver.resolvePending(client, { uid: me.uid, serverNow: time.serverNow, limits: limits.onlineLimits() });
    window.__pending = { resolver: pending, states: [pending.state] };
    pending.subscribe((state) => window.__pending.states.push(state));
    return pending.state;`);
  const resolverStates = (page: Page) =>
    page.evaluate(() => (window as unknown as { __pending: { states: Kinded[] } }).__pending.states);
  const resolverIdle = (player: Player) => until(`${player.name}'s resolver idle`, () => resolverStates(player.page),
    (states) => states.at(-1)?.kind === 'idle', 15_000);

  /** The result state of the match screen's session (OnlineMatchSession.rankedResult); null without one. */
  const rankedNow = (page: Page, mid: string) =>
    inPage<Kinded | null>(page, `return sessions.screenSessionOf(client, ${JSON.stringify(mid)})?.rankedResult ?? null;`);
  /** Records every value of it from now on (onRankedResult). */
  const watchResult = (page: Page, mid: string) => inPage<boolean>(page, `
    const s = sessions.screenSessionOf(client, ${JSON.stringify(mid)});
    if (!s) return false;
    window.__ranked = [];
    s.onRankedResult((r) => window.__ranked.push(r));
    return true;`);
  const seenResults = (page: Page) => page.evaluate(() => (window as unknown as { __ranked: Kinded[] }).__ranked);
  const activity = (page: Page, mid: string) =>
    inPage<{ last: string | null }>(page, `return ranked.rankedActivity(client, ${JSON.stringify(mid)});`);

  /** The stakes line, or null when it is hidden or not there. */
  const stakes = (page: Page) => page.evaluate(() => {
    const line = document.getElementById('match-stakes');
    return line && !line.hidden ? line.textContent : null;
  });

  /**
   * The database connection of each page goes through the test, so that a player can be muted:
   * from then on the frames that write (set, update, the onDisconnect ones) are dropped on the
   * way to the server, and everything else passes. The page stays connected (its presence stays
   * on) and keeps reading, but nothing it writes arrives: a modified client that sends nothing.
   * (Freezing the tab is not enough: a frozen page still handles its socket's messages.)
   */
  const muted = new Set<Player>();
  const WRITES = new Set(['p', 'm', 'o', 'om', 'oc', 'on']);
  const writes = (message: string | Buffer) => {
    if (typeof message !== 'string') return false;
    try {
      const frame = JSON.parse(message) as { t?: string; d?: { a?: string } } | number;
      return typeof frame === 'object' && frame !== null && frame.t === 'd' && WRITES.has(frame.d?.a ?? '');
    } catch {
      return false;
    }
  };
  const routeDatabase = (player: Player) => player.page.routeWebSocket((address) => address.host === DB_HOST, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => {
      if (!(muted.has(player) && writes(message))) server.send(message);
    });
  });

  /** Settings, Concede, and yes to the game's question (the turn popup closed first: it covers the board). */
  async function concede(page: Page): Promise<void> {
    await atRest(page);
    if (await page.$('#btn-turn-popup-okay')) await press(page, '#btn-turn-popup-okay').catch(() => {});
    await page.waitForSelector('#turn-popup-overlay', { state: 'detached', timeout: 10_000 });
    await press(page, '#btn-settings');
    await press(page, '#btn-settings-concede');
    await press(page, '#btn-question-confirm');
  }

  // ── Players and the match ─────────────────────────────────────────────────

  /** A guest opens the lobby, makes an account in the app, verifies it, and comes back; then its resolver starts. */
  async function enter(player: Player, username: string): Promise<void> {
    const { page } = player;
    await routeDatabase(player);
    await openLobby(player, url);
    uids.add(player.uid);
    made += 1;
    const email = `ranked-result-${run}-${made}@test.invalid`;
    const view = () => page.evaluate(() => document.getElementById('account-screen')?.dataset.view ?? '').catch(() => '');
    const at = (wanted: string) => until(`the account page: ${wanted}`, view, (now) => now === wanted, 30_000);
    await press(page, '#btn-lobby-account');
    await at('create');
    for (const [id, value] of Object.entries({ username, email, password: PASSWORD })) await page.fill(`#account-${id}`, value);
    await until('the name to be free', () => read(page, '#account-username-hint'), (now) => now === `${username} is free.`);
    await press(page, '#btn-account-create-go');
    await at('verify');
    await verifyByMail(email);
    await press(page, '#btn-account-verified');
    await at('ready');
    await press(page, '#btn-account-back');
    await until('the lobby', () => read(page, '#lobby-you'), (now) => now === `You are ${username}`, 30_000);
    // 'idle' at once when the lobby has read rk/pend/{me} already.
    expect(['starting', 'idle']).toContain((await startResolver(page)).kind);
    await until(`${player.name}'s resolver`, () => resolverStates(page), (states) => states.at(-1)?.kind === 'idle');
  }

  /** The worked example's ratings; `one` will queue first. */
  async function seedRatings(one: Player, two: Player): Promise<void> {
    await ns.rest('', 'PATCH', JSON.stringify({ [`ratings/${one.uid}`]: FIRST_ROW, [`ratings/${two.uid}`]: SECOND_ROW }));
    await panel(one.page, 'Play Ranked');
    await panel(two.page, 'Play Ranked');
  }

  interface Ranked {
    readonly mid: string;
    readonly meta: RankedMeta;
    /** The player to act at the start (head.toAct of the start marker), and the other one. */
    readonly first: Player;
    readonly second: Player;
  }

  /**
   * Play Ranked, `one` first (so it pairs and is meta.a); at the Ancient picker each screen shows
   * its player's stakes; then the picks, and both sessions playing.
   */
  async function rankedMatch(one: Player, two: Player): Promise<Ranked> {
    await press(one.page, '#btn-lobby-ranked');
    await until(`${one.name} searching`, () => lobbyPhase(one.page), (phase) => phase === 'searching');
    await press(two.page, '#btn-lobby-ranked');
    const mid = (await until(`${one.name} in the match`, () => matchRoute(one.page), (m) => m !== null, 30_000))!;
    expect(await until(`${two.name} in the match`, () => matchRoute(two.page), (m) => m !== null, 30_000)).toBe(mid);
    expect(await pageLimits(one.page, base), 'the build runs on the suite\'s limits').toEqual(L);
    const meta = (await ns.rest<RankedMeta>(`matches/${mid}/meta`));
    expect(meta).toMatchObject({ a: one.uid, b: two.uid, mode: 'ranked', ra: 1250, rb: 1180, sa: 13, sb: 19, pl: false });

    for (const p of [one, two]) await until(`${p.name} at the Ancient picker`, () => matchView(p.page), (v) => v.session === 'picking', 30_000);
    expect(await until('the first player\'s stakes', () => stakes(one.page), (s) => s !== null)).toBe('Ranked · win +13 / lose −19');
    expect(await until('the second player\'s stakes', () => stakes(two.page), (s) => s !== null)).toBe('Ranked · win +19 / lose −13');

    await pickAncients(one, two, ['nest_of_swarm', 'misty_isle']);
    const [x] = await until('both playing', views(one.page, two.page),
      ([p, q]) => p.session === 'playing' && q.session === 'playing' && !!p.turn && p.turn === q.turn, 30_000);
    const [first, second] = x.turn === one.uid ? [one, two] : [two, one];
    return { mid, meta, first, second };
  }

  /** Writes a move as `uid`, as a modified client would: the entry and the head in one update. */
  async function writeAs(uid: string, move: MoveWrite, m: MatchNode): Promise<void> {
    const db = rules!.authenticatedContext(uid).database();
    await db.ref().update(moveUpdate(move, SERVER_TIMESTAMP, { meta: m.meta, head: m.head! }));
  }

  /** A notice with these words on the result's screen: it lies neither on the result nor on its dialog, and takes no clicks. */
  async function noticed({ name, page }: Player, words: string): Promise<void> {
    await until(`${name}'s notice`, () => read(page, '#achievement-notice'), (t) => t.includes(words));
    await page.screenshot({ path: join(resultsDir('ranked-result'), `notice-${name}.png`), animations: 'disabled' });
    const notice = await page.locator('.ach-notice-box').evaluate((box) => {
      const { left, top, right, bottom } = box.getBoundingClientRect();
      return {
        covers: ['#match-result', '#win-overlay .dialog'].filter((selector) => {
          const other = document.querySelector(selector)!.getBoundingClientRect();
          return left < other.right && other.left < right && top < other.bottom && other.top < bottom;
        }),
        takesClicks: box.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2)),
      };
    });
    expect(notice).toEqual({ covers: [], takesClicks: false });
  }

  /** What an account has in ach/{uid}, as the server has it. */
  const achievements = async ({ uid }: Player) => (await ns.rest<AchievementRows | null>(achievementsPath(uid))) ?? {};

  const lobbyCard = (page: Page) => page.$$eval('#lobby-ranked-card .ranked-card-top > *, #lobby-ranked-card .ranked-line:not([hidden])',
    (nodes) => nodes.map((node) => node.textContent ?? ''));

  // ── E2 ────────────────────────────────────────────────────────────────────

  it('E2: a ranked concede: the winner sends its ok with the apply; ratings, histories, board rows and SP change once', () =>
    withPlayers(browser, 'ranked-result-e2', ['alice', 'bob'], async (alice, bob) => {
      await enter(alice, 'Alice');
      await enter(bob, 'Bob');
      await seedRatings(alice, bob);
      const { mid } = await rankedMatch(alice, bob);

      // Bob concedes: Victory for Alice, Defeat for Bob.
      await concede(bob.page);
      await until('defeat for Bob', () => winTitle(bob.page), (t) => t.includes('DEFEAT'));
      await until('victory for Alice', () => winTitle(alice.page), (t) => t.includes('VICTORY'));
      await until('the apply', () => ns.rest(`matches/${mid}/result/applied`), (a) => a !== null, 15_000);
      const m = await ns.match(mid);
      expect(m.result?.claim).toMatchObject({ w: alice.uid, why: 'concede', by: bob.uid });
      // Alice's ok and the apply: one update, one server time.
      expect(m.result?.applied).toEqual({ w: alice.uid, da: 13, db: -13, by: alice.uid, at: m.result!.ok![alice.uid] });
      expect(Object.keys(m.result!.ok!)).toEqual([alice.uid]);
      expect(m.result?.dispute).toBeUndefined();
      const day = utcDay(m.result!.applied!.at);

      expect(await ns.rest(`ratings/${alice.uid}`)).toMatchObject({ r: 1263, g: 15, w: 10, l: 5, st: 3, bs: 4, best: 1263, dd: day, dn: 1, m: mid });
      expect(await ns.rest(`ratings/${bob.uid}`)).toMatchObject({ r: 1167, g: 31, w: 14, l: 17, st: -2, dd: day, dn: 1, m: mid });
      expect(await ns.rest(`history/${alice.uid}`)).toEqual({ [mid]: expect.objectContaining({ o: bob.uid, w: true, d: 13, r: 1263, why: 'concede' }) });
      expect(await ns.rest(`history/${bob.uid}`)).toEqual({ [mid]: expect.objectContaining({ o: alice.uid, w: false, d: -13, r: 1167, why: 'concede' }) });
      expect(await ns.rest(`lb/S1/${alice.uid}`)).toEqual({ r: 1263, n: 'Alice' });
      expect(await ns.rest(`lb/S1/${bob.uid}`)).toEqual({ r: 1167, n: 'Bob' });
      // 10 SP each, and 30 more for Alice's first win of the day.
      expect(await ns.rest(`wallet/${alice.uid}`)).toEqual({ sp: 40, fw: day, m: mid });
      expect(await ns.rest(`wallet/${bob.uid}`)).toMatchObject({ sp: 10, m: mid });
      expect(await ns.rest(`rk/pair/${alice.uid}/${bob.uid}`)).toEqual({ d: day, n: 1, m: mid });
      for (const p of [alice, bob]) expect(await ns.rest(`rk/pend/${p.uid}`)).toBeNull();

      // Each screen's result, from its own side; the stakes line has gone. The conceder never sent an apply.
      expect(await until('Alice\'s result', () => rankedNow(alice.page, mid), (r) => r?.kind === 'applied'))
        .toMatchObject({ kind: 'applied', w: alice.uid, why: 'concede', mine: 13, theirs: -13, placement: false });
      expect(await until('Bob\'s result', () => rankedNow(bob.page, mid), (r) => r?.kind === 'applied'))
        .toMatchObject({ kind: 'applied', w: alice.uid, why: 'concede', mine: -13, theirs: 13 });
      expect(await stakes(alice.page)).toBeNull();
      expect((await activity(bob.page, mid)).last).toBeNull();
      for (const p of [alice, bob]) {
        await until(`${p.name}'s lock cleared`, () => ns.rest(`active/${p.uid}`), (lock) => lock === null);
        const states = await resolverIdle(p);
        expect(states.map((s) => s.kind), `${p.name}'s resolver`).not.toContain('later');
      }

      // Achievements: what the seeded rows proved was there before the game; the game adds these. The
      // Ancient and the day are for the winner only.
      const before = ['first', 'win1', 'run3', 'settled'];
      const won = await until('Alice\'s achievements', () => achievements(alice), (rows) => 'win10' in rows && 'nest_of_swarm' in rows);
      expect(Object.keys(won).sort()).toEqual([...before, 'win10', 'nest_of_swarm', 'days'].sort());
      expect(won).toMatchObject({ nest_of_swarm: mid, days: { n: 1, d: day } });
      expect(Object.keys(await achievements(bob)).sort()).toEqual([...before, 'win10'].sort());
      await noticed(alice, 'Ten wins');

      // Back in the lobby, each card shows the new rating.
      for (const [p, rating, games] of [[alice, '1263', '15 games: 10 won, 5 lost'], [bob, '1167', '31 games: 14 won, 17 lost']] as const) {
        await press(p.page, '#btn-back-lobby');
        await until(`${p.name} back in the lobby`, () => read(p.page, '#lobby-connection'), (t) => t === 'Connected', 30_000);
        const card = await until(`${p.name}'s card`, () => lobbyCard(p.page), (lines) => lines[0] === rating, 20_000);
        expect(card[2]).toBe(games);
      }
      assertConsole([...alice.captures, ...bob.captures]);
    }));

  // ── E3, up to the dispute ─────────────────────────────────────────────────

  it('E3: a ranked cheat: the honest page disputes it at once, with its record, both counters and the pair marker; no contest', () =>
    withPlayers(browser, 'ranked-result-e3', ['carol', 'dave'], async (carol, dave) => {
      await enter(carol, 'Carol');
      await enter(dave, 'Dave');
      await seedRatings(carol, dave);
      const { mid, meta, first: cheater, second: honest } = await rankedMatch(carol, dave);

      // The cheater's own client goes quiet (it would find the forgery too); a modified client
      // writes a card from the honest player's hand, on the head as it is.
      muted.add(cheater);
      const forge = async (): Promise<MoveWrite> => {
        for (let attempt = 1; ; attempt++) {
          const m = await ns.match(mid);
          const { state } = await rebuild(mid, m, L);
          expect(toActOf(state)).toBe(cheater.uid);
          const action: GameAction = { t: 'playCard', cardId: getPlayerState(state, honest.uid).hand[0].id };
          const move: MoveWrite = {
            mid, seq: (m.head as MatchHead).seq + 1, by: cheater.uid, a: encodeAction(action), h: stateDigest(state), toAct: cheater.uid,
          };
          try {
            await writeAs(cheater.uid, move, m);
            return move;
          } catch (e) {
            // The honest page timed out a step first: forge on the new head.
            if (attempt >= 3) throw e;
          }
        }
      };
      const forged = await forge();
      expect(await ns.rest<ActionEntry>(`matches/${mid}/actions/${actionKey(forged.seq)}`), 'the rules took it')
        .toMatchObject({ by: seatOf(meta.a, cheater.uid), a: forged.a });

      await until('the honest player\'s dispute', () => ns.rest(`matches/${mid}/result/dispute/${honest.uid}`), (d) => d !== null, 15_000);
      const m = await ns.match(mid);
      expect(m.result?.dispute?.[honest.uid]).toMatchObject({ seq: forged.seq, why: 'illegal' });
      expect(m.result?.claim).toBeUndefined();
      expect(m.result?.applied).toBeUndefined();
      // In the same update: the record, both counters, the pair marker both ways, both pending locks.
      const record = await ns.rest<Record<string, unknown>>(`mod/disputes/${mid}_${honest.uid}`);
      expect(record).toMatchObject({ m: mid, u: honest.uid, k: 'ranked', why: 'illegal', seq: forged.seq, at: m.result!.dispute![honest.uid].at });
      for (const p of [cheater, honest]) expect(await ns.rest(`rk/dz/${p.uid}`)).toEqual({ n: 1, m: mid });
      expect(await ns.rest(`rk/pz/${cheater.uid}/${honest.uid}`)).toBe(mid);
      expect(await ns.rest(`rk/pz/${honest.uid}/${cheater.uid}`)).toBe(mid);
      for (const p of [carol, dave]) expect(await ns.rest(`rk/pend/${p.uid}`)).toBeNull();
      // Then, best effort, what the honest client saw.
      expect(await until('the diagnostics', () => ns.rest<Record<string, unknown> | null>(`mod/disputes/${mid}_${honest.uid}/x`), (x) => x !== null))
        .toMatchObject({ v: expect.any(Number) });
      // No rating moves.
      expect(await ns.rest(`ratings/${carol.uid}`)).toEqual(FIRST_ROW);
      expect(await ns.rest(`ratings/${dave.uid}`)).toEqual(SECOND_ROW);
      for (const p of [carol, dave]) expect(await ns.rest(`history/${p.uid}`)).toBeNull();

      await until('No contest on the honest screen', () => noContestShown(honest.page), Boolean, 15_000);
      expect(await honest.page.$('#win-overlay'), 'nobody is shown a win').toBeNull();
      expect(await rankedNow(honest.page, mid)).toMatchObject({ kind: 'review', by: [honest.uid], since: m.result!.dispute![honest.uid].at });
      await until('the honest player\'s lock cleared', () => ns.rest(`active/${honest.uid}`), (lock) => lock === null);
      // The cheater's lock stays: nothing its client writes arrives.
      expect(await ns.rest(`active/${cheater.uid}`)).toBe(mid);
      await resolverIdle(honest);
      assertConsole([...carol.captures, ...dave.captures], [NO_CONTEST_WARNING]);
    }));

  // ── E5 ────────────────────────────────────────────────────────────────────

  it('E5: a sore loser withholds its ok: the winner\'s result is "confirming" until the window ends; then the winner applies it', () =>
    withPlayers(browser, 'ranked-result-e5', ['erin', 'finn'], async (erin, finn) => {
      await enter(erin, 'Erin');
      await enter(finn, 'Finn');
      await seedRatings(erin, finn);
      const { mid, meta, first: loser, second: winner } = await rankedMatch(erin, finn);
      expect(await watchResult(winner.page, mid)).toBe(true);

      // The player to act goes quiet for good: it neither moves nor confirms. The winner's page times out
      // each of its steps once turnMs has passed, and all at once after the turn window; the third
      // counted one loses the match by afk: the winner's claim, which only the loser's ok or the
      // window makes final.
      muted.add(loser);
      const claim = (await until('the afk claim', () => ns.rest<MatchResult['claim'] | null>(`matches/${mid}/result/claim`),
        (c) => !!c, 60_000))!;
      expect(claim).toMatchObject({ w: winner.uid, why: 'afk', by: winner.uid });
      const confirming = { kind: 'confirming', w: winner.uid, why: 'afk', until: claim.at + L.disputeWindowMs };
      expect(await until('confirming on the winner\'s screen', () => seenResults(winner.page), (seen) => seen.some((r) => r.kind === 'confirming')))
        .toContainEqual(confirming);
      expect(await until('the winner\'s resolver waiting', () => resolverStates(winner.page), (states) => states.at(-1)?.kind !== 'playing'))
        .toContainEqual({ kind: 'waiting', mid, until: confirming.until });

      // The window ends with no ok: the winner applies.
      const applied = (await until('the apply', () => ns.rest<MatchResult['applied'] | null>(`matches/${mid}/result/applied`),
        (a) => !!a, 30_000))!;
      const stake = winner.uid === meta.a ? meta.sa : meta.sb;
      expect(applied).toMatchObject({ w: winner.uid, by: winner.uid });
      expect(winner.uid === meta.a ? [applied.da, applied.db] : [applied.db, applied.da]).toEqual([stake, -stake]);
      expect(applied.at - claim.at).toBeGreaterThanOrEqual(L.disputeWindowMs);
      expect((await ns.match(mid)).result?.ok).toBeUndefined();
      const seen = await until('applied on the winner\'s screen', () => seenResults(winner.page), (s) => s.at(-1)?.kind === 'applied');
      expect(seen.map((r) => r.kind)).toEqual(['open', 'confirming', 'counting', 'applied']);
      expect(seen.at(-1)).toMatchObject({ w: winner.uid, why: 'afk', mine: stake, theirs: -stake });
      for (const p of [winner, loser]) expect(await ns.rest(`rk/pend/${p.uid}`)).toBeNull();
      const day = utcDay(applied.at);
      expect(await ns.rest(`wallet/${winner.uid}`)).toEqual({ sp: 40, fw: day, m: mid });
      expect(await ns.rest(`history/${loser.uid}/${mid}`)).toMatchObject({ o: winner.uid, w: false, d: -stake, why: 'afk' });
      const states = await resolverIdle(winner);
      expect(states.map((s) => s.kind)).not.toContain('later');

      // The loser comes back (a new tab, its database connection no longer muted): the first lobby
      // start resumes its match, which shows the result.
      const quiet = loser.captures.length;
      await loser.page.close();
      const page = await reopen(loser);
      await page.goto(`${url}#/lobby`);
      await until('the loser back on its match', () => matchView(page), (v) => v.session === 'ended', 30_000);
      await until('defeat for the loser', () => winTitle(page), (t) => t.includes('DEFEAT'));
      expect(await until('the loser\'s result', () => rankedNow(page, mid), (r) => r?.kind === 'applied'))
        .toMatchObject({ kind: 'applied', w: winner.uid, mine: -stake, theirs: stake });
      await until('the loser\'s lock cleared', () => ns.rest(`active/${loser.uid}`), (lock) => lock === null);
      expect(await ns.match(mid).then((m) => m.result?.ok)).toBeUndefined();
      // The muted tab's own console is left out: its writes never got an answer.
      assertConsole([...winner.captures, ...loser.captures.slice(quiet)]);
    }));

  // ── The Saturday Cup ──────────────────────────────────────────────────────

  it('a ranked win in the Saturday Cup: its points in the result, the badges and the table; after the cup\'s end the crown', () =>
    withPlayers(browser, 'ranked-result-cup', ['gwen', 'hugo'], async (gwen, hugo) => {
      const { k, times } = cupFrom(Date.now() - HOUR);
      await ns.rest('config/cups', 'PUT', JSON.stringify({ [k]: times }));
      await enter(gwen, 'Gwen');
      await enter(hugo, 'Hugo');
      await seedRatings(gwen, hugo);
      // Gwen has won three games of it, and is one point behind.
      await ns.rest('', 'PATCH', JSON.stringify({
        [cupRowPath(k, gwen.uid)]: { n: 'Gwen', p: 9, w: 3, l: 0, g: FIRST_ROW.g, at: times.from },
        [cupRowPath(k, 'thistle1')]: { n: 'Thistle', p: 10, w: 3, l: 1, g: 20, at: times.from },
        [cupTopPath(k)]: { u: 'thistle1', n: 'Thistle', p: 10 },
      }));
      await rankedMatch(gwen, hugo);
      await concede(hugo.page);

      // A third win in a row, in this cup: 4 points. The result says so, and the notice doesn't lie on it.
      await until('the points in the result', () => read(gwen.page, '#match-result-cup'), (t) => t === 'Saturday Cup: +4 points, 13 so far.', 30_000);
      await noticed(gwen, 'Cup silver'); // bronze was there with the 9 points
      expect(await ns.rest(cupRowPath(k, gwen.uid))).toEqual({ n: 'Gwen', p: 13, w: 4, l: 0, g: 15, at: expect.any(Number) });
      expect(await ns.rest(cupTopPath(k))).toEqual({ u: gwen.uid, n: 'Gwen', p: 13 });
      expect(await achievements(gwen)).toMatchObject({ bronze: k, silver: k });
      // Hugo conceded: no points, and nothing about them.
      await until('Hugo\'s result', () => read(hugo.page, '#match-result-rating'), (t) => t !== '');
      expect([await hugo.page.locator('#match-result-cup').isVisible(), await ns.rest(cupRowPath(k, hugo.uid))]).toEqual([false, null]);

      // The table, from both sides. Nobody wears the crown while the cup is on.
      const places = (page: Page) => page.$$eval('#cup-table tbody tr', (rows) => rows.map((row) => [...row.children].map((cell) => cell.textContent).join(' ')));
      const crowned = (page: Page) => page.$$eval('[data-name-of]', (names) => names.flatMap((name) =>
        name.getClientRects().length > 0 && getComputedStyle(name, '::before').backgroundImage.startsWith('url(') ? [name.textContent] : []));
      for (const [{ name, page }, mine] of [[gwen, 'You have 13 points: 4 won, 0 lost. The gold badge comes at 20.'], [hugo, 'You have no points yet.']] as const) {
        await press(page, '#btn-back-lobby');
        await until(`${name} back in the lobby`, () => read(page, '#lobby-connection'), (t) => t === 'Connected', 30_000);
        await press(page, '#lobby-tab-cup');
        expect(await until(`${name}'s table`, () => places(page), (rows) => rows.length > 0, 15_000)).toEqual(['1 Gwen 4 13', '2 Thistle 3 10']);
        expect([await read(page, '#cup-mine'), await crowned(page)]).toEqual([mine, []]);
      }

      // The cup is over: the winner has the crown for everybody, in the table and in the list of who is online.
      await ns.rest(`config/cups/${k}`, 'PUT', JSON.stringify({ ...times, to: Date.now() - 2_000, end: Date.now() - 1_000 }));
      for (const { name, page } of [gwen, hugo]) {
        await until(`the crown on ${name}'s page`, () => crowned(page), (names) => names.length === 3, 15_000);
        expect(new Set(await crowned(page))).toEqual(new Set(['Gwen']));
        expect([await read(page, '#cup-winner'), (await read(page, '#cup-table-heading')).startsWith('Last cup: ')]).toEqual(['Last winner: Gwen, 13 points', true]);
        await page.screenshot({ path: join(resultsDir('ranked-result'), `cup-over-${name}.png`), animations: 'disabled' });
      }
      await until('Champion', () => achievements(gwen), (rows) => 'champion' in rows);
      expect([(await achievements(gwen)).champion, 'champion' in (await achievements(hugo))]).toEqual([k, false]);
      assertConsole([...gwen.captures, ...hugo.captures]);
    }));
});
