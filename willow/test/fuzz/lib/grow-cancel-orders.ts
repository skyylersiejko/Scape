// Every order in which a few cards can be cast and resolve, by the model of grow-cancel-model.ts: either player casts next
// (a Grow, a Cancel at each card on the stack, and a few other cards), or both pass and the top card resolves.
//
// Each order is one line of real moves and the other way round. Whoever has priority casts, or passes. After a cast and
// after a card has resolved nobody has passed yet. So the other player casts after exactly one pass, and two passes
// resolve the top card: there is no third way to go on.
import { asked, cast, choose, exileCancel, foe, pass, useAncient, SEATS, type Model, type Play, type Refusal, type Seat } from './grow-cancel-model';

/** One step of an order. The passes that it takes are not written: Step 'top' is both players' pass. */
export type Step =
  | { readonly t: 'cast'; readonly by: Seat; readonly def: string; readonly at?: Seat | number }
  | { readonly t: 'top' }
  /** Between two cards: a player's Ancient used, or a Cancel of their hand exiled for a new one. */
  | { readonly t: 'use'; readonly by: Seat }
  | { readonly t: 'exile'; readonly by: Seat };

/** How far the orders go. */
export interface Span {
  /** So many cards are cast at most, */
  readonly cards: number;
  /** and so many of them at most are one of `other` (a Grow and a Cancel always may come). */
  readonly others: number;
  readonly other: readonly string[];
  /** The order is over when the stack is empty for the first time; else a new stack may begin, in the same turn. */
  readonly oneStack?: boolean;
  /** So many cards are cast before the first one resolves. */
  readonly first?: number;
  /** What may come between two cards, once in an order. */
  readonly between?: ReadonlyArray<'use' | 'exile'>;
}

/** What an order has used of its span. */
export interface Used {
  readonly cards: number;
  readonly others: number;
  readonly between: number;
}
export const NOTHING_USED: Used = { cards: 0, others: 0, between: 0 };

/** What can come next, whether or not the rules allow it for lack of WP, of a card or of a landscape. */
export function stepsAt(m: Model, used: Used, span: Span): Step[] {
  const steps: Step[] = [];
  if (m.won || m.window) return steps;
  if (m.stack.length > 0) {
    if (used.cards >= (span.first ?? 0)) steps.push({ t: 'top' });
  } else if (span.oneStack && used.cards > 0) return steps;
  if (used.cards < span.cards) {
    for (const by of [m.turn, foe(m.turn)]) {
      steps.push({ t: 'cast', by, def: 'grow' });
      for (const at of m.stack) steps.push({ t: 'cast', by, def: 'cancel', at });
      if (used.others < span.others) {
        for (const def of span.other) {
          if (def === 'ignite' || def === 'spike') steps.push({ t: 'cast', by, def, at: foe(by) });
          else if (by === m.turn && m.stack.length === 0) steps.push({ t: 'cast', by, def });
        }
      }
    }
  }
  // Something that comes between two cards: a card was cast before it, and one still lies on the stack.
  if (used.between === 0 && m.stack.length > 0) for (const t of span.between ?? []) for (const by of SEATS) steps.push({ t, by });
  return steps;
}

export const usedAfter = (used: Used, step: Step): Used => ({
  cards: used.cards + (step.t === 'cast' ? 1 : 0),
  others: used.others + (step.t === 'cast' && step.def !== 'grow' && step.def !== 'cancel' ? 1 : 0),
  between: used.between + (step.t === 'use' || step.t === 'exile' ? 1 : 0),
});

/** The first card of that name in the hand. */
export const inHand = (m: Model, by: Seat, def: string): string | undefined => m.side[by].hand.find((c) => c.def === def)?.id;

/** Whoever has to choose a new Ancient takes one of two, never the one that lies on the table. */
export const newAncient = (m: Model, by: Seat): string => (m.side[by].ancient === 'misty_isle' ? 'nest_of_swarm' : 'misty_isle');

/** The model after a step, with the passes that it takes, and with every new Ancient chosen that the game then waits for. */
export function take(m: Model, step: Step): Model | Refusal {
  let next: Model | Refusal = m;
  if (step.t === 'top') {
    next = pass(m, m.holder);
    if (typeof next !== 'string') next = pass(next, next.holder);
  } else {
    if (m.holder !== step.by) next = pass(m, m.holder);
    if (typeof next === 'string') return next;
    if (step.t === 'cast') next = cast(next, step.by, inHand(m, step.by, step.def) ?? '', step.at);
    else if (step.t === 'use') next = useAncient(next, step.by, next.side[step.by].ancient === 'smoldering_volcano' ? foe(step.by) : undefined);
    else next = exileCancel(next, step.by, inHand(m, step.by, 'cancel') ?? '');
  }
  return next;
}

/** The new Ancients that the game waits for, chosen one after the other. */
export function chooseAll(m: Model): Model {
  let next = m;
  for (let by = asked(next); by !== null; by = asked(next)) {
    const after = choose(next, by, newAncient(next, by));
    if (typeof after === 'string') throw new Error(`the model refuses the choice that it asked for: ${after}`);
    next = { ...after, news: next.news, done: next.done };
  }
  return next;
}

const NAMES: Readonly<Record<string, string>> = { grow: 'Grow', cancel: 'Cancel', ignite: 'Ignite', spike: 'Spike', insect: 'Insect', shroon: 'Shroon' };

/** An order in words: "A Grow 1, B Grow 2, top, A Cancel 3 at 1". The numbers count the cards of one stack. */
export function inWords(start: Model, steps: readonly Step[]): string {
  let n = 0;
  let m: Model | Refusal = start;
  const words: string[] = [];
  for (const step of steps) {
    if (typeof m !== 'string' && m.stack.length === 0) n = 0;
    const who = step.t === 'top' ? '' : step.by.toUpperCase();
    if (step.t === 'cast') words.push(`${who} ${NAMES[step.def] ?? step.def} ${++n}${typeof step.at === 'number' ? ` at ${step.at + 1}` : ''}`);
    else if (step.t === 'top') words.push('top');
    else words.push(step.t === 'use' ? `${who} uses the Ancient` : `${who} exiles a Cancel`);
    if (typeof m !== 'string') m = take(m, step);
    if (typeof m !== 'string') m = chooseAll(m);
  }
  return words.join(', ');
}

export type { Play };
