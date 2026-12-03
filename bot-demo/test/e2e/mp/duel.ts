// Both sides of an online match played through the UI by the Willow suite's scripted
// player (sp/willow/policy.ts), each reading only its own page through the Willow DOM
// probe (sp/willow/probe.ts). Not a test file.
//
// Differences from the Willow driver (sp/willow/driver.ts): real time instead of a paused
// clock (the server stamps every move and the turn window is server time), two pages, and
// the moves come back from the database, so after each input the driver waits for that
// page's screen to change before deciding again. The policy is used as it is, plus one
// online rule (decideOnline): a priority window on the opponent's turn waits on this page
// (locally Willow's own driver answered it), so the player passes.
import type { Page } from 'playwright-core';
import { clickVisible } from '../lib/input.ts';
import { decide, DEFAULT_POLICY_OPTIONS, newTurnMemory, type Action, type TurnMemory } from '../sp/willow/policy.ts';
import { probePage, type GameView, type Snapshot } from '../sp/willow/probe.ts';
import { sleep } from './harness.ts';

declare global {
  interface Window {
    __mpProbe?: () => Snapshot;
  }
}

/** Installs the probe in every document of a context (pass to context.addInitScript). */
export const PROBE_SCRIPT = `window.__mpProbe = ${probePage.toString()};`;

/** What the page shows now; screen 'other' while it is (re)loading. */
export async function snapshot(page: Page): Promise<Snapshot> {
  try {
    return await page.evaluate(() => (window.__mpProbe ? window.__mpProbe() : { screen: 'other', start: null, ancients: null, game: null }));
  } catch {
    // The page is navigating (a reload): nothing to read yet.
    return { screen: 'other', start: null, ancients: null, game: null };
  }
}

const PASS: Action = { key: 'click #btn-pass-priority', label: 'pass priority', selector: '#btn-pass-priority', how: 'click' };

/**
 * The scripted player's candidates for one online side, best first. On the opponent's
 * turn, a priority window the policy has no answer for (Pass Priority offered, no stack
 * decision, no overlay) is passed, as Willow's local driver did for the player.
 */
export function decideOnline(v: GameView, mem: TurnMemory): Action[] {
  const actions = decide(v, mem, DEFAULT_POLICY_OPTIONS);
  if (actions.length > 0) return actions;
  const o = v.overlays;
  const overlay = o.turnPopup || o.win || o.damageChoice || o.target || o.ancientChoice || o.waspPayment
    || o.waspDiscard || o.ritualTarget || o.other.length > 0;
  const pass = v.buttons['btn-pass-priority'];
  if (!overlay && v.turn !== 'you' && v.priority === 'you' && pass && !pass.disabled) return [PASS];
  return [];
}

/** The state the "already tried here" guard keys on: everything but the ticking countdown. */
export function stateKey(g: GameView): string {
  return JSON.stringify({ ...g, timer: null });
}

export interface Seat {
  readonly name: string;
  readonly page: () => Page;
  mem: TurnMemory;
  /** Whose turn the page showed last ('you' / 'bot'), to start a new turn memory. */
  turn: GameView['turn'];
  lastKey: string;
  tried: Set<string>;
  /** 'victory' or 'defeat' once the game-over overlay shows. */
  result: 'victory' | 'defeat' | 'unknown' | null;
  inputs: number;
  /** Inputs the page did not take (the screen changed under the click). */
  missed: number;
  /** Turns this page saw begin (either player's). */
  turns: number;
}

export function newSeat(name: string, page: () => Page): Seat {
  return {
    name, page, mem: newTurnMemory(), turn: null, lastKey: '', tried: new Set(), result: null, inputs: 0, missed: 0, turns: 0,
  };
}

async function perform(page: Page, action: Action): Promise<boolean> {
  try {
    await page.mouse.move(0, 0);
    await clickVisible(page.locator(action.selector), {
      timeout: 5_000,
      button: action.how === 'rightclick' ? 'right' : 'left',
      clickCount: action.how === 'dblclick' ? 2 : 1,
    });
    return true;
  } catch {
    // Redrawn or gone between the probe and the click (the opponent moved): decide again.
    return false;
  }
}

export interface DuelOptions {
  /** Called once per loop with both seats' latest views (e.g. to reload a page once). */
  readonly between?: (views: Array<GameView | null>) => Promise<void>;
  /** Fail when nothing changes on either screen for this long (the turn window is 30 s). */
  readonly stuckMs?: number;
  /** Fail after this long in all. */
  readonly limitMs?: number;
  /** Fail after this many turns (as the first seat saw them begin). */
  readonly maxTurns?: number;
}

/**
 * Plays both sides until both pages show the game-over overlay. Throws on an
 * unexpected overlay (a no-contest included), a screen that stays unchanged for
 * `stuckMs`, or the limits.
 */
export async function playToTheEnd(seats: [Seat, Seat], opts: DuelOptions = {}): Promise<void> {
  const stuckMs = opts.stuckMs ?? 25_000;
  const stopAt = Date.now() + (opts.limitMs ?? 12 * 60_000);
  const maxTurns = opts.maxTurns ?? 80;
  let changedAt = Date.now();
  for (;;) {
    if (seats.every((s) => s.result !== null)) return;
    if (Date.now() > stopAt) throw new Error(`no natural end within ${(opts.limitMs ?? 12 * 60_000) / 1000} s`);
    const shown: Array<GameView | null> = [];
    let acted = false;
    for (const seat of seats) {
      if (seat.result !== null) {
        shown.push(null);
        continue;
      }
      const page = seat.page();
      const snap = await snapshot(page);
      const g = snap.screen === 'game' ? snap.game : null;
      shown.push(g);
      if (!g) continue;
      if (g.overlays.win) {
        seat.result = g.overlays.win.result;
        changedAt = Date.now();
        continue;
      }
      if (g.overlays.other.length > 0) {
        throw new Error(`${seat.name}: unexpected overlay ${g.overlays.other.map((o) => `${o.id} "${o.title}"`).join(', ')}`);
      }
      if (g.turn && g.turn !== seat.turn) {
        seat.turns++;
        seat.turn = g.turn;
        seat.mem = newTurnMemory();
        if (seat.turns > maxTurns) throw new Error(`no natural end after ${maxTurns} turns`);
      }
      const key = stateKey(g);
      if (key !== seat.lastKey) {
        seat.lastKey = key;
        seat.tried = new Set();
        changedAt = Date.now();
      }
      const action = decideOnline(g, seat.mem).find((a) => !seat.tried.has(a.key));
      if (!action) continue;
      seat.tried.add(action.key);
      if (!(await perform(page, action))) {
        seat.missed++;
        continue;
      }
      action.remember?.(seat.mem);
      seat.inputs++;
      acted = true;
      // The move comes back from the database: wait for this screen to change (or give up
      // after a while: a refused move only shows a toast).
      const waitUntil = Date.now() + 3_000;
      while (Date.now() < waitUntil) {
        const after = await snapshot(page);
        if (after.screen !== 'game' || !after.game || stateKey(after.game) !== key) break;
        await sleep(40);
      }
    }
    await opts.between?.(shown);
    if (Date.now() - changedAt > stuckMs) {
      throw new Error(`nothing changed on either screen for ${stuckMs / 1000} s: ${seats.map((s) => `${s.name} ${s.lastKey.slice(0, 400)}`).join(' | ')}`);
    }
    if (!acted) await sleep(100);
  }
}
