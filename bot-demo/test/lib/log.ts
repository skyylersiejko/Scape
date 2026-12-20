// The log of an online match, as tests read and write it (not a test file).
import type { ActionType, GameAction, Uid } from '../../src/game/actions/types';
import { actionEntries, type ActionEntry, type Seat } from '../../src/net/contract';

/** One stored move in full: its seq, its player and its kind are in the entry only as its key, a seat and the beginning of `a`. */
export interface StoredMove {
  readonly n: number;
  readonly by: Uid;
  readonly t: ActionType;
  readonly action: GameAction;
  readonly at: number;
  readonly h: string;
}

/** The seat that an entry names for `uid`, in a match that `a` made. */
export const seatOf = (a: Uid, uid: Uid): Seat => (uid === a ? 'a' : 'b');

export const actionOf = (entry: Pick<ActionEntry, 'a'>): GameAction => JSON.parse(entry.a) as GameAction;

/** The moves of matches/{mid}/actions in seq order. */
export const movesOf = (meta: { readonly a: Uid; readonly b: Uid }, actions: unknown): StoredMove[] =>
  (actionEntries(actions) as Array<[number, ActionEntry]>).map(([n, entry]) => {
    const action = actionOf(entry);
    return { n, by: meta[entry.by], t: action.t, action, at: entry.at, h: entry.h };
  });
