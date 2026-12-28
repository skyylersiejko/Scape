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
/** The ritual that the cards of the zone make up happens. */
const FORM = { t: 'ritualForm' } as const;
/** Each of these players passes, one after the other. */
const passes = (s: GameState, uids: string[], ctx: ApplyCtx): GameState =>
  uids.reduce((x, uid) => ok(act(x, uid, { t: 'passPriority' }, ctx)), s);

describe('ritualAdd', () => {
  it.each(LOCAL_ONLY)('%s: a landscape from your battlefield, without priority on the opponent\'s turn', (_m, ctx) => {
    const s = game({ ...offTurn, p1: { battlefield: lands(P1, 2) } });
    const next = ok(act(s, P1, { t: 'ritualAdd', cardId: 'p1-land-1' }, ctx));
    expect(ids(player(next, P1).ritualZone)).toEqual(['p1-land-1']);
    expect(ids(player(next, P1).battlefield)).toEqual(['p1-land-2']);
  });

  it.each(MODES)('%s: two landscapes wait: they can be given up for a card, or begin a longer ritual', (_m, ctx) => {
    const s = game({ p1: { battlefield: lands(P1, 1), ritualZone: [card('p1-rz-land', 'landscape')], deck: [card('p1-d-1', 'grow')] } });
    const next = ok(act(s, P1, { t: 'ritualAdd', cardId: 'p1-land-1' }, ctx));
    expect(ids(player(next, P1).ritualZone)).toEqual(['p1-rz-land', 'p1-land-1']);
    expect([player(next, P1).hand, player(next, P1).yard, next.pendingRitualPopup]).toEqual([[], [], undefined]);
  });

  it.each(MODES)('%s: two flyers make up Flock Control when the opponent has a being: formed, it leaves a target pending', (_m, ctx) => {
    const lay = (theirs: string) => ok(act(game({
      p1: { battlefield: [card('p1-wasp', 'wasp')], ritualZone: [card('p1-flyer', 'flyer_token')] },
      p2: { battlefield: [card('p2-1', theirs)] },
    }), P1, { t: 'ritualAdd', cardId: 'p1-wasp' }, ctx));
    const flock = lay('insect');
    expect([flock.pendingRitualTarget, ids(player(flock, P1).ritualZone)]).toEqual([undefined, ['p1-flyer', 'p1-wasp']]);
    expect(ok(act(flock, P1, FORM, ctx)).pendingRitualTarget).toEqual({ ritualName: 'Flock Control', uid: P1 });
    // With nobody to take, the two only lie there.
    const waiting = lay('landscape');
    expect([waiting.pendingRitualTarget, ids(player(waiting, P1).ritualZone)]).toEqual([undefined, ['p1-flyer', 'p1-wasp']]);
    expectIllegal(act(waiting, P1, FORM, ctx), /make up no ritual yet/);
  });

  it.each(MODES)('%s: a card of the ritual zone is in play as before: it can be hit, and goes on attacking', (_m, ctx) => {
    const s = game({
      phase: 'combat', combatStep: 'attacked',
      p1: { hand: [card('p1-ignite', 'ignite')], battlefield: [card('p1-merfolk', 'merfolk')], attackers: ['p1-merfolk'] },
      p2: { ritualZone: [card('p2-insect', 'insect')] },
    });
    const hidden = ok(act(s, P1, { t: 'ritualAdd', cardId: 'p1-merfolk' }, ctx));
    const hit = passes(ok(act(hidden, P1, { t: 'playCard', cardId: 'p1-ignite', target: 'p2-insect' }, ctx)), [P1, P2], ctx);
    expect([ids(player(hit, P2).ritualZone), ids(player(hit, P2).yard)]).toEqual([[], ['p2-insect']]);
    // Nobody can block it, so its player is asked how its damage counts, and it is dealt once both have passed.
    const chosen = ok(act(passes(hit, [P1, P2], ctx), P1, { t: 'chooseDamageMode', mode: 'additive' }, ctx));
    const struck = passes(chosen, [P1, P2], ctx);
    expect([struck.combatStep, player(struck, P2).willPower, player(struck, P1).ritualZone[0].exhausted]).toEqual(['after', 23, true]);
  });

  /** P1's board and hand for both rituals with an Ignite. */
  const forIgnites = (patch: Parameters<typeof game>[0] = {}) => game({
    ...patch,
    p1: {
      battlefield: [...lands(P1, 2), card('p1-insect-1', 'insect'), card('p1-insect-2', 'insect'), card('p1-merfolk', 'merfolk')],
      hand: [card('p1-h-ignite', 'ignite')],
      ...patch.p1,
    },
  });
  const lay = (s: GameState, cardIds: string[], ctx: ApplyCtx) =>
    cardIds.reduce((x, cardId) => ok(act(x, P1, { t: 'ritualAdd', cardId }, ctx)), s);
  const form = (s: GameState, ctx: ApplyCtx) => ok(act(s, P1, FORM, ctx));

  it.each(MODES)('%s: two landscapes, an Ignite and a Merfolk wait for Form: formed, an Ignite with 1 more damage asks for its target', (_m, ctx) => {
    const laid = lay(forIgnites(), ['p1-land-1', 'p1-land-2', 'p1-h-ignite', 'p1-merfolk'], ctx);
    expect([laid.pendingRitualTarget, laid.pendingRitualPopup, ids(player(laid, P1).ritualZone)])
      .toEqual([undefined, undefined, ['p1-land-1', 'p1-land-2', 'p1-h-ignite', 'p1-merfolk']]);
    const next = form(laid, ctx);
    expect(next.pendingRitualTarget).toEqual({ ritualName: 'Ignite Surge', uid: P1, igniteBoost: 1 });
    expect([player(next, P1).ritualZone, player(next, P1).willPower]).toEqual([[], 25]); // it is paid for when it is aimed
    expect(ids(player(next, P1).yard)).toEqual(['p1-land-1', 'p1-land-2', 'p1-h-ignite', 'p1-merfolk']);
  });

  it.each(MODES)('%s: two landscapes, two Insects and an Ignite do the same', (_m, ctx) => {
    const next = form(lay(forIgnites(), ['p1-land-1', 'p1-land-2', 'p1-insect-1', 'p1-insect-2', 'p1-h-ignite'], ctx), ctx);
    expect(next.pendingRitualTarget).toEqual({ ritualName: 'Primal Ignite', uid: P1, igniteBoost: 1 });
  });

  it.each(MODES)('%s: the order counts: the Merfolk comes last', (_m, ctx) => {
    const s = lay(forIgnites(), ['p1-land-1', 'p1-land-2'], ctx);
    expectIllegal(act(s, P1, { t: 'ritualAdd', cardId: 'p1-merfolk' }, ctx), /fits no ritual/);
  });

  it.each(MODES)('%s: a Cancel with five cards in your yard exiles the opponent\'s, and costs its 3 WP', (_m, ctx) => {
    const cancel = card('p1-h-cancel', 'cancel');
    const parked = ok(act(game({ p1: { hand: [cancel] } }), P1, { t: 'ritualAdd', cardId: 'p1-h-cancel' }, ctx));
    expect([ids(player(parked, P1).ritualZone), player(parked, P1).hand, player(parked, P1).willPower]).toEqual([['p1-h-cancel'], [], 25]);
    expectIllegal(act(parked, P1, FORM, ctx), /make up no ritual yet/);

    const fullYard = Array.from({ length: 5 }, (_, i) => card(`p1-y-${i}`, 'insect'));
    const s = (willPower: number) => game({ p1: { hand: [cancel], yard: fullYard, willPower }, p2: { yard: [card('p2-y-1', 'grow')] } });
    const fired = form(ok(act(s(25), P1, { t: 'ritualAdd', cardId: 'p1-h-cancel' }, ctx)), ctx);
    expect([player(fired, P2).yard, ids(player(fired, P2).exile), player(fired, P1).willPower]).toEqual([[], ['p2-y-1'], 22]);
    expectIllegal(act(s(2), P1, { t: 'ritualAdd', cardId: 'p1-h-cancel' }, ctx), /cannot pay for the spell/);
    // Paid with the last WP: no stack to wait for, so its player is at 0 WP at once.
    const broke = form(ok(act(s(3), P1, { t: 'ritualAdd', cardId: 'p1-h-cancel' }, ctx)), ctx);
    expect([broke.winner, broke.endReason]).toEqual([P2, 'life']);
  });

  it.each(MODES)('%s: the card that completes a ritual is refused while its spell can\'t be paid for', (_m, ctx) => {
    // Over a card on the stack: with an empty one nobody stands at 0 WP.
    const s = lay(forIgnites({
      p1: { willPower: 0 },
      p2: { limbo: [card('p2-merfolk', 'merfolk')] },
      patch: { stack: [{ id: 'st1', cardInstanceId: 'p2-merfolk', cardDefId: 'merfolk', playerId: P2, paid: 0 }] },
    }), ['p1-land-1', 'p1-land-2', 'p1-h-ignite'], ctx);
    expectIllegal(act(s, P1, { t: 'ritualAdd', cardId: 'p1-merfolk' }, ctx), /cannot pay for the spell/);
  });

  it.each(MODES)("%s: on the opponent's turn two permanents of one name go in, and nothing else", (_m, ctx) => {
    const s = game({
      ...offTurn,
      p1: { battlefield: [...lands(P1, 2), card('p1-wasp-1', 'wasp'), card('p1-wasp-2', 'wasp'), card('p1-pondus', 'pondus')], hand: [card('p1-h-cancel', 'cancel')] },
      p2: { battlefield: [card('p2-insect', 'insect')] },
    });
    for (const two of [['p1-land-1', 'p1-land-2'], ['p1-wasp-1', 'p1-wasp-2']]) {
      const next = lay(s, two, ctx);
      expect([ids(player(next, P1).ritualZone), next.pendingRitualTarget], two[0]).toEqual([two, undefined]);
    }
    const one = lay(s, ['p1-wasp-1'], ctx);
    for (const [from, cardId] of [[s, 'p1-h-cancel'], [one, 'p1-pondus']] as const) {
      expectIllegal(act(from, P1, { t: 'ritualAdd', cardId }, ctx), /only two permanents of one name/);
    }
  });

  it("online: the reducer refuses a landscape while the game waits for the opponent", () => {
    const s = (turn: string) => game({ ...turnOf(turn), p1: { battlefield: [card('c1', 'landscape')] } });
    expectIllegal(viaReducer(s(P2), P1, { t: 'ritualAdd', cardId: 'c1' }), /not your turn/);
    expect(ids(player(ok(viaReducer(s(P1), P1, { t: 'ritualAdd', cardId: 'c1' })), P1).ritualZone)).toEqual(['c1']);
  });

  it.each(MODES)('%s: rejects a card that fits no place of a ritual', (_m, ctx) => {
    const s = game({ p1: { battlefield: [card('p1-merfolk', 'merfolk'), card('p1-insect', 'insect')], hand: [card('p1-h-ignite', 'ignite')] } });
    expectIllegal(act(s, P1, { t: 'ritualAdd', cardId: 'p1-h-ignite' }, ctx), /fits no ritual/);
    expectIllegal(act(lay(s, ['p1-merfolk'], ctx), P1, { t: 'ritualAdd', cardId: 'p1-insect' }, ctx), /fits no ritual/);
  });

  it.each(MODES)("%s: rejects a non-spell from your hand and the opponent's cards", (_m, ctx) => {
    const s = game({
      p1: { hand: [card('p1-h-land', 'landscape')] },
      p2: { battlefield: lands(P2, 1), hand: [card('p2-h-cancel', 'cancel')] },
    });
    expectIllegal(act(s, P1, { t: 'ritualAdd', cardId: 'p1-h-land' }, ctx), /only your/);
    expectIllegal(act(s, P1, { t: 'ritualAdd', cardId: 'p2-land-1' }, ctx), /only your/);
    expectIllegal(act(s, P1, { t: 'ritualAdd', cardId: 'p2-h-cancel' }, ctx), /only your/);
  });
});

describe('ritualForm', () => {
  /** P1's ritual zone holds Ignite Surge: two landscapes, an Ignite and a Merfolk. */
  const surge = (patch: Parameters<typeof game>[0] = {}) => game({
    ...patch,
    p1: { ritualZone: [...lands(P1, 2), card('p1-rz-ignite', 'ignite'), card('p1-rz-merfolk', 'merfolk')], ...patch.p1 },
  });

  it.each(MODES)("%s: a ritual that isn't formed waits in the zone, and is formed in a later turn of its player's", (_m, ctx) => {
    expectIllegal(act(surge(offTurn), P1, FORM, ctx), /make up no ritual yet/);
    const next = ok(act(surge(turnOf(P1)), P1, FORM, ctx));
    expect([next.pendingRitualTarget, player(next, P1).ritualZone]).toEqual([{ ritualName: 'Ignite Surge', uid: P1, igniteBoost: 1 }, []]);
    expect(next.pendingRitualPopup).toMatch(/IGNITE SURGE/);
  });

  it.each(MODES)('%s: rejects a zone that makes up no ritual, two of one name, and an empty one', (_m, ctx) => {
    for (const ritualZone of [[], lands(P1, 2), [...lands(P1, 2), card('p1-rz-ignite', 'ignite')], [card('p1-rz-wasp', 'wasp'), card('p1-rz-pondus', 'pondus')]]) {
      expectIllegal(act(game({ p1: { ritualZone } }), P1, FORM, ctx), /make up no ritual yet/);
    }
  });

  it.each(MODES)('%s: rejects it while another ritual waits for its target', (_m, ctx) => {
    const s = surge({ patch: { pendingRitualTarget: { ritualName: 'Flock Control', uid: P1 } } });
    expectIllegal(act(s, P1, FORM, ctx), /waiting for its target/);
  });

  it.each(MODES)("%s: rejects it while its spells can't be paid for", (_m, ctx) => {
    expectIllegal(act(surge({ p1: { willPower: 0 } }), P1, FORM, ctx), /cannot pay for the spell/);
    const cancel = game({ p1: { willPower: 2, ritualZone: [card('p1-rz-cancel', 'cancel')], yard: Array.from({ length: 5 }, (_, i) => card(`p1-y-${i}`, 'insect')) } });
    expectIllegal(act(cancel, P1, FORM, ctx), /cannot pay for the spell/);
  });

  it("online: the reducer refuses it while the game waits for the opponent", () => {
    const answering = surge({
      turn: P1, priority: P2,
      p2: { limbo: [card('p2-merfolk', 'merfolk')] },
      patch: { stack: [{ id: 'st1', cardInstanceId: 'p2-merfolk', cardDefId: 'merfolk', playerId: P2, paid: 0 }] },
    });
    expectIllegal(viaReducer(answering, P1, FORM), /not your turn/);
    expect(ok(viaReducer(surge(turnOf(P1)), P1, FORM)).pendingRitualTarget?.ritualName).toBe('Ignite Surge');
  });
});

describe('ritualDraw', () => {
  const deck = [card('p1-d-1', 'grow'), card('p1-d-2', 'insect')];
  const two = [card('p1-rz-1', 'landscape'), card('p1-rz-2', 'landscape', { exhausted: true })];

  it.each(MODES)('%s: gives up the two cards of one name in the zone for a card, on either turn', (_m, ctx) => {
    for (const where of [offTurn, turnOf(P1)]) {
      for (const defId of ['landscape', 'wasp', 'evolved_4']) {
        const ritualZone = two.map(c => ({ ...c, defId }));
        const next = ok(act(game({ ...where, p1: { ritualZone, deck } }), P1, { t: 'ritualDraw' }, ctx));
        const ps = player(next, P1);
        expect([ps.ritualZone, ids(ps.yard), ids(ps.hand)], defId).toEqual([[], ['p1-rz-1', 'p1-rz-2'], ['p1-d-1']]);
        expect(next.pendingRitualPopup).toMatch(/TWO FOR A CARD/);
      }
    }
  });

  it("online: the reducer refuses it while the game waits for the opponent", () => {
    expectIllegal(viaReducer(game({ ...offTurn, p1: { ritualZone: two, deck } }), P1, { t: 'ritualDraw' }), /not your turn/);
    ok(viaReducer(game({ p1: { ritualZone: two, deck } }), P1, { t: 'ritualDraw' }));
  });

  it.each(MODES)('%s: rejects a zone that holds anything but two of one name', (_m, ctx) => {
    for (const ritualZone of [[], [two[0]], [...two, card('p1-rz-3', 'ignite')], [card('p1-rz-3', 'cancel')], [card('p1-rz-4', 'wasp'), card('p1-rz-5', 'pondus')]]) {
      expectIllegal(act(game({ p1: { ritualZone, deck } }), P1, { t: 'ritualDraw' }, ctx), /does not hold two cards of one name/);
    }
  });
});

describe('ritualRemove', () => {
  it.each(MODES)('%s: each card goes back where it came from, as it is', (_m, ctx) => {
    const land = card('p1-rz-land', 'landscape', { exhausted: true });
    const wasp = card('p1-rz-wasp', 'wasp', { exhausted: true, counters: 1 });
    const ignite = card('p1-rz-ignite', 'ignite');
    for (const [back, zone] of [[land, 'battlefield'], [wasp, 'battlefield'], [ignite, 'hand']] as const) {
      const next = ok(act(game({ p1: { ritualZone: [back] } }), P1, { t: 'ritualRemove', cardId: back.id }, ctx));
      expect([player(next, P1).ritualZone, player(next, P1)[zone]], back.defId).toEqual([[], [back]]);
    }
  });

  it.each(LOCAL_ONLY)("%s: without priority, on the opponent's turn too", (_m, ctx) => {
    const s = game({ ...offTurn, p1: { ritualZone: [card('p1-rz-land', 'landscape')] } });
    expect(ids(player(ok(act(s, P1, { t: 'ritualRemove', cardId: 'p1-rz-land' }, ctx)), P1).battlefield)).toEqual(['p1-rz-land']);
  });

  it("online: the reducer refuses it while the game waits for the opponent", () => {
    const s = (turn: string) => game({ ...turnOf(turn), p1: { ritualZone: [card('c1', 'landscape')] } });
    expectIllegal(viaReducer(s(P2), P1, { t: 'ritualRemove', cardId: 'c1' }), /not your turn/);
    expect(ids(player(ok(viaReducer(s(P1), P1, { t: 'ritualRemove', cardId: 'c1' })), P1).battlefield)).toEqual(['c1']);
  });

  it.each(MODES)("%s: rejects a card outside your ritual zone, and the opponent's", (_m, ctx) => {
    const s = game({ p1: { battlefield: lands(P1, 1) }, p2: { ritualZone: [card('p2-rz-land', 'landscape')] } });
    expectIllegal(act(s, P1, { t: 'ritualRemove', cardId: 'p1-land-1' }, ctx), /not in your ritual zone/);
    expectIllegal(act(s, P1, { t: 'ritualRemove', cardId: 'p2-rz-land' }, ctx), /not in your ritual zone/);
  });

  // It was in play all the time, so it completes nothing. A win check here would decide P2, below 1 WP on an empty stack.
  it.each(MODES)('%s: a card that comes back runs no win check', (_m, ctx) => {
    for (const parked of [card('p1-rz-land', 'landscape', { exhausted: true }), card('p1-rz-merfolk', 'merfolk')]) {
      const s = game({ p1: { battlefield: lands(P1, 8), ritualZone: [parked] }, p2: { willPower: 0 } });
      const next = ok(act(s, P1, { t: 'ritualRemove', cardId: parked.id }, ctx));
      expect([next.winner, player(next, P1).battlefield.length], parked.defId).toEqual([undefined, 9]);
    }
  });
});

describe('resolveRitualTarget', () => {
  const board = {
    p1: { battlefield: [card('p1-merfolk', 'merfolk')], deck: [card('p1-d-1', 'grow')] },
    p2: { battlefield: [card('p2-merfolk', 'merfolk'), card('p2-pondus', 'pondus'), card('p2-land', 'landscape')] },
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
      p2: { battlefield: [card('c1', 'pondus')] },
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
    expect(ids(player(next, P1).battlefield)).toEqual(['p1-merfolk', 'p2-merfolk']);
    expect(ids(player(next, P2).battlefield)).toEqual(['p2-pondus', 'p2-land']);
    expect(ids(player(next, P1).hand)).toEqual(['p1-d-1']);
  });

  it("online: Flock Control takes an opponent's being on your own turn; the reducer refuses it on the opponent's", () => {
    const held = (turn: string) => game({
      ...turnOf(turn),
      p1: { deck: [card('c1', 'grow')] },
      p2: { battlefield: [card('c2', 'merfolk'), card('c3', 'pondus')] },
      patch: { pendingRitualTarget: { ritualName: 'Flock Control', uid: P1 } },
    });
    expectIllegal(viaReducer(held(P2), P1, { t: 'resolveRitualTarget', target: 'c2' }), /not your turn/);
    const next = ok(viaReducer(held(P1), P1, { t: 'resolveRitualTarget', target: 'c2' }));
    expect(ids(player(next, P1).battlefield)).toEqual(['c2']);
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
    p1: { yard: [card('p1-y-wasp', 'wasp')] },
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
      p1: { yard: [card('p1-y-wasp', 'wasp')] },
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
