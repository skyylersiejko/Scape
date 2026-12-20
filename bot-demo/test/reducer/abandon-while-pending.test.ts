// claimAbandon is accepted wherever concede is (for match-resilience's R1, 3 Dec 2026).
//
// The rules let either participant write claimAbandon once the opponent's match
// presence has been off for abandonMs (CONTRACT §4.7 rule 4). The reducer's
// discard gate let a player who owes a forced discard only discard, concede or
// claim a timeout, so a present player who owed one could not claim an
// abandoned match; with the owner's AFK rule holding that player's own
// match-ending timeout, nothing ended the match. Now claimAbandon passes the
// discard gate like concede. Before both Ancients are picked it is still refused
// (§6.9), and its away-time conditions do not change: the last describe pins them.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import type { GameState } from '../../src/types';
import type { GameAction } from '../../src/game/actions/types';
import { applyAction } from '../../src/game/reducer';
import { computeDeadline, getPending } from '../../src/game/pending';
import { getPlayerState } from '../../src/game/engine';
import { prepareMove } from '../../src/match/online/moves';
import { applyEntry, checkClaim, checkTurn } from '../../src/match/online/replay';
import { planAbandon } from '../../src/match/online/abandon';
import { DEADLINE_MARGIN_MS } from '../../src/match/online/session';
import { LIMITS } from '../../src/net/contract';
import { seatOf } from '../lib/log';
import {
  P1, P2, T0, cid, combatState, local, online, other, patchPlayer, pregameState, turnState, withStack,
} from './fixtures';

const MID = 'MfixEngineAbandon000';
const SEQ = 7;
/** The writer's serverNow() estimate and the server's `at` differ: only the timeless digest is compared. */
const WRITER_NOW = T0 + 100_000;
const SERVER_AT = T0 + 100_180;

const timed = (s: GameState): GameState => ({ ...s, deadline: computeDeadline(s, { now: T0, online: true }) });

type Outcome =
  | { ok: true; toAct: string; claim: unknown; peersAgree: boolean }
  | { ok: false; reason: string };

/**
 * The writer prepares the move (CONTRACT §6.5); the peer replays the log entry
 * with the server's `at` (§6.6: writer check, legality, digest) and checks the
 * claim it carries. `peersAgree` is true when both reach the same digest and
 * the claim checks out.
 */
function writeAndReplay(s: GameState, by: string, action: GameAction): Outcome {
  const prepared = prepareMove(s, by, action, { mid: MID, seq: SEQ, now: WRITER_NOW });
  if (!prepared.ok) return { ok: false, reason: prepared.reason };
  const { write } = prepared;
  const entry = { by: seatOf(P1, by), a: write.a, at: SERVER_AT, h: write.h };
  const replayed = applyEntry(s, SEQ, entry, { prevAt: SERVER_AT - 1_000, turnMs: LIMITS.turnMs });
  if (!replayed.ok) return { ok: false, reason: `replay: ${replayed.finding.why}: ${replayed.finding.detail}` };
  const claimFinding = write.claim
    ? checkClaim(replayed.applied.state, { ...write.claim, seq: SEQ, h: write.h }, { seq: SEQ, h: write.h })
    : { why: 'no claim' };
  return {
    ok: true, toAct: write.toAct, claim: write.claim,
    peersAgree: replayed.applied.digest === write.h && claimFinding === null,
  };
}

/** [name, the pending kind, the state with `turn` as the turn player]: every kind of a started game. */
const KINDS: Array<[string, string, (turn: string) => GameState]> = [
  ['a discard the turn player owes', 'discard', turn => turnState(turn, turn, { pendingDiscard: { uid: turn, n: 1 } })],
  ['a discard the other player owes', 'discard', turn => turnState(turn, turn, { pendingDiscard: { uid: other(turn), n: 1 } })],
  ['a discard owed while a ritual target is held', 'discard', turn => turnState(turn, turn, {
    pendingDiscard: { uid: turn, n: 1 }, pendingRitualTarget: { ritualName: 'Flock Control', uid: turn },
  })],
  ['the stack (the opponent answers a spell)', 'stack', turn => withStack(turnState(turn), turn, other(turn))],
  ['the combat damage-mode choice', 'damageChoice', turn => ({ ...combatState(turn, 'pre-damage', turn), pendingDamageChoice: true })],
  ['the blocks step', 'blocks', turn => combatState(turn, 'blocks')],
  ['the pre-damage window', 'predamage', turn => combatState(turn, 'pre-damage', turn)],
  ['the opponent holding priority on an empty stack', 'respond', turn => turnState(turn, other(turn))],
  ['the replenish step', 'early', turn => turnState(turn, turn, { phase: 'replenish' })],
  ['the main phase', 'main', turn => turnState(turn)],
  ['the main phase with a ritual target held', 'main', turn => turnState(turn, turn, {
    pendingRitualTarget: { ritualName: 'Ignite Surge', uid: turn, igniteBoost: 1 },
  })],
  // The zero-WP plan's test 14: in a final-blow window, the striker's claimAbandon and the opponent's.
  ['a final-blow window, the turn player strikes', 'finalBlow', turn => finalBlowWindow(turnState(turn, turn), turn)],
  ['a final-blow window, the other player strikes', 'finalBlow', turn => finalBlowWindow(turnState(turn, other(turn)), other(turn))],
];

/** `striker` hit zero: at 0 WP, holding priority, with its final-blow window open on an empty stack. */
function finalBlowWindow(s: GameState, striker: string): GameState {
  return { ...patchPlayer(s, striker, { willPower: 0 }), priorityPlayer: striker, finalBlow: { uid: striker, both: false } };
}

describe.each(KINDS)('online, %s', (_name, kind, build) => {
  it.each([P1, P2])('turn player %s: either player may concede or claim abandon, and the peers agree', (turn) => {
    const s = timed(build(turn));
    const pending = getPending(s);
    expect(pending?.kind).toBe(kind);
    for (const by of [pending!.actors[0], other(pending!.actors[0])]) {
      expect({ by, concede: writeAndReplay(s, by, { t: 'concede' }), claimAbandon: writeAndReplay(s, by, { t: 'claimAbandon' }) })
        .toEqual({
          by,
          concede: { ok: true, toAct: '', claim: { w: other(by), why: 'concede' }, peersAgree: true },
          claimAbandon: { ok: true, toAct: '', claim: { w: by, why: 'abandon' }, peersAgree: true },
        });
    }
  });
});

describe('the exceptions that stay', () => {
  it('before both Ancients are picked, concede is accepted and claimAbandon is not (CONTRACT §6.9)', () => {
    const s = pregameState();
    expect(getPending(s)?.kind).toBe('pregame');
    for (const by of [P1, P2]) {
      expect(applyAction(s, by, { t: 'concede' }, online()).ok).toBe(true);
      expect(applyAction(s, by, { t: 'claimAbandon' }, online())).toEqual({ ok: false, reason: 'both Ancients must be chosen first' });
    }
  });

  it('locally claimAbandon is refused, a discard owed or not; concede is accepted', () => {
    for (const s of [turnState(P1, P1, { pendingDiscard: { uid: P1, n: 1 } }), turnState(P1)]) {
      expect(applyAction(s, P1, { t: 'claimAbandon' }, local())).toEqual({ ok: false, reason: 'abandon claims are online only' });
      expect(applyAction(s, P1, { t: 'concede' }, local()).ok).toBe(true);
    }
  });

  it('the owner of a discard still may not take any other game action', () => {
    const s = timed(turnState(P1, P1, { pendingDiscard: { uid: P1, n: 1 } }));
    for (const action of [{ t: 'advancePhase' }, { t: 'endTurn' }, { t: 'useAncient' }, { t: 'sacrificeLandscape', cardId: cid(P1, 'l1') }]) {
      expect(applyAction(s, P1, action, online()), action.t).toEqual({ ok: false, reason: 'discard a card first' });
    }
  });
});

describe("the waiting player's claimTimeout during the opponent's discard (unchanged)", () => {
  // P2 owes the discard in P1's turn; P1 waits. The rules let P1 claim from turnMs after the head.
  const headAt = T0;
  const s = timed(turnState(P1, P1, { pendingDiscard: { uid: P2, n: 1 } }));
  const entry = (at: number, a: string, h: string) => ({ by: seatOf(P1, P1), a, at, h });

  it('is accepted from turnMs on: the default discards the last card in hand, and the peers agree', () => {
    expect(getPending(s)).toEqual({ kind: 'discard', actors: [P2] });
    const at = headAt + LIMITS.turnMs;
    const prepared = prepareMove(s, P1, { t: 'claimTimeout' }, { mid: MID, seq: SEQ, now: at - 150 });
    if (!prepared.ok) throw new Error(prepared.reason);
    const replayed = applyEntry(s, SEQ, entry(at, prepared.write.a, prepared.write.h), { prevAt: headAt, turnMs: LIMITS.turnMs });
    if (!replayed.ok) throw new Error(`${replayed.finding.why}: ${replayed.finding.detail}`);
    expect(replayed.applied.digest).toBe(prepared.write.h);
    const after = replayed.applied.state;
    expect('pendingDiscard' in after).toBe(false);
    expect(getPlayerState(after, P2).yard.map(c => c.id)).toEqual([cid(P2, 'land')]);
    expect(after.timeouts).toEqual({ [P2]: 1 });
    expect(prepared.write.toAct).toBe(P1);
  });

  it('a peer refuses it before turnMs, as the rules do', () => {
    const prepared = prepareMove(s, P1, { t: 'claimTimeout' }, { mid: MID, seq: SEQ, now: headAt + LIMITS.turnMs - 1 });
    if (!prepared.ok) throw new Error(prepared.reason);
    const replayed = applyEntry(s, SEQ, entry(headAt + LIMITS.turnMs - 1, prepared.write.a, prepared.write.h), { prevAt: headAt, turnMs: LIMITS.turnMs });
    expect(replayed.ok ? null : replayed.finding.why).toBe('toAct');
  });
});

describe("the abandon window is unchanged: the opponent's presence off for abandonMs", () => {
  const rules = JSON.parse(readFileSync(new URL('../../../database.rules.json', import.meta.url), 'utf8'));
  const M = (sub: string) => `root.child('matches/' + $m + '/${sub}')`;
  /** The writer's opponent, as the generated rules spell it. */
  const OTHER = `((${M('meta/a')}.val() === auth.uid) ? ${M('meta/b')}.val() : ${M('meta/a')}.val())`;
  const PO = (f: string) => `root.child('matches/' + $m + '/presence/' + ${OTHER} + '/${f}')`;
  const ABANDON_OK = `${PO('on')}.val() === false && ${PO('at')}.isNumber() && now - ${PO('at')}.val() >= ${LIMITS.abandonMs}`;

  /** The parenthesised group that `marker` (ending in '(') opens, quoted strings skipped. */
  function groupAfter(rule: string, marker: string): string {
    expect(rule.split(marker).length - 1, marker).toBe(1);
    const open = rule.indexOf(marker) + marker.length - 1;
    let depth = 0;
    for (let i = open; i < rule.length; i++) {
      if (rule[i] === "'") i = rule.indexOf("'", i + 1);
      else if (rule[i] === '(') depth++;
      else if (rule[i] === ')' && --depth === 0) return rule.slice(open + 1, i);
    }
    throw new Error('unbalanced rule expression');
  }

  /** That the move is a claimAbandon, as the rules ask it of its payload. */
  const IS_ABANDON = `.beginsWith('{"t":"claimAbandon"')`;

  it('the rules: a claimAbandon move, from either player, needs exactly that (head rule 4)', () => {
    const head: string = rules.rules.matches.$m.head['.write'];
    expect(groupAfter(head, `${IS_ABANDON} ? (`)).toBe(ABANDON_OK);
  });

  it('the rules: an abandon claim names its writer and needs the same', () => {
    const claim: string = rules.rules.matches.$m.result.claim['.write'];
    expect(claim).toContain(`${IS_ABANDON} && newData.child('w').val() === auth.uid && ${ABANDON_OK}`);
  });

  it('replay leaves the window to the rules: no writer or time check for claimAbandon', () => {
    const s = timed(turnState(P1, P1, { pendingDiscard: { uid: P1, n: 1 } }));
    for (const by of [P1, P2]) {
      expect(checkTurn(s, { seq: SEQ, by, action: { t: 'claimAbandon' }, at: SERVER_AT }, { prevAt: SERVER_AT, turnMs: LIMITS.turnMs })).toBeNull();
    }
  });

  it('the client: no claim while the opponent is present or has no row; then abandonMs after it went off', () => {
    const base = {
      limits: LIMITS, phase: 'playing' as const, connected: true, seq: SEQ, result: null,
      head: { seq: SEQ, by: P2, at: T0, toAct: P1, h: '0', na: 0, nb: 0, ws: T0 },
    };
    expect(planAbandon({ ...base, presence: null }).view.claimAt).toBeNull();
    expect(planAbandon({ ...base, presence: { on: true, at: T0 } }).view.claimAt).toBeNull();
    expect(planAbandon({ ...base, presence: { on: false, at: T0 } }).view.claimAt).toBe(T0 + LIMITS.abandonMs + DEADLINE_MARGIN_MS);
    expect(LIMITS.abandonMs).toBe(90_000);
  });
});
