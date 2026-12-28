// The log of an online match, as tests read and write it (not a test file).
import type { ActionType, GameAction, Uid } from '../../src/game/actions/types';
import { stateDigest, toActOf } from '../../src/match/online/moves';
import { actionEntries, headAfter, headAtStart, type ActionEntry, type MatchHead, type MoveWrite, type Seat } from '../../src/net/contract';
import type { GameState } from '../../src/types';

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

/** The head that is stored after these moves on `start`, as their writers' clients put it. `at`: the time that the server gave a move. */
export const headOfLog = (start: GameState, writes: ReadonlyArray<Pick<MoveWrite, 'seq' | 'by' | 'toAct' | 'h'>>, at: (seq: number) => number): MatchHead => {
  const began = start.deadline?.since ?? 0;
  return writes.reduce<MatchHead>(
    (head, write) => headAfter({ meta: { a: start.player1, b: start.player2 }, head }, write, at(write.seq)),
    headAtStart<number>(start.player2, toActOf(start), stateDigest(start), began, began),
  );
};

export const actionOf = (entry: Pick<ActionEntry, 'a'>): GameAction => JSON.parse(entry.a) as GameAction;

/** The moves of matches/{mid}/actions in seq order. */
export const movesOf = (meta: { readonly a: Uid; readonly b: Uid }, actions: unknown): StoredMove[] =>
  (actionEntries(actions) as Array<[number, ActionEntry]>).map(([n, entry]) => {
    const action = actionOf(entry);
    return { n, by: meta[entry.by], t: action.t, action, at: entry.at, h: entry.h };
  });
