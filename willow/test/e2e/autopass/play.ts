// Two people at their boards for the auto-pass suite, and what the match's log says about
// them afterwards. Not a test file.
//
// Each page is played by the Willow suite's scripted player with its online rules
// (sp/willow/policy.ts, mp/duel.ts), from its own screen only. That player keeps most spells
// in hand, so they nearly always have an answer. An eager one casts every spell before they
// pass or go on, and soon has none. Other than in the mp suites both play at the same time,
// and neither is in a hurry: they look at a window for PATIENCE_MS before they pass it by
// hand, also at the one before their own attackers, whose button says where the pass leads. Who pressed what is written down, so nothing has to be guessed from times.
import type { Page } from 'playwright-core';
import type { GameState } from '../../../src/types';
import type { GameAction, Uid } from '../../../src/game/actions/types.ts';
import { stopReasons, type ResponseReason } from '../../../src/game/legal.ts';
import { getPending } from '../../../src/game/pending.ts';
import { applyAction } from '../../../src/game/reducer.ts';
import { nothingNew } from '../../../src/match/autoPassSetting.ts';
import { LIMITS } from '../../../src/net/contract.ts';
import { clickInBox, clickVisible } from '../lib/input.ts';
import { decideOnline, finalBlowShown, snapshot, stateKey } from '../mp/duel.ts';
import { matchView, sleep, type Namespace, type Player } from '../mp/harness.ts';
import { rebuild } from '../mp/replay.ts';
import { newTurnMemory, type Action } from '../sp/willow/policy.ts';
import type { GameView } from '../sp/willow/probe.ts';

export const PATIENCE_MS = 1_800;
/** A click is given up after this long. Its button is gone then, and if it comes back it belongs to another state. */
const CLICK_MS = 300;
/** A press this long after an automatic pass would still hit what the board shows next. */
const LATE_MS = 350;
const WINDOWS = ['stack', 'predamage', 'respond', 'blocks'];
const PASS_BUTTONS = ['#btn-pass-priority', '#btn-pass-in-stack', '#btn-done-blocks'];
const GO_ON_BUTTONS = ['#btn-next-phase', '#btn-end-turn'];

/**
 * Installed in every page (context.addInitScript): notes each automatic pass as its notice
 * comes up, with the middle of every pass button there was just before. The notice that a missed
 * deadline has paused auto-pass is no pass.
 */
export const WATCH_SCRIPT = `
  window.__autoPassed = [];
  let places = [];
  setInterval(() => {
    const buttons = [...document.querySelectorAll('${PASS_BUTTONS.join()}')].map((b) => b.getBoundingClientRect()).filter((box) => box.width > 0);
    if (buttons.length > 0) places = buttons.map((box) => [box.left + box.width / 2, box.top + box.height / 2]);
    const notice = document.getElementById('auto-pass-notice');
    if (!notice || notice.dataset.watched) return;
    notice.dataset.watched = 'yes';
    new MutationObserver(() => {
      if (notice.textContent && !notice.textContent.startsWith('Auto-pass paused')) {
        window.__autoPassed.push({ at: Date.now(), text: notice.textContent, places });
      }
    }).observe(notice, { childList: true });
  }, 50);
`;

interface AutoPassed {
  readonly at: number;
  readonly text: string;
  readonly places: Array<[number, number]>;
}

export interface Person {
  readonly player: Player;
  /** Casts every spell before they pass or go on. */
  readonly eager: boolean;
  /** Right after every automatic pass they press Space, and where the pass button was: they were about to. */
  readonly late: boolean;
  result: 'victory' | 'defeat' | 'unknown' | null;
  /** Every click the page took, the turn popup's Okay included. */
  clicks: number;
  /** The seq of the state they last clicked in. */
  acted: number;
  /** The seqs of the windows they passed by hand. */
  readonly passed: number[];
  /** The seqs of the states in which they pressed too late. */
  readonly pressedLate: number[];
  /** The notices that came up. */
  readonly notices: string[];
}

export const person = (player: Player, { eager = false, late = false } = {}): Person =>
  ({ player, eager, late, result: null, clicks: 0, acted: -1, passed: [], pressedLate: [], notices: [] });

/** Plays both boards until both show the end of the game, or until `enough()`, which is asked again and again meanwhile. */
export async function playTogether(people: readonly [Person, Person], enough: () => Promise<boolean> = async () => false): Promise<void> {
  let stop = false;
  const watch = async () => {
    while (!stop && people.some((p) => p.result === null)) {
      if (await enough()) stop = true;
      else await sleep(50);
    }
  };
  const all = await Promise.allSettled([...people.map((p) => playOne(p, () => stop)), watch()].map((part) => part.catch((error: unknown) => {
    stop = true;
    throw error;
  })));
  for (const part of all) if (part.status === 'rejected') throw part.reason;
}

async function playOne(p: Person, over: () => boolean): Promise<void> {
  const { page } = p.player;
  let memory = newTurnMemory();
  let turn: string | null = null;
  let key = '';
  let since = 0;
  let tried = new Set<string>();
  for (let changed = Date.now(); !over();) {
    await automaticPasses(p);
    const g = await look(page);
    if (g?.overlays.win) {
      p.result = g.overlays.win.result;
      return;
    }
    if (g && g.overlays.other.length > 0) throw new Error(`${p.player.name}: unexpected overlay ${JSON.stringify(g.overlays.other)}`);
    if (g && stateKey(g) !== key) {
      key = stateKey(g);
      since = changed = Date.now();
      tried = new Set();
      if (g.turn !== turn) {
        turn = g.turn;
        memory = newTurnMemory();
      }
    }
    if (Date.now() - changed > 60_000) throw new Error(`${p.player.name}: nothing changed for a minute: ${key.slice(0, 400)}`);
    const usual = g ? decideOnline(g, memory) : [];
    const action = (g && p.eager ? eagerly(g, usual) : usual).find((a) => !tried.has(a.key));
    const isPass = action !== undefined && (PASS_BUTTONS.includes(action.selector) || (g?.phase === 'COMBAT · PRE' && action.selector === '#btn-next-phase'));
    if (!g || !action || (isPass && Date.now() - since < PATIENCE_MS)) {
      await sleep(40);
      continue;
    }
    tried.add(action.key);
    if (action.selector.includes('.btn-ancient-choice')) await sleep(600); // that window takes no press in its first half second
    const seq = Number((await matchView(page)).seq);
    if (!(await click(page, action))) {
      tried.delete(action.key); // redrawn under the pointer: look again
      continue;
    }
    action.remember?.(memory);
    p.clicks++;
    p.acted = seq;
    if (isPass) p.passed.push(seq);
    // The move comes back from the database, also when all that shows at first is a popup closing.
    // A final blow can be several moves: until its popup is gone.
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
  return screen === 'game' && game ? withOwners(game) : null;
}

/** Online the stack popup names the opponent, where the probe looks for "(WILLOW)". Without this nobody would ever cast a Cancel. */
const withOwners = (g: GameView): GameView => ({
  ...g, stack: g.stack.map((entry) => (entry.owner ? entry : { ...entry, owner: 'them', card: entry.card.replace(/ \([^()]*\)$/, '') })),
});

/** `usual` for a player who first casts every spell they can afford: Cancel on whatever the opponent has put on the stack, the others any time. */
function eagerly(g: GameView, usual: Action[]): Action[] {
  const last = usual.findIndex((a) => [...GO_ON_BUTTONS, ...PASS_BUTTONS].includes(a.selector));
  if (last < 0 || finalBlowShown(g) || g.priority !== 'you') return usual;
  const theirs = g.stack.find((entry) => entry.top)?.owner === 'them';
  const spells = g.hand.filter((c) => c.type === 'spell' && (c.def !== 'cancel' || theirs) && (g.you.wp ?? 0) > (c.cost ?? 99));
  return [...usual.slice(0, last), ...spells.map((c): Action => ({
    key: `spend ${c.id}`, label: `cast ${c.name}`, selector: `#hand-cards .hand-card[data-id="${c.id}"]`, how: 'click',
  })), ...usual.slice(last)];
}

async function click(page: Page, action: Action): Promise<boolean> {
  try {
    await page.mouse.move(0, 0);
    await clickVisible(page.locator(action.selector), {
      timeout: CLICK_MS, button: action.how === 'rightclick' ? 'right' : 'left',
    });
    return action.then ? await clickInBox(page, action.then, CLICK_MS) : true;
  } catch {
    return false;
  }
}

/** Takes note of the automatic passes since the last look, and presses too late after each, if `p` does. */
async function automaticPasses(p: Person): Promise<void> {
  const { page } = p.player;
  const passes = await page.evaluate(() => (window as unknown as { __autoPassed?: AutoPassed[] }).__autoPassed?.splice(0) ?? []);
  p.notices.push(...passes.map((pass) => pass.text));
  const last = passes.at(-1);
  if (!p.late || !last || Date.now() - last.at > LATE_MS) return;
  const seq = Number((await matchView(page)).seq);
  if (seq === p.acted) return; // quicker than this look: they have already made their next move
  await page.keyboard.press('Space');
  for (const [x, y] of last.places) await page.mouse.click(x, y);
  if (Date.now() - last.at > LATE_MS + 100) return; // this computer was busy: not a late press any more
  p.pressedLate.push(seq);
  await sleep(last.at + 700 - Date.now()); // and then nothing, so that whatever it did shows
}

// ── What the log says ─────────────────────────────────────────────────────────

/** One move of the log and what it answered. */
export interface Answered {
  readonly seq: number;
  readonly by: Uid;
  readonly t: GameAction['t'];
  /** Server time since the move before it. */
  readonly after: number;
  /** The state it was made in. */
  readonly before: GameState;
  /** The window it answered, when the game waited on this player in one. */
  readonly window: string | null;
  /** Why auto-pass must leave it to them: nothing here means it may pass. */
  readonly reasons: readonly (ResponseReason | 'a deadline missed before')[];
  /** There was nothing in it that they hadn't seen: auto-pass goes on at once then, and doesn't say so. */
  readonly quiet: boolean;
}

/** The match's log as the server has it, played again in the reducer. */
export async function readLog(ns: Namespace, mid: string): Promise<Answered[]> {
  const { start, replayed } = await rebuild(mid, await ns.match(mid), LIMITS);
  if (replayed.finding) throw new Error(`match ${mid}: ${JSON.stringify(replayed.finding)}`);
  let state = start.state;
  let at = start.at;
  return replayed.moves.map((move) => {
    const before = state;
    const wait = getPending(before);
    const window = wait && WINDOWS.includes(wait.kind) && move.by === wait.actors[0] ? wait.kind : null;
    const applied = applyAction(before, move.by, move.action, { now: move.at, online: true });
    if (!applied.ok) throw new Error(`match ${mid}, seq ${move.seq}: ${applied.reason}`);
    const after = move.at - at;
    state = applied.state;
    at = move.at;
    const missed = (before.timeouts?.[move.by] ?? 0) > 0;
    return {
      seq: move.seq, by: move.by, t: move.action.t, after, before, window,
      reasons: missed ? ['a deadline missed before'] : stopReasons(before, move.by, { now: move.at, online: true }),
      quiet: nothingNew(before, move.by),
    };
  });
}
