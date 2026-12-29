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
import { WINDOWS, stopReasons } from '../../game/legal';
import { EARLY_AUTO_MS, getPending, timerFor, type Pending } from '../../game/pending';
import { AUTO_PASS_DELAY_MS, QUIET_PASS_DELAY_MS, nothingNew, readAutoPass } from '../autoPassSetting';
import type { LocalController } from '../LocalController';
import type { GameClock } from './clock';
import { THINK_MS, Thinker, type Thought } from './thinker';

/** Willow's seat in a local game. */
export const WILLOW_UID = 'willow_opponent';

/** How long Willow takes for a move of her own turn: the player can follow each of them. */
const MOVE_MS = 400;
/** ... for an answer to a card, her blocks and her other choices: the player sees that she could have one. */
const ANSWER_MS = 1200;
/** ... and for an answer with nothing on the stack, of which every turn has a few. Where there is nothing new to see she passes as fast as the player does (QUIET_PASS_DELAY_MS). */
const STEP_MS = 600;
const ANSWERS: ReadonlySet<PendingKind> = new Set<PendingKind>(['stack', 'finalBlow', 'blocks', 'recycle', 'newAncient']);
const STEPS: ReadonlySet<PendingKind> = new Set<PendingKind>(['predamage', 'respond']);

/** A shorter wait isn't counted down: it is over before anybody reads a number. */
const SHORT_MS = 1000;

/** What Willow has learned from the player, while learning is on (local/learning.ts): she plays its lessons. */
export interface WillowLessons {
  readonly lineage: Lineage;
  /** She played a lesson: from `before`, `moves` instead of her own. The game's tape keeps it for her check after the game. */
  readonly played?: (before: GameState, by: Uid, moves: readonly GameAction[], lesson: NonNullable<WillowChoice['lesson']>) => void;
}

export interface WillowOptions {
  readonly lessons?: WillowLessons;
  /** The strong Willow thinks about her moves here, while the player waits for them anyway (N29). Null, or without it, she plays as she always has. Asked before each move. */
  readonly thinker?: () => Thinker | null;
  /**
   * The game is about to pass for the player in a window that they saw: `pass` makes the move. Whoever has something to
   * say first pauses the game instead, and is asked again once it goes on. Not where there was nothing new to see.
   */
  readonly onAutoPass?: (pass: () => void) => void;
}

/** Her moves, and the lesson if they are one. */
type Choice = Pick<WillowChoice, 'moves' | 'lesson'>;

export class WillowDriver {
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** What the game waits for, and until when: then Willow moves, or the player's time is up. */
  private wait: GameDeadline | null = null;
  /** What was left of the wait when the game was stopped. Null while it goes on. */
  private left: number | null = null;
  /** What the screen counts down. */
  countdown: GameDeadline | null = null;
  /** The wait is a window of the player's in which they have nothing to do: auto-pass passes for them. */
  private passing = false;

  private readonly lessons: WillowLessons | undefined;
  private readonly thinkerNow: () => Thinker | null;
  /** She is making the moves she decided on: what lies between them is nothing to think about. */
  private moving = false;
  /** The one she used last. */
  private thinker: Thinker | null = null;
  /** What she thinks about, since when, and what she would do by herself. */
  private thinking: { readonly thought: Thought; readonly since: number; readonly own: Choice } | null = null;
  private readonly onAutoPass: (pass: () => void) => void;

  constructor(private readonly ctl: LocalController, private readonly clock: GameClock, options: WillowOptions = {}) {
    this.lessons = options.lessons;
    this.thinkerNow = options.thinker ?? (() => null);
    this.onAutoPass = options.onAutoPass ?? (pass => pass());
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
    this.think(pending);
    this.arm();
  }

  /** The game stands still: nobody moves, and nobody's time runs. */
  pause(): void {
    if (this.left !== null) return;
    this.left = this.wait ? this.wait.at - this.ctl.now() : 0;
    // A thought that is through waits with her; an unfinished one is stopped, and begins anew when the game goes on.
    if (this.thinking && !this.thinking.thought.done) this.think(null);
    this.arm();
  }

  /** It goes on where it stood. Whoever had less than a second left has a second, so that nothing happens at once. */
  resume(): void {
    if (this.left === null) return;
    const at = this.ctl.now() + Math.max(SHORT_MS, this.left);
    this.left = null;
    if (this.wait) this.wait = { ...this.wait, at };
    if (this.countdown) this.countdown = this.wait;
    if (!this.thinking) this.think(this.wait);
    this.arm();
  }

  /** The game is closed, or somebody else drives it. */
  dispose(): void {
    this.clock.clearLater(this.timer);
    this.timer = null;
    this.wait = null;
    this.thinking = null;
    this.thinker?.dispose();
  }

  /** How long this wait lasts. Null: for as long as the player likes, who has their Ancient to choose. */
  private time({ actors, kind }: Pending): number | null {
    const { state } = this.ctl;
    if (kind === 'early') return EARLY_AUTO_MS;
    if (actors.includes(WILLOW_UID)) {
      if (kind === 'pregame') return 0;
      if (nothingNew(state, WILLOW_UID)) return QUIET_PASS_DELAY_MS;
      return ANSWERS.has(kind) ? ANSWER_MS : STEPS.has(kind) ? STEP_MS : MOVE_MS;
    }
    if (this.passing) {
      // The draw step of the player's turn stays as long as replenish before it: both can be read.
      if (state.phase === 'draw' && state.currentTurn === actors[0]) return EARLY_AUTO_MS;
      return nothingNew(state, actors[0]) ? QUIET_PASS_DELAY_MS : AUTO_PASS_DELAY_MS;
    }
    return kind === 'pregame' ? null : timerFor(state, kind);
  }

  /** A window that a pass answers, where the player has nothing to do (stopReasons, as online auto-pass asks it): it goes by after a moment. */
  private passesItself({ actors, kind }: Pending): boolean {
    if (!WINDOWS.has(kind) || actors.includes(WILLOW_UID) || this.ctl.state.finalBlow || !readAutoPass().on) return false;
    return stopReasons(this.ctl.state, actors[0], { now: this.ctl.now(), online: false }).length === 0;
  }

  private arm(): void {
    this.clock.clearLater(this.timer);
    this.timer = this.wait && this.left === null ? this.clock.later(() => this.due(), this.wait.at - this.ctl.now()) : null;
  }

  private due(): void {
    const { actors, kind } = this.wait!;
    if (actors.includes(WILLOW_UID)) return this.move();
    if (!this.passing) return void this.ctl.actNow({ t: kind === 'early' ? 'advancePhase' : 'claimTimeout' });
    const pass = (): void => void this.ctl.actNow({ t: 'passPriority' });
    if (nothingNew(this.ctl.state, actors[0])) pass();
    else this.onAutoPass(pass);
  }

  /** She makes her moves for as long as the game waits for her: the player may answer a card before she plays the next one. */
  private move(): void {
    const { state } = this.ctl;
    const more = this.thinkingFor();
    if (more > 0) {
      this.timer = this.clock.later(() => this.move(), more);
      return;
    }
    const moves = this.decide();
    this.moving = true;
    try {
      for (const action of moves) {
        if (!getPending(this.ctl.state)?.actors.includes(WILLOW_UID) || !this.ctl.actNow(action, WILLOW_UID).ok) break;
      }
      // Nothing she wanted was allowed, or she broke off in an error: the rules' own default, so that the game goes on.
      if (this.ctl.state === state) this.ctl.actNow({ t: 'claimTimeout' }, WILLOW_UID);
    } finally {
      this.moving = false;
    }
    this.think(this.wait);
  }

  private decide(): readonly GameAction[] {
    const { thinking } = this;
    this.thinking = null;
    const own = thinking?.thought.state === this.ctl.state ? thinking.own : this.own();
    // What she has thought of instead of her own move, a lesson included, is no lesson.
    if (thinking?.thought.state === this.ctl.state && JSON.stringify(thinking.thought.best) !== JSON.stringify(own.moves)) return thinking.thought.best;
    if (own.lesson) this.lessons?.played?.(this.ctl.state, WILLOW_UID, own.moves, own.lesson);
    return own.moves;
  }

  /** What she does without thinking ahead: a lesson, or her rules. */
  private own(): Choice {
    try {
      // Her lookup costs what her own move does (a fraction of a millisecond, measured): the game's pace stays hers.
      return this.lessons ? willowsChoice(this.ctl.state, WILLOW_UID, this.lessons.lineage) : { moves: willowsMoves(this.ctl.state, WILLOW_UID) };
    } catch (e) {
      console.warn('Willow:', e);
      return { moves: [] };
    }
  }

  /** The game waits for her: she begins to think at once, in the time that she would let go by anyway. */
  private think(pending: Pending | null): void {
    if (this.moving) return;
    this.thinking = null;
    this.thinker?.stop();
    this.thinker = this.thinkerNow();
    const { state } = this.ctl;
    if (!this.thinker || this.left !== null || !pending?.actors.includes(WILLOW_UID) || pending.kind === 'pregame' || pending.kind === 'early' || nothingNew(state, WILLOW_UID)) return;
    const own = this.own();
    if (own.moves.length === 0) return;
    const thought = this.thinker.begin(state, WILLOW_UID, own.moves, () => {
      // She was only waited for.
      if (this.thinking?.thought !== thought || this.left !== null || !this.wait || this.wait.at > this.ctl.now()) return;
      this.clock.clearLater(this.timer);
      this.timer = null;
      this.move();
    });
    this.thinking = { thought, since: this.ctl.now(), own };
  }

  /** How much longer she may think about the move that is due. */
  private thinkingFor(): number {
    const { thinking } = this;
    if (!thinking || thinking.thought.done || thinking.thought.state !== this.ctl.state) return 0;
    return Math.max(0, thinking.since + THINK_MS - this.ctl.now());
  }
}
