// Auto-pass rates in whole games (retention §4.9; not a test file). In every window a
// pass answers (stack, predamage, respond, blocks) the harness records, for the player
// the game waits on:
// - `passable`: responseReasons() is empty, the whole test auto-pass uses;
// - `literal`: the player can do nothing but pass (hasNonPassAction is false), the test
//   a naive auto-pass would use;
// - `fires`: planAutoPass() would pass, its gates included (no final-blow window, no
//   missed deadline since the player last acted);
// - each reason that holds, and the reason when it is the only one.
// Players: legal's seeded games (test/legal/games.ts: `natural` leans on the moves a
// player would make, `wild` tries everything about equally) and the online fuzz games,
// by the policy of the player the window waits on.
import type { GameState } from '../../../src/types';
import type { Uid } from '../../../src/game/actions/types';
import { hasNonPassAction, responseReasons, type LegalCtx, type ResponseReason } from '../../../src/game/legal';
import { getPending } from '../../../src/game/pending';
import { planAutoPass } from '../../../src/match/online/autopass';
import { LIMITS, type MatchHead } from '../../../src/net/contract';
import { NOW, playGame, type Style } from '../../legal/games';
import type { FuzzGame } from './game';

export const WINDOW_KINDS = ['stack', 'predamage', 'respond', 'blocks'] as const;
export type WindowKind = (typeof WINDOW_KINDS)[number];
export const REASONS: readonly ResponseReason[] = [
  'spell', 'spellAfterSacrifice', 'ability', 'ritualFires', 'block', 'combatSave', 'danger', 'decision',
];

export interface KindTally {
  windows: number;
  passable: number;
  literal: number;
  fires: number;
  /** Windows in which each reason holds. */
  reasons: Record<string, number>;
  /** Windows in which it is the only reason. */
  only: Record<string, number>;
}

export interface PlayersTally {
  games: number;
  /** Moves in those games, by both players. */
  moves: number;
  kinds: Record<string, KindTally>;
}

/** Players' label (`natural`, `wild`, `fuzz:<policy>`) → tally. */
export type AutopassTally = Record<string, PlayersTally>;

const emptyKind = (): KindTally => ({ windows: 0, passable: 0, literal: 0, fires: 0, reasons: {}, only: {} });

function tallyOf(t: AutopassTally, label: string): PlayersTally {
  t[label] ??= { games: 0, moves: 0, kinds: {} };
  return t[label];
}

/** Records the window `s` (if it is one) of the player the game waits on, at `seq` of a match. */
function recordWindow(p: PlayersTally, s: GameState, seq: number, ctx: LegalCtx): void {
  const wait = getPending(s);
  if (!wait || s.winner || !(WINDOW_KINDS as readonly string[]).includes(wait.kind)) return;
  const uid = wait.actors[0];
  const k = (p.kinds[wait.kind as WindowKind] ??= emptyKind());
  const reasons = responseReasons(s, uid, ctx);
  k.windows += 1;
  if (reasons.length === 0) k.passable += 1;
  if (!hasNonPassAction(s, uid, ctx)) k.literal += 1;
  for (const r of reasons) k.reasons[r] = (k.reasons[r] ?? 0) + 1;
  if (reasons.length === 1) k.only[reasons[0]] = (k.only[reasons[0]] ?? 0) + 1;
  if (fires(s, uid, seq, ctx.now)) k.fires += 1;
}

/** Whether the auto-pass of `uid`, switched on, would pass in `s` at `seq` (a match in play, its head at `seq`). */
function fires(s: GameState, uid: Uid, seq: number, now: number): boolean {
  const head: MatchHead = { seq, by: uid, at: now, toAct: uid, h: '', na: 0, nb: 0, ws: now };
  const plan = planAutoPass({
    enabled: true, viewer: uid, limits: { maxSeq: LIMITS.maxSeq }, phase: 'playing', connected: true,
    state: s, seq, head, result: null, seenAt: now, triedSeq: null, now,
  });
  return plan.kind === 'pass';
}

/** Legal's seeded game `seed` in `style`, every window measured. */
export function measureLegalGame(t: AutopassTally, seed: number, style: Style): void {
  const states = playGame(seed, style);
  const p = tallyOf(t, style);
  p.games += 1;
  p.moves += states.length - 1;
  states.forEach((s, seq) => recordWindow(p, s, seq, NOW));
}

/** An online fuzz game, every window measured at the time it opened, under the policy of the player it waits on. */
export function measureFuzzGame(t: AutopassTally, g: FuzzGame): void {
  if (!g.online) return;
  const policies = new Set(Object.values(g.spec.policy));
  for (const policy of policies) {
    const p = tallyOf(t, `fuzz:${policy}`);
    p.games += 1;
    p.moves += g.steps.filter(step => g.spec.policy[step.by] === policy).length;
  }
  g.states.forEach((s, seq) => {
    const uid = getPending(s)?.actors[0];
    if (!uid || s.winner) return;
    const now = seq === 0 ? g.start!.at : g.steps[seq - 1].at;
    recordWindow(tallyOf(t, `fuzz:${g.spec.policy[uid]}`), s, seq, { now, online: true });
  });
}

/** Adds `b` into `a`. */
export function mergeTally(a: AutopassTally, b: AutopassTally): AutopassTally {
  for (const [label, pb] of Object.entries(b)) {
    const pa = tallyOf(a, label);
    pa.games += pb.games;
    pa.moves += pb.moves;
    for (const [kind, kb] of Object.entries(pb.kinds)) {
      const ka = (pa.kinds[kind] ??= emptyKind());
      ka.windows += kb.windows;
      ka.passable += kb.passable;
      ka.literal += kb.literal;
      ka.fires += kb.fires;
      for (const [r, n] of Object.entries(kb.reasons)) ka.reasons[r] = (ka.reasons[r] ?? 0) + n;
      for (const [r, n] of Object.entries(kb.only)) ka.only[r] = (ka.only[r] ?? 0) + n;
    }
  }
  return a;
}

/** All kinds of a players' tally together. */
export function allKinds(p: PlayersTally): KindTally {
  return Object.values(p.kinds).reduce((acc, k) => {
    acc.windows += k.windows;
    acc.passable += k.passable;
    acc.literal += k.literal;
    acc.fires += k.fires;
    for (const [r, n] of Object.entries(k.reasons)) acc.reasons[r] = (acc.reasons[r] ?? 0) + n;
    for (const [r, n] of Object.entries(k.only)) acc.only[r] = (acc.only[r] ?? 0) + n;
    return acc;
  }, emptyKind());
}

const pct = (n: number, d: number): string => (d === 0 ? '-' : `${((100 * n) / d).toFixed(1)}%`);
const top = (counts: Record<string, number>, of: number): string => {
  const [best] = Object.entries(counts).sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]));
  return best ? `${best[0]} (${pct(best[1], of)})` : '-';
};

/** The JSON of autopass-rates.json: the counts, and the rates worked out. */
export function ratesJson(t: AutopassTally, about: Record<string, unknown>): unknown {
  const rate = (k: KindTally) => ({
    ...k,
    passableRate: k.windows ? k.passable / k.windows : null,
    literalRate: k.windows ? k.literal / k.windows : null,
    firesRate: k.windows ? k.fires / k.windows : null,
  });
  const players = Object.fromEntries(Object.entries(t).sort().map(([label, p]) => [label, {
    games: p.games,
    moves: p.moves,
    windowsPerGame: p.games ? allKinds(p).windows / p.games : null,
    kinds: Object.fromEntries([...WINDOW_KINDS, 'all'].map(kind => [kind, rate(kind === 'all' ? allKinds(p) : p.kinds[kind] ?? emptyKind())])),
  }]));
  return { about, reasons: REASONS, players };
}

/** The short table for the owner, in plain words. */
export function ratesTable(t: AutopassTally): string {
  const lines = [
    '| Players | Window | Windows | Auto-pass would pass | With its gates | Literal "only a pass" | Stops it most often | Most often the only reason |',
    '|---|---|---|---|---|---|---|---|',
  ];
  for (const [label, p] of Object.entries(t).sort()) {
    for (const kind of ['all', ...WINDOW_KINDS] as const) {
      const k = kind === 'all' ? allKinds(p) : p.kinds[kind];
      if (!k || k.windows === 0) continue;
      const stopped = k.windows - k.passable;
      const b = kind === 'all' ? '**' : '';
      lines.push(`| ${kind === 'all' ? `**${label}** (${p.games} games, ${(allKinds(p).windows / Math.max(1, p.games)).toFixed(1)} windows each)` : ''} | ${b}${kind}${b} | ${k.windows} | ${pct(k.passable, k.windows)} | ${pct(k.fires, k.windows)} | ${pct(k.literal, k.windows)} | ${top(k.reasons, stopped)} | ${top(k.only, stopped)} |`);
    }
  }
  return `${lines.join('\n')}\n`;
}
