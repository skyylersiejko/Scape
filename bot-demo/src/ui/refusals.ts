// Why a move of the player's does not happen, in plain words. The reducer's reasons (src/game/actions)
// are written for the code that calls it: "that card cannot be played now", "you do not hold priority".
// Every text here is plain text, not HTML.
import type { CardInstance, GameState } from '../types';
import type { Uid } from '../game/actions/types';
import { CARD_DEFS, MAX_LANDSCAPES_PER_TURN_HARD_CAP } from '../game/constants';
import { getPlayerState } from '../game/engine';

/** The reasons a player can meet, as the code gives them, and what the screen says. */
export const SENTENCES: Readonly<Record<string, string>> = {
  'not your turn': 'It is not your turn.',
  'it is not your turn': 'It is not your turn.',
  'only on your own turn': 'You can do that only on your own turn.',
  'only in a main phase': 'You can do that only in a play phase.',
  'the game is over': 'The game is over.',
  'the match is over': 'The game is over.',
  'the match moved on': 'Too late: the game had already moved on.',
  'the log is still arriving; try again': 'The last moves are still arriving. Try again.',
  'the server refused the move (the head moved or a result exists); the state was re-read':
    'Too late: the game had already moved on.',

  'that card is not in your hand': 'That card is no longer in your hand.',
  'that card cannot be played now': "That card can't be played now.",
  'there is no card on the stack to cancel': 'There is no card on the stack to cancel.',
  'Wasp needs its alternate cost: discard a card or exhaust a third landscape':
    'The Wasp needs a third landscape, or a card to discard.',

  'you have no Ancient': 'You have no Ancient.',
  'your Ancient is already used': 'Your Ancient has been used already.',
  'Ancients are used in a main phase': 'An Ancient works only in a play phase.',
  'you need at least 1 WP for the fifth Field of Imagination': 'You need at least 1 WP for the fifth Field of Imagination.',

  'the stack is not empty': 'Not while cards are on the stack.',
  'not while cards are on the stack': 'Not while cards are on the stack.',
  'not the attackers step': 'Attackers are picked when combat begins.',
  'no attacker changed': "That being can't attack now.",
  'no blocker changed': "That being can't block this attacker.",
  'not the blocks step': 'There is nothing to block now.',
  'cannot end the turn during combat': "You can't end the turn during combat.",
  'choose the combat damage mode first': 'First choose how the damage counts.',
  'a discard is still pending': 'First choose the card to discard.',

  'those beings cannot cultivate that yard being': 'The beings you give up need exactly the power of the one in your yard.',
  'that spell cannot be studied with those sacrifices': 'Give up as many beings and landscapes as the spell costs.',
  'WP to spend must be a whole number from 1': 'Choose how much WP you spend.',
  'that landscape cannot evolve for that WP': 'You can spend as many WP as you have landscapes, and no more than you have.',
  'that being cannot nourish that landscape': 'Choose one of your beings, and a landscape in your yard.',
  'choose exactly two different landscapes': 'Choose exactly two landscapes.',
  'you need your Ancient and two of your landscapes': 'You need your Ancient and two landscapes.',

  'that card fits no ritual here': 'That card fits no ritual with the cards in the ritual zone.',
  'that card cannot go to the ritual zone': "That card can't go to the ritual zone.",
  'Last Breath needs ten cards in your yard': 'Last Breath needs ten cards in your yard.',
};

/** `reason`, as the reducer or the online match gave it. `opponent`: what the other player is called. */
export function refusalText(reason: string, opponent: string): string {
  if (reason === 'you do not hold priority') return notYet(opponent);
  const known = Object.hasOwn(SENTENCES, reason) ? SENTENCES[reason] : undefined;
  return known ?? `That did not work: ${reason.replace(/[.\s]+$/, '')}.`;
}

const notYet = (opponent: string): string => `Not yet: ${opponent} has priority.`;
const landscapes = (n: number): string => `${n} landscape${n === 1 ? '' : 's'}`;

/**
 * Why `card`, in `uid`'s hand, can't be played now: the engine's conditions (playCard) in words, the
 * first that fails. Null when they all hold. What a card is aimed at is not looked at.
 */
export function whyNotPlay(state: GameState, uid: Uid, card: CardInstance, opponent: string): string | null {
  const def = CARD_DEFS[card.defId];
  const ps = getPlayerState(state, uid);
  if (!def) return null;
  if (state.priorityPlayer !== uid) return notYet(opponent);

  if (def.type === 'spell') {
    if (def.spellType === 'cancel' && state.stack.length === 0) return 'There is no card on the stack to cancel.';
    const cost = def.cost ?? 0;
    return ps.willPower < cost ? `${def.name} costs ${cost} WP, and you have ${Math.max(0, ps.willPower)}.` : null;
  }

  if (state.currentTurn !== uid) return `On ${opponent}'s turn you can only cast spells.`;
  if (state.phase !== 'play1' && state.phase !== 'play2') return 'Landscapes and beings are played in a play phase.';
  if (def.type === 'landscape') {
    const first = state.player1 === uid;
    const most = Math.min(first ? state.p1TurnCount : state.p2TurnCount, MAX_LANDSCAPES_PER_TURN_HARD_CAP);
    const played = first ? state.p1LandscapesThisTurn : state.p2LandscapesThisTurn;
    return played >= most ? `You can play ${landscapes(most)} this turn, and you have.` : null;
  }
  const free = ps.battlefield.filter((c) => CARD_DEFS[c.defId]?.type === 'landscape' && !c.exhausted).length;
  const cost = def.cost ?? 0;
  return free < cost ? `${def.name} needs ${landscapes(cost)} that can still be used, and you have ${free}.` : null;
}
