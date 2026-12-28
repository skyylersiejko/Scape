// The decisions of a game against Willow, for her study after it (game/lineage/study.ts): the player's, grouped as
// her own plans are (a card with what it begins, landscapes given up one after another, the attackers when the step
// moves on, the blocks when they are finished), and hers where she played a lesson (the driver says so). Kept in
// memory only, and dropped with the study.
//
// Not studied: the choice of the first Ancient, the turn's own steps, the final blow, the damage choice, a concession
// or a claim; a decision taken back (ritualRemove, cancelRitualTarget) is dropped.
import type { GameState } from '../../types';
import type { GameAction, Uid } from '../../game/actions/types';
import { getPlayerState } from '../../game/engine';
import type { Decision } from '../../game/lineage/study';
import { decisionKind, type DecisionKind } from '../../game/lineage/situation';
import type { MatchUpdate } from '../MatchController';

/** The most decisions a game keeps. */
export const TAPE_MAX = 200;

/** What follows a move within the same decision: a ritual's steps, its target, a new Ancient, the next landscape given up. */
const FOLLOWS: ReadonlySet<GameAction['t']> = new Set<GameAction['t']>(['ritualAdd', 'ritualDraw', 'ritualForm', 'resolveRitualTarget', 'reselectAncient']);
/** Moves that take a decision back. */
const TAKEN_BACK: ReadonlySet<GameAction['t']> = new Set<GameAction['t']>(['ritualRemove', 'cancelRitualTarget']);

interface Open {
  readonly before: GameState;
  readonly kind: DecisionKind;
  readonly moves: GameAction[];
}

export interface TapeSource {
  readonly state: GameState;
  subscribe(listener: (update: MatchUpdate) => void): () => void;
}

export class GameTape {
  readonly decisions: Decision[] = [];
  private last: GameState;
  private open: Open | null = null;
  private readonly off: () => void;

  constructor(source: TapeSource, readonly player: Uid) {
    this.last = source.state;
    this.off = source.subscribe(update => this.hear(update));
  }

  /** Willow played a lesson here: `moves` from `before`, instead of `own`. */
  lessonPlayed(before: GameState, by: Uid, moves: readonly GameAction[], lesson: NonNullable<Decision['lesson']>): void {
    const kind = decisionKind(before, by);
    if (kind !== null) this.keep({ before, by, kind, moves, lesson });
  }

  /** The game is over, or left: what is open is closed, and nothing more is heard. */
  stop(): void {
    this.close();
    this.off();
  }

  private keep(decision: Decision): void {
    if (this.decisions.length < TAPE_MAX) this.decisions.push(decision);
  }

  private close(): void {
    const open = this.open;
    this.open = null;
    if (!open || open.moves.length === 0) return;
    this.keep({ before: open.before, by: this.player, kind: open.kind, moves: open.moves });
  }

  private hear({ state, move }: MatchUpdate): void {
    const before = this.last;
    this.last = state;
    if (!move) return; // a snapshot: no move of anybody's
    const { by, action } = move;
    if (by !== this.player) {
      this.close();
      return;
    }
    if (TAKEN_BACK.has(action.t)) {
      this.open = null;
      return;
    }
    const open = this.open;
    if (open && this.inStep(open, before, action)) return;
    if (open && (FOLLOWS.has(action.t) || (action.t === 'sacrificeLandscape' && open.moves.at(-1)?.t === 'sacrificeLandscape'))) {
      open.moves.push(action);
      return;
    }
    this.close();
    const kind = decisionKind(before, this.player);
    if (kind === null) return;
    const step = kind === 'k' || kind === 'b';
    this.open = { before, kind, moves: step ? [] : [action] };
    // The attackers' or the blocks' step begins here; what it comes to is taken when it ends.
    if (step) this.inStep(this.open, before, action);
  }

  /** Whether `action` belongs to the open attackers' or blocks' step; the step's end closes it with what stands then. */
  private inStep(open: Open, before: GameState, action: GameAction): boolean {
    const me = getPlayerState(before, this.player);
    // A pass, with Space, ends either step as its button does (actions/priority.ts).
    const pass = action.t === 'passPriority';
    if (open.kind === 'k' && (pass || action.t === 'declareAttackers' || action.t === 'advancePhase')) {
      if (action.t !== 'declareAttackers') {
        if (me.attackers.length > 0) open.moves.push({ t: 'declareAttackers', cardIds: [...me.attackers], on: true });
        open.moves.push({ t: 'advancePhase' });
        this.close();
      }
      return true;
    }
    if (open.kind === 'b' && (pass || action.t === 'declareBlockers' || action.t === 'withdrawBlockers' || action.t === 'finishBlocks')) {
      if (pass || action.t === 'finishBlocks') {
        const pairs = Object.entries(me.blockers) as Array<[string, string]>;
        if (pairs.length > 0) open.moves.push({ t: 'declareBlockers', pairs });
        open.moves.push({ t: 'finishBlocks' });
        this.close();
      }
      return true;
    }
    return false;
  }
}
