// A match rebuilt in Node from an owner read, with the app's own modules: the joint
// seed from the two reveals, S0 from the picks, then the log replayed with every check
// (CONTRACT.md §6.4, §6.6). The suites use it to read what happened in a match (end
// reason, timeouts) and, as a modified client would, to compute the state a forged move
// starts from. Not a test file.
import type { GameState } from '../../../src/types';
import type { GameEvent } from '../../../src/game/events.ts';
import type { Limits, MatchNode } from '../../../src/net/contract.ts';
import { deriveSeed } from '../../../src/match/online/handshake.ts';
import { buildStartState, replay, type ReplayResult, type StartState } from '../../../src/match/online/replay.ts';

export interface Rebuilt {
  readonly start: StartState;
  readonly replayed: ReplayResult;
  /** The state after the last entry (replayed.state). */
  readonly state: GameState;
}

/** Rebuilds `m` (matches/{mid} as read) up to its last entry, checking the head and the claim. */
export async function rebuild(mid: string, m: MatchNode, limits: Limits): Promise<Rebuilt> {
  const reveals = m.setup?.r ?? {};
  const ra = reveals[m.meta.a];
  const rb = reveals[m.meta.b];
  if (!ra || !rb) throw new Error(`match ${mid}: both reveals are needed`);
  const seed = await deriveSeed(ra.s, rb.s, mid);
  const start = buildStartState({ mid, meta: m.meta, seed, picks: m.setup?.anc ?? {}, limits });
  if (!start.ok) throw new Error(`match ${mid}: ${start.reason}`);
  const replayed = replay(start.state, m.actions ?? {}, {
    startAt: start.at,
    limits,
    head: m.head ?? null,
    claim: m.result?.claim ?? null,
  });
  return { start, replayed, state: replayed.state };
}

/** Every event of a kind, with the seq of the move that raised it. */
export function eventsOf<K extends GameEvent['k']>(r: ReplayResult, k: K): Array<Extract<GameEvent, { k: K }> & { seq: number }> {
  return r.events.flatMap((list, i) => list
    .filter((e): e is Extract<GameEvent, { k: K }> => e.k === k)
    .map((e) => ({ ...e, seq: r.moves[i].seq })));
}
