import { describe, expect, it } from 'vitest';
import { MODES, P1, P2, STRANGER, act, expectIllegal, game, ok } from './fixtures';

describe('concede', () => {
  it.each(MODES)('%s: the opponent wins and the reason is recorded', (_m, ctx) => {
    const s = game();
    const p1Gives = ok(act(s, P1, { t: 'concede' }, ctx));
    expect(p1Gives.winner).toBe(P2);
    expect(p1Gives.endReason).toBe('concede');
    expect(p1Gives.log).toEqual(s.log); // no log line, as today
    const p2Gives = ok(act(game(), P2, { t: 'concede' }, ctx));
    expect(p2Gives.winner).toBe(P1);
  });

  it.each(MODES)("%s: allowed on the opponent's turn, without priority, mid-combat and before the Ancient picks", (_m, ctx) => {
    ok(act(game({ turn: P2, priority: P2, phase: 'combat', combatStep: 'blocks' }), P1, { t: 'concede' }, ctx));
    ok(act(game({ started: false, phase: 'replenish', p1: { ancient: null }, p2: { ancient: null } }), P1, { t: 'concede' }, ctx));
  });

  it.each(MODES)('%s: allowed while a discard is pending', (_m, ctx) => {
    ok(act(game({ patch: { pendingDiscard: { uid: P1, n: 1 } } }), P1, { t: 'concede' }, ctx));
  });

  it.each(MODES)('%s: rejected once the game is over or aborted', (_m, ctx) => {
    expectIllegal(act(game({ patch: { winner: P1 } }), P2, { t: 'concede' }, ctx), /over/);
    expectIllegal(act(game({ patch: { aborted: { why: 'pregame' } } }), P1, { t: 'concede' }, ctx), /over/);
  });

  it.each(MODES)('%s: rejects a stranger', (_m, ctx) => {
    expectIllegal(act(game(), STRANGER, { t: 'concede' }, ctx), /not a player/);
  });
});
