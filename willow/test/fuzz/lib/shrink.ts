// Making a failure short (not a test file): drop steps while the same invariant still
// breaks (delta debugging), so a report can give the seed, the step and the shortest
// list of moves found that still shows it.
//
// A list of steps is replayed on a fresh game of the same spec; a step that no longer
// fits (the rules or the engine refuse it once earlier steps are gone) is skipped, so
// every candidate is a real game. The result lists only the steps that landed.
import { FuzzGame, type GameOptions, type Level } from './game';
import { finalChecks } from './final';
import { show, type GameSpec, type Step, type Violation } from './model';

/** Findings that only the whole game shows: shrinking keeps the steps after them. */
const WHOLE_GAME: ReadonlySet<string> = new Set(['replay', 'determinism', 'ended', 'idle-bound', 'abandon']);

export interface Repro {
  readonly seed: number;
  readonly spec: GameSpec;
  /** The finding as the original game showed it. */
  readonly found: Violation;
  /** The same finding on the short list. */
  readonly violation: Violation;
  /** The idle scenario's start, which the short list keeps (null without one). */
  readonly idleSince: number | null;
  /** The shortest list found that still breaks the same invariant, as it lands. */
  readonly steps: readonly Step[];
  readonly originalSteps: number;
  readonly runs: number;
}

export interface ReplayOptions {
  readonly level?: Level;
  readonly probe?: GameOptions['probe'];
  /** A write that must land after the steps: a finding `honest` when it does not. */
  readonly then?: Step;
  /** Run the whole-game checks at the end (default true). */
  readonly final?: boolean;
}

/** Plays `steps` on a fresh game of `spec`, skipping those that no longer fit, with every check. */
export function replaySteps(spec: GameSpec, steps: readonly Step[], idleSince: number | null, opts: ReplayOptions = {}): FuzzGame {
  const g = new FuzzGame(spec, { level: opts.level ?? 'full', probe: opts.probe });
  for (const step of steps) {
    if (g.stopped || g.ended) break;
    if (idleSince !== null && g.idleSince === null && step.at > idleSince) g.beginIdle(idleSince);
    g.submit(step);
  }
  if (idleSince !== null && g.idleSince === null) g.beginIdle(idleSince);
  if (opts.then && !g.stopped && !g.ended) {
    const step = { ...opts.then, at: Math.max(opts.then.at, g.lastAt), signedAt: opts.then.signedAt - opts.then.at + Math.max(opts.then.at, g.lastAt) };
    const r = g.submit(step);
    if (r === 'engine' || r === 'signer' || r === 'replay') g.violate('honest', `${show(step.action)} by ${step.by} (${step.kind}) refused (${r})`, g.steps.length + 1, step);
  }
  if (!g.stopped && opts.final !== false) finalChecks(g);
  return g;
}

/**
 * The shortest list of `steps` found within `maxRuns` replays on which `found.id` still
 * breaks: ddmin over chunks, then one step at a time from the end.
 */
export function shrink(
  spec: GameSpec, steps: readonly Step[], found: Violation, idleSince: number | null,
  opts: { readonly maxRuns?: number; readonly probe?: GameOptions['probe']; readonly level?: Level } = {},
): Repro {
  const maxRuns = opts.maxRuns ?? 400;
  let runs = 0;
  // A finding at a step needs no whole-game checks, and the level that found it.
  const replayOpts: ReplayOptions = { probe: opts.probe, then: found.refused, level: opts.level, final: WHOLE_GAME.has(found.id) };
  const failing = (cand: readonly Step[]): FuzzGame | null => {
    runs += 1;
    const g = replaySteps(spec, cand, idleSince, replayOpts);
    return g.violations.some(v => v.id === found.id) ? g : null;
  };
  let cur: Step[] = WHOLE_GAME.has(found.id) ? [...steps] : steps.slice(0, Math.max(found.step, 1));
  let last = failing(cur);
  if (!last) {
    cur = [...steps];
    last = failing(cur);
  }
  if (!last) {
    return { seed: spec.seed, spec, found, violation: found, idleSince, steps, originalSteps: steps.length, runs };
  }
  let n = 2;
  while (cur.length >= 2 && runs < maxRuns) {
    const size = Math.ceil(cur.length / n);
    let cut = false;
    for (let i = 0; i < n && runs < maxRuns; i++) {
      const cand = [...cur.slice(0, i * size), ...cur.slice((i + 1) * size)];
      if (cand.length === cur.length) continue;
      const g = failing(cand);
      if (g) {
        cur = cand;
        last = g;
        n = Math.max(n - 1, 2);
        cut = true;
        break;
      }
    }
    if (!cut) {
      if (n >= cur.length) break;
      n = Math.min(cur.length, n * 2);
    }
  }
  for (let i = cur.length - 1; i >= 0 && runs < maxRuns; i--) {
    const cand = [...cur.slice(0, i), ...cur.slice(i + 1)];
    const g = failing(cand);
    if (g) {
      cur = cand;
      last = g;
    }
  }
  const violation = last.violations.find(v => v.id === found.id)!;
  // Only what landed, up to the failing step.
  const landed = WHOLE_GAME.has(found.id) ? last.steps : last.steps.slice(0, violation.step);
  return { seed: spec.seed, spec, found, violation, idleSince, steps: landed, originalSteps: steps.length, runs };
}
