// Playing a fuzz game from a seed (not a test file): who acts, with what, and when.
//
// Online, each step is a race between the writes the two clients would send on the same
// head, as in a real match: the pending player's move after it has thought, its own
// client's claim when its countdown runs out, and the waiting player's claim as soon as
// its clock says the rules allow it.
// Every client's clock is off by up to 3 s (0.3 s with the test limits), so a claim can
// reach the server too early and be refused, and is then sent again. The earliest write
// the rules take lands. Rarely, someone concedes.
//
// Some games have a player who stops playing (model.ts IdleKind) or one who thinks until
// just before every deadline and passes only when nothing else is left to do, which is what
// the turn window is for.
import type { GameState } from '../../../src/types';
import type { GameAction, Uid } from '../../../src/game/actions/types';
import { ANCIENTS } from '../../../src/game/constants';
import { getPlayerState } from '../../../src/game/engine';
import { getPending } from '../../../src/game/pending';
import { applyAction } from '../../../src/game/reducer';
import { legalActions } from '../../../src/game/legal';
import { inPlay } from '../../../src/game/rules';
import { LIMITS, TEST_LIMITS, type Limits } from '../../../src/net/contract';
import { chooseAction, seededRandom } from '../../match/online/driver';
import { everyAction } from '../../legal/brute';
import { FuzzGame, type GameOptions } from './game';
import { finalChecks } from './final';
import { T0, other, show, type GameSpec, type IdleKind, type PolicyName, type Step, type StepKind } from './model';

const CLAIM: GameAction = { t: 'claimTimeout' };
/** Moves the policies never pick: claims and concessions are events of their own. */
const EVENTS: ReadonlySet<string> = new Set(['concede', 'claimTimeout', 'claimAbandon']);
const CONCEDE_PER_STEP = 0.0015;

type Rand = () => number;
const pick = <T>(xs: readonly T[], rand: Rand): T => xs[Math.floor(rand() * xs.length)];

/** A seed's game: mode, limits, players, picks, clocks, policies and scenario, all from the seed. */
export function specFor(seed: number, over: Partial<GameSpec> = {}): GameSpec {
  const rand = seededRandom(Math.imul(seed, 2654435761) ^ 0x5ca9e);
  const mode = over.mode ?? (seed % 4 === 3 ? 'local' : 'online');
  const limits = rand() < 0.5 ? 'test' : 'prod';
  const L = limits === 'prod' ? LIMITS : TEST_LIMITS;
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
  const idle = mode === 'online' && rand() < 0.2
    ? { who: rand() < 0.5 ? a : b, fromStep: 4 + Math.floor(rand() * 40), kind: idleKind }
    : null;
  // Some who fall silent stalled before: their turn window then ends before their turn time does.
  const staller = mode !== 'online' ? null
    : idle?.kind === 'silent' && rand() < 0.3 ? idle.who
      : rand() < 0.15 ? (rand() < 0.5 ? a : b) : null;
  const markerLag = rand() < 0.5 ? 0 : Math.floor(rand() * (limits === 'prod' ? 2_000 : 300));
  const policy = { [a]: pick(policies, rand), [b]: pick(policies, rand) };
  const skew = { [a]: skewOf(), [b]: skewOf() };
  const keeper = rand() < 0.3 ? (rand() < 0.5 ? a : b) : null;
  const careful = rand() < 0.75;
  return { seed, mode, limits, a, b, mid, matchSeed, picks, markerLag, policy, skew, staller, keeper, careful, idle, maxSteps: idle ? 700 : 400, ...over };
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

/** How long a player thinks before it moves, in ms of server time. */
function thinkMs(rand: Rand, L: Limits, staller: boolean): number {
  const turn = L.turnShownMs;
  if (staller) return Math.floor(turn * (0.82 + 0.17 * rand()));
  const r = rand();
  if (r < 0.7) return Math.floor(turn * (0.005 + 0.2 * rand()));
  if (r < 0.93) return Math.floor(turn * (0.2 + 0.8 * rand()));
  return Math.floor(turn * (1 + 0.7 * rand()));
}

interface Candidate { arrive: number; step: Omit<Step, 'at'>; retry?: number }

/** When the present player claims the match of a player whose connection is gone: the server notices a drop late. */
export function abandonAt(g: FuzzGame): number {
  return g.idleSince! + g.limits!.abandonMs + (g.spec.seed % 2_000);
}

/** One online step: the writes both clients would send on this head, and the first the rules take. */
function nextOnline(g: FuzzGame, rand: Rand): void {
  const spec = g.spec;
  const s = g.state;
  const L = g.limits!;
  const P = g.toAct as Uid;
  const W = other(s, P);
  const idle = g.idleSince !== null ? spec.idle : null;
  const quiet = (uid: Uid) => !!idle && idle.who === uid;
  const latency = () => 5 + Math.floor(rand() * 145);
  const skew = (uid: Uid) => spec.skew[uid];
  const cands: Candidate[] = [];
  const add = (arrive: number, by: Uid, action: GameAction, signedAt: number, kind2: StepKind, retry?: number) =>
    cands.push({ arrive, step: { by, action, signedAt, kind: kind2 }, retry });

  // The pending player's own client, when its countdown runs out (unless that player is silent or gone).
  if (!quiet(P) || idle!.kind === 'own') {
    const d = Math.max(g.lastAt, s.deadline!.at - skew(P));
    add(d + latency(), P, CLAIM, d + skew(P), 'own-claim');
  }
  // The pending player's move, after thinking.
  if (!quiet(P)) {
    const d = g.lastAt + thinkMs(rand, L, spec.staller === P);
    const action = choose(spec, s, P, d + skew(P), rand);
    if (action) add(d + latency(), P, action, d + skew(P), 'move');
  }
  // The waiting player's client, as soon as its clock says the rules allow the claim.
  if (!quiet(W)) {
    const due = g.waitingClaimAt();
    if (idle && idle.kind === 'silent' && quiet(P)) {
      // Against a silent player the claims land exactly on time: the bound of the AFK check.
      const at = Math.max(due, g.lastAt + 1);
      add(at, W, CLAIM, at, 'wait-claim');
    } else {
      const d = Math.max(g.lastAt, due - skew(W)) + Math.floor(rand() * 250);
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
      const d = g.lastAt + Math.floor(rand() * L.turnShownMs);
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
    if (r !== 'rules') {
      g.violate('honest', `${show(step.action)} by ${step.by} (${step.kind}) signed at ${step.signedAt}, server ${step.at}: ${r === 'signer' ? 'its own engine refuses it' : 'the replay refuses it'}`, g.steps.length + 1, step);
      return;
    }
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

/**
 * Whether the idle player stops playing now: from its step on, and a staller only late in a turn window
 * of its own, which then ends before the time of its next move does.
 */
function stopsNow(g: FuzzGame): boolean {
  const { idle, staller } = g.spec;
  if (!idle || g.idleSince !== null || g.steps.length < idle.fromStep) return false;
  return staller !== idle.who || idle.kind !== 'silent'
    || (g.toAct === idle.who && g.lastAt + g.limits!.turnMs > g.windowAt + g.limits!.windowMs);
}

/** Plays `spec` to the end (or `maxSteps`), checking as it goes, then the whole-game checks. */
export function playFuzzGame(spec: GameSpec, opts: GameOptions): FuzzGame {
  const g = new FuzzGame(spec, opts);
  const rand = seededRandom(Math.imul(spec.seed + 1, 0x9e3779b1) ^ 0x2545f491);
  let stalled = 0;
  while (!g.ended && g.steps.length < spec.maxSteps && !g.stopped) {
    if (stopsNow(g)) g.beginIdle(g.lastAt);
    if (g.steps.length % 10 === 0) tryIllegal(g, rand);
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
