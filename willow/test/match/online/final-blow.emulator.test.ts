// FINAL BLOW over the Firebase emulators with the production rules (the owner's 0 WP
// rules, 3 Dec 2026; zero-WP plan §1, §4.0-4.3; CONTRACT.md §6-§8): two sessions play
// a real match into a final-blow window and through it, every move sent as the screen
// sends it (OnlineMatchController.act), by the player the online code names (toAct).
//
// Skipped unless FIREBASE_DATABASE_EMULATOR_HOST is set. Run by path, e.g. from willow/:
//   FIREBASE_DATABASE_EMULATOR_HOST=127.0.0.1:9100 FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9199 \
//     MATCH_CORE_PROJECT_ID=demo-scape-<yours> nice -n 19 npx vitest run test/match/online/final-blow.emulator.test.ts
// Uses one demo project: demo-scape-match-core, or the demo-scape-* project named by
// MATCH_CORE_PROJECT_ID (see emulator.ts). The tests share two players and run in
// order, one match at a time, each player's writes one after another.
//
// Rules: the generator's rules for TEST_LIMITS with maxSeq and the action budget raised
// to the production values, as the natural-end block of session.emulator.test.ts loads
// them: a game into a window takes about 100 to 750 moves. The clocks stay TEST_LIMITS'.
//
// Simulate, then execute. The deal comes from both players' random secrets, so no
// window can be written down ahead. Each test:
//  1. starts a real match through the handshake and the Ancient picks; its start state
//     S0 is then known (deriveSeed and buildStartState from the match node, as a fresh
//     client builds it);
//  2. searches S0 offline for legal moves that open the window it wants
//     (final-blow-search.ts: seeded walks, deterministic for a given S0, bounded at
//     SEARCH, at most a few seconds); a deal with no such window within the bound is
//     conceded and dealt again, at most MAX_DEALS deals. The race test wants a window
//     by who casts the last card when it is struck out (raceOf), so its winner is
//     pinned: the moves it judged (strikeOutSteps) are the moves played;
//  3. plays those moves through the two controllers, each by the player toActOf names,
//     once that player's session has applied every move before it; each move resolves
//     when it has come back from the log, and its digest must be the simulation's;
//  4. checks the window on both sides (the same state, `finalBlow` set, the striker to
//     act), plays it (a strike, a decline, or the waiting player's timeout claim),
//     simulated first, and checks the end: the claim {w, why: 'game'} on the deciding
//     move only, both outcomes final with the engine's winner and end reason, the same
//     digest log on both sides and in the simulation, a fresh replay of the whole log
//     from the match node, and no write either client made refused.
// Each test logs one line (shown with --silent=false): the deal, the window and how it
// ended.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { RulesTestEnvironment } from '@firebase/rules-unit-testing';
import type { GameState } from '../../../src/types';
import type { Uid } from '../../../src/game/actions/types';
import { answerFinalBlow } from '../../../src/game/ai';
import { CARD_DEFS } from '../../../src/game/constants';
import { getPlayerState } from '../../../src/game/engine';
import { finalBlowPlan } from '../../../src/game/finalBlow';
import { getPending, opponentOf } from '../../../src/game/pending';
import { applyAction } from '../../../src/game/reducer';
import { LIMITS, TEST_LIMITS, actionKey, type Limits } from '../../../src/net/contract';
import { type OnlineMatchSession } from '../../../src/match/online/session';
import { deriveSeed } from '../../../src/match/online/handshake';
import { buildStartState, replay, type StartState } from '../../../src/match/online/replay';
import { stateDigest, toActOf } from '../../../src/match/online/moves';
import type { MatchUpdate } from '../../../src/match/MatchController';
import { OnlineMatchController } from '../../../src/match/online/OnlineMatchController';
import { attachResilience } from '../../../src/match/online/resilience';
import {
  DB_HOST, PROJECT_ID, createPlayer, emulatorConfig, loadRules, pair, readMatch, rest, sessionFor, until, type Player,
} from './emulator';
import { movesOf } from '../../lib/log';
import { turnPlan } from '../resilience/fixtures';
import { NO_CLAIMS } from './fixtures';
import { instrument } from './instrument';
import {
  PASS, castersIn, extend, findWindow, raceOf, strikeOutSteps, type SimClock, type Simulated, type Step, type WindowPath,
} from './final-blow-search';

const LONG_GAME_LIMITS: Limits = Object.freeze({ ...TEST_LIMITS, maxSeq: LIMITS.maxSeq, maxActsPerPlayer: LIMITS.maxActsPerPlayer });
/** alice's Ancient, then bob's (as the natural-end test picks). */
const PICKS = ['smoldering_volcano', 'nest_of_swarm'] as const;
/** Deals tried per test before it fails: a deal with no wanted window within the bound is conceded. */
const MAX_DEALS = 4;
/**
 * The search's bound per deal: at most 30 walks (seeds 1..30) of at most 800 moves, each
 * trying at most 3200 moves in all. Measured offline on 3 Dec over 200 deals (S0 from 200
 * seeds, with these picks and limits), for each kind of window wanted here: a single
 * window and one the opponent cannot race in all 200; one with both players below 1 in
 * 198; a race the opponent's card ends in 196 (a 2% miss). A search took at most 3.9 s
 * (30 walks that find nothing, about 0.12 s each). All MAX_DEALS deals miss for that
 * race in about 2 runs in 10 million (4 in a million at 4.5%, the 95% upper bound of its
 * miss rate), and less often for the other kinds.
 * A race the striker's card ends (it casts again after the opponent's last answer) has
 * no test: it misses 46.5% of deals within 30 walks and 18.5% within 80 (up to 11 s), so
 * missing less than once in 100,000 runs would take 16 deals of 30 walks (about 65 s of
 * search) or 7 of 80 (about 75 s).
 */
const SEARCH = { walks: 30, maxMoves: 800 } as const;
const quiet = { warn: () => {}, info: () => {} };

/** The game as two clients play it. */
interface Live {
  readonly mid: string;
  readonly a: OnlineMatchController;
  readonly b: OnlineMatchController;
  /** Writes each instrumented client had refused: alice's, then bob's. */
  readonly refused: readonly [string[], string[]];
  readonly start: StartState;
  /** The simulation's clock: log seq 0 at S0's server time. */
  readonly clock: SimClock;
  /** Which deal of the test this is (1-based). */
  readonly deal: number;
}

const strikerOf = (w: GameState): Uid => w.finalBlow!.uid;

/**
 * Whether the striker's opponent would race in this window: after the striker's plan
 * (finalBlowPlan's actions) and its pass, answerFinalBlow has a card for it.
 */
function opponentRaces(window: GameState): boolean {
  const striker = strikerOf(window);
  const plan = finalBlowPlan(window, striker);
  if (!plan) return false;
  let s = window;
  for (const action of [...plan.actions, PASS]) {
    const r = applyAction(s, striker, action, { now: 0, online: true });
    if (!r.ok) return false;
    s = r.state;
  }
  return answerFinalBlow(s, opponentOf(s, striker)) !== null;
}

/**
 * The window struck out, simulated from `path` through prepareMove: strikeOutSteps'
 * moves (the striker's plan and pass, then answerFinalBlow for the opponent and
 * chooseFinalBlow for the striker whenever priority comes back, until the game ends).
 * They are the moves raceOf judged when the search accepted this window.
 */
function strikeOut(path: Simulated, clock: SimClock): Simulated {
  return extend(path, strikeOutSteps(path.states[path.states.length - 1]), clock);
}

describe.skipIf(!DB_HOST)(`FINAL BLOW over the emulators, production rules (${PROJECT_ID})`, () => {
  let env: RulesTestEnvironment | null = null;
  let alice: Player;
  let bob: Player;
  const limits: Limits = LONG_GAME_LIMITS;
  const open: OnlineMatchController[] = [];
  const stops: Array<() => void> = [];

  const nameOf = (uid: string) => (uid === alice.uid ? 'alice' : uid === bob.uid ? 'bob' : uid);
  const ctlOf = (live: Live, uid: Uid) => (uid === alice.uid ? live.a : live.b);

  /** Resolves once `ready()` holds, looked at now and on every change of the sessions (a slow poll as a backstop). */
  function whenTrue(what: string, sessions: OnlineMatchSession[], ready: () => boolean, ms = 15_000): Promise<void> {
    if (ready()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let settled = false;
      const offs: Array<() => void> = [];
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(poll);
        for (const off of offs) off();
        if (err) reject(err);
        else resolve();
      };
      const look = () => {
        if (ready()) finish();
      };
      const timer = setTimeout(() => finish(new Error(`timed out waiting for ${what}`)), ms);
      const poll = setInterval(look, 100);
      for (const s of sessions) offs.push(s.onChange(look));
    });
  }

  /** Both sessions have applied the log up to the head, and agree on it. Returns that seq. */
  async function inSync(sA: OnlineMatchSession, sB: OnlineMatchSession): Promise<number> {
    const synced = () => {
      const n = sA.seq();
      return n >= 0 && sB.seq() === n && sA.head()?.seq === n && sB.head()?.seq === n;
    };
    await whenTrue('both sessions at the head', [sA, sB], synced);
    return sA.seq();
  }

  /**
   * Pairs alice with bob, runs both sessions (over instrumented clients) through the
   * handshake and the picks, sent through the controllers as the screen's Ancient
   * picker sends them, and rebuilds S0 from the match node as a fresh client would.
   */
  async function startMatch(deal: number): Promise<Live> {
    const mid = await pair(alice, bob);
    const wA = instrument(alice.client);
    const wB = instrument(bob.client);
    const sA = sessionFor(alice, mid, limits, { client: wA.client });
    const sB = sessionFor(bob, mid, limits, { client: wB.client });
    await Promise.all([sA.start(), sB.start()]);
    const [a, b] = await Promise.all([sA, sB].map((s) => OnlineMatchController.whenReady(s, NO_CLAIMS)));
    if (!a || !b) throw new Error('no controller');
    open.push(a, b);
    expect(await a.act({ t: 'selectAncient', defId: PICKS[0] })).toMatchObject({ ok: true });
    // bob picks once he has seen alice's pick, so his pick carries the start marker.
    await until('bob sees alice\'s pick', () => !!sB.setup().anc?.[alice.uid]);
    expect(await b.act({ t: 'selectAncient', defId: PICKS[1] })).toMatchObject({ ok: true });
    await until('both playing', () => [sA.phase, sB.phase], (ps) => ps.every((p) => p === 'playing'));
    expect(await inSync(sA, sB)).toBe(0);
    const m = await readMatch(mid);
    const seed = await deriveSeed(m.setup!.r![m.meta.a].s, m.setup!.r![m.meta.b].s, mid);
    const start = buildStartState({ mid, meta: m.meta, seed, picks: m.setup!.anc!, limits });
    if (!start.ok) throw new Error(start.reason);
    expect(a.state).toEqual(start.state);
    expect(b.state).toEqual(start.state);
    expect(m.head).toMatchObject({ seq: 0, toAct: start.toAct, h: start.digest });
    return { mid, a, b, refused: [wA.refused, wB.refused], start, clock: { mid, seq: 0, at: start.at }, deal };
  }

  async function closeAll(): Promise<void> {
    for (const stop of stops.splice(0)) stop();
    for (const c of open.splice(0)) {
      await c.session.dispose();
      c.dispose();
    }
  }

  /**
   * A match whose deal has a wanted window within the bound: at most MAX_DEALS deals,
   * each searched offline from its S0. A deal without one is conceded and left.
   */
  async function dealWithWindow(want: string, accept: (w: GameState) => boolean): Promise<{ live: Live; path: WindowPath }> {
    for (let deal = 1; deal <= MAX_DEALS; deal++) {
      const live = await startMatch(deal);
      const path = findWindow(live.start.state, { mid: live.mid, at: live.start.at, ...SEARCH, accept });
      if (path) return { live, path };
      console.log(`[final-blow] deal ${deal}: no ${want} window within ${SEARCH.walks} walks; conceded`);
      expect((await live.a.act({ t: 'concede' })).ok).toBe(true);
      await whenTrue('the concession final', [live.a.session, live.b.session],
        () => live.a.session.outcome.kind === 'final' && live.b.session.outcome.kind === 'final');
      await closeAll();
    }
    throw new Error(`no ${want} final-blow window within the bound in ${MAX_DEALS} deals`);
  }

  /**
   * Plays sim.steps[from..to) through the controllers. Each move goes to the player
   * toActOf names, once that player's session has applied every move before it and
   * holds the same head (act() guards a step move with the session's seq), and is sent
   * with act() as the screen sends it. act() resolves once the move has come back from
   * the log and been applied: its state's digest must be the simulation's.
   */
  async function execute(live: Live, sim: Simulated, from: number, to: number): Promise<void> {
    for (let i = from; i < to; i++) {
      const { by, action } = sim.steps[i];
      const c = ctlOf(live, by);
      const s = c.session;
      await whenTrue(`${nameOf(by)} at seq ${i}`, [s], () => s.seq() === i && s.head()?.seq === i);
      expect([toActOf(c.state), s.head()!.toAct], `seq ${i + 1}`).toEqual([by, by]);
      const r = await c.act(action);
      if (!r.ok) throw new Error(`seq ${i + 1}: ${nameOf(by)} ${JSON.stringify(action)} was not accepted: ${r.reason}`);
      expect(stateDigest(r.state), `seq ${i + 1}`).toBe(sim.writes[i].h);
    }
  }

  /**
   * Plays the moves into the window, then checks it on both sides: the simulation's
   * state, `finalBlow` set, the striker the only player to act, and no claim yet.
   */
  async function intoWindow(live: Live, path: WindowPath): Promise<GameState> {
    const n = path.steps.length;
    const window = path.states[n];
    const striker = strikerOf(window);
    await execute(live, path, 0, n);
    expect(await inSync(live.a.session, live.b.session)).toBe(n);
    expect(live.a.state).toEqual(live.b.state);
    for (const c of [live.a, live.b]) {
      expect(stateDigest(c.state)).toBe(path.writes[n - 1].h);
      expect(c.state.finalBlow).toEqual(window.finalBlow);
      expect([c.state.winner, c.state.stack.length, c.state.priorityPlayer]).toEqual([undefined, 0, striker]);
      expect([toActOf(c.state), c.session.head()!.toAct]).toEqual([striker, striker]);
      expect(getPending(c.state)).toEqual({ kind: 'finalBlow', actors: [striker] });
    }
    // The move that opened the window carried no claim.
    expect(path.writes.filter((w) => w.claim)).toEqual([]);
    const m = await readMatch(live.mid);
    expect(m.head).toMatchObject({ seq: n, toAct: striker, h: path.writes[n - 1].h });
    expect(m.result).toBeUndefined();
    return window;
  }

  /**
   * The checks every window ends with, after the deciding move: the claim on it alone,
   * both outcomes final with the engine's winner and end reason, the digest logs, a
   * fresh replay of the whole log, and no refused write.
   */
  async function checkEnd(live: Live, sim: Simulated, want: { winner: Uid; endReason: string }): Promise<GameState> {
    const n = sim.steps.length;
    const end = sim.states[n];
    expect([end.winner, end.endReason]).toEqual([want.winner, want.endReason]);
    // Only the deciding move claims, and its claim names the engine's winner.
    expect(sim.writes.slice(0, -1).filter((w) => w.claim)).toEqual([]);
    expect(sim.writes[n - 1]).toMatchObject({ toAct: '', claim: { w: want.winner, why: 'game' } });
    const [sA, sB] = [live.a.session, live.b.session];
    await whenTrue('both outcomes final', [sA, sB], () => sA.outcome.kind === 'final' && sB.outcome.kind === 'final');
    expect(await inSync(sA, sB)).toBe(n);
    for (const c of [live.a, live.b]) {
      expect(c.session.outcome).toEqual({ kind: 'final', w: want.winner, why: 'game' });
      expect([c.state.winner, c.state.endReason, c.state.finalBlow]).toEqual([want.winner, want.endReason, undefined]);
      expect(stateDigest(c.state)).toBe(sim.writes[n - 1].h);
    }
    expect(live.a.state).toEqual(live.b.state);
    const digests = [live.start.digest, ...sim.writes.map((w) => w.h)];
    expect(sA.digestLog()).toEqual(digests);
    expect(sB.digestLog()).toEqual(digests);

    // The match node: the claim rode on move n, and the player who did not write it confirmed.
    const m = await readMatch(live.mid);
    const decider = m.meta[m.actions![actionKey(n)].by];
    expect(decider).toBe(sim.steps[n - 1].by);
    expect(m.head).toMatchObject({ seq: n, toAct: '', h: sim.writes[n - 1].h });
    expect(m.result!.claim).toMatchObject({ w: want.winner, why: 'game', by: decider, seq: n, h: m.head!.h });
    expect(Object.keys(m.result!.ok ?? {})).toEqual([opponentOf(end, decider)]);
    expect(m.actions![actionKey(n + 1)]).toBeUndefined();

    // A fresh replay of the whole log from the match node reaches the same state and head digest.
    const seed = await deriveSeed(m.setup!.r![m.meta.a].s, m.setup!.r![m.meta.b].s, live.mid);
    const s0 = buildStartState({ mid: live.mid, meta: m.meta, seed, picks: m.setup!.anc!, limits });
    if (!s0.ok) throw new Error(s0.reason);
    const r = replay(s0.state, m.actions, { limits, head: m.head, claim: m.result!.claim });
    expect(r.finding).toBeNull();
    expect([r.ok, r.seq]).toEqual([true, n]);
    expect(r.state).toEqual(live.a.state);
    expect(r.digests).toEqual(digests);
    expect(r.digests[n]).toBe(m.head!.h);

    // Every write either client made was accepted by the rules.
    expect(live.refused).toEqual([[], []]);
    await until('holds released', () => alice.holds === 0 && bob.holds === 0);
    return end;
  }

  /** How a stretch of moves reads in the report line. */
  function describeMoves(steps: readonly Step[], before: readonly GameState[]): string {
    return steps.map((st, i) => {
      const who = nameOf(st.by);
      const a = st.action;
      if (a.t === 'sacrificeLandscape') return `${who} harvests`;
      if (a.t === 'playCard') {
        const card = getPlayerState(before[i], st.by).hand.find((c) => c.id === a.cardId);
        return `${who} casts ${CARD_DEFS[card?.defId ?? '']?.name ?? a.cardId}`;
      }
      return `${who} ${a.t}`;
    }).join(', ');
  }

  /** The report line's start: the deal and the window. */
  function windowLine(live: Live, path: WindowPath): string {
    const n = path.steps.length;
    const w = path.states[n];
    const striker = strikerOf(w);
    const opp = opponentOf(w, striker);
    const wp = (uid: Uid) => getPlayerState(w, uid).willPower;
    return `deal ${live.deal}, window after ${n} moves (walk ${path.seed}; opened by `
      + `${describeMoves(path.steps.slice(-1), path.states.slice(n - 1))}): striker ${nameOf(striker)} at ${wp(striker)} WP, `
      + `${nameOf(opp)} at ${wp(opp)} WP, both ${w.finalBlow!.both}`;
  }

  beforeAll(async () => {
    env = await loadRules(LONG_GAME_LIMITS);
    await rest('', 'PUT', null);
    const config = emulatorConfig();
    alice = await createPlayer(config, 'alice', undefined);
    bob = await createPlayer(config, 'bob', null);
  }, 60_000);

  afterEach(async () => {
    await closeAll();
  });

  afterAll(async () => {
    await closeAll();
    await alice?.close();
    await bob?.close();
    await env?.cleanup();
  });

  it('a striker who strikes and wins: its plan and its pass over the network, the opponent passes, and its last card wins by finalBlow', async () => {
    const { live, path } = await dealWithWindow('strike', (w) => !w.finalBlow!.both && !opponentRaces(w));
    const window = await intoWindow(live, path);
    const striker = strikerOf(window);
    const n = path.steps.length;
    const sim = strikeOut(path, live.clock);
    // The plan, the striker's pass, the opponent's pass: nothing else.
    const plan = finalBlowPlan(window, striker)!;
    expect(sim.steps.slice(n)).toEqual([
      ...plan.actions.map((action) => ({ by: striker, action })),
      { by: striker, action: PASS },
      { by: opponentOf(window, striker), action: PASS },
    ]);
    await execute(live, sim, n, sim.steps.length);
    await checkEnd(live, sim, { winner: striker, endReason: 'finalBlow' });
    console.log(`[final-blow] strike: ${windowLine(live, path)}; then ${describeMoves(sim.steps.slice(n), sim.states.slice(n))}: `
      + `${nameOf(striker)} wins by finalBlow`);
  }, 150_000);

  it('the opponent races and its card ends last: its answer over the network, priority back to the striker, and the opponent\'s last card wins by finalBlow', async () => {
    const { live, path } = await dealWithWindow('race the opponent ends', (w) => !w.finalBlow!.both && raceOf(w) === 'opponent last');
    const window = await intoWindow(live, path);
    const striker = strikerOf(window);
    const opponent = opponentOf(window, striker);
    const n = path.steps.length;
    const sim = strikeOut(path, live.clock);
    // The race as pinned: the opponent casts, and the last card cast is the opponent's.
    const casters = castersIn(sim.steps.slice(n));
    expect(casters).toContain(opponent);
    expect(casters[casters.length - 1]).toBe(opponent);
    // The last card wins, not the striker: the opponent, by finalBlow (the striker's blows take it below 1).
    const end = sim.states[sim.states.length - 1];
    expect([end.winner, end.endReason]).toEqual([opponent, 'finalBlow']);
    await execute(live, sim, n, sim.steps.length);
    await checkEnd(live, sim, { winner: opponent, endReason: 'finalBlow' });
    console.log(`[final-blow] race, opponent last: ${windowLine(live, path)}; then `
      + `${describeMoves(sim.steps.slice(n), sim.states.slice(n))}: ${nameOf(opponent)} wins by finalBlow`);
  }, 150_000);

  it('a striker who declines: its pass on the empty window stack ends the game for the opponent, by life', async () => {
    const { live, path } = await dealWithWindow('single', (w) => !w.finalBlow!.both);
    const window = await intoWindow(live, path);
    const striker = strikerOf(window);
    const opponent = opponentOf(window, striker);
    const sim = extend(path, [{ by: striker, action: PASS }], live.clock);
    await execute(live, sim, path.steps.length, sim.steps.length);
    await checkEnd(live, sim, { winner: opponent, endReason: 'life' });
    console.log(`[final-blow] decline: ${windowLine(live, path)}; then ${nameOf(striker)} passes: ${nameOf(opponent)} wins by life`);
  }, 150_000);

  it('a striker who idles: the waiting player\'s resilience claims the finalBlow timeout a grace after the striker\'s time is up, which declines', async () => {
    const { live, path } = await dealWithWindow('single', (w) => !w.finalBlow!.both);
    const window = await intoWindow(live, path);
    const striker = strikerOf(window);
    const opponent = opponentOf(window, striker);
    const n = path.steps.length;
    // Both clients run the striker's finalBlow wait.
    for (const c of [live.a, live.b]) expect(c.state.deadline).toMatchObject({ kind: 'finalBlow', actors: [striker] });
    const waiting = ctlOf(live, opponent);
    const due = waiting.state.deadline!.at;
    // The claim is simulated on the client's own state, whose clocks are of the server's times. At MOVE_MS
    // a move the path's game clocks have run out long ago, and the striker would lose on time.
    const played = { ...path, states: [...path.states.slice(0, n), waiting.state] };
    const sim = extend(played, [{ by: opponent, action: { t: 'claimTimeout' } }], live.clock);
    const seen: MatchUpdate[] = [];
    stops.push(waiting.subscribe((u) => seen.push(u)));
    // The production claim: the waiting player's resilience, attached to its session now,
    // claims once the striker's turn clock and extra time are over, and the grace.
    const resilience = attachResilience(waiting.session, {
      client: (opponent === alice.uid ? alice : bob).client, visibility: null, logger: quiet,
    });
    stops.push(() => resilience.dispose());
    expect(turnPlan(waiting.session)).toMatchObject({ seq: n, pending: striker, kind: 'finalBlow', mine: false, autoClaim: 'waiting' });
    await whenTrue('the timeout claim applied', [waiting.session], () => waiting.session.seq() === n + 1);
    const end = await checkEnd(live, sim, { winner: opponent, endReason: 'life' });
    expect(end.timeouts?.[striker]).toBe(1);
    const m = await readMatch(live.mid);
    const [last, claim] = movesOf(m.meta, m.actions).slice(n - 1);
    expect(claim).toMatchObject({ n: n + 1, by: opponent, t: 'claimTimeout' });
    const waited = claim.at - last.at;
    expect(claim.at - due).toBeGreaterThanOrEqual(limits.turnGraceMs);
    const claimed = seen.find((u) => u.move?.action.t === 'claimTimeout');
    expect(claimed?.events.filter((e) => e.k !== 'log')).toEqual([
      { k: 'timeout', uid: striker, kind: 'finalBlow' },
      { k: 'gameOver', winner: opponent, why: 'life' },
    ]);
    console.log(`[final-blow] timeout: ${windowLine(live, path)}; then ${nameOf(opponent)} claims the timeout ${waited} ms later: `
      + `${nameOf(opponent)} wins by life`);
  }, 150_000);

  it('a window opened with both players below 1: the striker strikes, and the last card on the stack wins by finalBlow', async () => {
    const { live, path } = await dealWithWindow('both', (w) => w.finalBlow!.both);
    const window = await intoWindow(live, path);
    const striker = strikerOf(window);
    const opponent = opponentOf(window, striker);
    expect([getPlayerState(window, striker).willPower, getPlayerState(window, opponent).willPower]).toEqual([0, 0]);
    const n = path.steps.length;
    const sim = strikeOut(path, live.clock);
    const end = sim.states[sim.states.length - 1];
    const lastCast = sim.steps.filter((st) => st.action.t === 'playCard').pop()!;
    expect(end.winner).toBe(lastCast.by);
    await execute(live, sim, n, sim.steps.length);
    await checkEnd(live, sim, { winner: lastCast.by, endReason: 'finalBlow' });
    console.log(`[final-blow] both: ${windowLine(live, path)}; then ${describeMoves(sim.steps.slice(n), sim.states.slice(n))}: `
      + `${nameOf(end.winner!)} wins by finalBlow`);
  }, 150_000);
});
