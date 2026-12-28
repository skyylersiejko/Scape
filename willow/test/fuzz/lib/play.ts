// Playing a fuzz game from a seed (not a test file): who acts, with what, and when.
//
// Online, each step is a race between the writes the two clients would send on the same
// head, as in a real match: the player's move after they have thought, for anything from no
// time to longer than a turn clock; their own client's claim when their time runs out; and
// the waiting player's claim turnGraceMs after that. The claims go out when the clients'
// own plan says (match/online/deadlines.ts), by clocks that are off by up to 3 s (0.3 s with
// the shorter limits), and a write may hang on a slow network. The earliest write that counts
// lands: a claim that comes too early is refused by the time that it names itself, and sent
// again. Rarely, someone concedes, at any moment, or claims their own timeout with time left.
//
// Some games have a player who stops playing (model.ts IdleKind), one who thinks until just
// before every deadline and passes only when nothing else is left to do, or one whose client
// sleeps while they play on. Some are made for moments that are rare otherwise: a final-blow
// window, and a long game in which four extra times are saved up. And every few moves the
// waiting player claims too early, with an honest client and with a modified one.
import type { GameState } from '../../../src/types';
import type { GameAction, Uid } from '../../../src/game/actions/types';
import { ANCIENTS } from '../../../src/game/constants';
import { getPlayerState } from '../../../src/game/engine';
import { getPending } from '../../../src/game/pending';
import { applyAction } from '../../../src/game/reducer';
import { legalActions } from '../../../src/game/legal';
import { inPlay } from '../../../src/game/rules';
import { LIMITS, type Limits } from '../../../src/net/contract';
import { planTurnDeadline } from '../../../src/match/online/deadlines';
import { claimDue } from '../../../src/match/online/moves';
import { chooseAction, seededRandom } from '../../match/online/driver';
import { everyAction } from '../../legal/brute';
import { FuzzGame, type GameOptions } from './game';
import { finalChecks } from './final';
import { LIMIT_SETS, PACES, T0, other, show, type GameSpec, type IdleKind, type Pace, type PolicyName, type Step, type StepKind } from './model';

const CLAIM: GameAction = { t: 'claimTimeout' };
/** Moves the policies never pick: claims and concessions are events of their own. */
const EVENTS: ReadonlySet<string> = new Set(['concede', 'claimTimeout', 'claimAbandon']);
const CONCEDE_PER_STEP = 0.0015;
/** How often a player claims their own timeout while they still have time: they may, at any time. */
const SKIP_PER_STEP = 0.006;

type Rand = () => number;
const pick = <T>(xs: readonly T[], rand: Rand): T => xs[Math.floor(rand() * xs.length)];

/** A seed's game: mode, limits, players, picks, clocks, policies, paces and scenario, all from the seed. */
export function specFor(seed: number, over: Partial<GameSpec> = {}): GameSpec {
  const rand = seededRandom(Math.imul(seed, 2654435761) ^ 0x5ca9e);
  const mode = over.mode ?? (seed % 4 === 3 ? 'local' : 'online');
  const set = rand();
  const limits: GameSpec['limits'] = set < 0.3 ? 'test' : set < 0.55 ? 'odd' : 'prod';
  const L: Limits = LIMIT_SETS[limits];
  const alnum = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const word = (n: number, chars = alnum) => Array.from({ length: n }, () => pick(chars.split(''), rand)).join('');
  const a = `${word(1, 'abcdefghijklmnopqrstuvwxyz')}${word(3 + Math.floor(rand() * 25))}`;
  let b = `${word(1, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789')}${word(3 + Math.floor(rand() * 25))}`;
  if (b === a) b = `${b}x`;
  const mid = `-${word(19, `${alnum}-_`)}`;
  const matchSeed = word(32, '0123456789abcdef');
  const firstPick = 1_000 + Math.floor(rand() * (L.ancientMs - 1_000));
  const secondPick = firstPick + Math.floor(rand() * 1_500);
  const aFirst = rand() < 0.5;
  const picks = {
    [a]: { d: pick(ANCIENTS, rand), at: T0 + (aFirst ? firstPick : secondPick) },
    [b]: { d: pick(ANCIENTS, rand), at: T0 + (aFirst ? secondPick : firstPick) },
  };
  const policies: PolicyName[] = mode === 'online'
    ? ['uniform', 'uniform', 'typed', 'typed', 'rush', 'rush', 'random', 'passive']
    : ['uniform', 'typed'];
  const maxSkew = limits === 'prod' ? 3_000 : 300;
  const skewOf = () => Math.round((rand() * 2 - 1) * maxSkew);
  const idleRoll = rand();
  const idleKind: IdleKind = idleRoll < 0.5 ? 'silent' : idleRoll < 0.8 ? 'own' : 'gone';
  let idle: GameSpec['idle'] = mode === 'online' && rand() < 0.2
    ? { who: rand() < 0.5 ? a : b, fromStep: 4 + Math.floor(rand() * 40), kind: idleKind, inWindow: false }
    : null;
  // Some who fall silent stalled before: little is left of their game clock then.
  let staller = mode !== 'online' ? null
    : idle?.kind === 'silent' && rand() < 0.3 ? idle.who
      : rand() < 0.15 ? (rand() < 0.5 ? a : b) : null;
  const soon = rand() < 0.5 ? 0 : Math.floor(rand() * (limits === 'prod' ? 2_000 : 300));
  let policy = { [a]: pick(policies, rand), [b]: pick(policies, rand) };
  const skew = { [a]: skewOf(), [b]: skewOf() };
  let keeper = rand() < 0.3 ? (rand() < 0.5 ? a : b) : null;
  let careful = rand() < 0.75;
  let pace = { [a]: pick(PACES, rand), [b]: pick(PACES, rand) };
  const made = mode === 'online' ? rand() : 1;
  if (made < 0.12) {
    // Made for a final-blow window: one player attacks and pays with their WP, and keeps only their Ignites and Spikes; the
    // other plays little, so they can still strike as they fall. Often that one stops playing: some turns before, or as
    // the window opens.
    const [one, foe] = rand() < 0.5 ? [a, b] : [b, a];
    policy = { [one]: 'rush', [foe]: 'passive' };
    pace = { ...pace, [one]: 'quick' };
    [keeper, careful, staller] = [one, true, null];
    idle = rand() < 0.7 ? { who: foe, fromStep: 20 + Math.floor(rand() * 100), kind: rand() < 0.5 ? 'silent' : 'own', inWindow: rand() < 0.6 } : null;
  } else if (made < 0.17) {
    // Made to be long: nobody attacks, and the quick turns bring more extra time than can be kept.
    policy = { [a]: 'passive', [b]: 'passive' };
    pace = { [a]: pick(['quick', 'turns'], rand), [b]: pick(['quick', 'turns'], rand) };
    [idle, staller] = [null, null];
  }
  // The opponent of an idle player stays awake, or nobody would ever claim.
  const asleep = [a, b].filter(() => rand() < 0.15 && mode === 'online' && !idle);
  const gameMs = rand() < 0.25 ? Math.round(L.turnClockMs * (1 + 6 * rand())) : null;
  // Now and then the marker comes long after the picks, even after the first deadline.
  const markerLag = rand() < 0.08 ? Math.floor(rand() * 1.5 * L.turnClockMs) : soon;
  return {
    seed, mode, limits, gameMs, a, b, mid, matchSeed, picks, markerLag, policy, pace, skew, staller, asleep, keeper, careful, idle,
    maxSteps: idle ? 700 : 400, ...over,
  };
}

/** The moves with which a player gives the wait away. */
const PASSES: ReadonlySet<string> = new Set(['passPriority', 'advancePhase', 'endTurn', 'finishBlocks']);

/** The cards a final blow is made of (game/finalBlow.ts). */
const BLOWS: ReadonlySet<string> = new Set(['ignite', 'spike']);

/** Whether `a` casts one of `uid`'s Ignites or Spikes. */
function castsBlow(s: GameState, uid: Uid, a: GameAction): boolean {
  if (a.t !== 'playCard') return false;
  const ps = s.player1 === uid ? s.p1State : s.p2State;
  return BLOWS.has(ps.hand.find(c => c.id === a.cardId)?.defId ?? '');
}

/** Whether `uid` has a landscape in play. */
const hasLandscape = (s: GameState, uid: Uid): boolean => inPlay(getPlayerState(s, uid)).some(c => c.defId === 'landscape');

/**
 * A move for `uid` by its policy, at the writer's clock `now`; null when it has none
 * (claims aside). A keeper casts no Ignite or Spike while no final-blow window is open, a
 * careful player doesn't give up their last landscape, and a staller doesn't pass while there
 * is anything else to do.
 */
export function choose(spec: GameSpec, s: GameState, uid: Uid, now: number, rand: Rand): GameAction | null {
  const policy = spec.policy[uid];
  const ctx = { now, online: spec.mode === 'online' };
  const mine = hasLandscape(s, uid);
  const wanted = (a: GameAction, next: GameState) => !EVENTS.has(a.t)
    && !(spec.keeper === uid && !s.finalBlow && castsBlow(s, uid, a))
    && !(spec.careful && mine && !hasLandscape(next, uid));
  const stalls = spec.staller === uid;
  if (ctx.online && !stalls && (policy === 'rush' || policy === 'random' || policy === 'passive')) {
    const a = chooseAction(s, uid, now, rand, policy);
    const r = a && applyAction(s, uid, a, ctx);
    if (a && r?.ok && wanted(a, r.state)) return a;
  }
  const all = legalActions(s, uid, ctx).filter(x => wanted(x.action, x.next));
  const busy = stalls ? all.filter(x => !PASSES.has(x.action.t)) : [];
  const legal = busy.length > 0 ? busy : all;
  if (legal.length === 0) return null;
  if (policy === 'uniform') return pick(legal, rand).action;
  const types = [...new Set(legal.map(x => x.action.t))];
  const t = pick(types, rand);
  return pick(legal.filter(x => x.action.t === t), rand).action;
}

/** How long a player of this pace thinks before a move, in ms of server time: from no time at all to longer than a turn clock. */
function thinkMs(rand: Rand, L: Limits, pace: Pace, s: GameState): number {
  const turn = L.turnClockMs;
  const r = rand();
  if (r < 0.05) return 0;
  if (r < 0.08) return Math.floor(turn * (1 + 1.5 * rand()));
  const slow = pace === 'slow' || (pace === 'turns' && Math.floor(s.turnNumber / 2) % 4 === 3);
  if (slow) return Math.floor(turn * (0.05 + 0.45 * rand()));
  switch (pace) {
    case 'steady': return Math.floor(turn * 0.2 * rand());
    case 'any': return Math.floor(turn * 2 * rand() ** 3);
    default: return Math.floor(L.clockDelayMs * 1.5 * rand());
  }
}

/**
 * A moment of the wait that runs in `s` in which something happens to the clocks of the player who is asked, or the
 * millisecond before or after it: the turn clock begins to run, comes to the rope, to its end or to that of an extra
 * time; the deadline; the end of the game clock; and turnGraceMs after the deadline.
 */
function edgeOf(rand: Rand, L: Limits, s: GameState): number {
  const { actors: [uid], at, since, from } = s.deadline!;
  const c = s.clocks![uid];
  const runs = Math.max(since!, from!);
  const over = runs + c.length - c.used;
  const moments = [since!, runs, over - L.ropeMs, over, over + L.extraTimeMs, at, since! + L.gameClockMs - c.game, at + L.turnGraceMs];
  return pick(moments, rand) + pick([-1, 0, 1], rand);
}

interface Candidate { arrive: number; step: Omit<Step, 'at'>; retry?: number }

/** When the presence of a player whose connection is gone goes off: the server notices a drop late. */
const goneAt = (g: FuzzGame): number => g.idleSince! + (g.spec.seed % 2_000);
/** When the present player then claims the match. */
export const abandonAt = (g: FuzzGame): number => goneAt(g) + g.limits!.abandonMs;

/** When the client of `viewer` sends its claim of the running timeout, by its own clock; null while it holds it (match/online/deadlines.ts). */
function claimsAt(g: FuzzGame, viewer: Uid, abandonPending: boolean): number | null {
  const limits = { turnGraceMs: g.limits!.turnGraceMs, maxSeq: LIMITS.maxSeq };
  return planTurnDeadline({ viewer, limits, phase: 'playing', state: g.state, head: g.head, result: null, abandonPending })!.autoClaimAt;
}

/** One online step: the writes both clients would send on this head, and the first that counts. */
function nextOnline(g: FuzzGame, rand: Rand): void {
  const spec = g.spec;
  const s = g.state;
  const L = g.limits!;
  const P = g.toAct as Uid;
  const W = other(s, P);
  const idle = g.idleSince !== null ? spec.idle : null;
  const quiet = (uid: Uid) => !!idle && idle.who === uid;
  const asleep = (uid: Uid) => spec.asleep.includes(uid);
  // With the shorter limits the network is faster too.
  const latency = () => (rand() < 0.02 ? Math.floor(rand() * 1.5 * L.turnGraceMs) : Math.ceil((5 + rand() * 145) * L.clockDelayMs / LIMITS.clockDelayMs));
  const skew = (uid: Uid) => spec.skew[uid];
  /** From when both can act: the last move, or the start marker. */
  const from = Math.max(g.lastAt, g.head.at);
  const deadline = Math.max(from, s.deadline!.at);
  const cands: Candidate[] = [];
  const add = (arrive: number, by: Uid, action: GameAction, signedAt: number, kind: StepKind, retry?: number) => {
    // What the session puts beside the move (session.ts, submit).
    const due = claimDue(s, by, action, L);
    cands.push({ arrive, step: { by, action, signedAt, kind, ...(due !== undefined && { due }) }, retry });
  };

  // The player's move, after thinking. One who stalls thinks until shortly before the deadline.
  let moves = false;
  if (!quiet(P)) {
    const exact = spec.staller !== P && rand() < 0.06;
    const d = spec.staller === P ? from + Math.floor((deadline - from) * (0.82 + 0.17 * rand()))
      : exact ? Math.max(from, edgeOf(rand, L, s)) : from + thinkMs(rand, L, spec.pace[P], s);
    const action = choose(spec, s, P, d + skew(P), rand);
    if (action) add(d + (exact || rand() < 0.1 ? 0 : latency()), P, action, d + skew(P), 'move');
    moves = action !== null;
    if (rand() < SKIP_PER_STEP) {
      const at = from + Math.floor(rand() * (deadline - from));
      add(at, P, CLAIM, at + skew(P), 'skip');
    }
  }
  // Their own client, when their time runs out (unless that player is silent or gone, or it sleeps while they have a move).
  // While the opponent is gone and it will claim the match, it holds a claim by which its player would lose.
  if (quiet(P) ? idle!.kind === 'own' : !(moves && asleep(P))) {
    const due = claimsAt(g, P, idle?.kind === 'gone' && s.deadline!.at >= goneAt(g));
    if (due !== null) {
      const d = Math.max(from, due - skew(P));
      add(d + latency(), P, CLAIM, d + skew(P), 'own-claim');
    }
  }
  // The waiting player's client, once the grace is over by its clock.
  if (!quiet(W) && !asleep(W)) {
    if (idle && idle.kind === 'silent' && quiet(P)) {
      // Against a silent player the claims land exactly on time: the bound of their waits (final.ts).
      const at = Math.max(g.waitingClaimAt(), g.lastAt + 1);
      add(at, W, CLAIM, at, 'wait-claim');
    } else {
      const d = Math.max(from, claimsAt(g, W, false)! - skew(W));
      add(d + latency(), W, CLAIM, d + skew(W), 'wait-claim', 300 + Math.floor(rand() * 600));
    }
  }
  // A player whose connection is gone: the other claims the match once presence has been off for abandonMs.
  if (idle && idle.kind === 'gone') {
    const present = other(s, idle.who);
    const at = Math.max(abandonAt(g), g.lastAt + 1);
    add(at, present, { t: 'claimAbandon' }, at + skew(present), 'abandon');
  }
  if (rand() < CONCEDE_PER_STEP) {
    const who = rand() < 0.5 ? P : W;
    if (!quiet(who)) {
      const d = from + Math.floor(rand() * (deadline - from + 2 * L.turnGraceMs));
      add(d + latency(), who, { t: 'concede' }, d + skew(who), 'concede');
    }
  }

  for (let tries = 0; tries < 40 && cands.length > 0; tries++) {
    cands.sort((x, y) => x.arrive - y.arrive);
    const c = cands.shift()!;
    const step: Step = { ...c.step, at: Math.max(c.arrive, g.lastAt) };
    const r = g.submit(step);
    if (r === 'landed') return;
    if (r === 'rules' && c.retry !== undefined) {
      // Sent too early by a clock that runs ahead: the client catches up and sends it again.
      cands.push({ ...c, arrive: c.arrive + c.retry });
      continue;
    }
    if (r === 'rules' && step.by === P) {
      // Their game clock has been over for the grace: the page is awake now, and claims that.
      add(step.at + latency(), P, CLAIM, step.at + skew(P), 'own-claim');
      continue;
    }
    if (r !== 'rules') {
      const why = { engine: 'the engine refuses it at the server\'s time', signer: 'its own engine refuses it', replay: 'the replay refuses it' }[r];
      g.violate('honest', `${show(step.action)} by ${step.by} (${step.kind}) signed at ${step.signedAt}, server ${step.at}: ${why}`, g.steps.length + 1, step);
      return;
    }
  }
}

/**
 * Every few steps: claims of the waiting player at moments that give no right to one, from the last move until a
 * millisecond before turnGraceMs after the deadline. An honest client says when its claim counts, and the rules refuse
 * every one of these. Of a modified client that leaves that out they refuse those right after the last move, the engine
 * refuses them until the deadline, and the replay all of them. Nothing may land.
 */
export function tryEarlyClaims(g: FuzzGame, rand: Rand): void {
  const { limits, state } = g;
  const P = g.toAct;
  if (!limits || P === '' || g.stopped) return;
  const W = other(state, P);
  const from = Math.max(g.lastAt, g.head.at);
  const deadline = state.deadline!.at;
  const due = g.waitingClaimAt();
  for (const at of [from + Math.floor(rand() * (due - from)), Math.max(from, deadline + Math.floor(rand() * limits.turnGraceMs)), due - 1]) {
    if (at < from || at >= due) continue;
    const honest = g.submit({ by: W, action: CLAIM, at, signedAt: at, kind: 'wait-claim', due: claimDue(state, W, CLAIM, limits) });
    if (honest !== 'rules') {
      g.violate('claim', `an honest claim of the waiting player ${at - from} ms after the last move, the deadline ${deadline - from}: ${honest}, expected rules`);
      return;
    }
    const refusedBy = !g.rulesAllow(W, CLAIM, at) ? 'rules' : at < deadline ? 'engine' : 'replay';
    const r = g.submit({ by: W, action: CLAIM, at, signedAt: at, kind: 'wait-claim' });
    if (r !== refusedBy) {
      g.violate('claim', `a claim of the waiting player ${at - from} ms after the last move, the deadline ${deadline - from}: ${r}, expected ${refusedBy}`);
      return;
    }
    g.stats.forbidden[refusedBy] += 1;
  }
}

/** One local step: either player may act (the local rules allow some moves at any time), or claim a timeout. */
function nextLocal(g: FuzzGame, rand: Rand): void {
  const spec = g.spec;
  const s = g.state;
  const P = getPending(s)!.actors[0];
  const Q = other(s, P);
  let now = g.lastAt + 200 + Math.floor(rand() * 6_000);
  const r = rand();
  let step: Omit<Step, 'at' | 'signedAt'>;
  if (r < 0.04 && s.deadline) {
    now = Math.max(now, s.deadline.at + Math.floor(rand() * 3_000));
    step = { by: Q, action: CLAIM, kind: 'wait-claim' };
  } else if (r < 0.07) {
    step = { by: P, action: CLAIM, kind: 'own-claim' };
  } else if (r < 0.07 + CONCEDE_PER_STEP) {
    step = { by: rand() < 0.5 ? P : Q, action: { t: 'concede' }, kind: 'concede' };
  } else {
    const actor = rand() < 0.8 ? P : Q;
    let action = choose(spec, s, actor, now, rand);
    let by = actor;
    if (!action && actor === Q) {
      action = choose(spec, s, P, now, rand);
      by = P;
    }
    step = action ? { by, action, kind: 'move' } : { by: P, action: CLAIM, kind: 'own-claim' };
  }
  const out = g.submit({ ...step, at: now, signedAt: now });
  if (out !== 'landed') g.violate('honest', `${show(step.action)} by ${step.by} refused locally (${out})`, g.steps.length + 1, { ...step, at: now, signedAt: now });
}

/** Shapes that are never legal: wrong types, missing or extra keys, bad ids and lists. */
const MALFORMED: readonly unknown[] = [
  null, undefined, 7, 'passPriority', [], {}, { t: 'nope' }, { t: '__proto__' }, { t: 'toString' }, { t: 'playCard' },
  { t: 'passPriority', extra: true }, { t: 'declareAttackers', cardIds: 'c1', on: true }, { t: 'declareAttackers', cardIds: [], on: true },
  { t: 'declareBlockers', pairs: [['c1', 'c1']] }, { t: 'evolve', wp: -1, landscapeId: 'c1' }, { t: 'evolve', wp: 1.5, landscapeId: 'c1' },
  { t: 'sacAncientAndLandscapes', landscapeIds: ['c1', 'c1'] }, { t: 'playCard', cardId: 'c1', pay: { k: 'discard', cardId: 'c1' } },
  { t: 'chooseDamageMode', mode: 'both' }, { t: 'selectAncient', defId: 'landscape' }, { t: 'playCard', cardId: 'c999999' },
  { t: 'discardThree', cardIds: ['c1', 'c2'] }, { t: 'discardThree', cardIds: ['c1', 'c2', 'c2'] }, { t: 'recycle' }, { t: 'exileCancel', cardId: 'c999999' },
  { t: 'declareAttackers', cardIds: Array.from({ length: 53 }, (_, i) => `c${i}`), on: true },
];

/**
 * Every tenth step: three actions the reducer must refuse, by either player or a
 * stranger: shapes from the brute-force list (test/legal/brute.ts) that are not legal
 * now, and malformed ones. Each must be refused with a reason, without an internal
 * error, and the state (deep-frozen) must not change.
 */
export function tryIllegal(g: FuzzGame, rand: Rand, want = 3): void {
  const s = g.state;
  const P = g.toAct || s.player1;
  const W = other(s, P);
  const ctx = { now: g.lastAt, online: g.online };
  const before = JSON.stringify(s);
  let pool: Array<[unknown, unknown]> | null = null;
  const brute = (): Array<[unknown, unknown]> => (pool ??= [
    ...everyAction(s, W).map((a): [unknown, unknown] => [W, a]),
    ...everyAction(s, P).map((a): [unknown, unknown] => [P, a]),
  ]);
  let refused = 0;
  for (let i = 0; i < 30 && refused < want; i++) {
    const r = rand();
    const [actor, raw]: [unknown, unknown] = r < 0.7 ? pick(brute(), rand)
      : r < 0.92 ? [rand() < 0.5 ? P : W, pick(MALFORMED, rand)]
        : ['zz9stranger', { t: 'passPriority' }];
    const out = applyAction(s, actor as Uid, raw, ctx);
    if (out.ok) continue;
    refused += 1;
    if (typeof out.reason !== 'string' || out.reason.startsWith('internal error')) {
      g.violate('internal', `${show(raw)} by ${String(actor)}: ${String(out.reason)}`);
    }
  }
  g.stats.illegalTried += refused;
  if (JSON.stringify(s) !== before) g.violate('pure', 'a refused action changed its input');
}

/** Whether the idle player stops playing now: at its step, or as a final-blow window opens. */
function stopsNow(g: FuzzGame): boolean {
  const { idle } = g.spec;
  return !!idle && g.idleSince === null && (g.steps.length >= idle.fromStep || (idle.inWindow && !!g.state.finalBlow));
}

/** Plays `spec` to the end (or `maxSteps`), checking as it goes, then the whole-game checks. */
export function playFuzzGame(spec: GameSpec, opts: GameOptions): FuzzGame {
  const g = new FuzzGame(spec, opts);
  const rand = seededRandom(Math.imul(spec.seed + 1, 0x9e3779b1) ^ 0x2545f491);
  let stalled = 0;
  while (!g.ended && g.steps.length < spec.maxSteps && !g.stopped) {
    if (stopsNow(g)) g.beginIdle(g.lastAt);
    if (g.steps.length % 10 === 0) tryIllegal(g, rand);
    if (g.steps.length % 5 === 2) tryEarlyClaims(g, rand);
    if (g.stopped) break;
    const before = g.steps.length;
    if (g.online) nextOnline(g, rand);
    else nextLocal(g, rand);
    if (g.steps.length === before && !g.stopped && ++stalled > 20) {
      g.violate('stuck', `no write lands (${getPending(g.state)?.kind} for ${g.toAct})`);
    }
  }
  if (!g.stopped) finalChecks(g);
  return g;
}
