// The stack rituals come after the stack (protocol 7; the owner, 24 Dec 2026: "make sure that the stack always resolves
// before the stack rituals", and of the Double Cancel Spike: "its rules as written, comes after the stack"). The cards of
// the stack resolve one at a time, and the ritual that its history completes comes with the last one, one for a stack at
// most. A card that a Cancel took breaks the ritual, unless that Cancel is a card of the same ritual (the owner, 27 Dec
// 2026, of a Cancel over two Grows: "the ritual still holds even though the stack resolved"). A move shows every ritual
// message it raised, in order (engine.ts raise, ritualMessages; one popup event each). Before all that a Grow has done
// what it says (protocol 10): its player chooses the new Ancient as soon as it has resolved, and the next card waits for
// that; only the two Grows of an Ancient Stasis wait. Through the whole reducer, local and online.
import { describe, expect, it } from 'vitest';
import type { ActionOf, ApplyCtx } from '../../src/game/actions/types';
import { CARD_DEFS } from '../../src/game/constants';
import { ritualMessages } from '../../src/game/engine';
import type { GameEvent } from '../../src/game/events';
import { getPending } from '../../src/game/pending';
import type { GameState } from '../../src/types';
import { chooseNew, pass, resolveAll, resolveTop } from '../lib/stack';
import { MODES, P1, P2, card, expectIllegal, game, ids, lands, ok, player, viaReducer, type Side } from './fixtures';

const top = (s: GameState): string => s.stack[s.stack.length - 1].id;
const wp = (s: GameState, uid: string): number => player(s, uid).willPower;
const popups = (events: readonly GameEvent[]): string[] => events.flatMap(e => (e.k === 'popup' ? [e.message] : []));

/** `uid` casts a card of their hand, once every new Ancient is chosen. The other player passes first when priority is theirs. */
function cast(from: GameState, uid: string, how: Omit<ActionOf<'playCard'>, 't'>, ctx: ApplyCtx): GameState {
  const s = chooseNew(from, ctx).state;
  const mine = s.priorityPlayer === uid ? s : ok(viaReducer(s, s.priorityPlayer, { t: 'passPriority' }, ctx));
  return ok(viaReducer(mine, uid, { t: 'playCard', ...how }, ctx));
}

const DOUBLE_CANCEL_SPIKE = '⚡ DOUBLE CANCEL SPIKE: both Cancels are free, and the Spike deals 2 more.';
const powerSummon = (uid: string): string => `⭐ POWER SUMMON: ${uid} gets a 2/2 Merfolk.`;
const flameWave = (loser: string): string => `🔥 FLAME WAVE: ${loser} loses a landscape.`;
const stormFlyer = (uid: string): string => `⚡ STORM FLYER: ${uid} gets a 3/1 flyer.`;
const ANCIENT_STASIS = '🌀 ANCIENT STASIS: a Grow from each player, so neither of the two brings a new Ancient.';
const KNOWLEDGE_DRAW = '📖 KNOWLEDGE DRAW: each player draws a card.';
const stackWar = (uid: string): string => `⚔ STACK WAR: ${uid} draws a card for playing the last card.`;

describe.each(MODES)('the Double Cancel Spike after the stack (%s)', (_mode, ctx) => {
  // P2's turn. P2: an Ignite and a Cancel; P1: a Cancel and a Spike. Both at 20 WP, six landscapes each.
  const start = (p2Battlefield = lands(P2, 6)): GameState => game({
    turn: P2,
    p1: { willPower: 20, hand: [card('c101', 'cancel'), card('c102', 'spike'), card('c103', 'cancel')], battlefield: lands(P1, 6) },
    p2: { willPower: 20, hand: [card('c201', 'ignite'), card('c202', 'cancel')], battlefield: p2Battlefield },
  });
  /** P2's Ignite at P1; P1's Cancel on it; P2's Cancel on that one; then P1's Spike at `spikeAt`. */
  const built = (spikeAt: string, s0 = start()): GameState => {
    let s = cast(s0, P2, { cardId: 'c201', target: 'opponent' }, ctx);
    s = cast(s, P1, { cardId: 'c101', target: top(s) }, ctx);
    s = cast(s, P2, { cardId: 'c202', target: top(s) }, ctx);
    return cast(s, P1, { cardId: 'c102', target: spikeAt }, ctx);
  };

  it('nothing comes back while a card is left on the stack: both Cancels are paid for until it is empty', () => {
    const s = built('opponent');
    // The Spike resolves, then P2's Cancel, which takes P1's. The Ignite is left.
    const spiked = resolveTop(s, ctx).state;
    const left = resolveTop(spiked, ctx).state;
    expect([s, spiked, left].map(x => x.stack.length)).toEqual([4, 3, 1]);
    expect([s, spiked, left].map(x => wp(x, P1))).toEqual([20 - 3 - 3, 20 - 3 - 3, 20 - 3 - 3]);
    expect([s, spiked, left].map(x => wp(x, P2))).toEqual([20 - 1 - 3, 20 - 1 - 3 - 4, 20 - 1 - 3 - 4]);
    for (const x of [s, spiked, left]) {
      expect(x.log.some(line => line.includes('WP back'))).toBe(false);
      expect(x.pendingRitualPopup).toBeUndefined();
    }
  });

  it('after the stack: both Cancels are free, and the Spike deals 2 more at the player it hit', () => {
    const { state, events } = resolveAll(built('opponent'), ctx);
    expect(state.stack).toEqual([]);
    // P1: the Cancel back; P2's Ignite resolved (its Cancel took P1's Cancel): 2. P2: the Cancel back; the Spike 4, then 2 more.
    expect([wp(state, P1), wp(state, P2)]).toEqual([20 - 3 - 2, 20 - 1 - 4 - 2]);
    const resolved = state.log.indexOf('Spike resolved.');
    const ritual = state.log.indexOf(DOUBLE_CANCEL_SPIKE);
    expect(resolved).toBeGreaterThan(-1);
    // The ritual after every card: the Ignite was the last to resolve.
    expect(ritual).toBeGreaterThan(state.log.lastIndexOf('Ignite resolved.'));
    expect(state.log.slice(ritual - 2, ritual)).toEqual([`${P1} gets 3 WP back: the Spike makes both Cancels free.`, `${P2} gets 3 WP back: the Spike makes both Cancels free.`]);
    expect(popups(events)).toEqual([DOUBLE_CANCEL_SPIKE]);
  });

  it('the 2 more hit the being the Spike hit, after the stack: a Shroon (5/5) lives through the Spike and dies of them', () => {
    const shroon = card('c220', 'shroon');
    const spiked = resolveTop(built('c220', start([...lands(P2, 6), shroon])), ctx).state;
    expect(spiked.log.at(-1)).toBe('Spike resolved.');
    expect(player(spiked, P2).battlefield.find(c => c.id === 'c220')?.counters).toBe(4);
    const { state } = resolveAll(spiked, ctx);
    expect(ids(player(state, P2).yard)).toContain('c220');
    expect([wp(state, P1), wp(state, P2)]).toEqual([20 - 3 - 2, 20 - 1]);
  });

  it('the 2 more find nothing when the Spike killed its being: the Cancels are free all the same, and the message says no more than that', () => {
    const pondus = card('c220', 'pondus');
    const spiked = resolveTop(built('c220', start([...lands(P2, 6), pondus])), ctx).state;
    expect(ids(player(spiked, P2).yard)).toEqual(['c220']);
    const { state } = resolveAll(spiked, ctx);
    expect([wp(state, P1), wp(state, P2)]).toEqual([20 - 3 - 2, 20 - 1]);
    expect(state.log).toContain('⚡ DOUBLE CANCEL SPIKE: both Cancels are free.');
  });

  it('a cancelled Spike breaks it: no 2 more, and both Cancels stay paid for', () => {
    let s = built('opponent');
    // P1 cancels its own Spike with its second Cancel, which is no card of the ritual.
    s = cast(s, P1, { cardId: 'c103', target: s.stack[3].id }, ctx);
    const { state, events } = resolveAll(s, ctx);
    expect([wp(state, P1), wp(state, P2)]).toEqual([20 - 3 - 3 - 3 - 2, 20 - 1 - 3]);
    expect(state.log.some(line => line.includes('WP back'))).toBe(false);
    expect(popups(events)).toEqual([stackWar(P1)]);
  });
});

describe.each(MODES)('every ritual message of one move, in order (%s)', (_mode, ctx) => {
  // P1's turn, five cards in P1's yard: a Cancel of P1's exiles P2's yard too.
  const start = (): GameState => game({
    turn: P1,
    p1: {
      willPower: 20, hand: [card('c101', 'ignite'), card('c102', 'cancel')], battlefield: lands(P1, 6),
      yard: Array.from({ length: 5 }, (_, i) => card(`c15${i}`, 'landscape')), deck: [card('c110', 'landscape')],
    },
    p2: { willPower: 20, hand: [card('c201', 'grow')], battlefield: lands(P2, 6), yard: [card('c250', 'landscape')], deck: [card('c210', 'landscape'), card('c211', 'ignite')] },
  });
  const VOID_CANCEL = `🚫 VOID CANCEL: ${P2} loses the whole yard: it is exiled.`;

  it("a Cancel's own ritual with the last card, then Knowledge Draw after it: both are shown, in that order", () => {
    // P2's Grow; P1's Cancel on it, which leaves the stack empty.
    let s = cast(start(), P2, { cardId: 'c201' }, ctx);
    s = cast(s, P1, { cardId: 'c102', target: top(s) }, ctx);
    const { state, events } = resolveAll(s, ctx);
    expect(popups(events)).toEqual([VOID_CANCEL, KNOWLEDGE_DRAW]);
    expect(ritualMessages(state)).toEqual([VOID_CANCEL, KNOWLEDGE_DRAW]);
    expect(ids(player(state, P2).exile)).toEqual(['c250']);
  });

  it('with a card left under the Cancel each of the two comes with a move of its own', () => {
    // The same over P1's Ignite at P2.
    let s = cast(start(), P1, { cardId: 'c101', target: 'opponent' }, ctx);
    s = cast(s, P2, { cardId: 'c201' }, ctx);
    s = cast(s, P1, { cardId: 'c102', target: top(s) }, ctx);
    const cancelled = resolveTop(s, ctx);
    expect(cancelled.state.stack.map(e => e.cardDefId)).toEqual(['ignite']);
    expect(ritualMessages(cancelled.state)).toEqual([VOID_CANCEL]);
    expect(ids(player(cancelled.state, P2).exile)).toEqual(['c250']);
    const last = resolveTop(cancelled.state, ctx);
    expect(popups(last.events)).toEqual([KNOWLEDGE_DRAW]);
    expect(ritualMessages(last.state)).toEqual([KNOWLEDGE_DRAW]);
  });

  it('the stack ritual, then STACK WAR', () => {
    // P1's two Ignites and a Grow, then two Ignites of P2's: five cards.
    const ignites = (n: number) => [card(`c${n}`, 'ignite'), card(`c${n + 1}`, 'ignite')];
    let s = game({
      turn: P1,
      p1: { willPower: 20, hand: [...ignites(101), card('c103', 'grow')], battlefield: lands(P1, 6), deck: [card('c110', 'landscape')] },
      p2: { willPower: 30, hand: ignites(201), battlefield: lands(P2, 6), deck: [card('c210', 'landscape')] },
    });
    for (const cardId of ['c101', 'c102']) s = cast(s, P1, { cardId, target: 'opponent' }, ctx);
    s = cast(s, P1, { cardId: 'c103' }, ctx);
    for (const cardId of ['c201', 'c202']) s = cast(s, P2, { cardId, target: 'opponent' }, ctx);
    const { state, events } = resolveAll(s, ctx);
    expect(popups(events)).toEqual([flameWave(P2), stackWar(P2)]);
    expect(ritualMessages(state)).toEqual([flameWave(P2), stackWar(P2)]);
    expect([player(state, P1).hand.length, player(state, P2).hand.length]).toEqual([0, 1]);
  });

  it('Flame Wave at a player without a landscape says so', () => {
    let s = game({
      turn: P1,
      p1: { willPower: 20, hand: [card('c101', 'ignite'), card('c102', 'ignite'), card('c103', 'grow')], battlefield: lands(P1, 6), deck: [card('c110', 'landscape')] },
      p2: { willPower: 30, battlefield: [card('c220', 'insect')] },
    });
    for (const cardId of ['c101', 'c102']) s = cast(s, P1, { cardId, target: 'opponent' }, ctx);
    s = cast(s, P1, { cardId: 'c103' }, ctx);
    const { state, events } = resolveAll(s, ctx);
    expect(popups(events)).toEqual([`🔥 FLAME WAVE: ${P2} has no landscape to lose.`]);
    expect(ids(player(state, P2).battlefield)).toEqual(['c220']);
  });

  it('one message is one popup, as before', () => {
    let s = game({
      turn: P1,
      p1: { willPower: 20, hand: [card('c101', 'grow')], battlefield: lands(P1, 6), deck: [card('c110', 'landscape')] },
      p2: { willPower: 20, hand: [card('c201', 'cancel')], battlefield: lands(P2, 6), deck: [card('c210', 'landscape')] },
    });
    s = cast(s, P1, { cardId: 'c101' }, ctx);
    s = cast(s, P2, { cardId: 'c201', target: top(s) }, ctx);
    const { state, events } = resolveAll(s, ctx);
    expect(popups(events)).toEqual([KNOWLEDGE_DRAW]);
    expect(state.pendingRitualPopup).toBe(KNOWLEDGE_DRAW);
  });
});

describe.each(MODES)('no Flame Wave before the player it would hit has played three landscapes (%s)', (_mode, ctx) => {
  /** P2's turn: Ignite, Ignite, Grow at P1, who has one landscape in play. P2 can answer nothing more. */
  const wave = (landscapesPlayed: number, more: Side = {}): GameState => {
    let s = game({
      turn: P2,
      p1: { willPower: 25, battlefield: lands(P1, 1), landscapesPlayed, deck: [card('c110', 'insect')], ...more },
      p2: { willPower: 25, hand: [card('c201', 'ignite'), card('c202', 'ignite'), card('c203', 'grow')], battlefield: lands(P2, 1), deck: [card('c210', 'insect'), card('c211', 'landscape')] },
    });
    for (const cardId of ['c201', 'c202']) s = cast(s, P2, { cardId, target: 'opponent' }, ctx);
    return cast(s, P2, { cardId: 'c203' }, ctx);
  };
  /** P2 chooses their new Ancient and ends the turn, and both pass wherever they are asked. */
  const turnOver = (from: GameState): GameState => {
    let s = chooseNew(from, ctx).state;
    s = ok(viaReducer(s, P2, { t: 'endTurn' }, ctx));
    for (let n = 0; n < 10 && !s.winner && s.currentTurn === P2; n++) s = pass(s, ctx).state;
    return s;
  };

  it("the win on a player's first turn is gone: the only landscape stays, and the game goes on", () => {
    const { state, events } = resolveAll(wave(1), ctx);
    expect(popups(events)).toEqual([]);
    expect(count(state, P1, 'landscape')).toBe(1);
    // The cards do what they say all the same: two Ignites for 3 each, and for the Grow a landscape and a new Ancient.
    expect([wp(state, P1), count(state, P2, 'landscape'), player(state, P2).ancient?.defId]).toEqual([25 - 3 - 3, 2, 'misty_isle']);
    const next = turnOver(state);
    expect([next.winner, next.currentTurn]).toEqual([undefined, P1]);
  });

  it('with the third it is back, and a turn that ends without a landscape still loses', () => {
    const { state, events } = resolveAll(wave(3), ctx);
    expect(popups(events)).toEqual([flameWave(P1)]);
    const next = turnOver(state);
    expect([next.winner, next.endReason]).toEqual([P2, 'noLandscapes']);
  });

  it('the landscapes played from the hand count, also when they have left play', () => {
    const three = ['c101', 'c102', 'c103'];
    let s = game({ turn: P1, p1: { hand: three.map(id => card(id, 'landscape')), landscapesPlayed: 0 } });
    for (const cardId of three) s = ok(viaReducer(s, P1, { t: 'playCard', cardId }, ctx));
    s = ok(viaReducer(s, P1, { t: 'sacrificeLandscape', cardId: 'c101' }, ctx));
    expect([player(s, P1).landscapesPlayed, count(s, P1, 'landscape')]).toEqual([3, 2]);
  });

  it('a ritual further down the list happens instead when the same stack makes one', () => {
    // A Cancel of P1's on the Grow: it breaks a Flame Wave anyway. Grow, Cancel is there with too few landscapes as well.
    const s = wave(2, { hand: [card('c101', 'cancel')] });
    const { events } = resolveAll(cast(s, P1, { cardId: 'c101', target: top(s) }, ctx), ctx);
    expect(popups(events)).toEqual([KNOWLEDGE_DRAW]);
  });
});

// ── The six of them, card by card ────────────────────────────────────────────

/** A card for the stack: who casts it, and which. A Cancel is aimed at the card right under it, or at the one in place `at`, from 0 at the bottom. */
type Play = readonly [who: 'A' | 'B', defId: string, at?: number];

const count = (s: GameState, uid: string, defId: string): number => player(s, uid).battlefield.filter(c => c.defId === defId).length;
const owes = (s: GameState, uid: string): boolean => player(s, uid).needsNewAncient === true;
const hands = (s: GameState, ...uids: string[]): number[] => uids.map(uid => player(s, uid).hand.length);

interface Ritual {
  readonly name: string;
  /** Its cards, by both players. Each Cancel among them takes the card right under it. */
  readonly cards: readonly Play[];
  /** What has to lie under them: a card for the first Cancel. */
  readonly under?: Play;
  readonly message: (A: string, B: string) => string;
  /** Whether its effect is there. In play each player begins with six landscapes, and with no card left in the hand. */
  readonly done: (s: GameState, A: string, B: string) => boolean;
}
const RITUALS: readonly Ritual[] = [
  {
    name: 'Double Cancel Spike', under: ['A', 'ignite'], cards: [['B', 'cancel'], ['A', 'cancel'], ['B', 'spike']], message: () => DOUBLE_CANCEL_SPIKE,
    done: s => s.log.filter(line => line.endsWith('gets 3 WP back: the Spike makes both Cancels free.')).length === 2,
  },
  { name: 'Power Summon', cards: [['A', 'shroon'], ['A', 'spike'], ['B', 'grow']], message: (_A, B) => powerSummon(B), done: (s, _A, B) => count(s, B, 'merfolk') === 1 },
  { name: 'Flame Wave', cards: [['A', 'ignite'], ['B', 'ignite'], ['A', 'grow']], message: (_A, B) => flameWave(B), done: (s, _A, B) => count(s, B, 'landscape') === 5 },
  { name: 'Storm Flyer', cards: [['A', 'wasp'], ['B', 'cancel'], ['A', 'ignite']], message: A => stormFlyer(A), done: (s, A) => count(s, A, 'flyer_token') === 1 },
  { name: 'Ancient Stasis', cards: [['A', 'grow'], ['B', 'grow']], message: () => ANCIENT_STASIS, done: (s, A, B) => s.stack.length === 0 && !owes(s, A) && !owes(s, B) },
  { name: 'Knowledge Draw', cards: [['A', 'grow'], ['B', 'cancel']], message: () => KNOWLEDGE_DRAW, done: (s, A, B) => hands(s, A, B).every(n => n === 1) },
];
/** Each card of each ritual. */
const CARDS = RITUALS.flatMap(ritual => ritual.cards.map(([owner, defId], i) => ({ ...ritual, owner, i, which: `card ${i + 1}, the ${CARD_DEFS[defId].name}` })));

/** In both modes and in both seats: A is player 1, then player 2. */
const TABLES = MODES.flatMap(([mode, ctx]) => ([[P1, P2], [P2, P1]] as const).map(([A, B]) => ({ mode, ctx, A, B })));

/** The moves of a game between A and B, in A's turn unless another is named. */
function tableOf(ctx: ApplyCtx, A: string, B: string, turn = A) {
  const uidOf = { A, B };
  /** Before the first of `plays`: each player has the cards that they will cast. */
  const deal = (plays: readonly Play[]): GameState => {
    const side = (who: 'A' | 'B'): Side => ({
      willPower: 40,
      hand: plays.flatMap(([by, defId], i) => (by === who ? [card(`c${1000 + i}`, defId)] : [])),
      battlefield: lands(uidOf[who], 6),
      deck: Array.from({ length: 6 }, (_, i) => card(`c${(who === 'A' ? 2000 : 3000) + i}`, 'landscape')),
    });
    return game({ turn, p1: side(A === P1 ? 'A' : 'B'), p2: side(A === P1 ? 'B' : 'A') });
  };
  /** The next of the plays, the i-th, goes onto the stack. */
  const put = (s: GameState, [who, defId, at = s.stack.length - 1]: Play, i: number): GameState => cast(s, uidOf[who], {
    cardId: `c${1000 + i}`,
    ...(defId === 'cancel' && { target: s.stack[at].id }),
    ...((defId === 'ignite' || defId === 'spike') && { target: 'opponent' }),
    ...(defId === 'wasp' && { pay: { k: 'extraLandscape' } as const }),
  }, ctx);
  /** All of the plays on the stack, and nobody has passed over the last one. */
  const stackOf = (plays: readonly Play[]): GameState => plays.reduce(put, deal(plays));
  return { uidOf, deal, put, stackOf };
}

describe.each(TABLES)('a Grow of each player, and a Cancel on the second ($mode, A is $A)', ({ ctx, A, B }) => {
  // The owner's stack of 27 Dec 2026: Ancient Stasis happened, although the Grows had resolved to one.
  it.each([['A', A], ['B', B]])("in %s's turn: A chooses a new Ancient and B does not, and each player draws a card", (_who, turn) => {
    const { stackOf } = tableOf(ctx, A, B, turn);
    const { state, events } = resolveAll(stackOf([['A', 'grow'], ['B', 'grow'], ['A', 'cancel']]), ctx);
    // No Ancient Stasis. B's Grow and the Cancel are Knowledge Draw.
    expect(popups(events)).toEqual([KNOWLEDGE_DRAW]);
    expect(state.log).not.toContain(ANCIENT_STASIS);
    expect([owes(state, A), owes(state, B)]).toEqual([true, false]);
    expect(hands(state, A, B)).toEqual([1, 1]);
    // A's Grow alone has resolved.
    expect([count(state, A, 'landscape'), count(state, B, 'landscape')]).toEqual([7, 6]);
    expect([wp(state, A), wp(state, B)]).toEqual([40 - 3 - 3, 40 - 3]);

    const chosen = ok(viaReducer(state, A, { t: 'reselectAncient', defId: 'misty_isle' }, ctx));
    expect(player(chosen, A).ancient?.defId).toBe('misty_isle');
    expectIllegal(viaReducer(chosen, B, { t: 'reselectAncient', defId: 'misty_isle' }, ctx), /no new Ancient/);
  });
});

describe.each(TABLES)('the six stack rituals ($mode, A is $A)', ({ ctx, A, B }) => {
  const { uidOf, deal, put, stackOf } = tableOf(ctx, A, B);
  const alone = ({ under, cards }: Ritual): Play[] => [...(under ? [under] : []), ...cards];
  /** Its cards with one under them that is no card of it. A being is cast onto an empty stack only, so nothing lies under one that begins with it. */
  const overOne = ({ under = ['A', 'insect'], cards }: Ritual): Play[] => (CARD_DEFS[cards[0][1]].type === 'being' ? [...cards] : [under, ...cards]);

  it.each(RITUALS)('$name: its message and its effect come with the last card of the stack, never while one is left', (ritual) => {
    // The last one can be a Cancel that takes the only card under it.
    for (let s = stackOf(overOne(ritual)); s.stack.length > 0;) {
      const { state, events } = resolveTop(s, ctx);
      expect([popups(events), ritual.done(state, A, B)]).toEqual(state.stack.length > 0 ? [[], false] : [[ritual.message(A, B)], true]);
      s = state;
    }
  });

  it.each(RITUALS)('$name: it waits for a card that is cast over the last one too', (ritual) => {
    const plays: Play[] = [...overOne(ritual), ['B', 'ignite']];
    const late = plays.length - 1;
    let s = plays.slice(0, late).reduce(put, deal(plays));
    // As far as the card that would leave the stack empty.
    for (let next = resolveTop(s, ctx).state; next.stack.length > 0; next = resolveTop(s, ctx).state) s = next;
    const over = resolveTop(put(s, plays[late], late), ctx);
    expect([over.state.stack.length, popups(over.events), ritual.done(over.state, A, B)]).toEqual([s.stack.length, [], false]);
    // Up to five cards were played, but never five lay there at once: no STACK WAR.
    const last = resolveTop(over.state, ctx);
    expect([last.state.stack.length, popups(last.events), ritual.done(last.state, A, B)]).toEqual([0, [ritual.message(A, B)], true]);
  });

  it.each(['Double Cancel Spike', 'Storm Flyer', 'Knowledge Draw'])('%s: its own Cancel takes a card of it, and it happens all the same', (name) => {
    const ritual = RITUALS.find(r => r.name === name)!;
    const s = stackOf(alone(ritual));
    const taken = s.stack[s.stack.findLastIndex(e => e.cardDefId === 'cancel') - 1];
    expect(taken).not.toBe(ritual.under && s.stack[0]);
    const { state, events } = resolveAll(s, ctx);
    expect(state.log).toContain(`Cancel countered ${CARD_DEFS[taken.cardDefId].name}.`);
    expect(ids(player(state, taken.playerId).yard)).toContain(taken.cardInstanceId);
    expect([popups(events), ritual.done(state, A, B)]).toEqual([[ritual.message(A, B)], true]);
  });

  /** The ritual's cards, and a Cancel by the other player on the i-th of them. */
  const cancelled = (ritual: (typeof CARDS)[number]): { plays: Play[]; at: number; by: 'A' | 'B' } => {
    const by = ritual.owner === 'A' ? 'B' : 'A';
    const at = ritual.i + (ritual.under ? 1 : 0);
    return { plays: [...alone(ritual), [by, 'cancel', at]], at, by };
  };
  /** A Grow at its end and the Cancel cast after it are Knowledge Draw, whichever card that one takes. */
  const instead = ({ cards }: Ritual): string[] => (cards[cards.length - 1][1] === 'grow' ? [KNOWLEDGE_DRAW] : []);

  it.each(CARDS)('$name: a Cancel from outside on $which, breaks it', (ritual) => {
    const { plays, at, by } = cancelled(ritual);
    const s = stackOf(plays);
    const { state, events } = resolveAll(s, ctx);
    expect(ids(player(state, s.stack[at].playerId).yard)).toContain(s.stack[at].cardInstanceId);
    expect(ritual.done(state, A, B)).toBe(false);
    expect(popups(events)).toEqual([...instead(ritual), ...(plays.length > 4 ? [stackWar(uidOf[by])] : [])]);
  });

  // A card that the ritual's own Cancel, right over it, has taken by then is not there any more.
  it.each(CARDS.filter(({ cards, i }) => i < cards.length - 1 && cards[i + 1][1] !== 'cancel'))('$name: the same once the cards over $which, have resolved', (ritual) => {
    const { plays, at } = cancelled(ritual);
    const last = plays.length - 1;
    let s = plays.slice(0, last).reduce(put, deal(plays));
    while (s.stack.length - 1 > at) s = resolveTop(s, ctx).state;
    s = put(s, plays[last], last);
    const { state, events } = resolveAll(s, ctx);
    expect(ids(player(state, s.stack[at].playerId).yard)).toContain(s.stack[at].cardInstanceId);
    expect(ritual.done(state, A, B)).toBe(false);
    expect(popups(events)).toEqual(instead(ritual));
  });

  it('a Cancel that is cancelled itself breaks nothing', () => {
    const { state, events } = resolveAll(stackOf([['A', 'grow'], ['B', 'grow'], ['A', 'cancel'], ['B', 'cancel']]), ctx);
    expect(popups(events)).toEqual([ANCIENT_STASIS]);
    expect([owes(state, A), owes(state, B)]).toEqual([false, false]);
    expect([count(state, A, 'landscape'), count(state, B, 'landscape')]).toEqual([7, 7]);
  });

  it.each<[what: string, plays: Play[], message: string, war: 'A' | 'B' | null, drawn: [a: number, b: number]]>([
    // The Cancel takes a card that is none of theirs, so each of the two could happen.
    ['Ancient Stasis, and Knowledge Draw with its second Grow', [['A', 'ignite'], ['A', 'grow'], ['B', 'grow'], ['A', 'cancel', 0]], ANCIENT_STASIS, null, [0, 0]],
    ['Flame Wave, and Knowledge Draw with its Grow', [['A', 'spike'], ['A', 'ignite'], ['B', 'ignite'], ['A', 'grow'], ['B', 'cancel', 0]], flameWave(B), 'B', [0, 1]],
    ['Knowledge Draw, and Flame Wave after it', [['A', 'grow'], ['B', 'cancel'], ['A', 'ignite'], ['B', 'ignite'], ['A', 'grow']], flameWave(B), 'A', [1, 0]],
    ['Knowledge Draw twice', [['A', 'grow'], ['B', 'cancel'], ['A', 'grow'], ['B', 'cancel']], KNOWLEDGE_DRAW, null, [1, 1]],
  ])('one stack makes one ritual at most, the first of the list: %s', (_what, plays, message, war, drawn) => {
    const { state, events } = resolveAll(stackOf(plays), ctx);
    expect(popups(events)).toEqual([message, ...(war ? [stackWar(uidOf[war])] : [])]);
    expect(hands(state, A, B)).toEqual(drawn);
  });

  it('Power Summon needs its Shroon cast first: a being goes onto an empty stack only', () => {
    const plays: Play[] = [['A', 'insect'], ['A', 'shroon'], ['B', 'spike'], ['A', 'grow']];
    const s = put(deal(plays), plays[0], 0);
    expectIllegal(viaReducer(s, A, { t: 'playCard', cardId: 'c1001' }, ctx), /^not while cards are on the stack$/);
    // Cast once that one has resolved, it begins a stack of its own.
    const { state, events } = resolveAll(plays.slice(1).reduce((at, play, i) => put(at, play, i + 1), resolveAll(s, ctx).state), ctx);
    expect(popups(events)).toEqual([powerSummon(A)]);
    expect(count(state, A, 'merfolk')).toBe(1);
  });

  it('five cards at once make it a STACK WAR for whoever casts the last one before the stack is empty, however few are left by then', () => {
    // Five Ignites of A's. Three have resolved when B answers with one, over the two that are left.
    const plays: Play[] = [...Array.from({ length: 5 }, (): Play => ['A', 'ignite']), ['B', 'ignite']];
    let s = plays.slice(0, 5).reduce(put, deal(plays));
    while (s.stack.length > 2) s = resolveTop(s, ctx).state;
    const { state, events } = resolveAll(put(s, plays[5], 5), ctx);
    expect(popups(events)).toEqual([stackWar(B)]);
    expect(hands(state, A, B)).toEqual([0, 1]);
  });

  it('two Flame Waves in one stack, one of each player: the first one alone happens', () => {
    const wave = (who: 'A' | 'B'): Play[] => [[who, 'ignite'], [who, 'ignite'], [who, 'grow']];
    const { state, events } = resolveAll(stackOf([...wave('A'), ...wave('B')]), ctx);
    expect(popups(events)).toEqual([flameWave(B), stackWar(B)]);
    // Each Grow brought a landscape. B has lost one, A none.
    expect([count(state, A, 'landscape'), count(state, B, 'landscape')]).toEqual([7, 6]);
  });

  it.each<[what: string, plays: Play[]]>([
    ['a card between its cards', [['A', 'grow'], ['A', 'ignite'], ['B', 'grow']]],
    ['its cards in another order', [['A', 'ignite'], ['A', 'grow'], ['A', 'ignite']]],
    ['two Grows of one player', [['A', 'grow'], ['A', 'grow']]],
  ])('none with %s', (_what, plays) => {
    const { state, events } = resolveAll(stackOf(plays), ctx);
    expect(popups(events)).toEqual([]);
    // Each Grow has asked its player for a new Ancient, or asks now.
    const asked = [A, B].map(uid => state.log.filter(line => line.startsWith(`${uid} chose a new Ancient`)).length + Number(owes(state, uid)));
    expect(asked).toEqual((['A', 'B'] as const).map(who => plays.filter(([by, defId]) => by === who && defId === 'grow').length));
  });

  it('its cards need not lie there together: one right after the other, until the stack is empty', () => {
    // A's Insect stays at the bottom. Each of the three cards over it has resolved before the next one is cast.
    const plays: Play[] = [['A', 'insect'], ['A', 'ignite'], ['A', 'ignite'], ['A', 'grow']];
    let s = put(deal(plays), plays[0], 0);
    for (const i of [1, 2, 3]) s = resolveTop(put(s, plays[i], i), ctx).state;
    expect(s.stack.map(e => e.cardDefId)).toEqual(['insect']);
    const { state, events } = resolveTop(s, ctx);
    expect(popups(events)).toEqual([flameWave(B)]);
    expect(count(state, B, 'landscape')).toBe(5);
  });

  it('an empty stack ends it: the cards of the next one begin anew', () => {
    const plays: Play[] = [['A', 'ignite'], ['A', 'ignite'], ['A', 'grow']];
    let s = resolveAll(put(deal(plays), plays[0], 0), ctx).state;
    for (const i of [1, 2]) s = put(s, plays[i], i);
    const { state, events } = resolveAll(s, ctx);
    expect(popups(events)).toEqual([]);
    expect(count(state, B, 'landscape')).toBe(6);
  });

});

// Grow: "Search your deck for a landscape and put it in play exhausted. Choose a new Ancient." The owner, 29 Dec 2026: "grow
// didnt resolve when on top of the stack until the entire stack resolved".
describe.each(TABLES)('a Grow does all it says as it resolves ($mode, A is $A)', ({ ctx, A, B }) => {
  const landscapes = (s: GameState): number[] => [count(s, A, 'landscape'), count(s, B, 'landscape')];
  const choosing = (s: GameState): boolean[] => [owes(s, A), owes(s, B)];
  const chosen = (s: GameState, uid: string): string[] =>
    s.log.flatMap(line => (line.startsWith(`${uid} chose a new Ancient: `) ? [line.slice(`${uid} chose a new Ancient: `.length, -1)] : []));
  const choose = (s: GameState, uid: string, defId: string): GameState => ok(viaReducer(s, uid, { t: 'reselectAncient', defId }, ctx));

  it.each([['A', A], ['B', B]])("in %s's turn, over a card that still waits: the landscape, then the choice, and the next card only after it", (_who, turn) => {
    const { stackOf } = tableOf(ctx, A, B, turn);
    const { state } = resolveTop(stackOf([['A', 'ignite'], ['B', 'grow']]), ctx);
    expect([state.stack.map(e => e.cardDefId), landscapes(state), choosing(state)]).toEqual([['ignite'], [6, 7], [false, true]]);
    expect([getPending(state), state.priorityPlayer]).toEqual([{ kind: 'newAncient', actors: [B] }, turn]);
    // Nobody does anything else before it, and the Ignite has not resolved.
    for (const uid of [A, B]) expectIllegal(viaReducer(state, uid, { t: 'passPriority' }, ctx), /new Ancient first$/);
    expect(wp(state, B)).toBe(40 - 3);
    const next = choose(state, B, 'nest_of_swarm');
    expect([player(next, B).ancient?.defId, choosing(next), next.stack.length]).toEqual(['nest_of_swarm', [false, false], 1]);
    expect([getPending(next), wp(next, B)]).toEqual([{ kind: 'stack', actors: [turn] }, 40 - 3]);
    // The new one can be used before the Ignite resolves.
    const { state: end } = resolveTop(next, ctx);
    expect([end.stack.length, wp(end, B), choosing(end)]).toEqual([0, 40 - 3 - 2, [false, false]]);
  });

  it('the new Ancient can be used before the card under the Grow resolves: a Misty Isle stops an Ignite', () => {
    const { stackOf } = tableOf(ctx, A, B);
    const grown = resolveTop(stackOf([['A', 'ignite'], ['B', 'grow']]), ctx).state;
    const passed = pass(choose(grown, B, 'misty_isle'), ctx).state;
    const { state } = resolveAll(ok(viaReducer(passed, B, { t: 'useAncient' }, ctx)), ctx);
    expect(wp(state, B)).toBe(40 - 3);
  });

  it('as the last card of the stack it asks when the stack is empty, as ever', () => {
    const { stackOf } = tableOf(ctx, A, B);
    const { state } = resolveAll(stackOf([['A', 'grow'], ['B', 'ignite']]), ctx);
    expect([state.stack.length, landscapes(state), choosing(state)]).toEqual([0, [7, 6], [true, false]]);
  });

  it('two Grows of one player: a new Ancient for each', () => {
    const { stackOf } = tableOf(ctx, A, B);
    const first = resolveTop(stackOf([['A', 'grow'], ['A', 'grow']]), ctx).state;
    expect([first.stack.length, choosing(first)]).toEqual([1, [true, false]]);
    const second = resolveTop(choose(first, A, 'nest_of_swarm'), ctx).state;
    expect([second.stack.length, player(second, A).ancient?.defId, choosing(second)]).toEqual([0, 'nest_of_swarm', [true, false]]);
    expect(chosen(choose(second, A, 'misty_isle'), A)).toEqual(['Nest of Swarm', 'Misty Isle']);
  });

  it('a Grow that a Cancel takes asks nobody, and the card under it goes on at once', () => {
    const { stackOf } = tableOf(ctx, A, B);
    const { state } = resolveTop(stackOf([['A', 'ignite'], ['B', 'grow'], ['A', 'cancel']]), ctx);
    expect([state.stack.map(e => e.cardDefId), landscapes(state), choosing(state), getPending(state)?.kind]).toEqual([['ignite'], [6, 6], [false, false], 'stack']);
  });

  it('a Grow whose Cancel is cancelled asks as if there had been none', () => {
    const { stackOf } = tableOf(ctx, A, B);
    const saved = resolveTop(stackOf([['A', 'ignite'], ['B', 'grow'], ['A', 'cancel'], ['B', 'cancel']]), ctx).state;
    expect([saved.stack.map(e => e.cardDefId), choosing(saved)]).toEqual([['ignite', 'grow'], [false, false]]);
    const { state } = resolveTop(saved, ctx);
    expect([state.stack.map(e => e.cardDefId), landscapes(state), choosing(state)]).toEqual([['ignite'], [6, 7], [false, true]]);
  });

  describe('beside the Ancient Stasis', () => {
    it('while it lies in the stack neither of its two Grows asks, and once it has happened nobody at all', () => {
      const { stackOf } = tableOf(ctx, A, B);
      let s = stackOf([['A', 'insect'], ['A', 'grow'], ['B', 'grow']]);
      for (const [left, lands] of [[2, [6, 7]], [1, [7, 7]]] as const) {
        s = resolveTop(s, ctx).state;
        expect([s.stack.length, landscapes(s), choosing(s), getPending(s)?.kind]).toEqual([left, lands, [false, false], 'stack']);
        expect(s.log.at(-1)).toMatch(/^No new Ancient yet: /);
      }
      const { state, events } = resolveTop(s, ctx);
      expect([popups(events), choosing(state), [...chosen(state, A), ...chosen(state, B)]]).toEqual([[ANCIENT_STASIS], [false, false], []]);
    });

    it('a Cancel on the upper Grow breaks it: the lower one asks as it resolves', () => {
      const { stackOf } = tableOf(ctx, A, B);
      const broken = resolveTop(stackOf([['A', 'insect'], ['A', 'grow'], ['B', 'grow'], ['A', 'cancel']]), ctx).state;
      expect([broken.stack.map(e => e.cardDefId), choosing(broken)]).toEqual([['insect', 'grow'], [false, false]]);
      const { state } = resolveTop(broken, ctx);
      expect([state.stack.map(e => e.cardDefId), landscapes(state), choosing(state)]).toEqual([['insect'], [7, 6], [true, false]]);
    });

    it('a Cancel on the lower Grow, once the upper one has resolved, breaks it: the choice that waited comes with that Cancel', () => {
      const plays: Play[] = [['A', 'insect'], ['A', 'grow'], ['B', 'grow'], ['B', 'cancel', 1], ['A', 'ignite']];
      const { deal, put } = tableOf(ctx, A, B);
      let s = resolveTop(plays.slice(0, 3).reduce(put, deal(plays)), ctx).state;
      expect([landscapes(s), choosing(s)]).toEqual([[6, 7], [false, false]]);
      // B's Cancel on A's Grow, and A's Ignite over it: while the Cancel only lies there the Stasis is not broken yet.
      s = resolveTop([3, 4].reduce((at, i) => put(at, plays[i], i), s), ctx).state;
      expect([s.stack.map(e => e.cardDefId), choosing(s)]).toEqual([['insect', 'grow', 'cancel'], [false, false]]);
      const { state } = resolveTop(s, ctx);
      expect([state.stack.map(e => e.cardDefId), landscapes(state), choosing(state)]).toEqual([['insect'], [6, 7], [false, true]]);
      const { state: end, events } = resolveAll(state, ctx);
      // B's Grow and B's Cancel, one right after the other, are Knowledge Draw.
      expect([popups(events), choosing(end), chosen(end, B)]).toEqual([[KNOWLEDGE_DRAW], [false, false], ['Misty Isle']]);
    });

    it('that Cancel cancelled: the Stasis holds, and nobody chooses', () => {
      const plays: Play[] = [['A', 'insect'], ['A', 'grow'], ['B', 'grow'], ['B', 'cancel', 1], ['A', 'cancel', 2]];
      const { deal, put } = tableOf(ctx, A, B);
      const s = resolveTop(plays.slice(0, 3).reduce(put, deal(plays)), ctx).state;
      const { state, events } = resolveAll([3, 4].reduce((at, i) => put(at, plays[i], i), s), ctx);
      expect([popups(events), landscapes(state), choosing(state), [...chosen(state, A), ...chosen(state, B)]])
        .toEqual([[ANCIENT_STASIS], [7, 7], [false, false], []]);
    });

    // The owner's bug of 29 Dec 2026 would come back by this way: a Grow that waits for a Stasis it has no part in.
    it.each([
      ['cast right over the two', [['A', 'insect'], ['A', 'grow'], ['B', 'grow'], ['B', 'grow']], 0],
      ['cast once the upper one has resolved', [['A', 'insect'], ['A', 'grow'], ['B', 'grow'], ['B', 'grow']], 1],
      ['with a card between them', [['A', 'grow'], ['B', 'grow'], ['A', 'ignite'], ['B', 'grow']], 0],
      ['of the player who cast the first', [['A', 'insect'], ['A', 'grow'], ['B', 'grow'], ['A', 'grow']], 0],
      ['of that player, once the upper one has resolved', [['A', 'insect'], ['A', 'grow'], ['B', 'grow'], ['A', 'grow']], 1],
    ] as Array<[string, Play[], number]>)('a third Grow, %s, has no part in it: its player chooses as it resolves, and the other two bring nothing', (_when, plays, before) => {
      const { deal, put } = tableOf(ctx, A, B);
      const last = plays.length - 1;
      const by = plays[last][0] === 'A' ? A : B;
      let s = plays.slice(0, last).reduce(put, deal(plays));
      for (let i = 0; i < before; i++) s = resolveTop(s, ctx).state;
      expect(choosing(s)).toEqual([false, false]);
      const under = s.stack.length;
      s = resolveTop(put(s, plays[last], last), ctx).state;
      expect([s.stack.length, choosing(s), getPending(s)]).toEqual([under, [by === A, by === B], { kind: 'newAncient', actors: [by] }]);
      const { state, events } = resolveAll(choose(s, by, 'nest_of_swarm'), ctx);
      expect([popups(events), landscapes(state), chosen(state, by), chosen(state, by === A ? B : A)])
        .toEqual([[ANCIENT_STASIS], by === A ? [8, 7] : [7, 8], ['Nest of Swarm'], []]);
    });

    it('a Cancel on the first of three Grows in turns makes the other two the Stasis, while neither has resolved', () => {
      const { stackOf } = tableOf(ctx, A, B);
      const { state, events } = resolveAll(stackOf([['A', 'grow'], ['B', 'grow'], ['A', 'grow'], ['B', 'cancel', 0]]), ctx);
      expect([popups(events), landscapes(state), chosen(state, A), chosen(state, B)]).toEqual([[ANCIENT_STASIS], [7, 7], [], []]);
    });

    it('a Grow cast once the other one has resolved makes none: each player chooses', () => {
      const plays: Play[] = [['A', 'insect'], ['A', 'grow'], ['B', 'grow']];
      const { deal, put } = tableOf(ctx, A, B);
      const grown = resolveTop(plays.slice(0, 2).reduce(put, deal(plays)), ctx).state;
      expect(choosing(grown)).toEqual([true, false]);
      const { state, events } = resolveAll(put(choose(grown, A, 'nest_of_swarm'), plays[2], 2), ctx);
      expect([popups(events), landscapes(state), chosen(state, A), chosen(state, B)]).toEqual([[], [7, 7], ['Nest of Swarm'], ['Misty Isle']]);
    });

    it('another ritual that comes before it: the choices waited for it, and both come when the stack is empty, the turn player first', () => {
      const { stackOf } = tableOf(ctx, A, B, B);
      let s = stackOf([['A', 'ignite'], ['A', 'ignite'], ['A', 'grow'], ['B', 'grow']]);
      while (s.stack.length > 1) {
        s = resolveTop(s, ctx).state;
        expect(choosing(s)).toEqual([false, false]);
      }
      const { state, events } = resolveTop(s, ctx);
      expect([popups(events), choosing(state), getPending(state)]).toEqual([[flameWave(B)], [true, true], { kind: 'newAncient', actors: [B] }]);
    });
  });
});
