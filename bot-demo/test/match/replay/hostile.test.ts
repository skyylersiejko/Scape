// The replay model against every hostile log of the fuzz harness (test/fuzz/lib/hostile.ts),
// each stored as the database would hold it, around real commitments: the model finds what the
// game's replay finds, keeps the same state, and names the writer of what failed. Also the fuzz
// game whose state plays on differently after a JSON round trip: the model replays it clean,
// because it never starts from a decoded state.
import { beforeAll, describe, expect, it } from 'vitest';
import type { Uid } from '../../../src/game/actions/types';
import { applyAction } from '../../../src/game/reducer';
import { decodeState, encodeState } from '../../../src/game/codec';
import { decodeAction } from '../../../src/game/actions/parse';
import { actionKey, type MatchHead, type MatchSetup } from '../../../src/net/contract';
import { stateDigest } from '../../../src/match/online/moves';
import { replay } from '../../../src/match/online/replay';
import { buildReplayModel, type ReplayModel } from '../../../src/match/replay/ReplayModel';
import { seededRandom } from '../online/driver';
import { hostileCases, type HostileCase } from '../../fuzz/lib/hostile';
import type { FuzzGame } from '../../fuzz/lib/game';
import { T0 } from '../../fuzz/lib/model';
import { playFuzzGame, specFor } from '../../fuzz/lib/play';
import { bytesToHex, sha256Sync, utf8Bytes } from '../../../src/match/online/sha256';
import { secretsFor, seedOf, setupOf, sortedKeys, storedMatch, type Secrets } from './stored';

interface Stored {
  readonly g: FuzzGame;
  readonly setup: MatchSetup;
}

/** Fuzz game `seed`, online, with its seed derived from real secrets as both clients derive it. */
async function fuzzMatch(seed: number, secrets: Secrets = secretsFor(`fuzz-${seed}`)): Promise<Stored> {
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

/** The `by` of entry `seq` of a log (the first copy, for pairs), when it is a player. */
function writerOf(g: FuzzGame, log: unknown, seq: number): Uid | null {
  const raw = Array.isArray(log)
    ? (log as Array<[number, unknown]>).find(([n]) => n === seq)?.[1]
    : (log as Record<string, unknown>)[actionKey(seq)];
  const by = (raw as { by?: unknown } | undefined)?.by;
  return by === g.spec.a || by === g.spec.b ? by : null;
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
      expect(g.violations.filter((v) => v.id !== 'roundtrip-order'), `seed ${g.spec.seed}`).toEqual([]);
      for (const c of hostileCases(g, seededRandom(Math.imul(g.spec.seed, 7) + 1))) {
        const label = `seed ${g.spec.seed}: ${c.kind} (${c.detail})`;
        const m = await judge(s, { head: c.head, actions: c.log, claim: c.claim });
        cases += 1;
        seen.set(c.kind, (seen.get(c.kind) ?? 0) + 1);
        expect(outcome(m), label).toEqual(c.expect);
        // The game's own replay of the same log: the same finding, and the same last state.
        const r = replay(g.start!.state, c.log, { startAt: g.start!.at, limits: g.limits!, head: c.head ?? null, claim: c.claim ?? null });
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
      'wrong writer', 'illegal move', 'broken entry', 'wrong digest', 'early claim', 'claim on time', 'wrong window start',
      'window claim on time', 'gap', 'pairs: forged copy first', 'pairs: honest copy first', 'claim: wrong winner',
      'claim: wrong reason', 'claim: wrong digest', 'claim: honest', 'move after the claim', 'head: wrong toAct', 'head: honest',
      'concede: claim names the conceder', 'concede: claim as a game won', 'concede: honest', 'duplicate', 'swap',
    ]) expect(kinds, k).toContain(k);
  });

  it('a gap under the head the database holds is incomplete, at the last move before it', async () => {
    let checked = 0;
    for (const s of games) {
      const gap = hostileCases(s.g, seededRandom(Math.imul(s.g.spec.seed, 7) + 1)).find((c) => c.kind === 'gap');
      if (!gap) continue;
      const log = gap.log as Record<string, { n: number; by: Uid; at: number; h: string }>;
      const last = Math.max(...Object.values(log).map((e) => e.n));
      const head: MatchHead = { seq: last, by: log[actionKey(last)].by, at: log[actionKey(last)].at, toAct: '', h: log[actionKey(last)].h, na: 0, nb: 0, ws: 0 };
      const m = await judge(s, { head, actions: gap.log });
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

describe('a game whose state plays on differently after a JSON round trip (fuzz note roundtrip-order)', () => {
  // Fuzz game 592 with these secrets: at its last move, two blockers of one attacker die
  // together, and from the state of the move before, decoded from its JSON (keys sorted, as the
  // database returns them), they reach the yard in another order than in the game.
  const secret = (tag: string) => bytesToHex(sha256Sync(utf8Bytes(tag)));
  let s: Stored;
  beforeAll(async () => {
    s = await fuzzMatch(592, { a: secret('dz-a-592'), b: secret('dz-b-592') });
  });

  it('is such a game: from the decoded state, the last move gives another digest than the one signed', () => {
    const { g } = s;
    const n = g.steps.length;
    const e = g.entries[actionKey(n)];
    const decoded = decodeState(encodeState(g.states[n - 1]));
    if (!decoded.ok) throw new Error(decoded.reason);
    const action = decodeAction(e.a);
    if (!action.ok) throw new Error(action.reason);
    const fromJson = applyAction(decoded.state, e.by, action.action, { now: e.at, online: true });
    if (!fromJson.ok) throw new Error(fromJson.reason);
    expect(stateDigest(fromJson.state)).not.toBe(e.h);
    expect(stateDigest(g.states[n])).toBe(e.h);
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
