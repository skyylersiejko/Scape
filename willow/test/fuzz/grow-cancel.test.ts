// Every order in which a few Grows and Cancels, and at most one Ignite, Spike or being, can be cast and resolve: each one
// is played through the real reducer and through a second account of the rules (lib/grow-cancel-model.ts), and after every
// single move, a pass too, the two have to say the same. In either player's turn, online and against Willow.
// (The owner, 29 Dec 2026: "i would test out the relationship between grow and cancel and make sure everything works".)
//
// By default a short part of it runs, orders of up to three cards. After a change to the stack, all of them, 4.3 million,
// in parts side by side: GC_FULL=1 GC_PART=1/8 npx vitest run test/fuzz/grow-cancel.test.ts, and so on to 8/8.
import { describe, expect, it } from 'vitest';
import type { GameAction } from '../../src/game/actions/types';
import { applyAction } from '../../src/game/reducer';
import { asked, choose, SEATS, type Seat } from './lib/grow-cancel-model';
import { begin, chooseMove, ctxOf, move, movesOf, UID, type Both, type Difference, type Table } from './lib/grow-cancel-game';
import { inHand, inWords, NOTHING_USED, stepsAt, usedAfter, type Span, type Step, type Used } from './lib/grow-cancel-orders';

const FULL = process.env.GC_FULL === '1';
const [PART, PARTS] = (process.env.GC_PART ?? '1/1').split('/').map(Number);

interface Task {
  readonly name: string;
  readonly table: Omit<Table, 'turn' | 'online'>;
  readonly span: Span;
  /** The cards of the short run, 2 where nothing is said. */
  readonly short?: number;
  /** At every place the moves are tried too that the rules refuse. */
  readonly refusals?: boolean;
}

const SPELL_OR_BEING = ['ignite', 'spike', 'insect'];
const four: Span = { cards: 4, others: 1, other: SPELL_OR_BEING };
const STEPS = [
  { phase: 'draw', combatStep: 'none' }, { phase: 'combat', combatStep: 'pre' }, { phase: 'combat', combatStep: 'attacked' },
  { phase: 'combat', combatStep: 'pre-damage' }, { phase: 'combat', combatStep: 'after' }, { phase: 'end', combatStep: 'none' },
] as const;
const FEW_WP = [1, 3, 4, 6, 7, 9].flatMap((a) => [1, 3, 4, 6, 7, 9].map((b) => ({ a, b })));

const TASKS: readonly Task[] = [
  { name: 'every order', table: {}, span: { cards: 5, others: 1, other: SPELL_OR_BEING }, short: 3 },
  { name: 'with the 25 WP of a real start', table: { wp: { a: 25, b: 25 } }, span: { cards: 5, others: 1, other: SPELL_OR_BEING }, short: 3 },
  { name: 'the moves that the rules refuse', table: {}, span: four, short: 3, refusals: true },
  { name: 'in the second play phase', table: { step: { phase: 'play2', combatStep: 'none' } }, span: four },
  ...STEPS.map((step): Task => ({
    name: `in the step ${step.combatStep === 'none' ? step.phase : step.combatStep}`, table: { step }, span: { cards: 4, others: 1, other: ['ignite', 'spike'] },
  })),
  ...[{ a: 9, b: 9 }, { a: 8, b: 9 }, { a: 9, b: 8 }].map((landscapes): Task => ({
    name: `the tenth landscape, from ${landscapes.a} and ${landscapes.b}`, table: { landscapes }, span: four,
  })),
  { name: 'the tenth landscape with the last WP', table: { landscapes: { a: 9, b: 9 }, wp: { a: 3, b: 3 } }, span: { cards: 4, others: 1, other: ['ignite', 'spike'] } },
  { name: 'no landscape in A\'s deck', table: { bare: ['a'] }, span: four },
  { name: 'no landscape in any deck', table: { bare: ['a', 'b'] }, span: four },
  { name: 'no Ancient on the table', table: { ancient: { a: null, b: null } }, span: four },
  ...FEW_WP.map((wp): Task => ({
    name: `the last WP, from ${wp.a} and ${wp.b}`, table: { wp, hand: { grow: 3, cancel: 3, ignite: 2, spike: 1, insect: 1 } },
    span: { cards: 4, others: 2, other: SPELL_OR_BEING }, refusals: true,
  })),
  { name: 'an Ancient used between two cards: Misty Isle and Smoldering Volcano', table: { ancient: { a: 'misty_isle', b: 'smoldering_volcano' } }, span: { ...four, between: ['use'] } },
  {
    name: 'an Ancient used between two cards, with few WP', table: { ancient: { a: 'smoldering_volcano', b: 'smoldering_volcano' }, wp: { a: 6, b: 6 } },
    span: { cards: 4, others: 1, other: SPELL_OR_BEING, between: ['use'] },
  },
  ...([[4, 4], [3, 6], [6, 3], [6, 6]] as const).map(([a, b]): Task => ({
    name: `Misty Isle used between two cards, from ${a} and ${b} WP`, table: { ancient: { a: 'misty_isle', b: 'misty_isle' }, wp: { a, b } },
    span: { cards: 4, others: 1, other: SPELL_OR_BEING, between: ['use'] }, refusals: true,
  })),
  ...([[3, 3], [3, 6], [6, 3], [6, 6]] as const).map(([a, b]): Task => ({
    name: `the last WP and nothing to strike with, from ${a} and ${b}`, table: { wp: { a, b }, hand: { grow: 4, cancel: 4 } }, span: { cards: 5, others: 0, other: [] },
    refusals: true,
  })),
  { name: 'a Cancel exiled between two cards', table: {}, span: { ...four, between: ['exile'] } },
  { name: 'a Cancel exiled between two cards, with few WP', table: { wp: { a: 6, b: 6 } }, span: { cards: 4, others: 1, other: SPELL_OR_BEING, between: ['exile'] } },
  { name: 'four beings in each yard', table: { yard: { a: 4, b: 4 } }, span: four },
  { name: 'five beings in each yard', table: { yard: { a: 5, b: 5 } }, span: four },
  { name: 'a sixth card after a STACK WAR', table: {}, span: { cards: 6, others: 0, other: [], first: 5 }, short: 0 },
  { name: 'two Ignites: Flame Wave', table: { hand: { grow: 3, cancel: 3, ignite: 3 } }, span: { cards: 5, others: 2, other: ['ignite'], oneStack: true } },
  {
    name: 'two Ignites, A with two landscapes played and B with three: only B can be hit by a Flame Wave', table: { landed: { a: 2, b: 3 }, hand: { grow: 3, cancel: 3, ignite: 3 } },
    span: { cards: 5, others: 2, other: ['ignite'], oneStack: true },
  },
  {
    name: 'Shroon, Spike, Grow', table: { landscapes: { a: 5, b: 5 }, hand: { grow: 3, cancel: 3, spike: 1, shroon: 1 } },
    span: { cards: 5, others: 2, other: ['shroon', 'spike'], oneStack: true },
  },
];

/** The names of the game's messages, in the model's words. */
const NEWS: ReadonlyArray<readonly [string, string]> = [
  ['DOUBLE CANCEL SPIKE', 'Double Cancel Spike'], ['POWER SUMMON', 'Shroon Spike Grow'], ['FLAME WAVE', 'Flame Wave'], ['STORM FLYER', 'Storm Flyer'],
  ['ANCIENT STASIS', 'Ancient Stasis'], ['KNOWLEDGE DRAW', 'Grow Cancel'], ['VOID CANCEL', 'Void Cancel'], ['STACK WAR', 'STACK WAR'],
];
const nameOf = (message: string): string => NEWS.find(([start]) => message.includes(start))?.[1] ?? message;

interface Kind {
  times: number;
  order: string;
  steps: number;
  differences: readonly Difference[];
}
interface Count {
  /** Orders that are over: nothing lies on the stack, or the game stopped. */
  orders: number;
  kinds: Map<string, Kind>;
}

function playEveryOrder(task: Task, turn: Seat, online: boolean): Count {
  const ctx = ctxOf(online);
  const span = FULL ? task.span : { ...task.span, cards: Math.min(task.span.cards, task.short ?? 2) };
  const start = begin({ ...task.table, turn, online });
  const count: Count = { orders: 0, kinds: new Map() };
  let heads = 0;
  const note = (found: readonly Difference[], path: readonly Step[], then = ''): void => {
    const kind = found.map((d) => d.what).join(' + ');
    const had = count.kinds.get(kind);
    if (had) had.times++;
    if (had && had.steps <= path.length) return;
    count.kinds.set(kind, { times: had?.times ?? 1, order: inWords(start.model, path) + then, steps: path.length, differences: found });
  };

  /** One move in both. Null when both refuse it, or when they don't agree. */
  const make = (both: Both, real: Parameters<typeof move>[1], path: readonly Step[], then = ''): Both | null => {
    const out = move(both, real, ctx);
    if (out.t === 'refused') return null;
    const found = [...out.differences];
    if (out.t === 'on') {
      const [game, model] = [out.news.map(nameOf).join(), out.both.model.news.join()];
      if (game !== model) found.push({ what: 'what is announced', game, model });
    }
    if (found.length === 0 && out.t === 'on') return out.both;
    note(found, path, then);
    return null;
  };

  /** What nobody may do here. The game must refuse it and give a reason. */
  const tryRefused = ({ state, model: m, known }: Both, path: readonly Step[]): void => {
    const waits = asked(m);
    const tried: Array<readonly [string, Seat, GameAction]> = [];
    const card = (by: Seat, def: string): string => inHand(m, by, def) ?? 'c9999';
    for (const by of SEATS) {
      if (m.won || m.window) {
        // Nobody chooses an Ancient any more once the game is over or a final blow has begun.
        tried.push(['a new Ancient when it is too late', by, { t: 'reselectAncient', defId: 'nest_of_swarm' }]);
        continue;
      }
      const mayAct = waits === null && m.holder === by;
      const top = known.entries[m.stack[m.stack.length - 1]];
      if (!mayAct) {
        tried.push(['a pass', by, { t: 'passPriority' }], ['a Grow', by, { t: 'playCard', cardId: card(by, 'grow') }]);
        tried.push(['an Ancient used', by, { t: 'useAncient' }], ['a Cancel exiled', by, { t: 'exileCancel', cardId: card(by, 'cancel') }]);
        if (top !== undefined) tried.push(['a Cancel at the top card', by, { t: 'playCard', cardId: card(by, 'cancel'), target: top }]);
      }
      tried.push(['a Cancel without a target', by, { t: 'playCard', cardId: card(by, 'cancel') }]);
      tried.push(['a Grow with a target', by, { t: 'playCard', cardId: card(by, 'grow'), target: 'opponent' }]);
      m.plays.forEach((p, n) => {
        if (p.left) tried.push(['a Cancel at a card that has left the stack', by, { t: 'playCard', cardId: card(by, 'cancel'), target: known.entries[n] }]);
      });
      if (by !== m.turn || m.stack.length > 0) tried.push(['a being at the wrong time', by, { t: 'playCard', cardId: card(by, 'insect') }]);
      if (waits !== null) {
        // The game waits for the choice: the moves that need no priority wait too, and those that end a step.
        const ps = by === 'a' ? state.p1State : state.p2State;
        const land = ps.battlefield.find((c) => c.defId === 'landscape');
        if (land) tried.push(['a landscape given up while an Ancient is chosen', by, { t: 'sacrificeLandscape', cardId: land.id }]);
        const three = ps.hand.slice(0, 3).map((c) => c.id);
        if (three.length === 3) tried.push(['three cards for one while an Ancient is chosen', by, { t: 'discardThree', cardIds: three as [string, string, string] }]);
        if (land) tried.push(['the ritual zone while an Ancient is chosen', by, { t: 'ritualAdd', cardId: land.id }]);
        tried.push(['the next step while an Ancient is chosen', by, { t: 'advancePhase' }], ['the end of the turn while an Ancient is chosen', by, { t: 'endTurn' }]);
        if (!applyAction(state, UID[by], { t: 'concede' }, ctx).ok) note([{ what: 'conceding while an Ancient is chosen', game: 'refused', model: 'accepted' }], path);
      }
      if (typeof choose(m, by, 'nest_of_swarm') === 'string') tried.push(['a new Ancient that nobody owes', by, { t: 'reselectAncient', defId: 'nest_of_swarm' }]);
    }
    for (const [what, by, action] of tried) {
      const r = applyAction(state, UID[by], action, ctx);
      if (r.ok) note([{ what: `accepted: ${what}`, game: 'accepted', model: 'refused' }], path, `, then ${by.toUpperCase()} tries ${what}`);
    }
  };

  const go = (both: Both, used: Used, path: readonly Step[]): void => {
    // The beginnings of the orders are played in every part, and count in the first alone.
    if ((both.model.stack.length === 0 || both.model.won) && path.length > (PART === 1 ? 0 : 2)) count.orders++;
    if (task.refusals) tryRefused(both, path);
    for (const step of stepsAt(both.model, used, span)) {
      if (path.length === 2 && heads++ % PARTS !== PART - 1) continue;
      const way = [...path, step];
      let next: Both | null = both;
      for (const real of movesOf(step, both)) {
        next = next && make(next, real, way);
        // The game waits for the player who has a new Ancient to choose, before anything else.
        for (let by = next && asked(next.model); next && by; by = next && asked(next.model)) {
          if (task.refusals) tryRefused(next, way);
          next = make(next, chooseMove(by, next.model), way, `, ${by.toUpperCase()} chooses`);
        }
      }
      if (next) go(next, usedAfter(used, step), way);
    }
  };
  go(start, NOTHING_USED, []);
  return count;
}

describe('every order of Grow and Cancel, by the game and by a second account of its rules', () => {
  it.each(TASKS.filter(({ short }) => FULL || short !== 0).map((task) => [task.name, task] as const))('%s', { timeout: 600_000 }, (_name, task) => {
    const kinds: string[] = [];
    let orders = 0;
    for (const online of [false, true]) {
      for (const turn of SEATS) {
        const count = playEveryOrder(task, turn, online);
        orders += count.orders;
        for (const [kind, { times, order, differences }] of count.kinds) {
          kinds.push(`${online ? 'online' : 'against Willow'}, ${turn.toUpperCase()}'s turn, ${times}x ${kind}: ${order}: ${JSON.stringify(differences)}`);
        }
      }
    }
    expect(kinds).toEqual([]);
    if (PARTS === 1) expect(orders).toBeGreaterThan(0);
  });
});
