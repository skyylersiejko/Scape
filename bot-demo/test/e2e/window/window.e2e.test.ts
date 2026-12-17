import type { Browser, Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type { ActionEntry, MatchHead } from '../../../src/net/contract.ts';
import { E2E_LIMITS } from '../../../src/net/limits.ts';
import { toActOf } from '../../../src/match/online/moves.ts';
import { replay, type ReplayResult } from '../../../src/match/online/replay.ts';
import { launchChrome } from '../lib/browser.ts';
import { clickVisible } from '../lib/input.ts';
import {
  Namespace, assertConsole, backToLobby, noContestShown, pageModule, press, projectFromEnv, sleep, startMatch,
  suiteEnabled, text, until, views, winTitle, withPlayers, type Player,
} from '../mp/harness.ts';
import { rebuild } from '../mp/replay.ts';

/**
 * Stalling, in two browsers (CONTRACT.md §6.8, the turn window), on a build with
 * VITE_FB_LIMITS=e2e and rules generated from E2E_LIMITS: the turn time is 2 s as
 * shown and 5 s for the waiting player's claim, the window 12 s as shown and 15 s.
 *
 * One player keeps the turn by moving a Landscape into the ritual zone and back,
 * through the screen, each time just before the turn time runs out:
 *  - with the game's own client: at the shown end of the window that client times out
 *    the rest of the turn, and the countdown on both pages has counted down to it;
 *  - with a client changed to claim nothing (the next turn, so this also shows that the
 *    player plays on): the waiting player's client does it when the window is over.
 * Either way the player loses the turn and nothing else: no AFK strike, no dispute and no
 * result, and the rules refuse nothing. The match then ends like any other.
 *
 * Runs only against its own project, which it clears; the open rules are put back
 * afterwards. From bot-demo/:
 *   VITE_FB_PROJECT_ID=demo-scape-e2e-window VITE_FB_LIMITS=e2e E2E_VITE_MODE=emulator E2E_PORT=5670 \
 *     nice -n 19 npx vitest run --config test/e2e/lib/vitest.e2e.config.ts test/e2e/window
 * (another project: the same id in E2E_WINDOW_PROJECT and VITE_FB_PROJECT_ID).
 */

const PROJECT = projectFromEnv('E2E_WINDOW_PROJECT', 'demo-scape-e2e-window');
const ENABLED = suiteEnabled(PROJECT, 'e2e');
const L = E2E_LIMITS;

/** How a player stalls. */
interface Pace {
  /** Each move comes this long after the last one. */
  readonly everyMs: number;
  /** The moves run up to this long after the window's start … */
  readonly endMs: number;
  /** … and the last one comes this long before that. */
  readonly lastBeforeEndMs: number;
}

/** The countdown of a page at one moment, and the move it stands after. */
interface Reading {
  readonly page: string;
  readonly now: number;
  readonly seq: number;
  readonly early: boolean;
  readonly seconds: number;
}

const LANDSCAPE_IN_HAND = '#hand-cards .hand-card[data-def="landscape"]';
const LANDSCAPE = '#my-landscapes .card[data-def="landscape"]';
const RITUAL_CARD = '#ritual-zone .card';

const phaseText = (page: Page) => text(page, '.center-phase-text');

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
  if (!from || !to) throw new Error(`cannot drag ${card} to ${zone}`);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 4 });
  await page.mouse.up();
}

/** One move that keeps the turn, made on the screen. In PLAY 1 this can go on for ever. */
async function keepTheTurn(page: Page): Promise<void> {
  await clearTurnPopup(page);
  if ((await phaseText(page)) !== 'PLAY 1') return press(page, '#btn-next-phase');
  if (await page.$(RITUAL_CARD)) return clickVisible(page.locator(RITUAL_CARD).first(), { button: 'right' });
  if (await page.$(LANDSCAPE)) return drag(page, LANDSCAPE, '#ritual-zone');
  return clickVisible(page.locator(LANDSCAPE_IN_HAND).first());
}

/** Reads the countdown ("⏱ 2s · you") of each page; a page without one gives nothing. */
async function readCountdowns(players: readonly Player[]): Promise<Reading[]> {
  const out: Reading[] = [];
  for (const { name, page } of players) {
    const r = await page.evaluate(() => ({
      now: Date.now(),
      seq: Number(document.getElementById('online-match')?.dataset.seq),
      early: /REPLENISH|DRAW/.test(document.querySelector('.center-phase-text')?.textContent ?? ''),
      timer: document.getElementById('priority-timer')?.textContent ?? '',
    }));
    const seconds = /(\d+)s · /.exec(r.timer);
    if (seconds) out.push({ page: name, now: r.now, seq: r.seq, early: r.early, seconds: Number(seconds[1]) });
  }
  return out;
}

/** One turn of a stalling player. Times are the server's. */
interface StalledTurn {
  /** When their window started. */
  readonly start: number;
  /** The seqs of the moves made by hand, and the last move before they let go. */
  readonly byHand: readonly number[];
  readonly stoppedAt: number;
  /** When each move landed (0: the start of the match). */
  readonly at: ReadonlyMap<number, number>;
  /** What came after it, up to the move that gave the turn to the other player. */
  readonly run: readonly ActionEntry[];
  readonly readings: readonly Reading[];
  readonly replayed: ReplayResult;
}

/** Slow, not away: none of their timeouts counts toward AFK, and the match is not decided. */
function expectNoStrikes(turn: StalledTurn, player: Player): void {
  expect(turn.replayed.state.timeouts?.[player.uid] ?? 0).toBe(0);
  expect(turn.replayed.state.winner ?? null).toBeNull();
}

/**
 * Both pages counted down to the earlier of the step's own time after the last move (2 s,
 * the early steps 1 s) and the shown end of the window. The text is redrawn every 250 ms,
 * so a reading may be that old, or a little older on a busy machine. Returns how many
 * readings were lower than the turn time alone explains.
 */
function checkCountdowns(turn: StalledTurn): number {
  const end = turn.start + L.windowShownMs;
  const secondsTo = (at: number, now: number) => Math.max(0, Math.ceil((at - now) / 1_000));
  let shortened = 0;
  for (const r of turn.readings) {
    const landed = turn.at.get(r.seq)!;
    if (r.now - landed < 300) continue; // the page may be drawing this move
    const usual = landed + (r.early ? L.earlyMs : L.turnShownMs);
    const what = `${r.page} at seq ${r.seq}, ${r.now - turn.start} ms into the window, ${r.now - landed} ms after the move`;
    expect(r.seconds, what).toBeGreaterThanOrEqual(secondsTo(Math.min(usual, end), r.now + 50));
    expect(r.seconds, what).toBeLessThanOrEqual(secondsTo(Math.min(usual, end), r.now - 600));
    if (r.seconds < secondsTo(usual, r.now + 50)) shortened += 1;
  }
  return shortened;
}

describe.skipIf(!ENABLED)(`Stalling in two browsers (${PROJECT}, E2E_LIMITS rules)`, () => {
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

  it('a move just before every deadline: the window times the rest of the turn out, the player plays on in the next one, and nobody loses by it', async () => {
    await withPlayers(browser!, 'window', ['gina', 'hugo'], async (gina, hugo) => {
      // Neither Ancient makes creatures, so the opponent is never asked before damage.
      const { mid, first, second, setup } = await startMatch(ns, gina, hugo, url, L, ['misty_isle', 'misty_isle']);
      console.log(`stalling: ${setup}`);
      const head = () => ns.rest<MatchHead>(`matches/${mid}/head`);
      const onTurn = (p: Player) => until(`${p.name}'s turn on both pages`, views(gina.page, hugo.page),
        ([x, y]) => x.turn === p.uid && y.turn === p.uid, 30_000);
      const inPlay1 = (p: Player) => until(`${p.name} in PLAY 1`, () => phaseText(p.page), (t) => t === 'PLAY 1', 15_000);
      const endTurn = async (p: Player) => {
        await inPlay1(p);
        await clearTurnPopup(p.page);
        await press(p.page, '#btn-end-turn');
      };
      const noResult = async () => {
        for (const p of [gina, hugo]) {
          expect(await winTitle(p.page), `${p.name} sees no result`).toBe('');
          expect(await noContestShown(p.page), `${p.name} sees a no contest`).toBe(false);
        }
        expect(await ns.rest(`matches/${mid}/result`)).toBeNull();
      };

      /**
       * `p` keeps the turn from its start until shortly before `pace.endMs`, then stops
       * touching anything; returns once the turn is the other player's. Both countdowns
       * are read all the while.
       */
      async function stall(p: Player, other: Player, pace: Pace): Promise<StalledTurn> {
        await onTurn(p);
        const start = (await head()).ws;
        const last = start + pace.endMs - pace.lastBeforeEndMs;
        const readings: Reading[] = [];
        const byHand: number[] = [];
        for (;;) {
          const h = await head();
          if (h.at >= last) break;
          const due = Math.min(h.at + pace.everyMs, last);
          while (Date.now() < due) {
            readings.push(...await readCountdowns([p, other]));
            await sleep(Math.max(0, Math.min(120, due - Date.now())));
          }
          if ((await head()).seq !== h.seq) continue; // the player's own client advanced an early step
          await keepTheTurn(p.page);
          byHand.push((await until(`${p.name}'s move`, head, (x) => x.seq > h.seq, 5_000)).seq);
        }
        const stoppedAt = (await head()).seq;
        await until(`the turn is ${other.name}'s`, async () => {
          readings.push(...await readCountdowns([p, other]));
          return head();
        }, (x) => x.toAct === other.uid, 15_000);
        const m = await ns.match(mid);
        const { start: s0, replayed } = await rebuild(mid, m, L);
        expect(replayed.finding).toBeNull();
        // The move that gave the turn away (the other player's client may have moved since).
        const actorAfter = (seq: number) => toActOf(replay(s0.state, m.actions ?? {}, { startAt: s0.at, limits: L, upTo: seq }).state);
        let over = stoppedAt;
        while (actorAfter(over) !== other.uid) over += 1;
        const at = new Map<number, number>([[0, start]]);
        for (const [key, e] of Object.entries(m.actions ?? {})) at.set(Number(key.slice(1)), (e as ActionEntry).at);
        const log = Object.keys(m.actions ?? {}).sort().map((key) => m.actions![key] as ActionEntry);
        return {
          start, byHand, stoppedAt, at, replayed,
          run: log.slice(stoppedAt, over),
          readings: readings.filter((r) => r.seq < over), // the rest is the other player's window
        };
      }

      // Who stalls: whoever holds a Landscape (nearly always the first player).
      await inPlay1(first);
      const [staller, other] = (await first.page.$(LANDSCAPE_IN_HAND)) ? [first, second] : [second, first];
      if (staller !== first) await endTurn(first);

      // ── The game's own client ───────────────────────────────────────────────
      const one = await stall(staller, other, { everyMs: 1_200, endMs: L.windowShownMs, lastBeforeEndMs: 900 });
      expect(one.byHand.length).toBeGreaterThanOrEqual(4);
      expect(one.run.length, 'the rest of the turn, step by step').toBeGreaterThanOrEqual(3);
      expect(one.run.map((e) => [e.t, e.by])).toEqual(one.run.map(() => ['claimTimeout', staller.uid]));
      // From the shown end of the window on (the page estimates the server's clock to a few ms), one after another.
      expect(one.run[0].at).toBeGreaterThanOrEqual(one.start + L.windowShownMs - 100);
      expect(one.run[one.run.length - 1].at).toBeLessThan(one.start + L.windowMs);
      expect(one.run[0].at - one.at.get(one.stoppedAt)!, 'before the turn time of the last move').toBeLessThan(L.turnShownMs);

      expectNoStrikes(one, staller);
      expect(checkCountdowns(one), 'readings shortened by the window').toBeGreaterThan(0);
      await noResult();

      // The other player's turn, handed over as usual.
      await onTurn(other);
      await endTurn(other);

      // ── A client that claims nothing ────────────────────────────────────────
      // The stalling player plays on, now with a changed client. Their page counts down
      // to nothing and they go on all the same: what ends the turn is the other client.
      expect(await pageModule<string>(staller.page, new URL(url).pathname, 'src/match/online/resilience/claimer.ts',
        "(m.Claimer.prototype.set = () => {}, 'no claims')")).toBe('no claims');
      const two = await stall(staller, other, { everyMs: 2_800, endMs: L.windowMs, lastBeforeEndMs: 1_500 });
      expect(two.byHand.length).toBeGreaterThanOrEqual(4);
      expect(two.run.length, 'the rest of the turn, step by step').toBeGreaterThanOrEqual(3);
      expect(two.run.map((e) => [e.t, e.by])).toEqual(two.run.map(() => ['claimTimeout', other.uid]));
      // The rules stamp these claims: not a millisecond before the window's end, and by
      // the window, since the turn time of the last move had not passed.
      expect(two.run[0].at).toBeGreaterThanOrEqual(two.start + L.windowMs);
      expect(two.run[0].at - two.at.get(two.stoppedAt)!).toBeLessThan(L.turnMs);
      expectNoStrikes(two, staller);
      checkCountdowns(two);
      await noResult();

      for (const [what, t] of [['own client', one], ['no claims', two]] as const) {
        const last = t.run[t.run.length - 1].at;
        console.log(`stalling, ${what}: ${t.byHand.length} moves by hand; then ${t.run.length} timeouts from +${t.run[0].at - t.start} ms `
          + `(${t.run[0].at - t.at.get(t.stoppedAt)!} ms after the last move), the turn over at +${last - t.start} ms`);
      }

      // The match goes on, and ends like any other: the stalling player concedes.
      await onTurn(other);
      await clearTurnPopup(staller.page);
      await press(staller.page, '#btn-settings');
      staller.page.once('dialog', (dialog) => void dialog.accept());
      await press(staller.page, '#btn-settings-concede');
      await until('defeat for the one who concedes', () => winTitle(staller.page), (t) => t.includes('DEFEAT'));
      await until('victory for the other', () => winTitle(other.page), (t) => t.includes('VICTORY'));
      await until('the claim final', () => ns.outcome(mid, L), (o) => o.kind === 'final', 10_000);
      const m = await ns.match(mid);
      expect(m.result?.claim).toMatchObject({ w: other.uid, why: 'concede' });
      expect(m.result?.dispute).toBeUndefined();
      for (const p of [staller, other]) await backToLobby(p);
      assertConsole([gina.console, hugo.console]);
    });
  });
});
