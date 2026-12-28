// Auto-pass with two real clients on the Firebase emulators, under the generated rules: two
// guests play real matches through their controllers, each with the resilience watchers and
// auto-pass attached as the match screen attaches them.
//
// Skipped unless FIREBASE_DATABASE_EMULATOR_HOST is set. Run by path, from willow/:
//   FIREBASE_DATABASE_EMULATOR_HOST=127.0.0.1:9100 FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9199 \
//     MATCH_CORE_PROJECT_ID=demo-scape-<yours> nice -n 19 npx vitest run test/match/online/autopass.emulator.test.ts
// Uses one demo project, named by MATCH_CORE_PROJECT_ID (see emulator.ts), and empties it.
//
// The deal comes from both players' random secrets, so no position can be set up. The tests
// play on until the one they need comes: the players' hands (a seeded policy, driver.ts) make
// every move except a pass that auto-pass should make, which they wait for. A whole match takes
// half a minute that way, but its deal is known as soon as it begins: so it is rehearsed in the
// reducer first, with several seeds, and then played with the one that comes to the position
// soonest. A deal where that takes too long is followed by another. Afterwards the log is read
// back and played again in the reducer, to see what each move answered.
import { setTimeout as sleep } from 'node:timers/promises';
import type { RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { GameState } from '../../../src/types';
import type { GameAction, Uid } from '../../../src/game/actions/types';
import { timeUp } from '../../../src/game/clock';
import { attempt, stopReasons, type LegalCtx } from '../../../src/game/legal';
import { getPending, opponentOf } from '../../../src/game/pending';
import { applyAction } from '../../../src/game/reducer';
import { LIMITS, TEST_LIMITS, type Limits } from '../../../src/net/contract';
import { AUTO_PASS_DELAY_MS, QUIET_PASS_DELAY_MS, missedDeadline, nothingNew } from '../../../src/match/autoPassSetting';
import { attachAutoPass, type AutoPass } from '../../../src/match/online/autopass';
import { deriveSeed } from '../../../src/match/online/handshake';
import { toActOf } from '../../../src/match/online/moves';
import { MATCH_MOVED_ON, OnlineMatchController } from '../../../src/match/online/OnlineMatchController';
import { buildStartState } from '../../../src/match/online/replay';
import { attachResilience } from '../../../src/match/online/resilience';
import { isWindow } from '../../legal/games';
import { movesOf } from '../../lib/log';
import { chooseAction, seededRandom } from './driver';
import {
  DB_HOST, PROJECT_ID, createPlayer, emulatorConfig, loadRules, pair, readMatch, rest, sessionFor, until, type Player,
} from './emulator';
import { instrument } from './instrument';

/**
 * For the tests that wait until a player's time is up. The turn clock starts after a window with nothing to do has gone
 * by, as in production, so an automatic pass costs none of it. The bounds on a whole game are the production ones.
 */
const SHORT_CLOCKS: Limits = Object.freeze({
  ...TEST_LIMITS, clockDelayMs: 1_000, turnClockMs: 1_500, answerClockMs: 1_500, idleMs: 4_000,
  gameClockMs: LIMITS.gameClockMs, maxSeq: LIMITS.maxSeq, maxActsPerPlayer: LIMITS.maxActsPerPlayer,
});
/** What the rules and the clients go by: the production limits, by which nobody's time runs out here, or SHORT_CLOCKS. */
let limits: Limits = LIMITS;
const PICKS = ['smoldering_volcano', 'nest_of_swarm'] as const;
const PASS: GameAction = { t: 'passPriority' };
/** Matches played for one test. */
const MAX_MATCHES = 5;
/** Deals looked through for one position: about one in three comes to it soon enough, for most positions more. */
const MAX_DEALS = 40;
/** How often each is rehearsed, and the longest that the way to the position may take. */
const REHEARSALS = 60;
const LONGEST_MS = 2_500;
/** The longest that the rest may take once a player has left: they lose at the end of their third turn clock or so (SHORT_CLOCKS). */
const ALONE_MS = 10_000;
/** About what a move takes, there and back. */
const MOVE_MS = 15;
/** How far a client's estimate of the server's clock may be off. */
const CLOCK_MS = 100;
const quiet = { warn: () => {}, info: () => {} };

const ctx = (): LegalCtx => ({ now: Date.now(), online: true });
/** Whether the game waits on `uid` in a window with nothing to do there. */
const passable = (state: GameState, uid: Uid): boolean => stopReasons(state, uid, ctx()).length === 0;
/** How long such a window stays: where there is something to see, long enough for the tests to do something in it. */
const delayOf = (state: GameState, uid: Uid): number => (nothingNew(state, uid) ? QUIET_PASS_DELAY_MS : AUTO_PASS_DELAY_MS);
const stays = (state: GameState, uid: Uid): boolean => passable(state, uid) && !nothingNew(state, uid);
/** After a pass by `uid` the game waits for a decision of theirs, and one more pass would take it from them. */
const decidesNext = (state: GameState, uid: Uid): boolean => {
  const next = attempt(state, uid, PASS, ctx());
  return next !== null && toActOf(next) === uid && !passable(next, uid) && attempt(next, uid, PASS, ctx()) !== null;
};
const timeoutsOf = (state: GameState, uid: Uid): number => state.timeouts?.[uid] ?? 0;

/** One player: their client and screen, without the screen. */
interface Side {
  readonly uid: Uid;
  readonly player: Player;
  readonly ctl: OnlineMatchController;
  readonly auto: AutoPass;
  /** The switch. */
  on: boolean;
  /** Run when an automatic pass goes out. */
  onSend: (() => void) | null;
  /** The seqs of the automatic passes, and what became of each. */
  readonly sent: number[];
  readonly results: Map<number, string>;
  /** Writes the server refused this client. */
  readonly refused: string[];
}

/** The moves by hand: a policy of driver.ts with the choices of one seed. */
type Hands = (state: GameState, actor: Uid) => GameAction;

interface Match {
  readonly mid: string;
  readonly sides: readonly [Side, Side];
  hands: (state: GameState, actor: Uid) => GameAction | Promise<GameAction>;
}

/** A move of the log, with the state it was made in. */
interface Played {
  readonly seq: number;
  readonly by: Uid;
  readonly t: GameAction['t'];
  /** Server time since the move before it. */
  readonly after: number;
  readonly before: GameState;
}

/** Whether a match has come to the position that a test needs: the state, whose move it is, and its seq. */
type Here = (state: GameState, actor: Uid, seq: number) => boolean;
/** Whether the rest of the match, once `uid` has left it, is what a test needs. */
type Rest = (log: readonly Played[], uid: Uid) => boolean;

const handsOf = (seed: number): Hands => {
  const rand = seededRandom(seed);
  return (state, actor) => chooseAction(state, actor, Date.now(), rand, seed % 2 === 1 ? 'rush' : 'random')!;
};

/**
 * How a match goes on from `state` to `here`, or to its end: auto-pass passes where it should, the time runs out for a
 * player who is `away`, and `hands` make every other move. Null when it takes `most` ms or more.
 */
function rehearse(state: GameState, hands: Hands, here: Here, most: number, away?: Uid): { state: GameState; log: Played[]; ms: number } | null {
  const log: Played[] = [];
  const from = state.deadline!.since!;
  for (let now = from; now - from < most;) {
    const by = toActOf(state);
    if (by === '' || here(state, by, log.length)) return { state, log, ms: now - from };
    const passed = passable(state, by) && !missedDeadline(state, by);
    const action: GameAction = passed ? PASS : by === away ? { t: 'claimTimeout' } : hands(state, by);
    const after = MOVE_MS + (passed ? delayOf(state, by) : by === away ? state.deadline!.at - now : 0);
    log.push({ seq: log.length + 1, by, t: action.t, after, before: state });
    now += after;
    state = attempt(state, by, action, { now, online: true })!;
  }
  return null;
}

/**
 * The seed whose hands bring a match from `start` to `here` soonest; null when none does within LONGEST_MS. With `leaves`
 * the player whom the game waits for there leaves: they have to lose by that, after a rest of the match as `leaves` wants
 * it, and the way to the end counts too (ALONE_MS).
 */
function soonest(start: GameState, here: Here, leaves?: Rest): number | null {
  let best: number | null = null;
  let most = LONGEST_MS + (leaves ? ALONE_MS : 0);
  for (let seed = 1; seed <= REHEARSALS; seed++) {
    const hands = handsOf(seed);
    const there = rehearse(start, hands, here, most);
    const uid = there && toActOf(there.state);
    if (!there || !uid) continue;
    let { ms } = there;
    if (leaves) {
      const alone = rehearse(there.state, hands, () => false, most - ms, uid);
      if (alone?.state.endReason !== 'afk' || !leaves(alone.log, uid)) continue;
      ms += alone.ms;
    }
    [best, most] = [seed, ms];
  }
  return best;
}

/** The windows in `log` that waited for `uid` with nothing to do in them. */
const windowsOf = (log: readonly Played[], uid: Uid): Played[] => log.filter((p) => toActOf(p.before) === uid && passable(p.before, uid));

describe.skipIf(!DB_HOST)(`auto-pass with two clients on the emulators (${PROJECT_ID})`, () => {
  let env: RulesTestEnvironment | null = null;
  let alice: Player;
  let bob: Player;
  let match: Match | null = null;
  let matches = 0;

  /** Loads the rules for `next`, which every match from now on is played by. */
  async function goBy(next: Limits): Promise<void> {
    await env?.cleanup();
    env = await loadRules(next);
    limits = next;
  }

  beforeAll(async () => {
    await goBy(LIMITS);
    await rest('', 'PUT', null);
    const config = emulatorConfig();
    alice = await createPlayer(config, 'autopass-alice');
    bob = await createPlayer(config, 'autopass-bob');
  }, 60_000);

  afterEach(leave);

  afterAll(async () => {
    await alice?.close();
    await bob?.close();
    await rest('', 'PUT', null);
    await env?.cleanup();
  });

  async function leave(): Promise<void> {
    const m = match;
    match = null;
    for (const side of m?.sides ?? []) {
      side.auto.dispose();
      await side.ctl.session.dispose();
      side.ctl.dispose();
    }
  }

  const sideOf = (m: Match, uid: Uid): Side => (m.sides[0].uid === uid ? m.sides[0] : m.sides[1]);

  async function newMatch(): Promise<Match> {
    await leave();
    const mid = await pair(alice, bob);
    const wires = [alice, bob].map((player) => ({ player, wire: instrument(player.client) }));
    const sessions = wires.map(({ player, wire }) => sessionFor(player, mid, limits, { client: wire.client }));
    await Promise.all(sessions.map((s) => s.start()));
    const ctls = await Promise.all(sessions.map((s, i) => OnlineMatchController.whenReady(s, {
      attach: (running) => attachResilience(running, { client: wires[i].player.client, visibility: null, logger: quiet }),
    })));
    const sides = wires.map(({ player, wire }, i): Side => {
      const side: Omit<Side, 'auto'> = {
        uid: player.uid, player, ctl: ctls[i]!, on: true, onSend: null, sent: [], results: new Map(), refused: wire.refused,
      };
      const auto = attachAutoPass(sessions[i], {
        enabled: () => side.on,
        onSend: (seq) => {
          side.sent.push(seq);
          side.onSend?.();
        },
        onResult: (seq, r) => side.results.set(seq, r.ok ? 'ok' : r.code),
        logger: { warn: (...args: unknown[]) => void player.warnings.push(args.join(' ')) },
      });
      return Object.assign(side, { auto });
    }) as [Side, Side];
    match = { mid, sides, hands: handsOf(++matches) };
    expect(await sides[0].ctl.act({ t: 'selectAncient', defId: PICKS[0] })).toMatchObject({ ok: true });
    await until('the first pick to arrive', () => !!sessions[1].setup().anc?.[alice.uid]);
    expect(await sides[1].ctl.act({ t: 'selectAncient', defId: PICKS[1] })).toMatchObject({ ok: true });
    await until('both playing', () => sessions.every((s) => s.phase === 'playing' && s.seq() === 0));
    return match;
  }

  /** Both clients have applied every move there is. Returns the last seq. */
  async function inSync({ sides: [x, y] }: Match): Promise<number> {
    await until('both clients at the head', () => [x, y].map((s) => [s.ctl.session.seq(), s.ctl.session.head()?.seq]),
      ([[a, headA], [b, headB]]) => a === b && a === headA && b === headB);
    return x.ctl.session.seq();
  }

  /**
   * Plays on until `here` holds for the state shown, whose move it is and its seq, and
   * returns that seq; null when the game ends first. `away` does nothing by hand any more.
   */
  async function playUntil(m: Match, here: Here, away?: Uid): Promise<number | null> {
    for (;;) {
      const seq = await inSync(m);
      const { state } = m.sides[0].ctl;
      const actor = toActOf(state);
      if (actor === '') return null;
      if (here(state, actor, seq)) return seq;
      const side = sideOf(m, actor);
      const leaveIt = actor === away || (side.on && passable(state, actor));
      if (!leaveIt) {
        const r = await side.ctl.act(await m.hands(state, actor));
        if (!r.ok) throw new Error(`seq ${seq}: a move by hand was not accepted: ${r.reason}`);
      }
      await until(`a move after seq ${seq}`, () => side.ctl.session.seq() > seq);
    }
  }

  /** Plays a match to `here`, by the soonest way that rehearsals of its deal find. `leaves`: as in soonest. */
  async function reach(what: string, here: Here, leaves?: Rest) {
    for (let i = 1; i <= MAX_DEALS; i++) {
      const m = await newMatch();
      const seed = soonest(m.sides[0].ctl.state, here, leaves);
      if (seed === null) continue;
      m.hands = handsOf(seed);
      const seq = await playUntil(m, here);
      if (seq === null) continue;
      const { state } = m.sides[0].ctl;
      const me = sideOf(m, toActOf(state) as Uid);
      return { m, seq, state, me, opponent: sideOf(m, opponentOf(state, me.uid)) };
    }
    throw new Error(`no ${what} in ${MAX_DEALS} deals`);
  }

  /** Every move of the log as the server has it. */
  async function history(mid: string): Promise<Played[]> {
    const { meta, setup, actions } = await readMatch(mid);
    const reveals = setup!.r!;
    const seed = await deriveSeed(reveals[meta.a].s, reveals[meta.b].s, mid);
    const start = buildStartState({ mid, meta, seed, picks: setup!.anc!, limits });
    if (!start.ok) throw new Error(start.reason);
    const out: Played[] = [];
    let { state, at } = start as { state: GameState; at: number };
    for (const move of movesOf(meta, actions)) {
      out.push({ seq: move.n, by: move.by, t: move.t, after: move.at - at, before: state });
      const r = applyAction(state, move.by, move.action, { now: move.at, online: true });
      if (!r.ok) throw new Error(`seq ${move.n}: ${r.reason}`);
      ({ state, at } = { state: r.state, at: move.at });
    }
    return out;
  }

  /** The server took every write, and neither client had anything to say. */
  function nothingWrong(m: Match): void {
    expect(m.sides.map((s) => [s.refused, s.player.warnings])).toEqual([[[], []], [[], []]]);
  }

  beforeEach(() => {
    for (const p of [alice, bob]) p.warnings.length = 0;
  });

  it('every window with nothing to do is passed, once and after its delay, and the game goes on; no other window is touched', async () => {
    let each = [0, 0];
    let shown = 0; // the passes in windows with something to see
    let stopped = 0;
    for (let i = 0; i < MAX_MATCHES && Math.min(...each, shown, stopped) < 4; i++) {
      const m = await newMatch();
      // The windows with something to see, and those left to the player, the one that is open now included.
      const [seen, left] = [new Set<number>(), new Set<number>()];
      // By hand a move comes at once, so four of those left to the player stay open first for longer than auto-pass would take.
      const { hands } = m;
      m.hands = async (state, actor) => {
        if (isWindow(state) && stopped + left.size <= 4) await sleep(delayOf(state, actor) + 100);
        return hands(state, actor);
      };
      await playUntil(m, (state, actor, seq) => {
        if (stays(state, actor)) seen.add(seq);
        if (isWindow(state) && !passable(state, actor)) left.add(seq);
        return m.sides.every((s, k) => each[k] + s.results.size >= 4) && shown + seen.size > 4 && stopped + left.size > 4;
      });
      each = each.map((n, k) => n + m.sides[k].results.size);
      nothingWrong(m);

      for (const { seq, by, t, after, before } of await history(m.mid)) {
        const actor = toActOf(before) as Uid;
        const passed = sideOf(m, actor).sent.filter((n) => n === seq - 1).length;
        if (passable(before, actor)) {
          expect({ seq, by, t, passed, result: sideOf(m, actor).results.get(seq - 1) })
            .toEqual({ seq, by: actor, t: 'passPriority', passed: 1, result: 'ok' });
          // Server time, from the move that opened it: the delay, and the way there and back.
          const delay = delayOf(before, actor);
          expect(after, `seq ${seq}`).toBeGreaterThanOrEqual(delay - 10);
          expect(after, `seq ${seq}`).toBeLessThan(delay + 1_500);
          if (delay === AUTO_PASS_DELAY_MS) shown++;
        } else {
          expect(passed, `seq ${seq}, ${t}`).toBe(0);
          if (isWindow(before)) stopped++;
        }
      }
    }
    expect(Math.min(...each), 'passes for each player').toBeGreaterThanOrEqual(4);
    expect(shown, 'passes in windows with something to see').toBeGreaterThanOrEqual(4);
    expect(stopped, 'windows left to a player').toBeGreaterThanOrEqual(4);
  }, 240_000);

  it('a click and an automatic pass at the same moment: one lands, whichever is first, and the player\'s next decision is left alone', async () => {
    for (const first of ['the click', 'the automatic pass'] as const) {
      // After this pass it is the same player's move again, so a second one would end their phase, or their blocks.
      const { m, seq, me } = await reach('window that its own player\'s next decision follows',
        (state, actor) => stays(state, actor) && decidesNext(state, actor));
      const click = new Promise<{ ok: boolean; reason?: string }>((resolve) => {
        const press = () => resolve(me.ctl.act(PASS));
        // onSend runs just before the pass is submitted, so a press there is ahead of it in the session's queue.
        me.onSend = first === 'the click' ? press : () => queueMicrotask(press);
      });
      expect(await click, first).toMatchObject(first === 'the click' ? { ok: true } : { ok: false, reason: MATCH_MOVED_ON });
      await until('the automatic pass to settle', () => me.results.get(seq) ?? null);
      expect(me.results.get(seq), first).toBe(first === 'the click' ? 'stale' : 'ok');

      await sleep(AUTO_PASS_DELAY_MS + 200); // the next decision can be a window, too
      expect(await inSync(m), first).toBe(seq + 1);
      expect(toActOf(m.sides[0].ctl.state), first).toBe(me.uid);
      const log = await history(m.mid);
      expect(log.slice(seq).map((p) => [p.seq, p.by, p.t]), first).toEqual([[seq + 1, me.uid, 'passPriority']]);
      expect(me.sent.filter((n) => n === seq), first).toHaveLength(1);
      nothingWrong(m);
    }
  }, 240_000);

  describe('missed deadlines (short clocks)', () => {
    beforeAll(() => goBy(SHORT_CLOCKS), 60_000);
    afterAll(() => goBy(LIMITS), 60_000);

    it('a player who leaves is passed for until their first missed deadline; then the game answers for them, until they lose by AFK', async () => {
      const { m, seq, me, opponent } = await reach('window on the opponent\'s turn',
        (state, actor) => stays(state, actor) && state.currentTurn !== actor,
        (log, uid) => log.filter((p) => p.by === uid && p.t === 'passPriority').length > 1);
      expect(await playUntil(m, () => false, me.uid)).toBeNull();
      const alone = (await history(m.mid)).slice(seq).filter((p) => p.by === me.uid || p.t === 'claimTimeout');

      expect(alone.every((p) => p.by === me.uid), 'their own client does it all').toBe(true);
      expect(alone[0]).toMatchObject({ seq: seq + 1, t: 'passPriority' });
      const missed = alone.findIndex((p) => timeoutsOf(p.before, me.uid) > 0);
      expect(missed, 'this pass, another one, and the timeout').toBeGreaterThanOrEqual(3);
      expect(alone.slice(0, missed).map((p) => p.t)).toEqual([...Array<string>(missed - 1).fill('passPriority'), 'claimTimeout']);
      expect(new Set(alone.slice(missed).map((p) => p.t))).toEqual(new Set(['claimTimeout']));
      // An automatic pass is an answer. From the first timeout on there is none, and that counts.
      const timeouts = alone.slice(missed - 1);
      expect(timeouts.map((p) => timeUp(p.before, true))).toEqual([...Array<string>(timeouts.length - 1).fill('answer'), 'afk']);
      expect(me.ctl.state).toMatchObject({ winner: opponent.uid, endReason: 'afk' });
      await until('both outcomes final', () => m.sides.every((s) => s.ctl.session.outcome.kind === 'final'));
      expect(me.ctl.session.outcome).toEqual({ kind: 'final', w: opponent.uid, why: 'afk' });
      nothingWrong(m);
    }, 240_000);

    it('a player who has missed a deadline is not passed for: their windows run out', async () => {
      // Leaves in the second play phase of their own turn. In a later turn they have a full clock again, and a window with nothing to do.
      const full = (p: Played) => p.before.deadline!.at - p.before.deadline!.since! >= limits.answerClockMs;
      const { m, seq, me, opponent } = await reach('second play phase',
        (state, actor) => state.phase === 'play2' && state.currentTurn === actor && getPending(state)!.kind === 'main',
        (log, uid) => windowsOf(log, uid).some(full));
      const before = me.sent.length;
      expect(await playUntil(m, () => false, me.uid)).toBeNull();
      const windows = windowsOf((await history(m.mid)).slice(seq + 1), me.uid);
      expect(windows.some(full)).toBe(true);
      for (const p of windows) {
        expect(timeoutsOf(p.before, me.uid)).toBeGreaterThan(0);
        expect(p.t).toBe('claimTimeout');
        // Where nothing is left of the turn clock that is at once.
        expect(p.after, `seq ${p.seq}`).toBeGreaterThanOrEqual(p.before.deadline!.at - p.before.deadline!.since! - CLOCK_MS);
      }
      expect(me.sent).toHaveLength(before);
      expect(me.ctl.state).toMatchObject({ winner: opponent.uid, endReason: 'afk' });
      nothingWrong(m);
    }, 240_000);
  });

  it('switched off, nothing is sent, in this window and in the next ones; switched on, it passes at once', async () => {
    for (let i = 1; ; i++) {
      const { m, seq, me } = await reach('window', stays);
      const turn = (on: boolean) => {
        me.on = on;
        me.auto.refresh();
      };
      turn(false);
      await sleep(AUTO_PASS_DELAY_MS * 2);
      expect(me.sent.filter((n) => n === seq)).toEqual([]);
      expect(await inSync(m)).toBe(seq);

      turn(true); // the window has been in view long enough
      expect(me.sent.filter((n) => n === seq)).toEqual([seq]);
      await until('the pass', () => me.results.get(seq) ?? null);
      expect(me.results.get(seq)).toBe('ok');

      // Off for the rest of the match: every window is passed by hand.
      turn(false);
      const sent = me.sent.length;
      let windows = 0;
      await playUntil(m, (state, actor) => actor === me.uid && passable(state, actor) && ++windows > 3);
      expect(me.sent).toHaveLength(sent);
      nothingWrong(m);
      if (windows === 0 && i < MAX_MATCHES) continue; // the match ended before the next one: play another

      expect(windows).toBeGreaterThan(0);
      return;
    }
  }, 240_000);

  it('does nothing without a connection, and passes once it is back and has seen where the match is', async () => {
    const { m, seq, me } = await reach('window', stays);
    const { client } = me.player;
    const db = client.sdk.database;
    await sleep(300);
    db.goOffline(client.db);
    await sleep(AUTO_PASS_DELAY_MS + 400);
    expect(me.ctl.session.isConnected).toBe(false);
    expect(me.sent.filter((n) => n === seq)).toEqual([]);
    expect((await readMatch(m.mid)).head!.seq).toBe(seq);
    db.goOnline(client.db);
    await until('the pass', () => me.results.get(seq) ?? null);
    expect(me.results.get(seq)).toBe('ok');
    const [passed] = (await history(m.mid)).slice(seq);
    expect(passed).toMatchObject({ by: me.uid, t: 'passPriority' });
    // 300 ms in view, the break, and then the whole delay again.
    expect(passed.after).toBeGreaterThanOrEqual(300 + 2 * AUTO_PASS_DELAY_MS + 400);
    nothingWrong(m);
  }, 240_000);
});
