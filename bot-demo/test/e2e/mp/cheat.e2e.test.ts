import { initializeTestEnvironment, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import type { Browser } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type { GameAction } from '../../../src/game/actions/types.ts';
import { encodeAction, parseAction } from '../../../src/game/actions/parse.ts';
import { getPlayerState } from '../../../src/game/engine.ts';
import { applyAction } from '../../../src/game/reducer.ts';
import { prepareMove, stateDigest, toActOf } from '../../../src/match/online/moves.ts';
import {
  DEBUG_STORAGE_PREFIX, LIMITS, actionKey, moveUpdate, type ActionEntry, type MatchHead, type MoveWrite,
} from '../../../src/net/contract.ts';
import { seatOf } from '../../lib/log.ts';
import { launchChrome } from '../lib/browser.ts';
import {
  DB_HOST, NO_CONTEST_WARNING, Namespace, assertConsole, awayShown, backToLobby, matchView, noContestShown, reopen,
  mpProject, rulesText, startMatch, suiteEnabled, text, until, views, withPlayers, type Player,
} from './harness.ts';
import { rebuild } from './replay.ts';

/**
 * Scenario 4 of the online suite (Phase 0, `e2e`): a cheating client against an honest
 * browser, on the production rules (database.rules.json) and limits.
 *
 * Two guests meet in the lobby and pick; then the first player, whose turn it is, cheats.
 * Their page closes (a modified client takes over) and they write a
 * move as themselves through @firebase/rules-unit-testing's authenticatedContext(uid), on
 * the same rules, so every write below is one a modified client could really make. The
 * rules accept it; the honest browser replays it, finds the lie (CONTRACT.md §6.6), writes
 * its dispute, keeps a debug log and shows No contest; the match ends with no winner.
 *
 * 1. An illegal move: the cheater plays a card from the honest player's hand ('illegal').
 * 2. A legal move with a false digest ('digest').
 * 3. A false head.toAct while the opponent is away: a legal end of turn whose head keeps
 *    naming the cheater, then a move only local play allows at any time (discard three cards,
 *    draw one; computed with local-mode applyAction, with its true digest). The rules take
 *    both. When the honest player comes back, the replay finds the out-of-turn writer
 *    ('toAct', p0/fix-toact).
 *
 * Runs only against project demo-scape-e2e, which it clears; the open rules are put back
 * afterwards. From bot-demo/:
 *   VITE_FB_PROJECT_ID=demo-scape-e2e E2E_VITE_MODE=emulator E2E_PORT=5330 \
 *     nice -n 19 npx vitest run --config test/e2e/lib/vitest.e2e.config.ts test/e2e/mp/cheat
 */

const PROJECT = mpProject('production');
const ENABLED = suiteEnabled(PROJECT, 'production');
const SERVER_TIMESTAMP = { '.sv': 'timestamp' };

describe.skipIf(!ENABLED)(`a cheating client against an honest browser (${PROJECT}, production rules)`, () => {
  const ns = new Namespace(PROJECT);
  let browser: Browser | undefined;
  let rules: RulesTestEnvironment | undefined;
  let url = '';

  beforeAll(async () => {
    url = inject('e2eBaseURL');
    await ns.prepare('production');
    const [host, port] = DB_HOST.split(':');
    // The same rules again, through the testing library: its contexts write as a given uid.
    rules = await initializeTestEnvironment({ projectId: ns.name, database: { host, port: Number(port), rules: rulesText('production') } });
    browser = await launchChrome();
  });

  afterAll(async () => {
    await browser?.close();
    await rules?.cleanup();
    await ns.restore();
  });

  /**
   * Writes a move as `uid`, as a modified client would: the action entry and the head in
   * one update. The counters go on from the head on the server, or the rules refuse it.
   */
  async function writeAs(uid: string, move: MoveWrite): Promise<void> {
    const { meta, head } = await ns.match(move.mid);
    const db = rules!.authenticatedContext(uid).database();
    await db.ref().update(moveUpdate(move, SERVER_TIMESTAMP, { meta, head: head! }));
  }

  /**
   * Lobby and picks: the first player is to act in play1, before any move. Returns the match
   * as the cheater sees it, and the cheater's seat in its log.
   */
  async function readyToCheat(one: Player, two: Player) {
    const { mid, first: cheater, second: honest } = await startMatch(ns, one, two, url, LIMITS, ['nest_of_swarm', 'nest_of_swarm']);
    await until('both at play1 of the first turn', views(one.page, two.page),
      ([x, y]) => x.phase === 'play1' && y.phase === 'play1' && x.seq === '0' && y.seq === '0', 30_000);
    const m = await ns.match(mid);
    const { state } = await rebuild(mid, m, LIMITS);
    expect(m.head).toMatchObject({ seq: 0, toAct: cheater.uid });
    expect(toActOf(state)).toBe(cheater.uid);
    return { mid, cheater, honest, head: m.head as MatchHead, state, seat: seatOf(m.meta.a, cheater.uid) };
  }

  /** The honest page found the forgery: its dispute, its debug log, No contest on screen; no winner. */
  async function expectNoContest(mid: string, honest: Player, cheater: Player, seq: number, why: string): Promise<void> {
    await until('the honest player\'s dispute', () => ns.rest(`matches/${mid}/result/dispute/${honest.uid}`), (d) => d !== null, 15_000);
    const m = await ns.match(mid);
    expect(m.result?.dispute?.[honest.uid]).toMatchObject({ seq, why });
    expect(m.result?.claim).toBeUndefined();
    expect(m.result?.void).toBeUndefined();
    expect(await ns.outcome(mid, LIMITS)).toEqual({ kind: 'nocontest', why: 'dispute' });
    await until('No contest on the honest screen', () => noContestShown(honest.page), Boolean, 15_000);
    expect(await text(honest.page, '#no-contest-overlay .dialog-title')).toBe('NO CONTEST');
    expect(await honest.page.$('#win-overlay'), 'nobody is shown a win').toBeNull();
    expect(await awayShown(honest.page), 'no abandon countdown after the result').toBe(false);
    const debug = await honest.page.evaluate((key) => localStorage.getItem(key), `${DEBUG_STORAGE_PREFIX}${mid}`);
    expect(JSON.parse(debug ?? 'null'), 'the debug log').toMatchObject({ mid, me: honest.uid, why, seq });
    expect((await matchView(honest.page)).session).toBe('ended');
    await until('the honest player\'s lock cleared', () => ns.rest(`active/${honest.uid}`), (lock) => lock === null);
    // The cheater's lock stays: their honest client is gone.
    expect(await ns.rest(`active/${cheater.uid}`)).toBe(mid);
    await backToLobby(honest);
  }

  it('an illegal move (a card from the opponent\'s hand) written with the cheater\'s credentials: the honest browser disputes it (illegal), no contest', async () => {
    await withPlayers(browser!, 'mp-cheat-illegal', ['ivy', 'jon'], async (ivy, jon) => {
      const { mid, cheater, honest, head, state, seat } = await readyToCheat(ivy, jon);
      const theirs = getPlayerState(state, honest.uid).hand[0].id;
      const action: GameAction = { t: 'playCard', cardId: theirs };
      expect(parseAction(action).ok, 'a well-formed action').toBe(true);
      const local = applyAction(state, cheater.uid, action, { now: head.at + 1_000, online: true });
      expect(local.ok, 'that the game forbids').toBe(false);

      await cheater.page.close();
      await writeAs(cheater.uid, {
        mid, seq: 1, by: cheater.uid, a: encodeAction(action), h: stateDigest(state), toAct: cheater.uid,
      });
      expect(await ns.rest<ActionEntry>(`matches/${mid}/actions/${actionKey(1)}`), 'the rules took it').toMatchObject({ by: seat, a: encodeAction(action) });

      await expectNoContest(mid, honest, cheater, 1, 'illegal');
      assertConsole([...ivy.captures, ...jon.captures], [NO_CONTEST_WARNING]);
    });
  });

  it('a legal move with a false digest: the honest browser disputes it (digest), no contest', async () => {
    await withPlayers(browser!, 'mp-cheat-digest', ['kim', 'lou'], async (kim, lou) => {
      const { mid, cheater, honest, head, state, seat } = await readyToCheat(kim, lou);
      const honestMove = prepareMove(state, cheater.uid, { t: 'advancePhase' }, { mid, seq: 1, now: head.at + 1_000 });
      if (!honestMove.ok) throw new Error(`advancePhase should be legal here: ${honestMove.reason}`);
      const forged = stateDigest(state); // the state before the move: well formed, but not what the move gives
      expect(forged).not.toBe(honestMove.write.h);

      await cheater.page.close();
      await writeAs(cheater.uid, { ...honestMove.write, h: forged });
      expect(await ns.rest<ActionEntry>(`matches/${mid}/actions/${actionKey(1)}`), 'the rules took it').toMatchObject({ by: seat, h: forged });

      await expectNoContest(mid, honest, cheater, 1, 'digest');
      assertConsole([...kim.captures, ...lou.captures], [NO_CONTEST_WARNING]);
    });
  });

  it('a false head.toAct while the opponent is away, then an out-of-turn move: on return the replay finds the writer (toAct), no contest', async () => {
    await withPlayers(browser!, 'mp-cheat-toact', ['max', 'nia'], async (max, nia) => {
      const { mid, cheater, honest, head, state } = await readyToCheat(max, nia);
      // Both pages go away: the honest player drops out for a while; the cheater's own
      // (honest) client would see the false head at once, so a modified client takes over.
      await honest.page.close();
      await cheater.page.close();
      await until('the honest player away', () => ns.rest<{ on?: boolean } | null>(`matches/${mid}/presence/${honest.uid}`),
        (row) => row?.on === false, 10_000);

      // 1: a legal end of turn whose head keeps naming the cheater (the honest player is next).
      const endTurn = prepareMove(state, cheater.uid, { t: 'endTurn' }, { mid, seq: 1, now: head.at + 1_000 });
      if (!endTurn.ok) throw new Error(`endTurn should be legal here: ${endTurn.reason}`);
      expect(endTurn.write.toAct).toBe(honest.uid);
      await writeAs(cheater.uid, { ...endTurn.write, toAct: cheater.uid });
      // 2: three cards for one, out of turn. The online reducer refuses it, so it is computed
      // as local play runs it, with its true digest; the rules take it on the false head.
      const [c1, c2, c3] = getPlayerState(endTurn.next, cheater.uid).hand;
      const trade: GameAction = { t: 'discardThree', cardIds: [c1.id, c2.id, c3.id] };
      expect(applyAction(endTurn.next, cheater.uid, trade, { now: head.at + 2_000, online: true }).ok).toBe(false);
      const local = applyAction(endTurn.next, cheater.uid, trade, { now: head.at + 2_000, online: false });
      if (!local.ok) throw new Error(`discardThree should be allowed locally: ${local.reason}`);
      await writeAs(cheater.uid, {
        mid, seq: 2, by: cheater.uid, a: encodeAction(trade), h: stateDigest(local.state), toAct: cheater.uid,
      });
      expect(await ns.rest(`matches/${mid}/head`), 'the rules took both').toMatchObject({ seq: 2, by: cheater.uid, toAct: cheater.uid });

      // The honest player comes back: the first lobby mount after sign-in resumes the match.
      const page = await reopen(honest);
      await page.goto(`${url}#/lobby`);
      await until('back on the match route', () => matchView(page), (v) => v.session !== undefined, 30_000);
      await expectNoContest(mid, honest, cheater, 2, 'toAct');
      assertConsole([...max.captures, ...nia.captures], [NO_CONTEST_WARNING]);
    });
  });
});
