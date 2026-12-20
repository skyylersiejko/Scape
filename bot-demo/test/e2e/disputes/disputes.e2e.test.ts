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
  DEBUG_STORAGE_PREFIX, actionKey, moveUpdate,
  type MatchHead, type MatchNode, type MoveWrite, type RankedMeta, type RatingRow,
} from '../../../src/net/contract.ts';
import { E2E_LIMITS } from '../../../src/net/limits.ts';
import { adminPath } from '../../../src/net/social-contract.ts';
import { seatOf } from '../../lib/log.ts';
import { chooseAction, seededRandom } from '../../match/online/driver.ts';
import { deleteUsers, verifyByMail } from '../../net/account-emulator.ts';
import { resultsDir, saveFailureArtifacts } from '../lib/artifacts.ts';
import { launchChrome, newE2EContext } from '../lib/browser.ts';
import {
  DB_HOST, NO_CONTEST_WARNING, Namespace, assertConsole, lobbyPhase, matchRoute, matchView, noContestShown, openLobby,
  pageLimits, pickAncients, press, projectFromEnv, sleep, suiteEnabled, text, until, views, withPlayers,
  type Player,
} from '../mp/harness.ts';
import { rebuild } from '../mp/replay.ts';

/**
 * PLAN §7.4 E3 to its end, in real browsers (CONTRACT.md §6.12, §4.13): a ranked cheat, from the
 * first wrong move to the applied ruling.
 *
 * Two verified accounts, made in the app, are paired by Play Ranked and play a few honest moves
 * (each through its own page's match session, as a click would send it). Then the player to act
 * cheats: its tab is muted (it stays connected, so its presence stays on, but nothing it writes
 * arrives: the way of test/e2e/ranked-result) and a modified client writes, with its credentials,
 * a card from the honest player's hand. The honest page finds the move illegal and disputes at
 * once: no contest, the record, both counters and the pair marker. The cheater had two ranked
 * games waiting for a ruling already, so this third one keeps it out of ranked (maxOpenDisputes 3).
 * The honest page offers "Export debug log", and the file it hands the browser is this device's
 * record of this match and nothing else.
 *
 * Then an admin (a guest with admins/{uid}, in a third browser context, after the cheater's tab
 * has closed: at most two clients write at a time) opens the Disputes tab: the cheater first,
 * kept out of ranked, then the open dispute; the replay of the whole match fails at the forged
 * move and names its writer; both hands at the last good move hold the forged card in the honest
 * player's. The admin rules the honest player the winner: the ruling and the rating change land in
 * one update, both counts go one down, the marker goes, the dispute is reviewed as upheld, each
 * with its log entry. The honest page says it won by review. With the admin role gone, the tab
 * closes.
 *
 * Screenshots of the list, the replay, the question and the ruling at 1280x800 and 390x844, each
 * after a check of the layout, and of the honest player's match screen at 1280x800, go to
 * test-results/disputes/.
 *
 * It clears the database namespace of its project, demo-scape-disputes-e2e unless
 * E2E_DISPUTES_PROJECT names another one, and deletes the Auth users it made, by uid. From bot-demo/:
 *   VITE_FB_PROJECT_ID=demo-scape-disputes-e2e VITE_FB_LIMITS=e2e E2E_VITE_MODE=emulator E2E_PORT=5710 \
 *     nice -n 19 npx vitest run --config test/e2e/lib/vitest.e2e.config.ts test/e2e/disputes
 */

const PROJECT = projectFromEnv('E2E_DISPUTES_PROJECT', 'demo-scape-disputes-e2e');
const L = E2E_LIMITS;
const PASSWORD = 'not-a-real-password';
const SERVER_TIMESTAMP = { '.sv': 'timestamp' };
const tool = (file: string) => JSON.parse(readFileSync(new URL(`../../../tools/config/${file}`, import.meta.url), 'utf8'));
const CONFIG = tool('config.test.json');
/** CONTRACT.md §6.12's worked example: the player who queues first has 1250, the other 1180. */
const FIRST_ROW: RatingRow = { r: 1250, g: 14, w: 9, l: 5, st: 2, bs: 4, best: 1262, dd: 0, dn: 0, at: 1 };
const SECOND_ROW: RatingRow = { r: 1180, g: 30, w: 14, l: 16, st: -1, bs: 3, best: 1240, dd: 0, dn: 0, at: 1 };
const HONEST_MOVES = 6;
const SIZES = [{ width: 1280, height: 800 }, { width: 390, height: 844 }] as const;
/** The tab's sentence when the role goes (admin/tabs/ReportsTab.ts TAB_TEXT.goneAdmin). */
const GONE = 'This tab is for admins, and your admin role has been taken away.';

type Kinded = { kind: string; [key: string]: unknown };

describe.skipIf(!suiteEnabled(PROJECT, 'e2e'))(`a disputed ranked match judged in the browser (${PROJECT}, E2E_LIMITS rules)`, () => {
  const url = inject('e2eBaseURL');
  const base = new URL(url).pathname;
  const ns = new Namespace(PROJECT);
  const uids = new Set<string>();
  const run = `${Date.now() % 100_000_000}`;
  let made = 0;
  let browser: Browser;
  let rules: RulesTestEnvironment | undefined;
  const shotFiles: string[] = [];

  beforeAll(async () => {
    await ns.prepare('e2e');
    await ns.rest('', 'PATCH', JSON.stringify({ ...tool('seed.json'), config: CONFIG }));
    expect(CONFIG.limits.maxOpenDisputes, 'the config this suite counts with').toBe(3);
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
    if (shotFiles.length > 0) console.info(`[disputes] screenshots:\n${shotFiles.join('\n')}`);
  });

  // ── The page ──────────────────────────────────────────────────────────────

  /** '' while the page loads. */
  const read = (page: Page, selector: string) => text(page, selector).catch(() => '');

  /**
   * Runs `body` in the page as the body of an async function, with the app's match sessions and
   * its Firebase client as `client` (the same instances: imported by the URLs the app uses). A
   * string, not a function: vitest rewrites import() inside the functions of this file.
   */
  function inPage<T>(page: Page, body: string): Promise<T> {
    const mod = (path: string) => JSON.stringify(`${base}${path}`);
    return page.evaluate(`(async () => {
      const sessions = await import(${mod('src/match/online/openSessions.ts')});
      const client = await (await import(${mod('src/net/firebase.ts')})).getFirebase();
      ${body}
    })()`) as Promise<T>;
  }

  /** The result state of the match screen's session (OnlineMatchSession.rankedResult); null without one. */
  const rankedNow = (page: Page, mid: string) =>
    inPage<Kinded | null>(page, `return sessions.screenSessionOf(client, ${JSON.stringify(mid)})?.rankedResult ?? null;`);

  /** Sends `action` through the page's own match session, as a click on the board would. */
  const submitIn = (page: Page, mid: string, action: GameAction) => inPage<{ ok: boolean; why?: string }>(page, `
    const s = sessions.screenSessionOf(client, ${JSON.stringify(mid)});
    if (!s) return { ok: false, why: 'no session' };
    const r = await s.submit(${JSON.stringify(action)});
    return r.ok ? { ok: true } : { ok: false, why: r.code + ': ' + r.reason };`);

  /**
   * Each player's database connection goes through the test, so that a player can be muted: from
   * then on its frames that write (set, update, the onDisconnect ones) are dropped on the way to the
   * server, and everything else passes. The page stays connected and keeps reading, but nothing it
   * writes arrives: a modified client that sends nothing of its own.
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

  /** Before the page loads: auto-pass off (no window in a match closes by itself), and the users it makes remembered. */
  async function prepare(player: Player): Promise<void> {
    player.ctx.context.on('response', (res) => {
      if (res.url().includes('accounts:signUp')) void res.json().then(({ localId }: { localId: string }) => uids.add(localId), () => {});
    });
    await player.ctx.context.addInitScript(() => localStorage.setItem('scape.autopass.v1', '{"on":false,"explained":true}'));
  }

  /**
   * Two screenshots, at 1280x800 and at 390x844 unless `sizes` says otherwise, each after a check
   * of the layout of `root`; `top`, when given, is scrolled to the top of the view at each size.
   */
  async function shots(page: Page, name: string, root: string, opts: { sizes?: ReadonlyArray<{ width: number; height: number }>; top?: string } = {}): Promise<void> {
    const before = page.viewportSize()!;
    for (const size of opts.sizes ?? SIZES) {
      await page.setViewportSize(size);
      await sleep(250);
      if (opts.top) await page.evaluate((s) => document.querySelector(s)?.scrollIntoView({ block: 'start' }), opts.top);
      expect(await layout(page, root), `${name} at ${size.width}x${size.height}`).toEqual({ sticksOut: [], small: [], tiny: [] });
      const file = join(resultsDir('disputes'), `${name}-${size.width}x${size.height}.png`);
      await page.screenshot({ path: file, animations: 'disabled' });
      shotFiles.push(file);
    }
    await page.setViewportSize(before);
  }
  /**
   * In `root`: what sticks out of the window sideways (a wide table inside a box of the root that
   * scrolls sideways is fine while that box fits), buttons under 44 px high, text under 11 px.
   */
  const layout = (page: Page, root: string) => page.evaluate((selector) => {
    const top = document.querySelector<HTMLElement>(selector);
    if (!top) return { sticksOut: [`${selector} is not there`], small: [], tiny: [] };
    const all = [top, ...top.querySelectorAll<HTMLElement>('*')].filter((node) => node.getClientRects().length > 0);
    const label = (node: HTMLElement) => node.id || `${node.tagName.toLowerCase()}.${typeof node.className === 'string' ? node.className : ''}`;
    const inWindow = (node: Element) => {
      const box = node.getBoundingClientRect();
      return box.left >= -0.5 && box.right <= innerWidth + 0.5;
    };
    const scrolled = (node: HTMLElement) => {
      for (let up = node.parentElement; up && up !== top.parentElement; up = up.parentElement) {
        if (['auto', 'scroll', 'hidden', 'clip'].includes(getComputedStyle(up).overflowX)) return inWindow(up);
      }
      return false;
    };
    return {
      sticksOut: all.filter((node) => node.getBoundingClientRect().width > 0 && !inWindow(node) && !scrolled(node)).map(label),
      small: all.filter((node) => node.tagName === 'BUTTON' && node.getBoundingClientRect().height < 43.5).map(label),
      tiny: all.filter((node) => [...node.childNodes].some((child) => child.nodeType === Node.TEXT_NODE && child.textContent!.trim() !== '')
        && parseFloat(getComputedStyle(node).fontSize) < 11).map(label),
    };
  }, root);
  /** The replay's title of the game after move `seq` (ReplayView.ts REPLAY_TEXT). */
  const gameAfter = (seq: number) => `The game: ${seq === 0 ? 'The start state, both Ancients picked' : `After move ${seq}`}`;

  // ── Players and the match ─────────────────────────────────────────────────

  /** A guest opens the lobby, makes an account in the app, verifies it, and comes back to the lobby. */
  async function enter(player: Player, username: string): Promise<void> {
    const { page } = player;
    await prepare(player);
    await routeDatabase(player);
    await page.setViewportSize(SIZES[0]);
    await openLobby(player, url);
    uids.add(player.uid);
    made += 1;
    const email = `disputes-${run}${made}@test.invalid`; // can't exist (RFC 2606)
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
    player.guest = username;
  }

  /** Play Ranked, `one` first (so it pairs and is meta.a); then the picks, and both sessions playing. */
  async function rankedMatch(one: Player, two: Player): Promise<{ mid: string; meta: RankedMeta }> {
    await ns.rest('', 'PATCH', JSON.stringify({ [`ratings/${one.uid}`]: FIRST_ROW, [`ratings/${two.uid}`]: SECOND_ROW }));
    for (const p of [one, two]) {
      await until(`${p.name}'s Play Ranked`, () => read(p.page, '#btn-lobby-ranked'), (now) => now === 'Play Ranked', 20_000);
    }
    await press(one.page, '#btn-lobby-ranked');
    await until(`${one.name} searching`, () => lobbyPhase(one.page), (phase) => phase === 'searching');
    await press(two.page, '#btn-lobby-ranked');
    const mid = (await until(`${one.name} in the match`, () => matchRoute(one.page), (m) => m !== null, 30_000))!;
    expect(await until(`${two.name} in the match`, () => matchRoute(two.page), (m) => m !== null, 30_000)).toBe(mid);
    expect(await pageLimits(one.page, base), 'the build runs on the suite\'s limits').toEqual(L);
    const meta = await ns.rest<RankedMeta>(`matches/${mid}/meta`);
    expect(meta).toMatchObject({ a: one.uid, b: two.uid, mode: 'ranked', ra: 1250, rb: 1180, sa: 13, sb: 19, pl: false });
    await pickAncients(one, two, ['nest_of_swarm', 'misty_isle']);
    await until('both playing', views(one.page, two.page),
      ([p, q]) => p.session === 'playing' && q.session === 'playing' && !!p.turn && p.turn === q.turn, 30_000);
    return { mid, meta };
  }

  /**
   * `count` honest moves, each chosen in Node from the match as stored and sent by the page of the
   * player to act; both pages follow each one. Returns the seq of the last.
   */
  async function playHonestly(one: Player, two: Player, mid: string, count: number): Promise<number> {
    const rand = seededRandom(29);
    let seq = 0;
    for (let i = 0; i < count; i++) {
      const m = await ns.match(mid);
      const { state } = await rebuild(mid, m, L);
      const uid = toActOf(state);
      const actor = [one, two].find((p) => p.uid === uid);
      const action = actor ? chooseAction(state, uid, Date.now(), rand, 'rush') : null;
      if (!actor || !action || action.t === 'concede') break;
      expect(await submitIn(actor.page, mid, action), `honest move ${i + 1} (${action.t})`).toEqual({ ok: true });
      seq = (m.head as MatchHead).seq + 1;
      const at = seq;
      await until(`both pages at move ${at}`, views(one.page, two.page),
        ([p, q]) => p.seq === q.seq && Number(p.seq) >= at, 15_000);
      seq = Number((await matchView(one.page)).seq);
    }
    return seq;
  }

  /** Writes a move as `uid`, as a modified client would: the entry and the head in one update. */
  async function writeAs(uid: string, move: MoveWrite, m: MatchNode): Promise<void> {
    const db = rules!.authenticatedContext(uid).database();
    await db.ref().update(moveUpdate(move, SERVER_TIMESTAMP, { meta: m.meta, head: m.head! }));
  }

  // ── E3 to the applied ruling ──────────────────────────────────────────────

  it('E3: a ranked cheat, disputed at once, replayed in the Disputes tab and ruled for the honest player; the rating change lands', () =>
    withPlayers(browser, 'disputes-e3', ['rowan', 'juno'], async (rowan, juno) => {
      await enter(rowan, 'Rowan');
      await enter(juno, 'Juno');
      const { mid, meta } = await rankedMatch(rowan, juno);
      const played = await playHonestly(rowan, juno, mid, HONEST_MOVES);
      expect(played, 'honest moves before the cheat').toBeGreaterThanOrEqual(1);

      // The player to act cheats. It already had two ranked games waiting for a ruling.
      const before = await ns.match(mid);
      const cheaterUid = toActOf((await rebuild(mid, before, L)).state);
      const [cheater, honest] = cheaterUid === rowan.uid ? [rowan, juno] : [juno, rowan];
      const earlier = '-MearlierDisputedGam';
      await ns.rest(`rk/dz/${cheater.uid}`, 'PUT', JSON.stringify({ n: 2, m: earlier }));
      muted.add(cheater);
      const forge = async () => {
        for (let attempt = 1; ; attempt++) {
          const m = await ns.match(mid);
          const { state } = await rebuild(mid, m, L);
          expect(toActOf(state)).toBe(cheater.uid);
          const card = getPlayerState(state, honest.uid).hand[0]?.id ?? 'c999';
          const action: GameAction = { t: 'playCard', cardId: card };
          const move: MoveWrite = {
            mid, seq: (m.head as MatchHead).seq + 1, by: cheater.uid, a: encodeAction(action), h: stateDigest(state), toAct: cheater.uid,
          };
          try {
            await writeAs(cheater.uid, move, m);
            return { move, card };
          } catch (e) {
            // The honest page timed out a step first: forge on the new head.
            if (attempt >= 3) throw e;
          }
        }
      };
      const { move: forged, card } = await forge();

      // The honest page disputes at once: its dispute, the record, both counters, the marker both ways.
      await until('the honest player\'s dispute', () => ns.rest(`matches/${mid}/result/dispute/${honest.uid}`), (d) => d !== null, 15_000);
      const disputed = await ns.match(mid);
      expect(disputed.result?.dispute?.[honest.uid]).toMatchObject({ seq: forged.seq, why: 'illegal' });
      expect(await ns.rest(`mod/disputes/${mid}_${honest.uid}`)).toMatchObject({ m: mid, u: honest.uid, k: 'ranked', why: 'illegal', seq: forged.seq });
      expect(await ns.rest(`rk/dz/${cheater.uid}`)).toEqual({ n: 3, m: mid });
      expect(await ns.rest(`rk/dz/${honest.uid}`)).toEqual({ n: 1, m: mid });
      expect(await ns.rest(`rk/pz/${cheater.uid}/${honest.uid}`)).toBe(mid);
      expect(await ns.rest(`rk/pz/${honest.uid}/${cheater.uid}`)).toBe(mid);
      for (const p of [cheater, honest]) expect(await ns.rest(`rk/pend/${p.uid}`)).toBeNull();
      await until('No contest on the honest screen', () => noContestShown(honest.page), Boolean, 15_000);
      expect(await rankedNow(honest.page, mid)).toMatchObject({ kind: 'review', by: [honest.uid] });

      // "Export debug log": this device's record of this match, and nothing else.
      const exported = '#match-debug-export';
      await until('Export debug log', () => honest.page.evaluate((s) => document.querySelector<HTMLElement>(s)?.hidden === false, exported), Boolean, 15_000);
      expect(await text(honest.page, '#btn-export-debug-log')).toBe("Export debug log: this device's record of this match");
      await shots(honest.page, 'no-contest-export', exported, { sizes: [SIZES[0]] });
      await honest.page.evaluate(() => {
        // What the page hands the browser to save (the suite's contexts refuse downloads).
        const w = window as unknown as { __saved: { blobs: Blob[]; names: string[] } };
        w.__saved = { blobs: [], names: [] };
        const make = URL.createObjectURL.bind(URL);
        URL.createObjectURL = (blob: Blob | MediaSource) => {
          if (blob instanceof Blob) w.__saved.blobs.push(blob);
          return make(blob);
        };
        document.addEventListener('click', (event) => {
          if (event.target instanceof HTMLAnchorElement && event.target.download) {
            w.__saved.names.push(event.target.download);
            event.preventDefault();
          }
        }, true);
      });
      await press(honest.page, '#btn-export-debug-log');
      expect(await text(honest.page, '#match-debug-said')).toBe(`Saved as scape-debug-${mid}.json.`);
      const saved = await honest.page.evaluate(async (key) => {
        const w = window as unknown as { __saved: { blobs: Blob[]; names: string[] } };
        return { names: w.__saved.names, files: await Promise.all(w.__saved.blobs.map((b) => b.text())), kept: localStorage.getItem(key) };
      }, DEBUG_STORAGE_PREFIX + mid);
      expect(saved.names).toEqual([`scape-debug-${mid}.json`]);
      expect(saved.files).toHaveLength(1);
      expect(saved.kept).not.toBeNull();
      expect(JSON.parse(saved.files[0])).toEqual(JSON.parse(saved.kept!));
      expect(JSON.parse(saved.files[0])).toMatchObject({ mid, me: honest.uid, why: 'illegal', seq: forged.seq });

      // The cheater's tab goes (it wrote nothing since it was muted): at most two clients write at a time.
      await cheater.page.close();

      const ctx = await newE2EContext(browser, { determinism: { seed: 'disputes-admin' }, clock: false, viewport: SIZES[0] });
      const opened = await ctx.newPage('admin');
      const admin: Player = { name: 'admin', ctx, page: opened.page, console: opened.console, captures: [opened.console], uid: '', guest: '' };
      try {
        const { page } = admin;
        await prepare(admin);
        await openLobby(admin, url);
        uids.add(admin.uid);
        await ns.rest(adminPath(admin.uid), 'PUT', 'true');
        await page.evaluate(() => { location.hash = '#/admin'; });
        await until('the Disputes tab', () => page.locator('button[data-tab="disputes"]').count(), (n) => n === 1, 30_000);
        await press(page, 'button[data-tab="disputes"]');
        await page.waitForSelector('#disputes');

        // First whom open disputes keep out of ranked: the cheater, at 3 of 3; then the honest player.
        await until('who waits', () => page.locator('#dz-waiting-list > li').count(), (n) => n === 2, 30_000);
        expect(await page.$$eval('#dz-waiting-list > li', (rows) => rows.map((row) => [row.getAttribute('data-uid'), row.getAttribute('data-paused')])))
          .toEqual([[cheater.uid, 'true'], [honest.uid, 'false']]);
        const kept = new RegExp(`^${cheater.guest} \\S+ can't join ranked: 3 of 3 ranked games wait for a ruling, the oldest for under a minute\\.$`);
        await until('the cheater, kept out', () => read(page, '#dz-waiting-list > li:first-child .mod-who'), (now) => kept.test(now));
        const counted = new RegExp(`^${honest.guest} \\S+: 1 of 3 ranked games wait for a ruling, the oldest for under a minute\\.$`);
        await until('the honest player, counted', () => read(page, '#dz-waiting-list > li:last-child .mod-who'), (now) => counted.test(now));
        expect(await text(page, '#dz-summary')).toBe('1 open, 1 in all');
        const row = `#dz-open-list > li[data-key="${mid}_${honest.uid}"]`;
        expect(await text(page, `${row} .mod-why`)).toBe(`move ${forged.seq}: a move the rules do not allow`);
        await shots(page, 'list', '#disputes');

        // The replay of the whole match: it fails at the forged move, and names its writer.
        await press(page, `${row} button[data-act="open"]`);
        await until('the verdict', () => page.evaluate(() => document.getElementById('dz-verdict')?.dataset.verdict ?? ''), (v) => v !== '', 30_000);
        expect(await page.getAttribute('#dz-verdict', 'data-verdict')).toBe('fault');
        expect(await text(page, '#dz-verdict-text')).toBe(`The replay fails at move ${forged.seq}: a move the rules do not allow. ${cheater.guest} wrote it.`);
        expect(await page.getAttribute(`#dz-claims li[data-uid="${honest.uid}"]`, 'data-supports')).toBe('disputer');
        const statuses = await page.$$eval('#dz-move-table tbody tr', (rows) => rows.map((r) => [Number(r.getAttribute('data-seq')), r.className.split(' ')[0]]));
        expect(statuses).toEqual(Array.from({ length: forged.seq }, (_, i) => [i + 1, i + 1 === forged.seq ? 'is-fail' : 'is-ok']));
        expect(await text(page, '#dz-state-title')).toBe(gameAfter(forged.seq - 1));
        const seat = honest.uid === meta.a ? 'a' : 'b';
        expect(await page.locator(`#dz-state-${seat} [data-zone="hand"] li[data-card="${card}"]`).count(), 'the forged card, in the honest player\'s hand').toBe(1);
        expect(await page.locator(`#dz-state-${seat === 'a' ? 'b' : 'a'} [data-zone="hand"] li`).count(), 'the cheater\'s hand, shown too').toBeGreaterThan(0);
        expect(await page.$$eval('#dz-counts li', (rows) => rows.map((r) => r.textContent))).toEqual([meta.a, meta.b].map((uid) => uid === cheater.uid
          ? `${cheater.guest}: 3 ranked games wait for a ruling; kept apart from the opponent until this ruling`
          : `${honest.guest}: 1 ranked game waits for a ruling; kept apart from the opponent until this ruling`));
        expect(await page.isChecked(`input[name="dz-review-${honest.uid}"][value="upheld"]`), 'the review the replay suggests').toBe(true);
        expect(await page.isChecked('input[name="dz-winner"][value=""]'), 'nothing decided before the admin chooses').toBe(true);
        await shots(page, 'replay', '#dz-case', { top: '#dz-case' });
        await shots(page, 'replay-moves', '#dz-case', { top: '#dz-moves' });
        await press(page, '#btn-dz-prev');
        expect(await text(page, '#dz-state-title')).toBe(gameAfter(forged.seq - 2));
        await press(page, '#btn-dz-last');
        expect(await text(page, '#dz-state-title')).toBe(gameAfter(forged.seq - 1));
        await shots(page, 'replay-state', '#dz-case', { top: '#dz-state' });
        await page.evaluate(() => document.getElementById('dz-case')?.scrollIntoView({ block: 'start' }));

        // The ruling: the honest player wins, with the rating change in the same update.
        const gain = honest.uid === meta.a ? meta.sa : meta.sb;
        await press(page, `label.mod-choice:has(input[name="dz-winner"][value="${honest.uid}"])`);
        await page.fill('#dz-note', 'played a card from the opponent\'s hand');
        await press(page, '#btn-dz-rule');
        await page.waitForSelector('#dz-confirm');
        expect(await text(page, '#dz-confirm-text')).toBe(
          `${honest.guest} wins. ${honest.guest} +${gain}, ${cheater.guest} −${gain}. A ruling can't be changed afterwards.`);
        await shots(page, 'confirm', '#dz-confirm');
        await press(page, '#btn-dz-confirm-confirm');
        await until('the answer', () => read(page, '#dz-decide-result'),
          (now) => now === `The ruling is saved: ${honest.guest} wins, and the ratings have changed.`, 30_000);
        const m = await ns.match(mid);
        expect(m.result?.ruling).toMatchObject({ w: honest.uid, by: admin.uid, note: 'played a card from the opponent\'s hand' });
        const [da, db] = honest.uid === meta.a ? [gain, -gain] : [-gain, gain];
        expect(m.result?.applied).toEqual({ w: honest.uid, da, db, by: admin.uid, at: m.result!.ruling!.at });
        expect(await text(page, '#dz-ruled')).toMatch(new RegExp(`^Ruled .+: ${honest.guest} wins\\. Note: played a card from the opponent's hand$`));
        expect(await text(page, '#dz-applied')).toBe(`The ratings changed: ${[meta.a, meta.b].map((uid, i) => {
          const d = i === 0 ? da : db;
          return `${uid === honest.uid ? honest.guest : cheater.guest} ${d >= 0 ? '+' : '−'}${Math.abs(d)}`;
        }).join(', ')}.`);
        await shots(page, 'ruled', '#dz-case', { top: '#dz-case' });

        // Both histories, both ratings; each count one lower, the marker gone, the dispute upheld; each with its log entry.
        expect(await ns.rest(`history/${honest.uid}/${mid}`)).toMatchObject({ o: cheater.uid, w: true, d: gain, why: 'ruled' });
        expect(await ns.rest(`history/${cheater.uid}/${mid}`)).toMatchObject({ o: honest.uid, w: false, d: -gain, why: 'ruled' });
        expect(await ns.rest(`ratings/${meta.a}/r`)).toBe(FIRST_ROW.r + da);
        expect(await ns.rest(`ratings/${meta.b}/r`)).toBe(SECOND_ROW.r + db);
        expect(await ns.rest(`rk/dz/${cheater.uid}`)).toMatchObject({ n: 2, m: mid });
        expect(await ns.rest(`rk/dz/${honest.uid}`)).toMatchObject({ n: 0, m: mid });
        expect(await ns.rest('rk/pz')).toBeNull();
        const rv = await ns.rest<{ by: string; r: string; log: string }>(`mod/disputes/${mid}_${honest.uid}/rv`);
        expect(rv).toMatchObject({ by: admin.uid, r: 'upheld' });
        const log = Object.values(await ns.rest<Record<string, { by: string; act: string; tgt: string }>>('mod/log'));
        expect(log.map((e) => `${e.by === admin.uid ? 'admin' : e.by} ${e.act} ${e.tgt}`).sort())
          .toEqual([`admin dz ${cheater.uid}`, `admin dz ${honest.uid}`, `admin review ${mid}_${honest.uid}`, `admin ruling ${mid}`].sort());

        // The honest page hears it: a win by review, counted.
        expect(await until('the honest result', () => rankedNow(honest.page, mid), (r) => r?.kind === 'applied', 20_000))
          .toMatchObject({ kind: 'applied', w: honest.uid, why: 'ruled' });
        await until('the honest screen', () => read(honest.page, '#match-result strong'), (now) => now === 'You win: decided by review');
        expect(await text(honest.page, '#match-result-why')).toBe('An admin reviewed the game and named the winner.');
        await honest.page.screenshot({ path: join(resultsDir('disputes'), 'honest-ruled-1280x800.png'), animations: 'disabled' });
        shotFiles.push(join(resultsDir('disputes'), 'honest-ruled-1280x800.png'));

        // Back in the list: nobody waits, the dispute reviewed.
        await press(page, '#btn-dz-back');
        await until('the list again', () => read(page, '#dz-summary'), (now) => now === '0 open, 1 in all', 30_000);
        expect(await text(page, '#dz-waiting')).toContain('No ranked dispute is open: nobody waits for a ruling.');
        await until('who reviewed it', () => read(page, `#dz-done-list > li[data-key="${mid}_${honest.uid}"] .mod-closed`),
          (now) => /^Upheld: the replay supports it, by Guest-\d{4} /.test(now));
        await shots(page, 'list-after', '#disputes');

        // The role goes: the tab closes, with its sentence.
        await press(page, `#dz-done-list > li[data-key="${mid}_${honest.uid}"] button[data-act="open"]`);
        await page.waitForSelector('#dz-verdict');
        await ns.rest(adminPath(admin.uid), 'DELETE');
        await until('the tab closed', () => read(page, '#dz-status'), (now) => now === GONE, 30_000);
        expect(await page.$('#dz-case')).toBeNull();

        expect(await ns.rest(`matches/${mid}/actions/${actionKey(forged.seq)}`), 'the forged entry stays, as evidence').toMatchObject({ by: seatOf(meta.a, cheater.uid), a: forged.a });
        assertConsole([...rowan.captures, ...juno.captures, ...admin.captures], [NO_CONTEST_WARNING]);
      } catch (error) {
        await saveFailureArtifacts(admin.page.isClosed() ? null : admin.page, 'disputes-e3-admin', { console: admin.captures, error });
        throw error;
      } finally {
        await ctx.close();
      }
    }));
});
