import { describe, expect, it } from 'vitest';
import {
  LOCAL, LOCAL_ONLY, MODES, ONLINE, P1, P2, STRANGER,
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

  it.each(LOCAL_ONLY)('%s: the second landscape completes Landscape Draw', (_m, ctx) => {
    const s = game({
      ...offTurn,
      p1: { battlefield: lands(P1, 1), ritualZone: [card('p1-rz-land', 'landscape', P1)], deck: [card('p1-d-1', 'grow', P1)] },
    });
    const next = ok(act(s, P1, { t: 'ritualAdd', cardId: 'p1-land-1' }, ctx));
    expect(player(next, P1).ritualZone).toEqual([]);
    expect(ids(player(next, P1).yard)).toEqual(['p1-rz-land', 'p1-land-1']);
    expect(ids(player(next, P1).hand)).toEqual(['p1-d-1']);
    expect(next.pendingRitualPopup).toMatch(/LANDSCAPE RITUAL/);
  });

  it("online: a landscape completes Landscape Draw on your own turn; on the opponent's turn the reducer refuses it", () => {
    const s = (turn: string) => game({
      ...turnOf(turn),
      p1: { battlefield: [card('c1', 'landscape', P1)], ritualZone: [card('c2', 'landscape', P1)], deck: [card('c3', 'grow', P1)] },
    });
    expectIllegal(viaReducer(s(P2), P1, { t: 'ritualAdd', cardId: 'c1' }), /not your turn/);
    const next = ok(viaReducer(s(P1), P1, { t: 'ritualAdd', cardId: 'c1' }));
    expect(player(next, P1).ritualZone).toEqual([]);
    expect(ids(player(next, P1).yard)).toEqual(['c2', 'c1']);
    expect(ids(player(next, P1).hand)).toEqual(['c3']);
    expect(next.pendingRitualPopup).toMatch(/LANDSCAPE RITUAL/);
  });

  it.each(MODES)('%s: two flyers complete Flock Control and leave a target pending', (_m, ctx) => {
    const s = game({ p1: { battlefield: [card('p1-wasp-2', 'wasp', P1)], ritualZone: [card('p1-wasp-1', 'wasp', P1)] } });
    const next = ok(act(s, P1, { t: 'ritualAdd', cardId: 'p1-wasp-2' }, ctx));
    expect(next.pendingRitualTarget).toEqual({ ritualName: 'Flock Control', uid: P1 });
  });

  it.each(LOCAL_ONLY)('%s: a spell from your hand; Cancel with five cards in your yard fires Void Cancel', (_m, ctx) => {
    const cancel = card('p1-h-cancel', 'cancel', P1);
    const parked = ok(act(game({ ...offTurn, p1: { hand: [cancel] } }), P1, { t: 'ritualAdd', cardId: 'p1-h-cancel' }, ctx));
    expect(ids(player(parked, P1).ritualZone)).toEqual(['p1-h-cancel']);
    expect(player(parked, P1).hand).toEqual([]);

    const fullYard = Array.from({ length: 5 }, (_, i) => card(`p1-y-${i}`, 'insect', P1));
    const s = game({ p1: { hand: [cancel], yard: fullYard }, p2: { yard: [card('p2-y-1', 'grow', P2)] } });
    const fired = ok(act(s, P1, { t: 'ritualAdd', cardId: 'p1-h-cancel' }, ctx));
    expect(player(fired, P2).yard).toEqual([]);
    expect(ids(player(fired, P2).exile)).toEqual(['p2-y-1']);
  });

  it("online: a spell from your hand on your own turn only; Cancel with five cards in your yard fires Void Cancel", () => {
    const cancel = card('c1', 'cancel', P1);
    expectIllegal(viaReducer(game({ ...offTurn, p1: { hand: [cancel] } }), P1, { t: 'ritualAdd', cardId: 'c1' }), /not your turn/);
    const parked = ok(viaReducer(game({ ...turnOf(P1), p1: { hand: [cancel] } }), P1, { t: 'ritualAdd', cardId: 'c1' }));
    expect(ids(player(parked, P1).ritualZone)).toEqual(['c1']);
    expect(player(parked, P1).hand).toEqual([]);

    const fullYard = Array.from({ length: 5 }, (_, i) => card(`c${10 + i}`, 'insect', P1));
    const s = game({ p1: { hand: [cancel], yard: fullYard }, p2: { yard: [card('c20', 'grow', P2)] } });
    const fired = ok(viaReducer(s, P1, { t: 'ritualAdd', cardId: 'c1' }));
    expect(player(fired, P2).yard).toEqual([]);
    expect(ids(player(fired, P2).exile)).toEqual(['c20']);
  });

  it.each(MODES)('%s: rejects a card that fits no ritual slot', (_m, ctx) => {
    const s = game({ p1: { battlefield: [card('p1-pondus', 'pondus', P1)], hand: [card('p1-h-ignite', 'ignite', P1)] } });
    expectIllegal(act(s, P1, { t: 'ritualAdd', cardId: 'p1-pondus' }, ctx), /fits no ritual/);
    expectIllegal(act(s, P1, { t: 'ritualAdd', cardId: 'p1-h-ignite' }, ctx), /fits no ritual/);
  });

  it.each(MODES)("%s: rejects a non-spell from your hand, the opponent's cards, a stranger", (_m, ctx) => {
    const s = game({
      p1: { hand: [card('p1-h-land', 'landscape', P1)] },
      p2: { battlefield: lands(P2, 1), hand: [card('p2-h-cancel', 'cancel', P2)] },
    });
    expectIllegal(act(s, P1, { t: 'ritualAdd', cardId: 'p1-h-land' }, ctx), /only your/);
    expectIllegal(act(s, P1, { t: 'ritualAdd', cardId: 'p2-land-1' }, ctx), /only your/);
    expectIllegal(act(s, P1, { t: 'ritualAdd', cardId: 'p2-h-cancel' }, ctx), /only your/);
    expectIllegal(act(s, STRANGER, { t: 'ritualAdd', cardId: 'p2-land-1' }, ctx), /not a player/);
  });
});

describe('ritualRemove', () => {
  it.each(LOCAL_ONLY)('%s: returns a card to the battlefield untapped, without priority', (_m, ctx) => {
    const s = game({ ...offTurn, p1: { ritualZone: [card('p1-rz-land', 'landscape', P1, { exhausted: true })] } });
    const next = ok(act(s, P1, { t: 'ritualRemove', cardId: 'p1-rz-land' }, ctx));
    expect(player(next, P1).ritualZone).toEqual([]);
    expect(player(next, P1).battlefield).toEqual([card('p1-rz-land', 'landscape', P1)]);
  });

  it("online: returns a card untapped on your own turn; on the opponent's turn the reducer refuses it", () => {
    const s = (turn: string) => game({ ...turnOf(turn), p1: { ritualZone: [card('c1', 'landscape', P1, { exhausted: true })] } });
    expectIllegal(viaReducer(s(P2), P1, { t: 'ritualRemove', cardId: 'c1' }), /not your turn/);
    const next = ok(viaReducer(s(P1), P1, { t: 'ritualRemove', cardId: 'c1' }));
    expect(player(next, P1).ritualZone).toEqual([]);
    expect(player(next, P1).battlefield).toEqual([card('c1', 'landscape', P1)]);
  });

  it.each(MODES)("%s: rejects a card outside your ritual zone, the opponent's, and a stranger", (_m, ctx) => {
    const s = game({ p1: { battlefield: lands(P1, 1) }, p2: { ritualZone: [card('p2-rz-land', 'landscape', P2)] } });
    expectIllegal(act(s, P1, { t: 'ritualRemove', cardId: 'p1-land-1' }, ctx), /not in your ritual zone/);
    expectIllegal(act(s, P1, { t: 'ritualRemove', cardId: 'p2-rz-land' }, ctx), /not in your ritual zone/);
    expectIllegal(act(s, STRANGER, { t: 'ritualRemove', cardId: 'p2-rz-land' }, ctx), /not a player/);
  });

  // Rule C4 narrowed (zero-WP plan E9): only a returned landscape that makes ten runs the
  // win check. Any other return is not a "check now" move: here it would decide P2, below
  // 1 WP on an empty stack.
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

  it.each(LOCAL_ONLY)('%s: a ritual Ignite hits the opponent or one of their beings, any time', (_m, ctx) => {
    const face = ok(act(ignite(), P1, { t: 'resolveRitualTarget', target: 'opponent' }, ctx));
    expect(player(face, P2).willPower).toBe(22);
    expect(face.pendingRitualTarget).toBeUndefined();
    const being = ok(act(ignite(), P1, { t: 'resolveRitualTarget', target: 'p2-pondus' }, ctx));
    expect(ids(player(being, P2).yard)).toEqual(['p2-pondus']);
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

  it('a ritual Ignite at your own being: legal locally, rejected online', () => {
    const own = ok(act(ignite(), P1, { t: 'resolveRitualTarget', target: 'p1-merfolk' }, LOCAL));
    expect(ids(player(own, P1).yard)).toEqual(['p1-merfolk']);
    expectIllegal(act(ignite(), P1, { t: 'resolveRitualTarget', target: 'p1-merfolk' }, ONLINE));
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

  it("Flock Control at a landscape or at the opponent: legal locally (engine), rejected online", () => {
    const land = ok(act(flock(), P1, { t: 'resolveRitualTarget', target: 'p2-land' }, LOCAL));
    expect(player(land, P1).battlefield.some(c => c.id === 'p2-land')).toBe(true);
    expectIllegal(act(flock(), P1, { t: 'resolveRitualTarget', target: 'p2-land' }, ONLINE), /beings/);
    const nothing = ok(act(flock(), P1, { t: 'resolveRitualTarget', target: 'opponent' }, LOCAL));
    expect(nothing.pendingRitualTarget).toBeUndefined();
    expectIllegal(act(flock(), P1, { t: 'resolveRitualTarget', target: 'opponent' }, ONLINE), /beings/);
  });

  it.each(MODES)("%s: rejects with nothing pending, the opponent's ritual, and a stranger", (_m, ctx) => {
    expectIllegal(act(game(board), P1, { t: 'resolveRitualTarget', target: 'opponent' }, ctx), /no ritual target/);
    expectIllegal(act(ignite(P2), P1, { t: 'resolveRitualTarget', target: 'opponent' }, ctx), /not yours/);
    expectIllegal(act(ignite(), STRANGER, { t: 'resolveRitualTarget', target: 'opponent' }, ctx), /not a player/);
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

  it.each(MODES)("%s: rejects the opponent's ritual, nothing pending, and a stranger", (_m, ctx) => {
    expectIllegal(act(pending(P2), P1, { t: 'cancelRitualTarget' }, ctx), /not yours/);
    expectIllegal(act(game(), P1, { t: 'cancelRitualTarget' }, ctx), /no ritual target/);
    expectIllegal(act(pending(), STRANGER, { t: 'cancelRitualTarget' }, ctx), /not a player/);
  });
});
