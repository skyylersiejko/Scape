// The replay model against every hostile log of the fuzz harness (test/fuzz/lib/hostile.ts),
// each stored as the database would hold it, around real commitments: the model finds what the
// game's replay finds, keeps the same state, and names the writer of what failed. Also a game
// whose state plays on differently after a JSON round trip: the model replays it clean, because
// it never starts from a state read back.
import { beforeAll, describe, expect, it } from 'vitest';
import type { CardInstance, GameState, PlayerGameState } from '../../../src/types';
import type { GameAction, Uid } from '../../../src/game/actions/types';
import { CARD_DEFS } from '../../../src/game/constants';
import { getOpponentState, getPlayerState } from '../../../src/game/engine';
import { legalActions } from '../../../src/game/legal';
import { opponentOf } from '../../../src/game/pending';
import { canAttack, canBlock, powerOf, standingBeings, toughnessLeft } from '../../../src/game/rules';
import { applyAction } from '../../../src/game/reducer';
import { decodeAction } from '../../../src/game/actions/parse';
import { actionEntries, actionKey, type MatchHead, type MatchSetup } from '../../../src/net/contract';
import { stateDigest } from '../../../src/match/online/moves';
import { replay } from '../../../src/match/online/replay';
import { buildReplayModel, type ReplayModel } from '../../../src/match/replay/ReplayModel';
import { seededRandom } from '../online/driver';
import { hostileCases, type HostileCase } from '../../fuzz/lib/hostile';
import { FuzzGame, NOTES } from '../../fuzz/lib/game';
import { T0 } from '../../fuzz/lib/model';
import { playFuzzGame, specFor } from '../../fuzz/lib/play';
import { throughJson } from '../../lib/state';
import { secretsFor, seedOf, setupOf, sortedKeys, storedMatch } from './stored';

interface Stored {
  readonly g: FuzzGame;
  readonly setup: MatchSetup;
}

/** Fuzz game `seed`, online, with its seed derived from real secrets as both clients derive it. */
async function fuzzMatch(seed: number): Promise<Stored> {
  const secrets = secretsFor(`fuzz-${seed}`);
  const base = specFor(seed, { mode: 'online' });
  const matchSeed = await seedOf(secrets, base.mid);
  const spec = specFor(seed, { mode: 'online', matchSeed });
  const g = playFuzzGame(spec, { level: 'ci' });
  const setup = await setupOf(spec.a, spec.b, secrets, spec.picks, T0);
  return { g, setup };
}

function judge(s: Stored, parts: { head?: MatchHead | null; actions: unknown; claim?: unknown }): Promise<ReplayModel> {
  const { g } = s;
  const match = storedMatch({
    a: g.spec.a, b: g.spec.b, at: T0, setup: s.setup, head: parts.head ?? null, actions: parts.actions,
    result: parts.claim ? { claim: parts.claim as never } : null,
  });
  return buildReplayModel({ mid: g.spec.mid, match, limits: g.limits! });
}

/** What the model found, in the terms of HostileCase.expect. */
function outcome(m: ReplayModel): { why: string | null; seq: number } {
  if (m.verdict.kind === 'fault') return { why: m.verdict.fault.why, seq: m.verdict.fault.seq };
  if (m.verdict.kind === 'clean') return { why: null, seq: m.verdict.seq };
  return { why: null, seq: m.lastGood };
}

/** Who wrote entry `seq` of a log (the first copy, for pairs), when it names a seat. */
function writerOf(g: FuzzGame, log: unknown, seq: number): Uid | null {
  const raw = Array.isArray(log)
    ? (log as Array<[number, unknown]>).find(([n]) => n === seq)?.[1]
    : (log as Record<string, unknown>)[actionKey(seq)];
  const seat = (raw as { by?: unknown } | undefined)?.by;
  return seat === 'a' || seat === 'b' ? g.spec[seat] : null;
}

const SEEDS = Array.from({ length: 12 }, (_, i) => i + 1);
const games: Stored[] = [];
const seen = new Map<string, number>();

beforeAll(async () => {
  for (const seed of SEEDS) games.push(await fuzzMatch(seed));
}, 120_000);

describe('the fuzz harness\'s hostile logs, stored', () => {
  it('give the replay\'s finding at its move, keep the same state, and name who wrote what failed', async () => {
    let cases = 0;
    for (const s of games) {
      const { g } = s;
      expect(g.violations.filter((v) => !NOTES.has(v.id)), `seed ${g.spec.seed}`).toEqual([]);
      for (const c of hostileCases(g, seededRandom(Math.imul(g.spec.seed, 7) + 1))) {
        const label = `seed ${g.spec.seed}: ${c.kind} (${c.detail})`;
        const m = await judge(s, { head: c.head, actions: c.log, claim: c.claim });
        cases += 1;
        seen.set(c.kind, (seen.get(c.kind) ?? 0) + 1);
        expect(outcome(m), label).toEqual(c.expect);
        // The game's own replay of the same log: the same finding, and the same last state.
        const r = replay(g.start!.state, c.log, { limits: g.limits!, head: c.head ?? null, claim: c.claim ?? null });
        expect(m.lastGood, label).toBe(r.seq);
        expect(JSON.stringify(m.stateAt(r.seq)), label).toBe(JSON.stringify(r.state));
        if (c.expect.why === null) {
          expect(m.verdict.kind, label).toBe('clean');
          continue;
        }
        expect(m.verdict.kind === 'fault' ? m.verdict.fault.detail : null, label).toBe(r.finding?.detail);
        checkFault(g, c, m, label);
      }
    }
    expect(cases).toBeGreaterThan(100);
  }, 120_000);

  it('cover every kind the fuzz suite checks', () => {
    const kinds = [...seen.keys()];
    for (const k of [
      'wrong writer', 'claim by the other player', 'illegal move', 'broken entry', 'wrong digest', 'early claim',
      'early claim that the rules let through', 'claim on time', 'claim without the extra time', 'claim without the time added',
      'claim without the delay', 'gap', 'pairs: forged copy first', 'pairs: honest copy first', 'claim: wrong winner',
      'claim: wrong reason', 'claim: wrong digest', 'claim: honest', 'move after the claim', 'head: wrong toAct', 'head: honest',
      'concede: claim names the conceder', 'concede: claim as a game won', 'concede: honest', 'duplicate', 'swap',
    ]) expect(kinds, k).toContain(k);
    // A match lost by not being there, claimed as one lost by the game clock, or the other way round.
    expect(kinds.some((k) => k === 'claim: afk as time' || k === 'claim: time as afk')).toBe(true);
  });

  it('a gap under the head the database holds is incomplete, at the last move before it', async () => {
    let checked = 0;
    for (const s of games) {
      const gap = hostileCases(s.g, seededRandom(Math.imul(s.g.spec.seed, 7) + 1)).find((c) => c.kind === 'gap');
      if (!gap) continue;
      const [seq] = actionEntries(gap.log).pop()!;
      if (seq === gap.expect.seq) continue; // the last move is the one missing: the log only ends sooner
      const m = await judge(s, { head: s.g.heads[seq], actions: gap.log });
      expect(m.verdict.kind).toBe('incomplete');
      expect(m.lastGood).toBe(gap.expect.seq);
      checked += 1;
    }
    expect(checked).toBeGreaterThan(5);
  });
});

function checkFault(g: FuzzGame, c: HostileCase, m: ReplayModel, label: string): void {
  if (m.verdict.kind !== 'fault') throw new Error(`${label}: no fault`);
  const f = m.verdict.fault;
  // The state of the last good entry, as judgeCase has it.
  const keep = c.expect.why === 'claim' || (c.expect.why === 'toAct' && c.head && c.expect.seq === c.head.seq && m.lastGood === c.expect.seq)
    ? c.expect.seq
    : c.expect.seq - 1;
  expect(m.lastGood, label).toBe(keep);
  expect(JSON.stringify(m.stateAt(keep)), label).toBe(JSON.stringify(c.kept ?? g.states[keep]));
  // What failed, and who wrote it.
  const what = c.kind.startsWith('claim:') || c.kind.startsWith('concede:') ? 'claim' : c.kind.startsWith('head:') ? 'head' : 'entry';
  expect(f.what, label).toBe(what);
  const by = what === 'claim' ? c.claim!.by : what === 'head' ? c.head!.by : writerOf(g, c.log, f.seq);
  expect(f.by, label).toBe(by);
  if (by !== null) {
    const honest = by === g.spec.a ? g.spec.b : g.spec.a;
    expect(m.supports(honest), label).toBe('disputer');
    expect(m.supports(by), label).toBe('opponent');
  }
  if (f.why === 'digest') {
    const row = m.moves.find((r) => r.seq === f.seq);
    expect(row?.status, label).toBe('fail');
    expect(row?.ours, label).toBe(m.computed?.digest);
    expect(m.computed?.digest, label).not.toBe(row?.h);
  }
}

/**
 * What a player does who wants two blockers of one attacker to die together: it plays landscapes
 * and beings, attacks with a being only when two of the other side can block it and both die of it,
 * and blocks with such two, the later id first.
 */
function towardsTwoDeaths(s: GameState, uid: Uid, now: number): GameAction {
  const legal = legalActions(s, uid, { now, online: true }).map((x) => x.action);
  const me = getPlayerState(s, uid);
  const opp = getOpponentState(s, uid);
  const twoFor = (attacker: CardInstance, ps: PlayerGameState) => {
    const dying = standingBeings(ps).filter((b) => canBlock(b, attacker) && toughnessLeft(b) <= powerOf(attacker));
    return dying.map((b) => b.id).sort().reverse().slice(0, 2);
  };
  if (s.combatStep === 'attackers' && me.attackers.length === 0) {
    const attacker = me.battlefield.find((c) => canAttack(c) && twoFor(c, opp).length === 2);
    if (attacker) return { t: 'declareAttackers', cardIds: [attacker.id], on: true };
  }
  if (s.combatStep === 'blocks' && uid !== s.currentTurn && Object.keys(me.blockers).length === 0) {
    const attacker = opp.battlefield.find((c) => c.id === opp.attackers[0])!;
    return { t: 'declareBlockers', pairs: twoFor(attacker, me).map((blocker): [string, string] => [blocker, attacker.id]) };
  }
  const plays = legal.filter((a) => a.t === 'playCard')
    .map((a) => ({ a, type: CARD_DEFS[me.hand.find((c) => c.id === a.cardId)!.defId].type }));
  return plays.find((x) => x.type === 'landscape')?.a ?? plays.find((x) => x.type === 'being')?.a
    ?? legal.find((a) => a.t === 'advancePhase' || a.t === 'finishBlocks') ?? { t: 'passPriority' };
}

describe('a game whose state plays on differently after a JSON round trip', () => {
  // The engine goes through an attacker's blockers in the order in which they were declared, which
  // the JSON (its keys sorted) doesn't keep: from a state read back, two that die together reach the
  // yard the other way round.
  let s: Stored;
  let deaths = 0; // the move after which they lie there
  beforeAll(async () => {
    const secrets = secretsFor('two-deaths');
    const base = specFor(0, { mode: 'online' });
    const spec = specFor(0, { mode: 'online', matchSeed: await seedOf(secrets, base.mid) });
    const g = new FuzzGame(spec, { level: 'ci' });
    const move = (by: Uid, action: GameAction) => {
      const at = g.lastAt + 1_000;
      if (g.submit({ by, action, at, signedAt: at, kind: 'move' }) !== 'landed') throw new Error(`refused: ${JSON.stringify(action)}`);
    };
    while (!deaths && g.steps.length < 400) {
      const by = g.toAct as Uid;
      const action = towardsTwoDeaths(g.state, by, g.lastAt);
      const fromJson = applyAction(throughJson(g.state), by, action, { now: g.lastAt + 1_000, online: true });
      move(by, action);
      if (fromJson.ok && stateDigest(fromJson.state) !== g.head.h) deaths = g.steps.length;
    }
    move(g.toAct as Uid, { t: 'concede' });
    s = { g, setup: await setupOf(spec.a, spec.b, secrets, spec.picks, T0) };
  });

  it('is such a game: from the state read back, the two lie in the yard the other way round', () => {
    const { g } = s;
    expect(deaths).toBeGreaterThan(0);
    expect(g.violations.filter((v) => !NOTES.has(v.id))).toEqual([]);
    const e = g.entries[actionKey(deaths)];
    const action = decodeAction(e.a);
    if (!action.ok) throw new Error(action.reason);
    const fromJson = applyAction(throughJson(g.states[deaths - 1]), g.spec[e.by], action.action, { now: e.at, online: true });
    if (!fromJson.ok) throw new Error(fromJson.reason);
    const defender = opponentOf(g.states[deaths], g.states[deaths].currentTurn);
    const lastTwo = (state: GameState) => getPlayerState(state, defender).yard.slice(-2).map((c) => c.id);
    expect(lastTwo(fromJson.state)).toEqual(lastTwo(g.states[deaths]).reverse());
    expect(stateDigest(g.states[deaths])).toBe(e.h);
  });

  it('the model replays it clean to the claim, with every state the game\'s own, its node read in any key order', async () => {
    const { g } = s;
    const n = g.steps.length;
    expect(g.claim?.seq).toBe(n);
    for (const node of [g.entries, sortedKeys(g.entries)]) {
      const m = await judge(s, { head: g.head, actions: node, claim: g.claim });
      expect(m.verdict).toEqual({ kind: 'clean', seq: n, claim: 'checked' });
      for (let k = 0; k <= n; k++) expect(JSON.stringify(m.stateAt(k)), `state ${k}`).toBe(JSON.stringify(g.states[k]));
    }
  });
});
