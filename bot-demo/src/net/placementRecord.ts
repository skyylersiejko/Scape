// A placement game against Willow as this device keeps it (N20.10; docs/multiplayer/CONTRACT.md §6.12, §9): for which
// account, the time of its ticket rk/wt/{uid}, when it began and ended, and how. No Firebase: the lobby notes the game
// when its ticket is made (willowPlacement.ts), the Willow route plays it offline (parts/willow.ts), and back in
// the lobby it is counted when it was played to its end, won or lost. One game at a time: a new one takes the place
// of the one before.
import type { Uid } from '../game/actions/types';
import { isCount, isObject } from './rows';
import type { KeyValueStore } from './store';

/** In localStorage, as JSON. */
export const DEVICE_PLACEMENT_KEY = 'scape_placement_v1';

/** How the game ended: a win or a loss counts; a concede, or a game left before its end, doesn't. */
export type PlacementEnd = 'won' | 'lost' | 'conceded' | 'left';
const ENDS: readonly PlacementEnd[] = ['won', 'lost', 'conceded', 'left'];

export interface PlacementRecord {
  /** The account it counts for. */
  readonly of: Uid;
  /** rk/wt/{of}/at: when its ticket was made, server time. The count needs that same ticket. */
  readonly at: number;
  /** When the game began here, this device's clock; null until the Willow route has opened it. */
  readonly start: number | null;
  /** When and how it ended; both null while it is played. */
  readonly end: number | null;
  readonly how: PlacementEnd | null;
}

/** The record, or null when there is none or it isn't one. */
export function readPlacement(store: KeyValueStore | null): PlacementRecord | null {
  let raw: unknown;
  try {
    raw = JSON.parse(store?.getItem(DEVICE_PLACEMENT_KEY) ?? 'null');
  } catch {
    return null;
  }
  if (!isObject(raw)) return null;
  const { of, at, start, end, how } = raw;
  if (typeof of !== 'string' || of === '' || !isCount(at)) return null;
  if (!(start === null || isCount(start)) || !(end === null || isCount(end))) return null;
  const ended = ENDS.find((e) => e === how) ?? null;
  if ((end === null) !== (ended === null) || (end !== null && start === null)) return null;
  return { of, at, start, end, how: ended };
}

function write(store: KeyValueStore | null, record: PlacementRecord): void {
  try {
    store?.setItem(DEVICE_PLACEMENT_KEY, JSON.stringify(record));
  } catch (error) {
    console.warn('[scape] the placement game could not be noted on this device:', error); // storage full or off
  }
}

/** The ticket of `of` was made at `at`: the game waits for the Willow route. */
export function notePlacement(store: KeyValueStore | null, of: Uid, at: number): void {
  write(store, { of, at, start: null, end: null, how: null });
}

/** The Willow route opens the game that waits, once: the record, or null when no game waits. */
export function beginPlacement(store: KeyValueStore | null, now: number = Date.now()): PlacementRecord | null {
  const record = readPlacement(store);
  if (record === null || record.start !== null) return null;
  const begun: PlacementRecord = { ...record, start: now };
  write(store, begun);
  return begun;
}

/** A game was noted and hasn't begun: the Willow route may open it. */
export function placementWaits(store: KeyValueStore | null): boolean {
  const record = readPlacement(store);
  return record !== null && record.start === null;
}

/** The game that is being played ends, once: what came first is kept. */
export function endPlacement(store: KeyValueStore | null, how: PlacementEnd, now: number = Date.now()): void {
  const record = readPlacement(store);
  if (record === null || record.start === null || record.end !== null) return;
  write(store, { ...record, end: now, how });
}

/**
 * How a game ended for `player`, from its gameOver (game/events.ts): no winner is a game called off; the player's own
 * concede (the owner: "a game you leave or concede doesn't count") is the one way to lose that doesn't count.
 */
export function placementEndOf(winner: string | null, why: string, player: Uid): PlacementEnd {
  if (winner === null) return 'left';
  if (winner === player) return 'won';
  return why === 'concede' ? 'conceded' : 'lost';
}

/** It was played to its end: it counts as a placement game. */
export function placementCounts(record: PlacementRecord): boolean {
  return record.how === 'won' || record.how === 'lost';
}

export function clearPlacement(store: KeyValueStore | null): void {
  try {
    store?.removeItem(DEVICE_PLACEMENT_KEY);
  } catch {
    // nothing to do: what is left over is never counted without its ticket
  }
}
