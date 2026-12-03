import { describe, expect, it } from 'vitest';
import type { GameAction } from '../../src/game/actions/types';
import {
  LOCAL_ONLY, MODES, P1, P2, STRANGER,
  act, card, expectIllegal, game, ids, lands, ok, player, viaReducer,
  type Setup,
} from './fixtures';

const STACKED: Setup['patch'] = { stack: [{ id: 'st1', cardInstanceId: 'p2-merfolk', cardDefId: 'merfolk', playerId: P2 }] };

describe('sacrificeLandscape', () => {
  it.each(MODES)("%s: one of your landscapes for 1 WP, any time, without priority", (_m, ctx) => {
    const s = game({ turn: P2, priority: P2, phase: 'combat', combatStep: 'blocks', p1: { battlefield: lands(P1, 2) } });
    const next = ok(act(s, P1, { t: 'sacrificeLandscape', cardId: 'p1-land-2' }, ctx));
    expect(player(next, P1).willPower).toBe(26);
    expect(ids(player(next, P1).battlefield)).toEqual(['p1-land-1']);
    expect(ids(player(next, P1).yard)).toEqual(['p1-land-2']);
    const stacked = game({ p1: { battlefield: lands(P1, 1) }, p2: { limbo: [card('p2-merfolk', 'merfolk', P2)] }, patch: STACKED });
    ok(act(stacked, P1, { t: 'sacrificeLandscape', cardId: 'p1-land-1' }, ctx));
  });

  it.each(MODES)("%s: rejects a being, a card in hand, the opponent's landscape, a stranger, a finished game", (_m, ctx) => {
    const s = game({
      p1: { battlefield: [card('p1-merfolk', 'merfolk', P1)], hand: [card('p1-h-land', 'landscape', P1)] },
      p2: { battlefield: lands(P2, 1) },
    });
    for (const cardId of ['p1-merfolk', 'p1-h-land', 'p2-land-1']) {
      expectIllegal(act(s, P1, { t: 'sacrificeLandscape', cardId }, ctx), /not one of your landscapes/);
    }
    expectIllegal(act(s, STRANGER, { t: 'sacrificeLandscape', cardId: 'p2-land-1' }, ctx), /not a player/);
    const over = game({ p1: { battlefield: lands(P1, 1) }, patch: { winner: P2 } });
    expectIllegal(act(over, P1, { t: 'sacrificeLandscape', cardId: 'p1-land-1' }, ctx), /over/);
  });
});

describe('sacrificeAncient', () => {
  it.each(LOCAL_ONLY)('%s: your Ancient goes to the yard, any time, without priority', (_m, ctx) => {
    const s = game({ turn: P2, priority: P2, phase: 'play2' });
    const next = ok(act(s, P1, { t: 'sacrificeAncient' }, ctx));
    expect(player(next, P1).ancient).toBeNull();
    expect(ids(player(next, P1).yard)).toEqual(['p1-ancient']);
    expect(player(next, P2).ancient).not.toBeNull();
  });

  it("online: while you are the pending player (your turn, or holding priority on the opponent's); otherwise the reducer refuses it", () => {
    expectIllegal(viaReducer(game({ turn: P2, priority: P2, phase: 'play2' }), P1, { t: 'sacrificeAncient' }), /not your turn/);
    for (const s of [game({ phase: 'play2' }), game({ turn: P2, priority: P1, phase: 'play2' })]) {
      const next = ok(viaReducer(s, P1, { t: 'sacrificeAncient' }));
      expect(player(next, P1).ancient).toBeNull();
      expect(ids(player(next, P1).yard)).toEqual(['p1-ancient']);
      expect(player(next, P2).ancient).not.toBeNull();
    }
  });

  it.each(MODES)('%s: rejects a player with no Ancient, and a stranger', (_m, ctx) => {
    expectIllegal(act(game({ p1: { ancient: null } }), P1, { t: 'sacrificeAncient' }, ctx), /no Ancient/);
    expectIllegal(act(game(), STRANGER, { t: 'sacrificeAncient' }, ctx), /not a player/);
  });
});

describe('sacAncientAndLandscapes', () => {
  const draws = () => [card('p1-d-1', 'grow', P1), card('p1-d-2', 'insect', P1), card('p1-d-3', 'landscape', P1), card('p1-d-4', 'wasp', P1)];
  const ready = (setup: Setup = {}) => game({
    ...setup,
    p1: { battlefield: [...lands(P1, 3), card('p1-merfolk', 'merfolk', P1)], hand: [card('p1-h-1', 'ignite', P1)], deck: draws(), ...setup.p1 },
    p2: { battlefield: lands(P2, 2), limbo: [card('p2-merfolk', 'merfolk', P2)], ...setup.p2 },
  });
  const sac = (a: string, b: string): GameAction => ({ t: 'sacAncientAndLandscapes', landscapeIds: [a, b] });

  it.each(MODES)('%s: sacrifices the Ancient and two landscapes, draws 3 and owes a discard', (_m, ctx) => {
    const next = ok(act(ready(), P1, sac('p1-land-3', 'p1-land-1'), ctx));
    const ps = player(next, P1);
    expect(ps.ancient).toBeNull();
    expect(ids(ps.yard)).toEqual(['p1-ancient', 'p1-land-3', 'p1-land-1']);
    expect(ids(ps.battlefield)).toEqual(['p1-land-2', 'p1-merfolk']);
    expect(ids(ps.hand)).toEqual(['p1-h-1', 'p1-d-1', 'p1-d-2', 'p1-d-3']);
    expect(next.pendingDiscard).toEqual({ uid: P1, n: 1 });
    expect(next.pendingRitualPopup).toMatch(/ANCIENT SACRIFICE/);
  });

  it.each(MODES)('%s: then the discard clears it', (_m, ctx) => {
    const owed = ok(act(ready(), P1, sac('p1-land-1', 'p1-land-2'), ctx));
    const done = ok(act(owed, P1, { t: 'discard', cardId: 'p1-d-2' }, ctx));
    expect(done.pendingDiscard).toBeUndefined();
    expect(ids(player(done, P1).yard).at(-1)).toBe('p1-d-2');
  });

  it.each(MODES)('%s: with nothing in hand to discard, no discard is owed', (_m, ctx) => {
    const next = ok(act(ready({ p1: { hand: [], deck: [] } }), P1, sac('p1-land-1', 'p1-land-2'), ctx));
    expect(player(next, P1).hand).toEqual([]);
    expect(next.pendingDiscard).toBeUndefined();
  });

  it.each(MODES)('%s: rejects anything but two different landscapes of yours', (_m, ctx) => {
    const s = ready();
    const bad: unknown[] = [['p1-land-1'], ['p1-land-1', 'p1-land-2', 'p1-land-3'], ['p1-land-1', 'p1-land-1'], 'p1-land-1', null];
    for (const landscapeIds of bad) {
      expectIllegal(act(s, P1, { t: 'sacAncientAndLandscapes', landscapeIds } as unknown as GameAction, ctx), /exactly two/);
    }
    expectIllegal(act(s, P1, sac('p1-land-1', 'p1-merfolk'), ctx));
    expectIllegal(act(s, P1, sac('p2-land-1', 'p2-land-2'), ctx));
  });

  it.each(MODES)('%s: rejects a player with no Ancient', (_m, ctx) => {
    expectIllegal(act(ready({ p1: { ancient: null } }), P1, sac('p1-land-1', 'p1-land-2'), ctx), /Ancient/);
  });

  it.each(MODES)("%s: only on your own turn, with priority, in a main phase, stack empty", (_m, ctx) => {
    // The engine alone would allow this to the non-turn player holding priority.
    expectIllegal(act(ready({ turn: P2, priority: P1 }), P1, sac('p1-land-1', 'p1-land-2'), ctx), /own turn/);
    expectIllegal(act(ready({ priority: P2 }), P1, sac('p1-land-1', 'p1-land-2'), ctx), /priority/);
    expectIllegal(act(ready({ phase: 'end' }), P1, sac('p1-land-1', 'p1-land-2'), ctx), /main phase/);
    expectIllegal(act(ready({ patch: STACKED }), P1, sac('p1-land-1', 'p1-land-2'), ctx), /stack/);
    expectIllegal(act(ready(), STRANGER, sac('p1-land-1', 'p1-land-2'), ctx), /not a player/);
  });

  it.each(MODES)('%s: refused while a discard is still owed', (_m, ctx) => {
    const s = ready({ patch: { pendingDiscard: { uid: P2, n: 1 } } });
    expectIllegal(act(s, P1, sac('p1-land-1', 'p1-land-2'), ctx), /discard/);
  });
});
