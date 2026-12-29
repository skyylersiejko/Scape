// The relationship between Grow and Cancel (the owner, 29 Dec 2026: "i would test out the relationship between grow and
// acncel and make sure everything works"): hundreds of random stacks full of both, each move judged by the rule book
// (lib/drill.ts, lib/priority.ts). The cases one by one: test/families/stack-rituals.test.ts.
import { describe, expect, it } from 'vitest';
import { drill } from './lib/drill';
import { noPriorityStats } from './lib/priority';

const DRILLS = 400;

describe('stacks full of Grows and Cancels', () => {
  const stats = noPriorityStats();
  const drills = Array.from({ length: DRILLS }, (_, i) => ({ seed: i + 1, ...drill(i + 1, stats) }));

  it('keep the rules at every move, stay the same on both sides, and come to an end', () => {
    expect(drills.filter(d => d.found.length > 0 || !d.over).map(d => `drill ${d.seed}: ${d.found[0]}`)).toEqual([]);
  });

  it('meet every way in which a new Ancient can come', () => {
    expect(stats.resolved).toBeGreaterThan(1_000);
    expect(stats.grownOverMore).toBeGreaterThan(100);
    expect(stats.heldBack).toBeGreaterThan(5);
    expect(stats.outranked).toBeGreaterThan(0);
    expect(stats.stackRituals).toBeGreaterThan(50);
    expect(stats.brokenRituals).toBeGreaterThan(20);
    expect(stats.chosen).toBeGreaterThan(500);
  });
});
