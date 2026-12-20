// How a game that was played to its end was won, in plain words.
import { WIN_CONDITION_LANDSCAPES } from '../game/constants';

/**
 * From the game's endReason (CONTRACT.md END_REASONS): a sentence without its full stop. Empty for a
 * win by life, and for a reason not known (yet). `them`: what the other player is called.
 */
export function wonHow(endReason: string | undefined, won: boolean, them = 'your opponent'): string {
  const who = won ? 'you' : them;
  const their = won ? 'your' : 'their';
  switch (endReason) {
    case 'imagination':
      return `${who} won by Imagination`;
    case 'finalBlow':
      return `${who} won by a final blow`;
    case 'landscapes':
      return `${who} won with ${WIN_CONDITION_LANDSCAPES} landscapes`;
    case 'everyKind':
      return `${who} won with one of each permanent in play and one of each spell in ${their} yard`;
    case 'deck':
      return `${who} won with an empty deck at the end of ${their} turn`;
    case 'noLandscapes':
      return won ? `${them} had no landscape in play at the end of their turn` : 'you had no landscape in play at the end of your turn';
    default:
      return '';
  }
}
