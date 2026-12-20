// The small questions of the rules about a card, each answered in one place: the engine, the
// screen and Willow all ask here. Pure functions, no state changed.
import type { CardInstance } from '../types';
import { CARD_DEFS } from './constants';

/** A being's power, as it stands on the card: damage doesn't weaken it. */
export const powerOf = (card: CardInstance): number => CARD_DEFS[card.defId]?.power ?? 0;

/** The damage a being can still take: at 0 it dies. `counters` is the damage it has taken this turn. */
export const toughnessLeft = (card: CardInstance): number => (CARD_DEFS[card.defId]?.toughness ?? 0) - card.counters;

/** Whether `blocker` may block `attacker`: a being that stands, and only a flyer reaches a flyer. */
export function canBlock(blocker: CardInstance, attacker: CardInstance): boolean {
  const def = CARD_DEFS[blocker.defId];
  return def?.type === 'being' && !blocker.exhausted && (!!def.isFlyer || !CARD_DEFS[attacker.defId]?.isFlyer);
}

const DAMAGE: Readonly<Record<string, number>> = { ignite: 2, spike: 4, smoldering_volcano: 3 };

/** What a spell or an Ancient deals to what it is aimed at; 0 for one that deals no damage. */
export const damageOf = (defId: string): number => DAMAGE[defId] ?? 0;
