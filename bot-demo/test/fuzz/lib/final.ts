// The checks that need the whole game (not a test file): the replay of the log, the
// same game played twice, nothing accepted after the end, and the AFK bound of a
// player who does nothing at all.
import type { GameState } from '../../../src/types';
import type { GameAction, Uid } from '../../../src/game/actions/types';
import { applyAction } from '../../../src/game/reducer';
import { createInitialGameState } from '../../../src/game/engine';
import { enumerateActions } from '../../../src/game/legal';
import { actionEntries, actionKey } from '../../../src/net/contract';
import { buildStartState, replay } from '../../../src/match/online/replay';
import { stateDigest } from '../../../src/match/online/moves';
import type { FuzzGame } from './game';
import { T0, other, show } from './model';
import { abandonAt } from './play';

/**
 * The online log, replayed by replay() from buildStartState as a fresh client would
 * (CONTRACT §6.6), with the head and the claim: no finding, every digest the writers
 * signed, and the very state the game reached.
 */
function checkReplay(g: FuzzGame): void {
  if (!g.online || !g.start) return;
  const r = replay(g.start.state, g.entries, { startAt: g.start.at, limits: g.limits!, head: g.head, claim: g.claim });
  const n = g.steps.length;
  if (!r.ok || r.finding) {
    g.violate('replay', `the honest log fails its replay: ${show(r.finding)}`, r.finding?.seq ?? n);
    return;
  }
  if (r.seq !== n) g.violate('replay', `replayed ${r.seq} of ${n} entries`, r.seq);
  for (let i = 0; i <= Math.min(n, r.seq); i++) {
    const live = i === 0 ? g.start.digest : g.entries[actionKey(i)].h;
    if (r.digests[i] !== live || stateDigest(g.states[i]) !== live) {
      g.violate('replay', `digest ${r.digests[i]} replayed at seq ${i}, ${live} signed, ${stateDigest(g.states[i])} live`, i);
      return;
    }
  }
  if (JSON.stringify(r.state) !== JSON.stringify(g.state)) g.violate('replay', 'the replayed state differs from the live one', n);
  // The same log as [n, entry] pairs, in any order, replays the same.
  const shuffled = actionEntries(g.entries).reverse();
  const r2 = replay(g.start.state, shuffled, { startAt: g.start.at, limits: g.limits! });
  if (!r2.ok || r2.seq !== n || r2.digests[n] !== r.digests[n]) g.violate('replay', 'the log as unordered pairs replays differently', n);
}

/** The start again, from the same inputs. */
function restart(g: FuzzGame): GameState {
  const spec = g.spec;
  if (g.online) {
    const s = buildStartState({ mid: spec.mid, meta: { a: spec.a, b: spec.b, at: T0 }, seed: spec.matchSeed, picks: spec.picks, limits: g.limits! });
    if (!s.ok) throw new Error(s.reason);
    return s.state;
  }
  let s = createInitialGameState(spec.mid, spec.a, spec.b, 100, 100, { seed: spec.matchSeed, now: T0 });
  for (const uid of [spec.a, spec.b]) {
    const r = applyAction(s, uid, { t: 'selectAncient', defId: spec.picks[uid].d }, { now: spec.picks[uid].at, online: false });
    if (!r.ok) throw new Error(r.reason);
    s = r.state;
  }
  return s;
}

/** The same seed and the same actions give the same state at every step (the whole state: clock fields too). */
function checkDeterminism(g: FuzzGame): void {
  let s = restart(g);
  if (JSON.stringify(s) !== JSON.stringify(g.states[0])) {
    g.violate('determinism', 'the start differs the second time', 0);
    return;
  }
  for (let i = 0; i < g.steps.length; i++) {
    const step = g.steps[i];
    const r = applyAction(s, step.by, step.action, { now: step.at, online: g.online });
    if (!r.ok || JSON.stringify(r.state) !== JSON.stringify(g.states[i + 1])) {
      g.violate('determinism', `step ${i + 1} (${show(step.action)}) gives ${r.ok ? 'another state' : r.reason} the second time`, i + 1);
      return;
    }
    s = r.state;
  }
}

const ANY_TIME: readonly GameAction[] = [{ t: 'concede' }, { t: 'claimTimeout' }, { t: 'claimAbandon' }, { t: 'passPriority' }, { t: 'advancePhase' }];

/** After the winner, nothing is accepted: no move, no concede, no claim, by either player, at any time (CONTRACT §6.6 step 3). */
function checkAfterEnd(g: FuzzGame): void {
  const s = g.state;
  if (!s.winner) return;
  for (const uid of [s.player1, s.player2]) {
    for (const a of [...enumerateActions(s, uid), ...ANY_TIME]) {
      for (const now of [g.lastAt, g.lastAt + 3_600_000]) {
        const r = applyAction(s, uid, a, { now, online: g.online });
        if (r.ok) {
          g.violate('ended', `${show(a)} by ${uid} accepted after ${s.winner} won (${s.endReason})`);
          return;
        }
      }
    }
  }
}

/**
 * A player who does nothing at all, and whose client claims nothing, loses by AFK at the
 * latest when the window ends that began with the first turn of their own after they
 * stopped (CONTRACT §6.8). The opponent claims each timeout as soon as the rules allow;
 * the last claims fall due together when the window ends, so the bound allows them 50 ms.
 */
function checkIdleBound(g: FuzzGame): void {
  const idle = g.spec.idle;
  if (!g.online || !idle || idle.kind !== 'silent' || g.idleWindowAt === null) return;
  g.stats.bounds.afk += 1;
  const bound = g.idleWindowAt + g.limits!.windowMs + 50;
  const s = g.state;
  const endAt = g.steps.length > 0 ? g.steps[g.steps.length - 1].at : g.lastAt;
  const opponent: Uid = other(s, idle.who);
  const why = s.winner ? `ended as ${s.endReason} (winner ${s.winner === opponent ? 'the opponent' : 'the silent player'})` : 'still runs';
  const lostInTime = s.winner === opponent && s.endReason === 'afk' && endAt <= bound;
  const endedFirst = !!s.winner && s.endReason !== 'afk' && endAt <= bound;
  if (!lostInTime && !endedFirst && endAt > bound) {
    g.violate('afk-bound', `${idle.who} did nothing from ${g.idleSince}; the window of its first own turn after that began at ${g.idleWindowAt}; ${endAt - g.idleWindowAt} ms later the game ${why} (bound ${g.limits!.windowMs} ms)`);
  }
}

/** A player whose connection is gone loses by abandon when the opponent claims it, unless the game ended first. */
function checkAbandon(g: FuzzGame): void {
  const idle = g.spec.idle;
  if (!g.online || !idle || idle.kind !== 'gone' || g.idleSince === null) return;
  const s = g.state;
  g.stats.bounds.abandon += 1;
  const due = abandonAt(g);
  const endAt = g.steps.length > 0 ? g.steps[g.steps.length - 1].at : g.lastAt;
  if (endAt > due && !(s.winner && s.endReason === 'abandon' && s.winner === other(s, idle.who))) {
    g.violate('abandon', `${idle.who} left at ${g.idleSince}; at ${endAt} the game ${s.winner ? `ended as ${s.endReason}` : 'still runs'}, the claim was due at ${due}`);
  }
}

export function finalChecks(g: FuzzGame): void {
  checkAbandon(g);
  checkReplay(g);
  checkDeterminism(g);
  checkAfterEnd(g);
  checkIdleBound(g);
}
