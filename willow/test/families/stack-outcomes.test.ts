// What each card of the stack does as it resolves (engine.ts stackOutcomes), and the lines of the window that says it
// after the stack has resolved (screens/board/popups.ts stackLines, stackResultPopup; the owner, 24 Dec 2026: two
// Cancels on the stack, and a player who could not tell what had happened). The outcomes are checked against the
// stack's real resolution through the whole reducer, local and online.
import { describe, expect, it } from 'vitest';
import type { ApplyCtx, GameAction } from '../../src/game/actions/types';
import { CARD_DEFS } from '../../src/game/constants';
import { stackOutcomes, type StackOutcome } from '../../src/game/engine';
import type { GameEvent } from '../../src/game/events';
import { applyAction } from '../../src/game/reducer';
import { stackLines, stackResultPopup } from '../../src/screens/board/popups';
import type { Seat } from '../../src/screens/board/words';
import type { GameState, StackEntry } from '../../src/types';
import { MODES, P1, P2, card, deepFreeze, game, lands, ok, player, viaReducer } from './fixtures';

/** A stack entry, as `putOnStack` makes one. */
const entry = (id: string, cardDefId: string, playerId: string, target?: string): StackEntry =>
  ({ id, cardInstanceId: `card-${id}`, cardDefId, playerId, ...(target === undefined ? {} : { target }), paid: 0 });
/** An outcome as the ids of its entries: 'Cx takes Cy', 'Cy taken by Cx', 'Cz idle', 'I resolves'. */
const said = (o: StackOutcome): string => {
  switch (o.k) {
    case 'taken': return `${o.entry.id} taken by ${o.by.id}`;
    case 'takes': return `${o.entry.id} takes ${o.what.id}`;
    case 'idle': return `${o.entry.id} idle`;
    case 'resolves': return `${o.entry.id} resolves`;
  }
};
const outcomes = (stack: StackEntry[]): string[] => stackOutcomes(stack).map(said);

describe('stackOutcomes: the top card first, by the rule of resolveSpellEffect', () => {
  it('nothing on the stack: nothing happens', () => {
    expect(outcomes([])).toEqual([]);
  });

  it('a Cancel on a Cancel (N20.5): the upper one takes the lower one, and the card under them resolves', () => {
    // Willow's Grow; the player's Cancel on it; Willow's Cancel on that Cancel.
    const stack = [entry('grow', 'grow', P2), entry('c1', 'cancel', P1, 'grow'), entry('c2', 'cancel', P2, 'c1')];
    expect(outcomes(stack)).toEqual(['c2 takes c1', 'c1 taken by c2', 'grow resolves']);
  });

  it('a chain of four Cancels: every other one takes the one under it, and the Spike goes', () => {
    const stack = [
      entry('spike', 'spike', P1, 'opponent'), entry('c1', 'cancel', P2, 'spike'), entry('c2', 'cancel', P1, 'c1'), entry('c3', 'cancel', P2, 'c2'),
    ];
    expect(outcomes(stack)).toEqual(['c3 takes c2', 'c2 taken by c3', 'c1 takes spike', 'spike taken by c1']);
  });

  it('two Cancels on one card: the upper one takes it, and the lower one finds it gone', () => {
    const stack = [entry('ignite', 'ignite', P1, 'opponent'), entry('c1', 'cancel', P2, 'ignite'), entry('c2', 'cancel', P2, 'ignite')];
    expect(outcomes(stack)).toEqual(['c2 takes ignite', 'c1 idle', 'ignite taken by c2']);
  });

  it('a Cancel aimed at a card that has left the stack does nothing; the cards around it resolve', () => {
    const stack = [entry('ignite', 'ignite', P1, 'opponent'), entry('c1', 'cancel', P2, 'gone'), entry('insect', 'insect', P1)];
    expect(outcomes(stack)).toEqual(['insect resolves', 'c1 idle', 'ignite resolves']);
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

/** The player with priority passes, then the other: the stack resolves. The second pass's state and events. */
function bothPass(s: GameState, ctx: ApplyCtx): { state: GameState; events: GameEvent[] } {
  const once = ok(viaReducer(s, s.priorityPlayer, { t: 'passPriority' }, ctx));
  const r = applyAction(deepFreeze(once), once.priorityPlayer, deepFreeze({ t: 'passPriority' }), ctx);
  if (!r.ok) throw new Error(`expected a legal pass, got illegal: ${r.reason}`);
  return { state: r.state, events: r.events };
}

/** The log lines that the outcomes give, in their order: a Cancel that takes a card says so; every card that is not taken resolves. */
function expectedLines(stack: readonly StackEntry[]): string[] {
  return stackOutcomes(stack).flatMap(o => {
    const name = CARD_DEFS[o.entry.cardDefId].name;
    if (o.k === 'taken') return [];
    if (o.k === 'takes') return [`Cancel countered ${CARD_DEFS[o.what.cardDefId].name}.`, `${name} resolved.`];
    return [`${name} resolved.`];
  });
}
const RESOLUTION = /^(Cancel countered \w+\.|\w+ resolved\.)$/;

describe.each(MODES)('stackOutcomes against the real resolution (%s)', (_mode, ctx) => {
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

  it('120 stacks of two to six cards, cast in turn, each Cancel at a card on the stack chosen at random', () => {
    let checked = 0;
    for (let seed = 1; checked < 120; seed++) {
      const random = mulberry32(seed);
      const pickOf = <T>(xs: readonly T[]): T => xs[Math.floor(random() * xs.length)];
      let s = start();
      const size = 2 + Math.floor(random() * 5);
      for (let k = 0; k < size; k++) {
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
      if (s.stack.length < 2) continue;
      const before = s;
      const { state } = bothPass(before, ctx);
      expect(state.stack, `seed ${seed}`).toEqual([]);
      const lines = state.log.slice(before.log.length).filter(line => RESOLUTION.test(line));
      expect(lines, `seed ${seed}: ${before.stack.map(e => `${e.cardDefId}@${e.target ?? '-'}`).join(' | ')}`).toEqual(expectedLines(before.stack));
      checked++;
    }
  });
});

describe.each(MODES)('the lines of the window (%s)', (_mode, ctx) => {
  const ME: Seat = { uid: P1, opponent: 'Willow', online: false };
  const top = (s: GameState): string => s.stack[s.stack.length - 1].id;
  const ENTITIES: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" };
  /** The text of each item of the window's lists, as the player reads it. */
  const popupText = (html: string): string[] => [...html.matchAll(/<li>(.*?)<\/li>/g)]
    .map(m => m[1].replace(/<[^>]+>/g, '').replace(/&(amp|lt|gt|quot|#39);/g, e => ENTITIES[e]).trim());

  it('a Cancel on a Cancel: who took what, and the card under them, numbered as the pile numbers them', () => {
    // P2's turn: P2's Ignite at P1; P1's Cancel on it; P2's Cancel on that one.
    const s0 = game({
      turn: P2,
      p1: { willPower: 20, hand: [card('c101', 'cancel')], battlefield: lands(P1, 4) },
      p2: { willPower: 20, hand: [card('c201', 'ignite'), card('c202', 'cancel')], battlefield: lands(P2, 4) },
    });
    let s = ok(viaReducer(s0, P2, { t: 'playCard', cardId: 'c201', target: 'opponent' }, ctx));
    s = ok(viaReducer(s, P1, { t: 'playCard', cardId: 'c101', target: top(s) }, ctx));
    s = ok(viaReducer(s, P2, { t: 'playCard', cardId: 'c202', target: top(s) }, ctx));
    expect(stackLines(s, ME)).toEqual([
      "3 · Willow's Cancel took your Cancel.",
      "2 · Your Cancel did nothing: Willow's Cancel took it.",
      "1 · Willow's Ignite resolved → You.",
    ]);
  });

  it('a zero on the way: the cards still under it left the stack without resolving, and the window says why', () => {
    // P1's turn, P1 at 1 WP: P1's Grow; P2's Ignite at P1 on top of it. The Ignite brings P1 to 0: the Grow goes.
    const s0 = game({
      p1: { willPower: 4, hand: [card('c101', 'grow')], battlefield: lands(P1, 4), deck: [card('c180', 'landscape')] },
      p2: { willPower: 20, hand: [card('c201', 'ignite')], battlefield: lands(P2, 4) },
    });
    let s = ok(viaReducer(s0, P1, { t: 'playCard', cardId: 'c101' }, ctx));
    s = ok(viaReducer(s, P2, { t: 'playCard', cardId: 'c201', target: 'opponent' }, ctx));
    expect(player(s, P1).willPower).toBe(1);
    const before = s;
    const { state, events } = bothPass(before, ctx);
    const log = events.flatMap(e => (e.k === 'log' ? e.lines : []));
    const cut = log.find(line => line.includes('the stack is emptied'));
    expect(cut).toBe(`⚡ ${P1} hit 0 WP: the stack is emptied (1 card to the yard).`);
    expect(stackLines(before, ME, 1)).toEqual([
      "2 · Willow's Ignite resolved → You.",
      '1 · Your Grow went to the yard without resolving.',
    ]);
    const said = events.flatMap(e => (e.k === 'popup' ? [e.message] : []));
    expect(popupText(stackResultPopup(before, state, ME, said, log))).toEqual([
      "2 · Willow's Ignite resolved → You.",
      '1 · Your Grow went to the yard without resolving.',
      'You hit 0 WP: the stack is emptied (1 card to the yard).',
    ]);
    // A card cast from the yard leaves the game instead.
    const studied = { ...before, stack: before.stack.map((e, i) => (i === 0 ? { ...e, studied: true } : e)) };
    expect(stackLines(studied, ME, 1)[1]).toBe('1 · Your Grow was exiled without resolving.');
  });
});
