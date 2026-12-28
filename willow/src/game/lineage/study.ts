// After a game against Willow, what she learns from the player (the owner, 24 Dec 2026: "traversing the bst and
// scoring every move after the game, if the opponent did a better job at any decision it would add that state to
// its understanding"). The game is a row of decisions (match/local/GameTape.ts). At each of the player's where Willow
// would have done otherwise, the game forks: the player's move and hers. Each branch is played on for two turns by
// Willow on both sides, on six deals of what the player couldn't know (redeal.ts), and scored by her own measure
// from the player's side (ai.ts positionValue). Where the player's branch is clearly better, the situation and the
// move become a lesson (store.ts). Her own decisions that played a lesson are scored the same way, against what she
// would have done without it: a lesson that proves worse loses a confirmation, one that proves better gains one.
//
// "Clearly better" (the owner's answer 3): by a card (2.5) on average, and better on 5 deals of 6. Where that rule
// can't decide, because some of the deals couldn't be played out, Willow rolls a dice (the owner, 24 Dec 2026: "if
// willow cant decide on a move roll a dice if its more than 50% then choose the players. else dont."): 1 to 100, from
// the game's seed and the decision's place in it, and more than 50 takes the player's move. A lesson she played is
// judged without a dice (the owner's "no" to one): on fewer deals, better on more than half of them and on average.
//
// A generator that stops after every play-on, so that it can run in a worker at once or on the page in slices
// (match/local/studyRunner.ts). The same input gives the same lessons.
import type { GameState } from '../../types';
import type { GameAction, Uid } from '../actions/types';
import { positionValue, willowsMoves } from '../ai';
import { getPending, opponentOf } from '../pending';
import { applyAction } from '../reducer';
import { nextInt } from '../rng';
import { gistOf } from './gist';
import { redeal, seedOf } from './redeal';
import { situationOf, type DecisionKind } from './situation';
import { chain, confirm, learn, used, type Changed, type Lineage } from './store';

/** One decision of the game: who made it, in what state, of what kind, with which moves. */
export interface Decision {
  readonly before: GameState;
  readonly by: Uid;
  readonly kind: DecisionKind;
  readonly moves: readonly GameAction[];
  /** Willow's, where she played a lesson: its situation and move, and her own move without it. */
  readonly lesson?: { readonly k: string; readonly m: string; readonly own: readonly GameAction[] };
}

export interface StudyInput {
  readonly decisions: readonly Decision[];
  /** The player whom Willow learns from. */
  readonly player: Uid;
  readonly lineage: Lineage;
  /** Of the game, so that its study deals the same every time. */
  readonly seed: string;
  /** The time the lessons are dated. */
  readonly at: number;
}

export interface StudyResult {
  readonly lineage: Lineage;
  /** The slots changed. */
  readonly slots: readonly string[];
  /** Lessons learned from the player's moves (new or confirmed), and the decisions in which their move differed. */
  readonly learned: number;
  readonly compared: number;
  /** Lessons of Willow's that were checked, and whether the budget cut the study short. */
  readonly checked: number;
  readonly cut: boolean;
}

/** What one study may take: decisions compared, time, new lessons. */
export const BUDGET = { decisions: 60, ms: 20_000, lessons: 10 } as const;
export const DEALS = 6;
/** Turns a branch is played on, and the most moves it may take for them. */
export const TURNS = 2;
export const MOVES = 300;
/** A card's worth in Willow's measure (ai.ts CARD): what "clearly better" asks on average. */
export const CARD = 2.5;

const CTX = { now: 0, online: false };

/** `state` after `uid`'s moves, or null when one is refused. */
function after(state: GameState, uid: Uid, moves: readonly GameAction[]): GameState | null {
  let at = state;
  for (const move of moves) {
    const r = applyAction(at, uid, move, CTX);
    if (!r.ok) return null;
    at = r.state;
  }
  return at;
}

/** Both sides as Willow plays without a lineage, from `state` until `turns` turns have begun, the game ends, or MOVES moves. `willow`: how she plays there. */
export function playOn(state: GameState, turns: number = TURNS, willow: typeof willowsMoves = willowsMoves): GameState {
  const until = state.turnNumber + turns;
  let s = state;
  for (let moves = 0; moves < MOVES && !s.winner && s.turnNumber < until;) {
    const wait = getPending(s);
    if (!wait) break;
    const uid = wait.actors[0];
    let made = 0;
    let plan: readonly GameAction[];
    try {
      plan = willow(s, uid);
    } catch {
      plan = [];
    }
    for (const move of plan) {
      if (made > 0 && !getPending(s)?.actors.includes(uid)) break;
      const r = applyAction(s, uid, move, CTX);
      if (!r.ok) break;
      s = r.state;
      made += 1;
      moves += 1;
      if (s.winner) break;
    }
    if (made === 0) {
      const r = applyAction(s, uid, { t: 'claimTimeout' }, CTX);
      if (!r.ok) break;
      s = r.state;
      moves += 1;
    }
  }
  return s;
}

/** The two branches' difference from `uid`'s side (theirs minus the other), deal by deal; a deal on which either can't be made is left out. */
function* compare(decision: Decision, mine: readonly GameAction[], other: readonly GameAction[], seed: string): Generator<void, number[]> {
  const out: number[] = [];
  for (let i = 0; i < DEALS; i++) {
    const deal = redeal(decision.before, decision.by, `${seed}#${i}`, decision.kind === 'r');
    const a = after(deal, decision.by, mine);
    const b = after(deal, decision.by, other);
    if (!a || !b) continue;
    const va = positionValue(playOn(a), decision.by);
    yield;
    const vb = positionValue(playOn(b), decision.by);
    yield;
    out.push(va - vb);
  }
  return out;
}

const mean = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;

/**
 * Whether the first branch was clearly better (answer 3): by a card on average and on 5 deals of 6. Null where that
 * can't be asked: fewer than all the deals could be played out.
 */
export function clearlyBetter(diffs: readonly number[]): boolean | null {
  if (diffs.length < DEALS) return null;
  return mean(diffs) >= CARD && diffs.filter(d => d > 0).length >= DEALS - 1;
}

/** Better on more than half of the deals, and on average: how a lesson she played is judged on fewer deals. */
export function betterOnMost(diffs: readonly number[]): boolean {
  if (diffs.length === 0) return false;
  return diffs.filter(d => d > 0).length / diffs.length > 0.5 && mean(diffs) > 0;
}

/** The dice where Willow can't decide: 1 to 100, the same for the same seed. */
export function diceRoll(seed: string): number {
  return nextInt(seedOf(seed), 100)[0] + 1;
}

/** "if its more than 50% then choose the players. else dont." */
export const DICE_TAKES_ABOVE = 50;
export const takesThePlayers = (roll: number): boolean => roll > DICE_TAKES_ABOVE;

/** Worse by a card on average: a lesson Willow played that proved wrong. */
const worse = (diffs: readonly number[]): boolean => diffs.length > 0 && mean(diffs) <= -CARD;

/**
 * What Willow learns from the game. `clock` measures the budget's time (Date.now, or a test's).
 */
export function* study(input: StudyInput, clock: () => number = Date.now): Generator<void, StudyResult> {
  const { decisions, player, seed, at } = input;
  const start = clock();
  const over = (): boolean => clock() - start > BUDGET.ms;
  let compared = 0;
  let checked = 0;
  let cut = false;
  const found: Array<{ k: string; m: string; gain: number }> = [];
  const willow: Array<(l: Lineage) => Changed> = [];

  for (const [index, decision] of decisions.entries()) {
    if (over() || compared >= BUDGET.decisions) {
      cut = true;
      break;
    }
    const { before, by, kind, moves } = decision;
    const k = situationOf(before, by, kind);
    if (k === null) continue;
    if (by === player) {
      // Willow in the player's seat: where she would have done the same, there is nothing to learn.
      let hers: readonly GameAction[];
      try {
        hers = willowsMoves(before, by);
      } catch {
        continue;
      }
      const m = gistOf(before, by, kind, moves);
      if (m === null || m === gistOf(before, by, kind, hers)) continue;
      compared += 1;
      const diffs = yield* compare(decision, moves, hers, `${seed}/${index}`);
      const clear = clearlyBetter(diffs);
      // Where she can't decide, the dice: more than 50 takes the player's move, with no gain measured.
      if (clear ?? takesThePlayers(diceRoll(`${seed}/${index}/dice`))) found.push({ k, m, gain: clear ? Math.max(0, mean(diffs)) : 0 });
    } else if (by === opponentOf(before, player) && decision.lesson) {
      // A lesson she played: against what she would have done without it, from her side.
      const { lesson } = decision;
      willow.push(l => used(l, lesson.k, at));
      compared += 1;
      checked += 1;
      const diffs = yield* compare(decision, moves, lesson.own, `${seed}/${index}`);
      if (worse(diffs)) willow.push(l => confirm(l, lesson.k, lesson.m, -1, at));
      else if (clearlyBetter(diffs) ?? betterOnMost(diffs)) willow.push(l => confirm(l, lesson.k, lesson.m, 1, at));
    }
  }
  // The largest gains first, and no more than the budget's.
  const lessons = found.sort((a, b) => b.gain - a.gain).slice(0, BUDGET.lessons);
  const done = chain(input.lineage, [...willow, ...lessons.map(({ k, m, gain }) => (l: Lineage) => learn(l, k, m, gain, at))]);
  return { lineage: done.lineage, slots: done.slots, learned: lessons.length, compared, checked, cut };
}

/** A study run to its end at once (a worker, a test). */
export function studyAll(input: StudyInput, clock?: () => number): StudyResult {
  const run = study(input, clock);
  for (;;) {
    const step = run.next();
    if (step.done) return step.value;
  }
}
