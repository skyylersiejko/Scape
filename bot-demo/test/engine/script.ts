// A scripted two-player game for the engine tests (not a test file itself).
//
// It reaches every place where the engine draws a random number or creates an id:
// the genesis (first player, both deck shuffles, 128 card ids), selectAncient,
// being and spell plays (stack-entry ids), Nest of Swarm (two tokens), Field of
// Imagination and Cavern of the See (shuffles), the Power Summon and Storm Flyer
// stack rituals (tokens) and Evolve. It then plays a combat and hands the turn over.
//
// It uses only engine functions that exist both before and after the Phase 0 change,
// so the characterization test can run it on either engine. The `arrange` steps edit
// the state directly (test setup) to put known cards in place; they depend only on the
// state, never on how ids are spelled.
import type { CardInstance, GameState, PlayerGameState } from '../../src/types';
import {
  advancePhase, chooseCombatDamageMode, declareAttacker, evolve, getPlayerState, playCard,
  recordPriorityPass, resolveEntireStack, selectAncient, useAncient,
} from '../../src/game/engine';

export interface ScriptStep {
  label: string;
  state: GameState;
}

type Zone = 'hand' | 'deck' | 'battlefield' | 'yard';

function other(s: GameState, uid: string): string {
  return s.player1 === uid ? s.player2 : s.player1;
}

function withPlayer(s: GameState, uid: string, ps: PlayerGameState): GameState {
  return s.player1 === uid ? { ...s, p1State: ps } : { ...s, p2State: ps };
}

/** Id of the first card with `defId` in one of `uid`'s zones. Throws if there is none. */
export function idOf(s: GameState, uid: string, zone: Zone, defId: string): string {
  const card = (getPlayerState(s, uid)[zone] as CardInstance[]).find(c => c.defId === defId);
  if (!card) throw new Error(`script: ${uid} has no ${defId} in ${zone}`);
  return card.id;
}

/**
 * Test setup: moves the first card with `defId` from the deck to the hand or the
 * battlefield. Asking for a card in hand that is already there changes nothing.
 */
function arrange(s: GameState, uid: string, to: 'hand' | 'battlefield', defId: string): GameState {
  const ps = getPlayerState(s, uid);
  if (to === 'hand' && ps.hand.some(c => c.defId === defId)) return s;
  const idx = ps.deck.findIndex(c => c.defId === defId);
  if (idx === -1) throw new Error(`script: no ${defId} left in ${uid}'s deck`);
  const card = ps.deck[idx];
  const deck = ps.deck.filter((_, i) => i !== idx);
  return withPlayer(s, uid, to === 'hand'
    ? { ...ps, deck, hand: [...ps.hand, card] }
    : { ...ps, deck, battlefield: [...ps.battlefield, card] });
}

/**
 * Uses the Ancient and gives priority to the other player, as the engine itself did until
 * 19 Dec 2026. Its player keeps priority now; with the hand-over made here, every state of
 * the script stays the one that the fixture was recorded with.
 */
function ancientThenHandOver(s: GameState, uid: string, target?: string): GameState {
  const next = useAncient(s, uid, target);
  return next === s ? s : { ...next, priorityPlayer: other(next, uid) };
}

/** Both players pass, starting with the priority holder, then the stack resolves. */
function passBothAndResolve(s: GameState): GameState {
  const first = recordPriorityPass(s, s.priorityPlayer);
  const second = recordPriorityPass(first.state, first.state.priorityPlayer);
  if (!second.bothPassed) throw new Error('script: expected both players to have passed');
  return resolveEntireStack(second.state);
}

/**
 * Runs the scripted game from `genesis()` and returns every intermediate state.
 * `onStep` (optional) sees each step as soon as it is made. `between` (optional) may
 * replace the state between steps, e.g. with a trip through JSON; the next
 * step then continues from what it returns. Throws if an engine call is refused
 * (returns its input unchanged), so a broken step cannot pass silently.
 */
export function runScript(
  genesis: () => GameState,
  onStep?: (step: ScriptStep) => void,
  between?: (state: GameState) => GameState,
): ScriptStep[] {
  const steps: ScriptStep[] = [];
  const record = (step: ScriptStep): void => {
    steps.push(step);
    onStep?.(step);
  };
  let s = genesis();
  record({ label: 'genesis', state: s });
  const a = s.currentTurn; // the first player
  const b = other(s, a);

  const play = (label: string, f: (state: GameState) => GameState, allowSame = false): void => {
    const input = between ? between(s) : s;
    const next = f(input);
    if (next === input && !allowSame) throw new Error(`script: "${label}" was refused`);
    s = next;
    record({ label, state: s });
  };

  play('a selects Nest of Swarm', x => selectAncient(x, a, 'nest_of_swarm'));
  play('b selects Field of Imagination', x => selectAncient(x, b, 'field_of_imagination'));
  play('a: replenish to draw', x => advancePhase(x, a));
  play('a: draw to play1', x => advancePhase(x, a));

  play('arrange cards', x => {
    let y = x;
    for (let i = 0; i < 7; i++) y = arrange(y, a, 'battlefield', 'landscape');
    for (const defId of ['landscape', 'shroon', 'grow', 'wasp', 'ignite']) y = arrange(y, a, 'hand', defId);
    y = arrange(y, b, 'hand', 'spike');
    return y;
  });
  play('a plays a landscape', x => playCard(x, a, idOf(x, a, 'hand', 'landscape')));

  // Power Summon: a power-5 being, a spike and a grow on the stack.
  play('a plays Shroon', x => playCard(x, a, idOf(x, a, 'hand', 'shroon')));
  play('b casts Spike at a', x => playCard(x, b, idOf(x, b, 'hand', 'spike'), 'opponent'));
  play('a casts Grow', x => playCard(x, a, idOf(x, a, 'hand', 'grow')));
  play('both pass; stack resolves (Power Summon)', passBothAndResolve);

  play('a uses Nest of Swarm', x => ancientThenHandOver(x, a));
  play('b uses Field of Imagination', x => ancientThenHandOver(x, b));
  // Field of Imagination redrew b's hand, so b's Cancel is arranged only now.
  play('arrange a cancel for b', x => arrange(x, b, 'hand', 'cancel'), true);

  // Storm Flyer: a flyer, a cancel and an ignite on the stack.
  play('a plays Wasp', x => playCard(x, a, idOf(x, a, 'hand', 'wasp')));
  play('b casts Cancel', x => playCard(x, b, idOf(x, b, 'hand', 'cancel'), x.stack[x.stack.length - 1].id));
  play('a casts Ignite at b', x => playCard(x, a, idOf(x, a, 'hand', 'ignite'), 'opponent'));
  play('both pass; stack resolves (Storm Flyer)', passBothAndResolve);

  play('a evolves a landscape for 2 WP', x => evolve(x, a, 2, idOf(x, a, 'battlefield', 'landscape')));
  play('a selects Cavern of the See', x => selectAncient(x, a, 'cavern_of_the_see'));
  play('a uses Cavern of the See on b\'s hand', x => ancientThenHandOver(x, a, getPlayerState(x, b).hand[0].id));

  play('a: play1 to combat', x => advancePhase(x, a));
  play('a: combat none to pre', x => advancePhase(x, a));
  play('a: pre to attackers', x => advancePhase(x, a));
  play('a attacks with the Storm Flyer token', x => declareAttacker(x, a, idOf(x, a, 'battlefield', 'flyer_token')));
  play('a: attackers to pre-damage', x => advancePhase(x, a));
  play('a: damage choice pending', x => advancePhase(x, a));
  play('a chooses additive damage', x => chooseCombatDamageMode(x, a, 'additive'));
  play('a: play2 to end', x => advancePhase(x, a));
  play('a ends the turn', x => advancePhase(x, a));

  play('b: replenish to draw', x => advancePhase(x, b));
  play('b: draw to play1', x => advancePhase(x, b));
  play('arrange a landscape for b', x => arrange(x, b, 'hand', 'landscape'), true);
  play('b plays a landscape', x => playCard(x, b, idOf(x, b, 'hand', 'landscape')));
  return steps;
}
