// Both sides of an online match played through the UI by the Willow suite's scripted
// player (sp/willow/policy.ts), each reading only its own page through the Willow DOM
// probe (sp/willow/probe.ts). Not a test file.
//
// Differences from the Willow driver (sp/willow/driver.ts): real time instead of a paused
// clock (the server stamps every move, and the clocks run on its time), two pages, and
// the moves come back from the database, so after each input the driver waits for that
// page's screen to change before deciding again. The policy is used as it is, plus three
// online rules (decideOnline): a priority window on the opponent's turn waits on this page
// (locally Willow's own driver answered it), so the player passes; the final-blow popup
// (#final-blow-overlay, the owner's 0 WP rules), shown only to a player at zero who may
// still strike, is answered with its strike (#final-blow-strike), or with Accept defeat
// (#final-blow-decline) when it offers none; and the message of what happened, which stands
// aside, is read once no window lies over it. After a strike the striker holds
// priority over its blow and passes as on any stack (the policy's stack rule).
import type { Page } from 'playwright-core';
import { clickInBox, clickVisible } from '../lib/input.ts';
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

/** The final-blow popup's two buttons (#final-blow-overlay in GameScreen). */
const FINAL_BLOW_STRIKE = 'final-blow-strike';
const FINAL_BLOW_DECLINE = 'final-blow-decline';
const STRIKE: Action = {
  key: `click #${FINAL_BLOW_STRIKE}`, label: 'strike the final blow', selector: `#${FINAL_BLOW_STRIKE}`, how: 'click',
};
const DECLINE: Action = {
  key: `click #${FINAL_BLOW_DECLINE}`, label: 'accept defeat', selector: `#${FINAL_BLOW_DECLINE}`, how: 'click',
};

/**
 * Whether the final-blow popup is up on this page. The probe knows the overlay but reads
 * no field for it, so its buttons tell (`buttons` lists the visible ones).
 */
export function finalBlowShown(v: GameView): boolean {
  return v.buttons[FINAL_BLOW_STRIKE] !== undefined || v.buttons[FINAL_BLOW_DECLINE] !== undefined;
}

/** The popup's answer: its strike when it offers one, else Accept defeat. */
function finalBlowAnswer(v: GameView): Action[] {
  const strike = v.buttons[FINAL_BLOW_STRIKE];
  if (strike && !strike.disabled) return [STRIKE];
  const decline = v.buttons[FINAL_BLOW_DECLINE];
  return decline && !decline.disabled ? [DECLINE] : [];
}

const isFinalBlowAnswer = (a: Action): boolean => a.key === STRIKE.key || a.key === DECLINE.key;

/**
 * The scripted player's candidates for one online side, best first. The final-blow popup
 * holds the only moves left to its player, so it is answered before anything the policy
 * would do (a turn popup drawn with it is dismissed next, in case it lies on top). On the
 * opponent's turn, a priority window the policy has no answer for (Pass Priority offered,
 * no stack decision, no overlay) is passed, as Willow's local driver did for the player.
 */
export function decideOnline(v: GameView, mem: TurnMemory): Action[] {
  const o = v.overlays;
  const window = Boolean(o.turnPopup || o.win || o.damageChoice || o.target || o.ancientChoice || o.waspPayment
    || o.waspDiscard || o.ritualTarget || o.other.length > 0) || finalBlowShown(v);
  // The message of what happened stands aside online, under every other window (`aside` in board/popups.ts).
  const told = o.told !== null && !window;
  const actions = decide(told ? v : { ...v, overlays: { ...o, told: null } }, mem, DEFAULT_POLICY_OPTIONS);
  if (!o.win && finalBlowShown(v)) return [...finalBlowAnswer(v), ...(o.turnPopup ? actions : [])];
  if (actions.length > 0) return actions;
  const pass = v.buttons['btn-pass-priority'];
  if (!window && v.turn !== 'you' && v.priority === 'you' && pass && !pass.disabled) return [PASS];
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
  /** Whose turn the page showed last ('you' / 'them'), to start a new turn memory. */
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

/**
 * How long a click may wait for its element. Not longer: a click that waits lands on whatever the
 * board shows next (an automatic pass, the opponent's move), and so answers a decision it never
 * saw (reports/autopass.md, "Failures on the way"). Given up, the board is looked at again.
 */
export const CLICK_MS = 300;

async function perform(page: Page, action: Action): Promise<boolean> {
  if (action.selector.includes('.btn-ancient-choice')) await sleep(600); // that window takes no press in its first half second
  try {
    await page.mouse.move(0, 0);
    await clickVisible(page.locator(action.selector), {
      timeout: CLICK_MS,
      button: action.how === 'rightclick' ? 'right' : 'left',
    });
    return action.then ? await clickInBox(page, action.then, CLICK_MS) : true;
  } catch {
    // Redrawn or gone between the probe and the click (the opponent moved): decide again.
    return false;
  }
}

/** What a seat's page showed last, as far as a player who does nothing would have to answer it. */
function stuckAt(seat: Seat): string {
  if (seat.lastKey === '') return `${seat.name} (no board yet)`;
  const { turn, phase, priority, stack, overlays, buttons, hand } = JSON.parse(seat.lastKey) as GameView;
  const open = Object.entries(overlays).filter(([, value]) => (Array.isArray(value) ? value.length > 0 : value !== null));
  return `${seat.name} ${JSON.stringify({
    turn, phase, priority, stack: stack.map((e) => `${e.owner}: ${e.card}`), open: Object.fromEntries(open), buttons: Object.keys(buttons), hand: hand.map((c) => c.name), missed: seat.missed,
  })}`;
}

export interface DuelOptions {
  /** Called once per loop with both seats' latest views (e.g. to reload a page once). */
  readonly between?: (views: Array<GameView | null>) => Promise<void>;
  /** Fail when nothing changes on either screen for this long (a turn clock is a minute). */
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
        // Nothing was clicked: look at the board again, where the same action may be offered again.
        seat.tried.delete(action.key);
        seat.missed++;
        continue;
      }
      action.remember?.(seat.mem);
      seat.inputs++;
      acted = true;
      // The move comes back from the database: wait for this screen to change (or give up
      // after a while: a refused move only shows a toast). A final-blow answer can be
      // several moves (the strike's harvests, then its casts): wait until the popup is gone,
      // so it is never answered twice.
      const answer = isFinalBlowAnswer(action);
      const waitUntil = Date.now() + (answer ? 10_000 : 3_000);
      while (Date.now() < waitUntil) {
        const after = await snapshot(page);
        if (after.screen !== 'game' || !after.game) break;
        if (answer ? !finalBlowShown(after.game) || after.game.overlays.win !== null : stateKey(after.game) !== key) break;
        await sleep(40);
      }
    }
    await opts.between?.(shown);
    if (Date.now() - changedAt > stuckMs) {
      throw new Error(`nothing changed on either screen for ${stuckMs / 1000} s: ${seats.map(stuckAt).join(' | ')}`);
    }
    if (!acted) await sleep(100);
  }
}
