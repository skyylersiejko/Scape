// What kind of decision a player faces, and its name in Willow's lineage: a few rough facts seen from whoever is
// to decide ("me" and "them"), never seats, uids or card ids, and nothing the decider can't see. So a lesson
// learned in the player's seat fits Willow's (the owner, 24 Dec 2026: "creating graph of the game like a bst ...
// if the opponent did a better job at any decision it would add that state to its understanding").
//
//   m  a play of the main phase   m|wp:<mine>,<theirs>|ls:<landscapes>|pay:<cards I can pay for>|bd:<board>|rz:<ritual zone>
//   k  the attackers               k|me:<my beings that can attack>|them:<their beings standing>|wp:<theirs>|dp:<damage prevented>
//   b  the blocks                  b|at:<their attackers>|me:<my beings standing>|wp:<mine>
//   a  an answer with priority     a|top:<the stack's top card>.<m|t>|wp:<mine>|pay:<spells I can pay for>
//   d  a card to discard           d|hand:<my hand>
//   r  the card of theirs to take  r|hand:<their hand, which I see>
// Will-Power in five bands (0-3, 4-7, 8-12, 13-19, 20+), landscapes in play in three (0-3, 4-6, 7+), the board
// behind, even or ahead by the power of the beings in play. At most LINEAGE_KEY_MAX characters.
import type { CardInstance, GameState, PlayerGameState } from '../../types';
import type { Uid } from '../actions/types';
import { CARD_DEFS } from '../constants';
import { getOpponentState, getPlayerState } from '../engine';
import { isQuiet } from '../legal';
import { getPending } from '../pending';
import { canAttack, damagePrevented, inPlay, isBeing, isLandscape, powerOf, priceOf } from '../rules';
import { LINEAGE_KEY_MAX } from '../../net/contract';
import { codeOf } from './codes';

export type DecisionKind = 'm' | 'k' | 'b' | 'a' | 'd' | 'r';

/** The longest name, and the most cards one list of it names. */
export const KEY_MAX = LINEAGE_KEY_MAX;
const LIST_MAX = 10;

/** The kind of decision `uid` faces in `state`; null where the game doesn't wait for them, or for nothing a lesson is about. */
export function decisionKind(state: GameState, uid: Uid): DecisionKind | null {
  const pending = getPending(state);
  if (!pending || !pending.actors.includes(uid)) return null;
  switch (pending.kind) {
    case 'main': return state.phase === 'combat' ? 'k' : 'm';
    case 'blocks': return 'b';
    case 'stack': case 'respond': case 'predamage': return state.finalBlow || isQuiet(state, uid) ? null : 'a';
    case 'discard': return 'd';
    case 'recycle': return 'r';
    default: return null;
  }
}

const band = (wp: number): number => (wp <= 3 ? 0 : wp <= 7 ? 1 : wp <= 12 ? 2 : wp <= 19 ? 3 : 4);
const landBand = (n: number): number => (n <= 3 ? 0 : n <= 6 ? 1 : 2);
/** These cards' codes in order, the first LIST_MAX of them; `-` for none. */
const list = (cards: readonly CardInstance[]): string => {
  const codes = cards.map(c => codeOf(c.defId)).sort().slice(0, LIST_MAX);
  return codes.length > 0 ? codes.join(',') : '-';
};
/** Each code once. */
const kinds = (cards: readonly CardInstance[]): string => list([...new Map(cards.map(c => [c.defId, c])).values()]);
const standing = (ps: PlayerGameState): CardInstance[] => inPlay(ps).filter(c => isBeing(c) && !c.exhausted);
const power = (ps: PlayerGameState): number => inPlay(ps).filter(isBeing).reduce((sum, c) => sum + powerOf(c), 0);
const payable = (ps: PlayerGameState, c: CardInstance): boolean => {
  const { cost, have } = priceOf(ps, c);
  return cost <= have;
};

/** The name of the situation in which `uid` makes a decision of this kind; null when the game doesn't wait for one. */
export function situationOf(state: GameState, uid: Uid, kind: DecisionKind | null = decisionKind(state, uid)): string | null {
  if (kind === null) return null;
  const me = getPlayerState(state, uid);
  const them = getOpponentState(state, uid);
  let name: string;
  switch (kind) {
    case 'm': {
      const diff = power(me) - power(them);
      const board = diff < -2 ? 'b' : diff > 2 ? 'a' : 'e';
      const pay = me.hand.filter(c => !isLandscape(c) && payable(me, c));
      name = `m|wp:${band(me.willPower)},${band(them.willPower)}|ls:${landBand(inPlay(me).filter(isLandscape).length)}|pay:${kinds(pay)}|bd:${board}|rz:${list(me.ritualZone)}`;
      break;
    }
    case 'k':
      name = `k|me:${list(inPlay(me).filter(canAttack))}|them:${list(standing(them))}|wp:${band(them.willPower)}|dp:${damagePrevented(state) ? 1 : 0}`;
      break;
    case 'b': {
      const attackers = inPlay(them).filter(c => them.attackers.includes(c.id));
      name = `b|at:${list(attackers)}|me:${list(standing(me))}|wp:${band(me.willPower)}`;
      break;
    }
    case 'a': {
      const top = state.stack.at(-1);
      const spells = me.hand.filter(c => CARD_DEFS[c.defId]?.type === 'spell' && payable(me, c));
      name = `a|top:${top ? `${codeOf(top.cardDefId)}.${top.playerId === uid ? 'm' : 't'}` : '-'}|wp:${band(me.willPower)}|pay:${kinds(spells)}`;
      break;
    }
    case 'd':
      name = `d|hand:${list(me.hand)}`;
      break;
    case 'r':
      name = `r|hand:${list(them.hand)}`;
      break;
  }
  return name.slice(0, KEY_MAX);
}
