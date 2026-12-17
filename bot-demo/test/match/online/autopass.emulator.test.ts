// Auto-pass with two real clients on the Firebase emulators, under the generated rules: two
// guests play real matches through their controllers, each with the resilience watchers and
// auto-pass attached as the match screen attaches them.
//
// Skipped unless FIREBASE_DATABASE_EMULATOR_HOST is set. Run by path, from bot-demo/:
//   FIREBASE_DATABASE_EMULATOR_HOST=127.0.0.1:9100 FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9199 \
//     MATCH_CORE_PROJECT_ID=demo-scape-<yours> nice -n 19 npx vitest run test/match/online/autopass.emulator.test.ts
// Uses one demo project, named by MATCH_CORE_PROJECT_ID (see emulator.ts), and empties it.
//
// The deal comes from both players' random secrets, so no position can be set up. The tests
// play on until the one they need comes: the players' hands (a seeded policy, driver.ts) make
// every move except a pass that auto-pass should make, which they wait for. Afterwards the
// log is read back and played again in the reducer, to see what each move answered. A match
// that ends too early is followed by another.
import { setTimeout as sleep } from 'node:timers/promises';
import type { RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { GameState } from '../../../src/types';
import type { GameAction, Uid } from '../../../src/game/actions/types';
import { responseReasons } from '../../../src/game/legal';
import { getPending, opponentOf } from '../../../src/game/pending';
import { applyAction } from '../../../src/game/reducer';
import { LIMITS, TEST_LIMITS, actionKey, type Limits } from '../../../src/net/contract';
import { AUTO_PASS_DELAY_MS, attachAutoPass, type AutoPass } from '../../../src/match/online/autopass';
import { deriveSeed } from '../../../src/match/online/handshake';
import { toActOf } from '../../../src/match/online/moves';
import { MATCH_MOVED_ON, OnlineMatchController } from '../../../src/match/online/OnlineMatchController';
import { buildStartState } from '../../../src/match/online/replay';
import { attachResilience } from '../../../src/match/online/resilience';
import { WINDOW_KINDS } from '../../legal/games';
import { chooseAction, seededRandom } from './driver';
import {
  DB_HOST, PROJECT_ID, createPlayer, emulatorConfig, loadRules, pair, readMatch, rest, sessionFor, until, type Player,
} from './emulator';
import { instrument } from './instrument';

/** Short waits, but long enough for a pass after 800 ms; for whole games, the production bounds on moves and a turn window nobody fills. */
const limits: Limits = Object.freeze({
  ...TEST_LIMITS, turnShownMs: 4_000, turnMs: 5_000, abandonMs: 6_000, windowMs: 60_000, windowShownMs: 59_000,
  maxSeq: LIMITS.maxSeq, maxActsPerPlayer: LIMITS.maxActsPerPlayer,
});
const PICKS = ['smoldering_volcano', 'nest_of_swarm'] as const;
const PASS: GameAction = { t: 'passPriority' };
/** Matches tried for one position. */
const MAX_MATCHES = 5;
const quiet = { warn: () => {}, info: () => {} };

/** Whether the game waits on `uid` in a window with nothing to do there. */
const passable = (state: GameState, uid: Uid): boolean => responseReasons(state, uid, { now: Date.now(), online: true }).length === 0;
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

interface Match {
  readonly mid: string;
  readonly sides: readonly [Side, Side];
  readonly rand: () => number;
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

describe.skipIf(!DB_HOST)(`auto-pass with two clients on the emulators (${PROJECT_ID})`, () => {
  let env: RulesTestEnvironment | null = null;
  let alice: Player;
  let bob: Player;
  let match: Match | null = null;
  let matches = 0;

  beforeAll(async () => {
    env = await loadRules(limits);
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
    match = { mid, sides, rand: seededRandom(++matches) };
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
  async function playUntil(m: Match, here: (state: GameState, actor: Uid, seq: number) => boolean, away?: Uid): Promise<number | null> {
    for (;;) {
      const seq = await inSync(m);
      const { state } = m.sides[0].ctl;
      const actor = toActOf(state);
      if (actor === '') return null;
      if (here(state, actor, seq)) return seq;
      const side = sideOf(m, actor);
      const leaveIt = actor === away || (side.on && passable(state, actor));
      if (!leaveIt) {
        const r = await side.ctl.act(chooseAction(state, actor, side.player.now(), m.rand, 'rush')!);
        if (!r.ok) throw new Error(`seq ${seq}: a move by hand was not accepted: ${r.reason}`);
      }
      await until(`a move after seq ${seq}`, () => side.ctl.session.seq() > seq);
    }
  }

  /** Plays matches until one comes to `here`. */
  async function reach(what: string, here: (state: GameState, actor: Uid, seq: number) => boolean) {
    for (let i = 1; i <= MAX_MATCHES; i++) {
      const m = await newMatch();
      const seq = await playUntil(m, here);
      if (seq === null) continue;
      const { state } = m.sides[0].ctl;
      const me = sideOf(m, toActOf(state) as Uid);
      return { m, seq, state, me, opponent: sideOf(m, opponentOf(state, me.uid)) };
    }
    throw new Error(`no ${what} in ${MAX_MATCHES} matches`);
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
    for (let seq = 1; actions?.[actionKey(seq)]; seq++) {
      const entry = actions[actionKey(seq)];
      const action = JSON.parse(entry.a) as GameAction;
      out.push({ seq, by: entry.by, t: action.t, after: entry.at - at, before: state });
      const r = applyAction(state, entry.by, action, { now: entry.at, online: true });
      if (!r.ok) throw new Error(`seq ${seq}: ${r.reason}`);
      ({ state, at } = { state: r.state, at: entry.at });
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

  it('every window with nothing to do is passed, once and after the delay, and the game goes on; no other window is touched', async () => {
    let each = [0, 0];
    let stopped = 0;
    for (let i = 0; i < MAX_MATCHES && Math.min(...each, stopped) < 4; i++) {
      const m = await newMatch();
      const left = new Set<number>(); // the windows left to the player, the one that is open now included
      await playUntil(m, (state, actor, seq) => {
        if (WINDOW_KINDS.includes(getPending(state)!.kind) && !passable(state, actor)) left.add(seq);
        return m.sides.every((s, k) => each[k] + s.results.size >= 4) && stopped + left.size > 4;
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
          expect(after, `seq ${seq}`).toBeGreaterThanOrEqual(AUTO_PASS_DELAY_MS - 10);
          expect(after, `seq ${seq}`).toBeLessThan(AUTO_PASS_DELAY_MS + 1_500);
        } else {
          expect(passed, `seq ${seq}, ${t}`).toBe(0);
          if (WINDOW_KINDS.includes(getPending(before)!.kind)) stopped++;
        }
      }
    }
    expect(Math.min(...each), 'passes for each player').toBeGreaterThanOrEqual(4);
    expect(stopped, 'windows left to a player').toBeGreaterThanOrEqual(4);
  }, 240_000);

  it('a click and an automatic pass at the same moment: one lands, whichever is first, and the player\'s next decision is left alone', async () => {
    for (const first of ['the click', 'the automatic pass'] as const) {
      // After this pass it is the same player's move again, so a second one would end their phase.
      const { m, seq, me } = await reach('window that ends in its own player\'s main phase', (state, actor) => {
        if (!passable(state, actor)) return false;
        const next = applyAction(state, actor, PASS, { now: Date.now(), online: true });
        const wait = next.ok ? getPending(next.state) : null;
        return wait?.kind === 'main' && wait.actors[0] === actor;
      });
      const click = new Promise<{ ok: boolean; reason?: string }>((resolve) => {
        const press = () => resolve(me.ctl.act(PASS));
        // onSend runs just before the pass is submitted, so a press there is ahead of it in the session's queue.
        me.onSend = first === 'the click' ? press : () => queueMicrotask(press);
      });
      expect(await click, first).toMatchObject(first === 'the click' ? { ok: true } : { ok: false, reason: MATCH_MOVED_ON });
      await until('the automatic pass to settle', () => me.results.get(seq) ?? null);
      expect(me.results.get(seq), first).toBe(first === 'the click' ? 'stale' : 'ok');

      await sleep(600);
      expect(await inSync(m), first).toBe(seq + 1);
      expect(toActOf(m.sides[0].ctl.state), first).toBe(me.uid);
      const log = await history(m.mid);
      expect(log.slice(seq).map((p) => [p.seq, p.by, p.t]), first).toEqual([[seq + 1, me.uid, 'passPriority']]);
      expect(me.sent.filter((n) => n === seq), first).toHaveLength(1);
      nothingWrong(m);
    }
  }, 240_000);

  it('a player who leaves is passed for until their first missed deadline, and loses by AFK with the third', async () => {
    const { m, seq, me, opponent } = await reach('window on the opponent\'s turn',
      (state, actor) => passable(state, actor) && state.currentTurn !== actor);
    expect(await playUntil(m, () => false, me.uid)).toBeNull();
    const alone = (await history(m.mid)).slice(seq).filter((p) => p.by === me.uid || p.t === 'claimTimeout');

    expect(alone[0]).toMatchObject({ seq: seq + 1, t: 'passPriority' });
    const missed = alone.findIndex((p) => timeoutsOf(p.before, me.uid) > 0);
    expect(alone.slice(0, missed).every((p) => ['passPriority', 'claimTimeout'].includes(p.t))).toBe(true);
    expect(new Set(alone.slice(missed).map((p) => p.t))).toEqual(new Set(['claimTimeout']));
    expect(me.ctl.state).toMatchObject({ winner: opponent.uid, endReason: 'afk' });
    expect(timeoutsOf(me.ctl.state, me.uid)).toBe(3);
    await until('both outcomes final', () => m.sides.every((s) => s.ctl.session.outcome.kind === 'final'));
    expect(me.ctl.session.outcome).toEqual({ kind: 'final', w: opponent.uid, why: 'afk' });
    nothingWrong(m);
  }, 240_000);

  it('a player who has missed a deadline is not passed for: their windows run out, and they count', async () => {
    for (let i = 1; ; i++) {
      // Leaves in the last step of their own turn, so the opponent's turn opens the next windows.
      const { m, seq, me, opponent } = await reach('last step of a turn',
        (state, actor) => state.phase === 'end' && state.currentTurn === actor && getPending(state)!.kind === 'main');
      const before = me.sent.length;
      expect(await playUntil(m, () => false, me.uid)).toBeNull();
      const windows = (await history(m.mid)).slice(seq + 1).filter((p) => toActOf(p.before) === me.uid && passable(p.before, me.uid));
      if (windows.length === 0 && i < MAX_MATCHES) continue; // the opponent opened none: play another match

      expect(windows.length).toBeGreaterThan(0);
      for (const p of windows) {
        expect(timeoutsOf(p.before, me.uid)).toBeGreaterThan(0);
        expect(p.t).toBe('claimTimeout');
        expect(p.after).toBeGreaterThanOrEqual(limits.turnShownMs);
      }
      expect(me.sent).toHaveLength(before);
      expect(me.ctl.state).toMatchObject({ winner: opponent.uid, endReason: 'afk' });
      nothingWrong(m);
      return;
    }
  }, 240_000);

  it('switched off, nothing is sent, in this window and in the next ones; switched on, it passes at once', async () => {
    for (let i = 1; ; i++) {
      const { m, seq, me } = await reach('window', (state, actor) => passable(state, actor));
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
    const { m, seq, me } = await reach('window', (state, actor) => passable(state, actor));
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
