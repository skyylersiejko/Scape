// A connection lost in the middle of a match, counted on the wire between one client and the
// emulator: a page that comes back gets the moves it missed, and not the whole log again.
//
// Skipped unless FIREBASE_DATABASE_EMULATOR_HOST is set; run like session.emulator.test.ts, on the
// same project.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { LIMITS, TEST_LIMITS, actionKey, type Limits } from '../../../src/net/contract';
import type { OnlineMatchSession } from '../../../src/match/online/session';
import { toActOf } from '../../../src/match/online/moves';
import { relayTo, type Relay } from '../../lib/relay';
import { chooseAction, seededRandom } from './driver';
import { DB_HOST, PROJECT_ID, createPlayer, emulatorConfig, loadRules, pair, readMatch, sessionFor, until, type Player } from './emulator';

/** The test windows, and a log as long as a real match's. */
const LONG: Limits = Object.freeze({ ...TEST_LIMITS, maxSeq: LIMITS.maxSeq, maxActsPerPlayer: LIMITS.maxActsPerPlayer });

describe.skipIf(!DB_HOST)(`a connection lost in a match (${PROJECT_ID})`, () => {
  let env: RulesTestEnvironment | null = null;
  let relay: Relay;
  /** Her line goes through the relay. */
  let alice: Player;
  let bob: Player;
  const open: OnlineMatchSession[] = [];
  const rand = seededRandom(7);

  beforeAll(async () => {
    env = await loadRules(LONG);
    relay = await relayTo(DB_HOST);
    const config = emulatorConfig();
    alice = await createPlayer({ ...config, databasePort: relay.port }, 'alice', undefined);
    bob = await createPlayer(config, 'bob', null);
  }, 60_000);

  afterEach(async () => {
    relay.deaf = false;
    for (const s of open.splice(0)) await s.dispose();
  });

  afterAll(async () => {
    await alice?.close();
    await bob?.close();
    relay?.close();
    await env?.cleanup();
  });

  const toAct = (s: OnlineMatchSession) => toActOf(s.state()!);
  const inSync = (a: OnlineMatchSession, b: OnlineMatchSession) =>
    until('both at the same move', () => [a.seq(), b.seq()], ([x, y]) => x === y);
  /** Any legal move of the player who is to act, sent by their own session. */
  const move = (s: OnlineMatchSession) => s.submit(chooseAction(s.state()!, s.viewerUid, s.serverNow(), rand, 'slow')!);

  /** A match of these two after at least `moves` moves, at a moment when it is for `who` to act. */
  async function underWay(moves: number, who: Player) {
    const mid = await pair(alice, bob);
    const [a, b] = [alice, bob].map((p) => sessionFor(p, mid, LONG));
    open.push(a, b);
    await Promise.all([a.start(), b.start()]);
    await until('both picking', () => [a.phase, b.phase], (phases) => phases.every((p) => p === 'picking'));
    expect(await a.pick('misty_isle')).toEqual({ ok: true });
    expect(await b.pick('nest_of_swarm')).toEqual({ ok: true });
    await until('both playing', () => [a.phase, b.phase], (phases) => phases.every((p) => p === 'playing'));
    await playTo(a, b, moves, who);
    return { mid, a, b };
  }

  async function playTo(a: OnlineMatchSession, b: OnlineMatchSession, moves: number, who: Player): Promise<void> {
    for (await inSync(a, b); a.seq() < moves || toAct(a) !== who.uid; await inSync(a, b)) {
      expect((await move(toAct(a) === alice.uid ? a : b)).ok).toBe(true);
    }
  }

  const line = () => alice.client.sdk.database;

  it('what comes again: each move that was missed, once, and none of the others', async () => {
    const { a, b } = await underWay(20, bob);
    for (const missed of [0, 1, 3]) {
      await playTo(a, b, a.seq() + 8, bob);
      const before = a.seq();
      line().goOffline(alice.client.db);
      await until('her page to know', () => !a.isConnected);
      for (let i = 0; i < missed && toAct(b) === bob.uid; i++) expect((await move(b)).ok).toBe(true);
      const from = relay.frames.length;
      line().goOnline(alice.client.db);
      await until('back', () => a.isConnected);
      await a.catchUp();
      expect(a.seq()).toBe(b.seq());

      // The log goes on from there, through the same line.
      expect((await move(toAct(a) === alice.uid ? a : b)).ok).toBe(true);
      await inSync(a, b);
      const text = relay.frames.slice(from).filter((f) => f.dir === 'in').map((f) => f.text).join('');
      const came = Array.from({ length: a.seq() }, (_, i) => text.split(`"${actionKey(i + 1)}"`).length - 1);
      expect(came.slice(0, before).every((n) => n === 0), 'none that she had').toBe(true);
      if (missed > 0) expect(b.seq() - 1 - before, 'she did miss some').toBeGreaterThan(0);
      expect(came.slice(before, -1).every((n) => n === 1), `each missed one once: ${came.slice(before)}`).toBe(true);
    }
  }, 90_000);

  it('her own move, on its way as the line goes: taken once, at the time that the server gave it', async () => {
    const { mid, a, b } = await underWay(12, alice);
    const before = a.seq();
    relay.deaf = true;
    const from = relay.frames.length;
    const sent = move(a);
    await until('the opponent to have it', () => b.seq() === before + 1);
    line().goOffline(alice.client.db);
    relay.deaf = false;
    line().goOnline(alice.client.db);
    // The SDK sends it again, and the server has it already. Either way the page ends up with it.
    await sent;
    await until('her page to have it', () => a.seq() === before + 1 && !a.state()!.winner);
    expect(a.head()).toEqual((await readMatch(mid)).head);
    expect(a.digestLog()).toEqual(b.digestLog());
    // The clocks go by that time.
    expect(a.state()).toEqual(b.state());
    expect(relay.frames.length).toBeGreaterThan(from);

    await playTo(a, b, before + 6, alice);
    expect(a.head()).toEqual((await readMatch(mid)).head);
    expect([a.finding, b.finding]).toEqual([null, null]);
  }, 60_000);
});
