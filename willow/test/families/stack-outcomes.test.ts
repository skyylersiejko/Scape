// What comes of each card of the stack: what the Cancels take when nobody does anything more (engine.ts foreseenPlays),
// and the lines of the window that says it once the stack is empty (screens/board/popups.ts stackLines,
// stackResultPopup; the owner, 24 Dec 2026: two Cancels on the stack, and a player who could not tell what had
// happened). Both are checked against the stack's real resolution, one card at a time, through the whole reducer, local
// and online.
import { describe, expect, it } from 'vitest';
import type { ActionOf, ApplyCtx, GameAction } from '../../src/game/actions/types';
import { CARD_DEFS } from '../../src/game/constants';
import { foreseenPlays } from '../../src/game/engine';
import type { GameEvent } from '../../src/game/events';
import { applyAction } from '../../src/game/reducer';
import { stackLines, stackResultPopup } from '../../src/screens/board/popups';
import type { Seat } from '../../src/screens/board/words';
import type { CardInstance, GameState, PlayerGameState, StackEntry, StackPlay } from '../../src/types';
import { chooseNew, pass, playsOf } from '../lib/stack';
import { MODES, P1, P2, card, deepFreeze, game, ids, lands, ok, player, viaReducer } from './fixtures';

/** A stack entry, as `putOnStack` makes one. */
const entry = (id: string, cardDefId: string, playerId: string, target?: string): StackEntry =>
  ({ id, cardInstanceId: `card-${id}`, cardDefId, playerId, ...(target === undefined ? {} : { target }), paid: 0 });

/** What comes of each play, the last one first: 'Cx takes Cy', 'Cy taken by Cx', 'Cz idle' for a Cancel that takes nothing, 'I resolves'. */
const outcomes = (plays: readonly StackPlay[]): string[] => [...plays].reverse().map(({ id, defId, takenBy }) => {
  if (takenBy !== undefined) return `${id} taken by ${takenBy}`;
  if (defId !== 'cancel') return `${id} resolves`;
  const what = plays.find(p => p.takenBy === id);
  return what ? `${id} takes ${what.id}` : `${id} idle`;
});
/** The same as the engine foresees it for `stack`. `plays`: all since it was last empty, those that have left it too. */
const foreseen = (stack: StackEntry[], plays: StackPlay[] = playsOf(stack)): string[] =>
  outcomes(foreseenPlays(game({ patch: { stack, stackHistoryPlays: plays } })));

describe('foreseenPlays: from the top card down, by the rule of resolveSpellEffect', () => {
  it('nothing on the stack: nothing happens', () => {
    expect(foreseen([])).toEqual([]);
  });

  it('a Cancel on a Cancel (N20.5): the upper one takes the lower one, and the card under them resolves', () => {
    // Willow's Grow; the player's Cancel on it; Willow's Cancel on that Cancel.
    const stack = [entry('grow', 'grow', P2), entry('c1', 'cancel', P1, 'grow'), entry('c2', 'cancel', P2, 'c1')];
    expect(foreseen(stack)).toEqual(['c2 takes c1', 'c1 taken by c2', 'grow resolves']);
  });

  it('a chain of three Cancels: every other one takes the one under it, and the Spike goes', () => {
    const stack = [
      entry('spike', 'spike', P1, 'opponent'), entry('c1', 'cancel', P2, 'spike'), entry('c2', 'cancel', P1, 'c1'), entry('c3', 'cancel', P2, 'c2'),
    ];
    expect(foreseen(stack)).toEqual(['c3 takes c2', 'c2 taken by c3', 'c1 takes spike', 'spike taken by c1']);
  });

  it('two Cancels on one card: the upper one takes it, and the lower one finds it gone', () => {
    const stack = [entry('ignite', 'ignite', P1, 'opponent'), entry('c1', 'cancel', P2, 'ignite'), entry('c2', 'cancel', P2, 'ignite')];
    expect(foreseen(stack)).toEqual(['c2 takes ignite', 'c1 idle', 'ignite taken by c2']);
  });

  it('a Cancel aimed at a card that has left the stack does nothing; the cards around it resolve', () => {
    const stack = [entry('ignite', 'ignite', P1, 'opponent'), entry('c1', 'cancel', P2, 'gone'), entry('insect', 'insect', P1)];
    expect(foreseen(stack)).toEqual(['insect resolves', 'c1 idle', 'ignite resolves']);
  });

  it('a card that has resolved is told with the others, and nothing but takenBy is added to a play', () => {
    const stack = [entry('spike', 'spike', P1, 'opponent'), entry('c1', 'cancel', P2, 'spike')];
    const plays = playsOf([...stack, entry('insect', 'insect', P1)]);
    expect(foreseen(stack, plays)).toEqual(['insect resolves', 'c1 takes spike', 'spike taken by c1']);
    expect(foreseenPlays(game({ patch: { stack, stackHistoryPlays: plays } }))).toEqual([{ ...plays[0], takenBy: 'c1' }, plays[1], plays[2]]);
  });

  it('a card that a Cancel has taken stays taken by that one: another Cancel, still on the stack, that was aimed at it too takes nothing', () => {
    // The stack of two Cancels on one card, once the upper one has resolved.
    const [ignite, c1, c2] = [entry('ignite', 'ignite', P1, 'opponent'), entry('c1', 'cancel', P2, 'ignite'), entry('c2', 'cancel', P2, 'ignite')];
    const plays = playsOf([ignite, c1, c2]).map(p => (p.id === 'ignite' ? { ...p, takenBy: 'c2' } : p));
    expect(foreseen([c1], plays)).toEqual(['c2 takes ignite', 'c1 idle', 'ignite taken by c2']);
  });
});

/** A small seeded generator, so that every run builds the same stacks. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Both players pass until the stack is empty, and choose the new Ancients on the way: every state before one of these passes, and what the last one brought. */
function passedOut(s: GameState, ctx: ApplyCtx): { states: GameState[]; state: GameState; events: GameEvent[] } {
  const states = [s];
  for (;;) {
    const { state, events } = pass(deepFreeze(states[states.length - 1]), ctx);
    if (state.stack.length === 0) return { states, state, events };
    states.push(chooseNew(state, ctx).state);
  }
}

/** `plays` without the mark that a Grow gets when its player is asked for the new Ancient: what became of the card stays the same. */
const untouched = (plays: readonly StackPlay[]): StackPlay[] => plays.map(({ asked: _, ...play }) => play);

/** What came of the cards of the stack, read off the stack itself: a card that left it under another one was taken by that one. */
function cameOf(states: readonly GameState[], end: GameState): StackPlay[] {
  const takenBy = new Map<string, string>();
  states.forEach(({ stack }, i) => {
    const left = new Set((states[i + 1] ?? end).stack.map(e => e.id));
    if (left.size < stack.length) for (const e of stack.slice(0, -1)) if (!left.has(e.id)) takenBy.set(e.id, stack[stack.length - 1].id);
  });
  return playsOf(states[0].stack).map(p => (takenBy.has(p.id) ? { ...p, takenBy: takenBy.get(p.id) } : p));
}

/** The log lines that the outcomes give, in their order: a Cancel that takes a card says so; every card that is not taken resolves. */
function expectedLines(plays: readonly StackPlay[]): string[] {
  return [...plays].reverse().flatMap(({ id, defId, takenBy }) => {
    if (takenBy !== undefined) return [];
    const what = plays.find(p => p.takenBy === id);
    return [...(what ? [`Cancel countered ${CARD_DEFS[what.defId].name}.`] : []), `${CARD_DEFS[defId].name} resolved.`];
  });
}
const RESOLUTION = /^(Cancel countered \w+\.|\w+ resolved\.)$/;

/** Each player's own screen of a game against the other one. */
const seatOf = (uid: string): Seat => ({ uid, opponent: 'Willow', online: false });
/** The window's lines about them, for `me`. Every Ignite and Spike is aimed at the other player of its caster. */
function expectedWindow(plays: readonly StackPlay[], me: string): string[] {
  const owned = ({ playerId, defId }: StackPlay): string => `${playerId === me ? 'your' : "Willow's"} ${CARD_DEFS[defId].name}`;
  const words = (p: StackPlay): string => {
    const by = plays.find(({ id }) => id === p.takenBy);
    if (by) return `was countered by ${owned(by)}`;
    if (p.defId !== 'cancel') return p.target === undefined ? 'resolved' : `resolved → ${p.playerId === me ? 'Willow' : 'You'}`;
    const what = plays.find(({ takenBy }) => takenBy === p.id);
    return what ? `countered ${owned(what)}` : 'did nothing: what it was aimed at was gone';
  };
  return plays.map((p, i) => `${i + 1} · ${owned(p).replace('your', 'Your')} ${words(p)}.`).reverse();
}

describe.each(MODES)('foreseenPlays and the window against the real resolution (%s)', (_mode, ctx) => {
  // P1 holds an Ignite and a Grow, P2 a Spike: each non-Cancel name once on a stack, so "Cancel countered X" names
  // the card. Six Cancels each, plenty of WP, few landscapes (no ten from two Grows), empty yards (no 5-yard ritual).
  const start = (): GameState => game({
    p1: {
      willPower: 80, battlefield: lands(P1, 3), deck: Array.from({ length: 8 }, (_, i) => card(`c${180 + i}`, 'landscape')),
      hand: [card('c101', 'ignite'), card('c102', 'grow'), ...Array.from({ length: 6 }, (_, i) => card(`c${110 + i}`, 'cancel'))],
    },
    p2: {
      willPower: 80, battlefield: lands(P2, 3), deck: Array.from({ length: 8 }, (_, i) => card(`c${280 + i}`, 'landscape')),
      hand: [card('c201', 'spike'), ...Array.from({ length: 6 }, (_, i) => card(`c${210 + i}`, 'cancel'))],
    },
  });
  /** A stack of up to `size` cards, cast in turn, each Cancel at a card on the stack chosen at random. */
  const built = (random: () => number, size: number): GameState => {
    const pickOf = <T>(xs: readonly T[]): T => xs[Math.floor(random() * xs.length)];
    let s = start();
    for (let k = 0; k < size; k++) {
      // Whoever has cast a card passes, and the other one casts the next.
      if (k > 0) s = ok(viaReducer(s, s.priorityPlayer, { t: 'passPriority' }, ctx));
      const uid = s.priorityPlayer;
      const hand = player(s, uid).hand;
      const moves: GameAction[] = [
        ...hand.filter(c => c.defId !== 'cancel').map((c): GameAction => (
          c.defId === 'grow' ? { t: 'playCard', cardId: c.id } : { t: 'playCard', cardId: c.id, target: 'opponent' })),
        ...(s.stack.length > 0 && hand.some(c => c.defId === 'cancel')
          ? s.stack.map((e): GameAction => ({ t: 'playCard', cardId: hand.find(c => c.defId === 'cancel')!.id, target: e.id }))
          : []),
      ];
      if (moves.length === 0) break;
      s = ok(viaReducer(s, uid, pickOf(moves), ctx));
    }
    return s;
  };
  /** 120 stacks of two to six cards, the states in which their cards resolve, and what came of each card. */
  const stacks = () => {
    const out = [];
    for (let seed = 1; out.length < 120; seed++) {
      const random = mulberry32(seed);
      const before = built(random, 2 + Math.floor(random() * 5));
      if (before.stack.length < 2) continue;
      const { states, state } = passedOut(before, ctx);
      const which = `seed ${seed}: ${before.stack.map(e => `${e.cardDefId}@${e.target ?? '-'}`).join(' | ')}`;
      out.push({ which, before, states, state, came: cameOf(states, state) });
    }
    return out;
  };

  it('120 stacks of two to six cards: what is foreseen when the last card has been cast is what comes', () => {
    for (const { which, before, state, came } of stacks()) {
      expect(foreseenPlays(before), which).toEqual(came);
      expect(state.log.slice(before.log.length).filter(line => RESOLUTION.test(line)), which).toEqual(expectedLines(foreseenPlays(before)));
    }
  });

  it('the same stacks: nobody casts anything more, so it stays the same while the cards resolve, and the window says it to both players', () => {
    for (const { which, states, came } of stacks()) {
      for (const on of states) expect(untouched(foreseenPlays(on)), `${which}, ${on.stack.length} left`).toEqual(came);
      for (const uid of [P1, P2]) expect(stackLines(states[states.length - 1], seatOf(uid)), which).toEqual(expectedWindow(came, uid));
    }
  });
});

describe.each(MODES)('the lines of the window (%s)', (_mode, ctx) => {
  const ME = seatOf(P1);
  const top = (s: GameState): string => s.stack[s.stack.length - 1].id;
  const ENTITIES: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" };
  /** The text of each item of the window's lists, as the player reads it. */
  const popupText = (html: string): string[] => [...html.matchAll(/<li[^>]*>(.*?)<\/li>/g)]
    .map(m => m[1].replace(/<[^>]+>/g, '').replace(/&(amp|lt|gt|quot|#39);/g, e => ENTITIES[e]).trim());
  const cast = (s: GameState, uid: string, how: Omit<ActionOf<'playCard'>, 't'>): GameState => {
    const mine = s.priorityPlayer === uid ? s : ok(viaReducer(s, s.priorityPlayer, { t: 'passPriority' }, ctx));
    return ok(viaReducer(mine, uid, { t: 'playCard', ...how }, ctx));
  };
  /** The window after a move that has left the stack empty: `before` it, and the state and events that it brought. */
  const shown = (before: GameState, { state, events }: { state: GameState; events: readonly GameEvent[] }) => {
    const log = events.flatMap(e => (e.k === 'log' ? e.lines : []));
    const said = events.flatMap(e => (e.k === 'popup' ? [e.message] : []));
    const html = stackResultPopup(before, state, ME, said, log);
    return { before, state, log, title: /THE STACK [A-Z ]+/.exec(html)![0], window: popupText(html) };
  };
  /** The move with which the last card resolves, as the screen hears of it, and the window it opens. */
  const resolved = (s: GameState) => {
    const { states, state, events } = passedOut(s, ctx);
    return shown(states[states.length - 1], { state, events });
  };

  it('a Cancel on a Cancel: who countered what, and the card under them, numbered in the order they were cast', () => {
    // P2's turn: P2's Ignite at P1; P1's Cancel on it; P2's Cancel on that one.
    let s = game({
      turn: P2,
      p1: { willPower: 20, hand: [card('c101', 'cancel')], battlefield: lands(P1, 4) },
      p2: { willPower: 20, hand: [card('c201', 'ignite'), card('c202', 'cancel')], battlefield: lands(P2, 4) },
    });
    s = cast(s, P2, { cardId: 'c201', target: 'opponent' });
    s = cast(s, P1, { cardId: 'c101', target: top(s) });
    s = cast(s, P2, { cardId: 'c202', target: top(s) });
    const lines = [
      "3 · Willow's Cancel countered your Cancel.",
      "2 · Your Cancel was countered by Willow's Cancel.",
      "1 · Willow's Ignite resolved → You.",
    ];
    const { before, window } = resolved(s);
    expect(before.stack.map(e => e.cardDefId)).toEqual(['ignite']);
    expect(stackLines(before, ME)).toEqual(lines);
    expect(window).toEqual(lines);
  });

  it('two Cancels on one card: the upper one countered it, and the lower one did nothing', () => {
    // P2's turn: P2's Ignite at P1, and both of P1's Cancels on it.
    let s = game({
      turn: P2,
      p1: { willPower: 20, hand: [card('c101', 'cancel'), card('c102', 'cancel')], battlefield: lands(P1, 4) },
      p2: { willPower: 20, hand: [card('c201', 'ignite')], battlefield: lands(P2, 4) },
    });
    s = cast(s, P2, { cardId: 'c201', target: 'opponent' });
    const ignite = top(s);
    for (const cardId of ['c101', 'c102']) s = cast(s, P1, { cardId, target: ignite });
    expect(stackLines(resolved(s).before, ME)).toEqual([
      "3 · Your Cancel countered Willow's Ignite.",
      '2 · Your Cancel did nothing: what it was aimed at was gone.',
      "1 · Willow's Ignite was countered by your Cancel.",
    ]);
  });

  it('a being that one of the cards has killed by then is still named as what it was aimed at', () => {
    // P1's turn: P1's Grow, and over it P1's Spike at P2's Pondus.
    let s = game({
      p1: { willPower: 20, hand: [card('c101', 'grow'), card('c102', 'spike')], battlefield: lands(P1, 4), deck: [card('c180', 'landscape')] },
      p2: { willPower: 20, battlefield: [...lands(P2, 4), card('c220', 'pondus')] },
    });
    s = cast(s, P1, { cardId: 'c101' });
    s = cast(s, P1, { cardId: 'c102', target: 'c220' });
    const { before } = resolved(s);
    expect(ids(player(before, P2).yard)).toEqual(['c220']);
    expect(stackLines(before, ME)).toEqual(["2 · Your Spike resolved → Willow's Pondus.", '1 · Your Grow resolved.']);
  });

  it('a stack ritual: the window says it after the cards', () => {
    // P2's turn: P2's Grow, and P1's Cancel on it.
    let s = game({
      turn: P2,
      p1: { willPower: 20, hand: [card('c101', 'cancel')], battlefield: lands(P1, 4), deck: [card('c180', 'landscape')] },
      p2: { willPower: 20, hand: [card('c201', 'grow')], battlefield: lands(P2, 4), deck: [card('c280', 'landscape')] },
    });
    s = cast(s, P2, { cardId: 'c201' });
    s = cast(s, P1, { cardId: 'c101', target: top(s) });
    expect(resolved(s).window).toEqual([
      "2 · Your Cancel countered Willow's Grow.",
      "1 · Willow's Grow was countered by your Cancel.",
      'KNOWLEDGE DRAW: each player draws a card.',
    ]);
  });

  it('a zero on the way: the cards still under it left the stack without resolving, and the window says why', () => {
    // P1's turn, P1 at 1 WP: P1's Grow; P2's Ignite at P1 on top of it. The Ignite brings P1 to 0: the Grow goes.
    let s = game({
      p1: { willPower: 4, hand: [card('c101', 'grow')], battlefield: lands(P1, 4), deck: [card('c180', 'landscape')] },
      p2: { willPower: 20, hand: [card('c201', 'ignite')], battlefield: lands(P2, 4) },
    });
    s = cast(s, P1, { cardId: 'c101' });
    s = cast(s, P2, { cardId: 'c201', target: 'opponent' });
    expect(player(s, P1).willPower).toBe(1);
    const { before, log, title, window } = resolved(s);
    expect(title).toBe('THE STACK RESOLVED'); // the Ignite did
    const cut = log.find(line => line.includes('the stack is emptied'));
    expect(cut).toBe(`⚡ ${P1} hit 0 WP: the stack is emptied (1 card to the yard).`);
    expect(stackLines(before, ME, 1)).toEqual([
      "2 · Willow's Ignite resolved → You.",
      '1 · Your Grow went to the yard without resolving.',
    ]);
    expect(window).toEqual([
      "2 · Willow's Ignite resolved → You.",
      '1 · Your Grow went to the yard without resolving.',
      'You hit 0 WP: the stack is emptied (1 card to the yard).',
    ]);
    // A card cast from the yard leaves the game instead.
    const studied = { ...before, stack: before.stack.map((e, i) => (i === 0 ? { ...e, studied: true } : e)) };
    expect(stackLines(studied, ME, 1)[1]).toBe('1 · Your Grow was exiled without resolving.');
  });

  it('a zero with a Cancel on both sides of it: the one that had resolved countered its card, the one still there did not', () => {
    // P2's turn, P1 at 7 WP: P2's Ignite; P1's Cancel on it; P2's second Ignite; P1's Grow; P2's Cancel on the Grow.
    let s = game({
      turn: P2,
      p1: { willPower: 7, hand: [card('c101', 'cancel'), card('c102', 'grow')], battlefield: lands(P1, 4), deck: [card('c180', 'landscape')] },
      p2: { willPower: 20, hand: [card('c201', 'ignite'), card('c202', 'ignite'), card('c203', 'cancel')], battlefield: lands(P2, 4) },
    });
    s = cast(s, P2, { cardId: 'c201', target: 'opponent' });
    s = cast(s, P1, { cardId: 'c101', target: top(s) });
    s = cast(s, P2, { cardId: 'c202', target: 'opponent' });
    s = cast(s, P1, { cardId: 'c102' });
    s = cast(s, P2, { cardId: 'c203', target: top(s) });
    expect(resolved(s).window).toEqual([
      "5 · Willow's Cancel countered your Grow.",
      "4 · Your Grow was countered by Willow's Cancel.",
      "3 · Willow's Ignite resolved → You.",
      '2 · Your Cancel went to the yard without resolving.',
      "1 · Willow's Ignite went to the yard without resolving.",
      'You hit 0 WP: the stack is emptied (2 cards to the yard).',
    ]);
  });

  describe('a zero that no card of the stack brought: none of them has resolved', () => {
    /** P2's turn: P2's Ignite at P1, P1's Ignite at P2 over it, and P2 to act. P1 holds an Ignite, so a zero of theirs opens a final blow. */
    const table = (willPower: number, theirs: Partial<PlayerGameState>): GameState => {
      let s = game({
        turn: P2,
        p1: { willPower, hand: [card('c101', 'ignite'), card('c102', 'ignite')], battlefield: lands(P1, 4) },
        p2: { willPower: 3, hand: [card('c201', 'ignite')], battlefield: lands(P2, 4), ...theirs },
      });
      s = cast(s, P2, { cardId: 'c201', target: 'opponent' });
      s = cast(s, P1, { cardId: 'c101', target: 'opponent' });
      return ok(viaReducer(s, P1, { t: 'passPriority' }, ctx));
    };
    const does = (before: GameState, uid: string, a: GameAction) => {
      const r = applyAction(deepFreeze(before), uid, a, ctx);
      if (!r.ok) throw new Error(r.reason);
      return shown(before, r);
    };

    it("Willow's Smoldering Volcano", () => {
      const { state, title, window } = does(table(4, { ancient: card('c250', 'smoldering_volcano') }), P2, { t: 'useAncient', target: 'opponent' });
      expect([player(state, P1).willPower, state.finalBlow?.uid, state.stack]).toEqual([0, P1, []]);
      expect(title).toBe('THE STACK WAS EMPTIED');
      expect(window).toEqual([
        '2 · Your Ignite went to the yard without resolving.',
        "1 · Willow's Ignite went to the yard without resolving.",
        'You hit 0 WP: the stack is emptied (2 cards to the yard).',
      ]);
    });

    it('the price of Study: the card from the yard was on the stack as well, and leaves the game', () => {
      // P1's turn: P1's Ignite at Willow waits, and P1 studies a Grow with their last 6 Will-Power.
      let s = game({
        p1: { willPower: 7, hand: [card('c101', 'ignite'), card('c102', 'ignite')], battlefield: [...lands(P1, 2), card('c120', 'pondus')], yard: [card('c130', 'grow')] },
        p2: { willPower: 2, battlefield: lands(P2, 4) },
      });
      s = cast(s, P1, { cardId: 'c101', target: 'opponent' });
      const { state, title, window } = does(s, P1, { t: 'study', yardSpellId: 'c130', sacrificeIds: ['c120'] });
      expect([player(state, P1).willPower, state.finalBlow?.uid, state.stack]).toEqual([0, P1, []]);
      expect(title).toBe('THE STACK WAS EMPTIED');
      // The Study first, then what its price did.
      expect(window).toEqual([
        '2 · Your Grow was exiled without resolving.',
        '1 · Your Ignite went to the yard without resolving.',
        'STUDY: You take 6 damage for casting Grow from the yard. The card leaves the game afterwards.',
        'You hit 0 WP: the stack is emptied (2 cards).',
      ]);
    });
  });

  describe('what an Ignite or a Spike did, when it did not hit what it was aimed at', () => {
    /** P1's turn: P1's spell at Willow's `target`, over P1's Grow if `under`. */
    const aimed = (defId: string, battlefield: CardInstance[], target: string, under: boolean): GameState => {
      let s = game({
        p1: { willPower: 20, hand: [card('c101', defId), card('c102', 'grow')], battlefield: lands(P1, 4), deck: [card('c180', 'landscape')] },
        p2: { willPower: 20, battlefield: [...lands(P2, 4), ...battlefield] },
      });
      if (under) s = cast(s, P1, { cardId: 'c102' });
      return cast(s, P1, { cardId: 'c101', target });
    };
    const three = () => [card('c220', 'insect'), card('c221', 'insect'), card('c222', 'insect')];

    it.each([false, true])('Three of a Name: it spared the one it was aimed at and hit the others (a card under it: %s)', (under) => {
      const { state, window } = resolved(aimed('ignite', three(), 'c221', under));
      expect(player(state, P2).battlefield.filter(c => c.defId === 'insect').map(c => c.id)).toEqual(['c221']);
      expect(window[0]).toBe(`${under ? 2 : 1} · Your Ignite spared Willow's Insect and hit all the others with that name.`);
      // The message comes with the move in which it resolves.
      expect(window.includes('THREE OF A NAME: the Insect aimed at takes no damage, and the 2 others beside it take 2 each.')).toBe(!under);
    });

    it('its target was gone', () => {
      // Two Ignites at the one Insect: the upper one kills it.
      let s = game({
        p1: { willPower: 20, hand: [card('c101', 'ignite'), card('c102', 'ignite')], battlefield: lands(P1, 4) },
        p2: { willPower: 20, battlefield: [...lands(P2, 4), card('c220', 'insect')] },
      });
      for (const cardId of ['c101', 'c102']) s = cast(s, P1, { cardId, target: 'c220' });
      expect(resolved(s).window).toEqual([
        "2 · Your Ignite resolved → Willow's Insect.",
        '1 · Your Ignite did nothing: what it was aimed at was gone.',
      ]);
    });

    it.each([false, true])('nothing deals damage this turn (a card under it: %s)', (under) => {
      const s = aimed('spike', [card('c220', 'pondus')], 'c220', under);
      const { state, window } = resolved({ ...s, mistTurn: s.turnNumber });
      expect(player(state, P2).battlefield.at(-1)!.counters).toBe(0);
      expect(window[0]).toBe(`${under ? 2 : 1} · Your Spike did nothing: nothing deals damage this turn.`);
    });
  });
});
