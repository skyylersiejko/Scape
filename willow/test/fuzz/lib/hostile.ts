// Hostile logs (retention design §7.2 item 2; not a test file): an honest log from a fuzz
// game, changed the way a cheater or a broken client would change it, must give the
// right finding at the right move (CONTRACT §6.6): the replay stops there, with the
// state of the last good entry.
//
// | Change | Finding |
// |---|---|
// | the writer of a move made out of turn | toAct, at that move |
// | a move the reducer refuses, by the player to act | illegal |
// | a broken entry: payload not JSON, not canonical, too long, `by`, `at` or `h` malformed | parse |
// | a wrong `h` | digest |
// | the waiting player's claimTimeout before `turnGraceMs` after the deadline, also where the rules let it through | toAct |
// | such a claim by a clock that leaves out the extra time, the time added or the delay | toAct |
// | a claim naming the wrong winner, reason or digest | claim, at the claim's seq |
// | a gap | the replay stops before it, no finding |
// | a move duplicated, or two moves swapped | the first check that fails at the first changed seq |
// | a move after the claim | illegal, at that move |
// | a concede whose claim names the conceder, or another reason | claim |
// | the head naming the wrong player to act, or with anything else in it that doesn't follow from the log | toAct, at the tip |
//
// Each change also has its honest twin where one exists (the claim by the other player,
// the claim on time, the right concede claim): those must pass.
import type { GameState } from '../../../src/types';
import type { GameAction, Uid } from '../../../src/game/actions/types';
import { applyAction } from '../../../src/game/reducer';
import { encodeAction, decodeAction } from '../../../src/game/actions/parse';
import {
  CLAIM_WHYS, actionKey, headAfter, type ActionEntry, type DisputeWhy, type MatchHead, type ResultClaim,
} from '../../../src/net/contract';
import { checkClaim, replay } from '../../../src/match/online/replay';
import { stateDigest, toActOf, whyOf } from '../../../src/match/online/moves';
import { everyAction } from '../../legal/brute';
import { movesOf, seatOf, type StoredMove } from '../../lib/log';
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
 * The finding §6.6 steps 3-5 give for the entry `e` on `prev`: the writer check, then
 * legality, then the digest. Only for duplicated and swapped entries, whose finding
 * depends on what they hold.
 */
function oracle(g: FuzzGame, prev: GameState, e: { by: Uid; action: GameAction; at: number; h: string }): DisputeWhy | null {
  const toAct = toActOf(prev);
  const t = e.action.t;
  if (toAct !== '' && e.by !== toAct && t !== 'concede' && t !== 'claimAbandon') {
    if (t !== 'claimTimeout' || e.at < prev.deadline!.at + g.limits!.turnGraceMs) return 'toAct';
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
  const moves = movesOf(g.spec, g.entries);
  const M = (n: number): StoredMove => moves[n - 1];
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
  const entryOf = (by: Uid, action: GameAction, at: number, h: string): ActionEntry =>
    ({ by: seatOf(g.spec.a, by), a: encodeAction(action), at, h });
  const signed = (prev: GameState, by: Uid, action: GameAction, now: number): string | null => {
    const r = applyAction(prev, by, action, { now, online: true });
    return r.ok ? stateDigest(r.state) : null;
  };
  const isMove = (k: number) => M(k).by === toActOf(S(k - 1)) && !['concede', 'claimAbandon', 'claimTimeout'].includes(M(k).t);

  // A move out of turn.
  const k1 = pickK(isMove);
  if (k1) out.push({ kind: 'wrong writer', detail: `${M(k1).t} at ${k1} by the waiting player`, log: logWith(k1, { [k1]: { ...E(k1), by: seatOf(g.spec.a, other(S(0), M(k1).by)) } }), expect: { why: 'toAct', seq: k1 } });

  // A claimed timeout written by the other player: the same state if the rules let that player claim then.
  const kc = pickK(k => M(k).t === 'claimTimeout');
  if (kc) {
    const by = other(S(0), M(kc).by);
    const e = { ...E(kc), by: seatOf(g.spec.a, by) };
    const why = oracle(g, S(kc - 1), { by, action: CLAIM, at: e.at, h: e.h });
    out.push({ kind: 'claim by the other player', detail: `claim at ${kc} by ${by === toActOf(S(kc - 1)) ? 'the pending' : 'the waiting'} player`, log: logWith(why ? kc : N, { [kc]: e }), expect: { why, seq: why ? kc : N } });
  }

  // A move the reducer refuses, by the player to act, with a well-formed payload.
  const k2 = pickK(isMove);
  if (k2) {
    const by = M(k2).by;
    const refused = everyAction(S(k2 - 1), by).filter(a => {
      if (!decodeAction(encodeAction(a)).ok) return false;
      return !applyAction(S(k2 - 1), by, a, { now: E(k2).at, online: true }).ok;
    });
    if (refused.length) {
      const a = refused[Math.floor(rand() * refused.length)];
      out.push({ kind: 'illegal move', detail: `${show(a)} at ${k2}`, log: logWith(k2, { [k2]: { ...E(k2), a: encodeAction(a) } }), expect: { why: 'illegal', seq: k2 } });
    }
  }

  // Broken entries.
  const k3 = 1 + Math.floor(rand() * N);
  const e3 = E(k3);
  const a3 = M(k3).action;
  const reordered = (() => {
    const keys = Object.keys(a3).filter(k => k !== 't');
    if (keys.length < 2) return null;
    const o: Record<string, unknown> = { t: a3.t };
    for (const k of [...keys].reverse()) o[k] = (a3 as unknown as Record<string, unknown>)[k];
    const text = JSON.stringify(o);
    return text === e3.a ? null : text;
  })();
  const tooLong = encodeAction({ t: 'declareAttackers', cardIds: Array.from({ length: 52 }, (_, i) => `c${100_000 + i}`), on: true });
  const broken: Array<[string, unknown]> = [
    ['payload cut short', { ...e3, a: e3.a.slice(0, -1) }],
    ['payload with a space', { ...e3, a: ` ${e3.a}` }],
    ...(reordered ? [['payload keys out of order', { ...e3, a: reordered }] as [string, unknown]] : []),
    ['payload too long', { ...e3, a: tooLong }],
    ['by no seat', { ...e3, by: 'zz9stranger' }],
    ['at a string', { ...e3, at: String(e3.at) }],
    ['h not a digest', { ...e3, h: 'NOT-A-DIGEST' }],
    ['not an object', 'x'],
  ];
  const [name3, bad3] = broken[Math.floor(rand() * broken.length)];
  out.push({ kind: 'broken entry', detail: `${name3} at ${k3}`, log: logWith(k3, { [k3]: bad3 }), expect: { why: 'parse', seq: k3 } });

  // A wrong digest.
  const k4 = 1 + Math.floor(rand() * N);
  out.push({ kind: 'wrong digest', detail: `at ${k4}`, log: logWith(k4, { [k4]: { ...E(k4), h: otherDigest(E(k4).h) } }), expect: { why: 'digest', seq: k4 } });

  // The waiting player's claim before it counts, turnGraceMs after the deadline, and its honest twin on time.
  const waits = (k: number) => toActOf(S(k - 1)) !== '';
  const dueOf = (k: number): number => S(k - 1).deadline!.at + L.turnGraceMs;
  const claimAt = (k: number, at: number): Record<string, unknown> => {
    const prev = S(k - 1);
    const W = other(prev, toActOf(prev) as Uid);
    // Its writer signs it by a clock that says the deadline has passed: its own engine takes it.
    return logWith(k - 1, { [k]: entryOf(W, CLAIM, at, signed(prev, W, CLAIM, Math.max(at, prev.deadline!.at))!) });
  };
  const early = (kind: string, k: number, at: number) =>
    out.push({ kind, detail: `${dueOf(k) - at} ms early, ${at - atOf(k - 1)} ms after the last move, at ${k}`, log: claimAt(k, at), expect: { why: 'toAct', seq: k } });
  const between = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));
  // Right after the last move, where the rules refuse it too.
  const k5 = pickK(k => waits(k) && dueOf(k) - 1 > g.heads[k - 1].at);
  if (k5) early('early claim', k5, between(g.heads[k5 - 1].at + 1, Math.min(g.heads[k5 - 1].at + L.turnGraceMs, dueOf(k5)) - 1));
  // And later, where they don't: turnGraceMs after the last move they can't know better.
  const k6 = pickK(k => waits(k) && dueOf(k) - 1 >= g.heads[k - 1].at + L.turnGraceMs);
  if (k6) {
    early('early claim that the rules let through', k6, rand() < 0.5 ? dueOf(k6) - 1 : between(g.heads[k6 - 1].at + L.turnGraceMs, dueOf(k6) - 1));
    out.push({ kind: 'claim on time', detail: `at ${k6}`, log: claimAt(k6, dueOf(k6)), expect: { why: null, seq: k6 } });
  }
  // By a clock that leaves something out.
  const leavesOut: ReadonlyArray<readonly [string, (s: GameState, P: Uid) => number]> = [
    ['the extra time', (s, P) => s.clocks![P].extra * L.extraTimeMs],
    ['the time added', (s, P) => s.clocks![P].length - (P === s.currentTurn ? L.turnClockMs : L.answerClockMs)],
    ['the delay', s => Math.max(0, s.deadline!.from! - s.deadline!.since!)],
  ];
  for (const [what, ms] of leavesOut) {
    const wrong = (k: number) => dueOf(k) - ms(S(k - 1), toActOf(S(k - 1)) as Uid);
    // Where the turn clock ends the wait, and the wrong end of it is still ahead.
    const k = pickK(x => waits(x) && wrong(x) < dueOf(x) && wrong(x) > atOf(x - 1)
      && S(x - 1).deadline!.at < S(x - 1).deadline!.since! + L.gameClockMs - S(x - 1).clocks![toActOf(S(x - 1))].game);
    if (k) early(`claim without ${what}`, k, wrong(k));
  }

  // A gap: the replay stops before it, with no finding.
  const k7 = 1 + Math.floor(rand() * N);
  out.push({ kind: 'gap', detail: `entry ${k7} missing`, log: logWith(Math.min(N, k7 + 2), { [k7]: null }), expect: { why: null, seq: k7 - 1 } });

  // A move twice, and two moves swapped: the first check that fails at the first changed seq.
  if (N >= 3) {
    const k8 = 1 + Math.floor(rand() * (N - 1));
    const why = oracle(g, S(k8), M(k8));
    const shifted: Record<number, unknown> = { [k8 + 1]: E(k8) };
    for (let n = k8 + 1; n <= Math.min(N, k8 + 2); n++) shifted[n + 1] = E(n);
    if (why) out.push({ kind: 'duplicate', detail: `${M(k8).t} at ${k8} and ${k8 + 1}: ${why}`, log: logWith(k8 + 1, shifted), expect: { why, seq: k8 + 1 } });

    const k9 = 1 + Math.floor(rand() * (N - 1));
    const why9 = oracle(g, S(k9 - 1), M(k9 + 1));
    if (why9) out.push({ kind: 'swap', detail: `${M(k9).t} and ${M(k9 + 1).t} at ${k9}: ${why9}`, log: logWith(k9 + 1, { [k9]: E(k9 + 1), [k9 + 1]: E(k9) }), expect: { why: why9, seq: k9 } });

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
    // The two ways to lose on time are not the same claim.
    const mixed = claim.why === 'time' ? 'afk' : claim.why === 'afk' ? 'time' : null;
    if (mixed) out.push({ kind: `claim: ${claim.why} as ${mixed}`, detail: `at ${N}`, log: g.entries, head, claim: { ...claim, why: mixed }, expect: { why: 'claim', seq: N } });
    out.push({ kind: 'claim: wrong digest', detail: `at ${N}`, log: g.entries, head, claim: { ...claim, h: otherDigest(claim.h!) }, expect: { why: 'claim', seq: N } });
    out.push({ kind: 'claim: honest', detail: `${claim.why} at ${N}`, log: g.entries, head, claim, expect: { why: null, seq: N } });
    // A move after the claim, by either player.
    const by = rand() < 0.5 ? claim.w : loser;
    const after: GameAction = [{ t: 'passPriority' }, { t: 'concede' }, { t: 'claimTimeout' }, { t: 'advancePhase' }][Math.floor(rand() * 4)] as GameAction;
    const extra = entryOf(by, after, E(N).at + 1_000, E(N).h);
    out.push({ kind: 'move after the claim', detail: `${after.t} by the ${by === claim.w ? 'winner' : 'loser'}`, log: { ...g.entries, [actionKey(N + 1)]: extra }, head: { ...head, seq: N + 1, by, at: extra.at, toAct: '' }, claim, expect: { why: 'illegal', seq: N + 1 } });
  }
  if (!g.state.winner && g.head.toAct !== '') {
    out.push({ kind: 'head: wrong toAct', detail: `at ${N}`, log: g.entries, head: { ...g.head, toAct: other(S(0), g.head.toAct) }, expect: { why: 'toAct', seq: N } });
  }
  // The head of the log as it stood at an earlier seq, naming the wrong player to act.
  const k12 = pickK(k => k < N && toActOf(S(k)) !== '');
  if (k12) {
    const toAct = toActOf(S(k12)) as Uid;
    const head = g.heads[k12];
    out.push({ kind: 'head: wrong toAct', detail: `at ${k12} of ${N}`, log: logWith(k12), head: { ...head, toAct: other(S(0), toAct) }, expect: { why: 'toAct', seq: k12 } });
    out.push({ kind: 'head: honest', detail: `at ${k12} of ${N}`, log: logWith(k12), head, expect: { why: null, seq: k12 } });
    // What a false toAct leaves behind once it is put right: a waiting time on the other player's clock. And any other false number.
    const wrong: Array<[string, Partial<MatchHead>]> = [
      ['the times swapped', { ta: head.tb, tb: head.ta }],
      ...(['at', 'na', 'nb', 'ws', 'pw', 'ta', 'tb'] as const).map((f): [string, Partial<MatchHead>] => [`${f}`, { [f]: head[f] + (rand() < 0.5 ? 1 : -1) * (1 + Math.floor(rand() * 5_000)) }]),
      ['by', { by: other(S(0), head.by) }],
      ['h', { h: otherDigest(head.h) }],
    ];
    for (const [what, change] of wrong) {
      if (what === 'the times swapped' && head.ta === head.tb) continue;
      out.push({ kind: `head: wrong ${what}`, detail: `at ${k12} of ${N}`, log: logWith(k12), head: { ...head, ...change }, expect: { why: 'toAct', seq: k12 } });
    }
  }

  // A concede whose claim names the wrong winner or reason, and the honest one.
  const k11 = pickK(k => toActOf(S(k - 1)) !== '');
  if (k11) {
    const prev = S(k11 - 1);
    const X = rand() < 0.5 ? prev.player1 : prev.player2;
    const at = atOf(k11 - 1) + 500;
    const r = applyAction(prev, X, { t: 'concede' }, { now: at, online: true });
    if (r.ok) {
      const h = stateDigest(r.state);
      const entry = entryOf(X, { t: 'concede' }, at, h);
      const head: MatchHead = headAfter({ meta: g.spec, head: g.heads[k11 - 1] }, { seq: k11, by: X, toAct: '', h }, at);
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
  const r = replay(g.start!.state, c.log, { limits: g.limits!, head: c.head ?? null, claim: c.claim ?? null });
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
