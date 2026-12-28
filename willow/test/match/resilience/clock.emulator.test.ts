// The players' clocks on the emulators with the REAL rules (game/clock.ts, CONTRACT.md §4.7, §6.6, §6.8):
// matches in which somebody's time runs out. The player's own client claims it, or the waiting player's
// client after the grace. Both clients agree on what comes of it, and they work the same clocks out of the
// log to the millisecond, as does one that joins later.
//
// Skipped unless FIREBASE_DATABASE_EMULATOR_HOST is set. Run by path, e.g. from willow/:
//   FIREBASE_DATABASE_EMULATOR_HOST=127.0.0.1:9100 FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9199 \
//     nice -n 19 npx vitest run test/match/resilience/clock.emulator.test.ts
// Uses this folder's project only (demo-scape-match-res, or MATCH_RES_PROJECT_ID), with the generator's
// rules for TEST_LIMITS: a turn clock of 2 s in either player's turn, which starts 0.2 s after the game
// asks, extra time of 1 s, a loss after 5 s without an answer, and a grace of 1 s. The last block loads
// the rules with a game clock of 3.8 s in place of a minute. The tests share two players and run in order.
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { GameState, PlayerClock } from '../../../src/types';
import type { AncientId, GameAction, Uid } from '../../../src/game/actions/types';
import { ADDED, timeUp } from '../../../src/game/clock';
import { getPlayerState } from '../../../src/game/engine';
import { TEST_LIMITS as L, actionKey, type Limits, type MatchNode } from '../../../src/net/contract';
import type { OnlineMatchSession } from '../../../src/match/online/session';
import { toActOf } from '../../../src/match/online/moves';
import { attachResilience, type Resilience } from '../../../src/match/online/resilience';
import { movesOf, type StoredMove } from '../../lib/log';
import { quietLog } from './fixtures';
import {
  DB_HOST, claimsOf, createPlayer, emulatorConfig, loadRules, pair, readMatch, rest, sessionFor, until, type Claim, type Player,
} from './emulator';

/** Network and timer slack for "about this long after" checks on a local emulator. */
const SLACK_MS = 900;
/** How far a client's estimate of the server's clock may be off. */
const CLOCK_MS = 100;
const PASS: GameAction = { t: 'passPriority' };

describe.skipIf(!DB_HOST)('the clocks on the emulators', () => {
  let alice: Player;
  let bob: Player;
  /** What the rules and both clients go by. */
  let limits: Limits = L;
  const sessions: OnlineMatchSession[] = [];
  const attached: Resilience[] = [];

  const session = (p: Player, mid: string) => {
    const s = sessionFor(p, mid, limits);
    sessions.push(s);
    return s;
  };
  /** `s` claims from now on, as in the match screen. A client without this says nothing by itself. */
  const attach = (s: OnlineMatchSession, p: Player) => {
    const r = attachResilience(s, { client: p.client, visibility: null, logger: quietLog() });
    attached.push(r);
    return r;
  };

  async function inSync(a: OnlineMatchSession, b: OnlineMatchSession): Promise<number> {
    const [n] = await until(
      'both sessions at the head',
      () => [a.seq(), b.seq(), a.head()?.seq ?? -1, b.head()?.seq ?? -1],
      ([x, y, hx, hy]) => x >= 0 && x === y && x === hx && y === hy,
    );
    return n;
  }

  interface Match {
    readonly mid: string;
    /** Who acts first, and who waits. */
    readonly P: Player;
    readonly W: Player;
    readonly sP: OnlineMatchSession;
    readonly sW: OnlineMatchSession;
    /** The state after each move, by its seq, as P's client works it out. */
    readonly states: readonly GameState[];
  }

  /** Pairs the two and runs both to play. With Misty Isle nobody has a creature: play 1 leads straight to play 2. */
  async function startMatch(ancient: AncientId = 'misty_isle'): Promise<Match> {
    const mid = await pair(alice, bob);
    const sA = session(alice, mid);
    const sB = session(bob, mid);
    await sA.start();
    await sB.start();
    await until('both picking', () => [sA.phase, sB.phase], (ps) => ps.every((p) => p === 'picking'));
    expect(await sA.pick(ancient)).toEqual({ ok: true });
    expect(await sB.pick(ancient)).toEqual({ ok: true });
    await until('both playing', () => [sA.phase, sB.phase], (ps) => ps.every((p) => p === 'playing'));
    await inSync(sA, sB);
    const [P, W, sP, sW] = toActOf(sA.state()!) === alice.uid ? [alice, bob, sA, sB] : [bob, alice, sB, sA];
    const states = [sP.state()!];
    sP.subscribe((u) => {
      if (u.move) states[u.move.seq] = u.state;
    });
    return { mid, P, W, sP, sW, states };
  }

  /** The page of `s` is loaded again: a new session of the same player works everything out of the log. */
  async function reload(s: OnlineMatchSession, p: Player, mid: string): Promise<OnlineMatchSession> {
    const seq = s.seq();
    await s.dispose();
    const again = session(p, mid);
    await again.start();
    await until('back in play', () => again.phase === 'playing' && again.seq() === seq);
    return again;
  }

  const wait = (state: GameState) => state.deadline!;
  /** When the game began to wait for whom it waits for, by the server's clock. */
  const since = (s: OnlineMatchSession) => wait(s.state()!).since!;
  const clockOf = (s: OnlineMatchSession, p: Player): PlayerClock => s.state()!.clocks![p.uid];

  /** The first turn, and the draw step of the next one. */
  const firstTurn = (state: GameState) => state.turnNumber === 1 || state.phase === 'draw';
  /** The player of `s` is there `during` this time: they pass at once whenever a move leaves them to act. */
  const passes = (s: OnlineMatchSession, during: (state: GameState) => boolean = firstTurn) => void s.subscribe((u) => {
    if (u.move && toActOf(u.state) === s.viewerUid && during(u.state)) void s.submit(PASS);
  });
  /** The player of `s` moves `ms` after the game began to wait for them, and nothing has come before it. */
  async function moveAfter(ms: number, s: OnlineMatchSession, p: Player, action: () => GameAction): Promise<void> {
    const seq = s.seq();
    expect(toActOf(s.state()!)).toBe(p.uid);
    await sleep(Math.max(0, since(s) + ms - p.serverNow()));
    expect(s.seq()).toBe(seq);
    expect(await s.submit(action())).toMatchObject({ ok: true, seq: seq + 1 });
  }
  /** What a player can do with a being for ever: into the ritual zone, and back. */
  const toAndFro = (s: OnlineMatchSession, p: Player): GameAction => {
    const { ritualZone: [laid], battlefield: [being] } = getPlayerState(s.state()!, p.uid);
    return laid ? { t: 'ritualRemove', cardId: laid.id } : { t: 'ritualAdd', cardId: being.id };
  };
  /** P's turn is over, and W has passed in the draw step of the next one. */
  const nextTurn = ({ P, W, sP }: Match) =>
    until("P is asked in W's turn", () => sP.state()!.currentTurn === W.uid && toActOf(sP.state()!) === P.uid);

  /** The log as the owner reads it, in seq order. */
  const log = (m: MatchNode): StoredMove[] => movesOf(m.meta, m.actions);
  const moves = (entries: readonly StoredMove[]) => entries.map((e) => [e.t, e.by]);
  /** How long the game waited for each move, by the log's times. The first wait began before it. */
  const waited = ({ states }: Match, entries: readonly StoredMove[]) =>
    entries.map((e, i) => e.at - (i === 0 ? wait(states[0]).since! : entries[i - 1].at));
  /** How long after the deadline each timeout was claimed. */
  const late = ({ states }: Match, entries: readonly StoredMove[]) =>
    entries.flatMap((e, i) => (e.t === 'claimTimeout' ? [e.at - wait(states[i]).at] : []));
  const between = (ms: number, from: number, to: number) => {
    expect(ms).toBeGreaterThanOrEqual(from);
    expect(ms).toBeLessThan(to);
  };
  const codes = (claims: readonly Claim[]) => claims.map((c) => (c.result.ok ? 'ok' : c.result.code));

  /** What is used of each game clock, by the log's times: how long the game waited for each player. */
  function askedFor(match: Match, entries: readonly StoredMove[]): Record<Uid, number> {
    const sum: Record<Uid, number> = { [alice.uid]: 0, [bob.uid]: 0 };
    waited(match, entries).forEach((ms, i) => {
      sum[toActOf(match.states[i])] += ms;
    });
    return sum;
  }
  /** The same by the stored head, as the rules count it: the waits before each player's last one, and those two. */
  function ruledFor({ meta, head }: MatchNode): Record<Uid, number> {
    const { toAct, at, ws, pw, ta, tb } = head!;
    const last = (uid: Uid) => (toAct === uid ? at - ws : ws - pw);
    return { [meta.a]: ta + last(meta.a), [meta.b]: tb + last(meta.b) };
  }

  /**
   * The match goes on: nobody disputes, and both clients hold one state with the same clocks. The game clocks
   * are the log's times, for the rules too. Returns the log.
   */
  async function goesOn(match: Match): Promise<StoredMove[]> {
    const { mid, sP, sW } = match;
    expect([sP.finding, sW.finding]).toEqual([null, null]);
    const n = await inSync(sP, sW);
    expect([sP.outcome, sW.outcome]).toEqual([{ kind: 'open' }, { kind: 'open' }]);
    expect(sP.state()).toEqual(sW.state());
    const m = await readMatch(mid);
    const entries = log(m);
    expect(entries).toHaveLength(n);
    expect([sP.head(), sW.head()]).toEqual([m.head, m.head]);
    const asked = askedFor(match, entries);
    for (const uid of [alice.uid, bob.uid]) expect(sP.state()!.clocks![uid].game).toBe(asked[uid]);
    expect(ruledFor(m)).toEqual(asked);
    return entries;
  }

  /**
   * P has lost the match for `why` by a claim of `by`'s client, and the other client has agreed. Both hold the
   * same end and the same clocks. Every timeout before it was only an answer. Returns the log.
   */
  async function lostBy(why: 'afk' | 'time', by: Player, match: Match): Promise<StoredMove[]> {
    const { mid, W, P, sP, sW, states } = match;
    await until('the end on both sides', () => [sP.outcome.kind, sW.outcome.kind], (kinds) => kinds.every((k) => k === 'final' || k === 'nocontest'));
    expect([sP.finding, sW.finding]).toEqual([null, null]);
    const won = { kind: 'final', w: W.uid, why };
    expect([sP.outcome, sW.outcome]).toEqual([won, won]);
    const n = await inSync(sP, sW);
    const m = await readMatch(mid);
    const entries = log(m);
    expect(entries).toHaveLength(n);
    expect(entries[n - 1]).toMatchObject({ t: 'claimTimeout', by: by.uid });
    expect(m.result!.claim).toMatchObject({ w: W.uid, why, by: by.uid, seq: n, h: m.head!.h });
    expect(m.result!.ok).toEqual({ [by === P ? W.uid : P.uid]: expect.any(Number) });
    expect(sP.state()).toEqual(sW.state());
    expect(sP.state()).toMatchObject({ winner: W.uid, endReason: why, deadline: null });
    // The wait that lost it is in the clocks too.
    const asked = askedFor(match, entries);
    for (const uid of [alice.uid, bob.uid]) expect(sP.state()!.clocks![uid].game).toBe(asked[uid]);
    entries.forEach((e, i) => {
      if (e.t === 'claimTimeout') expect(timeUp(states[i], true), `seq ${e.n}`).toBe(e.n === n ? why : 'answer');
    });
    return entries;
  }

  beforeAll(async () => {
    await loadRules(L);
    await rest('', 'PUT', null);
    const config = emulatorConfig();
    alice = await createPlayer(config, 'alice');
    bob = await createPlayer(config, 'bob');
  }, 60_000);

  afterEach(async () => {
    for (const r of attached.splice(0)) r.dispose();
    for (const p of [alice, bob]) p.skew = 0;
    for (const s of sessions.splice(0)) await s.dispose();
  });

  afterAll(async () => {
    for (const r of attached.splice(0)) r.dispose();
    for (const s of sessions.splice(0)) await s.dispose().catch(() => {});
    await alice?.close();
    await bob?.close();
  });

  it('a player who moves to and fro gains no time: when their turn clock is over their own client answers for them until the turn ends, and they lose those steps, not the match', async () => {
    const match = await startMatch('nest_of_swarm');
    const { P, W, sP, sW, states } = match;
    const claims = [claimsOf(sP), claimsOf(sW)];
    attach(sP, P);
    attach(sW, W);
    passes(sW);
    // P's Ancient gives them two Insects. That is a completed move, and adds a little time.
    await moveAfter(400, sP, P, () => ({ t: 'useAncient' }));
    const over = wait(states[0]).since! + L.clockDelayMs + L.turnClockMs + ADDED.act * L.addedSecondMs;
    expect(wait(sP.state()!)).toMatchObject({ actors: [P.uid], at: over });
    // What P does with one of them can be done for ever, and adds none.
    for (let i = 0; i < 3; i++) await moveAfter(500, sP, P, () => toAndFro(sP, P));
    expect(wait(sP.state()!)).toMatchObject({ actors: [P.uid], at: over });
    expect(clockOf(sP, P).rope).toBe(true);

    await nextTurn(match);
    const entries = await goesOn(match);
    const claim = ['claimTimeout', P.uid];
    const pass = ['passPriority', W.uid];
    // Play 1, before the attackers, the attackers (P's alone to choose), play 2 and the end; then the draw step of W's turn.
    expect(moves(entries.slice(4))).toEqual([claim, pass, claim, pass, claim, claim, pass, claim, pass, pass]);
    // The other Insect could attack. Time for that is added, and used up too. Every other step is over as it begins.
    expect(states[8]).toMatchObject({ combatStep: 'attackers' });
    expect([6, 8, 9, 11].map((i) => wait(states[i]).at - wait(states[i]).since!)).toEqual([0, L.clockDelayMs + ADDED.attack * L.addedSecondMs, 0, 0]);
    for (const ms of late(match, entries)) between(ms, -CLOCK_MS, SLACK_MS);
    // Each was accepted the first time, and W's client had nothing to claim.
    expect([codes(claims[0]), claims[1]]).toEqual([['ok', 'ok', 'ok', 'ok', 'ok'], []]);
    expect(sP.state()!.timeouts?.[P.uid]).toBe(5);

    // A new turn gives them a full clock, and P plays on in it.
    expect(clockOf(sP, P)).toMatchObject({ used: 0, length: L.answerClockMs, rope: false, quick: 0, extra: 0 });
    expect(await sP.submit(PASS)).toMatchObject({ ok: true });
    await goesOn(match);
    expect(clockOf(sW, P).idle).toBe(0);
    expect(sW.state()!.timeouts?.[P.uid]).toBe(0);
  }, 30_000);

  it("a player whose client says nothing: a move that is late but within the grace counts; then the waiting player's client claims each timeout, a grace after it", async () => {
    const match = await startMatch();
    const { P, W, sP, sW, states } = match;
    const claims = claimsOf(sW);
    attach(sW, W);
    passes(sW);
    // P's clock has stood at its end for half a second. Three cards of their hand for a new one are a completed move, and add a little.
    await moveAfter(L.clockDelayMs + L.turnClockMs + 500, sP, P, () => {
      const [x, y, z] = getPlayerState(sP.state()!, P.uid).hand;
      return { t: 'discardThree', cardIds: [x.id, y.id, z.id] };
    });
    const added = ADDED.act * L.addedSecondMs;
    expect(clockOf(sP, P)).toMatchObject({ used: L.turnClockMs, length: L.turnClockMs + added, idle: 0 });

    await nextTurn(match);
    const entries = await goesOn(match);
    const claim = ['claimTimeout', W.uid];
    const pass = ['passPriority', W.uid];
    // Play 1, play 2 and the end; then the draw step of W's turn.
    expect(moves(entries.slice(1))).toEqual([claim, pass, claim, pass, claim, pass, pass]);
    // The first had the time that was added. The others are over as they begin.
    expect([1, 3, 5].map((i) => wait(states[i]).at - wait(states[i]).since!)).toEqual([added, 0, 0]);
    for (const ms of late(match, entries)) between(ms, L.turnGraceMs, L.turnGraceMs + SLACK_MS);
    expect(codes(claims)).toEqual(['ok', 'ok', 'ok']);

    // P comes back.
    expect(await sP.submit(PASS)).toMatchObject({ ok: true });
    await goesOn(match);
    expect(clockOf(sW, P).idle).toBe(0);
  }, 30_000);

  it("a player who does nothing, and whose client says nothing: the waiting player's client answers for them until they lose by AFK, and both clients agree", async () => {
    const match = await startMatch();
    const { P, W, sW } = match;
    attach(sW, W);
    passes(sW);
    const entries = await lostBy('afk', W, match);
    for (const e of entries) expect(e.by).toBe(W.uid);
    for (const ms of late(match, entries)) between(ms, L.turnGraceMs, L.turnGraceMs + SLACK_MS);
    // The first turn clock alone is no loss: that takes 5 s of being asked.
    expect(entries.filter((e) => e.t === 'claimTimeout').length).toBeGreaterThanOrEqual(3);
    expect(askedFor(match, entries)[P.uid]).toBeGreaterThan(L.idleMs);
  }, 30_000);

  it("the waiting player's clock is 0.3 s ahead of the server's: their claim is honest, and the match goes on", async () => {
    const match = await startMatch();
    const { W, sP, sW } = match;
    const claims = claimsOf(sW);
    // As when a clock is set right while the page is connected. W's client claims that much sooner. The rules
    // know no turn clock, but the claim says itself when it is due, by the deadline, and they hold it to that.
    W.skew = 300;
    attach(sW, W);
    await until('the claim on both sides', () => [sP, sW].every((s) => s.seq() > 0 || s.finding !== null));
    const entries = await goesOn(match);
    expect(moves(entries)).toEqual([['claimTimeout', W.uid]]);
    between(late(match, entries)[0], L.turnGraceMs, L.turnGraceMs + SLACK_MS);
    expect(codes(claims)).toEqual(['refused', 'ok']);
    expect((await readMatch(match.mid)).actions![actionKey(1)].due).toBe(wait(match.states[0]).at + L.turnGraceMs);
    expect(await sW.submit(PASS)).toMatchObject({ ok: true });
    await goesOn(match);
  }, 30_000);

  it('an honest turn that is longer than the turn clock is not touched, and both clients work the same clocks out of it', async () => {
    const match = await startMatch();
    const { P, W, sP, sW } = match;
    const claims = [claimsOf(sP), claimsOf(sW)];
    attach(sP, P);
    attach(sW, W);
    // Play 1, play 2 and the end, passed by P after 0.7 s and by W after 0.8 s.
    for (const [s, p, ms] of [[sP, P, 700], [sW, W, 800], [sP, P, 700], [sW, W, 800], [sP, P, 700]] as const) {
      await inSync(sP, sW);
      await moveAfter(ms, s, p, () => PASS);
    }
    const entries = await goesOn(match);
    const ms = waited(match, entries);
    expect(ms.reduce((x, y) => x + y)).toBeGreaterThan(L.clockDelayMs + L.turnClockMs);
    /** The clock after these waits: the turn clock starts a little later each time. */
    const after = (waits: readonly number[]) => {
      const game = waits.reduce((x, y) => x + y);
      return { used: game - waits.length * L.clockDelayMs, game, quick: 0, extra: 0, idle: 0 };
    };
    // The second play phase adds to the time of the player who answers. P is at the rope in their own turn.
    expect(sW.state()!.clocks).toEqual({
      [P.uid]: { ...after([ms[0], ms[2], ms[4]]), length: L.turnClockMs, rope: true },
      [W.uid]: { ...after([ms[1], ms[3]]), length: L.answerClockMs + ADDED.second * L.addedSecondMs, rope: false },
    });

    // A turn with the rope earns nothing. The next one has a full clock for both.
    expect(await sW.submit(PASS)).toMatchObject({ ok: true });
    await goesOn(match);
    expect(sP.state()!.currentTurn).toBe(W.uid);
    for (const p of [P, W]) expect(clockOf(sP, p)).toMatchObject({ used: 0, length: L.turnClockMs, rope: false, quick: 0, extra: 0 });
    expect(claims).toEqual([[], []]);
  }, 30_000);

  it('three quick turns earn a player extra time; whoever joins by a reload has the same clocks, while it runs and after it, and claims a grace after its end', async () => {
    const match = await startMatch();
    const { mid, P, W, sP, sW, states } = match;
    // Both pass at once, until P's third turn is over.
    passes(sW, () => true);
    passes(sP, (state) => state.clocks![P.uid].extra === 0);
    await moveAfter(0, sP, P, () => PASS);
    await until('P has the extra time and is asked', () => clockOf(sP, P).extra === 1 && toActOf(sP.state()!) === P.uid);
    await goesOn(match);
    expect(sP.state()!.turnNumber).toBe(6);
    expect(clockOf(sP, W)).toMatchObject({ quick: 2, extra: 0 });
    const { at, since: from } = wait(sP.state()!);
    expect(at).toBe(from! + L.clockDelayMs + L.answerClockMs + L.extraTimeMs);

    // W reloads. P does nothing, and their client says nothing.
    const before = sW.state();
    const again = await reload(sW, W, mid);
    expect(again.state()).toEqual(before);
    expect(again.state()).toEqual(sP.state());
    const claims = claimsOf(again);
    attach(again, W);
    const n = states.length;
    await until('the claim', () => sP.seq() === n);
    const entries = await goesOn({ ...match, sW: again });
    expect(entries[n - 1]).toMatchObject({ t: 'claimTimeout', by: W.uid });
    between(entries[n - 1].at, at + L.turnGraceMs, at + L.turnGraceMs + SLACK_MS);
    expect(codes(claims)).toEqual(['ok']);
    // The extra time is spent.
    const all = L.answerClockMs + L.extraTimeMs;
    expect(clockOf(again, P)).toMatchObject({ used: all, length: all, extra: 0 });
    // P comes back with a reload, too.
    await goesOn({ ...match, sP: await reload(sP, P, mid), sW: again });
  }, 30_000);

  describe('with a game clock of 3.8 s', () => {
    beforeAll(async () => {
      limits = { ...L, gameClockMs: 3_800 };
      await loadRules(limits);
    });
    afterAll(async () => {
      limits = L;
      await loadRules(limits);
    });

    /**
     * P takes 0.8 s over each of the three steps of their turn, and W passes at once. In W's turn P has a full
     * turn clock again. Their game clock has less than that left, so it is the one that counts.
     */
    async function slowTurn(): Promise<Match> {
      const match = await startMatch();
      const { P, sP, sW } = match;
      passes(sW);
      for (let i = 0; i < 3; i++) {
        await until('P is asked', () => toActOf(sP.state()!) === P.uid);
        await moveAfter(800, sP, P, () => PASS);
      }
      await nextTurn(match);
      const entries = await goesOn(match);
      expect(clockOf(sP, P)).toMatchObject({ used: 0, length: L.answerClockMs });
      const left = limits.gameClockMs - askedFor(match, entries)[P.uid];
      expect(left).toBeLessThan(L.answerClockMs);
      expect(wait(sP.state()!)).toMatchObject({ actors: [P.uid], at: since(sP) + left });
      return match;
    }

    it("a player whose game clock runs out loses on time by a claim of their own client, and the waiting player's client agrees", async () => {
      const match = await slowTurn();
      const { P, W, sP, sW } = match;
      attach(sP, P);
      attach(sW, W);
      const entries = await lostBy('time', P, match);
      expect(late(match, entries)).toHaveLength(1);
      between(late(match, entries)[0], -CLOCK_MS, SLACK_MS);
    }, 30_000);

    it("or by one of the waiting player's client: the rules refuse it until the game clock is over for the grace, and the player's own client agrees", async () => {
      const match = await slowTurn();
      const { mid, P, W, sW } = match;
      const claims = claimsOf(sW);
      // W's clock is so far ahead that their client claims before P's time is up.
      W.skew = 1_300;
      attach(sW, W);
      const entries = await lostBy('time', W, match);
      expect(late(match, entries)).toHaveLength(1);
      between(late(match, entries)[0], L.turnGraceMs, L.turnGraceMs + SLACK_MS);
      expect(new Set(codes(claims).slice(0, -1))).toEqual(new Set(['refused']));
      // The head has the wait that lost it too: P's game clock is over for the grace in it.
      const { meta, head } = await readMatch(mid);
      const { ta, tb, ws, pw } = head!;
      expect((P.uid === meta.a ? ta : tb) + ws - pw).toBeGreaterThanOrEqual(limits.gameClockMs + L.turnGraceMs);
    }, 30_000);

    it("a player whose client says nothing uses up their game clock by timeouts alone: the last claim comes a grace after its end, sooner than a grace after the last move", async () => {
      const match = await startMatch();
      const { W, sW } = match;
      attach(sW, W);
      passes(sW);
      const entries = await lostBy('time', W, match);
      const claim = ['claimTimeout', W.uid];
      const pass = ['passPriority', W.uid];
      // Play 1 and play 2. The wait for each claim runs on the game clock, and by the end step it is over.
      expect(moves(entries)).toEqual([claim, pass, claim, pass, claim]);
      for (const ms of late(match, entries)) between(ms, L.turnGraceMs, L.turnGraceMs + SLACK_MS);
      expect(entries[4].at - entries[3].at).toBeLessThan(L.turnGraceMs);
    }, 30_000);

    it("a player who goes on moving when their game clock is over: the rules take nothing more from the grace on, and the waiting player's client claims the win on time", async () => {
      const match = await startMatch('nest_of_swarm');
      const { P, W, sP, sW, states } = match;
      attach(sW, W);
      const over = wait(states[0]).since! + limits.gameClockMs;
      const graceOver = over + L.turnGraceMs;
      expect(await sP.submit({ t: 'useAncient' })).toMatchObject({ ok: true });
      // P's client claims nothing, and P leaves no grace without a move, so for the rules their turn clock never matters.
      let refused = 0;
      while (sP.outcome.kind === 'open' && P.serverNow() < graceOver + 3_000) {
        if (!(await sP.submit(toAndFro(sP, P))).ok) refused += 1;
        await sleep(P.serverNow() < graceOver - 60 ? 200 : 15);
      }
      const entries = await lostBy('time', W, match);
      const byP = entries.filter((e) => e.by === P.uid);
      expect(entries).toHaveLength(byP.length + 1);
      expect(byP.length).toBeGreaterThan(12);
      // Within the grace a move still counts. After it none does, however soon after the last one it comes.
      expect(byP.filter((e) => e.at >= over).length).toBeGreaterThan(1);
      expect(byP.filter((e) => e.at >= graceOver)).toEqual([]);
      expect(refused).toBeGreaterThan(0);
      expect(entries[entries.length - 1].at - byP[byP.length - 1].at).toBeLessThan(L.turnGraceMs);
      between(late(match, entries)[0], L.turnGraceMs, L.turnGraceMs + SLACK_MS);
    }, 30_000);
  });
});
