// Time in an online game, by the rules of MTG Arena (docs/multiplayer/CONTRACT.md §6.8). Pure: both
// peers, a reload and a replay work the same clocks out of the same log, from the times that the
// server gave its entries. A game against Willow has none of this (pending.ts, timerFor).
//
// | clock      | how long                          | when it runs                                     |
// |------------|-----------------------------------|--------------------------------------------------|
// | game clock | gameMs for the whole game         | whenever the game waits for the player           |
// | turn clock | turnMs in one's own turn,         | the same, from delayMs after the game began to   |
// |            | answerMs in the other player's,   | wait for them. What is used stays used until the |
// |            | and the time added (ADDED)        | turn ends; a new turn gives both a full one      |
//
// - The last ropeMs of a turn clock are the rope. Every quickTurns turns of one's own without it earn
//   one extra time of extraMs, at most extraMax are kept, and a turn clock that runs out spends them.
// - With none left the game answers for the player (actions/turn.ts, claimTimeout), and at once to
//   whatever else it asks them in that turn. Time that is added later can be used again.
// - Who loses on time (timeUp): a player whose game clock runs out, and one whose turn clock runs out
//   after idleMs of being asked without an answer of their own.
//
// Nothing here is in the digest that two peers compare (digest.ts): the writer of a move doesn't know
// its time yet. So what a timeout does follows from the state before it, never from its own time.
import type { ClockConfig, GameDeadline, GameState, PlayerClock } from '../types';
import type { ActionType, ApplyCtx, Uid } from './actions/types';
import { attackersInPlay, getPlayerState } from './engine';
import { finalBlowStriker, getPending, isStarted, opponentOf, timerFor } from './pending';
import { canAttack, canBlock, inPlay, isBeing } from './rules';

/** What a moment adds to a turn clock, in seconds. Those marked `*` never bring it above answerMs left. */
export const ADDED = {
  /** The turn player: a move of theirs that is complete (COMPLETE), or their attack once it is. */
  act: 7,
  /** They are asked for their attackers; and for each being that can attack, up to the number of beings of the other player. */
  attack: 20,
  attacker: 2,
  /** The other player is asked for their blockers, or nobody can block and the game goes on without asking. */
  blocks: 15,
  /** The combat damage is dealt. */
  damage: 7,
  /** The other player: a move of theirs that is complete*, the combat begins*, its damage is dealt*. */
  theirAct: 7,
  theirCombat: 15,
  theirDamage: 7,
  /** They are asked for their blockers, or would be if they had any; and for each being that can block, up to the number of attackers. */
  block: 10,
  blocker: 3,
  /** The second play phase begins, or the turn goes past it to its end. */
  second: 15,
  /** Either player: they are asked for a final blow. Arena has no such window, and without time it would be lost unseen. */
  blow: 20,
  /** Either player: they are asked for a new Ancient. It fills their clock up to so much left, never above: with nothing left the choice would be over unseen. */
  ancient: 15,
} as const;

/**
 * The moves that add time: a card, an Ancient, a ritual, something given up. A choice that such a move asks
 * for adds none, nor does what can be done and undone: an attacker, the ritual zone, and Cultivate, which is
 * free and can change one being for another and back. So nobody gains time by going to and fro. An attack
 * counts when its step is over.
 */
const COMPLETE: ReadonlySet<ActionType> = new Set<ActionType>([
  'playCard', 'useAncient', 'exileCancel', 'sacrificeLandscape', 'discardThree', 'ritualDraw', 'ritualForm', 'study', 'evolve',
  'nourish', 'lastBreath', 'sacAncientAndLandscapes',
]);
/** The moves a player doesn't make by themselves. */
const FORCED: ReadonlySet<ActionType> = new Set<ActionType>(['claimTimeout', 'claimAbandon']);

/** The clocks of a game that has them, once both Ancients are chosen. */
function clocksOf(state: GameState, online: boolean): ClockConfig | null {
  return online && isStarted(state) ? state.cfg?.clock ?? null : null;
}

/** What is left of a turn clock, and with the extra time. */
export const turnLeft = (c: PlayerClock): number => c.length - c.used;
export const turnLeftInAll = (c: PlayerClock, cfg: Pick<ClockConfig, 'extraMs'>): number => turnLeft(c) + c.extra * cfg.extraMs;

const fullTurn = (c: PlayerClock, length: number): PlayerClock => ({ ...c, used: 0, length, rope: false });

/** After `ms` more of a turn clock: extra time goes when it runs out, and past that it stands at its end. */
function spend(c: PlayerClock, ms: number, cfg: ClockConfig): PlayerClock {
  let { length, extra } = c;
  const used = c.used + ms;
  while (used > length && extra > 0) {
    length += cfg.extraMs;
    extra--;
  }
  return { ...c, used: Math.min(used, length), length, extra };
}

/** A turn clock with `ms` added, to at most `most` left. */
function give(c: PlayerClock, ms: number, most = Infinity): PlayerClock {
  const more = Math.min(ms, most - turnLeft(c));
  return more > 0 ? { ...c, length: c.length + more } : c;
}

/** The seconds that a move adds: to the turn player, to the other one, and to the other one up to answerMs left. */
function addedBy(prev: GameState, next: GameState, actor: Uid, t: ActionType): { turn: number; other: number; otherUpTo: number } {
  const turn = next.currentTurn;
  const other = opponentOf(next, turn);
  const begins = (step: GameState['combatStep']): boolean => next.combatStep === step && prev.combatStep !== step;
  const sum = { turn: 0, other: 0, otherUpTo: 0 };
  if (COMPLETE.has(t)) {
    if (actor === turn) sum.turn += ADDED.act;
    else sum.otherUpTo += ADDED.theirAct;
  }
  if (begins('pre')) sum.otherUpTo += ADDED.theirCombat;
  if (begins('attackers')) {
    const able = getPlayerState(next, turn).battlefield.filter(canAttack).length;
    sum.turn += ADDED.attack + ADDED.attacker * Math.min(able, inPlay(getPlayerState(next, other)).filter(isBeing).length);
  }
  if (begins('attacked')) sum.turn += ADDED.act;
  // In Arena every attack has the step of the blockers. Here it goes by when nobody can block, and only its time stays.
  if (begins('blocks') || (begins('pre-damage') && prev.combatStep === 'attacked')) {
    const attackers = attackersInPlay(next);
    const able = inPlay(getPlayerState(next, other)).filter(c => attackers.some(a => canBlock(c, a))).length;
    sum.turn += ADDED.blocks;
    sum.other += ADDED.block + ADDED.blocker * Math.min(able, attackers.length);
  }
  if (begins('after')) {
    sum.turn += ADDED.damage;
    sum.otherUpTo += ADDED.theirDamage;
  }
  const late = ({ phase }: GameState): boolean => phase === 'play2' || phase === 'end';
  if (late(next) && !late(prev)) sum.other += ADDED.second;
  if (next.finalBlow && !prev.finalBlow) sum[next.finalBlow.uid === turn ? 'turn' : 'other'] += ADDED.blow;
  return sum;
}

/** The clocks of both players as the game begins. */
function firstClocks(state: GameState, cfg: ClockConfig): Record<Uid, PlayerClock> {
  const fresh = (uid: Uid): PlayerClock =>
    ({ used: 0, length: uid === state.currentTurn ? cfg.turnMs : cfg.answerMs, rope: false, quick: 0, extra: 0, game: 0, idle: 0 });
  return { [state.player1]: fresh(state.player1), [state.player2]: fresh(state.player2) };
}

/** The clock of the player who was asked, after the time that the wait took until `now`. */
function charged(c: PlayerClock, wait: GameDeadline, t: ActionType, byThem: boolean, ownTurn: boolean, cfg: ClockConfig, now: number): PlayerClock {
  const since = wait.since ?? now;
  const ran = Math.max(0, now - Math.max(since, wait.from ?? since));
  // A timeout is claimed when nothing is left. Its own time says no more than that.
  const spent = t === 'claimTimeout' ? spend(c, turnLeftInAll(c, cfg), cfg) : spend(c, ran, cfg);
  return {
    ...spent,
    extra: t === 'claimTimeout' ? 0 : spent.extra,
    rope: spent.rope || (ownTurn && turnLeft(spent) < cfg.ropeMs),
    game: c.game + Math.max(0, now - since),
    idle: byThem && !FORCED.has(t) ? 0 : c.idle + ran,
  };
}

/** The turn is over: one without the rope counts toward its player's next extra time. */
function turnEnded(c: PlayerClock, cfg: ClockConfig): PlayerClock {
  if (c.rope || c.extra >= cfg.extraMax) return c;
  return c.quick + 1 < cfg.quickTurns ? { ...c, quick: c.quick + 1 } : { ...c, quick: 0, extra: c.extra + 1 };
}

/**
 * `next`, what the move `t` of `actor` made of `prev`, with both players' clocks and the deadline of the
 * wait that begins now. Without clocks (against Willow, and before both Ancients are chosen) it is the
 * deadline alone.
 */
export function withClocks(prev: GameState, next: GameState, actor: Uid, t: ActionType, ctx: ApplyCtx): GameState {
  const cfg = clocksOf(next, ctx.online);
  if (!cfg) return { ...next, deadline: computeDeadline(next, ctx) };
  const wait = prev.deadline;
  const asked = wait?.since === undefined ? undefined : wait.actors[0];
  if (!prev.clocks || !wait || asked === undefined) {
    const begun = { ...next, clocks: next.clocks ?? firstClocks(next, cfg), deadline: null };
    return { ...begun, deadline: computeDeadline(begun, ctx) };
  }

  let clocks: Record<Uid, PlayerClock> = {
    ...prev.clocks, [asked]: charged(prev.clocks[asked], wait, t, actor === asked, asked === prev.currentTurn, cfg, ctx.now),
  };
  const turn = next.currentTurn;
  const other = opponentOf(next, turn);
  const newTurn = next.turnNumber !== prev.turnNumber;
  if (newTurn) {
    const ended = { ...clocks, [prev.currentTurn]: turnEnded(clocks[prev.currentTurn], cfg) };
    clocks = { [turn]: fullTurn(ended[turn], cfg.turnMs), [other]: fullTurn(ended[other], cfg.answerMs) };
  } else {
    const added = addedBy(prev, next, actor, t);
    clocks = {
      [turn]: give(clocks[turn], added.turn * cfg.addedMs),
      [other]: give(give(clocks[other], added.otherUpTo * cfg.addedMs, cfg.answerMs), added.other * cfg.addedMs),
    };
    const least = ADDED.ancient * cfg.addedMs;
    for (const uid of [turn, other]) {
      if (getPlayerState(next, uid).needsNewAncient && !getPlayerState(prev, uid).needsNewAncient) clocks[uid] = give(clocks[uid], least, least);
    }
  }
  // The clock of a player whom the game goes on asking runs on. A new turn, or the other player, begins with the delay.
  const begun = { ...next, clocks, deadline: newTurn ? null : wait };
  return { ...begun, deadline: computeDeadline(begun, ctx) };
}

/**
 * The deadline of a wait that begins at `ctx.now`, for whoever is pending now. Null when nothing is
 * pending. With clocks it is the end of the pending player's turn clock with their extra time, or of
 * their game clock when that comes first; `state.deadline`, the wait until now, says since when the
 * turn clock runs if the game goes on asking the same player.
 */
export function computeDeadline(state: GameState, ctx: Pick<ApplyCtx, 'now' | 'online'>): GameDeadline | null {
  const pending = getPending(state);
  if (!pending) return null;
  const { now } = ctx;
  const { kind } = pending;
  const actors = [...pending.actors];
  const cfg = clocksOf(state, ctx.online);
  const clock = state.clocks?.[actors[0]];
  if (!cfg || !clock) return { actors, kind, at: now + timerFor(state, kind) };
  const running = state.deadline;
  const goesOn = running?.from !== undefined && running.actors[0] === actors[0];
  const left = turnLeftInAll(clock, cfg);
  // Whoever has nothing left is answered for at once.
  const from = goesOn ? running.from! : now + (left > 0 ? cfg.delayMs : 0);
  // A game clock that ran out before is that much overdue: no new grace for whoever goes on playing (match/online/replay.ts).
  return { actors, kind, at: Math.min(Math.max(now, from) + left, now + cfg.gameMs - clock.game), since: now, from };
}

/** When the game clock of the player whom the game waits for is over; null in a game without clocks. */
export function gameClockEnd(state: GameState): number | null {
  const cfg = clocksOf(state, true);
  const wait = state.deadline;
  const clock = wait ? state.clocks?.[wait.actors[0]] : undefined;
  return cfg && clock && wait?.since !== undefined ? wait.since + cfg.gameMs - clock.game : null;
}

/** How a wait ends whose time runs out: the player loses by their game clock, or by not being there, or the game answers for them. */
export type TimeUp = 'time' | 'afk' | 'answer';

/**
 * What comes of the running wait when nobody answers it. It is settled when the wait begins, so
 * whoever claims the timeout, and when, makes no difference. A final-blow window decides the game
 * itself: there only the game clock can lose it.
 */
export function timeUp(state: GameState, online: boolean): TimeUp {
  const cfg = clocksOf(state, online);
  const wait = state.deadline;
  const clock = wait ? state.clocks?.[wait.actors[0]] : undefined;
  if (!cfg || !clock || wait?.since === undefined || wait.from === undefined) return 'answer';
  if (wait.at >= wait.since + cfg.gameMs - clock.game) return 'time';
  const idle = clock.idle + wait.at - Math.max(wait.since, wait.from);
  return idle >= cfg.idleMs && !finalBlowStriker(state) ? 'afk' : 'answer';
}

/** A player's clocks at `now`, for the screen. */
export interface ClockView {
  /** The game waits for this player. */
  readonly asked: boolean;
  /** Left of the turn clock before extra time is spent, and of the extra time that is running now. */
  readonly turn: number;
  /** The rope: the last ropeMs of either clock, while the player is asked. From 1 to 0, null when it doesn't show. */
  readonly rope: number | null;
  /** How often extra time is left. */
  readonly extra: number;
  /** Left of the game clock, and whether that is no more than a third of it. */
  readonly game: number;
  readonly low: boolean;
}

/** The clocks of `uid` at `now`; null in a game without them. */
export function clockView(state: GameState, uid: Uid, now: number): ClockView | null {
  const cfg = clocksOf(state, true);
  const clock = state.clocks?.[uid];
  if (!cfg || !clock) return null;
  const wait = state.deadline;
  const asked = wait?.since !== undefined && wait.actors[0] === uid;
  const since = wait?.since ?? now;
  const at = asked ? spend(clock, Math.max(0, now - Math.max(since, wait?.from ?? since)), cfg) : clock;
  const turn = turnLeft(at);
  const game = Math.max(0, cfg.gameMs - clock.game - (asked ? Math.max(0, now - since) : 0));
  const left = Math.min(turn, game);
  return { asked, turn, rope: asked && left < cfg.ropeMs ? left / cfg.ropeMs : null, extra: at.extra, game, low: game <= cfg.gameMs / 3 };
}
