// A second account of the rules for a stack of Grow and Cancel, and of what may lie among them, to hold the game's engine
// against (../grow-cancel.test.ts). It was written from the written rules alone, docs/multiplayer/CONTRACT.md §5, §7 and §8,
// src/rulebook.json and the card texts, before engine.ts was read. It imports nothing, so a mistake of the engine can't
// hide in it. Where the two differ, one of three is wrong: the game, the written rule, or this file.
//
// Not in it: combat, the ritual zone, Study and the other abilities, a landscape given up for WP, the moves inside a
// final-blow window, a Wasp's second price, three beings of one name.

export type Seat = 'a' | 'b';
export const SEATS: readonly Seat[] = ['a', 'b'];
export const foe = (s: Seat): Seat => (s === 'a' ? 'b' : 'a');

export interface Card {
  readonly id: string;
  readonly def: string;
}
export interface Permanent extends Card {
  readonly tapped: boolean;
  /** The damage it has taken. */
  readonly hurt: number;
}
export interface Side {
  wp: number;
  hand: Card[];
  deck: Card[];
  yard: Card[];
  exile: Card[];
  play: Permanent[];
  ancient: string | null;
  /** The Grows they have cast in this turn. */
  grows: number;
  /** The landscapes they have played from their hand in this game. None is played while a card lies on the stack. */
  readonly landed: number;
  /** They have a new Ancient to choose. */
  owes: boolean;
}

/** A card that was cast since the stack was last empty. Its number is its place in that order. */
export interface Play {
  readonly card: Card;
  readonly by: Seat;
  readonly paid: number;
  /** A Cancel: the number of the play it is aimed at. An Ignite or a Spike: a player, or the id of a being. */
  readonly at?: Seat | string | number;
  left?: 'resolved' | 'taken';
  /** The number of the Cancel that took it. */
  takenBy?: number;
  /** Of a Grow that has resolved: its choice waits, its player was asked, or the ritual has stopped it. */
  ancient?: 'waits' | 'asked' | 'stopped';
}

export interface Model {
  readonly turn: Seat;
  /** Who has priority, and who has passed since anybody last did anything else. */
  holder: Seat;
  passed: Seat | null;
  plays: Play[];
  /** The numbers of the plays that lie on the stack, the lowest first. */
  stack: number[];
  /** Five cards have lain on it together. */
  five: boolean;
  /** Nothing deals damage for the rest of this turn. */
  mist: boolean;
  side: Record<Seat, Side>;
  won: { readonly by: Seat; readonly why: 'life' | 'landscapes' | 'finalBlow' } | null;
  /** A final-blow window: who may strike, and whether the other one was below 1 WP too. The model stops there. */
  window: { readonly striker: Seat; readonly both: boolean } | null;
  /** What the last move announced, in order. */
  news: string[];
  /** The plays of the stack that the last move emptied: what became of each card. */
  done: Play[];
}

/** What the rules refuse, with the reason in a few words. */
export type Refusal = string;

// ---- From the card texts ------------------------------------------------------------------------------------------------

const COST: Readonly<Record<string, number>> = { ignite: 1, cancel: 3, spike: 3, grow: 3 };
const BEINGS: Readonly<Record<string, { readonly power: number; readonly toughness: number; readonly flies?: true }>> = {
  insect: { power: 1, toughness: 1 },
  merfolk: { power: 2, toughness: 2 },
  pondus: { power: 3, toughness: 3 },
  cephalodon: { power: 4, toughness: 4 },
  shroon: { power: 5, toughness: 5 },
  wasp: { power: 2, toughness: 3, flies: true },
  flyer_token: { power: 3, toughness: 1, flies: true },
};
const isBeing = (c: Card): boolean => c.def in BEINGS;
const isLandscape = (c: Card): boolean => c.def === 'landscape';
export const landscapesOf = (s: Side): number => s.play.filter(isLandscape).length;

// ---- The rituals of the stack -------------------------------------------------------------------------------------------

type Slot = (p: Play) => boolean;
const is = (def: string): Slot => (p) => p.card.def === def;
const flies: Slot = (p) => BEINGS[p.card.def]?.flies === true;
/** In the order of the rule book's list: the first of them that a stack makes is the only one that happens. */
const RITUALS: ReadonlyArray<{ readonly name: string; readonly cards: readonly Slot[] }> = [
  { name: 'Double Cancel Spike', cards: [is('cancel'), is('cancel'), is('spike')] },
  { name: 'Shroon Spike Grow', cards: [is('shroon'), is('spike'), is('grow')] },
  { name: 'Flame Wave', cards: [is('ignite'), is('ignite'), is('grow')] },
  { name: 'Storm Flyer', cards: [flies, is('cancel'), is('ignite')] },
  { name: 'Ancient Stasis', cards: [is('grow'), is('grow')] },
  { name: 'Grow Cancel', cards: [is('grow'), is('cancel')] },
];

/** Where in `plays` a ritual lies: its cards one right after the other, none of them taken by a Cancel that isn't one of them. */
function placesOf(plays: readonly Play[], { name, cards }: (typeof RITUALS)[number], side?: Model['side']): number[] {
  const places: number[] = [];
  for (let i = 0; i + cards.length <= plays.length; i++) {
    const own = plays.slice(i, i + cards.length);
    if (!cards.every((slot, k) => slot(own[k]))) continue;
    if (own.some((p) => p.left === 'taken' && !(p.takenBy! >= i && p.takenBy! < i + cards.length))) continue;
    // "One from each player, before either has brought its new Ancient."
    if (name === 'Ancient Stasis' && (own[0].by === own[1].by || own.some((p) => p.ancient === 'asked'))) continue;
    // "It works only once that opponent has played three landscapes from their hand in this game."
    if (name === 'Flame Wave' && side && side[foe(own[2].by)].landed < 3) continue;
    places.push(i);
  }
  return places;
}

/** The one ritual that these plays make: the first in the list, and of two of those the earlier. */
function ritualOf({ plays, side }: Model): { readonly name: string; readonly own: readonly Play[] } | null {
  for (const ritual of RITUALS) {
    const [i] = placesOf(plays, ritual, side);
    if (i !== undefined) return { name: ritual.name, own: plays.slice(i, i + ritual.cards.length) };
  }
  return null;
}

/** The numbers of the two Grows that lie in an Ancient Stasis as the stack is now. Of two Stases that share a Grow the earlier one counts. */
const stasisGrows = (plays: readonly Play[]): ReadonlySet<number> => new Set(placesOf(plays, RITUALS[4]).slice(0, 1).flatMap((i) => [i, i + 1]));

// ---- The moves ----------------------------------------------------------------------------------------------------------

const copy = (m: Model): Model => {
  const side = (s: Side): Side => ({ ...s, hand: [...s.hand], deck: [...s.deck], yard: [...s.yard], exile: [...s.exile], play: [...s.play] });
  return { ...m, plays: m.plays.map((p) => ({ ...p })), stack: [...m.stack], side: { a: side(m.side.a), b: side(m.side.b) }, news: [], done: [] };
};

/** Whom the game waits for because of a new Ancient. Of two choices at a time the turn player's comes first. */
export const asked = (m: Model): Seat | null =>
  m.won || m.window ? null : m.side[m.turn].owes ? m.turn : m.side[foe(m.turn)].owes ? foe(m.turn) : null;

/** What stands in the way of every move that needs priority. */
function closed(m: Model, by: Seat): Refusal | null {
  if (m.won) return 'the game is over';
  if (m.window) return 'a final-blow window is open';
  if (asked(m)) return 'a new Ancient is to be chosen first';
  return m.holder === by ? null : 'no priority';
}

/** The price of a card in WP. The second Grow of a turn costs twice its price, the third three times. */
export const priceOf = (s: Side, def: string): number => (def === 'grow' ? COST.grow * (s.grows + 1) : COST[def] ?? 0);

/** `by` casts a card of their hand. `at` of a Cancel is the number of a play. */
export function cast(was: Model, by: Seat, id: string, at?: Seat | string | number): Model | Refusal {
  const no = closed(was, by);
  if (no) return no;
  const card = was.side[by].hand.find((c) => c.id === id);
  if (!card) return 'not in the hand';
  if (isLandscape(card)) return 'a landscape is not cast';
  const m = copy(was);
  const me = m.side[by];
  if (isBeing(card)) {
    if (at !== undefined) return 'a being takes no target';
    if (by !== m.turn || m.stack.length > 0) return 'a being comes in its own play phase, on an empty stack';
    let left = BEINGS[card.def].power;
    me.play = me.play.map((c) => (left > 0 && isLandscape(c) && !c.tapped ? (left--, { ...c, tapped: true }) : c));
    if (left > 0) return 'too few landscapes that stand';
  } else {
    if (card.def === 'grow' && at !== undefined) return 'a Grow takes no target';
    if (card.def === 'cancel' && !(typeof at === 'number' && m.stack.includes(at))) return 'a Cancel needs a card on the stack';
    if ((card.def === 'ignite' || card.def === 'spike') && !(at === foe(by) || SEATS.some((s) => m.side[s].play.some((c) => c.id === at && isBeing(c)))))
      return 'it needs the opponent or a being in play';
    if (me.wp < priceOf(me, card.def)) return 'too little WP';
  }
  const paid = priceOf(me, card.def);
  me.wp -= paid;
  me.hand = me.hand.filter((c) => c !== card);
  if (card.def === 'grow') me.grows++;
  m.stack.push(m.plays.length);
  m.plays.push({ card, by, paid, ...(at !== undefined && { at }) });
  m.five ||= m.stack.length >= 5;
  // Whoever casts a card keeps priority, and a new round of passes begins.
  m.passed = null;
  return m;
}

/** `by` passes: the other one has priority, or, when both have passed in a row, the top card of the stack resolves. */
export function pass(was: Model, by: Seat): Model | Refusal {
  const no = closed(was, by);
  if (no) return no;
  const m = copy(was);
  if (m.passed === null || m.passed === by) {
    m.passed = by;
    m.holder = foe(by);
    return m;
  }
  if (m.stack.length === 0) throw new Error('the step ends: the model does not go on from there');
  resolveTop(m);
  return m;
}

/** The owed Ancient takes the place of the one on the table. */
export function choose(was: Model, by: Seat, ancient: string): Model | Refusal {
  if (was.won) return 'the game is over';
  if (was.window) return 'a final-blow window is open';
  if (!was.side[by].owes) return 'no new Ancient to choose';
  if (asked(was) !== null && asked(was) !== by) return 'the other player chooses first';
  const m = copy(was);
  m.side[by].ancient = ancient;
  m.side[by].owes = false;
  m.passed = null;
  return m;
}

/** `by` gives up their Ancient. Nobody can answer it: they keep priority, and a new round of passes begins. */
export function useAncient(was: Model, by: Seat, at?: Seat): Model | Refusal {
  const no = closed(was, by);
  if (no) return no;
  const m = copy(was);
  const me = m.side[by];
  const used = me.ancient;
  if (used === null) return 'no Ancient on the table';
  me.ancient = null;
  m.passed = null;
  if (used === 'misty_isle') m.mist = true;
  else if (used === 'nest_of_swarm') for (let i = 0; i < 2; i++) me.play.push({ id: `insect ${by}${i}`, def: 'insect', tapped: false, hurt: 0 });
  else if (used === 'smoldering_volcano') {
    if (at !== foe(by)) return 'it needs a target';
    judge(m, hurt(m, at, 3));
  } else throw new Error(`the model does not know ${used}`);
  return m;
}

/** `by` exiles a Cancel of their hand for its price and has a new Ancient to choose. Nobody can answer that either. */
export function exileCancel(was: Model, by: Seat, id: string): Model | Refusal {
  const no = closed(was, by);
  if (no) return no;
  const m = copy(was);
  const me = m.side[by];
  const card = me.hand.find((c) => c.id === id && c.def === 'cancel');
  if (!card) return 'no such Cancel in the hand';
  if (me.wp < COST.cancel) return 'too little WP';
  me.wp -= COST.cancel;
  me.hand = me.hand.filter((c) => c !== card);
  me.exile.push(card);
  me.owes = true;
  m.passed = null;
  judge(m, []);
  return m;
}

// ---- What happens -------------------------------------------------------------------------------------------------------

/** A player draws from the top of their deck; from an empty one nothing. */
function draw(m: Model, s: Seat): void {
  const card = m.side[s].deck.shift();
  if (card) m.side[s].hand.push(card);
}

/** Damage to a player or a being. Gives the players it has hit. */
function hurt(m: Model, at: Play['at'], n: number): Seat[] {
  if (m.mist) return [];
  if (at === 'a' || at === 'b') {
    // WP stops at 0: the written rules don't say so, the game does it (mended after the first comparison).
    m.side[at].wp = Math.max(0, m.side[at].wp - n);
    return [at];
  }
  for (const s of SEATS) {
    const me = m.side[s];
    me.play = me.play.flatMap((c) => {
      if (c.id !== at) return [c];
      if (c.hurt + n < BEINGS[c.def].toughness) return [{ ...c, hurt: c.hurt + n }];
      me.yard.push({ id: c.id, def: c.def });
      return [];
    });
  }
  return [];
}

/** The plays that a Cancel has taken, and those that the Cancels still on the stack will take, worked out from the top down. */
function takenOrWillBe(m: Model): ReadonlySet<number> {
  const taken = new Set(m.plays.flatMap((p, n) => (p.left === 'taken' ? [n] : [])));
  for (const n of [...m.stack].reverse()) {
    const { card, at } = m.plays[n];
    if (card.def === 'cancel' && !taken.has(n) && m.stack.includes(at as number)) taken.add(at as number);
  }
  return taken;
}

/** The top card of the stack resolves, alone. */
function resolveTop(m: Model): void {
  const n = m.stack.pop()!;
  const play = m.plays[n];
  const { card, by } = play;
  const me = m.side[by];
  play.left = 'resolved';
  let hit: Seat[] = [];
  if (isBeing(card)) me.play.push({ ...card, tapped: false, hurt: 0 });
  else me.yard.push(card);
  if (card.def === 'grow') {
    // The landscape comes exhausted. With none in the deck the Grow brings its Ancient all the same.
    const i = me.deck.findIndex(isLandscape);
    if (i >= 0) me.play.push({ ...me.deck.splice(i, 1)[0], tapped: true, hurt: 0 });
  } else if (card.def === 'cancel' && m.stack.includes(play.at as number)) {
    const taken = m.plays[play.at as number];
    // Void Cancel: in its player's own turn, with five cards in their yard besides this one, before the card it takes gets there.
    if (by === m.turn && me.yard.length > 5) {
      const them = m.side[foe(by)];
      them.exile.push(...them.yard);
      them.yard = [];
      m.news.push('Void Cancel');
    }
    m.stack = m.stack.filter((k) => k !== play.at);
    taken.left = 'taken';
    taken.takenBy = n;
    m.side[taken.by].yard.push(taken.card);
  } else if (card.def === 'spike') {
    hit = hurt(m, play.at, 4);
  } else if (card.def === 'ignite') {
    const gone = takenOrWillBe(m);
    hit = hurt(m, play.at, 2 + m.plays.filter((p, k) => k !== n && p.card.def === 'ignite' && !gone.has(k)).length);
  }
  judge(m, hit);
  if (m.won || m.window) return;
  let stasis = false;
  if (m.stack.length === 0) {
    const ritual = ritualOf(m);
    stasis = ritual?.name === 'Ancient Stasis';
    if (ritual) {
      happen(m, ritual);
      if (m.won || m.window) return;
    }
    if (m.five) {
      draw(m, m.plays[m.plays.length - 1].by);
      m.news.push('STACK WAR');
    }
  }
  askForAncients(m, stasis);
  if (m.stack.length === 0) {
    m.done = m.plays;
    m.plays = [];
    m.five = false;
  }
  // Both may act again before the next card, the turn player first.
  m.holder = m.turn;
  m.passed = null;
}

/** The ritual that the stack made, once its last card has resolved. */
function happen(m: Model, { name, own }: { readonly name: string; readonly own: readonly Play[] }): void {
  m.news.push(name);
  const last = own[own.length - 1];
  if (name === 'Double Cancel Spike') {
    for (const p of own.slice(0, 2)) m.side[p.by].wp += p.paid;
    judge(m, hurt(m, last.at, 2));
  } else if (name === 'Shroon Spike Grow') {
    m.side[last.by].play.push({ id: 'merfolk', def: 'merfolk', tapped: false, hurt: 0 });
  } else if (name === 'Flame Wave') {
    const them = m.side[foe(last.by)];
    const first = them.play.find(isLandscape);
    if (first) {
      them.play = them.play.filter((c) => c !== first);
      them.yard.push({ id: first.id, def: first.def });
    }
  } else if (name === 'Storm Flyer') {
    m.side[last.by].play.push({ id: 'flyer', def: 'flyer_token', tapped: false, hurt: 0 });
  } else if (name === 'Grow Cancel') {
    for (const s of [m.turn, foe(m.turn)]) draw(m, s);
  }
  // Ancient Stasis does nothing by itself: askForAncients() leaves out what it stops.
}

/**
 * Asks for the new Ancients that are due after a card has resolved. `stasis`: the stack is empty, and it made an Ancient
 * Stasis. Only the two Grows of one wait, and are stopped by it. Every other Grow brings its Ancient as it resolves.
 */
function askForAncients(m: Model, stasis: boolean): void {
  const empty = m.stack.length === 0;
  const inStasis = stasisGrows(m.plays);
  m.plays.forEach((p, n) => {
    if (p.card.def !== 'grow' || p.left !== 'resolved' || p.ancient === 'asked') return;
    p.ancient = !inStasis.has(n) || (empty && !stasis) ? 'asked' : empty ? 'stopped' : 'waits';
    if (p.ancient === 'asked') m.side[p.by].owes = true;
  });
}

// ---- The win check and the final blow -----------------------------------------------------------------------------------

/**
 * Below 1 WP a player may still strike if the Ignites and Spikes of their hand can leave the other one below 1 WP. When that
 * one is there already, any of them will do, also one that deals no damage: then only the last card counts (mended: the
 * model asked for damage while Misty Isle prevents it, and for no card at all when none was needed).
 */
function canStrike(m: Model, s: Seat): boolean {
  const me = m.side[s];
  const purse = Math.max(0, me.wp) + landscapesOf(me);
  const ignites = me.hand.filter((c) => c.def === 'ignite').length;
  const spikes = me.hand.filter((c) => c.def === 'spike').length;
  for (let i = 0; i <= ignites; i++) {
    for (let k = 0; k <= spikes; k++) {
      if (i + k === 0 || i * COST.ignite + k * COST.spike > purse) continue;
      // Each Ignite deals 2, and 1 more for each other one.
      if ((m.mist ? 0 : i * (i + 1) + 4 * k) >= m.side[foe(s)].wp) return true;
    }
  }
  return false;
}

/** After each thing that happens. `hit`: the players that it has damaged. */
function judge(m: Model, hit: readonly Seat[]): void {
  const low = SEATS.filter((s) => m.side[s].wp < 1);
  // Paying the last WP is not hitting zero, until the stack is empty.
  const zero = low.filter((s) => hit.includes(s) || m.stack.length === 0);
  const last = m.plays.length > 0 ? m.plays[m.plays.length - 1].by : m.turn;
  const strikes = (striker: Seat, both: boolean, why: 'life' | 'finalBlow'): void => {
    // From the top down. In what order they come to the yard has no meaning in the rules (mended too).
    for (const n of [...m.stack].reverse()) m.side[m.plays[n].by].yard.push(m.plays[n].card);
    m.stack = [];
    if (canStrike(m, striker)) {
      m.window = { striker, both };
      m.holder = striker;
      m.passed = null;
    } else {
      m.won = { by: foe(striker), why };
      m.holder = m.turn;
    }
  };
  if (low.length === 2) {
    // Completed wins don't count. The chance goes to the player who did not put the last card on the stack.
    if (zero.length > 0) strikes(foe(last), true, 'finalBlow');
    return;
  }
  const ten = SEATS.filter((s) => landscapesOf(m.side[s]) >= 10);
  if (ten.length > 0) {
    m.won = { by: ten.length === 2 ? last : ten[0], why: 'landscapes' };
    m.holder = m.turn;
  } else if (zero.length > 0) strikes(zero[0], false, 'life');
}
