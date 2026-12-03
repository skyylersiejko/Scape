import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createInitialGameState, makeId, makeInstance, selectAncient, takeIds, takeInt, takeShuffle,
} from '../../src/game/engine';
import { nextU32, seedFrom128, shuffleWith } from '../../src/game/rng';
import { digest } from '../../src/game/digest';
import { buildStandardDeck } from '../../src/game/constants';
import type { CardInstance, GameConfig, GameState } from '../../src/types';
import { NOW, SEED, deepFreeze, seeded } from './helpers';
import { runScript } from './script';

afterEach(() => {
  vi.restoreAllMocks();
});

function allCards(s: GameState): CardInstance[] {
  return [s.p1State, s.p2State].flatMap(ps => [
    ...ps.hand, ...ps.deck, ...ps.battlefield, ...ps.limbo, ...ps.yard, ...ps.exile, ...ps.ritualZone,
    ...(ps.ancient ? [ps.ancient] : []),
  ]);
}

/** 32 hex characters from a small counter, for many distinct seeds. */
const seedFor = (k: number) => (k * 2654435761 >>> 0).toString(16).padStart(8, '0').repeat(4);

describe('determinism', () => {
  it('the same seed and the same calls give the same digest at every step, run twice', () => {
    const one = runScript(seeded()).map(s => digest(s.state));
    const two = runScript(seeded()).map(s => digest(s.state));
    expect(one.length).toBeGreaterThan(30);
    expect(two).toEqual(one);
    expect(new Set(one).size).toBeGreaterThan(30);
  });

  it('a different seed gives a different game; a different start time only moves startedAt', () => {
    const base = runScript(seeded());
    const otherSeed = seeded('5eed5eed5eed5eed5eed5eed5eed5eee')();
    expect(digest(otherSeed)).not.toBe(digest(base[0].state));
    const later = runScript(seeded(SEED, NOW + 1));
    expect(later.map(s => digest(s.state))).not.toEqual(base.map(s => digest(s.state)));
    expect(later.map(s => digest(s.state, { timeless: true }))).toEqual(base.map(s => digest(s.state, { timeless: true })));
  });

  it('never reads Math.random, crypto or the clock once seeded, and keeps ids unique (25 seeds)', () => {
    vi.spyOn(Math, 'random').mockImplementation(() => { throw new Error('Math.random'); });
    vi.spyOn(globalThis.crypto, 'randomUUID').mockImplementation(() => { throw new Error('randomUUID'); });
    vi.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation(() => { throw new Error('getRandomValues'); });
    vi.spyOn(Date, 'now').mockImplementation(() => { throw new Error('Date.now'); });
    for (let k = 1; k <= 25; k++) {
      const steps = runScript(seeded(seedFor(k)));
      for (const { label, state } of steps) {
        const ids = [...allCards(state).map(c => c.id), ...state.stack.map(e => e.id)];
        expect(new Set(ids).size, `${k} ${label}: duplicate id`).toBe(ids.length);
        for (const id of ids) {
          expect(id, label).toMatch(/^c\d+$/);
          expect(Number(id.slice(1)), `${k} ${label}`).toBeLessThan(state.nextId!);
        }
      }
    }
  });

  it('does not mutate any state along the way (every state frozen before the next call)', () => {
    const frozen = runScript(seeded(), undefined, s => deepFreeze(s)).map(s => digest(s.state));
    expect(frozen).toEqual(runScript(seeded()).map(s => digest(s.state)));
  });
});

describe('createInitialGameState', () => {
  it('lays out ids, the generator and the start time', () => {
    const s = seeded()();
    const p1 = [...s.p1State.hand, ...s.p1State.deck];
    const p2 = [...s.p2State.hand, ...s.p2State.deck];
    expect(p1.map(c => c.id)).toEqual(Array.from({ length: 64 }, (_, i) => `c${i}`));
    expect(p2.map(c => c.id)).toEqual(Array.from({ length: 64 }, (_, i) => `c${64 + i}`));
    expect(s.p1State.hand).toHaveLength(7);
    expect(s.p1State.deck).toHaveLength(57);
    expect(s.nextId).toBe(128);
    expect(s.startedAt).toBe(NOW);
    expect(s.seq).toBe(0);
    expect(s.cfg).toBeUndefined();
    // The first draw picks the first player, then each deck takes 63 draws.
    let rng = seedFrom128(SEED);
    const [u] = nextU32(rng);
    expect(s.currentTurn).toBe(u < 2 ** 31 ? 'alice' : 'bob');
    expect(s.priorityPlayer).toBe(s.currentTurn);
    for (let i = 0; i < 127; i++) [, rng] = nextU32(rng);
    expect(s.rng).toEqual(rng);
  });

  it('deals the decks the generator shuffles: first player, then p1, then p2', () => {
    const s = seeded()();
    let [, rng] = nextU32(seedFrom128(SEED));
    let p1: string[];
    let p2: string[];
    [p1, rng] = shuffleWith(rng, buildStandardDeck());
    [p2, rng] = shuffleWith(rng, buildStandardDeck());
    expect([...s.p1State.hand, ...s.p1State.deck].map(c => c.defId)).toEqual(p1);
    expect([...s.p2State.hand, ...s.p2State.deck].map(c => c.defId)).toEqual(p2);
    expect(s.rng).toEqual(rng);
  });

  it('accepts the seed as bytes or hex, in either case', () => {
    const bytes = Uint8Array.from(SEED.match(/../g)!.map(h => parseInt(h, 16)));
    const fromBytes = createInitialGameState('room-det', 'alice', 'bob', 100, 100, { seed: bytes, now: NOW });
    const fromUpper = createInitialGameState('room-det', 'alice', 'bob', 100, 100, { seed: SEED.toUpperCase(), now: NOW });
    expect(digest(fromBytes)).toBe(digest(seeded()()));
    expect(digest(fromUpper)).toBe(digest(seeded()()));
  });

  it('without a seed draws 16 bytes from crypto.getRandomValues', () => {
    const spy = vi.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation(<T extends ArrayBufferView | null>(a: T): T => {
      const view = a as unknown as Uint8Array;
      view.set(Uint8Array.from(SEED.match(/../g)!.map(h => parseInt(h, 16))));
      return a;
    });
    const s = createInitialGameState('room-det', 'alice', 'bob', 100, 100, { now: NOW });
    expect(spy).toHaveBeenCalledTimes(1);
    expect((spy.mock.calls[0][0] as unknown as Uint8Array).length).toBe(16);
    expect(digest(s)).toBe(digest(seeded()()));
  });

  it('legacy calls still work: unseeded games differ and read the clock once', () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const a = createInitialGameState('local_bot_game', 'guest_1', 'bot');
    expect(clock).toHaveBeenCalledTimes(1);
    const b = createInitialGameState('local_bot_game', 'guest_1', 'bot');
    expect(a.startedAt).toBe(NOW);
    expect(a.p1Rank).toBe(100);
    expect(a.p2Rank).toBe(100);
    expect(digest(a)).not.toBe(digest(b));
    expect(a.nextId).toBe(128);
    const ranked = createInitialGameState('r', 'x', 'y', 1500, 1200);
    expect([ranked.p1Rank, ranked.p2Rank]).toEqual([1500, 1200]);
  });

  it('with opts.now does not read the clock', () => {
    const clock = vi.spyOn(Date, 'now');
    createInitialGameState('r', 'x', 'y', 100, 100, { now: 0 });
    expect(clock).not.toHaveBeenCalled();
  });

  it('stores a copy of cfg', () => {
    const cfg: GameConfig = { afkLimit: 4, strictWasp: true, timers: { priority: 30000, blocks: 30000, early: 10000, pregame: 60000 }, abandonMs: 60000 };
    const s = createInitialGameState('r', 'x', 'y', 100, 100, { seed: SEED, now: NOW, cfg: deepFreeze(cfg) });
    expect(s.cfg).toEqual(cfg);
    expect(s.cfg).not.toBe(cfg);
    expect(s.cfg!.timers).not.toBe(cfg.timers);
  });

  it('rejects a malformed seed or start time', () => {
    expect(() => createInitialGameState('r', 'x', 'y', 100, 100, { seed: 'abc' })).toThrow(RangeError);
    expect(() => createInitialGameState('r', 'x', 'y', 100, 100, { seed: new Uint8Array(8) })).toThrow(RangeError);
    expect(() => createInitialGameState('r', 'x', 'y', 100, 100, { seed: SEED, now: Number.NaN })).toThrow(RangeError);
    expect(() => createInitialGameState('r', 'x', 'y', 100, 100, { seed: SEED, now: Infinity })).toThrow(RangeError);
  });
});

describe('take helpers', () => {
  const base = () => deepFreeze(seeded()());

  it('takeIds hands out c<nextId> upward and advances the counter', () => {
    const s = base();
    const [ids, next] = takeIds(s, 3);
    expect(ids).toEqual(['c128', 'c129', 'c130']);
    expect(next.nextId).toBe(131);
    expect(s.nextId).toBe(128);
    expect(takeIds(s, 0)).toEqual([[], { ...s, nextId: 128 }]);
    expect(() => takeIds(s, -1)).toThrow(RangeError);
    expect(() => takeIds(s, 1.5)).toThrow(RangeError);
  });

  it('takeInt and takeShuffle draw from state.rng', () => {
    const s = base();
    const [v, afterInt] = takeInt(s, 6);
    const [expected, rng] = nextU32(s.rng!);
    expect(v).toBe(Math.floor((expected * 6) / 2 ** 32));
    expect(afterInt.rng).toEqual(rng);
    const items = deepFreeze(['a', 'b', 'c', 'd']);
    const [shuffled, afterShuffle] = takeShuffle(s, items);
    expect([shuffled, afterShuffle.rng]).toEqual(shuffleWith(s.rng!, items));
    expect(items).toEqual(['a', 'b', 'c', 'd']);
    expect(() => takeInt(s, 0)).toThrow(RangeError);
  });

  it('on a state without nextId, ids start after the highest c<n> id (0 when there is none)', () => {
    const s = seeded()();
    const { nextId: _n, ...legacy } = s;
    void _n;
    expect(takeIds(legacy as GameState, 1)[0]).toEqual(['c128']);
    const noCounterIds = { ...legacy, p1State: { ...legacy.p1State, hand: [], deck: [] }, p2State: { ...legacy.p2State, hand: [], deck: [] } };
    expect(takeIds(noCounterIds as GameState, 2)[0]).toEqual(['c0', 'c1']);
  });

  it('on a state without rng, draws come from a generator derived from the game, deterministically', () => {
    const s = seeded()();
    const { rng: _r, ...legacy } = s;
    void _r;
    const one = takeShuffle(legacy as GameState, ['a', 'b', 'c', 'd', 'e', 'f']);
    const two = takeShuffle(legacy as GameState, ['a', 'b', 'c', 'd', 'e', 'f']);
    expect(one).toEqual(two);
    expect(one[1].rng).toHaveLength(4);
    const otherRoom = takeShuffle({ ...legacy, id: 'other-room' } as GameState, ['a', 'b', 'c', 'd', 'e', 'f']);
    expect(otherRoom[1].rng).not.toEqual(one[1].rng);
  });
});

describe('deprecated helpers', () => {
  it('makeId still makes ci_ ids and makeInstance takes an explicit id', () => {
    expect(makeId()).toMatch(/^ci_/);
    expect(makeInstance('insect', 'alice').id).toMatch(/^ci_/);
    expect(makeInstance('insect', 'alice', 'c7')).toEqual({ id: 'c7', defId: 'insect', exhausted: false, counters: 0, owner: 'alice' });
  });

  it('selectAncient takes its id from the counter', () => {
    const s = deepFreeze(seeded()());
    const next = selectAncient(s, 'alice', 'misty_isle');
    expect(next.p1State.ancient!.id).toBe('c128');
    expect(next.nextId).toBe(129);
  });
});

describe('golden digests', () => {
  // Both clients of a match must compute these exact values: a change here is a change
  // to the lockstep protocol and needs a new engine version. The browser smoke run of
  // this branch reproduced the whole list of step digests in Chrome.
  it('pin the seeded genesis and the end of the scripted game', () => {
    const steps = runScript(seeded());
    expect(digest(steps[0].state)).toBe('ab4145cf734be2ee');
    expect(digest(steps[0].state, { timeless: true })).toBe('cf3d09ab8d71a300');
    expect(digest(steps[steps.length - 1].state)).toBe('267fa8ab4eba0aa9');
  });
});
