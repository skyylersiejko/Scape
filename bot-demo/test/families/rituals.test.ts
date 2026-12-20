import { describe, expect, it } from 'vitest';
import type { GameState } from '../../src/types';
import type { ApplyCtx } from '../../src/game/actions/types';
import {
  LOCAL_ONLY, MODES, P1, P2,
  act, card, expectIllegal, game, ids, lands, ok, player, viaReducer,
} from './fixtures';

// Ritual-zone moves need no priority, so most cases run on the opponent's turn.
// That holds locally; online only the pending player acts (CONTRACT.md §8.1), so
// the online cases run through the whole reducer on both players' turns.
const offTurn = { turn: P2, priority: P2 } as const;
/** P1 or P2 is the turn player and holds priority, so the pending player. */
const turnOf = (uid: string) => ({ turn: uid, priority: uid }) as const;

describe('ritualAdd', () => {
  it.each(LOCAL_ONLY)('%s: a landscape from your battlefield, without priority on the opponent\'s turn', (_m, ctx) => {
    const s = game({ ...offTurn, p1: { battlefield: lands(P1, 2) } });
    const next = ok(act(s, P1, { t: 'ritualAdd', cardId: 'p1-land-1' }, ctx));
    expect(ids(player(next, P1).ritualZone)).toEqual(['p1-land-1']);
    expect(ids(player(next, P1).battlefield)).toEqual(['p1-land-2']);
  });

  it.each(MODES)('%s: two landscapes wait: they can be given up for a card, or begin a longer ritual', (_m, ctx) => {
    const s = game({ p1: { battlefield: lands(P1, 1), ritualZone: [card('p1-rz-land', 'landscape', P1)], deck: [card('p1-d-1', 'grow', P1)] } });
    const next = ok(act(s, P1, { t: 'ritualAdd', cardId: 'p1-land-1' }, ctx));
    expect(ids(player(next, P1).ritualZone)).toEqual(['p1-rz-land', 'p1-land-1']);
    expect([player(next, P1).hand, player(next, P1).yard, next.pendingRitualPopup]).toEqual([[], [], undefined]);
  });

  it.each(MODES)('%s: two flyers complete Flock Control and leave a target pending', (_m, ctx) => {
    const s = game({ p1: { battlefield: [card('p1-wasp-2', 'wasp', P1)], ritualZone: [card('p1-wasp-1', 'wasp', P1)] } });
    const next = ok(act(s, P1, { t: 'ritualAdd', cardId: 'p1-wasp-2' }, ctx));
    expect(next.pendingRitualTarget).toEqual({ ritualName: 'Flock Control', uid: P1 });
  });

  /** P1's board and hand for both rituals with an Ignite. */
  const forIgnites = (patch: Parameters<typeof game>[0] = {}) => game({
    ...patch,
    p1: {
      battlefield: [...lands(P1, 2), card('p1-insect-1', 'insect', P1), card('p1-insect-2', 'insect', P1), card('p1-merfolk', 'merfolk', P1)],
      hand: [card('p1-h-ignite', 'ignite', P1)],
      ...patch.p1,
    },
  });
  const lay = (s: GameState, cardIds: string[], ctx: ApplyCtx) =>
    cardIds.reduce((x, cardId) => ok(act(x, P1, { t: 'ritualAdd', cardId }, ctx)), s);

  it.each(MODES)('%s: two landscapes, an Ignite and a Merfolk: an Ignite with 1 more damage asks for its target', (_m, ctx) => {
    const next = lay(forIgnites(), ['p1-land-1', 'p1-land-2', 'p1-h-ignite', 'p1-merfolk'], ctx);
    expect(next.pendingRitualTarget).toEqual({ ritualName: 'Ignite Surge', uid: P1, igniteBoost: 1 });
    expect([player(next, P1).ritualZone, player(next, P1).willPower]).toEqual([[], 25]); // it is paid for when it is aimed
    expect(ids(player(next, P1).yard)).toEqual(['p1-land-1', 'p1-land-2', 'p1-h-ignite', 'p1-merfolk']);
  });

  it.each(MODES)('%s: two landscapes, two Insects and an Ignite do the same', (_m, ctx) => {
    const next = lay(forIgnites(), ['p1-land-1', 'p1-land-2', 'p1-insect-1', 'p1-insect-2', 'p1-h-ignite'], ctx);
    expect(next.pendingRitualTarget).toEqual({ ritualName: 'Primal Ignite', uid: P1, igniteBoost: 1 });
  });

  it.each(MODES)('%s: the order counts: the Merfolk comes last', (_m, ctx) => {
    const s = lay(forIgnites(), ['p1-land-1', 'p1-land-2'], ctx);
    expectIllegal(act(s, P1, { t: 'ritualAdd', cardId: 'p1-merfolk' }, ctx), /fits no ritual/);
  });

  it.each(MODES)('%s: a Cancel with five cards in your yard exiles the opponent\'s, and costs its 3 WP', (_m, ctx) => {
    const cancel = card('p1-h-cancel', 'cancel', P1);
    const parked = ok(act(game({ p1: { hand: [cancel] } }), P1, { t: 'ritualAdd', cardId: 'p1-h-cancel' }, ctx));
    expect([ids(player(parked, P1).ritualZone), player(parked, P1).hand, player(parked, P1).willPower]).toEqual([['p1-h-cancel'], [], 25]);

    const fullYard = Array.from({ length: 5 }, (_, i) => card(`p1-y-${i}`, 'insect', P1));
    const s = (willPower: number) => game({ p1: { hand: [cancel], yard: fullYard, willPower }, p2: { yard: [card('p2-y-1', 'grow', P2)] } });
    const fired = ok(act(s(25), P1, { t: 'ritualAdd', cardId: 'p1-h-cancel' }, ctx));
    expect([player(fired, P2).yard, ids(player(fired, P2).exile), player(fired, P1).willPower]).toEqual([[], ['p2-y-1'], 22]);
    expectIllegal(act(s(2), P1, { t: 'ritualAdd', cardId: 'p1-h-cancel' }, ctx), /cannot pay for the spell/);
    // Paid with the last WP: no stack to wait for, so its player is at 0 WP at once.
    const broke = ok(act(s(3), P1, { t: 'ritualAdd', cardId: 'p1-h-cancel' }, ctx));
    expect([broke.winner, broke.endReason]).toEqual([P2, 'life']);
  });

  it.each(MODES)('%s: the card that completes a ritual is refused while its spell can\'t be paid for', (_m, ctx) => {
    // Over a card on the stack: with an empty one nobody stands at 0 WP.
    const s = lay(forIgnites({
      p1: { willPower: 0 },
      p2: { limbo: [card('p2-merfolk', 'merfolk', P2)] },
      patch: { stack: [{ id: 'st1', cardInstanceId: 'p2-merfolk', cardDefId: 'merfolk', playerId: P2 }] },
    }), ['p1-land-1', 'p1-land-2', 'p1-h-ignite'], ctx);
    expectIllegal(act(s, P1, { t: 'ritualAdd', cardId: 'p1-merfolk' }, ctx), /cannot pay for the spell/);
  });

  it.each(MODES)("%s: on the opponent's turn only landscapes go in", (_m, ctx) => {
    const s = game({ ...offTurn, p1: { battlefield: [...lands(P1, 2), card('p1-wasp', 'wasp', P1)], hand: [card('p1-h-cancel', 'cancel', P1)] } });
    expect(ids(player(lay(s, ['p1-land-1', 'p1-land-2'], ctx), P1).ritualZone)).toEqual(['p1-land-1', 'p1-land-2']);
    for (const cardId of ['p1-wasp', 'p1-h-cancel']) expectIllegal(act(s, P1, { t: 'ritualAdd', cardId }, ctx), /only for your own turn/);
  });

  it("online: the reducer refuses a landscape while the game waits for the opponent", () => {
    const s = (turn: string) => game({ ...turnOf(turn), p1: { battlefield: [card('c1', 'landscape', P1)] } });
    expectIllegal(viaReducer(s(P2), P1, { t: 'ritualAdd', cardId: 'c1' }), /not your turn/);
    expect(ids(player(ok(viaReducer(s(P1), P1, { t: 'ritualAdd', cardId: 'c1' })), P1).ritualZone)).toEqual(['c1']);
  });

  it.each(MODES)('%s: rejects a card that fits no ritual slot', (_m, ctx) => {
    const s = game({ p1: { battlefield: [card('p1-pondus', 'pondus', P1)], hand: [card('p1-h-ignite', 'ignite', P1)] } });
    expectIllegal(act(s, P1, { t: 'ritualAdd', cardId: 'p1-pondus' }, ctx), /fits no ritual/);
    expectIllegal(act(s, P1, { t: 'ritualAdd', cardId: 'p1-h-ignite' }, ctx), /fits no ritual/);
  });

  it.each(MODES)("%s: rejects a non-spell from your hand and the opponent's cards", (_m, ctx) => {
    const s = game({
      p1: { hand: [card('p1-h-land', 'landscape', P1)] },
      p2: { battlefield: lands(P2, 1), hand: [card('p2-h-cancel', 'cancel', P2)] },
    });
    expectIllegal(act(s, P1, { t: 'ritualAdd', cardId: 'p1-h-land' }, ctx), /only your/);
    expectIllegal(act(s, P1, { t: 'ritualAdd', cardId: 'p2-land-1' }, ctx), /only your/);
    expectIllegal(act(s, P1, { t: 'ritualAdd', cardId: 'p2-h-cancel' }, ctx), /only your/);
  });
});

describe('ritualDraw', () => {
  const deck = [card('p1-d-1', 'grow', P1), card('p1-d-2', 'insect', P1)];
  const two = [card('p1-rz-1', 'landscape', P1), card('p1-rz-2', 'landscape', P1, { exhausted: true })];

  it.each(MODES)('%s: gives up the two landscapes of the zone for a card, on either turn', (_m, ctx) => {
    for (const where of [offTurn, turnOf(P1)]) {
      const next = ok(act(game({ ...where, p1: { ritualZone: two, deck } }), P1, { t: 'ritualDraw' }, ctx));
      const ps = player(next, P1);
      expect([ps.ritualZone, ids(ps.yard), ids(ps.hand)]).toEqual([[], ['p1-rz-1', 'p1-rz-2'], ['p1-d-1']]);
      expect(next.pendingRitualPopup).toMatch(/LANDSCAPE RITUAL/);
    }
  });

  it("online: the reducer refuses it while the game waits for the opponent", () => {
    expectIllegal(viaReducer(game({ ...offTurn, p1: { ritualZone: two, deck } }), P1, { t: 'ritualDraw' }), /not your turn/);
    ok(viaReducer(game({ p1: { ritualZone: two, deck } }), P1, { t: 'ritualDraw' }));
  });

  it.each(MODES)('%s: rejects a zone that holds anything but two landscapes', (_m, ctx) => {
    for (const ritualZone of [[], [two[0]], [...two, card('p1-rz-3', 'ignite', P1)], [card('p1-rz-3', 'cancel', P1)]]) {
      expectIllegal(act(game({ p1: { ritualZone, deck } }), P1, { t: 'ritualDraw' }, ctx), /does not hold two landscapes/);
    }
  });
});

describe('ritualRemove', () => {
  it.each(MODES)('%s: each card goes back where it came from, as it is', (_m, ctx) => {
    const land = card('p1-rz-land', 'landscape', P1, { exhausted: true });
    const wasp = card('p1-rz-wasp', 'wasp', P1, { exhausted: true, counters: 1 });
    const ignite = card('p1-rz-ignite', 'ignite', P1);
    for (const [back, zone] of [[land, 'battlefield'], [wasp, 'battlefield'], [ignite, 'hand']] as const) {
      const next = ok(act(game({ p1: { ritualZone: [back] } }), P1, { t: 'ritualRemove', cardId: back.id }, ctx));
      expect([player(next, P1).ritualZone, player(next, P1)[zone]], back.defId).toEqual([[], [back]]);
    }
  });

  it.each(LOCAL_ONLY)("%s: without priority, on the opponent's turn too", (_m, ctx) => {
    const s = game({ ...offTurn, p1: { ritualZone: [card('p1-rz-land', 'landscape', P1)] } });
    expect(ids(player(ok(act(s, P1, { t: 'ritualRemove', cardId: 'p1-rz-land' }, ctx)), P1).battlefield)).toEqual(['p1-rz-land']);
  });

  it("online: the reducer refuses it while the game waits for the opponent", () => {
    const s = (turn: string) => game({ ...turnOf(turn), p1: { ritualZone: [card('c1', 'landscape', P1)] } });
    expectIllegal(viaReducer(s(P2), P1, { t: 'ritualRemove', cardId: 'c1' }), /not your turn/);
    expect(ids(player(ok(viaReducer(s(P1), P1, { t: 'ritualRemove', cardId: 'c1' })), P1).battlefield)).toEqual(['c1']);
  });

  it.each(MODES)("%s: rejects a card outside your ritual zone, and the opponent's", (_m, ctx) => {
    const s = game({ p1: { battlefield: lands(P1, 1) }, p2: { ritualZone: [card('p2-rz-land', 'landscape', P2)] } });
    expectIllegal(act(s, P1, { t: 'ritualRemove', cardId: 'p1-land-1' }, ctx), /not in your ritual zone/);
    expectIllegal(act(s, P1, { t: 'ritualRemove', cardId: 'p2-rz-land' }, ctx), /not in your ritual zone/);
  });

  // Only a returned landscape that makes ten runs the win check. Any other return is not
  // a "check now" move: here it would decide P2, below 1 WP on an empty stack.
  it.each(MODES)('%s: a return that does not make ten landscapes runs no win check', (_m, ctx) => {
    for (const parked of [card('p1-rz-land', 'landscape', P1, { exhausted: true }), card('p1-rz-merfolk', 'merfolk', P1)]) {
      const s = game({ p1: { battlefield: lands(P1, 8), ritualZone: [parked] }, p2: { willPower: 0 } });
      const next = ok(act(s, P1, { t: 'ritualRemove', cardId: parked.id }, ctx));
      expect([next.winner, player(next, P1).battlefield.length], parked.defId).toEqual([undefined, 9]);
    }
  });

  it.each(MODES)('%s: guard: the tenth landscape back on the battlefield wins at once', (_m, ctx) => {
    const s = game({ p1: { battlefield: lands(P1, 9), ritualZone: [card('p1-rz-land', 'landscape', P1, { exhausted: true })] } });
    const next = ok(act(s, P1, { t: 'ritualRemove', cardId: 'p1-rz-land' }, ctx));
    expect(next.winner).toBe(P1);
  });
});

describe('resolveRitualTarget', () => {
  const board = {
    p1: { battlefield: [card('p1-merfolk', 'merfolk', P1)], deck: [card('p1-d-1', 'grow', P1)] },
    p2: { battlefield: [card('p2-merfolk', 'merfolk', P2), card('p2-pondus', 'pondus', P2), card('p2-land', 'landscape', P2)] },
  };
  const ignite = (owner = P1) => game({ ...offTurn, ...board, patch: { pendingRitualTarget: { ritualName: 'Ignite Surge', uid: owner, igniteBoost: 1 } } });
  const flock = () => game({ ...offTurn, ...board, patch: { pendingRitualTarget: { ritualName: 'Flock Control', uid: P1 } } });

  it.each(MODES)('%s: a ritual Ignite deals 3 to the opponent or to a being of either player, for its 1 WP', (_m, ctx) => {
    const face = ok(act(ignite(), P1, { t: 'resolveRitualTarget', target: 'opponent' }, ctx));
    expect([player(face, P1).willPower, player(face, P2).willPower]).toEqual([24, 22]);
    expect(face.pendingRitualTarget).toBeUndefined();
    const theirs = ok(act(ignite(), P1, { t: 'resolveRitualTarget', target: 'p2-pondus' }, ctx));
    expect(ids(player(theirs, P2).yard)).toEqual(['p2-pondus']);
    const mine = ok(act(ignite(), P1, { t: 'resolveRitualTarget', target: 'p1-merfolk' }, ctx));
    expect(ids(player(mine, P1).yard)).toEqual(['p1-merfolk']);
  });

  it.each(MODES)('%s: whoever has no WP left for the ritual\'s Ignite can\'t aim it, only drop it', (_m, ctx) => {
    const s = game({ p1: { willPower: 0 }, patch: { pendingRitualTarget: { ritualName: 'Ignite Surge', uid: P1, igniteBoost: 1 } } });
    expectIllegal(act(s, P1, { t: 'resolveRitualTarget', target: 'opponent' }, ctx), /cannot pay for the spell/);
    ok(act(s, P1, { t: 'cancelRitualTarget' }, ctx));
  });

  it("online: a ritual Ignite hits the opponent or one of their beings on your own turn; the reducer refuses it on the opponent's", () => {
    const held = (turn: string) => game({
      ...turnOf(turn),
      p2: { battlefield: [card('c1', 'pondus', P2)] },
      patch: { pendingRitualTarget: { ritualName: 'Ignite Surge', uid: P1, igniteBoost: 1 } },
    });
    expectIllegal(viaReducer(held(P2), P1, { t: 'resolveRitualTarget', target: 'opponent' }), /not your turn/);
    const face = ok(viaReducer(held(P1), P1, { t: 'resolveRitualTarget', target: 'opponent' }));
    expect(player(face, P2).willPower).toBe(22);
    expect(face.pendingRitualTarget).toBeUndefined();
    const being = ok(viaReducer(held(P1), P1, { t: 'resolveRitualTarget', target: 'c1' }));
    expect(ids(player(being, P2).yard)).toEqual(['c1']);
  });

  it.each(MODES)('%s: rejects a ritual Ignite at a landscape or yourself', (_m, ctx) => {
    for (const target of ['p2-land', P1]) {
      expectIllegal(act(ignite(), P1, { t: 'resolveRitualTarget', target }, ctx), /target the opponent or a being/);
    }
  });

  it.each(LOCAL_ONLY)("%s: Flock Control takes an opponent's being and draws a card", (_m, ctx) => {
    const next = ok(act(flock(), P1, { t: 'resolveRitualTarget', target: 'p2-merfolk' }, ctx));
    expect(player(next, P1).battlefield.find(c => c.id === 'p2-merfolk')?.owner).toBe(P1);
    expect(ids(player(next, P2).battlefield)).toEqual(['p2-pondus', 'p2-land']);
    expect(ids(player(next, P1).hand)).toEqual(['p1-d-1']);
  });

  it("online: Flock Control takes an opponent's being on your own turn; the reducer refuses it on the opponent's", () => {
    const held = (turn: string) => game({
      ...turnOf(turn),
      p1: { deck: [card('c1', 'grow', P1)] },
      p2: { battlefield: [card('c2', 'merfolk', P2), card('c3', 'pondus', P2)] },
      patch: { pendingRitualTarget: { ritualName: 'Flock Control', uid: P1 } },
    });
    expectIllegal(viaReducer(held(P2), P1, { t: 'resolveRitualTarget', target: 'c2' }), /not your turn/);
    const next = ok(viaReducer(held(P1), P1, { t: 'resolveRitualTarget', target: 'c2' }));
    expect(player(next, P1).battlefield.find(c => c.id === 'c2')?.owner).toBe(P1);
    expect(ids(player(next, P2).battlefield)).toEqual(['c3']);
    expect(ids(player(next, P1).hand)).toEqual(['c1']);
  });

  it.each(MODES)('%s: rejects Flock Control at a landscape or at the opponent', (_m, ctx) => {
    for (const target of ['p2-land', 'opponent']) {
      expectIllegal(act(flock(), P1, { t: 'resolveRitualTarget', target }, ctx), /beings/);
    }
  });

  it.each(MODES)("%s: rejects with nothing pending, and the opponent's ritual", (_m, ctx) => {
    expectIllegal(act(game(board), P1, { t: 'resolveRitualTarget', target: 'opponent' }, ctx), /no ritual target/);
    expectIllegal(act(ignite(P2), P1, { t: 'resolveRitualTarget', target: 'opponent' }, ctx), /not yours/);
  });
});

describe('cancelRitualTarget', () => {
  const pending = (owner = P1) => game({
    ...offTurn,
    p1: { yard: [card('p1-y-wasp', 'wasp', P1)] },
    patch: { pendingRitualTarget: { ritualName: 'Flock Control', uid: owner } },
  });

  it.each(LOCAL_ONLY)('%s: the owner drops the pending target, any time; the cards stay in the yard', (_m, ctx) => {
    const s = pending();
    const next = ok(act(s, P1, { t: 'cancelRitualTarget' }, ctx));
    expect(next.pendingRitualTarget).toBeUndefined();
    expect(ids(player(next, P1).yard)).toEqual(['p1-y-wasp']);
    expect(next.log).toEqual(s.log);
  });

  it("online: the owner drops the pending target on their own turn; the reducer refuses it on the opponent's", () => {
    const held = (turn: string) => game({
      ...turnOf(turn),
      p1: { yard: [card('p1-y-wasp', 'wasp', P1)] },
      patch: { pendingRitualTarget: { ritualName: 'Flock Control', uid: P1 } },
    });
    expectIllegal(viaReducer(held(P2), P1, { t: 'cancelRitualTarget' }), /not your turn/);
    const s = held(P1);
    const next = ok(viaReducer(s, P1, { t: 'cancelRitualTarget' }));
    expect(next.pendingRitualTarget).toBeUndefined();
    expect(ids(player(next, P1).yard)).toEqual(['p1-y-wasp']);
    expect(next.log).toEqual(s.log);
  });

  it.each(MODES)("%s: rejects the opponent's ritual, and nothing pending", (_m, ctx) => {
    expectIllegal(act(pending(P2), P1, { t: 'cancelRitualTarget' }, ctx), /not yours/);
    expectIllegal(act(game(), P1, { t: 'cancelRitualTarget' }, ctx), /no ritual target/);
  });
});
