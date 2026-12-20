// What a player did in a game that nobody else can vouch for: the achievements that rest on
// the player's word (docs/multiplayer/CONTRACT.md §4.15), without Willow's two, for which it
// is enough to know who the opponent was.
//
// It hears the changes of one match (MatchController.ts), against Willow and online alike,
// compares each state with the one before, and keeps a few notes in between. Pure: no clock,
// no storage, and the states are never changed.
import type { CardInstance, GameState } from '../types';
import type { ActionType, Uid } from '../game/actions/types';
import { CARD_DEFS } from '../game/constants';
import { findStackRitual, getPlayerState, unblockedAttackers } from '../game/engine';
import { opponentOf } from '../game/pending';
import type { MatchUpdate } from './MatchController';

/**
 * - `ritual`: completed a ritual: with a move of their own, on the stack with the last card of
 *   it, or with a Cancel that exiled the opponent's yard. STACK WAR is none.
 * - `times`: dealt BIG_COMBAT damage or more in one combat, counted as they chose.
 * - `above`: won with the opponent at 0 WP, and only flyers had done damage to the opponent.
 *   What the opponent paid doesn't count.
 * - `thread`: won with 1 WP left.
 * - `untouched`: won, and no being had left their side of the board, sacrificed ones included.
 *
 * Each once a game at most. A win because the opponent conceded, ran out of time or stayed
 * away gives none of the last three.
 */
export type Feat = 'ritual' | 'times' | 'above' | 'thread' | 'untouched';

export const BIG_COMBAT = 20;

/** The moves of a ritual. Each raises the ritual's notice once the ritual is complete. */
const RITUAL_MOVES: ReadonlySet<ActionType> = new Set<ActionType>([
  'ritualAdd', 'ritualDraw', 'cultivate', 'study', 'evolve', 'nourish', 'lastBreath', 'sacAncientAndLandscapes',
]);
/** The moves that cost their player WP: what they cast, in a ritual too, and what an ability takes. */
const PAID_MOVES: ReadonlySet<ActionType> = new Set<ActionType>([
  'playCard', 'ritualAdd', 'resolveRitualTarget', 'evolve', 'study', 'lastBreath',
]);
/** The ends of a game that was not played to its end. */
const CUT_SHORT: ReadonlySet<string> = new Set(['concede', 'afk', 'abandon']);
/** The moves before the first turn: each player chooses an Ancient. */
const STARTING_MOVES = 2;

const isBeing = (c: CardInstance) => CARD_DEFS[c.defId]?.type === 'being';

export interface GameWatch {
  /** Takes the next update of the match and says what it achieved. */
  hear(update: MatchUpdate): Feat[];
  /** The most damage the player has dealt in one combat of this game. */
  readonly combat: number;
}

/**
 * Watches one game for `me`, from the state `start` on. It has to hear every update of the match,
 * in order.
 *
 * A page that was loaded in the middle of a match has not seen what came before. It can't say
 * `above` or `untouched` then.
 */
export function watchGame(me: Uid, start: GameState): GameWatch {
  let last = start;
  let most = 0;
  let sawAll = start.seq <= STARTING_MOVES;
  let lostBeing = false;
  let hitByFlyers = false;
  let hitByOthers = false;
  const told = new Set<Feat>();

  function hear(update: MatchUpdate): Feat[] {
    const before = last;
    const { state, events, move } = update;
    last = state;
    if (!move) {
      if (state.seq !== before.seq && state.seq > STARTING_MOVES) sawAll = false;
      return [];
    }
    const foe = opponentOf(state, me);
    const done: Feat[] = [];

    if (events.some((e) => e.k === 'popup') && completedRitual(me, before, update)) done.push('ritual');

    const combat = before.currentTurn === me ? combatOf(before, update) : null;
    if (combat) {
      most = Math.max(most, combat.damage);
      if (combat.damage >= BIG_COMBAT) done.push('times');
      if (combat.damage > 0 && combat.by.every((c) => CARD_DEFS[c.defId]?.isFlyer)) hitByFlyers = true;
      else if (combat.damage > 0) hitByOthers = true;
    } else if (willPower(state, foe) < willPower(before, foe) && !(move.by === foe && PAID_MOVES.has(move.action.t))) {
      hitByOthers = true;
    }

    const there = new Set(board(state, me).map((c) => c.id));
    if (board(before, me).some((c) => isBeing(c) && !there.has(c.id))) lostBeing = true;

    const over = events.find((e) => e.k === 'gameOver');
    if (over?.winner === me && !CUT_SHORT.has(over.why)) {
      if (willPower(state, me) === 1) done.push('thread');
      if (sawAll && !lostBeing) done.push('untouched');
      if (sawAll && hitByFlyers && !hitByOthers && willPower(state, foe) < 1) done.push('above');
    }
    return done.filter((feat) => !told.has(feat) && told.add(feat));
  }

  return {
    hear,
    get combat() {
      return most;
    },
  };
}

const willPower = (state: GameState, uid: Uid) => getPlayerState(state, uid).willPower;

/** The cards a player has on the board; those in the ritual zone may still come back. */
function board(state: GameState, uid: Uid): CardInstance[] {
  const ps = getPlayerState(state, uid);
  return [...ps.battlefield, ...ps.ritualZone];
}

/** Whether the ritual that `update` gave notice of was completed by `me`. */
function completedRitual(me: Uid, before: GameState, { state, move }: MatchUpdate): boolean {
  if (move && RITUAL_MOVES.has(move.action.t)) return move.by === me;
  // Any other move that gives the notice resolved the stack. A spell that the opponent studied
  // goes into exile by itself; what is there besides, a Cancel's ritual has brought.
  const foe = opponentOf(state, me);
  const studied = before.stack.filter((e) => e.studied && e.playerId === foe).length;
  const exiled = getPlayerState(state, foe).exile.length - getPlayerState(before, foe).exile.length > studied;
  return exiled || findStackRitual(before.stackHistoryPlays)?.by === me;
}

/** The combat that `update` decided: who was not blocked, and the damage they did. Null when it decided none. */
function combatOf(before: GameState, { events, move }: MatchUpdate): { by: CardInstance[]; damage: number } | null {
  // Who runs out of time deals the sum (game/pending.ts).
  const mode = move?.action.t === 'chooseDamageMode' ? move.action.mode
    : events.some((e) => e.k === 'timeout' && e.kind === 'damageChoice') ? 'additive' : null;
  if (!mode) return null;
  const by = unblockedAttackers(before);
  const powers = by.map((c) => CARD_DEFS[c.defId]?.power ?? 0);
  if (powers.length === 0) return { by, damage: 0 };
  return { by, damage: mode === 'additive' ? powers.reduce((a, b) => a + b) : powers.reduce((a, b) => a * b) };
}
