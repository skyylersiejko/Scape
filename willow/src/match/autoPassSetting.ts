// Auto-pass: with nothing to do in a window the game passes for the player (game/legal.ts stopReasons), online
// (online/autopass.ts) and against Willow (local/WillowDriver.ts). Here is its setting on this device, how long a
// window stays on the screen first, and which windows are not even shown (goesBy). It is on until it is switched
// off; off, the game stops at every step in which the player has priority.
import type { GameState } from '../types';
import type { Uid } from '../game/actions/types';
import { isQuiet, stopReasons, type LegalCtx } from '../game/legal';
import { browserStore, memoryStore, type KeyValueStore } from '../net/store';

/** From the moment a window comes on the screen until the game passes it: time to see what the opponent did. */
export const AUTO_PASS_DELAY_MS = 800;
/** The same where there is nothing new to see (nothingNew): a turn has several such windows. */
export const QUIET_PASS_DELAY_MS = 150;
/** A window that should go by (goesBy) and is still there after this long waits for the player after all: its pass was refused, or never sent. */
export const PASS_OVERDUE_MS = 2_000;

export const AUTO_PASS_STORAGE_KEY = 'scape.autopass.v1';

/** Where nothing can be stored it lasts until the page is closed. */
const pageStore = memoryStore();
const deviceStore = (): KeyValueStore => browserStore() ?? pageStore;
/** What a store refused to keep (full or blocked) lasts as long. By the store it was meant for: null is this device's. */
const unsaved = new Map<KeyValueStore | null, AutoPassSetting>();

export interface AutoPassSetting {
  readonly on: boolean;
  /**
   * The player knows of it: they read the words beside the switch of an online match, or used a switch. 'willow': they
   * only read the window of a game against Willow, which names the switch in the settings. Online there is none there.
   */
  readonly explained: boolean | 'willow';
}

/**
 * The setting as it is now: on, unless it was switched off here. Whoever needs it reads it then, and keeps no copy, or
 * the board and the automatic pass would go by two settings. Anything unreadable counts as nothing stored.
 */
export function readAutoPass(store: KeyValueStore | null = null): AutoPassSetting {
  const kept = unsaved.get(store);
  if (kept) return kept;
  let saved: Partial<AutoPassSetting> | null = null;
  try {
    saved = JSON.parse((store ?? deviceStore()).getItem(AUTO_PASS_STORAGE_KEY) ?? 'null') as Partial<AutoPassSetting> | null;
  } catch {
    // not ours, or storage is blocked
  }
  const explained = saved?.explained;
  return { on: saved?.on !== false, explained: explained === true || explained === 'willow' ? explained : false };
}

export function writeAutoPass(setting: AutoPassSetting, store: KeyValueStore | null = null): void {
  unsaved.delete(store);
  try {
    (store ?? deviceStore()).setItem(AUTO_PASS_STORAGE_KEY, JSON.stringify(setting));
  } catch {
    unsaved.set(store, setting);
  }
}

/**
 * The viewer may have gone: they have missed a deadline and not acted since (state.timeouts), and by then the
 * game had asked them for as long as their whole time in a turn of the other player (idle, game/clock.ts).
 * Online auto-pass passes none of their windows until they act by hand. Somebody whose time ran out while they
 * were playing is only slow: without auto-pass the next turn would stand still in its first window.
 */
export function missedDeadline(state: GameState | null, viewer: Uid): boolean {
  if (!state?.timeouts?.[viewer]) return false;
  const clock = state.clocks?.[viewer];
  const cfg = state.cfg?.clock;
  return !clock || !cfg || clock.idle >= cfg.answerMs;
}

/** In the window that waits for `uid` there is nothing they haven't seen: it goes by as a rule, or it opened with a card that they cast themselves. */
export function nothingNew(state: GameState, uid: Uid): boolean {
  const last = state.stackHistoryPlays.at(-1);
  return isQuiet(state, uid) || (last !== undefined && last.playerId === uid && last.id === state.stack.at(-1)?.id);
}

/**
 * The window that waits for `uid` goes by without them: one that goes by as a rule, with nothing to do in it, and
 * auto-pass is on. The board shows it as one that is not theirs, or its buttons would come and go at once.
 */
export function goesBy(state: GameState, uid: Uid, ctx: LegalCtx): boolean {
  return isQuiet(state, uid) && readAutoPass().on && !(ctx.online && missedDeadline(state, uid))
    && state.priorityPlayer === uid && stopReasons(state, uid, ctx).length === 0;
}
