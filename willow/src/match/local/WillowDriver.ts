// Willow's side of a local game, and its clock. After every move the game is asked whom it waits
// for (getPending): Willow makes her next moves once she has thought for a moment, and when the
// player's time has run out it is claimed for them. One timer serves for both, so nothing is
// waited for twice and nothing is left waiting.
//
// It works on the controller alone. The screen hears of Willow's moves as it hears of every other
// one (MatchController.subscribe), shows the `countdown`, and says when the game stands still.
// Online there is no Willow and no local clock, so no driver.
import type { GameDeadline, GameState, PendingKind } from '../../types';
import type { GameAction, Uid } from '../../game/actions/types';
import { willowsChoice, willowsMoves, type WillowChoice } from '../../game/ai';
import type { Lineage } from '../../game/lineage/store';
import { responseReasons } from '../../game/legal';
import { EARLY_AUTO_MS, getPending, timerFor, type Pending } from '../../game/pending';
import type { LocalController } from '../LocalController';
import type { GameClock } from './clock';

/** Willow's seat in a local game. */
export const WILLOW_UID = 'willow_opponent';

/** How long Willow takes for a move of her own turn: the player can follow each of them. */
const MOVE_MS = 400;
/** ... and for an answer: the player sees that she could have one. */
const ANSWER_MS = 1200;
const ANSWERS: ReadonlySet<PendingKind> = new Set<PendingKind>(['stack', 'predamage', 'respond', 'finalBlow', 'blocks', 'recycle']);

/** A shorter wait isn't counted down: it is over before anybody reads a number. */
const SHORT_MS = 1000;

/** What Willow has learned from the player, while learning is on (local/learning.ts): she plays its lessons. */
export interface WillowLessons {
  readonly lineage: Lineage;
  /** She played a lesson: from `before`, `moves` instead of her own. The game's tape keeps it for her check after the game. */
  readonly played?: (before: GameState, by: Uid, moves: readonly GameAction[], lesson: NonNullable<WillowChoice['lesson']>) => void;
}

export class WillowDriver {
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** What the game waits for, and until when: then Willow moves, or the player's time is up. */
  private wait: GameDeadline | null = null;
  /** What was left of the wait when the game was stopped. Null while it goes on. */
  private left: number | null = null;
  /** What the screen counts down. */
  countdown: GameDeadline | null = null;
  /** The wait is the player's answer before Willow's attackers with nothing to play: it passes by itself. */
  private passing = false;

  constructor(
    private readonly ctl: LocalController,
    private readonly clock: GameClock,
    private readonly lessons?: WillowLessons,
  ) {
    this.next();
  }

  /** The game has moved, or begins: what does it wait for now? */
  next(): void {
    const pending = getPending(this.ctl.state);
    this.passing = pending !== null && this.passesItself(pending);
    const ms = pending && this.time(pending);
    this.wait = pending && ms !== null ? { ...pending, at: this.ctl.now() + ms } : null;
    this.countdown = ms !== null && ms > SHORT_MS ? this.wait : null;
    if (this.left !== null) this.left = ms ?? 0;
    this.arm();
  }

  /** The game stands still: nobody moves, and nobody's time runs. */
  pause(): void {
    if (this.left !== null) return;
    this.left = this.wait ? this.wait.at - this.ctl.now() : 0;
    this.arm();
  }

  /** It goes on where it stood. Whoever had less than a second left has a second, so that nothing happens at once. */
  resume(): void {
    if (this.left === null) return;
    const at = this.ctl.now() + Math.max(SHORT_MS, this.left);
    this.left = null;
    if (this.wait) this.wait = { ...this.wait, at };
    if (this.countdown) this.countdown = this.wait;
    this.arm();
  }

  /** The game is closed, or somebody else drives it. */
  dispose(): void {
    this.clock.clearLater(this.timer);
    this.timer = null;
    this.wait = null;
  }

  /** How long this wait lasts. Null: for as long as the player likes, who has their Ancient to choose. */
  private time({ actors, kind }: Pending): number | null {
    if (actors.includes(WILLOW_UID)) return kind === 'pregame' ? 0 : ANSWERS.has(kind) ? ANSWER_MS : MOVE_MS;
    return kind === 'pregame' ? null : kind === 'early' || this.passing ? EARLY_AUTO_MS : timerFor(this.ctl.state, kind);
  }

  /**
   * The player may answer before Willow's attackers (actions/priority.ts). With nothing they could do there
   * (responseReasons, as online auto-pass asks it) the window goes by after a moment, as replenish and draw
   * do, so that it costs no click in every turn of hers. With a spell to cast it waits as every answer does.
   */
  private passesItself({ actors, kind }: Pending): boolean {
    const { state } = this.ctl;
    if (kind !== 'respond' || actors.includes(WILLOW_UID) || state.phase !== 'combat' || state.combatStep !== 'pre') return false;
    return state.stack.length === 0 && responseReasons(state, actors[0], { now: this.ctl.now(), online: false }).length === 0;
  }

  private arm(): void {
    this.clock.clearLater(this.timer);
    this.timer = this.wait && this.left === null ? this.clock.later(() => this.due(), this.wait.at - this.ctl.now()) : null;
  }

  private due(): void {
    const { actors, kind } = this.wait!;
    if (actors.includes(WILLOW_UID)) this.move();
    else this.ctl.actNow(kind === 'early' ? { t: 'advancePhase' } : this.passing ? { t: 'passPriority' } : { t: 'claimTimeout' });
  }

  /** She makes her moves for as long as the game waits for her: the player may answer a card before she plays the next one. */
  private move(): void {
    const { state } = this.ctl;
    for (const action of this.decide()) {
      if (!getPending(this.ctl.state)?.actors.includes(WILLOW_UID) || !this.ctl.actNow(action, WILLOW_UID).ok) break;
    }
    // Nothing she wanted was allowed, or she broke off in an error: the rules' own default, so that the game goes on.
    if (this.ctl.state === state) this.ctl.actNow({ t: 'claimTimeout' }, WILLOW_UID);
  }

  private decide(): readonly GameAction[] {
    try {
      if (!this.lessons) return willowsMoves(this.ctl.state, WILLOW_UID);
      // Her lookup costs what her own move does (a fraction of a millisecond, measured): the game's pace stays hers.
      const choice = willowsChoice(this.ctl.state, WILLOW_UID, this.lessons.lineage);
      if (choice.lesson) this.lessons.played?.(this.ctl.state, WILLOW_UID, choice.moves, choice.lesson);
      return choice.moves;
    } catch (e) {
      console.warn('Willow:', e);
      return [];
    }
  }
}
