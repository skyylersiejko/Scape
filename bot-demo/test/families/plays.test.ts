import { describe, expect, it } from 'vitest';
import {
  LOCAL, MODES, ONLINE, P1, P2, STRANGER,
  act, card, expectIllegal, game, ids, lands, ok, player,
} from './fixtures';

const land = () => card('p1-h-land', 'landscape', P1);
const merfolk = () => card('p1-h-merfolk', 'merfolk', P1);
const ignite = () => card('p1-h-ignite', 'ignite', P1);
const spike = () => card('p1-h-spike', 'spike', P1);
const grow = () => card('p1-h-grow', 'grow', P1);
const wasp = () => card('p1-h-wasp', 'wasp', P1);
const insect = () => card('p1-h-insect', 'insect', P1);
const oppMerfolk = () => card('p2-merfolk', 'merfolk', P2);
const ownMerfolk = () => card('p1-merfolk', 'merfolk', P1);

describe('playCard', () => {
  it.each(MODES)('%s: plays a landscape on your own turn in a main phase', (_m, ctx) => {
    const s = game({ p1: { hand: [land()] } });
    const next = ok(act(s, P1, { t: 'playCard', cardId: 'p1-h-land' }, ctx));
    expect(ids(player(next, P1).battlefield)).toEqual(['p1-h-land']);
    expect(player(next, P1).hand).toEqual([]);
    expect(next.p1LandscapesThisTurn).toBe(1);
    expect(next).not.toBe(s);
  });

  it.each(MODES)('%s: a being goes to limbo and the stack, and priority passes', (_m, ctx) => {
    const s = game({ p1: { hand: [merfolk()], battlefield: lands(P1, 3) } });
    const next = ok(act(s, P1, { t: 'playCard', cardId: 'p1-h-merfolk' }, ctx));
    expect(ids(player(next, P1).limbo)).toEqual(['p1-h-merfolk']);
    expect(next.stack.map(e => e.cardInstanceId)).toEqual(['p1-h-merfolk']);
    expect(next.priorityPlayer).toBe(P2);
    expect(player(next, P1).battlefield.filter(c => c.exhausted)).toHaveLength(2);
  });

  it.each(MODES)('%s: the non-turn player holding priority may cast a spell', (_m, ctx) => {
    const s = game({ turn: P2, priority: P1, p1: { hand: [ignite()] } });
    const next = ok(act(s, P1, { t: 'playCard', cardId: 'p1-h-ignite', target: 'opponent' }, ctx));
    expect(next.stack).toHaveLength(1);
    expect(next.stack[0].target).toBe('opponent');
    expect(player(next, P1).willPower).toBe(24);
    expect(next.priorityPlayer).toBe(P2);
  });

  it.each(MODES)('%s: rejects a stranger', (_m, ctx) => {
    const s = game({ p2: { hand: [card('p2-h-land', 'landscape', P2)] } });
    expectIllegal(act(s, STRANGER, { t: 'playCard', cardId: 'p2-h-land' }, ctx), /not a player/);
  });

  it.each(MODES)('%s: rejects a player without priority', (_m, ctx) => {
    const s = game({ priority: P2, p1: { hand: [land()] } });
    expectIllegal(act(s, P1, { t: 'playCard', cardId: 'p1-h-land' }, ctx), /priority/);
  });

  it.each(MODES)("%s: rejects a card from the opponent's hand", (_m, ctx) => {
    const s = game({ p2: { hand: [card('p2-h-land', 'landscape', P2)] } });
    expectIllegal(act(s, P1, { t: 'playCard', cardId: 'p2-h-land' }, ctx), /not in your hand/);
  });

  it.each(MODES)("%s: rejects a landscape on the opponent's turn", (_m, ctx) => {
    const s = game({ turn: P2, priority: P1, p1: { hand: [land()] } });
    expectIllegal(act(s, P1, { t: 'playCard', cardId: 'p1-h-land' }, ctx));
  });

  it.each(MODES)('%s: rejects a being outside a main phase', (_m, ctx) => {
    const s = game({ phase: 'combat', combatStep: 'pre', p1: { hand: [merfolk()], battlefield: lands(P1, 3) } });
    expectIllegal(act(s, P1, { t: 'playCard', cardId: 'p1-h-merfolk' }, ctx));
  });

  it.each(MODES)('%s: rejects a landscape past the per-turn limit', (_m, ctx) => {
    const s = game({ p1: { hand: [land()] }, patch: { p1LandscapesThisTurn: 3 } });
    expectIllegal(act(s, P1, { t: 'playCard', cardId: 'p1-h-land' }, ctx));
  });

  it.each(MODES)('%s: rejects a being you cannot pay for', (_m, ctx) => {
    const s = game({ p1: { hand: [merfolk()], battlefield: lands(P1, 1) } });
    expectIllegal(act(s, P1, { t: 'playCard', cardId: 'p1-h-merfolk' }, ctx), /cannot be played/);
  });

  it.each(MODES)('%s: rejects any play once the game is over', (_m, ctx) => {
    const s = game({ p1: { hand: [land()] }, patch: { winner: P2 } });
    expectIllegal(act(s, P1, { t: 'playCard', cardId: 'p1-h-land' }, ctx), /over/);
  });
});

describe('playCard targets', () => {
  const targetGame = () => game({
    p1: { hand: [ignite(), spike(), grow(), land()], battlefield: [ownMerfolk()] },
    p2: { battlefield: [oppMerfolk(), card('p2-land', 'landscape', P2)] },
  });

  it.each(MODES.flatMap(([m, ctx]) => ['opponent', P2, 'p2-merfolk'].map(t => [m, t, ctx] as const)))(
    '%s: Ignite at %s is legal',
    (_m, target, ctx) => {
      const next = ok(act(targetGame(), P1, { t: 'playCard', cardId: 'p1-h-ignite', target }, ctx));
      expect(next.stack[0].target).toBe(target);
    },
  );

  it('Ignite with no target: legal locally (it fizzles), rejected online', () => {
    const local = ok(act(targetGame(), P1, { t: 'playCard', cardId: 'p1-h-ignite' }, LOCAL));
    expect(local.stack[0].target).toBeUndefined();
    expectIllegal(act(targetGame(), P1, { t: 'playCard', cardId: 'p1-h-ignite' }, ONLINE), /choose a target/);
  });

  it('Ignite at your own being: legal locally, rejected online', () => {
    ok(act(targetGame(), P1, { t: 'playCard', cardId: 'p1-h-ignite', target: 'p1-merfolk' }, LOCAL));
    expectIllegal(act(targetGame(), P1, { t: 'playCard', cardId: 'p1-h-ignite', target: 'p1-merfolk' }, ONLINE));
  });

  it("Spike at an opponent's landscape or at yourself: legal locally, rejected online", () => {
    for (const target of ['p2-land', P1]) {
      ok(act(targetGame(), P1, { t: 'playCard', cardId: 'p1-h-spike', target }, LOCAL));
      expectIllegal(act(targetGame(), P1, { t: 'playCard', cardId: 'p1-h-spike', target }, ONLINE));
    }
  });

  it('Grow or a landscape with a target: legal locally, rejected online', () => {
    for (const cardId of ['p1-h-grow', 'p1-h-land']) {
      ok(act(targetGame(), P1, { t: 'playCard', cardId, target: 'opponent' }, LOCAL));
      expectIllegal(act(targetGame(), P1, { t: 'playCard', cardId, target: 'opponent' }, ONLINE), /no target/);
    }
  });

  it('Grow without a target is legal online', () => {
    const next = ok(act(targetGame(), P1, { t: 'playCard', cardId: 'p1-h-grow' }, ONLINE));
    expect(next.stack[0].cardDefId).toBe('grow');
  });
});

describe('playCard: Wasp payment', () => {
  const waspGame = (landCount: number, patch = {}) => game({
    p1: { hand: [wasp(), insect()], battlefield: lands(P1, landCount) },
    p2: { hand: [card('p2-h-land', 'landscape', P2)] },
    patch,
  });
  const exhausted = (s: ReturnType<typeof game>) => player(s, P1).battlefield.filter(c => c.exhausted).length;

  it('local: Wasp plays for its normal cost with no payment, as the bot does today', () => {
    const next = ok(act(waspGame(3), P1, { t: 'playCard', cardId: 'p1-h-wasp' }, LOCAL));
    expect(exhausted(next)).toBe(2);
    expect(ids(player(next, P1).hand)).toEqual(['p1-h-insect']);
    expect(player(next, P1).yard).toEqual([]);
    expect(next.stack.map(e => e.cardDefId)).toEqual(['wasp']);
  });

  it('strict (online, or cfg.strictWasp locally): Wasp with no payment is rejected', () => {
    expectIllegal(act(waspGame(3), P1, { t: 'playCard', cardId: 'p1-h-wasp' }, ONLINE), /alternate cost/);
    const cfg = { afkLimit: 0, strictWasp: true, timers: { priority: 30000, blocks: 30000, early: 10000, pregame: 60000 }, abandonMs: 60000 };
    expectIllegal(act(waspGame(3, { cfg }), P1, { t: 'playCard', cardId: 'p1-h-wasp' }, LOCAL), /alternate cost/);
  });

  it.each(MODES)('%s: extraLandscape exhausts three landscapes', (_m, ctx) => {
    const next = ok(act(waspGame(3), P1, { t: 'playCard', cardId: 'p1-h-wasp', pay: { k: 'extraLandscape' } }, ctx));
    expect(exhausted(next)).toBe(3);
    expect(ids(player(next, P1).hand)).toEqual(['p1-h-insect']);
  });

  it.each(MODES)('%s: extraLandscape with only two untapped landscapes is rejected', (_m, ctx) => {
    expectIllegal(act(waspGame(2), P1, { t: 'playCard', cardId: 'p1-h-wasp', pay: { k: 'extraLandscape' } }, ctx));
  });

  it.each(MODES)('%s: discard puts the card in the yard and the Wasp on the stack in one step', (_m, ctx) => {
    const s = waspGame(2);
    const next = ok(act(s, P1, { t: 'playCard', cardId: 'p1-h-wasp', pay: { k: 'discard', cardId: 'p1-h-insect' } }, ctx));
    expect(player(next, P1).hand).toEqual([]);
    expect(ids(player(next, P1).yard)).toEqual(['p1-h-insect']);
    expect(ids(player(next, P1).limbo)).toEqual(['p1-h-wasp']);
    expect(exhausted(next)).toBe(2);
    // Only the Wasp's own log line: the discard is silent, as today.
    expect(next.log).toHaveLength(s.log.length + 1);
  });

  it.each(MODES)('%s: discard is atomic, so an unpayable Wasp discards nothing', (_m, ctx) => {
    // One landscape cannot pay the Wasp's 2; the handler returns no state at all.
    expectIllegal(act(waspGame(1), P1, { t: 'playCard', cardId: 'p1-h-wasp', pay: { k: 'discard', cardId: 'p1-h-insect' } }, ctx));
  });

  it('discard naming a card not in hand: local plays the Wasp without a discard (today), strict rejects', () => {
    const action = { t: 'playCard', cardId: 'p1-h-wasp', pay: { k: 'discard', cardId: 'gone' } } as const;
    const local = ok(act(waspGame(2), P1, action, LOCAL));
    expect(ids(player(local, P1).hand)).toEqual(['p1-h-insect']);
    expect(player(local, P1).yard).toEqual([]);
    expectIllegal(act(waspGame(2), P1, action, ONLINE), /not in your hand/);
  });

  it("strict: discarding a card from the opponent's hand is rejected", () => {
    expectIllegal(act(waspGame(2), P1, { t: 'playCard', cardId: 'p1-h-wasp', pay: { k: 'discard', cardId: 'p2-h-land' } }, ONLINE));
  });

  it.each(MODES)('%s: the Wasp cannot discard itself', (_m, ctx) => {
    expectIllegal(act(waspGame(2), P1, { t: 'playCard', cardId: 'p1-h-wasp', pay: { k: 'discard', cardId: 'p1-h-wasp' } }, ctx), /itself/);
  });

  it.each(MODES)('%s: a payment on any other card is rejected', (_m, ctx) => {
    const s = game({ p1: { hand: [merfolk(), insect()], battlefield: lands(P1, 3) } });
    expectIllegal(act(s, P1, { t: 'playCard', cardId: 'p1-h-merfolk', pay: { k: 'extraLandscape' } }, ctx), /only Wasp/);
  });

  it.each(MODES)('%s: an unknown payment kind is rejected', (_m, ctx) => {
    const action = { t: 'playCard', cardId: 'p1-h-wasp', pay: { k: 'bogus' } } as unknown as Parameters<typeof act>[2];
    expectIllegal(act(waspGame(3), P1, action, ctx), /unknown Wasp payment/);
  });
});
