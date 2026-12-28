// A part of the arena's games (arena.mjs): node --import ./hooks.mjs play.ts '<json>'. One line of JSON comes out.
import { ANCIENTS } from '../../src/game/constants';
import { createInitialGameState } from '../../src/game/engine';
import { willowsMoves } from '../../src/game/ai';
import { getPending } from '../../src/game/pending';
import { applyAction } from '../../src/game/reducer';
import { SETTINGS, lookAhead, type Settings } from '../../src/game/lookahead';
import type { GameState } from '../../src/types';
import { OPPONENTS, type Policy } from './opponents';

export interface Part { foe: string; from: number; games: number; seconds: number; level: 'strong' | 'normal'; settings?: Partial<Settings>; /** The longest she may think about one move, in milliseconds. */ limit?: number }
export interface Result { games: number; won: number; stuck: number; refused: number; turns: number; switched: number; asked: number; ms: number[] }

const WILLOW = 'wilWWWWWWWWWWWWWWWWWWWWWWWWW';
const FOE = 'foeFFFFFFFFFFFFFFFFFFFFFFFFF';
const CTX = { now: 1_766_000_000_000, online: false };

/** The same numbers for the same deal (mulberry32). */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function deal(n: number): { state: GameState; first: string } {
  const random = seeded(n * 7919 + 13);
  Math.random = random;
  const seed = Array.from({ length: 32 }, () => Math.floor(random() * 16).toString(16)).join('');
  const [p1, p2] = n % 2 === 0 ? [WILLOW, FOE] : [FOE, WILLOW];
  let state = createInitialGameState(`-arena${n}`, p1, p2, { seed, now: CTX.now });
  for (const uid of [p1, p2]) {
    const r = applyAction(state, uid, { t: 'selectAncient', defId: ANCIENTS[Math.floor(random() * ANCIENTS.length)] }, CTX);
    if (!r.ok) throw new Error(r.reason);
    state = r.state;
  }
  return { state, first: p1 };
}

function play({ foe, from, games, seconds, level, settings, limit = Infinity }: Part): Result {
  const all: Settings = { ...SETTINGS, ...settings };
  const out: Result = { games: 0, won: 0, stuck: 0, refused: 0, turns: 0, switched: 0, asked: 0, ms: [] };
  const willow: Policy = (state, uid) => {
    const own = willowsMoves(state, uid);
    if (level === 'normal') return own;
    const start = performance.now();
    const run = lookAhead(state, uid, own, all);
    let step = run.next();
    while (!step.done && performance.now() - start < limit) step = run.next();
    const moves = step.value;
    const ms = performance.now() - start;
    if (ms > 1) out.ms.push(Math.round(ms));
    out.asked += 1;
    if (moves !== own) out.switched += 1;
    return moves;
  };
  const other = OPPONENTS[foe];
  const end = Date.now() + seconds * 1000;
  for (let n = from; n < from + games && Date.now() < end; n++) {
    let { state } = deal(n);
    let moves = 0;
    while (!state.winner && moves < 4000) {
      const uid = getPending(state)?.actors[0];
      if (!uid) break;
      let made = 0;
      for (const move of (uid === WILLOW ? willow : other)(state, uid)) {
        if (made > 0 && !getPending(state)?.actors.includes(uid)) break;
        const r = applyAction(state, uid, move, CTX);
        if (!r.ok) {
          if (uid === WILLOW && made === 0) out.refused += 1;
          break;
        }
        state = r.state;
        made += 1;
        if (state.winner) break;
      }
      if (made === 0) {
        const r = applyAction(state, uid, { t: 'claimTimeout' }, CTX);
        if (!r.ok) break;
        state = r.state;
      }
      moves += Math.max(1, made);
    }
    out.games += 1;
    out.turns += state.turnNumber;
    if (!state.winner) out.stuck += 1;
    else if (state.winner === WILLOW) out.won += 1;
  }
  return out;
}

console.log(JSON.stringify(play(JSON.parse(process.argv[2]) as Part)));
