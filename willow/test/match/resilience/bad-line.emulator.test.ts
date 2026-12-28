// A match on a bad line, against the Firebase emulators and the REAL rules: a line that is slow, that
// loses the server's answer, or that breaks while a move is on its way (line.ts). The SDK connects again
// and sends what was not answered a second time, so the server refuses what it has already, or what has
// come too late by then. Neither may end in a dispute between two honest players, nor may a modified
// client gain by it: the last tests have one that writes at just that moment.
//
// Skipped unless FIREBASE_DATABASE_EMULATOR_HOST is set. Run by path, e.g. from willow/:
//   FIREBASE_DATABASE_EMULATOR_HOST=127.0.0.1:9100 FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9199 \
//     nice -n 19 npx vitest run test/match/resilience/bad-line.emulator.test.ts
// Uses this folder's project only (demo-scape-match-res, or MATCH_RES_PROJECT_ID), with the generator's
// rules for TEST_LIMITS. The tests share two players, each on a line of their own, and run in order.
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { GameState } from '../../../src/types';
import type { AncientId, GameAction } from '../../../src/game/actions/types';
import { applyAction } from '../../../src/game/reducer';
import {
  TEST_LIMITS, actionKey, commitPath, moveUpdate, pickUpdate, revealPath, startUpdate, voidPath, type Limits,
} from '../../../src/net/contract';
import { attachResilience } from '../../../src/match/online/resilience';
import { prepareMove, toActOf } from '../../../src/match/online/moves';
import type { OnlineMatchSession, OnlineMatchSessionOptions } from '../../../src/match/online/session';
import { DEADLINE_MARGIN_MS } from '../../../src/match/online/times';
import { legalActions } from '../online/driver';
import { instrument } from '../online/instrument';
import {
  DB_HOST, claimsOf, createPlayer, emulatorConfig, loadRules, pair, readMatch, rest, sessionFor, until, type Player,
} from './emulator';
import { Line } from './line';

/** One way, in ms: a claim is sent again before the answer to a question that was asked when it was refused is here. */
const SLOW_MS = 400;

describe.skipIf(!DB_HOST)('a match on a bad line', () => {
  const L: Limits = TEST_LIMITS;
  let alice: Player;
  let bob: Player;
  let lines: Record<string, Line>;
  const open: OnlineMatchSession[] = [];

  const session = (p: Player, mid: string, over: Partial<OnlineMatchSessionOptions> = {}): OnlineMatchSession => {
    const s = sessionFor(p, mid, L, over);
    open.push(s);
    return s;
  };
  const other = (p: Player): Player => (p === alice ? bob : alice);
  const inSync = (a: OnlineMatchSession, b: OnlineMatchSession, seq: number) =>
    until(`both at move ${seq}`, () => [a.seq(), b.seq(), a.head()?.seq, b.head()?.seq], (n) => n.every((x) => x === seq));

  /** Both players through the handshake, up to the picks. */
  async function atThePicks(over: (p: Player) => Partial<OnlineMatchSessionOptions> = () => ({})): Promise<{ mid: string; sessions: Record<string, OnlineMatchSession> }> {
    const mid = await pair(alice, bob);
    const [a, b] = [session(alice, mid, over(alice)), session(bob, mid, over(bob))];
    await Promise.all([a.start(), b.start()]);
    await until('both picking', () => [a.phase, b.phase], (ps) => ps.every((p) => p === 'picking'));
    return { mid, sessions: { [alice.uid]: a, [bob.uid]: b } };
  }

  /** A match in play: `mover` is asked first, `waiter` waits. */
  async function started(over?: (p: Player) => Partial<OnlineMatchSessionOptions>) {
    const { mid, sessions } = await atThePicks(over);
    for (const p of [alice, bob]) expect(await sessions[p.uid].pick('nest_of_swarm')).toEqual({ ok: true });
    const [a, b] = [sessions[alice.uid], sessions[bob.uid]];
    await inSync(a, b, 0);
    const mover = toActOf(a.state()!) === alice.uid ? alice : bob;
    return { mid, sessions, mover, waiter: other(mover), sM: sessions[mover.uid], sW: sessions[other(mover).uid] };
  }

  /** The line of `p` breaks, and the SDK brings a new connection. */
  async function broken(p: Player, s: OnlineMatchSession): Promise<void> {
    const { connections } = lines[p.uid];
    lines[p.uid].cut();
    await until(`${p.label} is back`, () => lines[p.uid].connections > connections && s.isConnected, Boolean, 20_000);
  }

  const onServer = <T>(what: string, mid: string, read: (m: Awaited<ReturnType<typeof readMatch>>) => T): Promise<T> => {
    const poll = async (stopAt: number): Promise<T> => {
      const v = read(await readMatch(mid));
      if (v) return v;
      if (Date.now() > stopAt) throw new Error(`timed out waiting for ${what} on the server`);
      await sleep(30);
      return poll(stopAt);
    };
    return poll(Date.now() + 10_000);
  };

  beforeAll(async () => {
    await loadRules(L);
    await rest('', 'PUT', null);
    const [one, two] = [await Line.to(emulatorConfig()), await Line.to(emulatorConfig())];
    alice = await createPlayer(one.config, 'alice');
    bob = await createPlayer(two.config, 'bob');
    lines = { [alice.uid]: one.line, [bob.uid]: two.line };
  }, 60_000);

  afterEach(async () => {
    for (const p of [alice, bob]) {
      p.skew = 0;
      lines[p.uid].delayMs = 0;
      for (const way of ['up', 'down'] as const) lines[p.uid].set(way, 'pass');
    }
    for (const s of open.splice(0)) await s.dispose();
  });

  afterAll(async () => {
    await alice?.close();
    await bob?.close();
    for (const line of Object.values(lines ?? {})) line.close();
  });

  describe('two honest players', () => {
    it('a claim that breaks off with the connection and is refused after it: the page that sent it never takes it for true, and the match goes on', async () => {
      const { mid, mover, waiter, sM, sW } = await started();
      const line = lines[waiter.uid];
      // By the waiting player's clock the other one's time is over long ago. It is not, and the line dies with the claim.
      waiter.skew = 60_000;
      line.set('up', 'lose');
      const claim = sW.submit({ t: 'claimTimeout' });
      await sleep(100);
      await broken(waiter, sW);
      expect(await claim).toMatchObject({ ok: false, code: 'refused' });
      waiter.skew = 0;
      expect([sW.seq(), sW.phase, sW.finding]).toEqual([0, 'playing', null]);
      expect(await sM.submit({ t: 'advancePhase' })).toMatchObject({ ok: true, seq: 1 });
      await inSync(sM, sW, 1);
      expect(sW.digestLog()).toEqual(sM.digestLog());
      expect((await readMatch(mid)).result).toBeUndefined();
      expect([sM.finding, sW.finding]).toEqual([null, null]);
      expect(mover.warnings.concat(waiter.warnings).filter((w) => w.includes('no contest'))).toEqual([]);
    }, 60_000);

    it('a move whose answer is lost with the connection counts, for the page that made it too', async () => {
      const { mid, mover, waiter, sM, sW } = await started();
      lines[mover.uid].set('down', 'lose');
      const move = sM.submit({ t: 'advancePhase' });
      await onServer('the move', mid, (m) => m.head!.seq === 1);
      await broken(mover, sM);
      expect(await move).toMatchObject({ ok: true, seq: 1 });
      await inSync(sM, sW, 1);
      // Another player's move at the same place is no answer to this one.
      const next = toActOf(sM.state()!) === mover.uid ? mover : waiter;
      const [sN, sO] = next === mover ? [sM, sW] : [sW, sM];
      lines[other(next).uid].set('up', 'hold');
      const late = sO.submit({ t: 'concede' });
      await sleep(50);
      const legal = legalActions(sN.state()!, next.uid, next.now()).find(({ action }) => action.t !== 'concede')!.action;
      expect(await sN.submit(legal)).toMatchObject({ ok: true, seq: 2 });
      lines[other(next).uid].set('up', 'pass');
      expect(await late).toMatchObject({ ok: false, code: 'refused' });
      await inSync(sM, sW, 2);
      expect((await readMatch(mid)).result).toBeUndefined();
    }, 60_000);

    it('a move made while the page still reads the log after a break, and whose own answer is lost with the next break: it counts', async () => {
      /** What a reading of the log waits for once the server has answered it: it is from before the move. */
      let slow: Promise<void> | null = null;
      let answers = 0;
      const watched = Object.fromEntries([alice, bob].map((p) => [p.uid, instrument(p.client, {
        delayGet: { path: /\/actions$/, until: () => { answers += 1; return slow; } },
      })]));
      const { mid, mover, sM, sW } = await started(({ uid }) => ({ client: watched[uid].client }));
      let goOn!: () => void;
      slow = new Promise((done) => { goOn = done; });
      const already = answers;
      await broken(mover, sM);
      await until('the log as it is now', () => answers > already);
      slow = null;
      lines[mover.uid].set('down', 'lose');
      const move = sM.submit({ t: 'advancePhase' });
      await onServer('the move', mid, (m) => m.head!.seq === 1);
      await broken(mover, sM);
      await until('sent again, it was refused', () => watched[mover.uid].refused.length > 0);
      await sleep(50);
      goOn();
      expect(await move).toMatchObject({ ok: true, seq: 1 });
      await inSync(sM, sW, 1);
    }, 60_000);

    it.each([['the first pick', 0], ['the second pick, with the start marker', 1]] as const)('%s, its answer lost with the connection: it counts', async (_what, place) => {
      const { mid, sessions } = await atThePicks();
      const picks: ReadonlyArray<readonly [Player, AncientId]> = [[alice, 'misty_isle'], [bob, 'nest_of_swarm']];
      for (const [i, [p, defId]] of picks.entries()) {
        const s = sessions[p.uid];
        if (i !== place) {
          expect(await s.pick(defId)).toEqual({ ok: true });
          continue;
        }
        lines[p.uid].set('down', 'lose');
        const pick = s.pick(defId);
        await onServer('the pick', mid, (m) => m.setup?.anc?.[p.uid]?.d === defId);
        await broken(p, s);
        expect(await pick).toEqual({ ok: true });
        expect(s.picks().mine).toBe(defId);
      }
      await inSync(sessions[alice.uid], sessions[bob.uid], 0);
    }, 60_000);

    it('both claims are decided while a void of this page\'s own is on its way, which the server refuses: they are sent after all', async () => {
      const { mid, sessions } = await atThePicks();
      const [sA, sB] = [sessions[alice.uid], sessions[bob.uid]];
      const claims = claimsOf(sA);
      const watch = attachResilience(sA, { client: alice.client, visibility: null, logger: { warn: () => {}, info: () => {} } });
      try {
        expect(await sA.pick('misty_isle')).toEqual({ ok: true });
        await until('bob knows of it', () => sB.setup().anc?.[alice.uid]);
        // alice's phone sleeps. bob picks in time, which starts the match, and leaves.
        const line = lines[alice.uid];
        line.set('down', 'hold');
        line.set('up', 'hold');
        expect(await sB.pick('nest_of_swarm')).toEqual({ ok: true });
        await sB.dispose();
        const revealed = Math.max(...Object.values(sA.setup().r!).map((r) => r.at));
        await until('the void is on its way', () => alice.now() > revealed + L.ancientMs + L.abandonMs + 2 * DEADLINE_MARGIN_MS, Boolean, 15_000);
        // It wakes: she hears of the match, and of bob's leaving, before the server has her void.
        line.set('down', 'pass');
        await until('her claims are decided', () => claims.length > 0, Boolean, 10_000);
        expect(claims[0].result).toMatchObject({ ok: false, code: 'not-playing' });
        line.set('up', 'pass');
        const claim = await onServer('her win', mid, (m) => m.result?.claim);
        expect(claim).toMatchObject({ w: alice.uid, by: alice.uid, why: 'abandon' });
        await until('final', () => sA.outcome.kind === 'final');
      } finally {
        watch.dispose();
      }
    }, 60_000);

    it('a player\'s own page whose clock is ahead: it can\'t end their time before it is over', async () => {
      const { mid, mover, sM, sW } = await started();
      const { at } = sM.state()!.deadline!;
      const watch = attachResilience(sM, { client: mover.client, visibility: null, logger: { warn: () => {}, info: () => {} } });
      try {
        mover.skew = 1_500;
        await until('the timeout', () => sW.seq() === 1, Boolean, 10_000);
        const entry = (await readMatch(mid)).actions![actionKey(1)];
        expect(entry).toMatchObject({ a: '{"t":"claimTimeout"}', due: at });
        expect(entry.at).toBeGreaterThanOrEqual(at);
      } finally {
        watch.dispose();
      }
    }, 60_000);
  });

  describe('a modified client', () => {
    const TS = (p: Player) => p.client.sdk.database.serverTimestamp();
    const write = (p: Player, values: Record<string, unknown>) => p.client.sdk.database.update(p.client.sdk.database.ref(p.client.db), values);
    /** What `p`'s own page shows at `path`: its unanswered writes too. */
    const shown = (p: Player, path: string): { value: unknown } => {
      const seen = { value: null as unknown };
      p.client.sdk.database.onValue(p.client.sdk.database.ref(p.client.db, path), (snap) => void (seen.value = snap.val()));
      return seen;
    };

    it('a false start marker that arrives while the honest page\'s own void is on its way: disputed as soon as that is refused', async () => {
      const { mid, sessions } = await atThePicks();
      const sA = sessions[alice.uid];
      expect(await sA.pick('misty_isle')).toEqual({ ok: true });
      await sessions[bob.uid].dispose();
      const line = lines[alice.uid];
      line.set('up', 'hold');
      const own = shown(alice, voidPath(mid));
      await until('her void is on its way', () => own.value !== null, Boolean, 10_000);
      await write(bob, { ...pickUpdate(mid, bob.uid, 'nest_of_swarm', TS(bob)), ...startUpdate(mid, bob.uid, bob.uid, 'bad', TS(bob)) });
      await until('she finds it', () => sA.finding !== null);
      expect(sA.finding).toMatchObject({ seq: 0, why: 'start' });
      expect((await readMatch(mid)).result).toBeUndefined();
      line.set('up', 'pass');
      const dispute = await onServer('her dispute', mid, (m) => m.result?.dispute?.[alice.uid]);
      expect(dispute).toMatchObject({ seq: 0, why: 'start' });
      await until('no contest', () => sA.outcome.kind === 'nocontest');
    }, 60_000);

    it('a reveal that doesn\'t match, while the honest page\'s own claim is on its way: the same', async () => {
      const mid = await pair(alice, bob);
      const sA = session(alice, mid);
      await sA.start();
      const secret = (label: string) => createHash('sha256').update(`${label} ${mid}`).digest('hex');
      const hash = (hex: string) => createHash('sha256').update(Buffer.from(hex, 'hex')).digest('hex');
      await write(bob, { [commitPath(mid, bob.uid)]: { h: hash(secret('one')), at: TS(bob) } });
      await until('she reveals', () => sA.setup().r?.[alice.uid]);
      const line = lines[alice.uid];
      line.set('up', 'hold');
      const own = shown(alice, `matches/${mid}/result/claim`);
      await until('her claim is on its way', () => own.value !== null, Boolean, 10_000);
      await write(bob, { [revealPath(mid, bob.uid)]: { s: secret('another'), at: TS(bob) } });
      await until('she finds it', () => sA.finding !== null);
      line.set('up', 'pass');
      expect(await onServer('her dispute', mid, (m) => m.result?.dispute?.[alice.uid])).toMatchObject({ seq: 0, why: 'reveal' });
      await until('no contest', () => sA.outcome.kind === 'nocontest');
    }, 60_000);

    it('a false toAct that is taken back, and a slow line: the first claim that is refused brings the stored head, before the next one is sent', async () => {
      const watched = { [alice.uid]: instrument(alice.client), [bob.uid]: instrument(bob.client) };
      const { mid, mover: cheat, waiter: honest, sM, sW } = await started(({ uid }) => ({ client: watched[uid].client }));
      const { refused } = watched[honest.uid];
      /** A move after which its player is still asked: written with a false toAct, it starts the other one's clock. */
      const keeps = (s: GameState): GameAction => legalActions(s, cheat.uid, cheat.now()).find(({ action, next }) => {
        if (action.t === 'concede' || toActOf(next) !== cheat.uid) return false;
        const passed = applyAction(next, cheat.uid, { t: 'claimTimeout' }, { now: cheat.now(), online: true });
        return passed.ok && !passed.state.winner;
      })!.action;
      const state = sM.state()!;
      await sM.dispose();
      const send = async (from: GameState, seq: number, action: GameAction, toAct?: string): Promise<GameState> => {
        const p = prepareMove(from, cheat.uid, action, { mid, seq, now: cheat.now() });
        if (!p.ok) throw new Error(p.reason);
        const { meta, head } = await readMatch(mid);
        await write(cheat, moveUpdate({ ...p.write, ...(toAct && { toAct }) }, TS(cheat), { meta, head: head! }));
        return p.next;
      };
      const after = await send(state, 1, keeps(state), honest.uid);
      await sleep(L.turnGraceMs + 100);
      await send(after, 2, { t: 'claimTimeout' });
      await until('she has both', () => sW.seq() === 2);
      expect(sW.finding).toBeNull();
      lines[honest.uid].delayMs = SLOW_MS;
      const watch = attachResilience(sW, { client: honest.client, visibility: null, logger: { warn: () => {}, info: () => {} } });
      try {
        // Whoever is asked now, her page is the next to write: her own timeout, or a claim of the cheat's.
        await until('she finds it', () => sW.finding !== null, Boolean, 20_000);
        expect(refused).toHaveLength(1);
        expect(sW.finding).toMatchObject({ seq: 2, why: 'toAct' });
        expect(await onServer('her dispute', mid, (m) => m.result?.dispute?.[honest.uid])).toMatchObject({ seq: 2, why: 'toAct' });
      } finally {
        watch.dispose();
      }
    }, 60_000);
  });
});
