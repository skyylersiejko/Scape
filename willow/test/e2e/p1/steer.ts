// Steering an online match to a state that natural play almost never reaches: a final-blow
// window (reports/fuzz.md, "Gaps": 27 in 5,000 fuzz games, all with a player who held its
// blows). A planner in Node plays both sides with the game's own reducer (applyAction) and a
// simple policy for two roles, until the state it looks for appears; the moves are then
// written as each player, through the emulator's rules, as their clients would write them
// (the cheat and disputes suites write the same way). The browsers then play the window
// itself. Not a test file.
//
// The roles, for a final blow:
//   - the striker keeps its Ignites and Spikes, plays landscapes (each is worth 1 WP in the
//     window) and beings, and brings its opponent low with Smoldering Volcano and attacks,
//     never below 1;
//   - the victim, once the striker's blows could finish it from 0 WP, brings the striker to
//     0 (Volcano, its own blows, attacks); before that it hurts the striker only down to a
//     margin. Nobody blocks.
// Both pick Smoldering Volcano (3 damage, any target, free, once).
import type { RulesTestEnvironment } from '@firebase/rules-unit-testing';
import type { CardInstance, GameState } from '../../../src/types';
import type { GameAction, Uid } from '../../../src/game/actions/types';
import { CARD_DEFS } from '../../../src/game/constants';
import { getPlayerState } from '../../../src/game/engine';
import { canFinalBlow } from '../../../src/game/finalBlow';
import { enumerateActions } from '../../../src/game/legal';
import { finalBlowStriker, getPending, opponentOf } from '../../../src/game/pending';
import { applyAction } from '../../../src/game/reducer';
import { prepareMove, toActOf } from '../../../src/match/online/moves';
import { moveUpdate, type MatchHead, type MatchMeta } from '../../../src/net/contract';
import type { Namespace } from '../mp/harness.ts';

/** One move of a plan: who makes it, and what. */
export interface Step {
  readonly by: Uid;
  readonly action: GameAction;
}

export interface SteerPlan {
  readonly striker: Uid;
  readonly steps: Step[];
  /** The state after the last step: the striker's window is open on its empty stack. */
  readonly state: GameState;
  /** Rollouts tried, this one included. */
  readonly tries: number;
}

/** What a rollout varies, so that another try plays another game. */
interface Knobs {
  /** The most landscapes each role keeps in play (ten would win the game). */
  readonly strikerLands: number;
  readonly victimLands: number;
  /** Before the victim is low enough, it hurts the striker only down to this. */
  readonly keepStriker: number;
}

const BLOWS: ReadonlySet<string> = new Set(['ignite', 'spike']);
/** Actions the policy never takes: leaving, claims, and what would turn the game in other directions. */
const NEVER: ReadonlySet<GameAction['t']> = new Set<GameAction['t']>([
  'concede', 'claimTimeout', 'claimAbandon', 'sacAncientAndLandscapes', 'sacrificeLandscape', 'discardThree', 'exileCancel',
  'ritualAdd', 'ritualRemove', 'ritualDraw', 'ritualForm', 'cultivate', 'study', 'evolve', 'nourish', 'lastBreath', 'reselectAncient', 'selectAncient',
  'recycle',
]);

const typeOf = (c: CardInstance | undefined): string | undefined => (c ? CARD_DEFS[c.defId]?.type : undefined);
const isBlow = (c: CardInstance | undefined): boolean => !!c && BLOWS.has(CARD_DEFS[c.defId]?.spellType ?? '');
const landsOf = (s: GameState, uid: Uid): number => getPlayerState(s, uid).battlefield.filter((c) => typeOf(c) === 'landscape').length;

/** Small seeded generator (mulberry32): the same seed plays the same rollout. */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const shuffled = <T>(list: readonly T[], rand: () => number): T[] => {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
};

/**
 * The most damage the striker's blows could deal from 0 WP, paying with its landscapes
 * (+1 WP each): Ignites first (1 WP for 2), then Spikes (3 for 4). An estimate to aim by;
 * the window itself is the engine's call (canFinalBlow).
 */
function reach(s: GameState, striker: Uid): number {
  const hand = getPlayerState(s, striker).hand;
  const ignites = hand.filter((c) => c.defId === 'ignite').length;
  const spikes = hand.filter((c) => c.defId === 'spike').length;
  let budget = landsOf(s, striker);
  const i = Math.min(ignites, budget);
  budget -= i;
  return 2 * i + 4 * Math.min(spikes, Math.floor(budget / 3));
}

/** Whether the striker would get its window if it hit 0 now: the engine's own test, on a copy at 0 WP. */
function ready(s: GameState, striker: Uid): boolean {
  const key = s.player1 === striker ? 'p1State' : 'p2State';
  return canFinalBlow({ ...s, [key]: { ...s[key], willPower: 0 } }, striker);
}

/** Being power the attackers would deal, for the beings `ids`. */
const powerOf = (s: GameState, uid: Uid, ids: readonly string[]): number =>
  ids.reduce((sum, id) => sum + (CARD_DEFS[getPlayerState(s, uid).battlefield.find((c) => c.id === id)?.defId ?? '']?.power ?? 0), 0);

/** The beings of `uid` that could attack now, strongest first. */
function readyBeings(s: GameState, uid: Uid): CardInstance[] {
  const ps = getPlayerState(s, uid);
  return ps.battlefield
    .filter((c) => typeOf(c) === 'being' && !c.exhausted && !ps.attackers.includes(c.id))
    .sort((x, y) => (CARD_DEFS[y.defId]?.power ?? 0) - (CARD_DEFS[x.defId]?.power ?? 0));
}

/** What a rollout is after: the striker's final-blow window, or a plain win of the striker ('life'). */
type Goal = 'finalBlow' | 'win';

/**
 * The candidates of `actor` in the order the policy wants them; the first the reducer takes
 * is played. Empty when the policy has nothing for this state. For a plain win the striker
 * attacks down to 3 or less and ends it with its Volcano; the other player only passes.
 */
function wishes(s: GameState, actor: Uid, striker: Uid, knobs: Knobs, rand: () => number, goal: Goal = 'finalBlow'): GameAction[] {
  const pending = getPending(s);
  if (!pending) return [];
  const all = enumerateActions(s, actor).filter((a) => !NEVER.has(a.t));
  const of = <T extends GameAction['t']>(t: T) => all.filter((a): a is Extract<GameAction, { t: T }> => a.t === t);
  const me = getPlayerState(s, actor);
  const card = (id: string) => me.hand.find((c) => c.id === id);
  const victim = opponentOf(s, striker);
  const x = getPlayerState(s, victim).willPower;
  const sw = getPlayerState(s, striker).willPower;
  const pass = [...of('passPriority'), ...of('finishBlocks'), ...of('advancePhase')];

  switch (pending.kind) {
    case 'discard': {
      // Blows last, and the striker's landscapes before its other cards once it has enough in play.
      const order = (a: Extract<GameAction, { t: 'discard' }>) => (isBlow(card(a.cardId)) ? 2 : typeOf(card(a.cardId)) === 'landscape' ? 0 : 1);
      return shuffled(of('discard'), rand).sort((p, q) => order(p) - order(q));
    }
    case 'blocks':
      return of('finishBlocks');
    case 'damageChoice':
      return of('chooseDamageMode').filter((a) => a.mode === 'additive');

    case 'stack': case 'predamage': case 'respond':
      return of('passPriority');
    case 'main':
      break;
    default:
      return [];
  }

  const out: GameAction[] = [];
  const isStriker = actor === striker;
  if (goal === 'win' && !isStriker) {
    out.push(...pass, ...of('endTurn'));
    return out;
  }
  // A plain win: nothing to keep back, all the way down.
  const lowEnough = goal === 'win' ? false : ready(s, striker);
  const reachOf = (state: GameState) => (goal === 'win' ? 0 : reach(state, striker));
  const target = (a: { target?: string }) => a.target === 'opponent';
  const lands = shuffled(of('playCard').filter((a) => typeOf(card(a.cardId)) === 'landscape'), rand);
  const beings = of('playCard')
    .filter((a) => typeOf(card(a.cardId)) === 'being' && (a.pay === undefined || a.pay.k === 'extraLandscape'))
    .sort((p, q) => (CARD_DEFS[card(q.cardId)!.defId]?.power ?? 0) - (CARD_DEFS[card(p.cardId)!.defId]?.power ?? 0));
  const volcano = of('useAncient').filter(target);

  if (s.phase === 'play1' || s.phase === 'play2') {
    if (landsOf(s, actor) < (isStriker ? knobs.strikerLands : knobs.victimLands)) out.push(...lands);
    out.push(...beings);
    if (isStriker) {
      // Down to what the blows can finish, never below 1; for a plain win it is the last move, or none.
      if (goal === 'win' ? x <= 3 : !lowEnough && x > reachOf(s) && x - 3 >= 1) out.push(...volcano);
    } else {
      const blows = of('playCard').filter((a) => isBlow(card(a.cardId)) && target(a));
      const affordable = (a: Extract<GameAction, { t: 'playCard' }>) => x - (CARD_DEFS[card(a.cardId)!.defId]?.cost ?? 0) >= 1;
      if (lowEnough) {
        out.push(...volcano, ...blows.filter(affordable));
      } else {
        if (sw - 3 >= knobs.keepStriker) out.push(...volcano);
        out.push(...blows.filter((a) => affordable(a) && sw - (card(a.cardId)!.defId === 'spike' ? 4 : 2) >= knobs.keepStriker));
      }
    }
    if (s.phase === 'play2') out.push(...of('endTurn'));
    out.push(...of('advancePhase'), ...of('endTurn'));
    return out;
  }

  if (s.phase === 'combat') {
    // Attackers one at a time (the reducer takes one list per move), then on to blocks.
    const opponentWp = isStriker ? x : sw;
    const attacking = powerOf(s, actor, me.attackers);
    const left = opponentWp - attacking;
    const next = readyBeings(s, actor).find((c) => {
      const power = CARD_DEFS[c.defId]?.power ?? 0;
      if (isStriker) return !lowEnough && left > reachOf(s) && left - power >= 1;
      return lowEnough || left - power >= knobs.keepStriker;
    });
    if (next) out.push(...of('declareAttackers').filter((a) => a.on && a.cardIds.length === 1 && a.cardIds[0] === next.id));
    out.push(...pass, ...of('endTurn'));
    return out;
  }
  out.push(...pass, ...of('endTurn'));
  return out;
}

export interface PlanOptions {
  /** The writer's clock for the rollouts (the reducer reads it only for claims and deadlines). */
  readonly now: number;
  /** Who should strike; both players by turns when not given. */
  readonly striker?: Uid;
  readonly tries?: number;
  readonly maxSteps?: number;
  readonly seed?: number;
}

/**
 * Plays rollouts from `start` (a state in play, after both picks) until one opens a
 * final-blow window: the steps up to and including the move that opens it. Null when no
 * rollout did.
 */
export function planFinalBlow(start: GameState, opts: PlanOptions): SteerPlan | null {
  const tries = opts.tries ?? 60;
  const maxSteps = opts.maxSteps ?? 900;
  for (let t = 0; t < tries; t++) {
    const rand = random((opts.seed ?? 1) * 7919 + t);
    const striker = opts.striker ?? (t % 2 === 0 ? start.player1 : start.player2);
    const knobs: Knobs = {
      strikerLands: 5 + Math.floor(rand() * 3),
      victimLands: 3 + Math.floor(rand() * 3),
      keepStriker: 6 + Math.floor(rand() * 8),
    };
    let s = start;
    const steps: Step[] = [];
    for (let i = 0; i < maxSteps; i++) {
      if (finalBlowStriker(s) === striker && (s.stack?.length ?? 0) === 0) return { striker, steps, state: s, tries: t + 1 };
      if (s.winner || s.aborted || finalBlowStriker(s)) break;
      const actor = toActOf(s);
      if (!actor) break;
      let moved = false;
      for (const action of wishes(s, actor, striker, knobs, rand)) {
        const r = applyAction(s, actor, action, { now: opts.now + i * 50, online: true });
        if (!r.ok) continue;
        steps.push({ by: actor, action });
        s = r.state;
        moved = true;
        break;
      }
      if (!moved) break;
    }
  }
  return null;
}

/**
 * Plays rollouts from `start` until `winner` wins outright ('life': the other player hits 0 with
 * no final blow to strike): the steps up to and including the winning move, which carries the
 * claim. The other player only passes. The winning move is the winner's own, their Volcano's: combat
 * damage comes with the other player's pass, whose claim would be their yes to it. Null when no rollout did.
 */
export function planWin(start: GameState, winner: Uid, opts: Omit<PlanOptions, 'striker'>): SteerPlan | null {
  const tries = opts.tries ?? 20;
  const maxSteps = opts.maxSteps ?? 900;
  for (let t = 0; t < tries; t++) {
    const rand = random((opts.seed ?? 1) * 104_729 + t);
    const knobs: Knobs = { strikerLands: 5 + Math.floor(rand() * 3), victimLands: 0, keepStriker: 0 };
    let s = start;
    const steps: Step[] = [];
    for (let i = 0; i < maxSteps && !s.winner && !s.aborted; i++) {
      const actor = toActOf(s);
      if (!actor) break;
      let moved = false;
      for (const action of wishes(s, actor, winner, knobs, rand, 'win')) {
        const r = applyAction(s, actor, action, { now: opts.now + i * 50, online: true });
        if (!r.ok) continue;
        steps.push({ by: actor, action });
        s = r.state;
        moved = true;
        break;
      }
      if (!moved) break;
    }
    if (s.winner === winner && s.endReason === 'life' && steps.at(-1)!.by === winner) return { striker: winner, steps, state: s, tries: t + 1 };
  }
  return null;
}

const SERVER_TIMESTAMP = { '.sv': 'timestamp' };

/**
 * Writes `steps` from `state` (the state at the match's head) as their players, one after
 * the other, each on the head the server holds: the action entry and the head in one
 * update, which the rules check as they check a client's. Returns the state after the last.
 */
export async function writeSteps(
  rules: RulesTestEnvironment, ns: Namespace, mid: string, meta: Pick<MatchMeta, 'a' | 'b'>, state: GameState, steps: readonly Step[],
): Promise<GameState> {
  const dbs = new Map<Uid, ReturnType<ReturnType<RulesTestEnvironment['authenticatedContext']>['database']>>();
  const db = (uid: Uid) => {
    if (!dbs.has(uid)) dbs.set(uid, rules.authenticatedContext(uid).database());
    return dbs.get(uid)!;
  };
  let s = state;
  for (const step of steps) {
    const head = await ns.rest<MatchHead>(`matches/${mid}/head`);
    if (!head) throw new Error(`match ${mid}: no head`);
    const move = prepareMove(s, step.by, step.action, { mid, seq: head.seq + 1, now: Date.now() });
    if (!move.ok) throw new Error(`match ${mid}, seq ${head.seq + 1}: ${move.reason}`);
    await db(step.by).ref().update(moveUpdate(move.write, SERVER_TIMESTAMP, { meta, head }));
    s = move.next;
  }
  return s;
}
