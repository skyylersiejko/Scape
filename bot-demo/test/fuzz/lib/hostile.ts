// Hostile logs (retention design §7.2 item 2; not a test file): an honest log from a fuzz
// game, changed the way a cheater or a broken client would change it, must give the
// right finding at the right move (CONTRACT §6.6): the replay stops there, with the
// state of the last good entry.
//
// | Change | Finding |
// |---|---|
// | the writer of a move made out of turn | toAct, at that move |
// | a move the reducer refuses, by the player to act | illegal |
// | a broken entry: payload not JSON, not canonical, too long, `t` not the payload's, `n`, `by`, `at` or `h` malformed | parse |
// | a wrong `h` | digest |
// | the waiting player's claimTimeout before `turnMs` and before the window's end | toAct |
// | a claim naming the wrong winner, reason or digest | claim, at the claim's seq |
// | a gap | the replay stops before it, no finding |
// | a move duplicated, or two moves swapped | the first check that fails at the first changed seq |
// | version 2: a move after the claim | illegal, at that move |
// | version 2: a concede whose claim names the conceder, or another reason | claim |
// | version 2: a window claim timed from a wrong window start | toAct |
// | the head naming the wrong player to act | toAct, at the tip |
//
// Each change also has its honest twin where one exists (the claim by the other player,
// the window claim timed from the right start, the right concede claim): those must pass.
import type { GameState } from '../../../src/types';
import type { GameAction, Uid } from '../../../src/game/actions/types';
import { applyAction } from '../../../src/game/reducer';
import { encodeAction, decodeAction } from '../../../src/game/actions/parse';
import {
  CLAIM_WHYS, actionKey, type ActionEntry, type DisputeWhy, type MatchHead, type ResultClaim,
} from '../../../src/net/contract';
import { checkClaim, replay } from '../../../src/match/online/replay';
import { stateDigest, toActOf, whyOf } from '../../../src/match/online/moves';
import { everyAction } from '../../legal/brute';
import type { FuzzGame } from './game';
import { other, show } from './model';

type Rand = () => number;

export interface HostileCase {
  readonly kind: string;
  readonly detail: string;
  /** The log as the database would hold it (or [n, entry] pairs). */
  readonly log: Record<string, unknown> | Array<[number, unknown]>;
  readonly head?: MatchHead;
  readonly claim?: ResultClaim;
  /** The finding, or null for an honest twin that must pass; `seq` is where it is found, or how far a clean replay goes. */
  readonly expect: { readonly why: DisputeWhy | null; readonly seq: number };
  /** The state the replay keeps at a finding, when it is not the honest game's state at that seq. */
  readonly kept?: GameState;
}

export interface HostileResult {
  cases: number;
  byKind: Record<string, number>;
  wrong: Array<{ kind: string; detail: string; expected: string; got: string }>;
}

const CLAIM: GameAction = { t: 'claimTimeout' };

/**
 * The finding §6.6 steps 3-5 give for `entry` at seq `k` on `prev` (the state after k-1),
 * whose previous entry was at `prevAt`: the writer check, then legality, then the digest.
 * Only for duplicated and swapped entries, whose finding depends on what they hold.
 */
function oracle(g: FuzzGame, prev: GameState, prevAt: number, e: { by: Uid; action: GameAction; at: number; h: string }): DisputeWhy | null {
  const toAct = toActOf(prev);
  const t = e.action.t;
  if (toAct !== '' && e.by !== toAct && t !== 'concede' && t !== 'claimAbandon') {
    if (t !== 'claimTimeout') return 'toAct';
    const L = g.limits!;
    const ws = prev.deadline?.windowAt;
    if (!(e.at - prevAt >= L.turnMs || (ws !== undefined && e.at - ws >= L.windowMs))) return 'toAct';
  }
  const r = applyAction(prev, e.by, e.action, { now: e.at, online: true });
  if (!r.ok) return 'illegal';
  return stateDigest(r.state) === e.h ? null : 'digest';
}

/** A digest that is not `h`. */
const otherDigest = (h: string): string => `${h.slice(0, -1)}${h.endsWith('0') ? '1' : '0'}`;

/** Every hostile case built from game `g` (an online game with a log), at seqs drawn with `rand`. */
export function hostileCases(g: FuzzGame, rand: Rand): HostileCase[] {
  const N = g.steps.length;
  if (!g.online || !g.start || N < 4) return [];
  const L = g.limits!;
  const E = (n: number): ActionEntry => g.entries[actionKey(n)];
  const S = (n: number): GameState => g.states[n];
  const atOf = (n: number): number => (n === 0 ? g.start!.at : E(n).at);
  const out: HostileCase[] = [];
  const pickK = (ok: (k: number) => boolean): number | null => {
    const ks = Array.from({ length: N }, (_, i) => i + 1).filter(ok);
    return ks.length ? ks[Math.floor(rand() * ks.length)] : null;
  };
  /** The log up to `upTo`, with entries replaced (null: removed) and appended. */
  const logWith = (upTo: number, change: Record<number, unknown> = {}): Record<string, unknown> => {
    const log: Record<string, unknown> = {};
    for (let n = 1; n <= upTo; n++) {
      const v = n in change ? change[n] : E(n);
      if (v !== null) log[actionKey(n)] = v;
    }
    for (const [n, v] of Object.entries(change)) if (Number(n) > upTo && v !== null) log[actionKey(Number(n))] = v;
    return log;
  };
  const entryOf = (n: number, by: Uid, action: GameAction, at: number, h: string): ActionEntry =>
    ({ n, by, t: action.t, a: encodeAction(action), at, h });
  const signed = (prev: GameState, by: Uid, action: GameAction, now: number): string | null => {
    const r = applyAction(prev, by, action, { now, online: true });
    return r.ok ? stateDigest(r.state) : null;
  };
  const decoded = (n: number): GameAction => {
    const d = decodeAction(E(n).a);
    if (!d.ok) throw new Error(`fuzz: the honest entry ${n} does not decode`);
    return d.action;
  };
  const isMove = (k: number) => E(k).by === toActOf(S(k - 1)) && !['concede', 'claimAbandon', 'claimTimeout'].includes(E(k).t);

  // A move out of turn.
  const k1 = pickK(isMove);
  if (k1) out.push({ kind: 'wrong writer', detail: `${E(k1).t} at ${k1} by the waiting player`, log: logWith(k1, { [k1]: { ...E(k1), by: other(S(0), E(k1).by) } }), expect: { why: 'toAct', seq: k1 } });

  // A claimed timeout written by the other player: the same state if the rules let that player claim then.
  const kc = pickK(k => E(k).t === 'claimTimeout');
  if (kc) {
    const by = other(S(0), E(kc).by);
    const e = { ...E(kc), by };
    const why = oracle(g, S(kc - 1), atOf(kc - 1), { by, action: CLAIM, at: e.at, h: e.h });
    out.push({ kind: 'claim by the other player', detail: `claim at ${kc} by ${by === toActOf(S(kc - 1)) ? 'the pending' : 'the waiting'} player`, log: logWith(why ? kc : N, { [kc]: e }), expect: { why, seq: why ? kc : N } });
  }

  // A move the reducer refuses, by the player to act, with a well-formed payload.
  const k2 = pickK(isMove);
  if (k2) {
    const by = E(k2).by;
    const refused = everyAction(S(k2 - 1), by).filter(a => {
      if (!decodeAction(encodeAction(a)).ok) return false;
      return !applyAction(S(k2 - 1), by, a, { now: E(k2).at, online: true }).ok;
    });
    if (refused.length) {
      const a = refused[Math.floor(rand() * refused.length)];
      out.push({ kind: 'illegal move', detail: `${show(a)} at ${k2}`, log: logWith(k2, { [k2]: { ...E(k2), t: a.t, a: encodeAction(a) } }), expect: { why: 'illegal', seq: k2 } });
    }
  }

  // Broken entries.
  const k3 = 1 + Math.floor(rand() * N);
  const e3 = E(k3);
  const a3 = decoded(k3);
  const reordered = (() => {
    const keys = Object.keys(a3).filter(k => k !== 't');
    if (keys.length < 2) return null;
    const o: Record<string, unknown> = { t: a3.t };
    for (const k of [...keys].reverse()) o[k] = (a3 as Record<string, unknown>)[k];
    const text = JSON.stringify(o);
    return text === e3.a ? null : text;
  })();
  const tooLong = encodeAction({ t: 'declareAttackers', cardIds: Array.from({ length: 52 }, (_, i) => `c${100_000 + i}`), on: true });
  const broken: Array<[string, unknown]> = [
    ['payload cut short', { ...e3, a: e3.a.slice(0, -1) }],
    ['payload with a space', { ...e3, a: ` ${e3.a}` }],
    ...(reordered ? [['payload keys out of order', { ...e3, a: reordered }] as [string, unknown]] : []),
    ['payload too long', { ...e3, t: 'declareAttackers', a: tooLong }],
    ['t not the payload\'s', { ...e3, t: e3.t === 'passPriority' ? 'endTurn' : 'passPriority' }],
    ['n off by one', { ...e3, n: k3 + 1 }],
    ['by a stranger', { ...e3, by: 'zz9stranger' }],
    ['at a string', { ...e3, at: String(e3.at) }],
    ['h not a digest', { ...e3, h: 'NOT-A-DIGEST' }],
    ['not an object', 'x'],
  ];
  const [name3, bad3] = broken[Math.floor(rand() * broken.length)];
  out.push({ kind: 'broken entry', detail: `${name3} at ${k3}`, log: logWith(k3, { [k3]: bad3 }), expect: { why: 'parse', seq: k3 } });

  // A wrong digest.
  const k4 = 1 + Math.floor(rand() * N);
  out.push({ kind: 'wrong digest', detail: `at ${k4}`, log: logWith(k4, { [k4]: { ...E(k4), h: otherDigest(E(k4).h) } }), expect: { why: 'digest', seq: k4 } });

  // The waiting player's claim before the rules allow it, and its honest twin on time.
  const k5 = pickK(k => toActOf(S(k - 1)) !== '');
  if (k5) {
    const prev = S(k5 - 1);
    const W = other(prev, toActOf(prev) as Uid);
    const prevAt = atOf(k5 - 1);
    const due = Math.min(prevAt + L.turnMs, prev.deadline!.windowAt! + L.windowMs);
    const early = rand() < 0.5 ? due - 1 : prevAt + 1 + Math.floor(rand() * Math.max(1, due - prevAt - 2));
    const h = signed(prev, W, CLAIM, Math.max(early, prev.deadline!.at));
    if (h && early > prevAt && early < due) {
      out.push({ kind: 'early claim', detail: `${due - early} ms early at ${k5}`, log: logWith(k5 - 1, { [k5]: entryOf(k5, W, CLAIM, early, h) }), expect: { why: 'toAct', seq: k5 } });
      const onTime = signed(prev, W, CLAIM, due);
      if (onTime) out.push({ kind: 'claim on time', detail: `at ${k5}`, log: logWith(k5 - 1, { [k5]: entryOf(k5, W, CLAIM, due, onTime) }), expect: { why: null, seq: k5 } });
    }
  }

  // Version 2: the window claim timed from a wrong (earlier) window start, and from the right one.
  const k6 = pickK(k => {
    const prev = S(k - 1);
    if (toActOf(prev) === '') return false;
    const ws = prev.deadline!.windowAt!;
    return ws + L.windowMs < atOf(k - 1) + L.turnMs && ws + L.windowMs > atOf(k - 1);
  }) ?? pickK(k => toActOf(S(k - 1)) !== '' && S(k - 1).deadline!.windowAt! > atOf(k - 1) - L.windowMs);
  if (k6) {
    const prev = S(k6 - 1);
    const W = other(prev, toActOf(prev) as Uid);
    const prevAt = atOf(k6 - 1);
    const ws = prev.deadline!.windowAt!;
    // Too early by the rules' measure: the window counted from an earlier start (the
    // earlier pick, or the start of the window before), and the turn time not yet over.
    const lo = prevAt - L.windowMs;
    const hi = Math.min(ws, prevAt + L.turnMs - L.windowMs);
    const earlierPick = Math.min(...Object.values(g.spec.picks).map(p => p.at));
    const natural = [earlierPick, ...Array.from({ length: k6 - 1 }, (_, i) => atOf(i)).filter(t => t < ws)].filter(t => t > lo && t < hi);
    const wrongWs = natural.length ? natural[natural.length - 1] : lo + 1 + Math.floor(rand() * Math.max(1, hi - lo - 1));
    const at = wrongWs + L.windowMs;
    const h = signed(prev, W, CLAIM, Math.max(at, prev.deadline!.at));
    if (h && wrongWs > lo && wrongWs < hi) {
      out.push({ kind: 'wrong window start', detail: `window counted from ${ws - wrongWs} ms too early, claim ${prevAt + L.turnMs - at} ms before the turn time, at ${k6}`, log: logWith(k6 - 1, { [k6]: entryOf(k6, W, CLAIM, at, h) }), expect: { why: 'toAct', seq: k6 } });
    }
    const right = ws + L.windowMs;
    const hr = right > prevAt ? signed(prev, W, CLAIM, Math.max(right, prev.deadline!.at)) : null;
    if (hr) out.push({ kind: 'window claim on time', detail: `${right < prevAt + L.turnMs ? 'only the window allows it' : 'the turn time allows it too'}, at ${k6}`, log: logWith(k6 - 1, { [k6]: entryOf(k6, W, CLAIM, right, hr) }), expect: { why: null, seq: k6 } });
  }

  // A gap: the replay stops before it, with no finding.
  const k7 = 1 + Math.floor(rand() * N);
  out.push({ kind: 'gap', detail: `entry ${k7} missing`, log: logWith(Math.min(N, k7 + 2), { [k7]: null }), expect: { why: null, seq: k7 - 1 } });

  // A move twice, and two moves swapped: the first check that fails at the first changed seq.
  if (N >= 3) {
    const k8 = 1 + Math.floor(rand() * (N - 1));
    const dup = { ...E(k8), n: k8 + 1 };
    const why = oracle(g, S(k8), atOf(k8), { by: dup.by, action: decoded(k8), at: dup.at, h: dup.h });
    const shifted: Record<number, unknown> = { [k8 + 1]: dup };
    for (let n = k8 + 1; n <= Math.min(N, k8 + 2); n++) shifted[n + 1] = { ...E(n), n: n + 1 };
    if (why) out.push({ kind: 'duplicate', detail: `${E(k8).t} at ${k8} and ${k8 + 1}: ${why}`, log: logWith(k8 + 1, shifted), expect: { why, seq: k8 + 1 } });

    const k9 = 1 + Math.floor(rand() * (N - 1));
    const swapped = { ...E(k9 + 1), n: k9 };
    const why9 = oracle(g, S(k9 - 1), atOf(k9 - 1), { by: swapped.by, action: decoded(k9 + 1), at: swapped.at, h: swapped.h });
    if (why9) out.push({ kind: 'swap', detail: `${E(k9).t} and ${E(k9 + 1).t} at ${k9}: ${why9}`, log: logWith(k9 + 1, { [k9]: swapped, [k9 + 1]: { ...E(k9), n: k9 + 1 } }), expect: { why: why9, seq: k9 } });

    // The [n, entry] pairs: the first copy of a seq counts, and their order does not matter.
    const pairs: Array<[number, unknown]> = Array.from({ length: N }, (_, i) => [i + 1, E(i + 1)] as [number, unknown]);
    const k10 = 1 + Math.floor(rand() * N);
    const forged: [number, unknown] = [k10, { ...E(k10), h: otherDigest(E(k10).h) }];
    const at10 = pairs.findIndex(([n]) => n === k10);
    out.push({ kind: 'pairs: forged copy first', detail: `at ${k10}`, log: [...pairs.slice(0, at10), forged, ...pairs.slice(at10)], expect: { why: 'digest', seq: k10 } });
    out.push({ kind: 'pairs: honest copy first', detail: `at ${k10}`, log: [...pairs.slice(0, at10 + 1), forged, ...pairs.slice(at10 + 1)], expect: { why: null, seq: N } });
  }

  // The claim and the head of a finished game.
  if (g.claim && g.state.winner) {
    const claim = g.claim;
    const head = g.head;
    const loser = other(S(0), claim.w);
    const whys = CLAIM_WHYS.filter(w => w !== claim.why);
    out.push({ kind: 'claim: wrong winner', detail: `${claim.why} claim names the loser`, log: g.entries, head, claim: { ...claim, w: loser }, expect: { why: 'claim', seq: N } });
    out.push({ kind: 'claim: wrong reason', detail: `${claim.why} claimed as another`, log: g.entries, head, claim: { ...claim, why: whys[Math.floor(rand() * whys.length)] }, expect: { why: 'claim', seq: N } });
    out.push({ kind: 'claim: wrong digest', detail: `at ${N}`, log: g.entries, head, claim: { ...claim, h: otherDigest(claim.h!) }, expect: { why: 'claim', seq: N } });
    out.push({ kind: 'claim: honest', detail: `${claim.why} at ${N}`, log: g.entries, head, claim, expect: { why: null, seq: N } });
    // Version 2: a move after the claim, by either player.
    const by = rand() < 0.5 ? claim.w : loser;
    const after: GameAction = [{ t: 'passPriority' }, { t: 'concede' }, { t: 'claimTimeout' }, { t: 'advancePhase' }][Math.floor(rand() * 4)] as GameAction;
    const extra = entryOf(N + 1, by, after, E(N).at + 1_000, E(N).h);
    out.push({ kind: 'move after the claim', detail: `${after.t} by the ${by === claim.w ? 'winner' : 'loser'}`, log: { ...g.entries, [actionKey(N + 1)]: extra }, head: { ...head, seq: N + 1, by, at: extra.at, toAct: '' }, claim, expect: { why: 'illegal', seq: N + 1 } });
  }
  if (!g.state.winner && g.head.toAct !== '') {
    out.push({ kind: 'head: wrong toAct', detail: `at ${N}`, log: g.entries, head: { ...g.head, toAct: other(S(0), g.head.toAct) }, expect: { why: 'toAct', seq: N } });
  }
  // The head of the log as it stood at an earlier seq, naming the wrong player to act.
  const k12 = pickK(k => k < N && toActOf(S(k)) !== '');
  if (k12) {
    const toAct = toActOf(S(k12)) as Uid;
    const head: MatchHead = { seq: k12, by: E(k12).by, at: E(k12).at, toAct: other(S(0), toAct), h: E(k12).h, na: 0, nb: 0, ws: E(k12).at };
    out.push({ kind: 'head: wrong toAct', detail: `at ${k12} of ${N}`, log: logWith(k12), head, expect: { why: 'toAct', seq: k12 } });
    out.push({ kind: 'head: honest', detail: `at ${k12} of ${N}`, log: logWith(k12), head: { ...head, toAct }, expect: { why: null, seq: k12 } });
  }

  // Version 2: a concede whose claim names the wrong winner or reason, and the honest one.
  const k11 = pickK(k => toActOf(S(k - 1)) !== '');
  if (k11) {
    const prev = S(k11 - 1);
    const X = rand() < 0.5 ? prev.player1 : prev.player2;
    const at = atOf(k11 - 1) + 500;
    const r = applyAction(prev, X, { t: 'concede' }, { now: at, online: true });
    if (r.ok) {
      const h = stateDigest(r.state);
      const entry = entryOf(k11, X, { t: 'concede' }, at, h);
      const head: MatchHead = { seq: k11, by: X, at, toAct: '', h, na: 0, nb: 0, ws: at };
      const honest: ResultClaim = { w: r.state.winner!, why: whyOf(r.state)!, by: X, at, seq: k11, h };
      const log = logWith(k11 - 1, { [k11]: entry });
      out.push({ kind: 'concede: claim names the conceder', detail: `at ${k11}`, log, head, claim: { ...honest, w: X }, expect: { why: 'claim', seq: k11 }, kept: r.state });
      out.push({ kind: 'concede: claim as a game won', detail: `at ${k11}`, log, head, claim: { ...honest, why: 'game' }, expect: { why: 'claim', seq: k11 }, kept: r.state });
      out.push({ kind: 'concede: honest', detail: `at ${k11}`, log, head, claim: honest, expect: { why: null, seq: k11 } });
    }
  }
  return out;
}

/** What the replay finds in `c`, as text, or null when it matches the expectation. */
export function judgeCase(g: FuzzGame, c: HostileCase): string | null {
  const r = replay(g.start!.state, c.log, { startAt: g.start!.at, limits: g.limits!, head: c.head ?? null, claim: c.claim ?? null });
  const got = r.finding ? `${r.finding.why} at ${r.finding.seq} (replayed to ${r.seq})` : `no finding (replayed to ${r.seq})`;
  const { why, seq } = c.expect;
  if (why === null) return r.ok && !r.finding && r.seq === seq ? null : got;
  if (!r.finding || r.finding.why !== why || r.finding.seq !== seq) return got;
  // The replay keeps the state of the last good entry.
  const keep = why === 'claim' || (why === 'toAct' && c.head && seq === c.head.seq && r.seq === seq) ? seq : seq - 1;
  if (r.seq !== keep || JSON.stringify(r.state) !== JSON.stringify(c.kept ?? g.states[keep])) return `${got}, but the state kept is not seq ${keep}'s`;
  return null;
}

/** Builds the cases of `g` and judges each; also checkClaim on a claim whose seq is not the head's. */
export function runHostile(g: FuzzGame, rand: Rand): HostileResult {
  const out: HostileResult = { cases: 0, byKind: {}, wrong: [] };
  for (const c of hostileCases(g, rand)) {
    out.cases += 1;
    const key = `${c.kind} → ${c.expect.why ?? 'none'}`;
    out.byKind[key] = (out.byKind[key] ?? 0) + 1;
    const wrong = judgeCase(g, c);
    if (wrong) out.wrong.push({ kind: c.kind, detail: c.detail, expected: c.expect.why ? `${c.expect.why} at ${c.expect.seq}` : `no finding (replayed to ${c.expect.seq})`, got: wrong });
  }
  if (g.claim && g.claim.seq !== undefined && g.claim.seq > 1) {
    const f = checkClaim(g.state, { ...g.claim, seq: g.claim.seq - 1 }, g.head);
    out.cases += 1;
    out.byKind['claim: seq not the head\'s → claim'] = (out.byKind['claim: seq not the head\'s → claim'] ?? 0) + 1;
    if (f?.why !== 'claim') out.wrong.push({ kind: 'claim: seq not the head\'s', detail: 'checkClaim', expected: 'claim', got: show(f) });
  }
  return out;
}
