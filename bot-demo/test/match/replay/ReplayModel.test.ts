// The judge's replay model (src/match/replay/ReplayModel.ts) on whole matches as the database
// stores them: the handshake, the start state, every move, the first failing check and who
// wrote it. The logs are those of test/match/online/replay.test.ts, around real commitments.
import { beforeAll, describe, expect, it } from 'vitest';
import { encodeAction, decodeAction } from '../../../src/game/actions/parse';
import { LIMITS, PROTOCOL_VERSION, TEST_LIMITS, actionKey, type ActionEntry, type MatchHead, type MatchSetup } from '../../../src/net/contract';
import { E2E_LIMITS } from '../../../src/net/limits';
import type { StartState } from '../../../src/match/online/replay';
import {
  MODEL_TEXT, buildReplayModel, versionRefusal, type ReplayModel,
} from '../../../src/match/replay/ReplayModel';
import { seatOf } from '../../lib/log';
import { A, B, META, MID, PICK_A, PICK_B, playLog, start, type PlayedLog } from '../online/fixtures';
import { secretsFor, seedOf, setupOf, sortedKeys, storedMatch, type StoredParts } from './stored';

const secrets = secretsFor('fixture');
let seed: string;
let S0: StartState;
let game: PlayedLog;
let finished: PlayedLog;
let setup: MatchSetup;

beforeAll(async () => {
  seed = await seedOf(secrets, MID);
  S0 = start({ seed });
  game = playLog(S0.state, 45, { seed: 3 });
  finished = playLog(S0.state, 400, { seed: 11 });
  setup = await setupOf(A, B, secrets, { [A]: PICK_A, [B]: PICK_B }, META.at);
});

const E = (n: number, log: PlayedLog = game): ActionEntry => log.actions[actionKey(n)];
/** Who wrote entry n. */
const writer = (n: number, log: PlayedLog = game): string => META[E(n, log).by];
const other = (uid: string) => (uid === A ? B : A);
const node = (over: Partial<StoredParts> = {}) =>
  storedMatch({ a: A, b: B, at: META.at, setup, head: game.head, actions: game.actions, ...over });
const judge = (over: Partial<StoredParts> = {}, limits = TEST_LIMITS): Promise<ReplayModel> =>
  buildReplayModel({ mid: MID, match: node(over), limits });
const withEntry = (n: number, entry: unknown, log: PlayedLog = game) => ({ ...log.actions, [actionKey(n)]: entry });
const fault = (m: ReplayModel) => (m.verdict.kind === 'fault' ? m.verdict.fault : null);
const marker = (over: Partial<MatchHead> = {}): MatchHead =>
  ({ seq: 0, by: B, at: PICK_B.at + 40, toAct: S0.toAct, h: S0.digest, na: 0, nb: 0, ws: PICK_B.at + 40, ...over });

describe('an honest match', () => {
  it('is clean to its head: both reveals check out, and every state is the game\'s own', async () => {
    const m = await judge();
    expect(m.verdict).toEqual({ kind: 'clean', seq: game.head.seq, claim: 'none' });
    expect(m.handshake).toEqual({ a: 'ok', b: 'ok', seed });
    expect(m.start?.digest).toBe(S0.digest);
    expect(m.lastGood).toBe(game.head.seq);
    for (let n = 0; n <= game.head.seq; n++) {
      expect(m.stateAt(n), `state ${n}`).toEqual(game.states[n]);
      expect(m.digestAt(n), `digest ${n}`).toBe(n === 0 ? S0.digest : game.digests[n]);
    }
    for (const n of [-1, game.head.seq + 1, 1.5, Number.NaN]) {
      expect(m.stateAt(n)).toBeNull();
      expect(m.digestAt(n)).toBeNull();
    }
    expect(m.computed).toBeNull();
    expect(m.disputes).toEqual([]);
  });

  it('lists every move with its writer, action, times and both digests', async () => {
    const m = await judge();
    expect(m.moves.map((r) => r.seq)).toEqual(Array.from({ length: game.head.seq }, (_, i) => i + 1));
    for (const row of m.moves) {
      const e = E(row.seq);
      const decoded = decodeAction(e.a);
      expect(decoded.ok).toBe(true);
      expect(row).toMatchObject({ by: writer(row.seq), at: e.at, h: e.h, ours: e.h, status: 'ok' });
      expect(row.action).toEqual(decoded.ok ? decoded.action : null);
      expect(row.dt).toBe(e.at - (row.seq === 1 ? S0.at : E(row.seq - 1).at));
      expect(Array.isArray(row.events)).toBe(true);
    }
    expect(m.moves.some((r) => r.events.length > 0)).toBe(true);
  });

  it('reads a match whose keys the database sorted the same: the states come from the code, not the node', async () => {
    const m = await judge();
    const sorted = await buildReplayModel({ mid: MID, match: sortedKeys(node()), limits: TEST_LIMITS });
    expect(sorted.verdict).toEqual(m.verdict);
    for (let n = 0; n <= m.lastGood; n++) expect(JSON.stringify(sorted.stateAt(n)), `state ${n}`).toBe(JSON.stringify(m.stateAt(n)));
  });

  it('gives the same answer with the pure-JS SHA-256', async () => {
    const m = await buildReplayModel({ mid: MID, match: node(), limits: TEST_LIMITS, digestProvider: null });
    expect(m.verdict).toEqual({ kind: 'clean', seq: game.head.seq, claim: 'none' });
    expect(m.handshake?.seed).toBe(seed);
  });

  it('with only its start marker, or before it, is clean at the start state', async () => {
    for (const head of [marker(), null]) {
      const m = await judge({ head, actions: null });
      expect(m.verdict).toEqual({ kind: 'clean', seq: 0, claim: 'none' });
      expect(m.lastGood).toBe(0);
      expect(m.stateAt(0)).toEqual(S0.state);
      expect(m.moves).toEqual([]);
    }
  });
});

describe('the first failing check, and who wrote it', () => {
  it('a wrong digest: the entry, its writer, the state before it, and what the game computes instead', async () => {
    const m = await judge({ actions: withEntry(6, { ...E(6), h: 'deadbeefdeadbeef' }) });
    expect(fault(m)).toMatchObject({ seq: 6, why: 'digest', what: 'entry', by: writer(6) });
    expect(m.lastGood).toBe(5);
    expect(m.stateAt(5)).toEqual(game.states[5]);
    expect(m.stateAt(6)).toBeNull();
    expect(m.computed?.seq).toBe(6);
    expect(m.computed?.digest).toBe(game.digests[6]);
    expect(m.computed?.state).toEqual(game.states[6]);
    expect(m.moves[5]).toMatchObject({ seq: 6, status: 'fail', h: 'deadbeefdeadbeef', ours: game.digests[6], events: [] });
    expect(m.moves.slice(6).every((r) => r.status === 'after' && r.ours === null)).toBe(true);
    expect(m.moves.slice(0, 5).every((r) => r.status === 'ok')).toBe(true);
  });

  it('a move by the player who is not to act, and an illegal one', async () => {
    const wrong = await judge({ actions: withEntry(1, { ...E(1), by: seatOf(A, other(writer(1))) }) });
    expect(fault(wrong)).toMatchObject({ seq: 1, why: 'toAct', what: 'entry', by: other(writer(1)) });
    expect(wrong.lastGood).toBe(0);
    const illegal = await judge({ actions: withEntry(1, { ...E(1), a: encodeAction({ t: 'playCard', cardId: 'c999' }) }) });
    expect(fault(illegal)).toMatchObject({ seq: 1, why: 'illegal', what: 'entry', by: writer(1) });
    expect(illegal.computed).toBeNull();
  });

  it('entries that do not parse: the writer is named only when it is a player', async () => {
    const e1 = E(1);
    const by1 = writer(1);
    const variants: Array<[string, unknown, string | null]> = [
      ['payload', { ...e1, a: '{"t":"nope"}' }, by1],
      ['non-canonical', { ...e1, a: ` ${e1.a}` }, by1],
      ['no seat', { ...e1, by: 'c' }, null],
      ['a uid in place of the seat', { ...e1, by: by1 }, null],
      ['no at', { ...e1, at: 'soon' }, by1],
      ['bad h', { ...e1, h: 'NOT-A-DIGEST' }, by1],
      ['not an object', 'x', null],
    ];
    for (const [label, entry, by] of variants) {
      const m = await judge({ actions: withEntry(1, entry) });
      expect(fault(m), label).toMatchObject({ seq: 1, why: 'parse', what: 'entry', by });
      expect(m.lastGood, label).toBe(0);
      expect(m.moves[0].status, label).toBe('fail');
    }
  });

  it('a head naming the wrong player to act: the head, written by its last mover', async () => {
    const head = { ...game.head, toAct: other(game.head.toAct) };
    const m = await judge({ head });
    expect(fault(m)).toMatchObject({ seq: game.head.seq, why: 'toAct', what: 'head', by: game.head.by });
    expect(m.lastGood).toBe(game.head.seq);
    expect(m.moves.every((r) => r.status === 'ok')).toBe(true);
  });

  it('a log that stops before its head is incomplete: a move is missing', async () => {
    const partial = { ...game.actions };
    delete partial[actionKey(5)];
    const gap = await judge({ actions: partial });
    expect(gap.verdict).toEqual({ kind: 'incomplete', reason: MODEL_TEXT.gap(4, game.head.seq) });
    expect(gap.lastGood).toBe(4);
    expect(gap.moves.map((r) => r.status)).toEqual([...Array(4).fill('ok'), ...Array(game.head.seq - 5).fill('after')]);
    const ahead = await judge({ head: { ...game.head, seq: game.head.seq + 1 } });
    expect(ahead.verdict).toEqual({ kind: 'incomplete', reason: MODEL_TEXT.gap(game.head.seq, game.head.seq + 1) });
  });
});

describe('a finished game and its claim', () => {
  const judgeEnd = (claim: unknown) =>
    judge({ head: finished.head, actions: finished.actions, result: { claim } as never });

  it('the driver played it to the end', () => {
    expect(finished.claim).not.toBeNull();
    expect(finished.states[finished.head.seq].winner).toBe(finished.claim?.w);
  });

  it('the true claim is checked and passes', async () => {
    const m = await judgeEnd(finished.claim);
    expect(m.verdict).toEqual({ kind: 'clean', seq: finished.head.seq, claim: 'checked' });
  });

  it('a claim naming the wrong winner, reason, digest or seq: the claim, by its claimer', async () => {
    const claim = finished.claim!;
    const wrong = [
      { ...claim, w: other(claim.w) },
      { ...claim, why: 'concede' as const },
      { ...claim, h: '0123456789abcdef' },
    ];
    for (const c of wrong) {
      const m = await judgeEnd(c);
      expect(fault(m), JSON.stringify(c)).toMatchObject({ seq: claim.seq, why: 'claim', what: 'claim', by: claim.by });
      expect(m.lastGood).toBe(claim.seq);
    }
    const early = await judgeEnd({ ...claim, seq: claim.seq! - 1 });
    expect(fault(early)).toMatchObject({ seq: claim.seq! - 1, why: 'claim', what: 'claim', by: claim.by });
  });

  it('a forfeit claim has no move to check: the replay leaves it to the rules', async () => {
    const m = await judge({ result: { claim: { w: A, why: 'noreveal', by: A, at: META.at + 9_000 } } });
    expect(m.verdict).toEqual({ kind: 'clean', seq: game.head.seq, claim: 'forfeit' });
  });
});

describe('the handshake', () => {
  const swapReveal = (uid: string, s: unknown): MatchSetup => ({ ...setup, r: { ...setup.r, [uid]: { s, at: META.at + 400 } } as never });

  it('a reveal that is not the committed secret is the revealer\'s fault, before any move', async () => {
    for (const [uid, seat] of [[A, 'a'], [B, 'b']] as const) {
      const m = await judge({ setup: swapReveal(uid, secretsFor('other').a) });
      expect(fault(m), seat).toEqual({ seq: 0, why: 'reveal', what: 'reveal', by: uid, detail: MODEL_TEXT.reveal(seat) });
      expect(m.handshake?.[seat]).toBe('mismatch');
      expect(m.lastGood).toBe(-1);
      expect(m.stateAt(0)).toBeNull();
      expect(m.moves.every((r) => r.status === 'after')).toBe(true);
    }
    const malformed = await judge({ setup: swapReveal(B, 'xyz') });
    expect(fault(malformed)).toMatchObject({ why: 'reveal', by: B });
  });

  it('a missing reveal, commit or pick leaves nothing to replay', async () => {
    const noReveal = await judge({ setup: { ...setup, r: { [A]: setup.r![A] } } });
    expect(noReveal.verdict).toEqual({ kind: 'incomplete', reason: MODEL_TEXT.noReveal('player b') });
    expect(noReveal.handshake).toEqual({ a: 'ok', b: 'no-reveal', seed: null });
    const noCommit = await judge({ setup: { ...setup, c: { [B]: setup.c![B] } } });
    expect(noCommit.verdict).toEqual({ kind: 'incomplete', reason: MODEL_TEXT.noCommit('player a') });
    const noPick = await judge({ setup: { ...setup, anc: { [A]: setup.anc![A] } } });
    expect(noPick.verdict).toEqual({ kind: 'incomplete', reason: MODEL_TEXT.noPicks });
    expect(noPick.handshake?.seed).toBe(seed);
    expect(noPick.lastGood).toBe(-1);
  });

  it('a start marker that is not the start state is its writer\'s fault', async () => {
    const h = await judge({ head: marker({ h: 'feedfacefeedface' }), actions: null });
    expect(fault(h)).toMatchObject({ seq: 0, why: 'start', what: 'start', by: B });
    expect(h.lastGood).toBe(0);
    const toAct = await judge({ head: marker({ toAct: other(S0.toAct), by: A }), actions: null });
    expect(fault(toAct)).toMatchObject({ seq: 0, why: 'start', what: 'start', by: A });
  });
});

describe('what it refuses to judge', () => {
  it('a match of another protocol version, with a clear sentence', async () => {
    const m = await judge({ v: 1 });
    expect(m.verdict).toEqual({ kind: 'refused', reason: versionRefusal(1) });
    expect(versionRefusal(1)).toBe(`This match was played with protocol version 1. This build replays version ${PROTOCOL_VERSION} only, so it can't judge it.`);
    expect(versionRefusal(undefined)).toBe(`This match names no protocol version. This build replays version ${PROTOCOL_VERSION} only, so it can't judge it.`);
    expect(m.handshake).toBeNull();
    expect(m.lastGood).toBe(-1);
    expect(m.moves).toHaveLength(game.head.seq);
    expect(m.supports(A)).toBe('unclear');
  });

  it('a node that is not a match', async () => {
    const bad: unknown[] = [
      null, 'x', [], {},
      { ...node(), meta: { ...(node().meta as object), b: A } },
      { ...node(), meta: { ...(node().meta as object), mode: 'friendly' } },
      { ...node(), meta: { ...(node().meta as object), at: 'then' } },
    ];
    for (const match of bad) {
      const m = await buildReplayModel({ mid: MID, match, limits: TEST_LIMITS });
      expect(m.verdict, JSON.stringify(match)?.slice(0, 80)).toEqual({ kind: 'refused', reason: MODEL_TEXT.noMeta });
    }
  });

  it('a match played on other timers than this build\'s, instead of blaming its first mover', async () => {
    for (const limits of [LIMITS, E2E_LIMITS]) {
      expect((await judge({}, limits)).verdict).toEqual({ kind: 'refused', reason: MODEL_TEXT.timers });
      expect((await judge({ head: marker(), actions: null }, limits)).verdict).toEqual({ kind: 'refused', reason: MODEL_TEXT.timers });
    }
    // A first digest that is wrong on every build's timers stays its writer's fault.
    const m = await judge({ actions: withEntry(1, { ...E(1), h: 'deadbeefdeadbeef' }) });
    expect(fault(m)).toMatchObject({ seq: 1, why: 'digest', by: writer(1) });
  });
});

describe('the disputes against the replay', () => {
  const at = META.at + 60_000;
  const cheat = () => withEntry(6, { ...E(6), h: 'deadbeefdeadbeef' });

  it('supports the disputer when its opponent wrote what failed, and says whether they agree', async () => {
    const cheater = writer(6);
    const honest = other(cheater);
    const m = await judge({ actions: cheat(), result: { dispute: { [honest]: { seq: 6, why: 'digest', at } } } });
    expect(m.disputes).toEqual([{ uid: honest, seq: 6, why: 'digest', at, supports: 'disputer', agrees: true }]);
    expect(m.supports(honest)).toBe('disputer');
    expect(m.supports(cheater)).toBe('opponent');
    const elsewhere = await judge({ actions: cheat(), result: { dispute: { [honest]: { seq: 9, why: 'illegal', at } } } });
    expect(elsewhere.disputes[0]).toMatchObject({ supports: 'disputer', agrees: false });
  });

  it('supports the opponent when the replay finds nothing, and nobody when it can\'t decide', async () => {
    const both = { [A]: { seq: 3, why: 'digest', at }, [B]: { seq: 4, why: 'toAct', at: at + 1 } } as const;
    const clean = await judge({ result: { dispute: both } });
    expect(clean.disputes.map((d) => [d.uid, d.supports, d.agrees])).toEqual([[A, 'opponent', false], [B, 'opponent', false]]);
    expect(clean.supports('carol3')).toBe('unclear');
    const partial = { ...game.actions };
    delete partial[actionKey(2)];
    const gap = await judge({ actions: partial, result: { dispute: { [A]: both[A] } } });
    expect(gap.disputes[0].supports).toBe('unclear');
    const stranger = await judge({ actions: withEntry(1, { ...E(1), by: 'c' }) });
    expect(stranger.supports(A)).toBe('unclear');
  });
});
