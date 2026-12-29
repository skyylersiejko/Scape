// Running a range of seeds (not a test file): the fuzz games, the hostile logs and the
// auto-pass measurement, with every finding shortened, as one summary. The CI part and
// the long run (test/fuzz/*.test.ts, tools/fuzz/long.mjs) both use it.
import { seededRandom } from '../../match/online/driver';
import { NOTES, noGameStats, type GameStats, type Level } from './game';
import { runHostile, type HostileResult } from './hostile';
import { measureFuzzGame, measureLegalGame, mergeTally, type AutopassTally } from './autopass';
import { shrink, type Repro } from './shrink';
import { playFuzzGame, specFor } from './play';
import { T0, show, type GameSpec } from './model';

export interface RunOptions {
  readonly from: number;
  readonly to: number;
  readonly level: Level;
  /** Hostile logs from every k-th online game that ran clean (0: none). */
  readonly hostileEvery: number;
  /** Auto-pass measured in the online fuzz games. */
  readonly autopass: boolean;
  /** Also legal's seeded natural and wild games for every k-th seed (0: none). */
  readonly legalEvery: number;
  /** Shorten the move lists of the first three findings of each kind (the rest keep seed and step). */
  readonly shrink: boolean;
  /** Called after each seed with the summary so far. */
  readonly onSeed?: (summary: RunSummary, seed: number) => void;
}

export interface FindingReport {
  readonly seed: number;
  readonly id: string;
  readonly step: number;
  readonly detail: string;
  /** The game, in words. */
  readonly game: string;
  /** The shortened list, when one was made: its length, the original's, and the finding on it. */
  readonly short: { readonly steps: number; readonly of: number; readonly runs: number; readonly step: number; readonly detail: string } | null;
}

export interface RunSummary {
  seeds: { from: number; to: number; done: number };
  level: Level;
  games: { online: number; local: number; natural: number; wild: number };
  /** Steps that landed in the fuzz games (both players, claims included). */
  steps: number;
  ms: number;
  /** `mode:endReason`, or `mode:running` for a game that hit its step limit. */
  ends: Record<string, number>;
  /** Limits, policies, idle players and stallers met. */
  scenarios: Record<string, number>;
  stats: GameStats;
  findings: FindingReport[];
  /** Findings that do not stop a game (game.ts NOTES), counted, with the first. */
  notes: Record<string, { count: number; first: { seed: number; step: number; detail: string } }>;
  hostile: HostileResult;
  autopass: AutopassTally;
}

export function emptySummary(from: number, to: number, level: Level): RunSummary {
  return {
    seeds: { from, to, done: 0 }, level, games: { online: 0, local: 0, natural: 0, wild: 0 }, steps: 0, ms: 0,
    ends: {}, scenarios: {}, stats: noGameStats(), findings: [], notes: {}, hostile: { cases: 0, byKind: {}, wrong: [] }, autopass: {},
  };
}

/** Adds the numbers of `b` into `a`, key by key, at any depth. */
function addInto(a: Record<string, unknown>, b: Record<string, unknown>): void {
  for (const [k, v] of Object.entries(b)) {
    if (typeof v === 'number') a[k] = ((a[k] as number | undefined) ?? 0) + v;
    else if (v && typeof v === 'object' && !Array.isArray(v)) addInto((a[k] ??= {}) as Record<string, unknown>, v as Record<string, unknown>);
  }
}
const bump = (r: Record<string, number>, k: string, n = 1): void => { r[k] = (r[k] ?? 0) + n; };

/** The game of `spec`, in words. */
export function describeSpec(spec: GameSpec): string {
  const pol = `${spec.policy[spec.a]} vs ${spec.policy[spec.b]}`;
  const who = (uid: string) => (uid === spec.a ? 'a' : 'b');
  return [
    spec.mode === 'local' ? `local, ${pol}` : `online, ${spec.limits} limits, ${pol}, ${spec.pace[spec.a]} vs ${spec.pace[spec.b]}`,
    spec.mode === 'online' && spec.gameMs !== null ? `game clocks of ${spec.gameMs} ms` : '',
    spec.staller ? `${who(spec.staller)} stalls` : '',
    ...spec.asleep.map(uid => `${who(uid)}'s client sleeps`),
    spec.keeper ? `${who(spec.keeper)} keeps its blows` : '',
    spec.careful ? 'both keep a landscape' : '',
    spec.idle ? `${who(spec.idle.who)} ${spec.idle.kind} from step ${spec.idle.fromStep}${spec.idle.inWindow ? ' or a final-blow window' : ''}` : '',
  ].filter(Boolean).join(', ');
}

/** A shortened failure as text: the game, the finding, and the steps that still show it. */
export function reproText(r: Repro): string {
  const t0 = r.spec.mode === 'online' ? Math.max(...Object.values(r.spec.picks).map(p => p.at)) : T0;
  const who = (uid: string) => (uid === r.spec.a ? 'a' : 'b');
  const line = (i: number, s: Repro['steps'][number]) =>
    `${String(i + 1).padStart(4)}. +${s.at - t0} ms ${who(s.by)} ${show(s.action)}${s.signedAt !== s.at ? ` (signed at +${s.signedAt - t0})` : ''} [${s.kind}]`;
  const refused = r.violation.refused;
  return [
    `seed ${r.seed} (${describeSpec(r.spec)}): ${r.found.id} at step ${r.found.step} of ${r.originalSteps}: ${r.found.detail}`,
    `shortened in ${r.runs} replays to ${r.steps.length} steps; ${r.violation.id} at step ${r.violation.step}: ${r.violation.detail}`,
    ...(r.idleSince !== null ? [`the idle player stops at +${r.idleSince - t0} ms`] : []),
    ...r.steps.map((s, i) => line(i, s)),
    ...(refused ? [`${line(r.steps.length, refused)}   <- refused`] : []),
  ].join('\n');
}

/** Plays seeds `from`..`to`; the findings come back shortened (the Repro of each, for a file). */
export function runSeeds(opts: RunOptions): { summary: RunSummary; repros: Repro[] } {
  const summary = emptySummary(opts.from, opts.to, opts.level);
  const repros: Repro[] = [];
  const t0 = performance.now();
  let onlineClean = 0;
  const shrunk: Record<string, number> = {};
  for (let seed = opts.from; seed <= opts.to; seed++) {
    const spec = specFor(seed);
    const g = playFuzzGame(spec, { level: opts.level });
    summary.games[spec.mode] += 1;
    summary.steps += g.steps.length;
    bump(summary.ends, `${spec.mode}:${g.state.winner ? String(g.state.endReason) : 'running'}`);
    if (spec.mode === 'online') {
      bump(summary.scenarios, `limits:${spec.limits}`);
      if (spec.gameMs !== null) bump(summary.scenarios, 'short game clock');
      for (const uid of [spec.a, spec.b]) bump(summary.scenarios, `pace:${spec.pace[uid]}`);
      if (spec.markerLag > g.limits!.turnGraceMs) bump(summary.scenarios, 'late marker');
      if (spec.asleep.length > 0) bump(summary.scenarios, 'asleep');
      if (spec.staller) bump(summary.scenarios, 'staller');
      if (spec.keeper) bump(summary.scenarios, 'keeper');
      if (spec.idle) bump(summary.scenarios, `idle:${spec.idle.kind}`);
    }
    for (const uid of [spec.a, spec.b]) bump(summary.scenarios, `policy:${spec.mode}:${spec.policy[uid]}`);
    addInto(summary.stats as unknown as Record<string, unknown>, g.stats as unknown as Record<string, unknown>);

    for (const v of g.violations) {
      if (!NOTES.has(v.id)) continue;
      const n = (summary.notes[v.id] ??= { count: 0, first: { seed, step: v.step, detail: v.detail } });
      n.count += 1;
    }
    const first = g.violations.find(v => !NOTES.has(v.id));
    if (first) {
      const r = opts.shrink && (shrunk[first.id] = (shrunk[first.id] ?? 0) + 1) <= 3
        ? shrink(spec, g.steps, first, g.idleSince, { level: opts.level })
        : null;
      if (r) repros.push(r);
      summary.findings.push({
        seed, id: first.id, step: first.step, detail: first.detail, game: describeSpec(spec),
        short: r ? { steps: r.steps.length, of: r.originalSteps, runs: r.runs, step: r.violation.step, detail: r.violation.detail } : null,
      });
    } else if (spec.mode === 'online') {
      onlineClean += 1;
      if (opts.hostileEvery > 0 && onlineClean % opts.hostileEvery === 0) {
        const h = runHostile(g, seededRandom(Math.imul(seed, 7) + 1));
        summary.hostile.cases += h.cases;
        for (const [k, n] of Object.entries(h.byKind)) bump(summary.hostile.byKind, k, n);
        for (const w of h.wrong) summary.hostile.wrong.push({ ...w, detail: `seed ${seed}: ${w.detail}` });
      }
      if (opts.autopass) measureFuzzGame(summary.autopass, g);
    }
    if (opts.legalEvery > 0 && seed % opts.legalEvery === 0) {
      measureLegalGame(summary.autopass, seed, 'natural');
      measureLegalGame(summary.autopass, seed, 'wild');
      summary.games.natural += 1;
      summary.games.wild += 1;
    }
    summary.seeds.done += 1;
    summary.ms = Math.round(performance.now() - t0);
    opts.onSeed?.(summary, seed);
  }
  return { summary, repros };
}

/** Two summaries of disjoint seed ranges as one. */
export function mergeSummaries(a: RunSummary, b: RunSummary): RunSummary {
  const out: RunSummary = JSON.parse(JSON.stringify(a));
  out.seeds = { from: Math.min(a.seeds.from, b.seeds.from), to: Math.max(a.seeds.to, b.seeds.to), done: a.seeds.done + b.seeds.done };
  out.ms = Math.max(a.ms, b.ms);
  out.steps += b.steps;
  addInto(out.games as unknown as Record<string, unknown>, b.games as unknown as Record<string, unknown>);
  addInto(out.ends, b.ends);
  addInto(out.scenarios, b.scenarios);
  addInto(out.stats as unknown as Record<string, unknown>, b.stats as unknown as Record<string, unknown>);
  out.findings.push(...b.findings);
  out.findings.sort((x, y) => x.seed - y.seed);
  for (const [id, n] of Object.entries(b.notes)) {
    const m = out.notes[id];
    if (!m) out.notes[id] = { ...n };
    else {
      m.count += n.count;
      if (n.first.seed < m.first.seed) m.first = n.first;
    }
  }
  out.hostile.cases += b.hostile.cases;
  addInto(out.hostile.byKind, b.hostile.byKind);
  out.hostile.wrong.push(...b.hostile.wrong);
  mergeTally(out.autopass, b.autopass);
  return out;
}

/** The summary in a few lines of plain words. */
export function summaryText(s: RunSummary): string {
  const c = s.stats.claims;
  const f = s.stats.forbidden;
  const p = s.stats.priority;
  const t = s.stats.clocks;
  const o = s.stats.otherClocks;
  const counted = (r: Record<string, number>) => Object.entries(r).sort((x, y) => y[1] - x[1]).map(([k, n]) => `${k} ${n}`).join(', ') || 'none';
  return [
    `seeds ${s.seeds.from}-${s.seeds.to} (${s.seeds.done} done) at level ${s.level}: ${s.games.online} online and ${s.games.local} local games, ${s.steps} moves, ${(s.ms / 1000).toFixed(1)} s`,
    `ends: ${counted(s.ends)}`,
    `claims: ${c.own} by the player whose time was up, ${c.skipped} by one who still had time, ${c.waiting} by the waiting player; ${c.missed} counted as a missed deadline. Refused, being too early: ${f.rules} by the rules, ${f.engine} by the engine, ${f.replay} by the replay alone`,
    `answers: ${t.answers.delay} before the turn clock ran, ${t.answers.clock} before the rope, ${t.answers.rope} on it, ${t.answers.extra} on extra time, ${t.answers.late} after the deadline`,
    `time added: ${counted(t.added)}; cut short at 45 s ${t.capped}; extra times: ${t.extra.earned} earned, ${t.extra.spent} spent, ${t.extra.kept} quick turns with four kept already`,
    `waits: ${t.waits.wentOn} went on for the same player, ${t.waits.anew} began anew with their turn, ${t.waits.empty} began with nothing left, ${t.waits.byGameClock} ended with the game clock, ${t.waits.overdue} began after its end`,
    `lost on time: ${t.losses.time} (${t.losses.timeInWindow} in a final-blow window); by not being there: ${t.losses.afk} (${t.losses.afkPrevented} more prevented by such a window)`,
    `with other clocks: ${o.states} states; lost on time: ${o.losses.time} (${o.losses.timeInWindow} in a final-blow window); by not being there: ${o.losses.afk} (${o.losses.afkPrevented} more prevented by such a window)`,
    `writes the rules refused: ${s.stats.refusedByRules}; waits whose claims were compared: ${s.stats.alternatives}, concedes ${s.stats.concedes}; illegal actions tried: ${s.stats.illegalTried}; round trips: ${s.stats.roundTrips}; final-blow windows: ${s.stats.windowsOpened}; rituals: ${s.stats.rituals}`,
    `priority: ${p.resolved} cards resolved, each after both had passed (${p.withMoreBelow} with more below); ${p.stepsPassed} steps ended by both passing; stack rituals: ${p.stackRituals}, broken by a Cancel: ${p.brokenRituals}; Ignites and Spikes that did not hit their target: ${p.missed}`,
    `new Ancients: ${p.grown} asked for by a Grow (${p.grownOverMore} over cards that still waited, ${p.heldBack} held back by an Ancient Stasis at first, ${p.outranked} times because another ritual came before it); ${p.chosen} chosen or let go by`,
    `idle players: ${s.stats.bounds.idle} silent ones checked against the bound of their waits, ${s.stats.bounds.abandon} gone ones against the abandon claim`,
    `findings: ${s.findings.length}${s.findings.length ? ` (${s.findings.map(f => `seed ${f.seed} ${f.id} at ${f.step}`).join('; ')})` : ''}`,
    `notes: ${Object.entries(s.notes).map(([id, n]) => `${id} ${n.count} (first: seed ${n.first.seed}, step ${n.first.step})`).join('; ') || 'none'}`,
    `hostile logs: ${s.hostile.cases} cases, ${s.hostile.wrong.length} wrong`,
  ].join('\n');
}
