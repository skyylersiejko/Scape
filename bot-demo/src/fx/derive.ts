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
const PRICED: ReadonlySet<string> = new Set(['playCard', 'exileCancel', 'evolve', 'lastBreath']);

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

/** The cards of the stack that a Cancel above them took, as the stack resolves from its top. */
function countered(state: GameState): Set<string> {
  const gone = new Set<string>();
  for (const { id, cardDefId, target } of [...state.stack].reverse()) if (cardDefId === 'cancel' && !gone.has(id) && target) gone.add(target);
  return gone;
}

/** What to hear and see of `change`, for the player `me`. A snapshot (no move) and the choice of the Ancients have nothing. */
export function derive({ before, after, move, events }: Change, me: Uid): Fx[] {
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
  const left = new Set(after.stack.map(e => e.id));
  const lost = countered(before);
  const steps = new Map<string, number>();
  let clock = 0;
  for (const entry of [...before.stack].reverse()) {
    if (left.has(entry.id)) continue;
    const spell = CARD_DEFS[entry.cardDefId]?.spellType;
    if (lost.has(entry.id)) say('countered', clock);
    else if (spell) say(spell, clock);
    steps.set(entry.cardInstanceId, clock);
    clock += STEP;
  }

  // ── Combat ──
  const fought = before.combatStep === 'pre-damage' && after.combatStep === 'none' && !damagePrevented(after) && !after.finalBlow;
  if (fought || (before.combatStep === 'pre-damage' && after.finalBlow)) {
    const attacker = getPlayerState(before, before.currentTurn);
    const other = before.currentTurn === before.player1 ? before.player2 : before.player1;
    const { blockers } = getPlayerState(before, other);
    // The lists still name beings that have died since.
    const attackers = attacker.attackers.filter(id => was.get(id)?.spot.zone === 'play');
    const [mine, theirs] = [whose(before.currentTurn), whose(other)];
    for (const id of attackers) {
      const met = Object.keys(blockers).filter(b => blockers[b] === id && was.get(b)?.spot.zone === 'play');
      fx.push({ k: 'clash', at: clock, attacker: { who: mine, zone: 'play', id }, against: met.length > 0 ? { who: theirs, zone: 'play', id: met[0] } : theirs });
    }
    if (attackers.length > 0) {
      say('hit', clock + STEP);
      clock += STEP;
    }
  }
  const hurtAt = clock;

  // ── Every card that is somewhere else ──
  const given = new Set(givenUp(action));
  let flights = 0;
  let dead = false;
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
    if (from.zone === to.zone && from.who === to.who) {
      if (now.spot.zone === 'play' && isBeing(now.card) && now.card.counters > old.card.counters) {
        fx.push({ k: 'number', at: hurtAt, on: to, n: old.card.counters - now.card.counters });
        say('hit', hurtAt);
      }
      continue;
    }
    const at = steps.get(id) ?? (to.zone === 'yard' && from.zone === 'play' && !given.has(id) ? hurtAt : 0);
    if ((from.zone === 'play' || from.zone === 'ritual') && (to.zone === 'yard' || to.zone === 'exile') && isBeing(now.card) && !given.has(id) && from.zone === 'play') {
      fx.push({ k: 'die', at, on: from, defId: now.card.defId });
      dead = true;
    } else if (flights < MOST_FLIGHTS) {
      const seen = old.seen || now.seen;
      const hide = ({ who, zone, id: card }: Spot): Spot => (seen ? { who, zone, id: card } : { who, zone });
      fx.push({ k: 'fly', at, defId: seen ? now.card.defId : null, from: hide(from), to: hide(to) });
      flights++;
    }
    if (given.has(id) || (from.zone === 'play' && to.zone === 'yard' && isLandscape(now.card))) say('sacrifice', at);
    else if (from.zone === 'deck' && to.zone === 'hand') say('draw', at);
    else if (from.zone === 'hand' && (to.zone === 'yard' || to.zone === 'deck')) say('discard', at);
    else if (to.zone === 'stack') say('cast', at);
    else if (to.zone === 'play' && from.zone !== 'ritual') say(isLandscape(now.card) ? 'landscape' : 'arrive', at);
  }
  // A being that was made in the game leaves nothing behind.
  for (const [id, old] of was) {
    if (is.has(id) || old.spot.zone !== 'play') continue;
    fx.push({ k: 'die', at: given.has(id) ? 0 : hurtAt, on: old.spot, defId: old.card.defId });
    if (given.has(id)) say('sacrifice');
    else dead = true;
  }
  if (dead) say('death', hurtAt + STEP / 2);

  // ── Will-Power ──
  for (const uid of [before.player1, before.player2]) {
    const n = getPlayerState(after, uid).willPower - getPlayerState(before, uid).willPower;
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
