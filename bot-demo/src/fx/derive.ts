// What a move did, as effects to hear and to see: read from the game before it and after it, so the rules know nothing
// of effects. Pure. It tells the player nothing that the board doesn't: a card that goes between places which are both
// hidden from them has no face here, and no id.
import type { CardInstance, GameState, PlayerGameState } from '../types';
import type { GameAction, Uid } from '../game/actions/types';
import type { GameEvent } from '../game/events';
import { CARD_DEFS } from '../game/constants';
import { getPlayerState } from '../game/engine';
import { damagePrevented, isBeing, isLandscape } from '../game/rules';
import type { SoundName } from './sounds';

export type Who = 'me' | 'them';
/** Where a card is seen: itself, by its id, or the place of a player it is in. */
export type Zone = 'deck' | 'hand' | 'yard' | 'exile' | 'stack' | 'play' | 'ritual' | 'ancient';
export interface Spot {
  readonly who: Who;
  readonly zone: Zone;
  readonly id?: string;
}

/** `at`: how long after the move it begins, in ms. */
export type Fx = { readonly at: number } & (
  | { readonly k: 'sound'; readonly name: SoundName }
  /** `defId` null: its back. */
  | { readonly k: 'fly'; readonly defId: string | null; readonly from: Spot; readonly to: Spot }
  | { readonly k: 'die'; readonly on: Spot; readonly defId: string }
  /** Will-Power gone (below 0) or come, or damage on a being. */
  | { readonly k: 'number'; readonly on: Spot | Who; readonly n: number }
  | { readonly k: 'clash'; readonly attacker: Spot; readonly against: Spot | Who }
  | { readonly k: 'glow'; readonly on: Spot | 'board' }
);

export interface Change {
  readonly before: GameState;
  readonly after: GameState;
  readonly move: { readonly by: Uid; readonly action: GameAction } | null;
  readonly events: readonly GameEvent[];
}

const STEP = 170;
/** More cards than this at once are a blur: the rest go without. */
const MOST_FLIGHTS = 8;

interface Place { readonly spot: Spot; readonly card: CardInstance; readonly seen: boolean }

function places(state: GameState, me: Uid): Map<string, Place> {
  const out = new Map<string, Place>();
  for (const [who, ps] of [['me', getPlayerState(state, me)], ['them', getPlayerState(state, state.player1 === me ? state.player2 : state.player1)]] as Array<[Who, PlayerGameState]>) {
    const put = (zone: Zone, cards: readonly CardInstance[], seen: boolean): void => {
      for (const card of cards) out.set(card.id, { spot: { who, zone, id: card.id }, card, seen });
    };
    put('deck', ps.deck, false);
    put('hand', ps.hand, who === 'me');
    put('yard', ps.yard, true);
    put('exile', ps.exile, true);
    put('stack', ps.limbo, true);
    put('play', ps.battlefield, true);
    put('ritual', ps.ritualZone, true);
    if (ps.ancient) put('ancient', [ps.ancient], true);
  }
  return out;
}

/** The moves that take Will-Power as a price, which hurts nobody. */
const PRICED: ReadonlySet<string> = new Set(['playCard', 'exileCancel', 'evolve', 'lastBreath', 'ritualForm', 'resolveRitualTarget']);

/** The cards that `action` names as given up. */
function givenUp(action: GameAction): readonly string[] {
  switch (action.t) {
    case 'sacrificeLandscape': return [action.cardId];
    case 'cultivate': case 'study': return action.sacrificeIds;
    case 'nourish': return [action.beingId];
    case 'sacAncientAndLandscapes': return action.landscapeIds;
    default: return [];
  }
}

const other = (state: GameState, uid: Uid): Uid => (state.player1 === uid ? state.player2 : state.player1);

/** What a Double Cancel Spike gives `uid` back: the price of the two Cancels right under the Spike. */
function refunded({ stack, stackHistoryPlays: plays }: GameState, uid: Uid): number {
  const at = plays.findIndex((p, i) => p.defId === 'spike' && plays[i - 1]?.defId === 'cancel' && plays[i - 2]?.defId === 'cancel');
  return at < 0 ? 0 : stack.slice(at - 2, at).filter(e => e.playerId === uid).reduce((sum, e) => sum + e.paid, 0);
}

/** The cards of the stack that a Cancel above them took, as the stack resolves from its top. */
function countered(state: GameState): Set<string> {
  const gone = new Set<string>();
  for (const { id, cardDefId, target } of [...state.stack].reverse()) if (cardDefId === 'cancel' && !gone.has(id) && target) gone.add(target);
  return gone;
}

/**
 * How many of the other player's cards went from their hand into the deck, and how many came out: 'a card for a card' of
 * Cavern of the See, a whole hand of the Field of Imagination. Counted from what everybody sees: that the same card came
 * back out is for its owner to know.
 */
function redrawn({ before, after, move }: Change, me: Uid): readonly [out: number, back: number] {
  const foe = other(before, me);
  if (before.pendingRecycle?.uid === me && !after.pendingRecycle) return [1, 1];
  if (move?.action.t !== 'useAncient' || move.by !== foe || getPlayerState(before, foe).ancient?.defId !== 'field_of_imagination') return [0, 0];
  return [getPlayerState(before, foe).hand.length, getPlayerState(after, foe).hand.length];
}

/** What to hear and see of `change`, for the player `me`. A snapshot (no move) and the choice of the Ancients have nothing. */
export function derive(change: Change, me: Uid): Fx[] {
  const { before, after, move, events } = change;
  if (move === null || !before.p1State.ancient && !before.p2State.ancient && before.turnNumber <= 1 && !before.started) return [];
  const { action, by } = move;
  const fx: Fx[] = [];
  const heard = new Set<string>();
  const say = (name: SoundName, at = 0): void => {
    if (heard.has(`${name}${at}`)) return;
    heard.add(`${name}${at}`);
    fx.push({ k: 'sound', name, at });
  };
  const whose = (uid: Uid): Who => (uid === me ? 'me' : 'them');
  const was = places(before, me);
  const is = places(after, me);

  // ── The stack, from its top ──
  const stays = new Set(after.stack.map(e => e.id));
  const lost = countered(before);
  const steps = new Map<string, number>();
  let clock = 0;
  const lines = events.flatMap(e => (e.k === 'log' ? e.lines : []));
  /** The rules stop where a player falls to 0: the cards under that one did nothing. (A Grow that wins says nothing itself.) */
  let stopped = false;
  const grown = new Map<Uid, number>();
  for (const entry of [...before.stack].reverse()) {
    if (stays.has(entry.id)) continue;
    const spell = CARD_DEFS[entry.cardDefId]?.spellType;
    if (stopped) continue;
    if (lost.has(entry.id)) say('countered', clock);
    else if (spell) {
      const line = lines.indexOf(`${CARD_DEFS[entry.cardDefId]?.name} resolved.`);
      if (line >= 0) lines.splice(line, 1);
      else {
        stopped = true;
        if (spell !== 'grow' || !after.winner) continue;
      }
      say(spell, clock);
      if (spell === 'grow') grown.set(entry.playerId, clock);
    }
    steps.set(entry.cardInstanceId, clock);
    clock += STEP;
  }

  // ── Combat ──
  // A being in the ritual zone is still in play, and fights.
  const fights = (id: string): Spot | undefined => {
    const spot = was.get(id)?.spot;
    return spot && (spot.zone === 'play' || spot.zone === 'ritual') ? spot : undefined;
  };
  if (before.combatStep === 'pre-damage' && after.combatStep === 'none' && !damagePrevented(after)) {
    const attacker = getPlayerState(before, before.currentTurn);
    const defender = other(before, before.currentTurn);
    const { blockers } = getPlayerState(before, defender);
    // The lists still name beings that have died since.
    const clashes = attacker.attackers.flatMap(id => {
      const spot = fights(id);
      const met = Object.keys(blockers).filter(b => blockers[b] === id);
      // Its blocker is gone: it stays blocked, and strikes nobody.
      const against = met.length === 0 ? whose(defender) : met.map(fights).find(b => b !== undefined);
      return spot && against ? [{ attacker: spot, against }] : [];
    });
    for (const clash of clashes) fx.push({ k: 'clash', at: clock, ...clash });
    if (clashes.length > 0) {
      say('hit', clock + STEP);
      clock += STEP;
    }
  }
  const hurtAt = clock;

  // ── Every card that is somewhere else ──
  const given = new Set(givenUp(action));
  let flights = 0;
  let dead = false;
  const fly = (at: number, defId: string | null, from: Spot, to: Spot): void => {
    if (flights++ < MOST_FLIGHTS) fx.push({ k: 'fly', at, defId, from, to });
  };
  const [out, back] = redrawn(change, me);
  for (let i = 0; i < out; i++) fly(0, null, { who: 'them', zone: 'hand' }, { who: 'them', zone: 'deck' });
  for (let i = 0; i < back; i++) fly(STEP, null, { who: 'them', zone: 'deck' }, { who: 'them', zone: 'hand' });
  if (out > 0) say('discard');
  if (back > 0) say('draw', STEP);
  /** The cards of a ritual go with it; no other card leaves the ritual zone for the yard but by its death. */
  const spent = (from: Spot): boolean => from.who === whose(by) && ['ritualForm', 'ritualDraw', 'resolveRitualTarget'].includes(action.t);
  for (const [id, now] of is) {
    const old = was.get(id);
    if (!old) {
      // It came from nowhere: a being that a ritual or the Nest of Swarm made.
      if (now.spot.zone === 'play') {
        fx.push({ k: 'glow', at: clock, on: now.spot });
        say('arrive', clock);
      }
      continue;
    }
    const [from, to] = [old.spot, now.spot];
    if (out > 0 && from.who === 'them' && !old.seen && !now.seen) continue;
    if (from.zone === to.zone && from.who === to.who) {
      if ((to.zone === 'play' || to.zone === 'ritual') && isBeing(now.card) && now.card.counters > old.card.counters) {
        fx.push({ k: 'number', at: hurtAt, on: to, n: old.card.counters - now.card.counters });
        say('hit', hurtAt);
      }
      continue;
    }
    const left = from.zone === 'play' || (from.zone === 'ritual' && !spent(from));
    const gone = left && (to.zone === 'yard' || to.zone === 'exile') && !given.has(id);
    // A card that the stack brought comes after it: a Grow's landscape with the Grow, a ritual's cards at the end.
    const at = steps.get(id) ?? (gone ? hurtAt : from.zone !== 'deck' ? 0 : to.zone === 'play' ? grown.get(from.who === 'me' ? me : other(before, me)) ?? clock : clock);
    if (gone && isBeing(now.card)) {
      fx.push({ k: 'die', at, on: from, defId: now.card.defId });
      dead = true;
    } else {
      const seen = old.seen || now.seen;
      const hide = ({ who, zone, id: card }: Spot): Spot => (seen ? { who, zone, id: card } : { who, zone });
      fly(at, seen ? now.card.defId : null, hide(from), hide(to));
    }
    if (given.has(id) || (gone && isLandscape(now.card))) say('sacrifice', at);
    else if (from.zone === 'deck' && to.zone === 'hand') say('draw', at);
    else if (from.zone === 'hand' && (to.zone === 'yard' || to.zone === 'deck')) say('discard', at);
    else if (to.zone === 'stack') say('cast', at);
    else if (to.zone === 'play' && from.zone !== 'ritual') say(isLandscape(now.card) ? 'landscape' : 'arrive', at);
  }
  if (dead) say('death', hurtAt + STEP / 2);

  // ── Will-Power ──
  for (const uid of [before.player1, before.player2]) {
    // The Double Cancel Spike gives back what its Cancels cost, in the move that its damage comes in.
    const refund = events.some(e => e.k === 'popup' && e.message.includes('DOUBLE CANCEL SPIKE'))
      ? refunded(before, uid) : 0;
    if (refund > 0) {
      fx.push({ k: 'number', at: hurtAt + 2 * STEP, on: whose(uid), n: refund });
      say('heal', hurtAt + 2 * STEP);
    }
    const n = getPlayerState(after, uid).willPower - getPlayerState(before, uid).willPower - refund;
    if (n === 0) continue;
    const price = n < 0 && uid === by && PRICED.has(action.t);
    const at = price || n > 0 ? 0 : hurtAt;
    fx.push({ k: 'number', at, on: whose(uid), n });
    if (n > 0) say('heal', at);
    else if (!price) say('hit', at);
  }

  // ── What the players declare ──
  if (action.t === 'declareAttackers' && action.on) say('attack');
  if (action.t === 'declareBlockers') say('block');
  if (action.t === 'lastBreath') {
    say('lastBreath');
    fx.push({ k: 'glow', at: 0, on: 'board' });
  }
  if (action.t === 'useAncient') {
    say('ancient');
    const ancient = getPlayerState(before, by).ancient;
    fx.push({ k: 'glow', at: 0, on: { who: whose(by), zone: 'ancient', ...(ancient ? { id: ancient.id } : {}) } });
  }
  // A ritual's message begins with its name in capitals.
  if (action.t !== 'lastBreath' && events.some(e => e.k === 'popup' && /^\S+ [-\dA-Z ]+: /.test(e.message))) {
    say('ritual', clock);
    fx.push({ k: 'glow', at: clock, on: 'board' });
  }
  if (after.winner) {
    if (!before.winner) say(after.winner === me ? 'win' : 'lose', clock + 2 * STEP);
  } else if (after.currentTurn !== before.currentTurn && after.currentTurn === me) say('turn', clock);
  return fx.sort((a, b) => a.at - b.at);
}
