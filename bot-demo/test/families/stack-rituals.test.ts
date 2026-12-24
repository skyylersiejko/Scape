// The stack rituals come after the stack (protocol 7; the owner, 24 Dec 2026: "make sure that the stack always resolves
// before the stack rituals", and of the Double Cancel Spike: "its rules as written, comes after the stack"). Every card
// of the stack resolves first; then the ritual its history completes. A move shows every ritual message it raised, in
// order (engine.ts raise, ritualMessages; one popup event each). Through the whole reducer, local and online.
import { describe, expect, it } from 'vitest';
import type { ApplyCtx, GameAction } from '../../src/game/actions/types';
import { ritualMessages } from '../../src/game/engine';
import type { GameEvent } from '../../src/game/events';
import { applyAction } from '../../src/game/reducer';
import type { GameState } from '../../src/types';
import { MODES, P1, P2, card, deepFreeze, game, lands, ok, player, viaReducer } from './fixtures';

const top = (s: GameState): string => s.stack[s.stack.length - 1].id;
const wp = (s: GameState, uid: string): number => player(s, uid).willPower;

/** The move, and the events the reducer emitted with it. */
function withEvents(s: GameState, actor: string, action: GameAction, ctx: ApplyCtx): { state: GameState; events: GameEvent[] } {
  const r = applyAction(deepFreeze(s), actor, deepFreeze(action), ctx);
  if (!r.ok) throw new Error(`expected a legal action, got illegal: ${r.reason}`);
  return { state: r.state, events: r.events };
}

/** The player with priority passes, then the other: the stack resolves. The second pass's events. */
function bothPass(s: GameState, ctx: ApplyCtx): { state: GameState; events: GameEvent[] } {
  const once = ok(viaReducer(s, s.priorityPlayer, { t: 'passPriority' }, ctx));
  return withEvents(once, once.priorityPlayer, { t: 'passPriority' }, ctx);
}

const popups = (events: readonly GameEvent[]): string[] => events.flatMap(e => (e.k === 'popup' ? [e.message] : []));

describe.each(MODES)('the Double Cancel Spike after the stack (%s)', (_mode, ctx) => {
  // P2's turn. P2: an Ignite and a Cancel; P1: a Cancel and a Spike. Both at 20 WP, six landscapes each.
  const start = (p2Battlefield = lands(P2, 6)): GameState => game({
    turn: P2,
    p1: { willPower: 20, hand: [card('c101', 'cancel'), card('c102', 'spike'), card('c103', 'cancel')], battlefield: lands(P1, 6) },
    p2: { willPower: 20, hand: [card('c201', 'ignite'), card('c202', 'cancel')], battlefield: p2Battlefield },
  });
  /** P2's Ignite at P1; P1's Cancel on it; P2's Cancel on that one; then P1's Spike at `spikeAt`. */
  const built = (spikeAt: string, s0 = start()): GameState => {
    let s = ok(viaReducer(s0, P2, { t: 'playCard', cardId: 'c201', target: 'opponent' }, ctx));
    s = ok(viaReducer(s, P1, { t: 'playCard', cardId: 'c101', target: top(s) }, ctx));
    s = ok(viaReducer(s, P2, { t: 'playCard', cardId: 'c202', target: top(s) }, ctx));
    return ok(viaReducer(s, P1, { t: 'playCard', cardId: 'c102', target: spikeAt }, ctx));
  };

  it('nothing comes back while the stack is built: both Cancels are paid for until it has resolved', () => {
    const s = built('opponent');
    expect([wp(s, P1), wp(s, P2)]).toEqual([20 - 3 - 3, 20 - 1 - 3]);
    expect(s.log.some(line => line.includes('WP back'))).toBe(false);
    expect(s.pendingRitualPopup).toBeUndefined();
  });

  it('after the stack: both Cancels are free, and the Spike deals 2 more at the player it hit', () => {
    const { state, events } = bothPass(built('opponent'), ctx);
    expect(state.stack).toEqual([]);
    // P1: the Cancel back; P2's Ignite resolved (its Cancel took P1's Cancel): 2. P2: the Cancel back; the Spike 4, then 2 more.
    expect([wp(state, P1), wp(state, P2)]).toEqual([20 - 3 - 2, 20 - 1 - 4 - 2]);
    const resolved = state.log.indexOf('Spike resolved.');
    const ritual = state.log.indexOf('⚡ DOUBLE CANCEL SPIKE: both Cancels are free, and the Spike deals 2 more!');
    expect(resolved).toBeGreaterThan(-1);
    // The ritual after every card: the Ignite was the last to resolve.
    expect(ritual).toBeGreaterThan(state.log.lastIndexOf('Ignite resolved.'));
    expect(state.log.slice(ritual - 2, ritual)).toEqual([`${P1} gets 3 WP back: the Spike makes both Cancels free.`, `${P2} gets 3 WP back: the Spike makes both Cancels free.`]);
    expect(popups(events)).toEqual(['⚡ DOUBLE CANCEL SPIKE: both Cancels are free, and the Spike deals 2 more!']);
  });

  it('the 2 more hit the being the Spike hit, after the stack: a Shroon (5/5) lives through the Spike and dies of them', () => {
    const shroon = card('c220', 'shroon');
    const s = built('c220', start([...lands(P2, 6), shroon]));
    const { state } = bothPass(s, ctx);
    const spiked = state.log.indexOf('Spike resolved.');
    expect(spiked).toBeGreaterThan(-1);
    expect(player(state, P2).yard.map(c => c.id)).toContain('c220');
    expect([wp(state, P1), wp(state, P2)]).toEqual([20 - 3 - 2, 20 - 1]);
  });

  it('the 2 more find nothing when the Spike killed its being: the Cancels are free all the same', () => {
    const pondus = card('c220', 'pondus');
    const { state } = bothPass(built('c220', start([...lands(P2, 6), pondus])), ctx);
    expect(player(state, P2).yard.map(c => c.id)).toContain('c220');
    expect([wp(state, P1), wp(state, P2)]).toEqual([20 - 3 - 2, 20 - 1]);
    expect(state.log).toContain('⚡ DOUBLE CANCEL SPIKE: both Cancels are free, and the Spike deals 2 more!');
  });

  it('a cancelled Spike deals no 2 more, and the Cancels are still free', () => {
    let s = built('opponent');
    s = ok(viaReducer(s, P2, { t: 'passPriority' }, ctx));
    // P1 cancels its own Spike with its second Cancel: the ritual's history is complete all the same.
    s = ok(viaReducer(s, P1, { t: 'playCard', cardId: 'c103', target: s.stack[3].id }, ctx));
    const { state } = bothPass(s, ctx);
    expect([wp(state, P1), wp(state, P2)]).toEqual([20 - 3 - 3 - 2, 20 - 1]);
    expect(state.log).toContain('⚡ DOUBLE CANCEL SPIKE: both Cancels are free, and the Spike deals 2 more!');
  });
});

describe.each(MODES)('every ritual message of one move, in order (%s)', (_mode, ctx) => {
  it("a Cancel's own ritual during the stack, then Knowledge Draw after it: both are shown, in that order", () => {
    // P1's turn, five cards in P1's yard. P1's Ignite at P2; P2's Grow; P1's Cancel on the Grow (its ritual: P2's yard exiled).
    const yard = Array.from({ length: 5 }, (_, i) => card(`c15${i}`, 'landscape'));
    let s = game({
      turn: P1,
      p1: { willPower: 20, hand: [card('c101', 'ignite'), card('c102', 'cancel')], battlefield: lands(P1, 6), yard, deck: [card('c110', 'landscape')] },
      p2: { willPower: 20, hand: [card('c201', 'grow')], battlefield: lands(P2, 6), yard: [card('c250', 'landscape')], deck: [card('c210', 'landscape'), card('c211', 'ignite')] },
    });
    s = ok(viaReducer(s, P1, { t: 'playCard', cardId: 'c101', target: 'opponent' }, ctx));
    s = ok(viaReducer(s, P2, { t: 'playCard', cardId: 'c201' }, ctx));
    s = ok(viaReducer(s, P1, { t: 'playCard', cardId: 'c102', target: top(s) }, ctx));
    const { state, events } = bothPass(s, ctx);
    const messages = [
      "🚫 5-YARD RITUAL: Exiled opponent's graveyard & countered Grow!",
      '📖 KNOWLEDGE DRAW: Grow + Cancel ritual — each player draws a card!',
    ];
    expect(popups(events)).toEqual(messages);
    expect(ritualMessages(state)).toEqual(messages);
    expect(player(state, P2).exile.map(c => c.id)).toEqual(['c250']);
  });

  it('one message is one popup, as before', () => {
    let s = game({
      turn: P1,
      p1: { willPower: 20, hand: [card('c101', 'grow')], battlefield: lands(P1, 6), deck: [card('c110', 'landscape')] },
      p2: { willPower: 20, hand: [card('c201', 'cancel')], battlefield: lands(P2, 6), deck: [card('c210', 'landscape')] },
    });
    s = ok(viaReducer(s, P1, { t: 'playCard', cardId: 'c101' }, ctx));
    s = ok(viaReducer(s, P2, { t: 'playCard', cardId: 'c201', target: top(s) }, ctx));
    const { state, events } = bothPass(s, ctx);
    expect(popups(events)).toEqual(['📖 KNOWLEDGE DRAW: Grow + Cancel ritual — each player draws a card!']);
    expect(state.pendingRitualPopup).toBe('📖 KNOWLEDGE DRAW: Grow + Cancel ritual — each player draws a card!');
  });
});
