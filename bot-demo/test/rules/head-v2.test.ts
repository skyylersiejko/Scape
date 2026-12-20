// The counters of a head (CONTRACT.md §4.7, §6.8): na and nb count each player's
// moves for the action budget, ws is when the window of the player to act
// started. Everything else about heads is in moves.test.ts.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ActionType } from '../../src/game/actions/types';
import { BUDGET_FREE_ACTIONS, headPath, moveUpdate, startUpdate, type MoveWrite } from '../../src/net/contract';
import {
  DB_EMU, L, SKEW, TS, assertFails, assertSucceeds, cast, dig, newMid, openSuite, payload, seedMatch, sleep, upd, waitPast, type MatchSeed, type Suite,
} from './helpers';

type Counters = { na?: unknown; nb?: unknown; ws?: unknown };
interface Game { m: string; a: string; b: string; c: string }

const ago = (ms: number) => Date.now() - ms;
/** An ordinary action: any type that the budget counts. */
const PASS = 'passPriority';

describe.skipIf(!DB_EMU)('head counters: na, nb, ws', () => {
  let s: Suite;
  beforeAll(async () => {
    s = await openSuite('headv2');
  });
  afterAll(() => s?.close());

  async function match(stage: MatchSeed['stage'] = 'started', head: Record<string, unknown> = {}, extra: Partial<MatchSeed> = {}): Promise<Game> {
    const { a, b, c } = cast();
    const m = newMid();
    await seedMatch(s, m, { a, b, stage, ...extra });
    if (stage === 'started') await s.patch(Object.fromEntries(Object.entries(head).map(([k, v]) => [`${headPath(m)}/${k}`, v])));
    return { m, a, b, c };
  }
  const head = (g: Game) => s.get(headPath(g.m));
  /** The next move as the contract builds it on the stored head, with `wrong` written over its counters. */
  async function next(g: Game, by: string, t: ActionType, toAct: string, wrong: Counters = {}, claim?: MoveWrite['claim']) {
    const before = await s.get(`matches/${g.m}`);
    const seq = before.head.seq + 1;
    const u = moveUpdate({ mid: g.m, seq, by, a: payload(t), h: dig(`s${seq}`), toAct, claim }, TS, before);
    return { ...u, [headPath(g.m)]: { ...(u[headPath(g.m)] as object), ...wrong } };
  }
  const play = async (g: Game, by: string, t: ActionType, toAct: string, wrong?: Counters, claim?: MoveWrite['claim']) =>
    upd(s.as(by), await next(g, by, t, toAct, wrong, claim));

  describe('the start marker', () => {
    const start = (g: Game, by: string, wrong: Counters = {}) => {
      const u = startUpdate(g.m, by, g.a, dig('start'), TS);
      return upd(s.as(by), { [headPath(g.m)]: { ...(u[headPath(g.m)] as object), ...wrong } });
    };

    it('allowed: by either player, nobody has moved and the first window starts now', async () => {
      for (const who of ['a', 'b'] as const) {
        const g = await match('picked');
        await assertSucceeds(start(g, g[who]));
        const h = await head(g);
        expect(h).toEqual({ seq: 0, by: g[who], at: h.ws, toAct: g.a, h: dig('start'), na: 0, nb: 0, ws: h.ws });
        expect(Math.abs(h.ws - Date.now())).toBeLessThan(SKEW);
      }
    });

    it('denied: any other count, a window from another time, or one of the three missing', async () => {
      const g = await match('picked');
      const wrong: Counters[] = [
        { na: 1 }, { nb: 1 }, { na: -1 }, { nb: -1 }, { na: '0' }, { nb: false },
        { ws: 0 }, { ws: ago(SKEW) }, { ws: Date.now() + SKEW }, { ws: 'now' },
        { na: null }, { nb: null }, { ws: null }, { na: null, nb: null, ws: null },
      ];
      for (const w of wrong) await assertFails(start(g, g.a, w));
      expect(await head(g)).toBeNull();
      await assertSucceeds(start(g, g.a));
    });
  });

  describe('na and nb', () => {
    it("allowed: a move counts for its writer alone, whoever acts next, the waiting player's included", async () => {
      const g = await match();
      const counts = async () => {
        const { na, nb } = await head(g);
        return [na, nb];
      };
      await assertSucceeds(play(g, g.a, PASS, g.a));
      expect(await counts()).toEqual([1, 0]);
      await assertSucceeds(play(g, g.a, 'playCard', g.b));
      expect(await counts()).toEqual([2, 0]);
      await assertSucceeds(play(g, g.b, PASS, g.a));
      expect(await counts()).toEqual([2, 1]);
      await s.put(`${headPath(g.m)}/at`, ago(L.turnMs + SKEW));
      await assertSucceeds(play(g, g.b, 'claimTimeout', g.a)); // b times a out, and a has the turn again
      expect(await counts()).toEqual([2, 2]);
      await assertSucceeds(play(g, g.a, 'concede', '', {}, { w: g.b, why: 'concede' }));
      expect(await counts()).toEqual([3, 2]);
    });

    it('denied: a move that is not counted, counted twice, counted for the other player, or that starts again at 0', async () => {
      for (const [me, mine, theirs] of [['a', 'na', 'nb'], ['b', 'nb', 'na']] as const) {
        const g = await match('started', { [mine]: 5, [theirs]: 7, seq: 12 });
        await s.put(`${headPath(g.m)}/toAct`, g[me]);
        const other = me === 'a' ? g.b : g.a;
        const wrong: Counters[] = [
          { [mine]: 5 }, { [mine]: 7 }, { [mine]: 0 }, { [mine]: 1 }, { [mine]: 4 }, { [mine]: '6' }, { [mine]: null },
          { [theirs]: 8 }, { [theirs]: 6 }, { [theirs]: 0 }, { [theirs]: null }, { [mine]: 5, [theirs]: 8 },
        ];
        for (const toAct of [g[me], other]) {
          for (const w of wrong) await assertFails(play(g, g[me], PASS, toAct, w));
        }
        expect(await head(g)).toMatchObject({ seq: 12, [mine]: 5, [theirs]: 7 });
        await assertSucceeds(play(g, g[me], PASS, other));
        expect(await head(g)).toMatchObject({ seq: 13, [mine]: 6, [theirs]: 7 });
      }
    });

    it('denied: changing a counter without a move, or leaving one for later', async () => {
      const g = await match('started', { na: 3, nb: 2, seq: 5 });
      const at = `${headPath(g.m)}`;
      for (const w of [{ na: 0 }, { nb: 0 }, { ws: 0 }, { ws: TS }, { na: 4 }, { na: null }]) {
        await assertFails(upd(s.as(g.a), Object.fromEntries(Object.entries(w).map(([k, v]) => [`${at}/${k}`, v]))));
      }
      const u = await next(g, g.a, PASS, g.a);
      const { na: _na, nb: _nb, ws: _ws, ...without } = u[at] as Record<string, unknown>;
      await assertFails(upd(s.as(g.a), { ...u, [at]: without })); // a head of version 1
      await assertFails(upd(s.as(g.a), { ...u, [at]: { ...(u[at] as object), nc: 0 } }));
      await assertSucceeds(upd(s.as(g.a), u));
    });

    it('denied: any move on a stored head that lacks a counter (nothing to count on from)', async () => {
      for (const gone of ['na', 'nb', 'ws', 'at'] as const) {
        const g = await match('started', { [gone]: null });
        const right = { na: 1, nb: 0, ws: (await head(g)).ws ?? null };
        for (const guess of gone === 'at' ? [right] : [0, 1, TS, null].map((v) => ({ ...right, [gone]: v }))) {
          await assertFails(upd(s.as(g.a), {
            [`matches/${g.m}/actions/s000001`]: { by: 'a', a: payload(PASS), at: TS, h: dig('s1') },
            [headPath(g.m)]: { seq: 1, by: g.a, at: TS, toAct: g.a, h: dig('s1'), ...guess },
          }));
        }
        expect((await head(g)).seq).toBe(0);
      }
    });

    it('field by field: a move that leaves counters out is refused, or the stored head is the right one all the same', async () => {
      let passed = 0;
      for (const toAct of ['a', 'b'] as const) {
        for (const omit of [[], ['na'], ['nb'], ['ws'], ['na', 'nb'], ['na', 'ws'], ['nb', 'ws'], ['na', 'nb', 'ws']]) {
          const g = await match('started', { na: 3, nb: 4, seq: 7, ws: ago(500) });
          const before = await head(g);
          const u = await next(g, g.a, PASS, g[toAct]);
          const { [headPath(g.m)]: row, ...rest } = u;
          const fields = Object.entries(row as object).filter(([f]) => !omit.includes(f)).map(([f, v]) => [`${headPath(g.m)}/${f}`, v]);
          const ok = await upd(s.as(g.a), { ...rest, ...Object.fromEntries(fields) }).then(() => true, () => false);
          const after = await head(g);
          if (!ok) expect(after).toEqual(before);
          else {
            passed += 1;
            expect(after).toMatchObject({ seq: 8, na: 4, nb: 4, ws: toAct === 'a' ? before.ws : after.at });
          }
          // Only what doesn't change may be left out.
          expect(ok).toBe(!omit.includes('na') && !(omit.includes('ws') && toAct === 'b'));
        }
      }
      expect(passed).toBe(6);
    });

    it('race: both tabs of the pending player send the same move; one lands and it counts once', async () => {
      const g = await match();
      for (let i = 1; i <= 5; i++) {
        const u = await next(g, g.a, PASS, g.a);
        const sent = await Promise.allSettled([upd(s.as(g.a), u), upd(s.as(g.a), u)]);
        expect(sent.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
        expect(await head(g)).toMatchObject({ seq: i, na: i, nb: 0 });
      }
    });
  });

  describe('ws', () => {
    it('allowed: the window goes on while the turn stays, also through a timeout, and a new one starts when it changes hands or the game ends', async () => {
      const began = ago(2_000);
      const g = await match('started', { ws: began, at: ago(L.turnMs + SKEW) });
      await assertSucceeds(play(g, g.b, 'claimTimeout', g.a));
      await assertSucceeds(play(g, g.a, PASS, g.a));
      expect(await head(g)).toMatchObject({ seq: 2, toAct: g.a, ws: began });
      await assertSucceeds(play(g, g.a, PASS, g.b));
      const two = await head(g);
      expect(two).toMatchObject({ seq: 3, toAct: g.b, ws: two.at });
      expect(two.ws).toBeGreaterThan(began);
      await sleep(30);
      await assertSucceeds(play(g, g.b, PASS, g.b));
      expect((await head(g)).ws).toBe(two.ws);
      await assertSucceeds(play(g, g.b, 'endTurn', '', {}, { w: g.b, why: 'game' }));
      const end = await head(g);
      expect(end).toMatchObject({ toAct: '', ws: end.at });
    });

    it('denied: a window that starts again although the turn stays, or any other time', async () => {
      const g = await match('started', { ws: ago(2_000) });
      const { ws } = await head(g);
      for (const wrong of [TS, ws + 1, ws - 1, Date.now() - SKEW, 0, String(ws), null]) await assertFails(play(g, g.a, PASS, g.a, { ws: wrong }));
      await assertSucceeds(play(g, g.a, PASS, g.a));
    });

    it('denied: an old window, a guessed time or none when the turn changes hands or the game ends', async () => {
      const g = await match('started', { ws: ago(2_000) });
      const { ws } = await head(g);
      for (const wrong of [ws, ago(SKEW), Date.now() + SKEW, 0, null]) {
        await assertFails(play(g, g.a, PASS, g.b, { ws: wrong }));
        await assertFails(play(g, g.a, PASS, '', { ws: wrong }, { w: g.a, why: 'game' }));
      }
      await assertSucceeds(play(g, g.a, PASS, g.b));
    });
  });

  describe('the turn window: the waiting player may claim the timeout windowMs after it started', () => {
    it('allowed: once it is over, however recent the last action; then again for every further step of the same turn', async () => {
      const g = await match('started', { ws: ago(L.windowMs + SKEW) });
      await assertSucceeds(play(g, g.b, 'claimTimeout', g.a));
      await assertSucceeds(play(g, g.a, PASS, g.a));
      await assertSucceeds(play(g, g.b, 'claimTimeout', g.a));
      await assertSucceeds(play(g, g.b, 'claimTimeout', g.b)); // the step that ended a's turn
      await assertSucceeds(play(g, g.b, PASS, g.a));
      await assertFails(play(g, g.b, 'claimTimeout', g.a)); // a's new window has just started
    });

    it('denied: before it is over; anything but a timeout; somebody who is not in the match', async () => {
      const early = await match('started', { ws: ago(L.windowMs - SKEW) });
      await assertFails(play(early, early.b, 'claimTimeout', early.a));
      await assertFails(play(early, early.b, 'claimTimeout', early.b));
      const g = await match('started', { ws: ago(L.windowMs + SKEW) });
      for (const t of [PASS, 'endTurn', 'advancePhase', 'playCard'] as const) await assertFails(play(g, g.b, t, g.a));
      const u = await next(g, g.b, 'claimTimeout', g.a);
      await assertFails(upd(s.as(g.c), u));
      await assertFails(upd(s.anon(), u));
      await assertSucceeds(upd(s.as(g.b), u));
    });

    it('server time: a player who acts before every deadline and keeps the turn is timed out after windowMs, not before', async () => {
      const g = await match();
      const { ws } = await head(g);
      let refused = 0;
      while (Date.now() - ws < L.windowMs - 600) {
        await assertSucceeds(play(g, g.a, PASS, g.a)); // never turnMs without an action
        await assertFails(play(g, g.b, 'claimTimeout', g.a));
        refused += 1;
        await sleep(Math.min(1_500, Math.max(50, L.windowMs - 500 - (Date.now() - ws))));
      }
      expect(refused).toBeGreaterThanOrEqual(5);
      await assertSucceeds(play(g, g.a, PASS, g.a));
      await waitPast(ws, L.windowMs, 60);
      const last = await head(g);
      expect(last.ws).toBe(ws);
      expect(Date.now() - last.at).toBeLessThan(L.turnMs); // the last action alone would not be late yet
      await assertSucceeds(play(g, g.b, 'claimTimeout', g.a));
      expect((await head(g)).at - ws).toBeGreaterThanOrEqual(L.windowMs);
    }, 30_000);
  });

  describe('the action budget', () => {
    const max = L.maxActsPerPlayer;

    it('allowed: maxActsPerPlayer moves, played one after another; denied: the next one, in any shape', async () => {
      const g = await match();
      for (let i = 1; i <= max; i++) await assertSucceeds(play(g, g.a, PASS, g.a));
      expect(await head(g)).toMatchObject({ seq: max, na: max, nb: 0 });
      for (const t of [PASS, 'playCard', 'advancePhase', 'endTurn', 'discard'] as const) {
        await assertFails(play(g, g.a, t, g.a));
        await assertFails(play(g, g.a, t, g.b));
      }
      await assertFails(play(g, g.a, PASS, g.b, { na: max })); // not counting it is no way out
      await assertFails(play(g, g.a, PASS, '', {}, { w: g.a, why: 'game' })); // nor is winning with it
    });

    it("each player has a budget of their own: a spent one doesn't stop the opponent", async () => {
      const g = await match('started', { na: max, nb: max - 1, seq: 2 * max - 1 });
      await s.put(`${headPath(g.m)}/toAct`, g.b);
      await assertSucceeds(play(g, g.b, PASS, g.b)); // b's last one
      await assertFails(play(g, g.b, PASS, g.a));
      const h = await match('started', { na: max - 1, nb: max, seq: 2 * max - 1 });
      await assertSucceeds(play(h, h.a, PASS, h.a));
      await assertFails(play(h, h.a, PASS, h.b));
    });

    it('allowed past the budget, in both seats: conceding and claiming a deadline, each under its own conditions', async () => {
      expect([...BUDGET_FREE_ACTIONS].sort()).toEqual(['claimAbandon', 'claimTimeout', 'concede']);
      for (const [me, them] of [['a', 'b'], ['b', 'a']] as const) {
        const spent = (o: Record<string, unknown> = {}, presence?: MatchSeed['presence']) =>
          match('started', { na: max, nb: max, seq: 2 * max, ...o }, presence ? { presence } : {});
        // Concede, as the pending and as the waiting player.
        for (const turn of [me, them]) {
          const g = await spent();
          await s.put(`${headPath(g.m)}/toAct`, g[turn]);
          await assertSucceeds(play(g, g[me], 'concede', '', {}, { w: g[them], why: 'concede' }));
        }
        // A timeout: one's own at once, the opponent's when it is due.
        const own = await spent();
        await s.put(`${headPath(own.m)}/toAct`, own[me]);
        await assertSucceeds(play(own, own[me], 'claimTimeout', own[them]));
        expect((await head(own))[me === 'a' ? 'na' : 'nb']).toBe(max + 1);
        const early = await spent();
        await s.put(`${headPath(early.m)}/toAct`, early[them]);
        await assertFails(play(early, early[me], 'claimTimeout', early[them]));
        const due = await spent({ at: ago(L.turnMs + SKEW) });
        await s.put(`${headPath(due.m)}/toAct`, due[them]);
        await assertSucceeds(play(due, due[me], 'claimTimeout', due[them]));
        // The win over somebody who left.
        const here = await spent({}, { [them]: [true, ago(L.abandonMs + SKEW)] });
        await assertFails(play(here, here[me], 'claimAbandon', '', {}, { w: here[me], why: 'abandon' }));
        const gone = await spent({}, { [them]: [false, ago(L.abandonMs + SKEW)] });
        await assertSucceeds(play(gone, gone[me], 'claimAbandon', '', {}, { w: gone[me], why: 'abandon' }));
      }
    });
  });
});
