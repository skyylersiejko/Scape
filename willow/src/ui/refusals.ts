// Why a move of the player's does not happen, in plain words. The reducer's reasons (src/game/actions)
// are written for the code that calls it: "that card cannot be played now", "you do not hold priority".
// Every text here is plain text, not HTML.
import type { CardInstance, GameState } from '../types';
import { castError, mainActionError } from '../game/actions/plays';
import type { Uid } from '../game/actions/types';
import { CARD_DEFS } from '../game/constants';
import { getPlayerState } from '../game/engine';
import { finalBlowStriker, owedChoice } from '../game/pending';
import { isBeing, landscapesOf, powerOf, priceOf } from '../game/rules';

/** The reasons a player can meet, as the code gives them, and what the screen says. */
export const SENTENCES: Readonly<Record<string, string>> = {
  'not your turn': 'It is not your turn.',
  'it is not your turn': 'It is not your turn.',
  'only on your own turn': 'You can do that only on your own turn.',
  'only in a main phase': 'You can do that only in a play phase.',
  'the game is over': 'The game is over.',
  'the match is over': 'The game is over.',
  'the match moved on': 'Too late: the game had already moved on.',

  'the server refused the move (the head moved or a result exists); the state was re-read':
    'Too late: the game had already moved on.',

  'that card is not in your hand': 'That card is no longer in your hand.',
  'that card cannot be played now': "That card can't be played now.",
  'target the opponent or a being': 'Aim it at the other player or a being.',
  'there is no card on the stack to cancel': 'There is no card on the stack to cancel.',
  'Wasp needs its alternate cost: a card to discard, a third landscape to exhaust, or one to give up':
    'The Wasp needs a third landscape, a card to discard, or a landscape to give up.',
  'those are not three cards of your hand': 'Choose three cards of your hand.',
  'that is no Cancel you can pay for': 'You need a Cancel in your hand, and the WP that it costs.',

  'you have no Ancient': 'You have no Ancient.',
  'you need at least 1 WP for the fifth Field of Imagination': 'You need at least 1 WP for the fifth Field of Imagination.',

  'the stack is not empty': 'Not while cards are on the stack.',
  'not while cards are on the stack': 'Not while cards are on the stack.',
  'not the attackers step': 'Attackers are picked when combat begins.',
  'no attacker changed': "That being can't attack now.",
  'no blocker changed': "That being can't block this attacker.",
  'not the blocks step': 'There is nothing to block now.',
  'cannot end the turn during combat': "You can't end the turn during combat.",
  'choose the combat damage mode first': 'First the attacker chooses how the damage counts.',
  'not while the attackers are chosen': 'Not while the attackers are chosen: cast it before or after that.',
  'not while the blockers are chosen': 'Not while the blockers are chosen: cast it once they are.',
  'not in the replenish phase': 'Nobody casts anything while the cards stand up again.',
  'a discard is still pending': 'First choose the card to discard.',
  'the other player chooses a card of your hand first': 'First the other player chooses a card of your hand.',
  'choose a new Ancient first': 'First choose your new Ancient.',

  'those beings cannot cultivate that yard being': 'The beings you give up need exactly the power of the one in your yard.',
  'that spell cannot be studied with those sacrifices': 'Give up exactly what the spell costs: a being counts its power, a landscape 1.',
  'WP to spend must be a whole number from 1': 'Choose how much WP you spend.',
  'that landscape cannot evolve for that WP': 'You can spend as many WP as you have landscapes, and no more than you have.',
  'that being cannot nourish that landscape': 'Choose one of your beings, and a landscape in your yard.',

  'you need your Ancient and two of your landscapes': 'You need your Ancient and two landscapes.',

  'only your battlefield landscapes and beings, or spells in your hand, go to the ritual zone':
    'Into the ritual zone go landscapes and beings in play, and spells from your hand.',
  'that card fits no ritual here': 'That card fits no ritual with the cards in the ritual zone.',
  'in the other turn only two permanents of one name go there': 'A ritual works only on your own turn. On the other player\'s, only two cards of one name go there.',
  'you cannot pay for the spell of this ritual': "You don't have the WP for the spell of this ritual.",
  'your ritual zone does not hold two cards of one name': 'A card costs two landscapes, or two beings of one name, in the ritual zone.',

  'Last Breath needs ten cards in your yard': 'Last Breath needs ten cards in your yard.',
};

/** `reason`, as the reducer or the online match gave it. `opponent`: what the other player is called. */
export function refusalText(reason: string, opponent: string): string {
  if (reason === 'you do not hold priority') return notYet(opponent);
  if (reason === 'the other player chooses a new Ancient first') return `Not yet: ${opponent} chooses a new Ancient.`;
  // The match has just ended without a winner (raiseDispute() in match/online/session.ts); its window says so in a moment. What follows is for the log.
  if (reason.startsWith('no contest')) return 'The two devices do not agree on what happened in the game.';
  const known = Object.hasOwn(SENTENCES, reason) ? SENTENCES[reason] : undefined;
  return known ?? `That did not work: ${reason.replace(/[.\s]+$/, '')}.`;
}

const FINAL_BLOW_CARDS = 'During a final blow only an Ignite or a Spike from the hand can be cast.';
const notYet = (opponent: string): string => `Not yet: ${opponent} has priority.`;
const landscapes = (n: number): string => `${n} landscape${n === 1 ? '' : 's'}`;

/** A being or a landscape, of the hand or the yard, on the other player's turn. It waits for the player's own, so a reason that ends with the step or the priority would promise too much. */
const waitsForOwnTurn = (state: GameState, uid: Uid, card: CardInstance): boolean =>
  state.currentTurn !== uid && CARD_DEFS[card.defId].type !== 'spell';

/** While a player chooses a new Ancient the game waits for that alone (the other choices that are owed cover the board with a window of their own). */
function newAncientFirst(state: GameState, uid: Uid, opponent: string): string | null {
  const owed = owedChoice(state);
  if (owed?.kind !== 'newAncient') return null;
  return refusalText(owed.uid === uid ? 'choose a new Ancient first' : 'the other player chooses a new Ancient first', opponent);
}

/**
 * Why `card`, in `uid`'s hand, can't be played now: the engine's conditions (playCard) in words, the
 * first that fails. Null when they all hold. What a card is aimed at is not looked at.
 */
export function whyNotPlay(state: GameState, uid: Uid, card: CardInstance, opponent: string): string | null {
  const def = CARD_DEFS[card.defId];
  if (!def) return null;
  if (waitsForOwnTurn(state, uid, card)) return `On ${opponent}'s turn you can only cast spells.`;
  const choosing = newAncientFirst(state, uid, opponent);
  if (choosing) return choosing;
  const notNow = castError(state, uid);
  if (notNow) return refusalText(notNow, opponent);
  if (finalBlowStriker(state) !== null && def.spellType !== 'ignite' && def.spellType !== 'spike') return FINAL_BLOW_CARDS;

  const { cost, have } = priceOf(getPlayerState(state, uid), card);
  if (def.type === 'spell') return have < cost ? `${def.name} costs ${cost} WP, and you have ${Math.max(0, have)}.` : null;

  if (state.phase !== 'play1' && state.phase !== 'play2') return 'Landscapes and beings are played in a play phase.';
  if (state.stack.length > 0) return 'Landscapes and beings are played with nothing on the stack. Pass until it is empty.';
  if (def.type === 'landscape') {
    const { most, left } = landscapesOf(state, uid);
    return left <= 0 ? `You can play ${landscapes(most)} this turn, and you have.` : null;
  }
  return have < cost ? `${def.name} needs ${landscapes(cost)} that can still be used, and you have ${have}.` : null;
}

/** Why `card`, in `uid`'s yard, can't be cast from there now, nor come back to the hand: the first condition that fails, in words. The caller knows that it can't. */
export function whyNotFromYard(state: GameState, uid: Uid, card: CardInstance, opponent: string): string {
  const def = CARD_DEFS[card.defId];
  const no = `${def?.name ?? 'That card'} can't be used now.`;
  if (!def) return no;
  const choosing = newAncientFirst(state, uid, opponent);
  if (choosing) return choosing;
  const notNow = castError(state, uid);
  if (notNow) return refusalText(waitsForOwnTurn(state, uid, card) ? 'only on your own turn' : notNow, opponent);
  if (finalBlowStriker(state) !== null) return FINAL_BLOW_CARDS;
  if (def.type === 'spell') {
    if (def.spellType === 'cancel' && state.stack.length === 0) return SENTENCES['there is no card on the stack to cancel'];
    return `${def.name} costs ${def.cost}: give up beings (their power) and landscapes (1 each) worth exactly ${def.cost}. What you have in play can't make that.`;
  }
  const phase = mainActionError(state, uid);
  if (phase !== null) return refusalText(phase, opponent);
  if (def.type === 'landscape' && !getPlayerState(state, uid).battlefield.some(isBeing)) return 'A landscape comes back to your hand for a being, and you have none in play.';
  if (def.type === 'being') return `${def.name} comes back for beings with exactly ${powerOf(card)} power together. What you have in play can't make that.`;
  return no;
}
