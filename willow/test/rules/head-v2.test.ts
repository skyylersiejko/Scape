// The counters of a head (CONTRACT.md §4.7): na and nb count each player's moves
// for the action budget. The clocks beside them (ws, pw, ta, tb) are in
// clocks.test.ts, everything else about heads is in moves.test.ts.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ActionType } from '../../src/game/actions/types';
import { BUDGET_FREE_ACTIONS, headPath, moveUpdate, startUpdate, type MoveWrite } from '../../src/net/contract';
import {
  DB_EMU, L, SKEW, TS, assertFails, assertSucceeds, cast, dig, laterPick, matchNode, newMid, openSuite, payload, seedMatch, upd, type MatchSeed, type Suite,
} from './helpers';

type Counters = { na?: unknown; nb?: unknown };
interface Game { m: string; a: string; b: string; c: string }

const ago = (ms: number) => Date.now() - ms;
/** An ordinary action: any type that the budget counts. */
const PASS = 'passPriority';

describe.skipIf(!DB_EMU)('head counters: na and nb', () => {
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
    const start = async (g: Game, by: string, wrong: Counters = {}) => {
      const u = startUpdate(g.m, by, g.a, dig('start'), TS, await laterPick(s, g.m));
      return upd(s.as(by), { [headPath(g.m)]: { ...(u[headPath(g.m)] as object), ...wrong } });
    };

    it('allowed: by either player, and nobody has moved', async () => {
      for (const who of ['a', 'b'] as const) {
        const g = await match('picked');
        await assertSucceeds(start(g, g[who]));
        expect(await head(g)).toMatchObject({ seq: 0, by: g[who], na: 0, nb: 0 });
      }
    });

    it('denied: any other count, or one of the two missing', async () => {
      const g = await match('picked');
      const wrong: Counters[] = [
        { na: 1 }, { nb: 1 }, { na: -1 }, { nb: -1 }, { na: '0' }, { nb: false }, { na: null }, { nb: null }, { na: null, nb: null },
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
      await s.put(`${headPath(g.m)}/at`, ago(L.turnGraceMs + SKEW));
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
      for (const w of [{ na: 0 }, { nb: 0 }, { na: 4 }, { nb: 3 }, { na: null }, { nb: null }]) {
        await assertFails(upd(s.as(g.a), Object.fromEntries(Object.entries(w).map(([k, v]) => [`${at}/${k}`, v]))));
      }
      const u = await next(g, g.a, PASS, g.a);
      const { na: _na, nb: _nb, ...without } = u[at] as Record<string, unknown>;
      await assertFails(upd(s.as(g.a), { ...u, [at]: without }));
      await assertFails(upd(s.as(g.a), { ...u, [at]: { ...(u[at] as object), nc: 0 } }));
      await assertSucceeds(upd(s.as(g.a), u));
    });

    it('denied: any move on a stored head that lacks a counter (nothing to count on from)', async () => {
      for (const gone of ['na', 'nb', 'ws', 'pw', 'ta', 'tb', 'at'] as const) {
        const g = await match();
        const { ws, pw, ta, tb } = await head(g);
        const right = { na: 1, nb: 0, ws, pw, ta, tb };
        await s.put(`${headPath(g.m)}/${gone}`, null);
        for (const guess of gone === 'at' ? [right] : [right[gone], 0, 1, TS, null].map((v) => ({ ...right, [gone]: v }))) {
          await assertFails(upd(s.as(g.a), {
            [`matches/${g.m}/actions/s000001`]: { by: 'a', a: payload(PASS), at: TS, h: dig('s1') },
            [headPath(g.m)]: { seq: 1, by: g.a, at: TS, toAct: g.a, h: dig('s1'), ...guess },
          }));
        }
        expect((await head(g)).seq).toBe(0);
      }
    });

    it('field by field, the clocks too: a move that leaves some out is refused, or the stored head is the right one all the same', async () => {
      const fields = ['na', 'nb', 'ws', 'pw', 'ta', 'tb'] as const;
      const subsets = Array.from({ length: 2 ** fields.length }, (_, i) => fields.filter((_f, j) => i & (1 << j)));
      const { a, b } = cast();
      let passed = 0;
      for (const [me, them] of [['a', 'b'], ['b', 'a']] as const) {
        const uids = { me: { a, b }[me], them: { a, b }[them], nobody: '' };
        const db = s.as(uids.me);
        for (const to of ['me', 'them', 'nobody'] as const) {
          // The match has waited for me for 500 ms, and for the other one for 300 ms before that.
          const old = { na: 3, nb: 4, seq: 7, ws: ago(500), pw: ago(800), [`t${me}`]: 70, [`t${them}`]: 90 };
          const { meta, head: first } = matchNode({ a, b, stage: 'started', toAct: uids.me });
          const before = { meta, head: { ...first, ...old } };
          const games = subsets.map((omit) => ({ omit, m: newMid() }));
          await s.patch(Object.fromEntries(games.map(({ m }) => [`matches/${m}`, before])));
          /** What such a move changes. The rest may be left out. */
          const changes = [`n${me}`, ...(to === 'me' ? [] : ['ws', 'pw']), ...(to === 'them' ? [`t${them}`] : [])];
          const moved = { seq: 8, na: me === 'a' ? 4 : 3, nb: me === 'b' ? 5 : 4 };
          await Promise.all(games.map(async ({ omit, m }) => {
            const claim = to === 'nobody' ? { w: uids.me, why: 'game' as const } : undefined;
            const { [headPath(m)]: row, ...rest } = moveUpdate({ mid: m, seq: 8, by: uids.me, a: payload(PASS), h: dig('s8'), toAct: uids[to], claim }, TS, before);
            const byField = Object.entries(row as object).filter(([f]) => !(omit as string[]).includes(f)).map(([f, v]) => [`${headPath(m)}/${f}`, v]);
            const ok = await upd(db, { ...rest, ...Object.fromEntries(byField) }).then(() => true, () => false);
            expect([me, to, omit, ok]).toEqual([me, to, omit, !omit.some((f) => changes.includes(f))]);
            const now = await s.get(headPath(m));
            if (!ok) expect(now).toEqual(before.head);
            else if (to === 'me') expect(now).toMatchObject({ ...old, ...moved });
            else expect(now).toMatchObject({ ...old, ...moved, ws: now.at, pw: old.ws, [`t${them}`]: to === 'them' ? 390 : 90 });
            passed += ok ? 1 : 0;
          }));
        }
      }
      expect(passed).toBe(2 * (32 + 4 + 8));
    }, 30_000);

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
        const due = await spent({ at: ago(L.turnGraceMs + SKEW) });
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
