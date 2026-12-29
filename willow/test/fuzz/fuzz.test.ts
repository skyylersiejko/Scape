// The fuzz harness's quick part (retention design §7.2, §4.9), for `npm test`: seeded
// whole games from real starts, online and local, with every invariant of §7.2, the players'
// clocks counted a second time (lib/clocks.ts), and priority and the stack as in Magic
// (lib/priority.ts) checked on every move; hostile logs from some of them; auto-pass measured
// in their windows; and a planted failure shortened. The long run is test/fuzz/long.test.ts,
// started by hand (tools/fuzz/long.mjs).
//
// A failure names the seed, the step and the shortest list of moves found that still
// shows it. To repeat seed N with every check on every move:
//   FUZZ_LONG=1 FUZZ_FROM=N FUZZ_TO=N npx vitest run test/fuzz/long.test.ts
import { describe, expect, it } from 'vitest';
import type { GameState, PlayerClock } from '../../src/types';
import { mergeSummaries, runSeeds, reproText, type RunSummary } from './lib/run';
import { REASONS, WINDOW_KINDS, allKinds, ratesTable } from './lib/autopass';
import { ClockWatch, noClockStats } from './lib/clocks';
import { PACES } from './lib/model';
import { playFuzzGame, specFor } from './lib/play';
import { replaySteps, shrink } from './lib/shrink';
import type { Repro } from './lib/shrink';

/** Two ranges that together meet every scenario below; about 12 s. */
const SEEDS: ReadonlyArray<[number, number]> = [[1, 36], [215, 250]];

const runs = SEEDS.map(([from, to]) => runSeeds({ from, to, level: 'ci', hostileEvery: 4, autopass: true, legalEvery: 12, shrink: true }));
const repros: Repro[] = runs.flatMap(r => r.repros);
const all: RunSummary = runs.map(r => r.summary).reduce(mergeSummaries);

describe('fuzz: seeded whole games (§7.2)', () => {
  it('keep every invariant, online and local', () => {
    const text = all.findings.map(f => {
      const r = repros.find(x => x.seed === f.seed);
      return r ? reproText(r) : `seed ${f.seed} (${f.game}): ${f.id} at step ${f.step}: ${f.detail}`;
    });
    expect(text.join('\n\n')).toBe('');
  });

  it('meet every scenario the invariants are about', () => {
    const { games, ends, scenarios, stats } = all;
    expect(games.online).toBeGreaterThanOrEqual(25);
    expect(games.local).toBeGreaterThanOrEqual(8);
    expect(all.steps).toBeGreaterThan(3_500);
    for (const s of [
      'limits:test', 'limits:odd', 'limits:prod', 'short game clock', 'late marker', 'staller', 'keeper', 'asleep',
      'idle:silent', 'idle:own', 'idle:gone',
    ]) expect(scenarios[s] ?? 0, s).toBeGreaterThan(0);
    for (const p of ['uniform', 'typed', 'rush', 'random', 'passive']) expect(scenarios[`policy:online:${p}`] ?? 0, p).toBeGreaterThan(0);
    for (const p of PACES) expect(scenarios[`pace:${p}`] ?? 0, p).toBeGreaterThan(0);
    for (const e of ['online:life', 'online:noLandscapes', 'online:time', 'online:afk', 'online:abandon', 'online:concede', 'local:life']) {
      expect(ends[e] ?? 0, e).toBeGreaterThan(0);
    }
    // Claims by both players: on time, by the player's own client also before; and too early, by who refused them.
    expect(stats.claims.own).toBeGreaterThan(100);
    expect(stats.claims.skipped).toBeGreaterThan(0);
    expect(stats.claims.waiting).toBeGreaterThan(20);
    expect(stats.claims.missed).toBeGreaterThan(100);
    for (const [who, n] of Object.entries(stats.forbidden)) expect(n, who).toBeGreaterThan(50);
    expect(stats.refusedByRules).toBeGreaterThan(0);
    expect(stats.alternatives).toBeGreaterThan(100);
    expect(stats.concedes).toBeGreaterThan(50);
    expect(stats.windowsOpened).toBeGreaterThan(0);
    // Cards that resolved one at a time, steps that both passed in, and rituals of the stack, one of them broken by a Cancel.
    expect(stats.priority.resolved).toBeGreaterThan(150);
    expect(stats.priority.withMoreBelow).toBeGreaterThan(50);
    expect(stats.priority.stepsPassed).toBeGreaterThan(500);
    expect(stats.priority.stackRituals).toBeGreaterThan(0);
    expect(stats.priority.brokenRituals).toBeGreaterThan(0);
    // New Ancients that a Grow asked for as it resolved, some of them over cards that still waited (more of those: stack-drill.test.ts).
    expect(stats.priority.grown).toBeGreaterThan(20);
    expect(stats.priority.grownOverMore).toBeGreaterThan(5);
    expect(stats.priority.chosen).toBeGreaterThan(40);
    // Ignites and Spikes that hit something else than their target, or nothing.
    expect(stats.priority.missed).toBeGreaterThan(20);
    expect(stats.bounds.idle).toBeGreaterThan(0);
    expect(stats.bounds.abandon).toBeGreaterThan(0);
    expect(stats.illegalTried).toBeGreaterThan(300);
    expect(stats.roundTrips).toBeGreaterThan(300);
  });
});

describe('fuzz: the clocks (§6.8)', () => {
  it('stand in every way, and time is added at every moment that adds some', () => {
    const { clocks, otherClocks } = all.stats;
    for (const [where, n] of Object.entries(clocks.answers)) expect(n, `an answer: ${where}`).toBeGreaterThan(0);
    for (const m of ['a move', 'their move', 'the combat', 'the attackers', 'an attack', 'the blockers', 'nobody to block', 'the damage',
      'the second play phase', 'past the second play phase', 'a final blow']) {
      expect(clocks.added[m] ?? 0, m).toBeGreaterThan(0);
    }
    expect(clocks.capped).toBeGreaterThan(20);
    for (const [what, n] of Object.entries(clocks.extra)) expect(n, `extra time ${what}`).toBeGreaterThan(0);
    for (const [what, n] of Object.entries(clocks.waits)) expect(n, `a wait: ${what}`).toBeGreaterThan(0);
    expect(clocks.losses.time).toBeGreaterThan(0);
    expect(clocks.losses.afk).toBeGreaterThan(0);
    // Whole games hardly ever lose on time in a final-blow window, or would lose there by not being there.
    expect(otherClocks.states).toBeGreaterThan(500);
    for (const [what, n] of Object.entries(otherClocks.losses)) expect(n, `with other clocks: ${what}`).toBeGreaterThan(0);
  });

  it('and no number of them can be off without being noticed', () => {
    const g = playFuzzGame(specFor(6), { level: 'ci' });
    const { limits, states, steps } = g;
    // A move of the player who is asked, by which time is added, and after which the game asks the other one.
    const k = steps.findIndex((step, i) => {
      const [prev, next] = [states[i], states[i + 1]];
      return step.kind === 'move' && next.turnNumber === prev.turnNumber && next.deadline?.actors[0] !== prev.deadline?.actors[0]
        && next.clocks![step.by].length > prev.clocks![step.by].length;
    });
    expect(k).toBeGreaterThanOrEqual(0);
    const [prev, next] = [states[k], states[k + 1]];
    const found = (s: GameState) => ClockWatch.from(prev, limits!, noClockStats()).step(prev, steps[k], s).map(([id]) => id);
    expect(found(next)).toEqual([]);
    for (const uid of [prev.player1, prev.player2]) {
      const clock = next.clocks![uid];
      for (const field of Object.keys(clock) as Array<keyof PlayerClock>) {
        const v = clock[field];
        const off = { ...next, clocks: { ...next.clocks, [uid]: { ...clock, [field]: typeof v === 'boolean' ? !v : v + 1 } } };
        expect(found(off), `${uid === steps[k].by ? 'the one who moved' : 'the other one'}: ${field}`).toContain('clock');
      }
    }
    for (const field of ['at', 'since', 'from'] as const) {
      expect(found({ ...next, deadline: { ...next.deadline!, [field]: next.deadline![field]! + 1 } }), field).toContain('deadline');
    }
    expect(found({ ...next, winner: prev.player1, endReason: 'time' }), 'a loss').toContain('loss');
  });
});

describe('fuzz: hostile logs (§7.2)', () => {
  it('every change gives its finding at its move, and every honest twin passes', () => {
    expect(all.hostile.wrong).toEqual([]);
    const kinds = Object.keys(all.hostile.byKind);
    for (const k of [
      'wrong writer → toAct', 'illegal move → illegal', 'broken entry → parse', 'wrong digest → digest',
      'early claim → toAct', 'early claim that the rules let through → toAct', 'claim on time → none',
      'claim without the extra time → toAct', 'claim without the time added → toAct', 'claim without the delay → toAct',
      'claim: time as afk → claim', 'claim: afk as time → claim',
      'gap → none', 'pairs: forged copy first → digest', 'pairs: honest copy first → none',
      'claim: wrong winner → claim', 'claim: wrong reason → claim', 'claim: wrong digest → claim', 'claim: honest → none',
      'move after the claim → illegal', 'head: wrong toAct → toAct', 'head: honest → none', 'head: wrong the times swapped → toAct',
      ...['at', 'by', 'h', 'na', 'nb', 'ws', 'pw', 'ta', 'tb'].map(f => `head: wrong ${f} → toAct`),
      'concede: claim names the conceder → claim', 'concede: claim as a game won → claim', 'concede: honest → none',
      "claim: seq not the head's → claim",
    ]) expect(kinds, k).toContain(k);
    expect(kinds.some(k => k.startsWith('duplicate →'))).toBe(true);
    expect(kinds.some(k => k.startsWith('swap →'))).toBe(true);
    expect(all.hostile.cases).toBeGreaterThan(100);
  });
});

describe('fuzz: auto-pass rates (§4.9)', () => {
  it('are measured per kind of window, for sensible and random players', () => {
    const tally = runs.map(r => r.summary.autopass);
    const labels = new Set(tally.flatMap(t => Object.keys(t)));
    for (const l of ['natural', 'wild', 'fuzz:uniform', 'fuzz:typed', 'fuzz:rush']) expect([...labels], l).toContain(l);
    for (const t of tally) {
      for (const p of Object.values(t)) {
        for (const [kind, k] of Object.entries(p.kinds)) {
          expect(WINDOW_KINDS as readonly string[]).toContain(kind);
          expect(k.passable).toBeLessThanOrEqual(k.windows);
          expect(k.literal).toBeLessThanOrEqual(k.windows);
          expect(k.fires).toBeLessThanOrEqual(k.passable);
          for (const r of [...Object.keys(k.reasons), ...Object.keys(k.only)]) expect(REASONS).toContain(r);
          // A window that does not pass has a reason; the only-reason count is part of it.
          const stopped = k.windows - k.passable;
          for (const [r, n] of Object.entries(k.only)) expect(n).toBeLessThanOrEqual(k.reasons[r] ?? 0);
          expect(Object.values(k.only).reduce((x, y) => x + y, 0)).toBeLessThanOrEqual(stopped);
          if (stopped > 0) expect(Math.max(...Object.values(k.reasons))).toBeGreaterThan(0);
        }
        expect(allKinds(p).windows).toBeGreaterThan(0);
      }
    }
    expect(ratesTable(tally[0])).toContain('| **natural**');
  });
});

describe('fuzz: a failure comes with its seed, step and a short move list', () => {
  /** A planted failure: six or more cards on the two battlefields together. */
  const crowded = (_prev: GameState, _step: unknown, next: GameState) => {
    const n = next.p1State.battlefield.length + next.p2State.battlefield.length;
    return n >= 6 ? `${n} cards on the battlefields` : null;
  };

  it('is shortened to fewer moves that still show it, and printed', { timeout: 30_000 }, () => {
    // A seed whose game crowds the battlefields.
    const spec = specFor(6);
    const g = playFuzzGame(spec, { level: 'ci', probe: crowded });
    const found = g.violations.find(v => v.id === 'probe');
    expect(found).toBeDefined();
    const r = shrink(spec, g.steps, found!, g.idleSince, { probe: crowded, level: 'ci', maxRuns: 120 });
    expect(r.violation.id).toBe('probe');
    expect(r.steps.length).toBeLessThan(found!.step);
    expect(r.steps.length).toBe(r.violation.step);
    // The short list on its own shows the same finding at its last step, and only there.
    const again = replaySteps(spec, r.steps, r.idleSince, { probe: crowded, level: 'ci' });
    expect(again.violations.map(v => [v.id, v.step])).toEqual([['probe', r.steps.length]]);
    const text = reproText(r);
    expect(text).toContain(`seed 6 (${spec.mode}`);
    expect(text).toContain(`probe at step ${found!.step}`);
    expect(text.split('\n').length).toBe(2 + (r.idleSince !== null ? 1 : 0) + r.steps.length);
  });
});
