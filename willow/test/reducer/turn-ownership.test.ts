// Turn ownership online (CONTRACT.md §7, §8.1): once both Ancients are chosen,
// the online reducer takes an action only from getPending(state).actors[0], the
// player the rules call toAct. concede, claimTimeout and claimAbandon keep their
// own gates. Against Willow the moves that need no priority stay open at any time.
import { describe, expect, it } from 'vitest';
import type { CardInstance, GameState, PlayerGameState } from '../../src/types';
import { applyAction } from '../../src/game/reducer';
import { getPending } from '../../src/game/pending';
import { createInitialGameState, getPlayerState } from '../../src/game/engine';
import { onlineGameConfig } from '../../src/net/contract';
import {
  P1, P2, T0, accepted, cid, combatState, local, online, patchPlayer, pregameState, rejected, run, turnState, waiting, withStack,
} from './fixtures';

const NOT_YOUR_TURN = 'it is not your turn';

/**
 * P1 can take each any-time action on its own: a landscape parked in the ritual
 * zone, a new Ancient owed after Grow, and an Ignite Surge target held.
 */
function ready(s: GameState): GameState {
  const ps = getPlayerState(s, P1);
  const parked = ps.battlefield.find(c => c.id === cid(P1, 'l3'))!;
  return {
    ...patchPlayer(s, P1, {
      battlefield: ps.battlefield.filter(c => c.id !== parked.id),
      ritualZone: [parked],
      needsNewAncient: true,
    }),
    pendingRitualTarget: { ritualName: 'Ignite Surge', uid: P1, igniteBoost: 1 },
  };
}

/** What a player may do without priority. */
const ANY_TIME: Array<[string, unknown]> = [
  ['sacrificeLandscape', { t: 'sacrificeLandscape', cardId: cid(P1, 'l1') }],
  ['discardThree', { t: 'discardThree', cardIds: [cid(P1, 'can'), cid(P1, 'ins'), cid(P1, 'land')] }],
  ['ritualAdd', { t: 'ritualAdd', cardId: cid(P1, 'l1') }],
  ['ritualRemove', { t: 'ritualRemove', cardId: cid(P1, 'l3') }],
  ['reselectAncient', { t: 'reselectAncient', defId: 'field_of_imagination' }],
  ['resolveRitualTarget', { t: 'resolveRitualTarget', target: 'opponent' }],
  ['cancelRitualTarget', { t: 'cancelRitualTarget' }],
];

/** Every kind of wait in which P2 is the pending player and P1 is not. */
const P2_PENDING: Array<[string, GameState]> = [
  ["P2's main phase", turnState(P2)],
  ["P2's replenish step", turnState(P2, P2, { phase: 'replenish' })],
  ["P2's draw step", turnState(P2, P2, { phase: 'draw' })],
  ["P2's own attack, once it is declared", combatState(P2, 'attacked')],
  ['P2 responding on P1\'s turn', turnState(P1, P2)],
  ['P2 answering P1\'s spell', withStack(turnState(P1), P1, P2)],
  ['P2 blocking while P1 holds priority', combatState(P1, 'blocks', P1)],
  ['a discard P2 owes', turnState(P1, P1, { pendingDiscard: { uid: P2, n: 1 } })],
  ["P2's damage choice", { ...combatState(P2, 'pre-damage'), pendingDamageChoice: true }],
];

describe('online, only the pending player acts (CONTRACT §8.1)', () => {
  it.each(P2_PENDING)('%s: P2 is the only pending player', (_name, s) => {
    expect(getPending(s)?.actors).toEqual([P2]);
  });

  it.each(P2_PENDING)('%s: every any-time action of P1 is refused online and accepted locally', (_name, s) => {
    const state = ready(s);
    for (const [t, action] of ANY_TIME) {
      expect(rejected(run(applyAction, state, P1, action, online())), t).toBe(NOT_YOUR_TURN);
      expect(run(applyAction, state, P1, action, local()).ok, t).toBe(true);
    }
  });

  it('the pending player takes the same actions online', () => {
    const state = ready(turnState(P1));
    for (const [t, action] of ANY_TIME) expect(run(applyAction, state, P1, action, online()).ok, t).toBe(true);
    // Also while holding priority on the opponent's turn: then P1 is the pending player.
    const responding = ready(turnState(P2, P1));
    expect(getPending(responding)?.actors).toEqual([P1]);
    for (const [t, action] of ANY_TIME) expect(run(applyAction, responding, P1, action, online()).ok, t).toBe(true);
  });

  it('concede, claimTimeout and claimAbandon keep their own gates', () => {
    const s = waiting(turnState(P2));
    expect(accepted(run(applyAction, s, P1, { t: 'concede' }, online(T0 + 1))).winner).toBe(P2);
    expect(rejected(run(applyAction, s, P1, { t: 'claimTimeout' }, online(T0 + 1)))).toBe('the deadline has not passed');
    expect(rejected(run(applyAction, s, P1, { t: 'claimTimeout' }, online(T0 + 62_999)))).toBe('the deadline has not passed');
    expect(accepted(run(applyAction, s, P1, { t: 'claimTimeout' }, online(T0 + 63_000))).timeouts).toEqual({ [P2]: 1 });
    expect(accepted(run(applyAction, s, P1, { t: 'claimAbandon' }, online(T0 + 1))).winner).toBe(P1);
    // The pending player's own claim, at any time.
    expect(accepted(run(applyAction, s, P2, { t: 'claimTimeout' }, online(T0 + 1))).timeouts).toEqual({ [P2]: 1 });
  });

  it('does not apply before both Ancients are chosen: either player picks first', () => {
    const pre = pregameState();
    expect(getPending(pre)).toEqual({ kind: 'pregame', actors: [P1, P2] });
    accepted(run(applyAction, pre, P2, { t: 'selectAncient', defId: 'misty_isle' }, online()));
  });

  it('a move that is illegal anyway keeps its family\'s reason', () => {
    expect(rejected(run(applyAction, turnState(P1, P2), P1, { t: 'passPriority' }, online()))).toMatch(/priority/);
    expect(rejected(run(applyAction, turnState(P2), P1, { t: 'endTurn' }, online()))).toMatch(/turn/);
  });

  it('a refused action changes nothing: the input is untouched and only the reason comes back', () => {
    const s = ready(turnState(P2));
    const r = run(applyAction, s, P1, { t: 'sacrificeLandscape', cardId: cid(P1, 'l1') }, online());
    expect(r).toEqual({ ok: false, reason: NOT_YOUR_TURN });
  });
});

// Adapted from the engine review of 3 Dec 2026 (F1, find-authz and find-determinism):
// the states come from a real online genesis, with zones arranged for the scenario.
describe('engine review F1: the player who is not toAct cannot act out of turn online', () => {
  const A = 'alice';
  const B = 'bob';
  const SEED = '00112233445566778899aabbccddeeff';
  const NOW = T0 + 60_000;
  const card = (id: string, defId: string): CardInstance => ({ id, defId, exhausted: false, counters: 0 });
  const patch = (s: GameState, uid: string, p: Partial<PlayerGameState>): GameState =>
    s.player1 === uid ? { ...s, p1State: { ...s.p1State, ...p } } : { ...s, p2State: { ...s.p2State, ...p } };

  /** Genesis plus both picks, as CONTRACT §7 builds S0. */
  function onlineStart(): GameState {
    const g = createInitialGameState('MIDxxxxxxxxxxxxxxxxx', A, B, { seed: SEED, now: T0, cfg: onlineGameConfig() });
    const a = accepted(applyAction(g, A, { t: 'selectAncient', defId: 'nest_of_swarm' }, online(T0 + 1000)));
    return accepted(applyAction(a, B, { t: 'selectAncient', defId: 'smoldering_volcano' }, online(T0 + 2000)));
  }

  /** H's play1 with priority (toAct H). C has a landscape, two Wasps and a Grow reselect owed; H has a Shroon. */
  function midTurn(): { s: GameState; H: string; C: string } {
    const s0 = onlineStart();
    const H = s0.currentTurn;
    const C = s0.player1 === H ? s0.player2 : s0.player1;
    let s: GameState = { ...s0, phase: 'play1', priorityPlayer: H };
    s = patch(s, C, {
      battlefield: [...getPlayerState(s, C).battlefield, card('c901', 'landscape'), card('c902', 'wasp'), card('c903', 'wasp')],
      needsNewAncient: true,
    });
    s = patch(s, H, { battlefield: [...getPlayerState(s, H).battlefield, card('c904', 'shroon')] });
    return { s, H, C };
  }

  it('in H\'s main phase, C cannot sacrifice, use the ritual zone or reselect an Ancient', () => {
    const { s, H, C } = midTurn();
    expect(getPending(s)).toEqual({ kind: 'main', actors: [H] });
    const attacks: unknown[] = [
      { t: 'sacrificeLandscape', cardId: 'c901' },
      { t: 'ritualAdd', cardId: 'c901' },
      { t: 'ritualAdd', cardId: 'c902' },
      { t: 'reselectAncient', defId: 'field_of_imagination' },
    ];
    expect(attacks.filter(a => applyAction(s, C, a, online(NOW)).ok)).toEqual([]);
    // Against Willow every one of them is taken: there nobody needs priority for these.
    expect(attacks.filter(a => !applyAction(s, C, a, local(NOW)).ok)).toEqual([]);
  });

  it('in C\'s own turn, while the game waits for H\'s answer, C\'s Flock Control on H\'s Shroon is refused step by step', () => {
    const { s: base, H, C } = midTurn();
    const s0: GameState = {
      ...patch(base, C, { hand: [...getPlayerState(base, C).hand, card('c905', 'ignite')] }), currentTurn: C, priorityPlayer: C,
    };
    const cast = accepted(applyAction(s0, C, { t: 'playCard', cardId: 'c905', target: 'opponent' }, online(NOW)));
    // Whoever cast the card keeps priority: H may answer only after C's pass.
    expect(getPending(cast)?.actors).toEqual([C]);
    const s = accepted(applyAction(cast, C, { t: 'passPriority' }, online(NOW + 1000)));
    expect(getPending(s)?.actors).toEqual([H]);
    expect(rejected(applyAction(s, C, { t: 'ritualAdd', cardId: 'c902' }, online(NOW + 2000)))).toBe(NOT_YOUR_TURN);
    // Had the first step been taken, the second and the target would be refused too.
    const first = accepted(applyAction(s, C, { t: 'ritualAdd', cardId: 'c902' }, local(NOW + 2000)));
    expect(rejected(applyAction(first, C, { t: 'ritualAdd', cardId: 'c903' }, online(NOW + 2001)))).toBe(NOT_YOUR_TURN);
    const laid = accepted(applyAction(first, C, { t: 'ritualAdd', cardId: 'c903' }, local(NOW + 2001)));
    expect(rejected(applyAction(laid, C, { t: 'ritualForm' }, online(NOW + 2002)))).toBe(NOT_YOUR_TURN);
    const second = accepted(applyAction(laid, C, { t: 'ritualForm' }, local(NOW + 2002)));
    expect(second.pendingRitualTarget).toEqual({ ritualName: 'Flock Control', uid: C });
    expect(rejected(applyAction(second, C, { t: 'resolveRitualTarget', target: 'c904' }, online(NOW + 2002)))).toBe(NOT_YOUR_TURN);
    expect(rejected(applyAction(second, C, { t: 'cancelRitualTarget' }, online(NOW + 2002)))).toBe(NOT_YOUR_TURN);
  });

  it('after P1\'s Ignite only P1 may act, and after their pass only P2: the other one\'s sacrificeLandscape is refused (find-determinism)', () => {
    const sacrifice = (s: GameState, uid: string) =>
      run(applyAction, s, uid, { t: 'sacrificeLandscape', cardId: cid(uid, 'l1') }, online(T0 + 1000));
    const cast = accepted(run(applyAction, turnState(P1), P1, { t: 'playCard', cardId: cid(P1, 'ign1'), target: 'opponent' }, online(T0)));
    expect(getPending(cast)).toEqual({ kind: 'stack', actors: [P1] });
    expect(rejected(sacrifice(cast, P2))).toBe(NOT_YOUR_TURN);
    expect(sacrifice(cast, P1).ok).toBe(true);
    const passed = accepted(run(applyAction, cast, P1, { t: 'passPriority' }, online(T0 + 500)));
    expect(getPending(passed)).toEqual({ kind: 'stack', actors: [P2] });
    expect(rejected(sacrifice(passed, P1))).toBe(NOT_YOUR_TURN);
    expect(sacrifice(passed, P2).ok).toBe(true);
  });
});
