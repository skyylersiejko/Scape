import { describe, expect, it } from 'vitest';
import {
  getPlayerState, recordPriorityPass, resolveEntireStack, sanitizeGameState, selectAncient, stripUndefined,
} from '../../src/game/engine';
import { decodeState, validateGameState } from '../../src/game/codec';
import { digest } from '../../src/game/digest';
import { isRngState } from '../../src/game/rng';
import type { CardInstance, GameState } from '../../src/types';
import { rtdbRoundTrip, seeded, toLegacy } from './helpers';
import { runScript } from './script';

// States written before Phase 0 have ci_<uuid> ids and no rng or nextId. They must
// still sanitize, decode and play.

function ids(s: GameState): string[] {
  const cards: CardInstance[] = [s.p1State, s.p2State].flatMap(ps => [
    ...ps.hand, ...ps.deck, ...ps.battlefield, ...ps.limbo, ...ps.yard, ...ps.exile, ...ps.ritualZone,
    ...(ps.ancient ? [ps.ancient] : []),
  ]);
  return [...cards.map(c => c.id), ...s.stack.map(e => e.id)];
}

function decoded(input: unknown): GameState {
  const r = decodeState(input);
  if (!r.ok) throw new Error(r.reason);
  return r.state;
}

describe('legacy states (ci_ ids, no rng or nextId)', () => {
  const legacyGenesis = () => toLegacy(seeded()());

  it('look like the pre-Phase-0 engine\'s states', () => {
    const s = legacyGenesis();
    expect(s.rng).toBeUndefined();
    expect(s.nextId).toBeUndefined();
    expect(s.p1State.hand[0].id).toMatch(/^ci_[0-9a-f]{8}-7e57-4a11-8000-[0-9a-f]{12}$/);
    expect(validateGameState(s)).toBeNull();
  });

  it('sanitize and decode: rng is derived, ids continue at c0, nothing else changes', () => {
    const s = legacyGenesis();
    const fixed = sanitizeGameState(s);
    expect(isRngState(fixed.rng)).toBe(true);
    expect(fixed.nextId).toBe(0);
    expect(validateGameState(fixed)).toBeNull();
    expect(decoded(JSON.stringify(s))).toEqual(fixed);
    const { rng: _r, nextId: _n, ...rest } = fixed;
    void _r;
    void _n;
    expect(rest).toEqual(s);
  });

  it('a decoded legacy game plays through the whole script with unique ids', () => {
    const steps = runScript(() => decoded(legacyGenesis()));
    const last = steps[steps.length - 1].state;
    for (const { label, state } of steps) {
      const all = ids(state);
      expect(new Set(all).size, label).toBe(all.length);
      expect(validateGameState(state), label).toBeNull();
    }
    // All 128 legacy cards are still there except the landscape Evolve replaced.
    expect(ids(last).filter(id => id.startsWith('ci_')).length).toBe(127);
    // New ids start at c0 (a's first Ancient) and stay below nextId.
    expect(getPlayerState(steps[1].state, steps[0].state.currentTurn).ancient!.id).toBe('c0');
    expect(last.nextId).toBe(14);
    for (const id of ids(last).filter(x => /^c\d+$/.test(x))) expect(Number(id.slice(1))).toBeLessThan(14);
  });

  it('plays the same with or without sanitizing first, and deterministically', () => {
    const raw = legacyGenesis();
    const plain = runScript(() => raw);
    const again = runScript(() => raw);
    const fixed = runScript(() => sanitizeGameState(raw));
    expect(again.map(s => digest(s.state))).toEqual(plain.map(s => digest(s.state)));
    // The engine derives the same generator sanitize writes in, the first time it
    // draws (Field of Imagination); from then on the two games are identical.
    const fieldStep = plain.findIndex(s => s.label === 'b uses Field of Imagination');
    expect(plain[fieldStep - 1].state.rng).toBeUndefined();
    for (let i = fieldStep; i < plain.length; i++) {
      expect(digest(plain[i].state), plain[i].label).toBe(digest(fixed[i].state));
    }
  });

  it('a legacy state taken mid-stack resolves with its ci_ stack ids', () => {
    const steps = runScript(seeded());
    const midStack = steps.find(s => s.label === 'a casts Grow')!.state;
    expect(midStack.stack).toHaveLength(3);
    const legacy = decoded(toLegacy(midStack));
    expect(legacy.stack.every(e => e.id.startsWith('ci_'))).toBe(true);
    expect(legacy.nextId).toBe(0);
    const one = recordPriorityPass(legacy, legacy.priorityPlayer);
    const two = recordPriorityPass(one.state, one.state.priorityPlayer);
    expect(two.bothPassed).toBe(true);
    const resolved = resolveEntireStack(two.state);
    expect(resolved.stack).toHaveLength(0);
    // Power Summon's token takes the first new id.
    const token = resolved.p1State.battlefield.concat(resolved.p2State.battlefield).find(c => c.defId === 'merfolk' && c.id === 'c0');
    expect(token).toBeDefined();
    expect(resolved.nextId).toBe(1);
  });

  it('a state mixing ci_ and c<n> ids continues past the highest c<n>', () => {
    const s = legacyGenesis();
    const mixed = {
      ...s,
      p1State: { ...s.p1State, hand: [{ ...s.p1State.hand[0], id: 'c9' }, { ...s.p1State.hand[1], id: 'c5' }, ...s.p1State.hand.slice(2)] },
    };
    const fixed = sanitizeGameState(mixed);
    expect(fixed.nextId).toBe(10);
    expect(selectAncient(fixed, 'alice', 'misty_isle').p1State.ancient!.id).toBe('c10');
    // Without sanitizing, the engine finds the same floor.
    expect(selectAncient(mixed, 'alice', 'misty_isle').p1State.ancient!.id).toBe('c10');
  });

  it('decodes after a trip through RTDB', () => {
    const s = legacyGenesis();
    const back = decoded(rtdbRoundTrip(stripUndefined(s)));
    expect(digest(back)).toBe(digest(sanitizeGameState(s)));
  });
});
