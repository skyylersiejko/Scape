// Cancel, through the game's own reducer: it takes the card on the stack it was aimed at,
// wherever that lies by then, and nothing once that card is gone. It names a card to take, or
// it stays in the hand. Its ritual wants its player's own turn, and five cards in their yard
// besides itself.
import { describe, expect, it } from 'vitest';
import type { GameState } from '../../src/types';
import type { ApplyCtx } from '../../src/game/actions/types';
import { applyAction } from '../../src/game/reducer';
import { getPlayerState } from '../../src/game/engine';
import { resolveAll, resolveTop } from '../lib/stack';
import { P1, P2, accepted, baseState, card, cid, local, online, patchPlayer, rejected, run } from './fixtures';

const step = (s: GameState, by: string, action: unknown, ctx: ApplyCtx): GameState => accepted(run(applyAction, s, by, action, ctx));
const pass = { t: 'passPriority' };
const wp = (s: GameState): number[] => [P1, P2].map(uid => getPlayerState(s, uid).willPower);
const yard = (s: GameState, uid: string): string[] => getPlayerState(s, uid).yard.map(c => c.defId);

/** Extra cards in a hand: P1's are c301-c306, P2's c401-c406. */
const x = (uid: string, n: number): string => `c${(uid === P1 ? 300 : 400) + n}`;
const withHand = (s: GameState, uid: string, ...defs: string[]): GameState =>
  patchPlayer(s, uid, { hand: defs.map((defId, i) => card(x(uid, i + 1), defId)) });

/** P1's turn, nothing on the stack; each player starts at 25 WP with these cards. */
const table = (p1: string[], p2: string[]): GameState => withHand(withHand(baseState(), P1, ...p1), P2, ...p2);
/** The same in P2's turn, and P1 has priority. */
const inP2sTurn = (s: GameState): GameState => ({ ...s, currentTurn: P2, priorityPlayer: P1 });

/** The id of the stack entry of the card `cardId`. */
function entry(s: GameState, cardId: string): string {
  const e = s.stack.find(i => i.cardInstanceId === cardId);
  if (!e) throw new Error(`${cardId} is not on the stack`);
  return e.id;
}
const at = (uid: string, n: number) => ({ t: 'playCard', cardId: x(uid, n), target: 'opponent' });
/** `uid` casts its n-th card, a Cancel, on the card `cardId`. */
const cancel = (s: GameState, uid: string, n: number, cardId: string, ctx: ApplyCtx): GameState =>
  step(s, uid, { t: 'playCard', cardId: x(uid, n), target: entry(s, cardId) }, ctx);

/** Both pass over every card, the top one first. The stack must be empty then. */
function resolve(s: GameState, ctx: ApplyCtx): GameState {
  const done = resolveAll(s, ctx).state;
  expect(done.stack).toEqual([]);
  return done;
}

describe.each([['local', local()], ['online', online()]] as const)('Cancel (%s)', (_mode, ctx) => {
  it('takes the card it names, not my own answer on top of it', () => {
    let s = step(table(['spike'], ['ignite', 'cancel']), P1, at(P1, 1), ctx);
    s = step(s, P1, pass, ctx);
    s = step(s, P2, at(P2, 1), ctx);
    s = cancel(s, P2, 2, x(P1, 1), ctx);
    expect(s.stack.map(e => e.cardDefId)).toEqual(['spike', 'ignite', 'cancel']);
    s = resolve(s, ctx);
    // The Spike never hits (4), the Ignite does (2). What was paid stays paid.
    expect(wp(s)).toEqual([25 - 3 - 2, 25 - 1 - 3]);
    expect(yard(s, P1)).toEqual(['spike']);
    expect(yard(s, P2)).toEqual(['cancel', 'ignite']);
    expect(s.log.slice(-3)).toEqual(['Cancel countered Spike.', 'Cancel resolved.', 'Ignite resolved.']);
  });

  it('takes the top card just as well, and the one under it resolves', () => {
    let s = step(table(['spike'], ['ignite', 'cancel']), P1, at(P1, 1), ctx);
    s = step(s, P1, pass, ctx);
    s = step(s, P2, at(P2, 1), ctx);
    s = resolve(cancel(s, P2, 2, x(P2, 1), ctx), ctx);
    expect(wp(s)).toEqual([25 - 3, 25 - 1 - 3 - 4]);
  });

  it('two Cancels stop two of their cards', () => {
    let s = step(table(['ignite', 'ignite'], ['cancel', 'cancel']), P1, at(P1, 1), ctx);
    s = step(s, P1, at(P1, 2), ctx);
    s = step(s, P1, pass, ctx);
    s = cancel(s, P2, 1, x(P1, 2), ctx);
    s = cancel(s, P2, 2, x(P1, 1), ctx);
    s = resolve(s, ctx);
    expect(wp(s)).toEqual([25 - 2, 25 - 6]);
    expect(yard(s, P1)).toEqual(['ignite', 'ignite']);
    expect(yard(s, P2)).toEqual(['cancel', 'cancel']);
  });

  it('a Cancel on their Cancel lets my card through, at any depth', () => {
    let s = step(table(['ignite', 'cancel', 'cancel'], ['cancel', 'cancel']), P1, at(P1, 1), ctx);
    s = cancel(step(s, P1, pass, ctx), P2, 1, x(P1, 1), ctx);
    s = cancel(step(s, P2, pass, ctx), P1, 2, x(P2, 1), ctx);
    expect(wp(resolve(s, ctx))).toEqual([25 - 1 - 3, 25 - 3 - 2]);

    s = cancel(step(s, P1, pass, ctx), P2, 2, x(P1, 2), ctx);
    expect(wp(resolve(s, ctx))).toEqual([25 - 1 - 3, 25 - 3 - 3]);

    s = cancel(step(s, P2, pass, ctx), P1, 3, x(P2, 2), ctx);
    s = resolve(s, ctx);
    // Five cards make a STACK WAR as before: P1, who played the last one, draws.
    expect(wp(s)).toEqual([25 - 1 - 3 - 3, 25 - 3 - 3 - 2]);
    expect(getPlayerState(s, P1).hand.map(c => c.id)).toEqual([cid(P1, 'd1')]);
  });

  it('can still be stopped by a Cancel after the card over it has resolved', () => {
    let s = step(table(['spike', 'cancel'], ['cancel', 'ignite']), P1, at(P1, 1), ctx);
    s = cancel(step(s, P1, pass, ctx), P2, 1, x(P1, 1), ctx);
    s = resolveTop(step(s, P2, at(P2, 2), ctx), ctx).state;
    expect(s.stack.map(e => e.cardDefId)).toEqual(['spike', 'cancel']);
    s = resolve(cancel(s, P1, 2, x(P2, 1), ctx), ctx);
    // The Spike goes through, for 4.
    expect(wp(s)).toEqual([25 - 3 - 2 - 3, 25 - 3 - 1 - 4]);
    expect(s.log.slice(-3)).toEqual(['Cancel countered Cancel.', 'Cancel resolved.', 'Spike resolved.']);
  });

  it('does nothing once its card has left the stack', () => {
    let s = step(inP2sTurn(table(['ignite', 'ignite'], ['cancel', 'cancel'])), P1, at(P1, 2), ctx);
    s = step(s, P1, at(P1, 1), ctx);
    s = step(s, P1, pass, ctx);
    s = cancel(s, P2, 1, x(P1, 1), ctx);
    s = cancel(s, P2, 2, x(P1, 1), ctx);
    s = patchPlayer(s, P2, { yard: [1, 2, 3, 4, 5].map(n => card(`c${500 + n}`, 'insect')) });
    s = patchPlayer(s, P1, { yard: [card('c510', 'insect')] });
    s = resolve(s, ctx);
    // The second Cancel resolves first and takes the Ignite, with its ritual. The first finds
    // its card gone: the other Ignite hits for 2, since the one taken adds nothing, and no
    // second ritual exiles the one it stopped.
    expect(wp(s)).toEqual([25 - 2, 25 - 6 - 2]);
    expect(yard(s, P1)).toEqual(['ignite', 'ignite']);
    expect(getPlayerState(s, P1).exile.map(c => c.id)).toEqual(['c510']);
    expect(s.log.filter(line => line.includes('countered'))).toHaveLength(1);
  });

  it('stops a being, which goes to its owner\'s yard', () => {
    let s = step(table(['insect'], ['cancel']), P1, { t: 'playCard', cardId: x(P1, 1) }, ctx);
    expect(s.stack.map(e => e.cardDefId)).toEqual(['insect']);
    const before = getPlayerState(s, P1).battlefield;
    s = resolve(cancel(step(s, P1, pass, ctx), P2, 1, x(P1, 1), ctx), ctx);
    expect(getPlayerState(s, P1).battlefield).toEqual(before);
    expect(yard(s, P1)).toEqual(['insect']);
    expect(yard(s, P2)).toEqual(['cancel']);
  });

  it('stays in the hand while nothing is on the stack', () => {
    const s = table(['cancel'], []);
    for (const action of [{ t: 'playCard', cardId: x(P1, 1) }, { t: 'playCard', cardId: x(P1, 1), target: 'opponent' }]) {
      expect(rejected(run(applyAction, s, P1, action, ctx))).toBe('there is no card on the stack to cancel');
    }
  });

  it('must name a card that is on the stack', () => {
    const why = (s: GameState, target: string): string => rejected(run(applyAction, s, P2, { t: 'playCard', cardId: x(P2, 1), target }, ctx));
    let s = step(step(table(['ignite', 'ignite'], ['cancel', 'ignite']), P1, at(P1, 1), ctx), P1, pass, ctx);
    for (const target of ['opponent', P1, 'c999', x(P1, 1), cid(P1, 'mer')]) expect(why(s, target)).toBe('that card is not on the stack');
    // Nor the card an earlier stack had.
    const gone = entry(s, x(P1, 1));
    s = resolve(s, ctx);
    s = step(step(s, P1, at(P1, 2), ctx), P1, pass, ctx);
    expect(entry(s, x(P1, 2))).not.toBe(gone);
    expect(why(s, gone)).toBe('that card is not on the stack');
  });

  it('keeps on the stack what it is aimed at; the log names no card id, and whoever cast it keeps priority', () => {
    const s = step(step(table(['ignite'], ['cancel']), P1, at(P1, 1), ctx), P1, pass, ctx);
    const aimed = cancel(s, P2, 1, x(P1, 1), ctx);
    expect(aimed.stack[1]).toMatchObject({ cardDefId: 'cancel', playerId: P2, target: entry(s, x(P1, 1)) });
    expect(aimed.log.at(-1)).toBe(`${P2} cast Cancel — on stack.`);
    expect(aimed.priorityPlayer).toBe(P2);
  });

  it.each([
    ['its player\'s', 4, false], ['its player\'s', 5, true], ['its player\'s', 6, true], ['the other player\'s', 6, false],
  ] as const)('in %s turn, with %i cards in the yard besides itself, its ritual fires: %s', (turn, n, fires) => {
    let s = table(['ignite'], ['cancel']);
    if (turn === 'its player\'s') s = inP2sTurn(s);
    s = patchPlayer(s, P2, { yard: Array.from({ length: n }, (_, i) => card(`c${500 + i}`, 'insect')) });
    s = patchPlayer(s, P1, { yard: [card('c510', 'merfolk')] });
    s = step(step(s, P1, at(P1, 1), ctx), P1, pass, ctx);
    s = step(cancel(s, P2, 1, x(P1, 1), ctx), P2, pass, ctx);
    const last = run(applyAction, s, P1, pass, ctx);
    if (!last.ok) throw new Error(last.reason);
    // The opponent's yard is exiled; the card it stopped goes to the yard after that.
    expect(yard(last.state, P1)).toEqual(fires ? ['ignite'] : ['merfolk', 'ignite']);
    expect(getPlayerState(last.state, P1).exile.map(c => c.defId)).toEqual(fires ? ['merfolk'] : []);
    expect(yard(last.state, P2)).toHaveLength(n + 1);
    const popups = last.events.filter(e => e.k === 'popup').map(e => (e as { message: string }).message);
    expect(popups).toEqual(fires ? [`🚫 VOID CANCEL: ${P1} loses the whole yard: it is exiled.`] : []);
  });
});

it.each([['local', local()], ['online', online()]] as const)('a Cancel that names no card is refused (%s)', (_mode, ctx) => {
  const s = step(step(table(['spike'], ['cancel']), P1, at(P1, 1), ctx), P1, pass, ctx);
  expect(rejected(run(applyAction, s, P2, { t: 'playCard', cardId: x(P2, 1) }, ctx))).toBe('choose a card on the stack');
});

it.each([['local', local()], ['online', online()]] as const)('a Cancel studied from the yard names its card too, and takes it (%s)', (_mode, ctx) => {
  let s: GameState = { ...table([], ['ignite']), priorityPlayer: P2 };
  s = patchPlayer(s, P1, { yard: [card('c520', 'cancel')] });
  const study = { t: 'study', yardSpellId: 'c520', sacrificeIds: [cid(P1, 'l1'), cid(P1, 'l2'), cid(P1, 'l3')] };
  expect(rejected(run(applyAction, { ...s, priorityPlayer: P1 }, P1, { ...study, target: 'opponent' }, ctx))).toBe('there is no card on the stack to cancel');
  s = step(step(s, P2, at(P2, 1), ctx), P2, pass, ctx);
  expect(rejected(run(applyAction, s, P1, study, ctx))).toBe('choose a card on the stack');
  s = resolve(step(s, P1, { ...study, target: entry(s, x(P2, 1)) }, ctx), ctx);
  // Twice its cost, and no damage from the Ignite, which lies in its player's yard.
  expect(wp(s)).toEqual([25 - 6, 25 - 1]);
  expect(yard(s, P2)).toEqual(['ignite']);
  expect(getPlayerState(s, P1).exile.map(c => c.id)).toEqual(['c520']);
});
