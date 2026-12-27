// Placement games against Willow, the page's half (N20.10, src/net/willowPlacement.ts), against the matchmaker's
// in-memory database (no server): the start is the matchmaker's one update and a note on this device, and back in
// the lobby a game played to its end is counted, once, while what was left, conceded or never begun lets its ticket
// go. The rules of the same writes: test/rules/willow-placement.test.ts; the device's note: placement-record.test.ts.

import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configOf } from '../../src/net/config';
import { utcDay, willowPlacementUpdate, willowTicketUpdate } from '../../src/net/contract';
import type { Matchmaker } from '../../src/net/matchmaking';
import { DEVICE_PLACEMENT_KEY, readPlacement, type PlacementRecord } from '../../src/net/placementRecord';
import { memoryStore } from '../../src/net/store';
import { settlePlacement, startPlacement, watchPlacement, type PlacementContext, type PlacementGame } from '../../src/net/willowPlacement';
import { SERVER_TS } from './fakes';
import { deferred, matchDatabase, permissionDenied, type MatchDatabase } from './matchmaking.fakes';

const CONFIG = JSON.parse(readFileSync(new URL('../../tools/config/config.prod.json', import.meta.url), 'utf8')) as unknown;
const ME = 'u1';
const TICKET_AT = 1_766_000_000_000;
const NOW = Date.UTC(2026, 11, 24, 9, 0);
const rating = (g: number, w = 0, l = 0) => ({ r: 1200, g, w, l, st: 0, bs: 0, best: 1200, dd: utcDay(NOW), dn: 2, at: 1 });

interface Rig {
  db: MatchDatabase;
  ctx: PlacementContext;
  store: ReturnType<typeof memoryStore>;
  /** The record on this device, as JSON says it. */
  record(): PlacementRecord | null;
  note(record: PlacementRecord): void;
}

function rig(): Rig {
  const db = matchDatabase();
  configOf(db.client);
  db.emit('config', CONFIG);
  const store = memoryStore();
  return {
    db,
    ctx: { client: db.client, uid: ME, serverNow: () => NOW },
    store,
    record: () => readPlacement(store),
    note: (record) => store.setItem(DEVICE_PLACEMENT_KEY, JSON.stringify(record)),
  };
}

const played = (how: PlacementRecord['how'], at = TICKET_AT): PlacementRecord =>
  ({ of: ME, at, start: NOW - 600_000, end: how === null ? null : NOW - 1_000, how });
const writes = (r: Rig) => r.db.calls.filter(([what]) => what === 'update' || what === 'remove' || what === 'set');

/** A matchmaker that answers leaveWith() as told; `seen` hears of the call. */
function matchmaker(answer: boolean, seen: () => void = () => {}): Matchmaker & { readonly given: unknown[] } {
  const given: unknown[] = [];
  return {
    given,
    leaveWith: async (extra: unknown) => {
      given.push(extra);
      seen();
      return answer;
    },
  } as unknown as Matchmaker & { readonly given: unknown[] };
}

/** A promise answered later. */
function later<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('startPlacement()', () => {
  it('ends the search with the ticket, reads its time back and notes the game', async () => {
    const r = rig();
    const mm = matchmaker(true);
    r.db.reads.set('rk/wt/u1', { at: TICKET_AT });
    expect(await startPlacement(r.ctx, mm, r.store)).toBe('started');
    expect(mm.given).toEqual([willowTicketUpdate(ME, SERVER_TS)]);
    expect(r.record()).toEqual({ of: ME, at: TICKET_AT, start: null, end: null, how: null });
    expect(writes(r)).toEqual([]); // the matchmaker made the one update
  });

  it('refused, the search goes on and nothing is noted', async () => {
    const r = rig();
    expect(await startPlacement(r.ctx, matchmaker(false), r.store)).toBe('refused');
    expect(r.record()).toBeNull();
    expect(r.db.calls.filter(([what]) => what === 'get')).toEqual([]);
  });

  it('a ticket whose time cannot be read goes again: there is nothing to play', async () => {
    const r = rig();
    r.db.reads.set('rk/wt/u1', new Error('offline'));
    expect(await startPlacement(r.ctx, matchmaker(true), r.store)).toBe('failed');
    expect(r.record()).toBeNull();
    expect(writes(r)).toEqual([['remove', 'rk/wt/u1']]);
  });
});

describe('settlePlacement()', () => {
  it.each([['won'], ['lost']] as const)('counts a game %s: one placement game more, nothing else', async (how) => {
    const r = rig();
    r.note(played(how));
    r.db.reads.set('rk/wt/u1', { at: TICKET_AT });
    r.db.reads.set('ratings/u1', rating(4, 2, 1));
    r.db.reads.set('profiles/u1/n', 'Dalia');
    expect(await settlePlacement(r.ctx, r.store)).toEqual<PlacementGame>({ game: 5, of: 10 });
    expect(writes(r)).toEqual([['update', '', willowPlacementUpdate(ME, rating(4, 2, 1), utcDay(NOW), SERVER_TS, {
      place: 10, board: { season: 'S1', name: 'Dalia' },
    })]]);
    expect(r.record()).toBeNull();
  });

  it('the game that places puts the player on the board at the rating it has', async () => {
    const r = rig();
    r.note(played('won'));
    r.db.reads.set('rk/wt/u1', { at: TICKET_AT });
    r.db.reads.set('ratings/u1', rating(9, 3, 2));
    r.db.reads.set('profiles/u1/n', 'Dalia');
    expect(await settlePlacement(r.ctx, r.store)).toEqual({ game: 10, of: 10 });
    const [[, , update]] = writes(r);
    expect(update).toMatchObject({ 'lb/S1/u1': { r: 1200, n: 'Dalia' }, 'rk/wt/u1': null, 'ratings/u1': { g: 10, w: 3, l: 2 } });
  });

  it.each([['conceded'], ['left']] as const)('a game %s does not count: its ticket goes', async (how) => {
    const r = rig();
    r.note(played(how));
    r.db.reads.set('rk/wt/u1', { at: TICKET_AT });
    expect(await settlePlacement(r.ctx, r.store)).toBeNull();
    expect(writes(r)).toEqual([['remove', 'rk/wt/u1']]);
    expect(r.record()).toBeNull();
  });

  it('a game noted but never begun does not count either', async () => {
    const r = rig();
    r.note({ of: ME, at: TICKET_AT, start: null, end: null, how: null });
    r.db.reads.set('rk/wt/u1', { at: TICKET_AT });
    expect(await settlePlacement(r.ctx, r.store)).toBeNull();
    expect(writes(r)).toEqual([['remove', 'rk/wt/u1']]);
    expect(r.record()).toBeNull();
  });

  it('a game still being played is left alone, in another tab perhaps', async () => {
    const r = rig();
    r.note(played(null));
    r.db.reads.set('rk/wt/u1', { at: TICKET_AT });
    expect(await settlePlacement(r.ctx, r.store)).toBeNull();
    expect(writes(r)).toEqual([]);
    expect(r.record()).toEqual(played(null));
  });

  it.each([
    ['no record', null],
    ['a record of another ticket', played('won', TICKET_AT - 5)],
  ])('a ticket this device knows nothing of goes: %s', async (_, record) => {
    const r = rig();
    if (record) r.note(record);
    r.db.reads.set('rk/wt/u1', { at: TICKET_AT });
    expect(await settlePlacement(r.ctx, r.store)).toBeNull();
    expect(writes(r)).toEqual([['remove', 'rk/wt/u1']]);
    expect(r.record()).toBeNull();
  });

  it('without a ticket a record can never count: it goes, and nothing is written', async () => {
    const r = rig();
    r.note(played('won'));
    expect(await settlePlacement(r.ctx, r.store)).toBeNull();
    expect(writes(r)).toEqual([]);
    expect(r.record()).toBeNull();
  });

  it("another account's record stays for that account", async () => {
    const r = rig();
    const theirs: PlacementRecord = { ...played('won'), of: 'u9' };
    r.note(theirs);
    expect(await settlePlacement(r.ctx, r.store)).toBeNull();
    expect(r.record()).toEqual(theirs);
  });

  it('refused twice, it goes without the board row, and refused three times its ticket goes', async () => {
    const r = rig();
    r.note(played('won'));
    r.db.reads.set('rk/wt/u1', { at: TICKET_AT });
    r.db.reads.set('ratings/u1', rating(9));
    r.db.reads.set('profiles/u1/n', 'Dalia');
    for (let i = 0; i < 3; i++) {
      const no = deferred();
      no.promise.catch(() => {});
      no.reject(permissionDenied());
      r.db.holdNextUpdate(no);
    }
    expect(await settlePlacement(r.ctx, r.store)).toBeNull();
    const sent = writes(r);
    expect(sent.map(([what]) => what)).toEqual(['update', 'update', 'update', 'remove']);
    expect(sent.slice(0, 3).map(([, , update]) => Object.hasOwn(update as object, 'lb/S1/u1'))).toEqual([true, true, false]);
    expect(r.record()).toBeNull();
  });

  it('a player placed meanwhile has nothing left to count: the ticket goes', async () => {
    const r = rig();
    r.note(played('won'));
    r.db.reads.set('rk/wt/u1', { at: TICKET_AT });
    r.db.reads.set('ratings/u1', rating(10, 5, 5));
    expect(await settlePlacement(r.ctx, r.store)).toBeNull();
    expect(writes(r)).toEqual([['remove', 'rk/wt/u1']]);
  });

  it('a read that fails leaves everything for the next lobby', async () => {
    const r = rig();
    r.note(played('won'));
    r.db.reads.set('rk/wt/u1', new Error('offline'));
    await expect(settlePlacement(r.ctx, r.store)).rejects.toThrow('offline');
    expect(writes(r)).toEqual([]);
    expect(r.record()).toEqual(played('won'));
  });

  it('a start waits for the settle of the lobby that opened: its new ticket is never taken for one left over', async () => {
    const r = rig();
    const leftover = later<unknown>();
    r.db.reads.set('rk/wt/u1', leftover.promise);
    const settled = settlePlacement(r.ctx, r.store);
    let removedFirst: boolean | null = null;
    const mm = matchmaker(true, () => { removedFirst = writes(r).some(([what, path]) => what === 'remove' && path === 'rk/wt/u1'); });
    const started = startPlacement(r.ctx, mm, r.store);
    await vi.advanceTimersByTimeAsync(0);
    expect(mm.given).toEqual([]);
    r.db.reads.set('rk/wt/u1', { at: TICKET_AT }); // the one the start makes
    leftover.resolve({ at: TICKET_AT - 60_000 });
    expect(await settled).toBeNull();
    expect(await started).toBe('started');
    expect(removedFirst).toBe(true);
    expect(writes(r)).toEqual([['remove', 'rk/wt/u1']]);
    expect(r.record()).toEqual({ of: ME, at: TICKET_AT, start: null, end: null, how: null });
  });
});

describe('watchPlacement()', () => {
  it('tells the next placement game, and nothing once the player is placed', async () => {
    const r = rig();
    const told: Array<PlacementGame | null> = [];
    const stop = watchPlacement(r.ctx, (next) => told.push(next));
    r.db.emit('ratings/u1', rating(4));
    r.db.emit('ratings/u1', rating(4)); // the same: nothing new
    r.db.emit('ratings/u1', rating(9));
    r.db.emit('ratings/u1', rating(10));
    expect(told).toEqual([null, { game: 5, of: 10 }, { game: 10, of: 10 }, null]);
    stop();
    expect(r.db.listenerCount('ratings/u1')).toBe(0);
  });
});
