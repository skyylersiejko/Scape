// The abilities of the Rituals window, and Last Breath. Study and Last Breath need only priority,
// as a spell does; the others one's own play phase.
import type { GameState } from '../../types';
import { cultivate, evolve, getPlayerState, lastBreath, nourish, study } from '../engine';
import { spellTargetError } from './plays';
import { illegal, type ActionHandler, type HandlerTable, type Uid } from './types';

/** Why those of the play phase can't be used now, nor the Ancient and two landscapes given up (sacrifice.ts): only in one's own, with nothing on the stack. */
export function mainActionError(state: GameState, actor: Uid): string | null {
  if (state.currentTurn !== actor) return 'only on your own turn';
  if (state.priorityPlayer !== actor) return 'you do not hold priority';
  if (state.phase !== 'play1' && state.phase !== 'play2') return 'only in a main phase';
  return state.stack.length > 0 ? 'not while cards are on the stack' : null;
}

/** Beings whose power adds up to that of a being in the yard are given up for it. */
const cultivateHandler: ActionHandler<'cultivate'> = (state, actor, { yardBeingId, sacrificeIds }) => {
  const err = mainActionError(state, actor);
  if (err) return illegal(err);
  const next = cultivate(state, actor, yardBeingId, sacrificeIds);
  return next === state ? illegal('those beings cannot cultivate that yard being') : next;
};

/** A spell of the yard is cast, with the target that it needs from the hand too. */
const studyHandler: ActionHandler<'study'> = (state, actor, { yardSpellId, sacrificeIds, target }) => {
  if (state.priorityPlayer !== actor) return illegal('you do not hold priority');
  const spell = getPlayerState(state, actor).yard.find(c => c.id === yardSpellId);
  const wrongTarget = spell ? spellTargetError(state, actor, spell.defId, target) : null;
  if (wrongTarget) return illegal(wrongTarget);
  const next = study(state, actor, yardSpellId, sacrificeIds, target);
  return next === state ? illegal('that spell cannot be studied with those sacrifices') : next;
};

/** WP are spent to turn a landscape into a being of that power. */
const evolveHandler: ActionHandler<'evolve'> = (state, actor, { wp, landscapeId }) => {
  const err = mainActionError(state, actor);
  if (err) return illegal(err);
  if (wp < 1) return illegal('WP to spend must be a whole number from 1');
  const next = evolve(state, actor, wp, landscapeId);
  return next === state ? illegal('that landscape cannot evolve for that WP') : next;
};

/** A being is given up for a landscape of the yard, which comes to the hand. */
const nourishHandler: ActionHandler<'nourish'> = (state, actor, { beingId, yardLandscapeId }) => {
  const err = mainActionError(state, actor);
  if (err) return illegal(err);
  const next = nourish(state, actor, beingId, yardLandscapeId);
  return next === state ? illegal('that being cannot nourish that landscape') : next;
};

/** With ten cards or more in the yard: the yard is exiled, WP becomes 1, and nothing deals damage for the rest of the turn. It answers a deadly stack or attack, and helps whoever has paid their last WP for a card on the stack. */
const lastBreathHandler: ActionHandler<'lastBreath'> = (state, actor) => {
  if (state.priorityPlayer !== actor) return illegal('you do not hold priority');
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
