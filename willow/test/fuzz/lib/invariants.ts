// The invariants every state and every accepted action must keep (retention design §7.2,
// CONTRACT.md §6.8, §7 and §8). Not a test file: the fuzz games call these after every
// step and collect what breaks.
//
// Everything here looks only at the states. What the times of the log say about the
// players' clocks, clocks.ts counts for itself, and game.ts checks what becomes of a claim.
import type { GameState, PlayerGameState } from '../../../src/types';
import type { GameAction, Uid } from '../../../src/game/actions/types';
import type { GameEvent } from '../../../src/game/events';
import { ANCIENTS, CARD_DEFS } from '../../../src/game/constants';
import { getPending, deadlineMatches } from '../../../src/game/pending';
import { finalBlowPlan } from '../../../src/game/finalBlow';
import { applyAction } from '../../../src/game/reducer';
import { inPlay } from '../../../src/game/rules';
import { END_REASONS, claimWhyFor, type Limits } from '../../../src/net/contract';
import { toActOf } from '../../../src/match/online/moves';
import { validateGameState } from '../../lib/state';
import { clockFindings } from './clocks';
import { cardsIn, idNumber, other, show } from './model';

export type Found = Array<[id: string, detail: string]>;

export interface StateCtx {
  readonly online: boolean;
  /** Online: the limits the game runs on (its clocks). Local: null. */
  readonly limits: Limits | null;
}

const playerOf = (s: GameState, uid: Uid): PlayerGameState => (uid === s.player1 ? s.p1State : s.p2State);
const landscapesInPlay = (ps: PlayerGameState): number => inPlay(ps).filter(c => CARD_DEFS[c.defId]?.type === 'landscape').length;
const wpOf = (s: GameState, uid: Uid) => playerOf(s, uid).willPower;
/** CONTRACT §8's completed wins: ten landscapes in play, or five uses of Field of Imagination. */
const completedBy = (s: GameState): Uid[] => [s.player1, s.player2].filter(uid => {
  const uses = uid === s.player1 ? s.p1FieldOfImaginationSacCount : s.p2FieldOfImaginationSacCount;
  return landscapesInPlay(playerOf(s, uid)) >= 10 || (uses ?? 0) >= 5;
});
/** Each of the deck's permanents in play and each of its spells in the yard (CONTRACT §8). */
const hasEveryKind = (ps: PlayerGameState): boolean =>
  ['landscape', 'insect', 'merfolk', 'pondus', 'cephalodon', 'shroon', 'wasp'].every(d => inPlay(ps).some(c => c.defId === d))
  && ['ignite', 'cancel', 'grow', 'spike'].every(d => ps.yard.some(c => c.defId === d));

/**
 * What must hold in every state of a game, after any accepted action:
 * - its shape: every field is what the types say, and more (test/lib/state.ts);
 * - the purity set of test/reducer/purity.test.ts: players, the deadline against who is
 *   pending, the counts of missed deadlines, unique card ids;
 * - the stack and limbo name the same cards;
 * - WP: never below 0 (the engine clamps damage and refuses a payment it can't take);
 *   and with the game running, no final-blow window and an empty stack, both players have
 *   at least 1 WP (CONTRACT §8: a player below 1 WP on an empty stack has hit zero, which
 *   opens a window or ends the game);
 * - a finished game names a winner with an end reason that has a claim; online, never
 *   aborted, and while running exactly one player is to act, never in replenish, which a
 *   turn passes through within one move;
 * - the plays since the stack was last empty are there while cards lie on it, each of those
 *   cards among them, and gone once it is empty; how the damage counts is asked before the
 *   last answers to an attack, and kept until the damage is dealt, no longer;
 * - online: both players' clocks, and the deadline that follows from them (clocks.ts);
 *   a local game has none (CONTRACT §6.8);
 * - the game can always go on: the pending player's own timeout is accepted.
 */
export function stateFindings(s: GameState, ctx: StateCtx): Found {
  const out: Found = [];
  const players = [s.player1, s.player2];
  const bad = (id: string, detail: string) => out.push([id, detail]);

  const shape = validateGameState(s);
  if (shape) bad('shape', shape);

  if (!players.includes(s.currentTurn)) bad('players', `currentTurn ${s.currentTurn}`);
  if (!players.includes(s.priorityPlayer)) bad('players', `priorityPlayer ${s.priorityPlayer}`);
  if (s.winner !== undefined && !players.includes(s.winner)) bad('players', `winner ${s.winner}`);

  const pending = getPending(s);
  if (pending === null) {
    if (s.deadline != null) bad('deadline', 'a deadline while nobody is pending');
  } else if (!deadlineMatches(s.deadline, pending)) {
    bad('deadline', `deadline ${show(s.deadline)} for pending ${show(pending)}`);
  }
  for (const [uid, n] of Object.entries(s.timeouts ?? {})) {
    if (!players.includes(uid) || !Number.isInteger(n) || n < 0) bad('timeouts', `${uid}: ${n}`);
  }

  const cards = cardsIn(s);
  const seen = new Set<string>();
  for (const { card } of cards) {
    if (seen.has(card.id)) bad('ids', `card id ${card.id} twice`);
    seen.add(card.id);
  }
  // Every card on the stack waits in its caster's limbo, and nothing else waits there.
  const limbo = new Map(cards.filter(c => c.zone === 'limbo').map(c => [c.card.id, c]));
  for (const e of s.stack) {
    const c = limbo.get(e.cardInstanceId);
    if (!c || c.uid !== e.playerId || c.card.defId !== e.cardDefId) bad('limbo', `stack entry ${show(e)} has no card in its caster's limbo`);
    limbo.delete(e.cardInstanceId);
  }
  for (const id of limbo.keys()) bad('limbo', `card ${id} in limbo with no stack entry`);

  for (const uid of players) {
    const wp = wpOf(s, uid);
    if (!Number.isInteger(wp) || wp < 0) bad('wp', `${uid} has ${wp} WP`);
  }
  if (!s.winner && !s.aborted && !s.finalBlow && s.stack.length === 0) {
    for (const uid of players) {
      if (wpOf(s, uid) < 1) bad('zero', `${uid} has ${wpOf(s, uid)} WP on an empty stack, the game running and no final-blow window`);
    }
  }
  // A completed win ends the game at once. Not in a final-blow window, which may have opened first, nor while both
  // players are below 1 WP with cards left on the stack (CONTRACT §8, the check, step 2).
  const bothBelow = players.every(uid => wpOf(s, uid) < 1);
  if (!s.winner && !s.aborted && !s.finalBlow && !bothBelow && completedBy(s).length > 0) {
    bad('completed', `${completedBy(s).join(' and ')} completed a win and the game goes on`);
  }

  if (s.winner) {
    if (!(END_REASONS as readonly string[]).includes(s.endReason ?? '') || s.endReason === 'noancient') {
      bad('end', `winner ${s.winner} with endReason ${String(s.endReason)}`);
    }
    if (claimWhyFor(s.endReason) === null) bad('end', `no claim for endReason ${String(s.endReason)}`);
  }
  if (ctx.online && s.aborted) bad('end', `an online game aborted: ${show(s.aborted)}`);
  if (ctx.online && !s.winner) {
    if (!pending || pending.actors.length !== 1 || toActOf(s) === '') bad('toAct', `online, running, pending ${show(pending)}`);
    if (s.phase === 'replenish') bad('phase', 'online, running, and it waits in replenish');
  }
  if (!s.winner && !s.aborted && !s.finalBlow) {
    if (s.stack.length === 0 && (s.stackHistoryPlays.length > 0 || s.stackWarPlayer !== undefined)) {
      bad('history', `the stack is empty, and its plays are ${show(s.stackHistoryPlays)} (Stack War: ${String(s.stackWarPlayer)})`);
    }
    for (const e of s.stack) {
      const play = s.stackHistoryPlays.find(p => p.id === e.id);
      if (!play || play.playerId !== e.playerId || play.defId !== e.cardDefId || play.takenBy !== undefined) bad('history', `stack entry ${show(e)} and its play ${show(play)}`);
    }
    if ((s.pendingDamageChoice || s.damageMode !== undefined) && !(s.phase === 'combat' && s.combatStep === 'pre-damage')) {
      bad('damage', `the damage choice (open: ${String(s.pendingDamageChoice)}, made: ${String(s.damageMode)}) in ${s.phase} ${s.combatStep}`);
    }
    if (s.pendingDamageChoice && s.damageMode !== undefined) bad('damage', `asked again how the damage counts, after ${s.damageMode}`);
  }

  if (s.finalBlow) {
    if (!players.includes(s.finalBlow.uid)) bad('finalBlow', `striker ${s.finalBlow.uid}`);
    if (!s.winner && pending && !['finalBlow', 'stack', 'discard', 'recycle'].includes(pending.kind)) {
      bad('finalBlow', `a final-blow window waits on ${pending.kind}`);
    }
  }

  if (ctx.limits) for (const [id, detail] of clockFindings(s, ctx.limits)) bad(id, detail);
  else if (s.clocks || s.deadline?.since !== undefined || s.deadline?.from !== undefined) bad('clock', `a local game with clocks: ${show(s.clocks)}, ${show(s.deadline)}`);

  if (pending && !s.winner && !s.aborted) {
    const own = applyAction(s, pending.actors[0], { t: 'claimTimeout' }, { now: s.deadline?.at ?? 0, online: ctx.online });
    if (!own.ok) bad('stuck', `the pending player's own timeout is refused (${pending.kind}): ${own.reason}`);
    // The other player's claim: refused until the stored deadline, taken from it on
    // (in play the replay asks for turnGraceMs more: game.ts).
    const waiting = pending.actors.length === 1 && s.deadline ? other(s, pending.actors[0]) : null;
    if (waiting) {
      const at = applyAction(s, waiting, { t: 'claimTimeout' }, { now: s.deadline!.at, online: ctx.online });
      if (!at.ok) bad('stuck', `the waiting player's claim at the deadline is refused (${pending.kind}): ${at.reason}`);
      if (applyAction(s, waiting, { t: 'claimTimeout' }, { now: s.deadline!.at - 1, online: ctx.online }).ok) {
        bad('stuck', `the waiting player's claim 1 ms before the deadline is taken (${pending.kind})`);
      }
    }
  }
  return out;
}

/** The engine rules that may make a card or take one out of the game, each with its reason. */
const CREATED_BY: Readonly<Record<string, (a: GameAction, prev: GameState, by: Uid) => boolean>> = {
  // A fresh Ancient instance: the opening pick, and the new one after a Grow or for a Cancel.
  ancient: a => a.t === 'selectAncient' || a.t === 'reselectAncient',
  // Nest of Swarm makes two Insects.
  insect: (a, prev, by) => a.t === 'useAncient' && playerOf(prev, by).ancient?.defId === 'nest_of_swarm',
  // Power Summon's Merfolk token and Storm Flyer's token come from a stack ritual: whatever resolves the stack.
  merfolk: () => true,
  flyer_token: () => true,
  // Evolve turns a landscape into an evolved being.
  evolved: a => a.t === 'evolve',
};
const kindOfNew = (defId: string): string =>
  (ANCIENTS.includes(defId) ? 'ancient' : defId.startsWith('evolved_') ? 'evolved' : defId);

/**
 * What must hold from one state to the next for an accepted action:
 * - seq goes up by exactly one;
 * - card conservation: no card id appears or disappears, and none changes its card,
 *   except by an allow-listed rule (CREATED_BY, and the three that remove a card: Evolve
 *   replaces its landscape, a new Ancient replaces the old one, and an Ancient that is
 *   used is gone). A new card always takes a fresh id from the counter;
 * - a voluntary action resets its actor's count of missed deadlines, and nobody else's
 *   changes (claims are checked in game.ts);
 * - final blow (CONTRACT §8): a window opens only for a striker who can strike, and it
 *   always ends the game; a player who hits zero and can strike is never denied the
 *   window;
 * - how the game ended agrees with the move and the state: life (the winner has WP),
 *   landscapes, imagination, everyKind, deck, noLandscapes, concede, abandon, time, afk.
 *   And a turn that has passed on has ended none of the ways its end can;
 * - the events: a gameOver exactly when the game ends, a timeout per claimed timeout.
 */
export function stepFindings(prev: GameState, by: Uid, action: GameAction, next: GameState, events: readonly GameEvent[], ctx: StateCtx): Found {
  const out: Found = [];
  const bad = (id: string, detail: string) => out.push([id, detail]);

  const prevSeq = typeof prev.seq === 'number' ? prev.seq : 0;
  if (next.seq !== prevSeq + 1) bad('seq', `seq ${prevSeq} became ${next.seq}`);

  // Card conservation.
  const before = new Map(cardsIn(prev).map(c => [c.card.id, c]));
  const after = new Map(cardsIn(next).map(c => [c.card.id, c]));
  const mayRemove = new Set<string>();
  if (action.t === 'evolve') mayRemove.add(action.landscapeId);
  if (action.t === 'reselectAncient' || action.t === 'useAncient') {
    const old = playerOf(prev, by).ancient;
    if (old) mayRemove.add(old.id);
    if (action.t === 'useAncient' && playerOf(next, by).ancient) bad('cards', `${old?.defId} was used and is still there`);
  }
  for (const [id, c] of before) {
    const now = after.get(id);
    if (!now) {
      if (!mayRemove.has(id)) bad('cards', `${c.card.defId} ${id} (${c.uid}'s ${c.zone}) left the game on ${action.t}`);
      else if (action.t === 'evolve' && !(c.zone === 'battlefield' && c.card.defId === 'landscape')) bad('cards', `evolve took ${c.card.defId} ${id} from ${c.zone}`);
    } else if (now.card.defId !== c.card.defId) {
      bad('cards', `${id} was ${c.card.defId} and is ${now.card.defId}`);
    }
  }
  const lo = prev.nextId;
  const hi = next.nextId;
  for (const [id, c] of after) {
    if (before.has(id)) continue;
    const n = idNumber(id);
    const rule = CREATED_BY[kindOfNew(c.card.defId)];
    if (!(n >= lo && n < hi)) bad('cards', `new card ${c.card.defId} ${id} without a fresh id (counter ${lo} → ${hi})`);
    else if (!rule || !rule(action, prev, by)) bad('cards', `${c.card.defId} ${id} appeared on ${action.t}`);
  }

  // Missed deadlines: a voluntary action resets its actor's count, and changes nobody else's.
  if (action.t !== 'claimTimeout' && action.t !== 'claimAbandon') {
    for (const uid of [prev.player1, prev.player2]) {
      const was = prev.timeouts?.[uid] ?? 0;
      const is = next.timeouts?.[uid] ?? 0;
      if (uid === by ? is !== 0 : is !== was) bad('missed', `${action.t} by ${by}: ${uid}'s missed deadlines ${was} → ${is}`);
    }
  } else if (action.t === 'claimAbandon') {
    for (const uid of [prev.player1, prev.player2]) {
      if ((prev.timeouts?.[uid] ?? 0) !== (next.timeouts?.[uid] ?? 0)) bad('missed', `claimAbandon changed ${uid}'s missed deadlines`);
    }
  }

  // Final blow.
  if (!prev.finalBlow && next.finalBlow) {
    if (!finalBlowPlan(next, next.finalBlow.uid)) bad('finalBlow', `a window for ${next.finalBlow.uid}, who has no final blow`);
  }
  if (prev.finalBlow && !next.finalBlow && !next.winner) bad('finalBlow', 'a final-blow window closed and the game goes on');
  const ended = !!next.winner && !prev.winner;
  if (ended && !prev.finalBlow && (next.endReason === 'life' || next.endReason === 'finalBlow')) {
    const loser = other(next, next.winner!);
    const undecided: GameState = { ...next, winner: undefined, endReason: undefined };
    if (finalBlowPlan(undecided, loser)) bad('finalBlow', `${loser} lost (${next.endReason}) with a final blow in hand and no window`);
  }

  // A turn that has passed on: its player had cards left to draw, and both players a landscape in play or never one.
  const turnPlayer = prev.currentTurn;
  if (next.currentTurn !== turnPlayer && next.endReason !== 'everyKind') {
    if (playerOf(prev, turnPlayer).deck.length === 0) bad('end', `the turn of ${turnPlayer} passed on with an empty deck`);
    for (const uid of [next.player1, next.player2]) {
      const ps = playerOf(next, uid);
      if (ps.hadLandscape && landscapesInPlay(ps) === 0) bad('end', `the turn of ${turnPlayer} passed on, and ${uid} has no landscape in play`);
    }
    if (hasEveryKind(playerOf(next, next.currentTurn))) bad('end', `the turn of ${next.currentTurn} began with one of every kind, and the game goes on`);
  }

  // How it ended.
  if (ended) {
    const w = next.winner!;
    const loser = other(next, w);
    switch (next.endReason) {
      case 'life':
        if (wpOf(next, w) < 1) bad('end', `life: the winner ${w} has ${wpOf(next, w)} WP`);
        // A completed win beats hitting zero (CONTRACT §8), and nothing completes one inside a final-blow window.
        if (completedBy(next).length > 0) bad('end', `life, though ${completedBy(next).join(' and ')} completed a win`);
        break;
      case 'landscapes': {
        const n = landscapesInPlay(playerOf(next, w));
        if (n < 10) bad('end', `landscapes: the winner has ${n}`);
        break;
      }
      case 'everyKind':
        if (next.currentTurn !== w || turnPlayer !== loser || !hasEveryKind(playerOf(next, w))) bad('end', `everyKind on ${action.t} for ${w}, in the turn of ${next.currentTurn}`);
        break;
      case 'deck':
        if (turnPlayer !== w || next.currentTurn !== w || playerOf(next, w).deck.length > 0) bad('end', `deck on ${action.t}: the winner ${w} has ${playerOf(next, w).deck.length} cards left, in the turn of ${turnPlayer}`);
        break;
      case 'noLandscapes':
        // Either player's turn; when neither has one, its player wins.
        if (next.currentTurn !== turnPlayer || !playerOf(next, loser).hadLandscape || landscapesInPlay(playerOf(next, loser)) > 0
          || (w !== turnPlayer && playerOf(next, w).hadLandscape && landscapesInPlay(playerOf(next, w)) === 0)) bad('end', `noLandscapes on ${action.t}: the loser ${loser} has ${landscapesInPlay(playerOf(next, loser))} in play, in the turn of ${turnPlayer}`);
        break;
      case 'imagination': {
        const n = w === next.player1 ? next.p1FieldOfImaginationSacCount : next.p2FieldOfImaginationSacCount;
        if (n < 5) bad('end', `imagination: the winner has ${n} uses`);
        break;
      }
      case 'concede':
        if (action.t !== 'concede' || w !== other(next, by)) bad('end', `concede ending on ${action.t} by ${by}, winner ${w}`);
        break;
      case 'abandon':
        if (action.t !== 'claimAbandon' || w !== by || !ctx.online) bad('end', `abandon ending on ${action.t} by ${by}, winner ${w}`);
        break;
      case 'time':
      case 'afk': {
        // Only the timeout of the player who was asked, and only with their whole game clock used up by its deadline, or
        // idleMs of being asked without an answer of their own (not in a final-blow window, which decides itself).
        const wait = prev.deadline;
        const clock = prev.clocks?.[loser];
        const byTime = next.endReason === 'time';
        const used = !wait || !clock ? -1 : wait.at + (byTime ? clock.game - wait.since! : clock.idle - Math.max(wait.since!, wait.from!));
        const least = (byTime ? ctx.limits?.gameClockMs : ctx.limits?.idleMs) ?? Infinity;
        if (action.t !== 'claimTimeout' || wait?.actors[0] !== loser || !(used >= least) || (!byTime && prev.finalBlow)) {
          bad('end', `${next.endReason} ending on ${action.t} by ${by}: the loser ${loser} had used ${used} ms of ${least} (${show(wait)})`);
        }
        break;
      }
      default:
        break;
    }
    if (action.t === 'concede' && next.endReason !== 'concede') bad('end', `a concede ended the game as ${String(next.endReason)}`);
  } else if (action.t === 'concede' || action.t === 'claimAbandon') {
    bad('end', `${action.t} did not end the game`);
  }

  // Events.
  const overs = events.filter(e => e.k === 'gameOver');
  if (ended !== (overs.length === 1) || overs.length > 1) bad('events', `ended ${ended} with ${overs.length} gameOver events`);
  for (const e of overs) {
    if (e.k === 'gameOver' && (e.winner !== next.winner || e.why !== next.endReason)) bad('events', `gameOver ${show(e)} for ${next.winner} ${next.endReason}`);
  }
  const timeouts = events.filter(e => e.k === 'timeout').length;
  if ((action.t === 'claimTimeout') !== (timeouts === 1) || timeouts > 1) bad('events', `${action.t} with ${timeouts} timeout events`);
  return out;
}
