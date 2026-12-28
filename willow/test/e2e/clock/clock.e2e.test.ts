import type { Browser, Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { clockView } from '../../../src/game/clock.ts';
import type { MatchHead } from '../../../src/net/contract.ts';
import { E2E_LIMITS } from '../../../src/net/limits.ts';
import type { ReplayResult } from '../../../src/match/online/replay.ts';
import { movesOf, type StoredMove } from '../../lib/log.ts';
import { launchChrome } from '../lib/browser.ts';
import { clickInBox, clickVisible } from '../lib/input.ts';
import {
  Namespace, assertConsole, backToLobby, noContestShown, pageModule, passWhereAsked, press, projectFromEnv, sleep, startMatch,
  suiteEnabled, text, until, views, winTitle, withPlayers, type Player,
} from '../mp/harness.ts';
import { rebuild } from '../mp/replay.ts';

/**
 * The clocks of a match in two browsers (CONTRACT.md §6.8), on a build with VITE_FB_LIMITS=e2e and rules
 * generated from E2E_LIMITS: a turn clock of 4 s, whose last 2 s are the rope; 10 s without an answer lose the
 * match; the waiting player's claim comes 3 s after the time is up.
 *
 *  - One player stays in play 1 by moving a Landscape into the ritual zone and back, through the screen. That
 *    gains no time: when their turn clock runs out, their own client ends the step, and answers whatever else the
 *    game asks them until the turn is over. They lose nothing else, and their next turn has a full clock.
 *  - In that next turn their client is changed to claim nothing, and nobody touches it: the waiting player's
 *    client answers for them, each time after the grace, and after ten seconds without an answer they lose.
 * Both pages show the time that counts all the while: the countdown, the rope at the edge of whoever is asked, both
 * game clocks, and to the player what comes of it. The rules refuse nothing, and there is no dispute.
 *
 * Runs only against its own project, which it clears; the open rules are put back
 * afterwards. From willow/:
 *   VITE_FB_PROJECT_ID=demo-scape-e2e-clock VITE_FB_LIMITS=e2e E2E_VITE_MODE=emulator E2E_PORT=5670 \
 *     nice -n 19 npx vitest run --config test/e2e/lib/vitest.e2e.config.ts test/e2e/clock
 * (another project: the same id in E2E_CLOCK_PROJECT and VITE_FB_PROJECT_ID).
 */

const PROJECT = projectFromEnv('E2E_CLOCK_PROJECT', 'demo-scape-e2e-clock');
const ENABLED = suiteEnabled(PROJECT, 'e2e');
const L = E2E_LIMITS;

const LANDSCAPE_IN_HAND = '#hand-cards .hand-card[data-def="landscape"]';
const LANDSCAPE = '#my-landscapes .card[data-def="landscape"]';
const RITUAL_CARD = '#ritual-zone .card';
const RETURN_FROM_RITUAL = '#card-sheet .card-sheet-item[data-item="ritual-remove"]';

/** What a page shows of the time at one moment, and the move it stands after. */
interface Reading {
  readonly page: Player;
  readonly now: number;
  readonly seq: number;
  readonly seconds: number;
  /** Whose rope burns ('mine', 'theirs'), and how much of it is left, 0 to 1; null: none. */
  readonly rope: { readonly side: string; readonly left: number } | null;
  /** The game clocks in seconds: the page's own player's, and the other one's. */
  readonly mine: number;
  readonly theirs: number;
}

/** Closes the turn popup if it shows: it covers the board (it closes itself after 3 s). */
async function clearTurnPopup(page: Page): Promise<void> {
  if (await page.$('#btn-turn-popup-okay')) await press(page, '#btn-turn-popup-okay').catch(() => {});
  await page.waitForSelector('#turn-popup-overlay', { state: 'detached', timeout: 10_000 });
}

/** Drags a card with the mouse, from a point of it that is not covered, onto the middle of a zone. */
async function drag(page: Page, card: string, zone: string): Promise<void> {
  const from = await page.locator(card).first().evaluate((el) => {
    const r = el.getBoundingClientRect();
    for (const fy of [0.5, 0.3, 0.7, 0.15, 0.85]) {
      for (const fx of [0.5, 0.3, 0.7, 0.15, 0.85]) {
        const [x, y] = [r.left + r.width * fx, r.top + r.height * fy];
        const hit = document.elementFromPoint(x, y);
        if (hit && el.contains(hit)) return { x, y };
      }
    }
    return null;
  });
  const to = await page.locator(zone).boundingBox();
  if (!from || !to) return; // covered just now
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 4 });
  await page.mouse.up();
}

/**
 * Tries one move of PLAY 1 that keeps priority, on the screen. This can go on for ever.
 * A card goes back from the ritual zone by its box: the right-click opens it, its item takes the card back.
 * A try that meets a board which is just drawn anew comes to nothing: the player does it again.
 */
async function keepTheStep(page: Page): Promise<void> {
  if (await page.$(RITUAL_CARD)) {
    await clickVisible(page.locator(RITUAL_CARD).first(), { button: 'right', timeout: 500 }).catch(() => {});
    await clickInBox(page, RETURN_FROM_RITUAL, 500).catch(() => {});
  } else if (await page.$(LANDSCAPE)) await drag(page, LANDSCAPE, '#ritual-zone').catch(() => {});
}

/** Reads the time on each page; a page without a countdown gives nothing. */
async function readTimes(players: readonly Player[]): Promise<Reading[]> {
  const out: Reading[] = [];
  for (const player of players) {
    const r = await player.page.evaluate(() => {
      const rope = document.querySelector<HTMLElement>('#rope');
      const clock = (side: string) => document.querySelector(`.game-clock[data-clock="${side}"] .game-clock-text`)?.textContent ?? '';
      return {
        now: Date.now(),
        seq: Number(document.getElementById('online-match')?.dataset.seq),
        timer: document.getElementById('priority-timer')?.textContent ?? '',
        rope: rope && !rope.hidden ? { side: rope.dataset.side ?? '', at: rope.querySelector('i')!.style.transform } : null,
        mine: clock('mine'),
        theirs: clock('theirs'),
      };
    });
    const seconds = /(\d+)s · /.exec(r.timer);
    const inSeconds = (time: string): number => time.split(':').reduce((sum, part) => sum * 60 + Number(part), 0);
    if (!seconds) continue;
    out.push({
      page: player, now: r.now, seq: r.seq, seconds: Number(seconds[1]), mine: inSeconds(r.mine), theirs: inSeconds(r.theirs),
      rope: r.rope && { side: r.rope.side, left: 1 + Number(/translateX\((-?[\d.]+)%\)/.exec(r.rope.at)?.[1]) / 100 },
    });
  }
  return out;
}

/**
 * Every reading says the time of the replayed state, which only the server's times decide. The page repaints it
 * every 250 ms, so what it shows may be that old, or a little older on a busy machine. Returns how many readings had a rope.
 */
function checkTimes(readings: readonly Reading[], replayed: ReplayResult, landed: (seq: number) => number): number {
  let ropes = 0;
  for (const r of readings) {
    const state = replayed.states[r.seq];
    if (!state || r.now - landed(r.seq) < 300) continue; // the page may be drawing this move
    const asked = state.deadline?.actors[0];
    if (asked === undefined) continue;
    const other = [state.player1, state.player2].find((uid) => uid !== r.page.uid)!;
    const at = (uid: string, now: number) => clockView(state, uid, now)!;
    const [soonest, latest] = [r.now + 50, r.now - 600];
    const what = `${r.page.name} at seq ${r.seq}, ${r.now - landed(r.seq)} ms after the move`;
    const between = (shown: number, least: number, most: number, name: string): void => {
      expect(shown, `${name}: ${what}`).toBeGreaterThanOrEqual(Math.max(0, Math.ceil(least / 1_000)));
      expect(shown, `${name}: ${what}`).toBeLessThanOrEqual(Math.max(0, Math.ceil(most / 1_000)));
    };
    between(r.seconds, at(asked, soonest).turn, at(asked, latest).turn, 'the countdown');
    between(r.mine, at(r.page.uid, soonest).game, at(r.page.uid, latest).game, 'their game clock');
    between(r.theirs, at(other, soonest).game, at(other, latest).game, "the other one's game clock");
    const [end, begin] = [at(asked, soonest).rope, at(asked, latest).rope];
    if (end === null) expect(r.rope, `no rope: ${what}`).toBeNull();
    else if (begin !== null) {
      expect(r.rope?.side, `the rope: ${what}`).toBe(asked === r.page.uid ? 'mine' : 'theirs');
      expect(r.rope!.left, `how much of the rope: ${what}`).toBeGreaterThanOrEqual(end - 0.01);
      expect(r.rope!.left, `how much of the rope: ${what}`).toBeLessThanOrEqual(begin + 0.01);
      ropes += 1;
    }
  }
  return ropes;
}

describe.skipIf(!ENABLED)(`The clocks in two browsers (${PROJECT}, E2E_LIMITS rules)`, () => {
  const ns = new Namespace(PROJECT);
  let browser: Browser | undefined;
  let url = '';

  beforeAll(async () => {
    url = inject('e2eBaseURL');
    await ns.prepare('e2e');
    browser = await launchChrome();
  });

  afterAll(async () => {
    await browser?.close();
    await ns.restore();
  });

  it('moves that lead nowhere gain no time: the turn goes by without the player, and the next one has a full clock; who never answers loses', async () => {
    await withPlayers(browser!, 'clock', ['gina', 'hugo'], async (gina, hugo) => {
      // Neither Ancient makes creatures, so the opponent is never asked before damage.
      const { mid, first, second, setup } = await startMatch(ns, gina, hugo, url, L, ['misty_isle', 'misty_isle']);
      console.log(`clock: ${setup}`);
      const head = () => ns.rest<MatchHead>(`matches/${mid}/head`);
      const now = async () => {
        const m = await ns.match(mid);
        const { start, replayed } = await rebuild(mid, m, L);
        expect(replayed.finding).toBeNull();
        const log = movesOf(m.meta, m.actions);
        return { m, log, replayed, state: replayed.state, landed: (seq: number): number => (seq === 0 ? start.at : log[seq - 1].at) };
      };
      const inPlay1 = (p: Player) => until(`${p.name} in PLAY 1 on both pages`, async () => {
        await passWhereAsked(gina.page, hugo.page);
        return views(gina.page, hugo.page)();
      }, ([x, y]) => [x, y].every((v) => v.turn === p.uid && v.phase === 'play1'), 30_000);
      const endTurn = async (p: Player) => {
        await inPlay1(p);
        await clearTurnPopup(p.page);
        await press(p.page, '#btn-end-turn');
      };

      // Who stalls: whoever holds a Landscape (nearly always the first player). They play it, then have it to move.
      await inPlay1(first);
      const [staller, other] = (await first.page.$(LANDSCAPE_IN_HAND)) ? [first, second] : [second, first];
      if (staller !== first) await endTurn(first);
      await inPlay1(staller);
      await clearTurnPopup(staller.page);
      if (!(await staller.page.$(LANDSCAPE))) await clickVisible(staller.page.locator(LANDSCAPE_IN_HAND).first());
      await staller.page.waitForSelector(LANDSCAPE);

      // ── The game's own client ───────────────────────────────────────────────
      const begin = await now();
      const turn = begin.state.turnNumber;
      const end = begin.state.deadline!.at;
      expect(begin.state.deadline!.actors).toEqual([staller.uid]);
      const readings: Reading[] = [];
      while (Date.now() < end - 1_000) {
        await keepTheStep(staller.page);
        await sleep(200);
        readings.push(...await readTimes([staller, other]));
      }
      await sleep(300); // the last one has landed
      const stoppedAt = (await head()).seq;
      await until('the turn is over', async () => {
        readings.push(...await readTimes([staller, other]));
        return views(gina.page, hugo.page)();
      }, ([x, y]) => x.turn === other.uid && y.turn === other.uid, 15_000);

      const one = await now();
      const byHand = one.log.filter((e) => e.n > begin.state.seq && e.n <= stoppedAt);
      expect(byHand.length, 'moves by hand').toBeGreaterThanOrEqual(2);
      expect(byHand.every((e) => e.by === staller.uid && e.t !== 'claimTimeout')).toBe(true);
      const run: StoredMove[] = one.log.filter((e) => e.n > stoppedAt && one.replayed.states[e.n - 1].turnNumber === turn && e.by === staller.uid);
      expect(new Set(run.map((e) => e.t)), 'the game answers for them until the turn ends').toEqual(new Set(['claimTimeout']));
      // The first when the clock runs out, which no move has put off (a page estimates the server's clock to a few ms); the others at once.
      expect(one.replayed.states[stoppedAt].deadline!.at).toBe(end);
      expect(run[0].at).toBeGreaterThanOrEqual(end - 100);
      expect(run[0].at).toBeLessThan(end + L.turnGraceMs);
      for (const e of run.slice(1)) expect(e.at - one.landed(e.n - 1), `the timeout ${e.n}`).toBeLessThan(1_500);
      expect(checkTimes(readings, one.replayed, one.landed), 'readings with a rope').toBeGreaterThan(2);
      // They have lost nothing but that turn.
      for (const p of [gina, hugo]) {
        expect(await winTitle(p.page), `${p.name} sees no result`).toBe('');
        expect(await noContestShown(p.page), `${p.name} sees a no contest`).toBe(false);
      }
      expect(await ns.rest(`matches/${mid}/result`)).toBeNull();

      // Their next turn has a full clock.
      await endTurn(other);
      await inPlay1(staller);
      const full = await now();
      expect(full.state.clocks![staller.uid]).toMatchObject({ length: L.turnClockMs, extra: 0 });
      expect(full.state.clocks![staller.uid].used).toBeLessThan(L.turnClockMs / 2);

      // ── A client that claims nothing, and nobody there ──────────────────────
      expect(await pageModule<string>(staller.page, new URL(url).pathname, 'src/match/online/resilience/claimer.ts',
        "(m.Claimer.prototype.set = () => {}, 'no claims')")).toBe('no claims');
      const from = (await head()).seq;
      const notices = new Set<string>();
      const last: Reading[] = [];
      await until('defeat for the one who is not there', async () => {
        await passWhereAsked(other.page);
        const said = await staller.page.$eval('#time-notice', (el) => ((el as HTMLElement).hidden ? '' : el.textContent ?? '')).catch(() => '');
        if (said) notices.add(said);
        last.push(...await readTimes([staller, other]));
        return winTitle(staller.page);
      }, (t) => t.includes('DEFEAT'), 40_000);
      await until('victory for the other', () => winTitle(other.page), (t) => t.includes('VICTORY'));
      await until('the claim final', () => ns.outcome(mid, L), (o) => o.kind === 'final', 10_000);

      const two = await now();
      const claims = two.log.filter((e) => e.n > from && e.t === 'claimTimeout');
      expect(claims.length).toBeGreaterThanOrEqual(2);
      for (const e of claims) {
        // The rules stamp these: not a millisecond before the grace is over.
        const late = e.at - two.replayed.states[e.n - 1].deadline!.at;
        expect(e.by, `the timeout ${e.n} is claimed by the one who waits`).toBe(other.uid);
        expect(late, `the timeout ${e.n}`).toBeGreaterThanOrEqual(L.turnGraceMs);
        expect(late, `the timeout ${e.n}`).toBeLessThan(L.turnGraceMs + 2_000);
      }
      checkTimes(last, two.replayed, two.landed);
      // What the player could have read meanwhile.
      expect([...notices]).toEqual([
        'Your time is up: the game passes for you until you get more time or the turn ends.',
        "Play or pass now: you haven't for a while, and you lose when this time is up.",
      ]);
      expect(two.m.result?.claim).toMatchObject({ w: other.uid, by: other.uid, why: 'afk' });
      expect(two.m.result?.dispute).toBeUndefined();
      expect(two.state).toMatchObject({ winner: other.uid, endReason: 'afk' });

      console.log(`clock, own client: ${byHand.length} moves by hand, then ${run.length} timeouts from +${run[0].at - end} ms after the deadline; `
        + `no claims: ${claims.map((e) => `+${e.at - two.replayed.states[e.n - 1].deadline!.at}`).join(', ')} ms`);
      for (const p of [staller, other]) await backToLobby(p);
      assertConsole([gina.console, hugo.console]);
    });
  });
});
