// FINAL BLOW (the owner's rules for 0 WP, Thu 3 Dec 2026; zero-WP plan E5, Q3 = A).
//
// A player who hits zero may still strike before the game ends, if that can bring the
// opponent below 1 WP. A final blow is an Ignite or a Spike from the hand, aimed at the
// opponent, paid with the striker's WP plus harvested landscapes (+1 WP each). Several
// cards may be cast. The window itself is `state.finalBlow`; its gates and decision are
// the engine's and the reducer's. This module only plans: which landscapes to harvest
// and which cards to cast, for the striker (finalBlowPlan, canFinalBlow) and for the
// player answering it (cheapestBlows with the paying rule of Q2 = B).
//
// Pure functions of the state: no clock, no randomness, inputs never changed. The
// numbers are the engine's: a card's cost is its CARD_DEFS cost, paid as playCard pays
// it, and its damage is measured by running the engine's own stack resolution on a
// scratch copy of the state, so the plans follow any change to Ignite or Spike.
import type { GameState, PlayerGameState, StackEntry } from '../types';
import type { GameAction } from './actions/types';
import { CARD_DEFS } from './constants';
import { getPlayerState, resolveTopOfStack } from './engine';
import { opponentOf } from './pending';

/** Moves that put blows on the stack: what to harvest, what to cast, and the actions that do it. */
export interface FinalBlowPlan {
  /** The caster, and the actor of every action. */
  uid: string;
  /** The caster's opponent, whom every card is aimed at. */
  target: string;
  /** Landscape instance ids to harvest first, +1 WP each: exhausted ones first, then untapped, each in battlefield order. */
  harvest: string[];
  /** Hand card instance ids (Ignites and Spikes) to cast after the harvests, in this order (their hand order). */
  cast: string[];
  /** The card definition id of each `cast` entry, in the same order ('ignite' or 'spike'). */
  castDefIds: string[];
  /** The WP the casts cost together. */
  cost: number;
  /** The damage the cast cards add to what the stack already deals the target, by the engine's resolution. */
  damage: number;
  /**
   * Exactly what to dispatch as `uid`, in order: `sacrificeLandscape` for each harvest,
   * then `playCard` of each cast card with target 'opponent'.
   */
  actions: GameAction[];
}

/** What cheapestBlows must find. */
export interface BlowOptions {
  /**
   * The damage the new cards must add to what the cards already on the stack deal the
   * caster's opponent. finalBlowPlan passes the opponent's WP minus that stack damage.
   * 0 or less: any one castable card will do (an answer, or a blow whose only job is to
   * be the last card on the stack).
   */
  needed: number;
  /**
   * The paying rule of Q2 = B, for the player answering a final blow: harvest only while
   * below 1 WP. Every harvest comes before the first cast, so the caster harvests up to
   * 1 WP at most, and none from 1 WP or more. Default false: any of its landscapes.
   */
  harvestOnlyBelow1?: boolean;
  /** Cast at most this many cards (an answer is one card each time its player holds priority). Default: no limit. */
  maxCasts?: number;
}

/** The spells that can be blows: an Ignite or a Spike aimed at a player (Q3 = A). */
const BLOW_SPELLS: ReadonlySet<string> = new Set(['ignite', 'spike']);

/** Every player's WP in the damage probe: far above any WP or damage in the game, so no hit reaches 0. */
const PROBE_WP = 1_000_000;

const isPlayer = (state: GameState, uid: string): boolean => uid === state.player1 || uid === state.player2;

/**
 * True when `uid` has a lethal final blow now: finalBlowPlan finds one. Pure; ignores who
 * holds priority and the phase, and needs no open window (the engine asks before it
 * opens one).
 */
export function canFinalBlow(state: GameState, uid: string): boolean {
  return finalBlowPlan(state, uid) !== null;
}

/**
 * The cheapest lethal final blow for `uid` against its opponent, or null when there is
 * none (or the game is over, or `uid` is not a player).
 *
 * - Lethal: the opponent ends below 1 WP once the stack has resolved, counting the
 *   cards already on it (stackDamageTo). That is, the damage is at least the opponent's
 *   WP. An opponent already below 1 falls to any castable blow, and so does one in a
 *   window of `uid`'s that opened with both players below 1 (`state.finalBlow.both`):
 *   there the last card on the stack decides, whatever WP the opponent has gained.
 * - Cheapest: fewer harvests, then fewer cards, then less WP spent (cheapestBlows).
 * - On a window's empty stack this is what the popup offers and what Willow strikes
 *   with. With the striker's blows already on the stack, it is the cheapest card that
 *   puts the striker's card last again.
 * - Ignores who holds priority and the phase, and needs no open window; of a window it
 *   reads only `both`. The caller decides when to play the plan, and the reducer's gates
 *   apply to every action.
 */
export function finalBlowPlan(state: GameState, uid: string): FinalBlowPlan | null {
  if (!isPlayer(state, uid)) return null;
  const target = opponentOf(state, uid);
  const open = state.finalBlow;
  const lastCardDecides = !!open && open.uid === uid && open.both === true;
  const needed = lastCardDecides
    ? -Infinity
    : getPlayerState(state, target).willPower - stackDamageTo(state, target);
  return cheapestBlows(state, uid, { needed });
}

/**
 * The cheapest set of blows `uid` can put on the stack against its opponent now that adds
 * at least `opts.needed` damage, or null when there is none (or the game is over, or `uid`
 * is not a player). Shared by finalBlowPlan, the striker's later blows and the answer to
 * a final blow, so the payment and damage rules live here only.
 *
 * - Cards: the Ignites and Spikes in `uid`'s hand, each cast at 'opponent'. Of equal
 *   cards, the first ones in the hand.
 * - Paying mirrors the engine. playCard refuses a spell whose CARD_DEFS cost is above the
 *   caster's WP, and takes the cost from it; sacrificeLandscape removes one of the
 *   caster's landscapes, exhausted or not, for +1 WP. All harvests come before the first
 *   cast, so a plan needs WP + harvests >= its total cost, with as few harvests as that
 *   allows. WP may be negative.
 * - Damage: the engine's resolution of the stack with the new cards on top, minus the
 *   stack's damage on its own (stackDamageTo).
 * - Cheapest: the fewest harvests, then the fewest cards, then the least WP spent, then
 *   the most damage.
 * - Ignores who holds priority, the phase, and whether a window is open.
 */
export function cheapestBlows(state: GameState, uid: string, opts: BlowOptions): FinalBlowPlan | null {
  if (!isPlayer(state, uid) || state.winner || state.aborted) return null;
  const maxCasts = opts.maxCasts ?? Infinity;
  const target = opponentOf(state, uid);
  const ps = getPlayerState(state, uid);
  const lands = harvestOrder(ps);
  const harvestCap = opts.harvestOnlyBelow1 ? harvestsBelow1(ps.willPower, lands.length) : lands.length;
  const groups = blowsInHand(ps);
  const handIndex = new Map(ps.hand.map((c, i) => [c.id, i] as const));
  const stackDamage = stackDamageTo(state, target);

  let best: { rank: number[]; cast: Array<{ id: string; defId: string }>; cost: number; damage: number } | null = null;
  for (const counts of countVectors(groups.map(g => g.ids.length))) {
    const cards = counts.reduce((a, n) => a + n, 0);
    if (cards === 0 || cards > maxCasts) continue;
    const cost = counts.reduce((a, n, i) => a + n * groups[i].cost, 0);
    const harvests = Math.max(0, cost - ps.willPower);
    if (!(harvests <= harvestCap)) continue;
    const rank = [harvests, cards, cost];
    // Damage only breaks a tie on the rank, so a worse rank is not worth measuring.
    if (best && compareRanks(rank, best.rank) > 0) continue;
    const cast = groups
      .flatMap((g, i) => g.ids.slice(0, counts[i]).map(id => ({ id, defId: g.defId })))
      .sort((a, b) => (handIndex.get(a.id) ?? 0) - (handIndex.get(b.id) ?? 0));
    const damage = damageTo(state, [...(state.stack ?? []), ...probeEntries(uid, cast)], target) - stackDamage;
    if (!(damage >= opts.needed)) continue;
    if (best && compareRanks(rank, best.rank) === 0 && damage <= best.damage) continue;
    best = { rank, cast, cost, damage };
  }
  if (!best) return null;

  const harvest = lands.slice(0, best.rank[0]);
  const actions: GameAction[] = [
    ...harvest.map((cardId): GameAction => ({ t: 'sacrificeLandscape', cardId })),
    ...best.cast.map((c): GameAction => ({ t: 'playCard', cardId: c.id, target: 'opponent' })),
  ];
  return {
    uid,
    target,
    harvest,
    cast: best.cast.map(c => c.id),
    castDefIds: best.cast.map(c => c.defId),
    cost: best.cost,
    damage: best.damage,
    actions,
  };
}

/**
 * The WP `uid` loses once every card now on the stack has resolved, last in first out,
 * entry by entry as the engine resolves them (resolveTopOfStack: no stack rituals and no
 * STACK WAR, as in a final-blow window). Measured on a copy of the state in which no
 * player's WP can reach 0, so no win check interferes. WP never goes up while a stack
 * resolves, so `uid` ends below 1 exactly when its WP minus this is below 1.
 * 0 for a uid that is not a player.
 */
export function stackDamageTo(state: GameState, uid: string): number {
  if (!isPlayer(state, uid)) return 0;
  return damageTo(state, state.stack ?? [], uid);
}

/** The WP `victim` loses when `stack` (bottom first) resolves on a copy of `state`, by the engine. */
function damageTo(state: GameState, stack: readonly StackEntry[], victim: string): number {
  if (stack.length === 0) return 0;
  let probe: GameState = {
    ...state,
    winner: undefined,
    finalBlow: undefined,
    stack: [...stack],
    p1State: { ...state.p1State, willPower: PROBE_WP },
    p2State: { ...state.p2State, willPower: PROBE_WP },
  };
  // One entry at a time (a Cancel takes the entry under it too), until the stack is empty
  // or the engine stops resolving.
  for (let left = probe.stack.length; left > 0; left = probe.stack.length) {
    probe = resolveTopOfStack({ ...probe, winner: undefined });
    if (probe.stack.length >= left) break;
  }
  return PROBE_WP - getPlayerState(probe, victim).willPower;
}

/** Stack entries for `cards` cast by `uid` at its opponent, in cast order, for the damage probe only. */
function probeEntries(uid: string, cards: ReadonlyArray<{ id: string; defId: string }>): StackEntry[] {
  return cards.map((c, i) => ({
    id: `probe${i}`, cardInstanceId: c.id, cardDefId: c.defId, playerId: uid, target: 'opponent',
  }));
}

/** The player's landscapes in harvest order: exhausted ones first, then untapped, each in battlefield order. */
function harvestOrder(ps: PlayerGameState): string[] {
  const lands = ps.battlefield.filter(c => CARD_DEFS[c.defId]?.type === 'landscape');
  return [...lands.filter(c => c.exhausted), ...lands.filter(c => !c.exhausted)].map(c => c.id);
}

/** How many of `lands` landscapes a player at `wp` may harvest when each harvest needs WP below 1. */
function harvestsBelow1(wp: number, lands: number): number {
  let n = 0;
  while (n < lands && wp + n < 1) n++;
  return n;
}

/** The blows in the hand, grouped by card definition in order of first appearance, with their cost as playCard charges it. */
function blowsInHand(ps: PlayerGameState): Array<{ defId: string; cost: number; ids: string[] }> {
  const groups: Array<{ defId: string; cost: number; ids: string[] }> = [];
  for (const c of ps.hand) {
    const def = CARD_DEFS[c.defId];
    if (def?.type !== 'spell' || !BLOW_SPELLS.has(def.spellType ?? '')) continue;
    let group = groups.find(g => g.defId === c.defId);
    if (!group) {
      group = { defId: c.defId, cost: def.cost ?? 0, ids: [] };
      groups.push(group);
    }
    group.ids.push(c.id);
  }
  return groups;
}

/** Every vector of counts with 0 <= v[i] <= limits[i]. */
function countVectors(limits: readonly number[]): number[][] {
  let out: number[][] = [[]];
  for (const limit of limits) {
    const next: number[][] = [];
    for (const v of out) for (let n = 0; n <= limit; n++) next.push([...v, n]);
    out = next;
  }
  return out;
}

/** Lexicographic comparison of two ranks: negative when `a` is cheaper. */
function compareRanks(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}
