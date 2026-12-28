// The small questions of the rules about a card, each answered in one place: the engine, the
// screen and Willow all ask here. Pure functions, no state changed.
import type { CardInstance, GameState, PlayerGameState } from '../types';
import type { Uid } from './actions/types';
import { CARD_DEFS, MAX_LANDSCAPES_PER_TURN_HARD_CAP } from './constants';

export const isBeing = (card: CardInstance): boolean => CARD_DEFS[card.defId]?.type === 'being';
export const isLandscape = (card: CardInstance): boolean => CARD_DEFS[card.defId]?.type === 'landscape';

/** A being's power, as it stands on the card: damage doesn't weaken it. */
export const powerOf = (card: CardInstance): number => CARD_DEFS[card.defId]?.power ?? 0;

/** The damage a being can still take: at 0 it dies. `counters` is the damage it has taken this turn. */
export const toughnessLeft = (card: CardInstance): number => (CARD_DEFS[card.defId]?.toughness ?? 0) - card.counters;

/** A player's landscapes and beings in play. Those in the ritual zone are, until their ritual happens. */
export const inPlay = (ps: PlayerGameState): CardInstance[] =>
  [...ps.battlefield, ...ps.ritualZone.filter(c => CARD_DEFS[c.defId]?.type !== 'spell')];

/** Whether `card`, in play, may attack: a being that stands, also in the turn it came. */
export const canAttack = (card: CardInstance): boolean => isBeing(card) && !card.exhausted;

/** Whether `blocker` may block `attacker`: a being that stands, and only a flyer reaches a flyer. */
export const canBlock = (blocker: CardInstance, attacker: CardInstance): boolean =>
  canAttack(blocker) && (!!CARD_DEFS[blocker.defId]?.isFlyer || !CARD_DEFS[attacker.defId]?.isFlyer);

/** Whether a player has had a landscape and has none in play now: whoever hasn't by the end of a turn, anybody's, loses the game. */
export const landless = (ps: PlayerGameState): boolean => ps.hadLandscape && !inPlay(ps).some(isLandscape);

/** Whether this turn's end, as things are, loses `uid` the game for want of a landscape. In their own turn an empty deck, or the other player's want of one, wins it first (engine.ts, endStep). */
export function losesLandless(state: GameState, uid: string): boolean {
  const [me, foe] = state.player1 === uid ? [state.p1State, state.p2State] : [state.p2State, state.p1State];
  return landless(me) && !(state.currentTurn === uid && (me.deck.length === 0 || landless(foe)));
}

/** The beings that can block. Which attacker each may block, `canBlock` says. */
export const standingBeings = (ps: PlayerGameState): CardInstance[] => ps.battlefield.filter(c => isBeing(c) && !c.exhausted);

/** The landscapes that can still be exhausted to pay for a being. */
export const standingLandscapes = (ps: PlayerGameState): CardInstance[] => ps.battlefield.filter(c => isLandscape(c) && !c.exhausted);

/**
 * What it costs the player of `ps` to play `card`, and what they have for it: Will-Power for a
 * spell, landscapes that stand for a being. A landscape costs nothing. A Wasp has a second price
 * on top (WaspPay), and a Grow costs as many times its price as the player will have cast one in
 * this turn.
 */
export function priceOf(ps: PlayerGameState, card: CardInstance): { cost: number; have: number } {
  const def = CARD_DEFS[card.defId];
  const times = card.defId === 'grow' ? 1 + ps.castThisTurn.filter(d => d === 'grow').length : 1;
  return { cost: times * (def?.cost ?? 0), have: def?.type === 'spell' ? ps.willPower : standingLandscapes(ps).length };
}

/** The landscapes of this turn of `uid`: how many they may play (one in the first turn, two in the second, three from then on), have played and have left. */
export function landscapesOf(state: GameState, uid: Uid): { most: number; played: number; left: number } {
  const first = state.player1 === uid;
  const most = Math.min(first ? state.p1TurnCount : state.p2TurnCount, MAX_LANDSCAPES_PER_TURN_HARD_CAP);
  const played = first ? state.p1LandscapesThisTurn : state.p2LandscapesThisTurn;
  return { most, played, left: most - played };
}

const DAMAGE: Readonly<Record<string, number>> = { ignite: 2, spike: 4, smoldering_volcano: 3 };

/** What a spell or an Ancient deals to what it is aimed at; 0 for one that deals no damage. An Ignite deals 1 more for every other one cast on the same stack that no Cancel takes (engine.ts, addedDamage). */
export const damageOf = (defId: string): number => DAMAGE[defId] ?? 0;

/** Whether nothing deals damage now: Misty Isle or Last Breath was used this turn. What somebody pays is no damage. */
export const damagePrevented = (state: GameState): boolean => state.mistTurn === state.turnNumber;

/** What a card in play is worth when it is given up to study a spell, which has to come to the spell's cost: a being its power, a landscape 1. */
export const studyWorth = (card: CardInstance): number => (isLandscape(card) ? 1 : powerOf(card));

/** The damage that studying `spell` does to its player, at once: twice its cost. */
export const studyDamage = (state: GameState, spell: CardInstance): number =>
  (damagePrevented(state) ? 0 : 2 * (CARD_DEFS[spell.defId]?.cost ?? 0));

/**
 * Whether the step is one player's alone, as in Magic: the turn player's cards stand up, they choose the attackers,
 * or the defender chooses the blockers. Nobody has a card to cast in it, and it ends when that player is done.
 */
export const isOnePlayers = ({ phase, combatStep }: GameState): boolean =>
  phase === 'replenish' || (phase === 'combat' && (combatStep === 'attackers' || combatStep === 'blocks'));
