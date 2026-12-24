// The same position with what the decider couldn't know dealt again: the other player's hand and deck mixed together
// and laid out anew, the decider's own deck in another order, and another seed for the game's chance. Every card keeps
// its id where it lies, and every pile its size, so the decider's moves read the same. From a seed of text: a study of
// the same game deals the same (lineage/study.ts).
import type { CardInstance, GameState, PlayerGameState } from '../../types';
import type { Uid } from '../actions/types';
import { seedFrom128, shuffleWith, type RngState } from '../rng';

/** 128 bits from a text: four FNV-1a hashes of it, each begun from another number. */
export function seedOf(text: string): RngState {
  const words = [0x811c9dc5, 0x01000193, 0x9e3779b9, 0x85ebca6b].map((start) => {
    let h = start >>> 0;
    for (let i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(16).padStart(8, '0');
  });
  return seedFrom128(words.join(''));
}

type Face = Pick<CardInstance, 'defId' | 'exhausted' | 'counters'>;

/** These places' cards in another order: each place keeps its id, and gets another card's face. */
function mixed(rng: RngState, places: readonly CardInstance[]): [CardInstance[], RngState] {
  const faces: Face[] = places.map(({ defId, exhausted, counters }) => ({ defId, exhausted, counters }));
  const [order, next] = shuffleWith(rng, faces);
  return [places.map((place, i) => ({ ...place, ...order[i] })), next];
}

/**
 * `state` dealt again for `decider`: what they couldn't know is mixed. `seen`: they see the other player's hand
 * (Cavern of the See), which then stays.
 */
export function redeal(state: GameState, decider: Uid, seed: string, seen = false): GameState {
  let rng = seedOf(seed);
  const deal = (ps: PlayerGameState, own: boolean): PlayerGameState => {
    if (own || seen) {
      const [deck, next] = mixed(rng, ps.deck);
      rng = next;
      return { ...ps, deck };
    }
    const [cards, next] = mixed(rng, [...ps.hand, ...ps.deck]);
    rng = next;
    return { ...ps, hand: cards.slice(0, ps.hand.length), deck: cards.slice(ps.hand.length) };
  };
  const p1State = deal(state.p1State, state.player1 === decider);
  const p2State = deal(state.p2State, state.player2 === decider);
  return { ...state, p1State, p2State, rng: seedOf(`${seed}/chance`) };
}
