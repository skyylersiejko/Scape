// Whole flows through the reducer: the stack war, both pre-damage paths, blocks
// with timeouts, the damage choice, AFK forfeit, the pregame abort, the forced
// discard, a respond window, ending the turn, abandon claims and end reasons.
import { describe, expect, it } from 'vitest';
import type { GameState } from '../../src/types';
import type { ApplyCtx } from '../../src/game/actions/types';
import type { GameEvent } from '../../src/game/events';
import { applyAction } from '../../src/game/reducer';
import { computeDeadline, getPending } from '../../src/game/pending';
import { turnHandlers } from '../../src/game/actions/turn';
import { getPlayerState } from '../../src/game/engine';
import {
  P1, P2, STRANGER, T0, accepted, baseState, card, cid, combatState, fakeReducer, local, online, other,
  patchPlayer, pregameState, rejected, run, turnState, withStack, type CardName,
} from './fixtures';

const step = (s: GameState, actor: string, action: unknown, ctx: ApplyCtx): GameState =>
  accepted(run(fakeReducer, s, actor, action, ctx));

function eventsOf(s: GameState, actor: string, action: unknown, ctx: ApplyCtx): { state: GameState; events: GameEvent[] } {
  const r = run(fakeReducer, s, actor, action, ctx);
  if (!r.ok) throw new Error(`rejected: ${r.reason}`);
  return { state: r.state, events: r.events };
}

const ignite = (uid: string, n: 1 | 2 | 3 = 1) => ({ t: 'playCard', cardId: cid(uid, `ign${n}`), target: 'opponent' });
const wp = (s: GameState, uid: string) => getPlayerState(s, uid).willPower;
/** The state with its deadline set as if the current wait began at `now`. */
const timed = (s: GameState, now = T0): GameState => ({ ...s, deadline: computeDeadline(s, { now, online: true }) });

describe.each([['local', local()], ['online', online()]] as const)('stack war (%s)', (_mode, ctx) => {
  it('each response opens a new window; the stack resolves only once both pass, last in first out', () => {
    let s = step(baseState(), P1, ignite(P1), ctx);
    expect(getPending(s)).toEqual({ kind: 'stack', actors: [P2] });
    s = step(s, P2, ignite(P2), ctx);
    expect(s.priorityPlayer).toBe(P1);
    expect(s.stack.map(e => e.playerId)).toEqual([P1, P2]);
    expect(rejected(run(fakeReducer, s, P2, { t: 'passPriority' }, ctx))).toMatch(/priority/);
    s = step(s, P1, { t: 'passPriority' }, ctx);
    expect(s.stack).toHaveLength(2);
    const { state, events } = eventsOf(s, P2, { t: 'passPriority' }, ctx);
    expect(state.stack).toEqual([]);
    expect([wp(state, P1), wp(state, P2)]).toEqual([22, 22]);
    expect(state.priorityPlayer).toBe(P1);
    expect(state.stackPassPriority).toBeUndefined();
    expect(state.seq).toBe(4);
    expect(events).toEqual([{ k: 'log', lines: ['Ignite resolved.', 'Ignite resolved.'] }]);
  });

  it('a fifth card makes a STACK WAR: its player draws and a popup event is raised', () => {
    let s = baseState();
    for (const [uid, n] of [[P1, 1], [P2, 1], [P1, 2], [P2, 2], [P1, 3]] as const) s = step(s, uid, ignite(uid, n), ctx);
    expect(s.stack).toHaveLength(5);
    s = step(s, P2, { t: 'passPriority' }, ctx);
    const { state, events } = eventsOf(s, P1, { t: 'passPriority' }, ctx);
    const war = `⚔ STACK WAR: ${P1} draws a card for playing the last card!`;
    expect(state.stack).toEqual([]);
    expect([wp(state, P1), wp(state, P2)]).toEqual([18, 17]);
    expect(getPlayerState(state, P1).hand.map(c => c.id)).toContain(cid(P1, 'd1'));
    expect(events).toContainEqual({ k: 'popup', message: war });
    expect(events.find(e => e.k === 'log')).toMatchObject({ k: 'log', lines: expect.arrayContaining([war]) });
  });
});

describe.each([P1, P2])('pre-damage with %s attacking', T => {
  const N = other(T);
  const ctx = online();

  /** play1 → combat → declare the merfolk → blocks, with N holding priority. */
  function toBlocks(): GameState {
    let s = step(turnState(T), T, { t: 'advancePhase' }, ctx);
    s = step(s, T, { t: 'advancePhase' }, ctx);
    s = step(s, T, { t: 'advancePhase' }, ctx);
    expect([s.phase, s.combatStep]).toEqual(['combat', 'attackers']);
    s = step(s, T, { t: 'declareAttackers', cardIds: [cid(T, 'mer')], on: true }, ctx);
    s = step(s, T, { t: 'advancePhase' }, ctx);
    expect([s.combatStep, s.priorityPlayer]).toEqual(['blocks', N]);
    return s;
  }

  it('unblocked: the turn player passes, then the defender, then the attacker chooses damage', () => {
    let s = step(toBlocks(), N, { t: 'finishBlocks' }, ctx);
    expect([s.combatStep, s.priorityPlayer]).toEqual(['pre-damage', T]);
    expect(rejected(run(fakeReducer, s, N, { t: 'passPriority' }, ctx))).toMatch(/priority/);
    s = step(s, T, { t: 'passPriority' }, ctx);
    expect(s.priorityPlayer).toBe(N);
    s = step(s, N, { t: 'passPriority' }, ctx);
    expect(s.pendingDamageChoice).toBe(true);
    expect(getPending(s)).toEqual({ kind: 'damageChoice', actors: [T] });
    expect(rejected(run(fakeReducer, s, T, { t: 'passPriority' }, ctx))).toMatch(/damage/);
    s = step(s, T, { t: 'chooseDamageMode', mode: 'additive' }, ctx);
    expect([s.phase, s.combatStep, s.pendingDamageChoice]).toEqual(['play2', 'none', undefined]);
    expect(wp(s, N)).toBe(23);
    expect(getPlayerState(s, T).battlefield.find(c => c.id === cid(T, 'mer'))?.exhausted).toBe(true);
  });

  it('blocked: both passes resolve combat at once, with no damage choice', () => {
    let s = step(toBlocks(), N, { t: 'declareBlockers', pairs: [[cid(N, 'mer'), cid(T, 'mer')]] }, ctx);
    expect(rejected(run(fakeReducer, s, N, { t: 'declareBlockers', pairs: [[cid(N, 'mer'), cid(T, 'mer')]] }, ctx)))
      .toMatch(/no blocker changed/);
    s = step(s, N, { t: 'finishBlocks' }, ctx);
    s = step(s, T, { t: 'passPriority' }, ctx);
    s = step(s, N, { t: 'passPriority' }, ctx);
    expect([s.phase, s.pendingDamageChoice]).toEqual(['play2', undefined]);
    expect(getPlayerState(s, T).yard.map(c => c.id)).toEqual([cid(T, 'mer')]);
    expect(getPlayerState(s, N).yard.map(c => c.id)).toEqual([cid(N, 'mer')]);
    expect([wp(s, T), wp(s, N)]).toEqual([25, 25]);
  });

  it('a spell in the window: the stack resolves, then the window reopens for the turn player', () => {
    let s = step(toBlocks(), N, { t: 'finishBlocks' }, ctx);
    s = step(s, T, { t: 'passPriority' }, ctx);
    s = step(s, N, ignite(N), ctx);
    expect(getPending(s)).toEqual({ kind: 'stack', actors: [T] });
    s = step(s, T, { t: 'passPriority' }, ctx);
    s = step(s, N, { t: 'passPriority' }, ctx);
    expect(s.combatStep).toBe('pre-damage');
    expect(s.priorityPlayer).toBe(T);
    expect(s.stackPassPriority).toEqual({ stackOrder: {}, passOrder: {} });
    expect(wp(s, T)).toBe(23);
    s = step(s, T, { t: 'passPriority' }, ctx);
    s = step(s, N, { t: 'passPriority' }, ctx);
    expect(s.pendingDamageChoice).toBe(true);
  });
});

describe('blocks and timeouts', () => {
  const T = P1;
  const N = P2;
  const atBlocks = () => {
    let s = combatState(T, 'attackers');
    s = step(s, T, { t: 'declareAttackers', cardIds: [cid(T, 'mer')], on: true }, online(T0 - 5));
    return step(s, T, { t: 'advancePhase' }, online(T0));
  };

  it('the deadline is the blocks timer from when the step began', () => {
    expect(atBlocks().deadline).toEqual({ actors: [N], kind: 'blocks', at: T0 + 30_000 });
  });

  it('the attacker may claim only once the deadline passes; the default ends the blocks step', () => {
    const s = atBlocks();
    expect(rejected(run(fakeReducer, s, T, { t: 'claimTimeout' }, online(T0 + 29_999)))).toMatch(/not passed/);
    expect(rejected(run(fakeReducer, s, STRANGER, { t: 'claimTimeout' }, online(T0 + 30_000)))).toMatch(/player/);
    const { state, events } = eventsOf(s, T, { t: 'claimTimeout' }, online(T0 + 30_000));
    expect([state.combatStep, state.priorityPlayer]).toEqual(['pre-damage', T]);
    expect(state.timeouts).toEqual({ [N]: 1 });
    expect(events).toEqual([{ k: 'timeout', uid: N, kind: 'blocks' }]);
    expect(state.deadline).toEqual({ actors: [T], kind: 'predamage', at: T0 + 60_000 });
  });

  it('the defender may claim their own timeout at any time', () => {
    const state = step(atBlocks(), N, { t: 'claimTimeout' }, online(T0 + 1));
    expect(state.combatStep).toBe('pre-damage');
    expect(state.timeouts).toEqual({ [N]: 1 });
  });

  it('online, blocks continue after a spell cast during the step resolves (R1)', () => {
    let s = step(atBlocks(), N, ignite(N), online(T0 + 1));
    expect(rejected(run(fakeReducer, s, N, { t: 'declareBlockers', pairs: [[cid(N, 'mer'), cid(T, 'mer')]] }, online(T0 + 2))))
      .toMatch(/priority|stack/);
    expect(rejected(run(fakeReducer, s, N, { t: 'finishBlocks' }, online(T0 + 2)))).toMatch(/stack/);
    s = step(s, T, { t: 'passPriority' }, online(T0 + 3));
    s = step(s, N, { t: 'passPriority' }, online(T0 + 4));
    expect([s.combatStep, s.priorityPlayer, s.stack.length]).toEqual(['blocks', N, 0]);
    expect(s.deadline).toEqual({ actors: [N], kind: 'blocks', at: T0 + 4 + 30_000 });
    s = step(s, N, { t: 'declareBlockers', pairs: [[cid(N, 'mer'), cid(T, 'mer')]] }, online(T0 + 5));
    s = step(s, N, { t: 'finishBlocks' }, online(T0 + 6));
    expect([s.combatStep, s.priorityPlayer]).toEqual(['pre-damage', T]);
  });

  it('locally too: the spell is played out, and the defender goes on blocking', () => {
    let s = step(atBlocks(), N, ignite(N), local());
    s = step(s, T, { t: 'passPriority' }, local());
    s = step(s, N, { t: 'passPriority' }, local());
    expect([s.combatStep, s.priorityPlayer, s.stack.length]).toEqual(['blocks', N, 0]);
    expect(s.stackPassPriority).toBeUndefined();
    s = step(s, N, { t: 'declareBlockers', pairs: [[cid(N, 'mer'), cid(T, 'mer')]] }, local());
    s = step(s, N, { t: 'finishBlocks' }, local());
    expect([s.combatStep, s.priorityPlayer]).toEqual(['pre-damage', T]);
  });

  describe.each([['online', online], ['against Willow', local]] as const)('a spell in the step that kills an attacker, %s', (_, ctx) => {
    /** The defender's Ignite at the attacking Merfolk, and both passes over it. */
    const afterIgnite = (start: GameState) => {
      let s = step(start, N, { t: 'playCard', cardId: cid(N, 'ign1'), target: cid(T, 'mer') }, ctx());
      s = step(s, T, { t: 'passPriority' }, ctx());
      s = step(s, N, { t: 'passPriority' }, ctx());
      expect(getPlayerState(s, T).yard.map(c => c.id)).toContain(cid(T, 'mer'));
      return s;
    };

    it('the only attacker: there is nothing left to block, so nobody is asked', () => {
      let s = afterIgnite(atBlocks());
      expect([s.combatStep, s.priorityPlayer, s.stack.length]).toEqual(['pre-damage', T, 0]);
      expect(getPending(s)).toEqual({ kind: 'predamage', actors: [T] });
      s = step(s, T, { t: 'passPriority' }, ctx());
      s = step(s, N, { t: 'passPriority' }, ctx());
      expect([s.phase, s.pendingDamageChoice, wp(s, N)]).toEqual(['play2', undefined, 24]); // the Ignite's price, no damage
    });

    it('one of two: the other can still be blocked, the dead one cannot', () => {
      let s = combatState(T, 'attackers');
      s = patchPlayer(s, T, { battlefield: [...getPlayerState(s, T).battlefield, card(cid(T, 'ins'), 'insect', T)] });
      s = step(s, T, { t: 'declareAttackers', cardIds: [cid(T, 'mer'), cid(T, 'ins')], on: true }, ctx());
      s = afterIgnite(step(s, T, { t: 'advancePhase' }, ctx()));
      expect([s.combatStep, s.priorityPlayer]).toEqual(['blocks', N]);
      const block = (attacker: CardName) => ({ t: 'declareBlockers', pairs: [[cid(N, 'mer'), cid(T, attacker)]] });
      expect(rejected(run(fakeReducer, s, N, block('mer'), ctx()))).toMatch(/no blocker changed/);
      expect(getPlayerState(step(s, N, block('ins'), ctx()), N).blockers).toEqual({ [cid(N, 'mer')]: cid(T, 'ins') });
    });
  });

  it('locally, the turn player may end the blocks step even with a spell on the stack (BotGameScreen 989)', () => {
    const s = step(atBlocks(), N, ignite(N), local());
    const after = step(s, T, { t: 'finishBlocks' }, local());
    expect([after.combatStep, after.priorityPlayer, after.stack.length]).toEqual(['pre-damage', T, 1]);
    expect(rejected(run(fakeReducer, s, T, { t: 'finishBlocks' }, online()))).toMatch(/defender/);
  });
});

describe('the damage choice', () => {
  const T = P2;
  const N = P1;
  const choice = () => {
    const s = combatState(T, 'pre-damage');
    const ps = getPlayerState(s, T);
    return timed({
      ...patchPlayer(s, T, {
        battlefield: [...ps.battlefield, card(cid(T, 'pon'), 'pondus', T)],
        attackers: [cid(T, 'mer'), cid(T, 'pon')],
      }),
      pendingDamageChoice: true,
    });
  };

  it('only the attacker chooses, and only a known mode', () => {
    expect(rejected(run(fakeReducer, choice(), N, { t: 'chooseDamageMode', mode: 'additive' }, online()))).toMatch(/attacker/);
    expect(rejected(run(fakeReducer, choice(), T, { t: 'chooseDamageMode', mode: 'double' }, online()))).toMatch(/mode/);
  });

  it('additive adds the unblocked powers, multiplicative multiplies them', () => {
    expect(wp(step(choice(), T, { t: 'chooseDamageMode', mode: 'additive' }, local()), N)).toBe(20);
    expect(wp(step(choice(), T, { t: 'chooseDamageMode', mode: 'multiplicative' }, local()), N)).toBe(19);
  });

  it('a claimed timeout chooses additive and counts against the attacker', () => {
    const { state, events } = eventsOf(choice(), N, { t: 'claimTimeout' }, online(T0 + 30_000));
    expect(wp(state, N)).toBe(20);
    expect(state.timeouts).toEqual({ [T]: 1 });
    expect(events[0]).toEqual({ k: 'log', lines: [`${T} chose additive unblocked damage.`, 'Combat resolved.'] });
    expect(events[1]).toEqual({ k: 'timeout', uid: T, kind: 'damageChoice' });
  });
});

describe('AFK', () => {
  /** P2 claims P1's main-window timeout each time its deadline passes. */
  function idleTurn(claims: number, ctxAt: (now: number) => ApplyCtx, start = timed(turnState(P1))): { s: GameState; events: GameEvent[] } {
    let s = start;
    let events: GameEvent[] = [];
    for (let i = 0; i < claims; i++) {
      const r = run(fakeReducer, s, P2, { t: 'claimTimeout' }, ctxAt(s.deadline!.at));
      if (!r.ok) throw new Error(r.reason);
      s = r.state;
      events = r.events;
    }
    return { s, events };
  }

  it('online, the third consecutive timeout loses the match', () => {
    const two = idleTurn(2, online).s;
    expect([two.phase, two.combatStep, two.timeouts]).toEqual(['combat', 'pre', { [P1]: 2 }]);
    expect(two.winner).toBeUndefined();
    const { s, events } = idleTurn(3, online);
    expect([s.winner, s.endReason, s.deadline]).toEqual([P2, 'afk', null]);
    expect(events).toEqual([
      { k: 'timeout', uid: P1, kind: 'main' },
      { k: 'gameOver', winner: P2, why: 'afk' },
    ]);
    expect(rejected(run(fakeReducer, s, P1, { t: 'advancePhase' }, online()))).toMatch(/over/);
  });

  it('each claim gives the idle player a fresh deadline even when the wait is the same kind', () => {
    const one = idleTurn(1, online).s;
    expect(one.deadline).toEqual({ actors: [P1], kind: 'main', at: T0 + 60_000 });
  });

  it('a voluntary action resets the count', () => {
    let s = idleTurn(2, online).s;
    s = step(s, P1, { t: 'advancePhase' }, online(s.deadline!.at - 1));
    expect(s.timeouts).toEqual({ [P1]: 0 });
    s = idleTurn(1, online, s).s;
    expect([s.timeouts, s.winner]).toEqual([{ [P1]: 1 }, undefined]);
  });

  it('the cfg limit applies, and a limit of 0 turns the forfeit off', () => {
    expect(idleTurn(1, online, timed(turnState(P1, P1, { cfg: { afkLimit: 1, strictWasp: true, timers: { priority: 30_000, blocks: 30_000, early: 10_000, pregame: 60_000 }, abandonMs: 90_000 } }))).s.winner).toBe(P2);
    expect(idleTurn(3, online, timed(turnState(P1, P1, { cfg: { afkLimit: 0, strictWasp: true, timers: { priority: 30_000, blocks: 30_000, early: 10_000, pregame: 60_000 }, abandonMs: 90_000 } }))).s.winner).toBeUndefined();
  });

  it('locally there is no AFK forfeit', () => {
    const { s } = idleTurn(3, local);
    expect([s.winner, s.timeouts]).toEqual([undefined, { [P1]: 3 }]);
  });

  it('the replenish and draw auto-advance is neutral: claims neither count nor reset', () => {
    const s = timed(turnState(P1, P1, { phase: 'replenish', timeouts: { [P1]: 2 } }));
    expect(s.deadline).toEqual({ actors: [P1], kind: 'early', at: T0 + 10_000 });
    expect(rejected(run(fakeReducer, s, P2, { t: 'claimTimeout' }, online(T0 + 9_999)))).toMatch(/not passed/);
    const byOpponent = step(s, P2, { t: 'claimTimeout' }, online(T0 + 10_000));
    expect([byOpponent.phase, byOpponent.timeouts]).toEqual(['draw', { [P1]: 2 }]);
    const byOwnClient = step(s, P1, { t: 'claimTimeout' }, online(T0 + 1_000));
    expect([byOwnClient.phase, byOwnClient.timeouts]).toEqual(['draw', { [P1]: 2 }]);
  });
});

describe('pregame', () => {
  it('both players are pending; the reducer sets started once both have picked', () => {
    expect(getPending(pregameState())).toEqual({ kind: 'pregame', actors: [P1, P2] });
    let s = step(pregameState(), P1, { t: 'selectAncient', defId: 'misty_isle' }, online(T0));
    expect([s.seq, s.started]).toEqual([1, false]);
    expect(s.deadline).toEqual({ actors: [P2], kind: 'pregame', at: T0 + 60_000 });
    s = step(s, P2, { t: 'selectAncient', defId: 'smoldering_volcano' }, online(T0 + 10));
    expect([s.seq, s.started]).toEqual([2, true]);
    expect(s.deadline).toEqual({ actors: [P1], kind: 'early', at: T0 + 10 + 10_000 });
  });

  it('with no pick by the deadline, the other player aborts the match with no contest', () => {
    const s = step(pregameState(), P1, { t: 'selectAncient', defId: 'misty_isle' }, online(T0));
    expect(rejected(run(fakeReducer, s, P1, { t: 'advancePhase' }, online(T0 + 1)))).toMatch(/Ancient/);
    expect(rejected(run(fakeReducer, s, P1, { t: 'claimTimeout' }, online(T0 + 59_999)))).toMatch(/not passed/);
    const { state, events } = eventsOf(s, P1, { t: 'claimTimeout' }, online(T0 + 60_000));
    expect(state.aborted).toEqual({ why: 'noancient' });
    expect([state.winner, state.endReason, state.deadline, state.timeouts]).toEqual([undefined, 'noancient', null, undefined]);
    expect(events).toEqual([
      { k: 'timeout', uid: P2, kind: 'pregame' },
      { k: 'gameOver', winner: null, why: 'noancient' },
    ]);
    expect(rejected(run(fakeReducer, state, P2, { t: 'selectAncient', defId: 'misty_isle' }, online(T0 + 60_001))))
      .toMatch(/aborted/);
  });

  it('a player who has not picked may claim at once', () => {
    const { state, events } = eventsOf(pregameState(), P2, { t: 'claimTimeout' }, online(T0));
    expect(state.aborted).toEqual({ why: 'noancient' });
    expect(events.filter(e => e.k === 'timeout')).toEqual([
      { k: 'timeout', uid: P1, kind: 'pregame' },
      { k: 'timeout', uid: P2, kind: 'pregame' },
    ]);
  });

  it('concede is allowed before the picks', () => {
    const s = step(pregameState(), P1, { t: 'concede' }, online());
    expect([s.winner, s.endReason]).toEqual([P2, 'concede']);
  });
});

describe('the forced discard', () => {
  const owing = (over: Partial<GameState> = {}) => timed(turnState(P1, P1, { pendingDiscard: { uid: P1, n: 1 }, ...over }));

  it('a claimed timeout discards the last card in hand through the discard family', () => {
    const s = owing();
    expect(s.deadline).toEqual({ actors: [P1], kind: 'discard', at: T0 + 30_000 });
    expect(rejected(run(fakeReducer, s, P2, { t: 'claimTimeout' }, online(T0 + 29_999)))).toMatch(/not passed/);
    const { state, events } = eventsOf(s, P2, { t: 'claimTimeout' }, online(T0 + 30_000));
    expect(getPlayerState(state, P1).yard.map(c => c.id)).toEqual([cid(P1, 'land')]);
    expect(getPlayerState(state, P1).hand).toHaveLength(5);
    expect('pendingDiscard' in state).toBe(false);
    expect(state.timeouts).toEqual({ [P1]: 1 });
    expect(events).toEqual([{ k: 'timeout', uid: P1, kind: 'discard' }]);
    expect(getPending(state)).toEqual({ kind: 'main', actors: [P1] });
  });

  it('with an empty hand the obligation lapses', () => {
    const s = owing({ p1State: { ...baseState().p1State, hand: [] } });
    const state = step(s, P2, { t: 'claimTimeout' }, online(T0 + 30_000));
    expect('pendingDiscard' in state).toBe(false);
    expect(state.timeouts).toEqual({ [P1]: 1 });
  });

  it('a discard with no count left is not pending', () => {
    expect(getPending(turnState(P1, P1, { pendingDiscard: { uid: P1, n: 0 } }))).toEqual({ kind: 'main', actors: [P1] });
    expect(step(turnState(P1, P1, { pendingDiscard: { uid: P1, n: 0 } }), P1, { t: 'advancePhase' }, online()).phase).toBe('combat');
  });

  it('outside the reducer the registered claimTimeout cannot reach the discard family', () => {
    const r = turnHandlers.claimTimeout!(owing(), P1, { t: 'claimTimeout' }, online());
    expect(r).toEqual({ illegal: 'timeout default refused: no handler for discard outside the reducer' });
  });
});

describe('a respond window', () => {
  it('nobody may respond to an Ancient: its player goes on in their main phase', () => {
    const s = step(timed(turnState(P1)), P1, { t: 'useAncient' }, online(T0 + 5));
    expect(getPending(s)).toEqual({ kind: 'main', actors: [P1] });
    expect(s.deadline).toEqual({ actors: [P1], kind: 'main', at: T0 + 5 + 30_000 });
  });

  // No move of the game gives the other player priority on an empty stack any more.
  it('the opponent, holding priority on an empty stack, may pass it back or time out', () => {
    const s = step({ ...timed(turnState(P1)), priorityPlayer: P2 }, P2, { t: 'sacrificeLandscape', cardId: cid(P2, 'l1') }, online(T0 + 5));
    expect(getPending(s)).toEqual({ kind: 'respond', actors: [P2] });
    expect(s.deadline).toEqual({ actors: [P2], kind: 'respond', at: T0 + 5 + 30_000 });
    const passed = step(s, P2, { t: 'passPriority' }, online(T0 + 6));
    expect([passed.priorityPlayer, passed.phase]).toEqual([P1, 'play1']);
    const timedOut = step(s, P1, { t: 'claimTimeout' }, online(T0 + 5 + 30_000));
    expect([timedOut.priorityPlayer, timedOut.timeouts]).toEqual([P1, { [P2]: 1 }]);
  });
});

describe('endTurn', () => {
  it('jumps to the end step and hands the turn over', () => {
    const { state, events } = eventsOf(turnState(P1), P1, { t: 'endTurn' }, online(T0));
    expect([state.currentTurn, state.phase, state.priorityPlayer, state.turnNumber]).toEqual([P2, 'replenish', P2, 4]);
    expect(events).toEqual([{ k: 'log', lines: [`--- Turn 4: ${P2} ---`] }]);
    expect(state.deadline).toEqual({ actors: [P2], kind: 'early', at: T0 + 10_000 });
  });

  it('never with a live stack, and online never during combat', () => {
    expect(rejected(run(fakeReducer, withStack(turnState(P1), P1, P1), P1, { t: 'endTurn' }, local()))).toMatch(/stack/);
    expect(rejected(run(fakeReducer, combatState(P1, 'attackers'), P1, { t: 'endTurn' }, online()))).toMatch(/combat/);
    expect(step(combatState(P1, 'attackers'), P1, { t: 'endTurn' }, local()).currentTurn).toBe(P2);
  });
});

describe('claimAbandon', () => {
  it('online, the present player takes the win', () => {
    const { state, events } = eventsOf(timed(turnState(P1)), P2, { t: 'claimAbandon' }, online());
    expect([state.winner, state.endReason, state.deadline]).toEqual([P2, 'abandon', null]);
    expect(events).toEqual([{ k: 'gameOver', winner: P2, why: 'abandon' }]);
  });

  it('is refused locally', () => {
    expect(rejected(run(fakeReducer, turnState(P1), P2, { t: 'claimAbandon' }, local()))).toMatch(/online/);
  });
});

describe('end reasons', () => {
  it("'life' when the loser's will power runs out", () => {
    let s = patchPlayer(turnState(P1), P2, { willPower: 2 });
    s = step(s, P1, ignite(P1), local());
    s = step(s, P2, { t: 'passPriority' }, local());
    const { state, events } = eventsOf(s, P1, { t: 'passPriority' }, local());
    expect([state.winner, state.endReason]).toEqual([P1, 'life']);
    expect(events.at(-1)).toEqual({ k: 'gameOver', winner: P1, why: 'life' });
  });

  it("'finalBlow' when the player hit to zero strikes back and its card is the last", () => {
    let s = patchPlayer(patchPlayer(turnState(P1), P1, { willPower: 3 }), P2, { willPower: 3 });
    s = step(s, P1, ignite(P1), local());
    s = step(s, P2, ignite(P2), local());
    s = step(s, P1, { t: 'passPriority' }, local());
    s = step(s, P2, { t: 'passPriority' }, local());
    // P2's Ignite brings P1 to 0: P1's Ignite under it goes to P1's yard unresolved, and
    // P1, who can strike, gets its final-blow window (zero-WP plan E2, E4).
    expect([wp(s, P1), wp(s, P2), s.winner, s.finalBlow]).toEqual([0, 2, undefined, { uid: P1, both: false }]);
    expect(getPlayerState(s, P1).yard.map(c => c.id)).toEqual([cid(P1, 'ign1')]);
    expect(s.log.slice(-2)).toEqual([
      `⚡ ${P1} hit 0 WP: the stack is emptied (1 card to the yard).`,
      `⚡ ${P1} is at 0 WP and may strike a final blow.`,
    ]);
    s = step(s, P1, { t: 'sacrificeLandscape', cardId: cid(P1, 'l1') }, local());
    s = step(s, P1, ignite(P1, 2), local());
    s = step(s, P1, { t: 'passPriority' }, local());
    const state = step(s, P2, { t: 'passPriority' }, local());
    expect([wp(state, P1), wp(state, P2), state.winner, state.endReason]).toEqual([0, 0, P1, 'finalBlow']);
  });

  it("'concede' when the handler gives no reason", () => {
    expect(step(turnState(P1), P1, { t: 'concede' }, local()).endReason).toBe('concede');
  });
});

describe('the production table', () => {
  it('applyAction runs this agent\'s actions with no other family present', () => {
    let s = accepted(run(applyAction, turnState(P1), P1, { t: 'advancePhase' }, online()));
    s = accepted(run(applyAction, s, P1, { t: 'passPriority' }, online()));
    expect([s.phase, s.combatStep, s.seq]).toEqual(['combat', 'pre', 2]);
  });
});
