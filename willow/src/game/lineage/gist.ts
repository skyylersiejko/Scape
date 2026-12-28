// A decision's moves in Willow's lineage: the cards in codes (codes.ts) and everything else by its role from the
// decider's side, so that the same gist names the same decision in either seat. One token a move, joined by `;`:
//
//   pass  next  end                     passPriority, advancePhase, endTurn
//   p:<card><aim>                       playCard        u:<ancient><aim>   useAncient
//   x  n:<ancient>                      exileCancel, then reselectAncient
//   sl<n>                               n landscapes given up for Will-Power, one after another
//   r+<card>  rd  rf  ra<aim>           ritualAdd, ritualDraw, ritualForm, resolveRitualTarget
//   cu:<card>  st:<card><aim>  ev:<wp>  no:<card>  lb  sa  d3:<cards>
//   k:<cards>                           the attackers (k:- none)
//   b:<blocker>><attacker>,…            the blocks (b:- none)
//   di:<card>  rc:<card>  dm:a|m        discard, recycle (Cavern of the See), the damage choice
//
// An aim is >o (the other player), >s (oneself), >m<card> (a being of mine), >t<card> (one of theirs), >k<card>.<m|t>
// (a card on the stack, and whose), >h<card> (a card of their hand), >x (anything else). At most MOVE_MAX characters:
// a longer decision is none a lesson keeps.
import type { CardInstance, GameState } from '../../types';
import type { GameAction, Target, Uid } from '../actions/types';
import { getOpponentState, getPlayerState } from '../engine';
import { opponentOf } from '../pending';
import { canAttack, canBlock, inPlay } from '../rules';
import { LINEAGE_MOVE_MAX } from '../../net/contract';
import { codeOf, codesOf } from './codes';
import type { DecisionKind } from './situation';

export const MOVE_MAX = LINEAGE_MOVE_MAX;

const ADVANCE: GameAction = { t: 'advancePhase' };
const FINISH: GameAction = { t: 'finishBlocks' };

/** Where `target` points, seen from `uid`. */
function aimOf(state: GameState, uid: Uid, target: Target | undefined): string {
  if (target === undefined) return '';
  if (target === 'opponent' || target === opponentOf(state, uid)) return '>o';
  if (target === uid) return '>s';
  const me = getPlayerState(state, uid);
  const them = getOpponentState(state, uid);
  const mine = [...me.battlefield, ...me.ritualZone].find(c => c.id === target);
  if (mine) return `>m${codeOf(mine.defId)}`;
  const theirs = [...them.battlefield, ...them.ritualZone].find(c => c.id === target);
  if (theirs) return `>t${codeOf(theirs.defId)}`;
  const entry = state.stack.find(e => e.id === target);
  if (entry) return `>k${codeOf(entry.cardDefId)}.${entry.playerId === uid ? 'm' : 't'}`;
  const held = them.hand.find(c => c.id === target);
  if (held) return `>h${codeOf(held.defId)}`;
  return '>x';
}

/** Every card the state knows of, by its id. */
const cardsOf = (state: GameState): Map<string, CardInstance> => new Map(
  [state.p1State, state.p2State].flatMap(ps => [...ps.hand, ...ps.battlefield, ...ps.yard, ...ps.ritualZone, ...ps.limbo, ...ps.exile, ...(ps.ancient ? [ps.ancient] : [])])
    .map(c => [c.id, c]),
);

/** One move's token, in the state before it. */
function token(state: GameState, uid: Uid, move: GameAction, cards: Map<string, CardInstance>): string {
  const code = (id: string): string => codeOf(cards.get(id)?.defId ?? '');
  switch (move.t) {
    case 'passPriority': return 'pass';
    case 'advancePhase': return 'next';
    case 'endTurn': return 'end';
    case 'playCard': return `p:${code(move.cardId)}${aimOf(state, uid, move.target)}`;
    case 'useAncient': return `u:${codeOf(getPlayerState(state, uid).ancient?.defId ?? '')}${aimOf(state, uid, move.target)}`;
    case 'exileCancel': return 'x';
    case 'reselectAncient': case 'selectAncient': return `n:${codeOf(move.defId)}`;
    case 'sacrificeLandscape': return 'sl';
    case 'ritualAdd': return `r+${code(move.cardId)}`;
    case 'ritualDraw': return 'rd';
    case 'ritualForm': return 'rf';
    case 'resolveRitualTarget': return `ra${aimOf(state, uid, move.target)}`;
    case 'cultivate': return `cu:${code(move.yardBeingId)}`;
    case 'study': return `st:${code(move.yardSpellId)}${aimOf(state, uid, move.target)}`;
    case 'evolve': return `ev:${move.wp}`;
    case 'nourish': return `no:${code(move.beingId)}`;
    case 'lastBreath': return 'lb';
    case 'sacAncientAndLandscapes': return 'sa';
    case 'discardThree': return `d3:${codesOf(move.cardIds.map(id => cards.get(id)?.defId ?? '')).join('.')}`;
    case 'declareAttackers': return `k:${(move.on && codesOf(move.cardIds.map(id => cards.get(id)?.defId ?? '')).join('.')) || '-'}`;
    case 'declareBlockers': return `b:${blockPairs(move.pairs, cards).join(',')}`;
    case 'finishBlocks': return 'b:-';
    case 'discard': return `di:${code(move.cardId)}`;
    case 'recycle': return `rc:${code(move.cardId)}`;
    case 'chooseDamageMode': return `dm:${move.mode === 'additive' ? 'a' : 'm'}`;
    default: return '?';
  }
}

const blockPairs = (pairs: ReadonlyArray<readonly [string, string]>, cards: Map<string, CardInstance>): string[] =>
  pairs.map(([blocker, attacker]) => `${codeOf(cards.get(blocker)?.defId ?? '')}>${codeOf(cards.get(attacker)?.defId ?? '')}`).sort();

/**
 * The gist of `moves`, made by `uid` one after another from `state`, as a decision of this kind; null when it is longer
 * than MOVE_MAX or names a move no lesson keeps. Attackers and blocks are named by what they come to: the step's own
 * moving on, and the blocks' end, are part of them.
 */
export function gistOf(state: GameState, uid: Uid, kind: DecisionKind, moves: readonly GameAction[]): string | null {
  const cards = cardsOf(state);
  let gist: string;
  if (kind === 'k') {
    const attack = moves.find((m): m is Extract<GameAction, { t: 'declareAttackers' }> => m.t === 'declareAttackers' && m.on);
    gist = token(state, uid, attack ?? { t: 'declareAttackers', cardIds: [], on: true }, cards);
  } else if (kind === 'b') {
    const pairs = moves.flatMap(m => (m.t === 'declareBlockers' ? m.pairs : []));
    gist = pairs.length > 0 ? `b:${blockPairs(pairs, cards).join(',')}` : 'b:-';
  } else {
    // Every move named in the state the decision began in: a card keeps its id wherever it goes.
    gist = compress(moves.map(move => token(state, uid, move, cards))).join(';');
  }
  return gist.length <= MOVE_MAX && !gist.includes('?') ? gist : null;
}

/** Landscapes given up one after another are one token with their number. */
function compress(tokens: readonly string[]): string[] {
  const out: string[] = [];
  for (const t of tokens) {
    const last = out.at(-1);
    if (t === 'sl' && last && /^sl\d+$/.test(last)) out[out.length - 1] = `sl${Number(last.slice(2)) + 1}`;
    else out.push(t === 'sl' ? 'sl1' : t);
  }
  return out;
}

/**
 * The attackers or the blocks that a gist names, as `uid`'s moves in `state`: each card of the gist taken by a being
 * of theirs that can do it. Null when they haven't the beings for it.
 */
export function movesOfGist(state: GameState, uid: Uid, kind: 'k' | 'b', gist: string): GameAction[] | null {
  const me = getPlayerState(state, uid);
  if (kind === 'k') {
    if (!gist.startsWith('k:')) return null;
    if (gist === 'k:-') return [ADVANCE];
    const free = me.battlefield.filter(canAttack);
    const cardIds: string[] = [];
    for (const code of gist.slice(2).split('.')) {
      const i = free.findIndex(c => codeOf(c.defId) === code);
      if (i < 0) return null;
      cardIds.push(free.splice(i, 1)[0].id);
    }
    return [{ t: 'declareAttackers', cardIds, on: true }, ADVANCE];
  }
  if (!gist.startsWith('b:')) return null;
  if (gist === 'b:-') return [FINISH];
  const them = getOpponentState(state, uid);
  const attackers = inPlay(them).filter(c => them.attackers.includes(c.id));
  const free = me.battlefield.filter(canAttack);
  const blocked = new Map<CardInstance, number>();
  const moves: GameAction[] = [];
  for (const pair of gist.slice(2).split(',')) {
    const [blockerCode, attackerCode] = pair.split('>');
    const named = attackers.filter(c => codeOf(c.defId) === attackerCode);
    if (named.length === 0) return null;
    // Attackers of one name are blocked one each before any of them twice.
    const attacker = named.reduce((a, b) => ((blocked.get(b) ?? 0) < (blocked.get(a) ?? 0) ? b : a));
    const blocker = free.find(c => codeOf(c.defId) === blockerCode && canBlock(c, attacker));
    if (!blocker) return null;
    free.splice(free.indexOf(blocker), 1);
    blocked.set(attacker, (blocked.get(attacker) ?? 0) + 1);
    moves.push({ t: 'declareBlockers', pairs: [[blocker.id, attacker.id]] });
  }
  return [...moves, FINISH];
}
