import type { GameState } from '../../types';
import { CARD_DEFS } from '../constants';
import { cultivate, evolve, getPlayerState, lastBreath, nourish, study } from '../engine';
import type { ActionHandler, HandlerTable, Uid } from './types';
import { baseGate, illegal, isIdList, spellTargetError } from './plays';

// Owner during Phase 0: `reduce-b`. Registers: cultivate, study, evolve, nourish, lastBreath.

// The Rituals menu (cultivate, study, evolve, nourish, sac Ancient + 2 lands) and
// Last Breath are offered only on your own turn while you hold priority, outside
// any priority window, so with an empty stack (BotGameScreen buildActionBar
// 1499-1547, 2650-2656). This gate mirrors that; the engine also requires a main
// phase. sacrifice.ts uses it for sacAncientAndLandscapes.
export function mainActionError(state: GameState, actor: Uid): string | null {
  const gate = baseGate(state, actor);
  if (gate) return gate;
  if (state.currentTurn !== actor) return 'only on your own turn';
  if (state.priorityPlayer !== actor) return 'you do not hold priority';
  if (state.phase !== 'play1' && state.phase !== 'play2') return 'only in a main phase';
  if (state.stack.length > 0) return 'not while cards are on the stack';
  return null;
}

// Sacrifice beings whose total power equals a yard being's to summon it tapped.
const cultivateHandler: ActionHandler<'cultivate'> = (state, actor, action) => {
  const err = mainActionError(state, actor);
  if (err) return illegal(err);
  if (!isIdList(action.sacrificeIds)) return illegal('the sacrifices must be distinct cards');
  const next = cultivate(state, actor, action.yardBeingId, action.sacrificeIds);
  return next === state ? illegal('those beings cannot cultivate that yard being') : next;
};

// Cast a spell from your yard. Today's modal sends no target (BotGameScreen
// 3377-3384), so an untargeted study stays legal online; a target, if sent,
// must fit the spell as for a cast from hand.
const studyHandler: ActionHandler<'study'> = (state, actor, action, ctx) => {
  const err = mainActionError(state, actor);
  if (err) return illegal(err);
  if (!isIdList(action.sacrificeIds)) return illegal('the sacrifices must be distinct cards');
  const target = action.target ?? undefined;
  if (ctx.online && target !== undefined) {
    const spell = getPlayerState(state, actor).yard.find(c => c.id === action.yardSpellId);
    const targetErr = spell ? spellTargetError(state, actor, spell.defId, target) : null;
    if (targetErr) return illegal(targetErr);
  }
  const next = study(state, actor, action.yardSpellId, action.sacrificeIds, target);
  return next === state ? illegal('that spell cannot be studied with those sacrifices') : next;
};

// Spend WP to turn a landscape into a WP/WP-2 being. `wp` must be a whole number
// with an evolved card (the modal's number field could send NaN, which the
// engine would let through and corrupt WP).
const evolveHandler: ActionHandler<'evolve'> = (state, actor, action) => {
  const err = mainActionError(state, actor);
  if (err) return illegal(err);
  if (!Number.isInteger(action.wp) || !CARD_DEFS[`evolved_${action.wp}`]) return illegal('WP to spend must be a whole number from 1');
  const next = evolve(state, actor, action.wp, action.landscapeId);
  return next === state ? illegal('that landscape cannot evolve for that WP') : next;
};

// Sacrifice a being to return a landscape from your yard to your hand.
const nourishHandler: ActionHandler<'nourish'> = (state, actor, action) => {
  const err = mainActionError(state, actor);
  if (err) return illegal(err);
  const next = nourish(state, actor, action.beingId, action.yardLandscapeId);
  return next === state ? illegal('that being cannot nourish that landscape') : next;
};

// With ten or more cards in your yard: exile the yard, WP becomes 1.
const lastBreathHandler: ActionHandler<'lastBreath'> = (state, actor) => {
  const err = mainActionError(state, actor);
  if (err) return illegal(err);
  const next = lastBreath(state, actor);
  return next === state ? illegal('Last Breath needs ten cards in your yard') : next;
};

export const abilitiesHandlers: HandlerTable = {
  cultivate: cultivateHandler,
  study: studyHandler,
  evolve: evolveHandler,
  nourish: nourishHandler,
  lastBreath: lastBreathHandler,
};
