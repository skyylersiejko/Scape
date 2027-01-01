// The game's side of the orders of grow-cancel-orders.ts: a real game brought to a known position, each step of an order
// played through the real reducer as its players' clients send it, and what the game and the model say of it side by side.
import { expect } from 'vitest';
import { createInitialGameState } from '../../../src/game/engine';
import type { ApplyCtx, GameAction } from '../../../src/game/actions/types';
import type { GameEvent } from '../../../src/game/events';
import { getPending } from '../../../src/game/pending';
import { applyAction } from '../../../src/game/reducer';
import { onlineGameConfig } from '../../../src/net/contract';
import type { CardInstance, GameState, PlayerGameState } from '../../../src/types';
import { asked, cast, choose, exileCancel, foe, pass, useAncient, SEATS, type Model, type Refusal, type Seat } from './grow-cancel-model';
import { inHand, newAncient, type Step } from './grow-cancel-orders';

export const UID: Readonly<Record<Seat, string>> = { a: 'alice', b: 'bob' };
export const seatOf = (uid: string): Seat => (uid === UID.a ? 'a' : 'b');
const NOW = 1_764_770_000_000;

/** The position in which an order begins. What isn't said: 60 WP, four landscapes that stand and were played from the hand, four of each spell but one Ignite and one Spike. */
export interface Table {
  readonly turn: Seat;
  readonly online: boolean;
  readonly step?: Pick<GameState, 'phase' | 'combatStep'>;
  readonly wp?: Readonly<Partial<Record<Seat, number>>>;
  readonly landscapes?: Readonly<Partial<Record<Seat, number>>>;
  /** So many landscapes played from the hand before. */
  readonly landed?: Readonly<Partial<Record<Seat, number>>>;
  /** Without one in the deck. */
  readonly bare?: readonly Seat[];
  /** The Ancient on the table: Misty Isle for A and Nest of Swarm for B, or none. */
  readonly ancient?: Readonly<Partial<Record<Seat, string | null>>>;
  /** The hand, by the cards' names. */
  readonly hand?: Readonly<Record<string, number>>;
  /** So many beings in the yard. */
  readonly yard?: Readonly<Partial<Record<Seat, number>>>;
}
export const HAND: Readonly<Record<string, number>> = { grow: 4, cancel: 4, ignite: 1, spike: 1, insect: 1 };

export const ctxOf = (online: boolean): ApplyCtx => ({ now: NOW, online });

/** Applies a move that has to be accepted. */
export function must(state: GameState, uid: string, action: GameAction, ctx: ApplyCtx): { state: GameState; events: GameEvent[] } {
  const r = applyAction(state, uid, action, ctx);
  if (!r.ok) throw new Error(`${uid}: ${JSON.stringify(action)} was refused: ${r.reason}`);
  return r;
}

/** One player's 64 cards laid out as the table says. The rest of the deck stays, with beings on both ends, so what is drawn is one. */
function layOut(ps: PlayerGameState, seat: Seat, table: Table): PlayerGameState {
  const rest: CardInstance[] = [...ps.hand, ...ps.deck].map((c) => ({ ...c, exhausted: false, counters: 0 }));
  const takeOut = (def: string, n: number): CardInstance[] =>
    Array.from({ length: n }, () => {
      const i = rest.findIndex((c) => c.defId === def);
      if (i < 0) throw new Error(`no ${def} left`);
      return rest.splice(i, 1)[0];
    });
  const hand = Object.entries(table.hand ?? HAND).flatMap(([def, n]) => takeOut(def, n));
  const battlefield = takeOut('landscape', table.landscapes?.[seat] ?? 4);
  const yard = takeOut('pondus', Math.min(4, table.yard?.[seat] ?? 0)).concat(takeOut('cephalodon', Math.max(0, (table.yard?.[seat] ?? 0) - 4)));
  const away = table.bare?.includes(seat) ? takeOut('landscape', rest.filter((c) => c.defId === 'landscape').length) : [];
  const [top, bottom] = [takeOut('merfolk', 4), takeOut('wasp', 4)];
  const ancient = table.ancient?.[seat];
  return {
    ...ps, hand, battlefield, yard, exile: away, deck: [...top, ...rest, ...bottom], willPower: table.wp?.[seat] ?? 60, hadLandscape: true, landscapesPlayed: table.landed?.[seat] ?? 4,
    ancient: ancient === null ? null : { ...ps.ancient!, defId: ancient ?? (seat === 'a' ? 'misty_isle' : 'nest_of_swarm') },
  };
}

/** A game between alice and bob, both Ancients chosen, in `table.turn`'s first turn, with the cards laid out. */
export function startGame(table: Table): GameState {
  const ctx = ctxOf(table.online);
  for (let n = 0; ; n++) {
    let state = createInitialGameState('grow', UID.a, UID.b, {
      seed: n.toString(16).padStart(32, '0'), now: NOW, ...(table.online && { cfg: onlineGameConfig() }),
    });
    if (state.currentTurn !== UID[table.turn]) continue;
    for (const seat of SEATS) state = must(state, UID[seat], { t: 'selectAncient', defId: 'misty_isle' }, ctx).state;
    return { ...state, ...table.step, p1State: layOut(state.p1State, 'a', table), p2State: layOut(state.p2State, 'b', table) };
  }
}

/** The model of a position with an empty stack. From here on it goes its own way. */
function modelOf(state: GameState): Model {
  const cards = (list: readonly CardInstance[]) => list.map(({ id, defId }) => ({ id, def: defId }));
  const side = (ps: PlayerGameState): Model['side']['a'] => ({
    wp: ps.willPower, hand: cards(ps.hand), deck: cards(ps.deck), yard: cards(ps.yard), exile: cards(ps.exile),
    play: ps.battlefield.map(({ id, defId, exhausted, counters }) => ({ id, def: defId, tapped: exhausted, hurt: counters })),
    ancient: ps.ancient?.defId ?? null, grows: ps.castThisTurn.filter((def) => def === 'grow').length, owes: !!ps.needsNewAncient, landed: ps.landscapesPlayed,
  });
  return {
    turn: seatOf(state.currentTurn), holder: seatOf(state.priorityPlayer), passed: null, plays: [], stack: [], five: false, mist: false,
    side: { a: side(state.p1State), b: side(state.p2State) }, won: null, window: null, news: [], done: [],
  };
}

// ---- Side by side -------------------------------------------------------------------------------------------------------

/** A position as both can say it. The ids of the cards that were in the hands at the start are the same in both; of the others the name counts. */
type View = Record<string, unknown>;

/** Which of the game's stack entries is which play of the model, and which cards both know by their ids. */
export interface Known {
  readonly entries: readonly string[];
  readonly cards: ReadonlySet<string>;
}

function viewOfGame(s: GameState, known: Known): View {
  const name = (c: CardInstance): string => (known.cards.has(c.id) ? c.id : c.defId);
  const number = (id: string | undefined): number | undefined => (id === undefined ? undefined : known.entries.indexOf(id));
  const view: View = {
    'the stack': s.stack.map((e) => [number(e.id), e.cardInstanceId, seatOf(e.playerId), ...(e.cardDefId === 'cancel' ? [number(e.target)] : [])]),
    'what was cast on it': s.stackHistoryPlays.map((p) => [number(p.id), p.defId, seatOf(p.playerId), p.paid, number(p.takenBy) ?? null]),
    'the winner': s.winner ? [seatOf(s.winner), s.endReason] : null,
    'the final-blow window': s.finalBlow ? [seatOf(s.finalBlow.uid), s.finalBlow.both] : null,
  };
  if (!s.winner) {
    view.priority = seatOf(s.priorityPlayer);
    view['who has passed'] = s.passedBy ? seatOf(s.passedBy) : null;
  }
  for (const [seat, ps] of [['a', s.p1State], ['b', s.p2State]] as const) {
    const who = seat.toUpperCase();
    view[`${who}'s WP`] = ps.willPower;
    view[`${who}'s hand`] = [ps.hand.length, ps.hand.filter((c) => known.cards.has(c.id)).map((c) => c.id)];
    view[`${who}'s deck`] = ps.deck.length;
    view[`${who}'s yard`] = ps.yard.map(name);
    view[`${who}'s exile`] = ps.exile.map(name);
    view[`${who}'s cards in play`] = ps.battlefield.map((c) => [c.defId, c.exhausted, c.counters]);
    view[`${who}'s Ancient`] = ps.ancient?.defId ?? null;
    if (!s.winner && !s.finalBlow) view[`${who} has a new Ancient to choose`] = !!ps.needsNewAncient;
  }
  return view;
}

function viewOfModel(m: Model, known: Known): View {
  const name = (c: { id: string; def: string }): string => (known.cards.has(c.id) ? c.id : c.def);
  const view: View = {
    'the stack': m.stack.map((n) => [n, m.plays[n].card.id, m.plays[n].by, ...(m.plays[n].card.def === 'cancel' ? [m.plays[n].at] : [])]),
    'what was cast on it': m.plays.map((p, n) => [n, p.card.def, p.by, p.paid, p.takenBy ?? null]),
    'the winner': m.won ? [m.won.by, m.won.why] : null,
    'the final-blow window': m.window ? [m.window.striker, m.window.both] : null,
  };
  if (!m.won) {
    view.priority = m.holder;
    view['who has passed'] = m.passed;
  }
  for (const seat of SEATS) {
    const me = m.side[seat];
    const who = seat.toUpperCase();
    view[`${who}'s WP`] = me.wp;
    view[`${who}'s hand`] = [me.hand.length, me.hand.filter((c) => known.cards.has(c.id)).map((c) => c.id)];
    view[`${who}'s deck`] = me.deck.length;
    view[`${who}'s yard`] = me.yard.map(name);
    view[`${who}'s exile`] = me.exile.map(name);
    view[`${who}'s cards in play`] = me.play.map((c) => [c.def, c.tapped, c.hurt]);
    view[`${who}'s Ancient`] = me.ancient;
    if (!m.won && !m.window) view[`${who} has a new Ancient to choose`] = me.owes;
  }
  return view;
}

/** One thing that the game and the model say differently. */
export interface Difference {
  readonly what: string;
  readonly game: string;
  readonly model: string;
}

export function differences(s: GameState, m: Model, known: Known): Difference[] {
  const [game, model] = [viewOfGame(s, known), viewOfModel(m, known)];
  const found: Difference[] = [];
  for (const what of Object.keys(game)) {
    const [g, e] = [JSON.stringify(game[what]), JSON.stringify(model[what])];
    if (g !== e) found.push({ what, game: g, model: e });
  }
  // Whom the game waits for: whoever may strike a final blow, the player who has a new Ancient to choose, or whoever has priority.
  if (!m.won) {
    const waits = getPending(s)?.actors.map(seatOf).join();
    const should = m.window?.striker ?? asked(m) ?? m.holder;
    if (waits !== should) found.push({ what: 'whom the game waits for', game: String(waits), model: should });
  }
  return found;
}

// ---- One step, in both --------------------------------------------------------------------------------------------------

export interface Both {
  readonly state: GameState;
  readonly model: Model;
  readonly known: Known;
}
/** The names of the rituals and STACK WAR in the messages of a move. */
export const newsOf = (events: readonly GameEvent[]): string[] => events.flatMap((e) => (e.k === 'popup' ? [e.message] : []));

/** A move of the order as the player's client sends it, and as the model takes it. */
interface Real {
  readonly by: Seat;
  readonly action: GameAction;
  readonly model: (m: Model) => Model | Refusal;
}

/** The real moves of a step: the other player's turn to cast comes with a pass, and the top card resolves with two. */
export function movesOf(step: Step, { model: m, known }: Both): Real[] {
  const passBy = (by: Seat): Real => ({ by, action: { t: 'passPriority' }, model: (x) => pass(x, by) });
  if (step.t === 'top') return [passBy(m.holder), passBy(foe(m.holder))];
  const { by } = step;
  const before = m.holder === by ? [] : [passBy(m.holder)];
  if (step.t === 'use') {
    const at = m.side[by].ancient === 'smoldering_volcano' ? foe(by) : undefined;
    return [...before, { by, action: { t: 'useAncient', ...(at && { target: 'opponent' }) }, model: (x) => useAncient(x, by, at) }];
  }
  const cardId = inHand(m, by, step.t === 'exile' ? 'cancel' : step.def) ?? 'c9999';
  if (step.t === 'exile') return [...before, { by, action: { t: 'exileCancel', cardId }, model: (x) => exileCancel(x, by, cardId) }];
  const target = typeof step.at === 'number' ? known.entries[step.at] : step.at !== undefined ? 'opponent' : undefined;
  return [...before, { by, action: { t: 'playCard', cardId, ...(target !== undefined && { target }) }, model: (x) => cast(x, by, cardId, step.at) }];
}

export const chooseMove = (by: Seat, m: Model): Real => {
  const defId = newAncient(m, by);
  return { by, action: { t: 'reselectAncient', defId }, model: (x) => choose(x, by, defId) };
};

/** What came of a move: both went on, both refused it, or only one of them did. */
export type Outcome =
  | { readonly t: 'on'; readonly both: Both; readonly differences: Difference[]; readonly news: readonly string[] }
  | { readonly t: 'refused' }
  | { readonly t: 'split'; readonly differences: Difference[] };

export function move(both: Both, real: Real, ctx: ApplyCtx): Outcome {
  const r = applyAction(both.state, UID[real.by], real.action, ctx);
  const m = real.model(both.model);
  if (typeof m === 'string') {
    return r.ok ? { t: 'split', differences: [{ what: `a move that is refused: ${real.action.t}`, game: 'accepted', model: m }] } : { t: 'refused' };
  }
  if (!r.ok) return { t: 'split', differences: [{ what: `a move that is accepted: ${real.action.t}`, game: r.reason, model: 'accepted' }] };
  // A card that was just cast is the newest entry of the stack. When the stack is empty, the numbers begin again.
  const entries = m.plays.length === 0 ? [] : real.action.t === 'playCard' ? [...both.known.entries, r.state.stack[r.state.stack.length - 1].id] : both.known.entries;
  const known = { ...both.known, entries };
  const found = differences(r.state, m, known);
  return { t: 'on', both: { state: r.state, model: m, known }, differences: found, news: newsOf(r.events) };
}

export function begin(table: Table): Both {
  const state = startGame(table);
  const model = modelOf(state);
  const cards = new Set(SEATS.flatMap((s) => [...model.side[s].hand, ...model.side[s].yard].map((c) => c.id)));
  const both: Both = { state, model, known: { entries: [], cards } };
  expect(differences(state, model, both.known)).toEqual([]);
  return both;
}
