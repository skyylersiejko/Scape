// The matchmaker's ranked mode, and blocks in both modes, against in-memory fakes (no server).
// matchmaking.test.ts has what the two modes share, and matchmaking-ranked.emulator.test.ts runs
// the same code against the real rules.

import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Missing } from '../../src/net/account';
import { configOf } from '../../src/net/config';
import { LIMITS, PROTOCOL_VERSION, initRatingUpdate, pairUpdate, rankedPairUpdate, utcDay, willowTicketUpdate } from '../../src/net/contract';
import {
  JOIN_TIMEOUT_MS, MATCHMAKING_ERRORS, QUEUE_QUERY_LIMIT, REFUSED_FOR_MS, createMatchmaker, rankedJoinUpdate, type Matchmaker,
  type MatchmakingState,
} from '../../src/net/matchmaking';
import { NEWER_INITIATES_AFTER_MS, compareEntries, eligibleEntries, planRankedPairing, type QueueCandidate } from '../../src/net/pairing';
import { SERVER_TS } from './fakes';
import {
  deferred,
  fakePresence,
  holdCounter,
  matchContext,
  matchDatabase,
  ownWindowPath,
  permissionDenied,
  type FakePresence,
  type MatchDatabase,
} from './matchmaking.fakes';

const CONFIG = JSON.parse(readFileSync(new URL('../../tools/config/config.prod.json', import.meta.url), 'utf8')) as unknown;
const ME = 'u1';
const ENTRY = 'mm/r/u1';
const ACTIVE = 'active/u1';
const MID = '-NmmMatch00000000001';
/** The match id the fake's first push() gives. */
const FIRST_MID = '-Nmm0000000000000001';
/** The server clock runs ahead of the local one: decisions must use serverNow(). */
const OFFSET = 7_000;

type Gate = Pick<Missing, 'what' | 'text'> | null;
const LOADING: Gate = { what: 'loading', text: 'One moment…' };
const CLOSED: Gate = { what: 'closed', text: 'Ranked is unavailable right now' };
const PENDING: Gate = { what: 'pending', text: 'Your last ranked match is still being settled' };

type Call = unknown[];
const READS = new Set(['onValue', 'off', 'get', 'push']);
const writes = (calls: Call[]): Call[] => calls.filter((call) => !READS.has(call[0] as string));
const rating = (r: number, g = 20) => ({ r, g, w: 0, l: g, st: 0, bs: 0, best: r, dd: 0, dn: 0, at: 1 });
const entry = (at: number, r?: number, extra: Record<string, unknown> = {}) =>
  ({ at, v: PROTOCOL_VERSION, ...(r !== undefined && { r }), ...extra });
/** The ranked join with rating `r`: the entry, and the delete of a placement ticket left open (N20.10). */
const joinWrite = (r: number): Call => ['update', '', rankedJoinUpdate(ME, { at: SERVER_TS, v: PROTOCOL_VERSION, r })];
const isJoin = ([what, , value]: Call): boolean => what === 'update' && typeof value === 'object' && value !== null && ENTRY in value;

interface Rig {
  db: MatchDatabase;
  presence: FakePresence;
  holds: ReturnType<typeof holdCounter>;
  mm: Matchmaker;
  states: MatchmakingState[];
  errors: unknown[];
  now(): number;
  /** Says what ranked still needs, to a matchmaker that asks. */
  say(gate: Gate): void;
  /** How often it asked, and whether it still listens. */
  asked: { times: number; listening: boolean };
}

function rig(gate: Gate = null): Rig {
  const db = matchDatabase();
  const presence = fakePresence(ME, 'Alice');
  const holds = holdCounter();
  const errors: unknown[] = [];
  const asked = { times: 0, listening: false };
  let listener: (gate: Gate) => void = () => {};
  const now = () => Date.now() + OFFSET;
  configOf(db.client);
  db.emit('config', CONFIG);
  const mm = createMatchmaker(matchContext(db, presence, now), {
    limits: LIMITS,
    retainOnline: holds.retain,
    onError: (error) => errors.push(error),
    watchRanked(next) {
      asked.times += 1;
      asked.listening = true;
      listener = next;
      next(gate);
      return () => { asked.listening = false; };
    },
  });
  const states: MatchmakingState[] = [];
  mm.subscribe((state) => states.push(state));
  const say = (next: Gate) => {
    gate = next;
    if (asked.listening) listener(next);
  };
  return { db, presence, holds, mm, states, errors, now, say, asked };
}

const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
/** Pairing updates: every update but a casual join (the entry with its stamp rate/u1/q). */
/** Our pairing updates: no join, casual (with its stamp) or ranked (the whole entry). */
const updates = (r: Rig) => r.db.calls.filter((call) => call[0] === 'update' && !Object.hasOwn(call[2] as object, 'rate/u1/q') && !isJoin(call));
/** Whom our pairing updates named, in order. */
const tried = (r: Rig): unknown[] => updates(r).flatMap(([, , update]) =>
  Object.entries(update as Record<string, { b?: string }>).filter(([path]) => path.endsWith('/meta')).map(([, meta]) => meta.b));

function rejected(error: unknown) {
  const d = deferred();
  d.promise.catch(() => {});
  d.reject(error);
  return d;
}
const refuse = (r: Rig, times = 1) => {
  for (let i = 0; i < times; i++) r.db.holdNextUpdate(rejected(permissionDenied()));
};

/** A search with this rating, its entry written at server time `at`. */
async function searching(r: Rig, at = r.now(), mine = 1200, mode: 'casual' | 'ranked' = 'ranked'): Promise<void> {
  r.db.reads.set('ratings/u1', rating(mine));
  const joined = r.mm.join(mode);
  await tick();
  r.db.emit(ACTIVE, null);
  r.db.emit(mode === 'ranked' ? ENTRY : 'mm/q/u1', entry(at, mode === 'ranked' ? mine : undefined));
  await joined;
}

/** Everybody in the queue (uid to join time, and rating in ranked), all of them online. */
function queue(r: Rig, entries: Record<string, ReturnType<typeof entry>>, root: 'mm/q' | 'mm/r' = 'mm/r'): void {
  for (const [uid, { r: rated }] of Object.entries(entries)) {
    if (rated !== undefined && !r.db.reads.has(`ratings/${uid}`)) r.db.reads.set(`ratings/${uid}`, rating(rated));
  }
  r.db.online(...Object.keys(entries));
  r.db.emit(root, entries);
}

/** A ranked meta of these two, with the stakes of CONTRACT.md's worked example. */
const meta = (a: string, b: string, changes: Record<string, unknown> = {}) =>
  ({ a, b, mode: 'ranked', v: PROTOCOL_VERSION, at: 5, ra: 1250, rb: 1180, ga: 14, gb: 30, qa: 'r19', qb: 'r13', sa: 13, sb: 19, pl: false, ...changes });

function expectGone(r: Rig): void {
  for (const path of [ACTIVE, ENTRY, 'mm/r', 'mm/q', 'mm/q/u1', 'blocks/u1', 'presence/u2/on']) expect([path, r.db.listenerCount(path)]).toEqual([path, 0]);
  expect(r.presence.connectionListeners()).toBe(0);
  expect(r.asked.listening).toBe(false);
  expect(r.holds.count()).toBe(0);
}

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 11, 17, 12, 0) });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ── Who pairs with whom ───────────────────────────────────────────────────────

describe('planRankedPairing', () => {
  const GAP = 400;
  /** Players in queue order, a second apart. */
  const line = (...ratings: Array<number | undefined>): QueueCandidate[] =>
    ratings.map((r, i) => ({ uid: 'abcdefgh'[i], at: 1_000 * (i + 1), ...(r !== undefined && { r }) }));
  /** Everybody's partner, each as they see it themselves, long after joining. */
  const partners = (entries: QueueCandidate[]) => entries.map(({ uid }) => {
    const plan = planRankedPairing(entries, uid, 1_000_000, GAP);
    return plan.kind === 'initiate' ? plan.partner.uid : plan.kind === 'alone' ? '-' : plan.kind;
  }).join('');

  it.each<[string, Array<number | undefined>, string]>([
    ['two who fit', [1200, 1300], 'ba'],
    ['the gap is the last difference that fits', [1200, 1600], 'ba'],
    ['one point more does not', [1200, 1601], '--'],
    ['neighbours who do not fit go past each other', [1200, 1700, 1250, 1650], 'cdab'],
    ['the oldest gets the oldest who fits, not the nearest', [1200, 1500, 1200, 1300], 'badc'],
    ['an entry is taken once', [1200, 1250, 1300], 'ba-'],
    ['the one in the middle waits when the others fit each other', [1200, 1900, 1300], 'c-a'],
    ['an entry without a rating fits nobody', [1200, undefined, 1250], 'c-a'],
    ['nobody else', [1200], '-'],
  ])('%s', (_, ratings, expected) => {
    expect(partners(line(...ratings))).toBe(expected);
  });

  it('the older of a pair initiates at once, the newer after it has waited', () => {
    const [a, b] = line(1200, 1300);
    expect(planRankedPairing([a, b], 'a', 2_000, GAP)).toEqual({ kind: 'initiate', partner: b });
    expect(planRankedPairing([a, b], 'b', 2_000, GAP)).toEqual({ kind: 'wait', partner: a, until: 2_000 + NEWER_INITIATES_AFTER_MS });
    expect(planRankedPairing([a, b], 'b', 7_000, GAP)).toEqual({ kind: 'initiate', partner: a });
    expect(planRankedPairing([a], 'b', 7_000, GAP)).toEqual({ kind: 'absent' });
  });

  it('with the same view every two agree, and nobody is left over who fits another', () => {
    let seed = 7;
    const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    for (let round = 0; round < 200; round++) {
      const entries = Array.from({ length: 2 + next(12) }, (_, i) => ({ uid: `p${i}`, at: next(20), r: 800 + next(1400) })).sort(compareEntries);
      const partner = new Map(entries.map(({ uid }) => {
        const plan = planRankedPairing(entries, uid, 1_000_000, GAP);
        return [uid, plan.kind === 'initiate' ? plan.partner.uid : null] as const;
      }));
      for (const [uid, other] of partner) if (other !== null) expect(partner.get(other)).toBe(uid);
      const left = entries.filter(({ uid }) => partner.get(uid) === null);
      for (const x of left) for (const y of left) if (x !== y) expect(Math.abs(x.r - y.r)).toBeGreaterThan(GAP);
    }
  });

  it('eligibleEntries passes the rating on', () => {
    expect(eligibleEntries({ u1: entry(1, 1200), u2: entry(2, 1300, { claim: { by: 'x', m: MID } }), u3: entry(3) }))
      .toEqual([{ uid: 'u1', at: 1, r: 1200 }, { uid: 'u3', at: 3 }]);
  });
});

// ── Joining ───────────────────────────────────────────────────────────────────

describe("join('ranked')", () => {
  it('waits until nothing is missing, then queues with the rating the player has', async () => {
    const r = rig(LOADING);
    r.db.reads.set('ratings/u1', rating(1312));
    const joined = r.mm.join('ranked');
    await tick();
    expect(r.mm.state()).toEqual({ phase: 'joining', mode: 'ranked' });
    expect(writes(r.db.calls)).toEqual([]);

    r.say(null);
    await joined;
    expect(writes(r.db.calls)).toEqual([
      ['onDisconnect.remove', ENTRY],
      joinWrite(1312),
    ]);
    expect(r.mm.state()).toEqual({ phase: 'searching', mode: 'ranked', since: r.now(), willow: false });
    expect(r.presence.statuses).toEqual(['queue']);
    expect(r.errors).toEqual([]);
  });

  it('writes the first rating when the player has none', async () => {
    const r = rig();
    await r.mm.join('ranked');
    expect(writes(r.db.calls)).toEqual([
      ['onDisconnect.remove', ENTRY],
      ['update', '', initRatingUpdate(ME, 1200, SERVER_TS)],
      joinWrite(1200),
    ]);
  });

  it('another tab may have written the first rating a moment before', async () => {
    const r = rig();
    const first = deferred();
    r.db.holdNextUpdate(first);
    const joined = r.mm.join('ranked');
    await tick();
    r.db.reads.set('ratings/u1', rating(1200, 0));
    first.reject(permissionDenied());
    await joined;
    expect(writes(r.db.calls).at(-1)).toEqual(joinWrite(1200));
    expect(r.errors).toEqual([]);
  });

  it('ends with the sentence about what is missing, and has written nothing', async () => {
    for (const missing of [CLOSED, PENDING] as const) {
      const r = rig(missing);
      await expect(r.mm.join('ranked')).rejects.toThrow(missing!.text);
      expect(r.mm.state()).toEqual({ phase: 'error', mode: 'ranked', message: missing!.text });
      await tick();
      expect(writes(r.db.calls)).toEqual([]);
      expectGone(r);
    }
  });

  it('gives up after a while when nobody says whether something is missing', async () => {
    const r = rig(LOADING);
    const joined = r.mm.join('ranked');
    const failure = expect(joined).rejects.toThrow(MATCHMAKING_ERRORS.timeout);
    await tick(JOIN_TIMEOUT_MS);
    await failure;
    expect(r.mm.state()).toEqual({ phase: 'error', mode: 'ranked', message: MATCHMAKING_ERRORS.timeout });
    expect(writes(r.db.calls)).toEqual([]);
    expectGone(r);
  });

  it('a join that the rules refuse says so, and can be tried again', async () => {
    const r = rig();
    r.db.reads.set('ratings/u1', rating(1200));
    r.db.holdNextUpdate(rejected(permissionDenied()));
    await expect(r.mm.join('ranked')).rejects.toThrow(MATCHMAKING_ERRORS.join);
    expectGone(r);
    await r.mm.join('ranked');
    expect(r.mm.state()).toMatchObject({ phase: 'searching', mode: 'ranked' });
  });

  it('one search at a time, whichever mode, and a casual one never asks about ranked', async () => {
    const r = rig(CLOSED);
    await searching(r, r.now(), 1200, 'casual');
    await r.mm.join('ranked');
    expect(r.mm.state()).toEqual({ phase: 'searching', since: r.now(), willow: false });
    expect(r.asked.times).toBe(0);
    expect(r.db.calls.filter(([, path]) => String(path).startsWith('mm/r') || String(path).startsWith('ratings'))).toEqual([]);
    await r.mm.cancel();

    r.say(null);
    await searching(r);
    await r.mm.join('casual');
    expect(r.mm.state()).toMatchObject({ phase: 'searching', mode: 'ranked' });
  });
});

// ── Pairing ───────────────────────────────────────────────────────────────────

describe('a ranked pairing', () => {
  it('freezes what it has just read, in one update, and says what is at stake', async () => {
    const r = rig();
    const t = r.now();
    const day = utcDay(t);
    await searching(r, t, 1250);
    r.db.reads.set('ratings/u1', rating(1250, 14));
    r.db.reads.set('ratings/u2', rating(1180, 30));
    r.db.reads.set('rk/pp/u1/u2', { d: day, n: 2, m: MID });
    r.db.reads.set(`matches/${FIRST_MID}/meta`, meta(ME, 'u2'));
    r.db.reads.set('presence/u2/n', 'Bob');
    const before = r.db.calls.length;
    queue(r, { u1: entry(t, 1250), u2: entry(t + 10, 1180) });
    await tick();

    expect(r.db.calls.slice(before).filter(([what]) => what === 'get').slice(0, 4).map(([, path]) => path))
      .toEqual(['ratings/u1', 'ratings/u2', 'rk/pp/u1/u2', 'rk/pp/u2/u1']);
    expect(updates(r)).toEqual([['update', '', rankedPairUpdate({
      mid: FIRST_MID, a: ME, b: 'u2',
      ratings: { a: { r: 1250, g: 14 }, b: { r: 1180, g: 30 } },
      stakes: { qa: 'r19', qb: 'r13', sa: 13, sb: 19 },
      place: 10, day,
      pairings: { a: { d: day, n: 2, m: MID }, b: null },
    }, SERVER_TS)]]);
    expect(r.mm.state()).toEqual({
      phase: 'paired', mid: FIRST_MID, opponent: { uid: 'u2', name: 'Bob' }, ranked: { win: 13, lose: 19, placement: false },
    });
    expect(writes(r.db.calls).slice(-2)).toEqual([['remove', ENTRY], ['onDisconnect.cancel', ENTRY]]);
    r.mm.reset();
    expectGone(r);
    expect(r.errors).toEqual([]);
  });

  it.each([
    ['b wins sb and loses sa', meta('u2', ME), { win: 19, lose: 13, placement: false }],
    ['in placement nothing moves', meta(ME, 'u2', { pl: true }), { win: 13, lose: 19, placement: true }],
    ['just above the floor a loss costs what is left above it', meta(ME, 'u2', { ra: 110 }), { win: 13, lose: 10, placement: false }],
    ['at the floor a loss costs nothing', meta('u2', ME, { rb: 100 }), { win: 19, lose: 0, placement: false }],
    ['a casual match has no stakes', { a: 'u2', b: ME, mode: 'casual', v: PROTOCOL_VERSION, at: 5 }, undefined],
  ])('paired by somebody else: %s', async (_, found, ranked) => {
    for (const mode of ['ranked', 'casual'] as const) { // what counts is the match, not what was searched for
      const r = rig();
      await searching(r, r.now(), 1200, mode);
      r.db.reads.set(`matches/${MID}/meta`, found);
      r.db.emit(ACTIVE, MID);
      await tick();
      const state = r.mm.state();
      expect(state).toMatchObject({ phase: 'paired', mid: MID });
      expect(state.phase === 'paired' && state.ranked).toEqual(ranked);
    }
  });

  it('a player too far away is never tried', async () => {
    const r = rig();
    const t = r.now();
    await searching(r, t, 1200);
    queue(r, { u1: entry(t, 1200), u2: entry(t + 10, 1601) });
    await tick(30_000);
    expect(tried(r)).toEqual([]);
    queue(r, { u1: entry(t, 1200), u2: entry(t + 10, 1601), u3: entry(t + 20, 800) });
    await tick();
    expect(tried(r)).toEqual(['u3']);
  });

  it('a refused partner is left alone for 60 s, and the next one is tried', async () => {
    const r = rig();
    const t = r.now();
    await searching(r, t);
    refuse(r, 2);
    queue(r, { u1: entry(t, 1200), u2: entry(t + 10, 1200), u3: entry(t + 20, 1200) });
    await tick();
    expect(tried(r)).toEqual(['u2']);
    await tick(250); // the backoff
    expect(tried(r)).toEqual(['u2', 'u3']);

    r.db.holdNextUpdate(deferred());
    await tick(REFUSED_FOR_MS - 260);
    expect(tried(r)).toEqual(['u2', 'u3']);
    await tick(20);
    expect(tried(r)).toEqual(['u2', 'u3', 'u2']);
    expect(r.errors).toEqual([]); // nothing of this is an error
  });

  it('the refusal counts for the next search too', async () => {
    const r = rig();
    const t = r.now();
    await searching(r, t);
    refuse(r);
    queue(r, { u1: entry(t, 1200), u2: entry(t + 10, 1200) });
    await tick(1_000);
    await r.mm.cancel();
    await searching(r, r.now());
    queue(r, { u1: entry(r.now(), 1200), u2: entry(t + 10, 1200) });
    await tick(30_000);
    expect(tried(r)).toEqual(['u2']);
  });

  it.each([
    ['somebody else has claimed them', { u2: entry(10, 1200, { claim: { by: 'u3', m: MID } }) }],
    ['they have left', {}],
  ])('a refusal that the queue explains leaves nobody out: %s', async (_, now) => {
    const r = rig();
    const t = r.now();
    await searching(r, t);
    const attempt = deferred();
    r.db.holdNextUpdate(attempt);
    queue(r, { u1: entry(t, 1200), u2: entry(t + 10, 1200) });
    await tick();
    r.db.emit('mm/r', { u1: entry(t, 1200), ...now });
    attempt.reject(permissionDenied());
    await tick(1_000);
    expect(tried(r)).toEqual(['u2']);
    queue(r, { u1: entry(t, 1200), u2: entry(t + 900, 1200) }); // back in the queue
    await tick();
    expect(tried(r)).toEqual(['u2', 'u2']);
  });

  it('a failure that is no refusal leaves nobody out either', async () => {
    const r = rig();
    const t = r.now();
    await searching(r, t);
    r.db.holdNextUpdate(rejected(new Error('disconnected')));
    queue(r, { u1: entry(t, 1200), u2: entry(t + 10, 1200) });
    await tick(250);
    expect(tried(r)).toEqual(['u2', 'u2']);
    expect(r.errors).toHaveLength(1);
  });

  it.each<[string, (r: Rig, t: number) => void]>([
    ['the partner is claimed', (r, t) => r.db.emit('mm/r', { u1: entry(t, 1200), u2: entry(t + 10, 1200, { claim: { by: 'u3', m: MID } }) })],
    ['the partner goes offline', (r) => r.db.online('u1')],
    ['the player blocks them', (r) => r.db.emit('blocks/u1', { u2: { at: 1 } })],
    ['the search is cancelled', (r) => void r.mm.cancel()],
    ['somebody else pairs the player', (r) => {
      r.db.reads.set(`matches/${MID}/meta`, meta('u3', ME));
      r.db.emit(ACTIVE, MID);
    }],
    ['ranked is closed', (r) => r.say(CLOSED)],
    ['the connection is gone', (r) => r.presence.setConnected(false)],
  ])('is not sent any more when, during the reads, %s', async (_, happens) => {
    const r = rig();
    const t = r.now();
    await searching(r, t);
    let answer!: (row: unknown) => void;
    r.db.reads.set('ratings/u2', new Promise((resolve) => { answer = resolve; }));
    queue(r, { u1: entry(t, 1200), u2: entry(t + 10, 1200) });
    await tick();
    happens(r, t);
    answer(rating(1200));
    await tick(1_000);
    expect(updates(r)).toEqual([]);
  });

  it('reads that nobody answers are asked again', async () => {
    const r = rig();
    const t = r.now();
    await searching(r, t);
    r.db.reads.set('ratings/u2', new Promise(() => {}));
    queue(r, { u1: entry(t, 1200), u2: entry(t + 10, 1200) });
    await tick(4_000);
    r.db.reads.set('ratings/u2', rating(1200));
    expect(tried(r)).toEqual([]);
    await tick(1_300);
    expect(tried(r)).toEqual(['u2']);
  });

  it('a player without a ratings row holds nobody up', async () => {
    const r = rig();
    const t = r.now();
    await searching(r, t);
    r.db.reads.set('ratings/u2', null);
    queue(r, { u1: entry(t, 1200), u2: entry(t + 10, 1200), u3: entry(t + 20, 1200) });
    await tick();
    expect(tried(r)).toEqual(['u3']);
  });
});

// ── Blocks, in both modes ─────────────────────────────────────────────────────

describe.each([['casual', 'mm/q'], ['ranked', 'mm/r']] as const)('blocks in %s', (mode, root) => {
  const at = (ms: number) => entry(ms, mode === 'ranked' ? 1200 : undefined);

  it('a player I have blocked is never tried, until I take the block back', async () => {
    const r = rig();
    const t = r.now();
    await searching(r, t, 1200, mode);
    r.db.emit('blocks/u1', { u2: { at: 1 } });
    queue(r, { u1: at(t), u2: at(t + 10) }, root);
    await tick(30_000);
    expect(tried(r)).toEqual([]);
    r.db.emit('blocks/u1', null);
    await tick();
    expect(tried(r)).toEqual(['u2']);
  });

  it('the others are still paired, whoever is older', async () => {
    const r = rig();
    const t = r.now();
    await searching(r, t, 1200, mode);
    r.db.emit('blocks/u1', { u2: { at: 1 } });
    queue(r, { u2: at(t - 10), u1: at(t), u3: at(t + 10) }, root);
    await tick();
    expect(tried(r)).toEqual(['u3']);
  });
});

describe('a casual refusal', () => {
  it('puts the others first, and the refused player again when there is nobody else', async () => {
    const r = rig();
    const t = r.now();
    await searching(r, t, 1200, 'casual');
    refuse(r, 2);
    queue(r, { u1: entry(t), u2: entry(t + 10), u3: entry(t + 20) }, 'mm/q');
    expect(tried(r)).toEqual(['u2']);
    await tick(250);
    expect(tried(r)).toEqual(['u2', 'u3']);
    expect(updates(r)[1]).toEqual(['update', '', pairUpdate(r.db.pushed[1], ME, 'u3', SERVER_TS)]);
    await tick(500);
    expect(tried(r)).toEqual(['u2', 'u3', 'u2']);
  });
});

// ── While it runs, and how it ends ────────────────────────────────────────────

describe('a ranked search', () => {
  it('ends when something goes missing, also while the player is with Willow', async () => {
    const r = rig();
    await searching(r);
    r.mm.setWillow(true);
    expect(r.mm.state()).toEqual({ phase: 'searching', mode: 'ranked', since: r.now(), willow: true });
    const before = r.db.calls.length;
    r.say(CLOSED);
    expect(r.mm.state()).toEqual({ phase: 'error', mode: 'ranked', message: CLOSED!.text });
    await tick();
    expect(writes(r.db.calls.slice(before))).toEqual([['remove', ENTRY], ['onDisconnect.cancel', ENTRY]]);
    expect(r.presence.statuses.at(-1)).toBe('lobby');
    expectGone(r);
  });

  it('goes on while the answer is being loaded again, and when its own match shows up as the pending one', async () => {
    const r = rig();
    await searching(r);
    r.say(LOADING);
    r.say(PENDING);
    r.say(null);
    expect(r.mm.state()).toMatchObject({ phase: 'searching', mode: 'ranked' });
    expect(writes(r.db.calls).filter(isJoin)).toHaveLength(1);
  });

  it('a pairing that was accepted just before something went missing still counts', async () => {
    const r = rig();
    const t = r.now();
    await searching(r, t);
    const attempt = deferred();
    r.db.holdNextUpdate(attempt);
    queue(r, { u1: entry(t, 1200), u2: entry(t + 10, 1200) });
    await tick();
    r.say(CLOSED);
    expect(r.mm.state().phase).toBe('error');
    r.db.reads.set(`matches/${FIRST_MID}/meta`, meta(ME, 'u2'));
    attempt.resolve();
    await tick();
    expect(r.mm.state()).toMatchObject({ phase: 'paired', mid: FIRST_MID, ranked: { win: 13, lose: 19 } });
  });

  it('cancel() takes the entry and its onDisconnect back, and waits for the server', async () => {
    const r = rig();
    await searching(r);
    const removed = deferred();
    r.db.holdNextRemove(removed);
    const before = r.db.calls.length;
    let done = false;
    void r.mm.cancel().then(() => { done = true; });
    expect(r.mm.state()).toEqual({ phase: 'idle' });
    expect(writes(r.db.calls.slice(before))).toEqual([['remove', ENTRY], ['onDisconnect.cancel', ENTRY]]);
    await tick();
    expect(done).toBe(false);
    removed.resolve();
    await tick();
    expect(done).toBe(true);
    expect(r.presence.statuses).toEqual(['queue', 'lobby']);
    expectGone(r);
  });

  it('cancel() before anything was written writes nothing', async () => {
    const r = rig(LOADING);
    void r.mm.join('ranked');
    await tick();
    await r.mm.cancel();
    expect(writes(r.db.calls)).toEqual([]);
    expectGone(r);
    r.say(null);
    await tick();
    expect(writes(r.db.calls)).toEqual([]);
  });

  it('an entry that is gone is written again with the rating the player has by then', async () => {
    const r = rig();
    await searching(r);
    r.db.reads.set('ratings/u1', rating(1231, 21));
    const before = r.db.calls.length;
    r.db.emit(ENTRY, null);
    await tick();
    expect(writes(r.db.calls.slice(before))).toEqual([
      ['onDisconnect.remove', ENTRY],
      joinWrite(1231),
    ]);
  });

  it('a claim that names no match is taken off the ranked entry', async () => {
    const r = rig();
    await searching(r);
    const before = r.db.calls.length;
    r.db.emit(ENTRY, entry(r.now(), 1200, { claim: { by: 'u2', m: MID } }));
    await tick(1_100);
    expect(writes(r.db.calls.slice(before)).map(([what, path]) => [what, path])).toEqual([
      ['remove', ENTRY], ['onDisconnect.remove', ENTRY], ['update', ''],
    ]);
  });

  it('cleans up and looks past a full query in its own queue', async () => {
    const r = rig();
    const t = r.now();
    await searching(r, t);
    const others = Array.from({ length: QUEUE_QUERY_LIMIT }, (_, i) => [`old${i}`, entry(t - 1_000, 1200)] as const);
    queue(r, { ...Object.fromEntries(others), gone: entry(t - LIMITS.queueMaxAgeMs, 1200) });
    expect(r.db.calls.filter(([what]) => what === 'remove')).toEqual([['remove', 'mm/r/gone']]);
    expect(r.db.listenerCount(ownWindowPath(t, ME, 'mm/r'))).toBe(1);
    expect(r.db.queries.filter(({ path }) => path === 'mm/r')).toHaveLength(1);
  });
});

// ── Into a placement game against Willow (N20.10) ─────────────────────────────

describe('leaveWith()', () => {
  const TICKET = willowTicketUpdate(ME, SERVER_TS);
  /** An update that makes a ticket (a ranked join deletes one). */
  const isTicket = ([what, , value]: Call): boolean =>
    what === 'update' && typeof value === 'object' && value !== null && (value as Record<string, unknown>)['rk/wt/u1'] != null;

  it('ends the search in one update with the ticket, and writes the entry no more', async () => {
    const r = rig();
    await searching(r);
    const held = deferred();
    r.db.holdNextUpdate(held);
    const before = r.db.calls.length;
    const left = r.mm.leaveWith(TICKET);
    await tick();
    expect(writes(r.db.calls.slice(before))).toEqual([['update', '', { 'mm/r/u1': null, 'rk/wt/u1': { at: SERVER_TS } }]]);
    r.db.emit(ENTRY, null); // the SDK's own copy of the update
    await tick(5_000);
    expect(writes(r.db.calls.slice(before))).toHaveLength(1);
    expect(r.mm.state()).toMatchObject({ phase: 'searching', mode: 'ranked' });
    held.resolve();
    expect(await left).toBe(true);
    expect(r.mm.state()).toEqual({ phase: 'idle' });
    expect(writes(r.db.calls.slice(before + 1))).toEqual([['onDisconnect.cancel', ENTRY]]);
    expect(r.presence.statuses).toEqual(['queue', 'lobby']);
    expectGone(r);
    expect(r.errors).toEqual([]);
  });

  it('makes no pairing attempt of its own while it is in flight', async () => {
    const r = rig();
    const t = r.now();
    await searching(r, t);
    const held = deferred();
    r.db.holdNextUpdate(held);
    const left = r.mm.leaveWith(TICKET);
    queue(r, { u1: entry(t, 1200), u2: entry(t + 10, 1200) });
    await tick(1_000);
    expect(r.db.calls.filter(([what, path]) => what === 'get' && path === 'ratings/u2')).toEqual([]);
    held.resolve();
    expect(await left).toBe(true);
    expect(tried(r)).toEqual([]);
  });

  it('refused, the search goes on as it was, and pairs as ever', async () => {
    const r = rig();
    const t = r.now();
    await searching(r, t);
    refuse(r);
    const before = r.db.calls.length;
    expect(await r.mm.leaveWith(TICKET)).toBe(false);
    expect(r.mm.state()).toMatchObject({ phase: 'searching', mode: 'ranked' });
    expect(r.db.calls.slice(before).filter(([what, path]) => what === 'get' && path === ACTIVE)).toHaveLength(1); // nobody paired first
    r.db.reads.set(`matches/${FIRST_MID}/meta`, meta(ME, 'u2'));
    queue(r, { u1: entry(t, 1200), u2: entry(t + 10, 1200) });
    await tick();
    expect(tried(r)).toEqual(['u2']);
    expect(r.mm.state()).toMatchObject({ phase: 'paired', mid: FIRST_MID });
    expect(r.errors).toEqual([]);
  });

  it('a pairing by somebody else that came first wins', async () => {
    const r = rig();
    await searching(r);
    const held = deferred();
    r.db.holdNextUpdate(held);
    const left = r.mm.leaveWith(TICKET);
    await tick();
    r.db.reads.set(`matches/${MID}/meta`, meta('u2', ME));
    r.db.emit(ACTIVE, MID); // their pairing came first: ours is refused
    held.reject(permissionDenied());
    expect(await left).toBe(false);
    await tick();
    expect(r.mm.state()).toMatchObject({ phase: 'paired', mid: MID });
  });

  it('our own attempt in flight is answered first, and a match it made wins', async () => {
    const r = rig();
    const t = r.now();
    await searching(r, t);
    r.db.reads.set(`matches/${FIRST_MID}/meta`, meta(ME, 'u2'));
    const attempt = deferred();
    r.db.holdNextUpdate(attempt);
    queue(r, { u1: entry(t, 1200), u2: entry(t + 10, 1200) });
    await tick();
    expect(tried(r)).toEqual(['u2']);
    const left = r.mm.leaveWith(TICKET);
    attempt.resolve();
    expect(await left).toBe(false);
    await tick();
    expect(r.mm.state()).toMatchObject({ phase: 'paired', mid: FIRST_MID });
    expect(r.db.calls.filter(isTicket)).toEqual([]);
  });

  it('a cancel() meanwhile ends the search, also when the update is refused', async () => {
    const r = rig();
    await searching(r);
    const held = deferred();
    r.db.holdNextUpdate(held);
    const left = r.mm.leaveWith(TICKET);
    await tick();
    let cancelled = false;
    void r.mm.cancel().then(() => { cancelled = true; });
    expect(r.mm.state()).toMatchObject({ phase: 'searching' });
    held.reject(permissionDenied());
    expect(await left).toBe(false);
    await tick();
    expect(cancelled).toBe(true);
    expect(r.mm.state()).toEqual({ phase: 'idle' });
    expect(writes(r.db.calls).slice(-2)).toEqual([['remove', ENTRY], ['onDisconnect.cancel', ENTRY]]);
    expectGone(r);
  });

  it('what ranked lacked meanwhile ends a search that the update could not end', async () => {
    const r = rig();
    await searching(r);
    const held = deferred();
    r.db.holdNextUpdate(held);
    const left = r.mm.leaveWith(TICKET);
    await tick();
    r.say(CLOSED);
    expect(r.mm.state()).toMatchObject({ phase: 'searching' });
    held.reject(permissionDenied());
    expect(await left).toBe(false);
    await tick();
    expect(r.mm.state()).toEqual({ phase: 'error', mode: 'ranked', message: CLOSED!.text });
  });

  it('does nothing unless searching', async () => {
    const r = rig(LOADING);
    expect(await r.mm.leaveWith(TICKET)).toBe(false);
    void r.mm.join('ranked');
    await tick();
    expect(r.mm.state()).toEqual({ phase: 'joining', mode: 'ranked' });
    expect(await r.mm.leaveWith(TICKET)).toBe(false);
    expect(r.db.calls.filter(isTicket)).toEqual([]);
  });
});
