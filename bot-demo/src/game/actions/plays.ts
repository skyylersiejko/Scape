// playCard, plus the small helpers every reduce-b family shares. The roster gives
// reduce-b no separate helper module, so they live here and the other family
// files import them (this file imports none of them, so there is no cycle).
// Owner during Phase 0: `reduce-b`. Registers: playCard.
import type { GameState, PlayerGameState } from '../../types';
import { CARD_DEFS } from '../constants';
import { getOpponentState, getPlayerState, playCard } from '../engine';
import type { ActionHandler, HandlerTable, Uid, WaspPay } from './types';

export function illegal(reason: string): { illegal: string } {
  return { illegal: reason };
}

export function isPlayer(state: GameState, uid: Uid): boolean {
  return uid === state.player1 || uid === state.player2;
}

export function opponentOf(state: GameState, uid: Uid): Uid {
  return state.player1 === uid ? state.player2 : state.player1;
}

// Run first by every reduce-b handler. The reducer's common gates cover this as
// well; repeating it keeps a handler safe on its own, because the engine treats
// any uid that is not player1 as player2.
export function baseGate(state: GameState, actor: Uid): string | null {
  if (!isPlayer(state, actor)) return 'not a player in this game';
  if (state.winner || state.aborted) return 'the game is over';
  return null;
}

// The engine's setPlayerState is private; this is the same edit the screen makes
// by hand (BotGameScreen 2475-2477, 3266-3268, 3562-3564).
export function withPlayer(state: GameState, uid: Uid, ps: PlayerGameState): GameState {
  return state.player1 === uid ? { ...state, p1State: ps } : { ...state, p2State: ps };
}

// Moves one card from a player's hand to the end of their yard, with no log line,
// as the Wasp payment (BotGameScreen 3259-3268) and the Ancient-sacrifice discard
// (3556-3566) do today. Returns `state` itself when the card is not in that hand.
export function discardFromHand(state: GameState, uid: Uid, cardId: string): GameState {
  const ps = getPlayerState(state, uid);
  const idx = ps.hand.findIndex(c => c.id === cardId);
  if (idx === -1) return state;
  const hand = [...ps.hand];
  const [card] = hand.splice(idx, 1);
  return withPlayer(state, uid, { ...ps, hand, yard: [...ps.yard, card] });
}

// Distinct string ids. The engine counts a repeated id twice (cultivate, study,
// sacAncientAndLandscapes) and copies the card into the yard twice; no UI can
// send one, so a repeat is rejected in local and online play alike.
export function isIdList(ids: unknown): ids is string[] {
  return Array.isArray(ids)
    && ids.every(id => typeof id === 'string')
    && new Set(ids).size === ids.length;
}

export function isOpponentBeing(state: GameState, actor: Uid, cardId: unknown): boolean {
  return getOpponentState(state, actor).battlefield
    .some(c => c.id === cardId && CARD_DEFS[c.defId]?.type === 'being');
}

// The targets today's UI offers for damage (Ignite, Spike, Smoldering Volcano,
// a ritual Ignite): the opponent, or a being on the opponent's battlefield
// (BotGameScreen 3019-3037, 3071-3087, 1826-1843). Online play enforces this.
export function isDamageTarget(state: GameState, actor: Uid, target: unknown): boolean {
  if (target === 'opponent' || target === opponentOf(state, actor)) return true;
  return isOpponentBeing(state, actor, target);
}

/** Why a Cancel can't be cast: there is nothing on the stack for it to take. */
export const CANCEL_NEEDS_A_CARD = 'there is no card on the stack to cancel';

// Online rule for a card cast from the hand or the yard: Ignite and Spike take a
// damage target, Cancel a card on the stack, every other card takes none.
export function spellTargetError(state: GameState, actor: Uid, defId: string, target: unknown): string | null {
  const spellType = CARD_DEFS[defId]?.spellType;
  if (spellType === 'cancel') {
    if (state.stack.length === 0) return CANCEL_NEEDS_A_CARD;
    if (target === undefined) return 'choose a card on the stack';
    return state.stack.some(e => e.id === target) ? null : 'that card is not on the stack';
  }
  if (spellType !== 'ignite' && spellType !== 'spike') {
    return target === undefined ? null : 'this card takes no target';
  }
  if (target === undefined) return 'choose a target';
  return isDamageTarget(state, actor, target) ? null : 'target the opponent or one of their beings';
}

function isWaspPay(pay: unknown): pay is WaspPay {
  if (typeof pay !== 'object' || pay === null) return false;
  const p = pay as { k?: unknown; cardId?: unknown };
  return p.k === 'extraLandscape' || (p.k === 'discard' && typeof p.cardId === 'string');
}

// Gate: the engine's (priority holder; landscapes and beings on your own turn in a
// main phase; costs). Wasp's alternate cost is `pay`, applied atomically: the
// discard and the play both happen or neither does (BotGameScreen 3166-3213,
// 3259-3273). Strict payment (online, or cfg.strictWasp) requires `pay` for a
// Wasp and a real discard card; local play keeps today's behaviour, where the
// bot plays Wasp for its normal cost (1069) and a missing discard card is skipped.
const playCardHandler: ActionHandler<'playCard'> = (state, actor, action, ctx) => {
  const gate = baseGate(state, actor);
  if (gate) return illegal(gate);
  const ps = getPlayerState(state, actor);
  const card = ps.hand.find(c => c.id === action.cardId);
  if (!card) return illegal('that card is not in your hand');
  if (state.priorityPlayer !== actor) return illegal('you do not hold priority');

  const target = action.target ?? undefined;
  const pay = action.pay ?? undefined;
  const isWasp = card.defId === 'wasp';
  const strict = ctx.online || state.cfg?.strictWasp === true;
  if (pay !== undefined) {
    if (!isWasp) return illegal('only Wasp has an alternate cost');
    if (!isWaspPay(pay)) return illegal('unknown Wasp payment');
  } else if (isWasp && strict) {
    return illegal('Wasp needs its alternate cost: discard a card or exhaust a third landscape');
  }
  if (card.defId === 'cancel' && state.stack.length === 0) return illegal(CANCEL_NEEDS_A_CARD);
  if (ctx.online) {
    const err = spellTargetError(state, actor, card.defId, target);
    if (err) return illegal(err);
  }

  let base = state;
  let extraLandscapeCost = 0;
  if (pay?.k === 'extraLandscape') {
    extraLandscapeCost = 1;
  } else if (pay?.k === 'discard') {
    if (pay.cardId === card.id) return illegal('Wasp cannot discard itself');
    base = discardFromHand(state, actor, pay.cardId);
    if (base === state && strict) return illegal('the card to discard is not in your hand');
  }
  const next = playCard(base, actor, card.id, target, extraLandscapeCost);
  return next === base ? illegal('that card cannot be played now') : next;
};

export const playsHandlers: HandlerTable = {
  playCard: playCardHandler,
};
