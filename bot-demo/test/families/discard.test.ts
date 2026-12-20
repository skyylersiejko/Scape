import { describe, expect, it } from 'vitest';
import { MODES, P1, P2, STRANGER, act, card, expectIllegal, game, ids, ok, player } from './fixtures';

const hand = () => [card('p1-h-a', 'insect', P1), card('p1-h-b', 'ignite', P1), card('p1-h-c', 'landscape', P1)];
const pendingGame = (n: number, uid = P1, extra = {}) => game({
  p1: { hand: hand(), yard: [card('p1-y-old', 'merfolk', P1)] },
  p2: { hand: [card('p2-h-a', 'insect', P2)] },
  patch: { pendingDiscard: { uid, n }, ...extra },
});

describe('discard', () => {
  it.each(MODES)('%s: discards a hand card to the end of the yard and clears the pending discard', (_m, ctx) => {
    const s = pendingGame(1);
    const next = ok(act(s, P1, { t: 'discard', cardId: 'p1-h-b' }, ctx));
    expect(ids(player(next, P1).hand)).toEqual(['p1-h-a', 'p1-h-c']);
    expect(ids(player(next, P1).yard)).toEqual(['p1-y-old', 'p1-h-b']);
    expect(next.pendingDiscard).toBeUndefined();
    expect('pendingDiscard' in next).toBe(false);
    expect(next.log).toEqual(s.log); // silent, as today
  });

  it.each(MODES)('%s: with more than one owed, decrements the count', (_m, ctx) => {
    const next = ok(act(pendingGame(2), P1, { t: 'discard', cardId: 'p1-h-a' }, ctx));
    expect(next.pendingDiscard).toEqual({ uid: P1, n: 1 });
    const last = ok(act(next, P1, { t: 'discard', cardId: 'p1-h-c' }, ctx));
    expect(last.pendingDiscard).toBeUndefined();
    expect(ids(player(last, P1).hand)).toEqual(['p1-h-b']);
  });

  it.each(MODES)('%s: needs no priority and works on either turn', (_m, ctx) => {
    const s = pendingGame(1, P1, { currentTurn: P2, priorityPlayer: P2 });
    ok(act(s, P1, { t: 'discard', cardId: 'p1-h-a' }, ctx));
  });

  it.each(MODES)('%s: rejects a card that is not in your hand', (_m, ctx) => {
    expectIllegal(act(pendingGame(1), P1, { t: 'discard', cardId: 'p1-y-old' }, ctx), /not in your hand/);
    expectIllegal(act(pendingGame(1), P1, { t: 'discard', cardId: 'p2-h-a' }, ctx), /not in your hand/);
  });

  it.each(MODES)("%s: rejects a discard by the player who does not owe it", (_m, ctx) => {
    expectIllegal(act(pendingGame(1, P2), P1, { t: 'discard', cardId: 'p1-h-a' }, ctx), /not yours/);
  });

  it.each(MODES)('%s: rejects a discard when none is pending', (_m, ctx) => {
    const s = game({ p1: { hand: hand() } });
    expectIllegal(act(s, P1, { t: 'discard', cardId: 'p1-h-a' }, ctx), /no discard/);
    expectIllegal(act(pendingGame(0), P1, { t: 'discard', cardId: 'p1-h-a' }, ctx), /no discard/);
    expectIllegal(act(game({ p1: { hand: hand() }, patch: { pendingDiscard: null } }), P1, { t: 'discard', cardId: 'p1-h-a' }, ctx), /no discard/);
  });

  it.each(MODES)('%s: rejects a stranger and a finished game', (_m, ctx) => {
    expectIllegal(act(pendingGame(1), STRANGER, { t: 'discard', cardId: 'p1-h-a' }, ctx), /not a player/);
    expectIllegal(act(pendingGame(1, P1, { winner: P2 }), P1, { t: 'discard', cardId: 'p1-h-a' }, ctx), /over/);
  });
});
