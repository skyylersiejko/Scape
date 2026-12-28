// The check of a state's shape (state.ts): it passes what the engine makes and names the first
// thing wrong in a damaged state. A check that passed everything would let the fuzz games go on
// with any state.
import { describe, expect, it } from 'vitest';
import type { GameState } from '../../src/types';
import { seeded } from '../engine/helpers';
import { runScript } from '../engine/script';
import { validateGameState } from './state';

const steps = runScript(seeded());
/** A state in the middle of the scripted game. */
const s = steps[12].state;
const p1 = s.p1State;
const cfg = {
  pregameMs: 60000, strictWasp: true, abandonMs: 90000,
  clock: {
    delayMs: 2000, turnMs: 61000, answerMs: 45000, ropeMs: 30000, extraMs: 30000, extraMax: 4, quickTurns: 3, addedMs: 1000, idleMs: 150000,
    gameMs: 900000,
  },
};
const deadline = { actors: ['alice'], kind: 'main', at: 1764770063000, since: 1764770000000, from: 1764770002000 };
const clock = { used: 1200, length: 68000, rope: false, quick: 2, extra: 1, game: 45000, idle: 0 };
const clocks = { alice: clock, bob: { ...clock, used: 45000, length: 45000, rope: true, quick: 0, extra: 0 } };

describe('validateGameState', () => {
  it('passes every state of the scripted game', () => {
    for (const { label, state } of steps) expect(validateGameState(state), label).toBeNull();
  });

  it('passes the fields that a game sets later on, and the same ones as null', () => {
    const full = {
      ...s, started: true, deadline, clocks, cfg, v: 1, finalBlow: { uid: 'bob', both: true }, pendingDiscard: { uid: 'bob', n: 1 },
      timeouts: { alice: 0, bob: 2 }, endReason: 'concede', aborted: { why: 'desync' }, mistTurn: 3,
      stack: [{ id: 'c998', cardInstanceId: 'c997', cardDefId: 'spike', playerId: 'alice', paid: 0, target: 'bob', studied: true }], nextId: 999,
    } as GameState;
    expect(validateGameState(full)).toBeNull();
    expect(validateGameState({ ...full, deadline: { actors: ['bob'], kind: 'finalBlow', at: 1 } })).toBeNull();
    expect(validateGameState({ ...s, deadline: null, clocks: null, cfg: null, finalBlow: null, pendingDiscard: null, aborted: null })).toBeNull();
  });

  it('names the first problem of what is no state, and never throws', () => {
    const cases: Array<[unknown, RegExp]> = [
      [undefined, /^state: not an object/],
      [null, /^state: not an object/],
      ['x', /^state: not an object/],
      [[s], /^state: not an object/],
      [{}, /^id: not a string/],
      [Object.create(null), /^id: not a string/],
      [{ id: 'r' }, /^player1: not a non-empty string/],
      [{ id: 'r', player1: 'a', player2: 'a' }, /^player2: same as player1/],
      [{ get id() { throw new Error('gone'); } }, /^state: unreadable \(gone\)/],
    ];
    for (const [input, reason] of cases) expect(validateGameState(input)).toMatch(reason);
  });

  it('names the first problem of a damaged state', () => {
    const damaged: Array<[Record<string, unknown>, RegExp]> = [
      [{ phase: 'lunch' }, /^phase: unknown phase "lunch"/],
      [{ combatStep: 'x' }, /^combatStep: /],
      [{ turnNumber: '3' }, /^turnNumber: not a finite number/],
      [{ log: 'Game started!' }, /^log: not a list/],
      [{ stack: [{ id: 'c999', cardInstanceId: 'c1', cardDefId: 'spike', playerId: 'mallory', paid: 0 }] }, /^stack\[0\]\.playerId: not a player/],
      [{ stack: [{ id: 'c999', cardInstanceId: 'c1', cardDefId: 'spike', playerId: 'bob', paid: 3, studied: false }] }, /^stack\[0\]\.studied: neither absent nor true/],
      [{ mistTurn: 0 }, /^mistTurn: not a whole number >= 1/],
      [{ p1State: { ...p1, hand: [{ ...p1.hand[0], defId: 'dragon' }] } }, /^p1State\.hand\[0\]\.defId: unknown card "dragon"/],
      [{ p1State: { ...p1, hand: [p1.hand[0], p1.hand[0]] } }, /^p1State\.hand\[1\]\.id: duplicate id/],
      [{ p1State: { ...p1, uid: 'bob' } }, /^p1State\.uid: not "alice"/],
      [{ p1State: { ...p1, willPower: Infinity } }, /^p1State\.willPower: /],
      [{ rng: undefined }, /^rng: not a list/],
      [{ rng: [1, 2, 3] }, /^rng: not four unsigned 32-bit integers/],
      [{ rng: [1, 2, 3, -4] }, /^rng: /],
      [{ rng: [1, 2, 3, 2 ** 32] }, /^rng: /],
      [{ rng: [1, 2, 3, 1.5] }, /^rng: /],
      [{ nextId: undefined }, /^nextId: not a whole number/],
      [{ nextId: 1.5 }, /^nextId: not a whole number/],
      [{ nextId: 10 }, /^nextId: 10 would reuse an id \(the highest is c\d+\)/],
      [{ deadline: { ...deadline, kind: 'nap' } }, /^deadline\.kind: unknown kind "nap"/],
      [{ deadline: { ...deadline, actors: ['mallory'] } }, /^deadline\.actors\[0\]: not a player/],
      [{ deadline: { ...deadline, since: Number.NaN } }, /^deadline\.since: not a finite number/],
      [{ deadline: { ...deadline, from: '5' } }, /^deadline\.from: not a finite number/],
      [{ clocks: [clock, clock] }, /^clocks: not an object/],
      [{ clocks: { ...clocks, mallory: clock } }, /^clocks\.mallory: not a player/],
      [{ clocks: { alice: clock } }, /^clocks\.bob: not an object/],
      [{ clocks: { ...clocks, alice: { ...clock, used: -1 } } }, /^clocks\.alice\.used: not a finite number >= 0/],
      [{ clocks: { ...clocks, alice: { ...clock, used: 68001 } } }, /^clocks\.alice\.used: more than the length/],
      [{ clocks: { ...clocks, bob: { ...clock, length: Infinity } } }, /^clocks\.bob\.length: not a finite number >= 0/],
      [{ clocks: { ...clocks, bob: { ...clock, game: '5' } } }, /^clocks\.bob\.game: not a finite number >= 0/],
      [{ clocks: { ...clocks, bob: { ...clock, idle: undefined } } }, /^clocks\.bob\.idle: not a finite number >= 0/],
      [{ clocks: { ...clocks, alice: { ...clock, rope: 1 } } }, /^clocks\.alice\.rope: not a boolean/],
      [{ clocks: { ...clocks, alice: { ...clock, quick: 1.5 } } }, /^clocks\.alice\.quick: not a whole number >= 0/],
      [{ clocks: { ...clocks, alice: { ...clock, extra: -1 } } }, /^clocks\.alice\.extra: not a whole number >= 0/],
      [{ finalBlow: ['alice', true] }, /^finalBlow: not an object/],
      [{ finalBlow: { uid: 'mallory', both: false } }, /^finalBlow\.uid: not a player/],
      [{ finalBlow: { uid: 'alice' } }, /^finalBlow\.both: not a boolean/],
      [{ pendingDiscard: { uid: 'alice', n: 0 } }, /^pendingDiscard\.n: not a whole number >= 1/],
      [{ timeouts: { mallory: 1 } }, /^timeouts\.mallory: not a player/],
      [{ started: 'yes' }, /^started: not a boolean/],
      [{ aborted: { why: 3 } }, /^aborted\.why: not a string/],
      [{ cfg: { clock: cfg.clock } }, /^cfg\.pregameMs: not a finite number >= 0/],
      [{ cfg: { ...cfg, clock: undefined } }, /^cfg\.clock: not an object/],
      [{ cfg: { ...cfg, clock: { ...cfg.clock, gameMs: undefined } } }, /^cfg\.clock\.gameMs: not a finite number >= 0/],
      [{ cfg: { ...cfg, clock: { ...cfg.clock, delayMs: -1 } } }, /^cfg\.clock\.delayMs: not a finite number >= 0/],
      [{ cfg: { ...cfg, clock: { ...cfg.clock, addedMs: Infinity } } }, /^cfg\.clock\.addedMs: not a finite number >= 0/],
      [{ winner: 'mallory' }, /^winner: not a player/],
    ];
    for (const [patch, reason] of damaged) expect(validateGameState({ ...s, ...patch }), JSON.stringify(patch)).toMatch(reason);
  });
});
