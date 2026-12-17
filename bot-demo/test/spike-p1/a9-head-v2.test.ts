// A9 (PLAN §3.7): head v2. na and nb count each player's actions, ws is when
// the pending player's window began. Do the start marker, both claimTimeout
// branches, claimAbandon and concede past the action budget work, and is every
// wrong counter or window refused?
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { claimPath, headPath, matchPath, moveUpdate, startUpdate, type MoveWrite } from '../../src/net/contract';
import { p1RulesText } from '../../tools/rules/spike-p1/lib/index.mjs';
import { DB_EMU, SKEW, TS, ago, closeAll, newMid, newUid, openSpace, sleep, type Client, type Outcome, type Space } from './helpers';
import { CONFIG, L, V2 } from './world';

interface HeadV2 { seq: number; by: string; at: number; toAct: string; h: string; na: number; nb: number; ws: number }
interface Game { mid: string; a: string; b: string; A: Client; B: Client }
type Fields = Partial<Record<'na' | 'nb' | 'ws' | 'at', unknown>>;

const h = (n: number) => `h${n}`;

describe.skipIf(!DB_EMU)('A9 head v2', () => {
  let s: Space;
  beforeAll(async () => {
    s = await openSpace('a9', p1RulesText());
    await s.put('config', CONFIG);
  });
  afterAll(closeAll);

  const head = (g: Game): Promise<HeadV2> => s.get(headPath(g.mid));
  const who = (g: Game, u: string) => (u === g.a ? g.A : g.B);

  /** A casual match with both Ancients picked and no head yet. */
  async function ready(): Promise<Game> {
    const [a, b, mid] = [newUid('hann'), newUid('hben'), newMid()];
    const each = (v: object) => ({ [a]: v, [b]: v });
    await s.patch({
      [matchPath(mid)]: {
        meta: { a, b, mode: 'casual', v: V2, at: ago(20_000) },
        setup: { c: each({ h: 'a'.repeat(64), at: ago(15_000) }), r: each({ s: 'b'.repeat(64), at: ago(10_000) }), anc: each({ d: 'misty_isle', at: ago(5_000) }) },
      },
      [`active/${a}`]: mid, [`active/${b}`]: mid,
    });
    return { mid, a, b, A: s.guest(a), B: s.guest(b) };
  }
  const startWrite = (g: Game, by: string, f: Fields = {}) => {
    const upd = startUpdate(g.mid, by, g.a, h(0), TS) as Record<string, object>;
    return { [headPath(g.mid)]: { ...upd[headPath(g.mid)], na: 0, nb: 0, ws: TS, ...f } };
  };
  async function started(): Promise<Game> {
    const g = await ready();
    expect(await g.A.update(startWrite(g, g.a))).toBe('ok');
    return g;
  }
  /** The v2 move update on top of `old`; `f` overrides head fields. */
  const moveWrite = (g: Game, old: HeadV2, by: string, t: MoveWrite['t'], toAct: string, f: Fields = {}, claim?: MoveWrite['claim']) => {
    const seq = old.seq + 1;
    const upd = moveUpdate({ mid: g.mid, seq, by, t, a: `{"t":"${t}"}`, h: h(seq), toAct, claim }, TS, { meta: { a: g.a, b: g.b }, head: old }) as Record<string, object>;
    return {
      ...upd,
      [headPath(g.mid)]: {
        ...upd[headPath(g.mid)],
        na: old.na + (by === g.a ? 1 : 0), nb: old.nb + (by === g.b ? 1 : 0), ws: toAct === old.toAct ? old.ws : TS, ...f,
      },
    };
  };
  const move = async (g: Game, by: string, t: MoveWrite['t'], toAct: string, f: Fields = {}, claim?: MoveWrite['claim']): Promise<Outcome> =>
    who(g, by).update(moveWrite(g, await head(g), by, t, toAct, f, claim));

  it('the start marker: zero counters and a window that starts now; anything else is refused', async () => {
    const g = await ready();
    const bad: Fields[] = [{ na: 1 }, { nb: 1 }, { na: -1 }, { na: '0' }, { ws: ago(SKEW) }, { ws: Date.now() + SKEW }, { ws: 0 }, { na: null }, { nb: null }, { ws: null }];
    for (const f of bad) expect(await g.A.update(startWrite(g, g.a, f)), JSON.stringify(f)).toBe('denied');
    const { na: _na, nb: _nb, ws: _ws, ...v1Head } = startWrite(g, g.a)[headPath(g.mid)] as unknown as HeadV2;
    expect(await g.A.update({ [headPath(g.mid)]: v1Head }), 'a v1 head').toBe('denied');
    expect(await g.B.update(startWrite(g, g.b))).toBe('ok'); // either player writes it
    const first = await head(g);
    expect(first).toMatchObject({ seq: 0, na: 0, nb: 0, toAct: g.a });
    expect(first.ws).toBe(first.at);
  });

  it('moves: the mover counts itself, the window runs on while the turn stays and restarts when it changes hands', async () => {
    const g = await started();
    const ws0 = (await head(g)).ws;
    await sleep(60);
    expect(await move(g, g.a, 'playCard', g.a)).toBe('ok');
    expect(await head(g)).toMatchObject({ seq: 1, na: 1, nb: 0, ws: ws0 });
    expect(await move(g, g.a, 'passPriority', g.b)).toBe('ok');
    const two = await head(g);
    expect(two).toMatchObject({ seq: 2, na: 2, nb: 0, ws: two.at });
    expect(two.ws).toBeGreaterThan(ws0);
    await sleep(60);
    expect(await move(g, g.b, 'passPriority', g.a)).toBe('ok');
    const three = await head(g);
    expect(three).toMatchObject({ seq: 3, na: 2, nb: 1, ws: three.at });

    // Wrong counters and windows. a is pending.
    const stay: Fields[] = [{ na: 2 }, { na: 4 }, { na: 0 }, { nb: 2 }, { nb: 0 }, { na: 2, nb: 2 }, { na: null }, { ws: TS }, { ws: three.ws + 1 }, { ws: three.ws - 1 }, { ws: null }];
    for (const f of stay) expect(await move(g, g.a, 'passPriority', g.a, f), `stays: ${JSON.stringify(f)}`).toBe('denied');
    const change: Fields[] = [{ ws: three.ws }, { ws: ago(SKEW) }, { ws: Date.now() + SKEW }, { ws: 0 }];
    for (const f of change) expect(await move(g, g.a, 'passPriority', g.b, f), `changes: ${JSON.stringify(f)}`).toBe('denied');
    const { [headPath(g.mid)]: full, ...action } = moveWrite(g, three, g.a, 'passPriority', g.a);
    const { na: _na, nb: _nb, ws: _ws, ...v1Head } = full as unknown as HeadV2;
    expect(await g.A.update({ ...action, [headPath(g.mid)]: v1Head }), 'a v1 head').toBe('denied');
    expect(await g.A.update({ ...action, [headPath(g.mid)]: { ...full, nc: 0 } })).toBe('denied');
    expect(await g.A.update({ [`${headPath(g.mid)}/na`]: 0 })).toBe('denied');
    expect(await g.A.update({ ...action, [headPath(g.mid)]: full })).toBe('ok');
  });

  it('claimTimeout, branch 1: the waiting player, turnMs after the last action (server clock)', async () => {
    const g = await started();
    expect(await move(g, g.b, 'claimTimeout', g.b)).toBe('denied');
    await sleep(L.turnMs - SKEW);
    expect(await move(g, g.b, 'claimTimeout', g.b)).toBe('denied');
    expect(await move(g, g.b, 'passPriority', g.b)).toBe('denied'); // only a timeout, never another action
    await sleep(SKEW + 100);
    expect(await move(g, g.b, 'passPriority', g.b)).toBe('denied');
    expect(await move(g, g.b, 'claimTimeout', g.b)).toBe('ok');
    expect(await head(g)).toMatchObject({ seq: 1, na: 0, nb: 1, toAct: g.b });
    expect(await move(g, g.b, 'claimTimeout', g.a, {})).toBe('ok'); // the pending player may always write one
  }, 15_000);

  it('claimTimeout, branch 2: a staller who acts before every deadline runs out of window after windowMs', async () => {
    const g = await started();
    const { ws } = await head(g);
    let stalls = 0;
    const refusedAt: number[] = [];
    // a acts every 1.5 s and keeps the turn, so branch 1 (3 s) never opens.
    while (Date.now() - ws < L.windowMs - 600) {
      expect(await move(g, g.a, 'passPriority', g.a)).toBe('ok');
      stalls++;
      const t = Date.now() - ws;
      expect(await move(g, g.b, 'claimTimeout', g.a), `${t} ms into the window`).toBe('denied');
      refusedAt.push(t);
      await sleep(Math.min(1_500, Math.max(50, L.windowMs - 500 - (Date.now() - ws))));
    }
    expect(await move(g, g.a, 'passPriority', g.a)).toBe('ok'); // the staller's last action, inside the window
    await sleep(Math.max(0, ws + L.windowMs + 60 - Date.now()));
    const before = await head(g);
    expect(before.ws).toBe(ws); // never moved
    expect(Date.now() - before.at).toBeLessThan(L.turnMs); // branch 1 is still closed
    expect(await move(g, g.b, 'claimTimeout', g.a)).toBe('ok');
    const lateBy = (await head(g)).at - ws;
    // The turn stays with a, so each further step can be timed out at once…
    expect(await move(g, g.b, 'claimTimeout', g.a)).toBe('ok');
    expect(await move(g, g.a, 'passPriority', g.a)).toBe('ok'); // a may still act in between
    expect(await move(g, g.b, 'claimTimeout', g.a)).toBe('ok');
    // …until it changes hands: a new window, nothing to claim.
    expect(await move(g, g.b, 'claimTimeout', g.b)).toBe('ok');
    expect(await move(g, g.b, 'passPriority', g.a)).toBe('ok');
    expect(await move(g, g.b, 'claimTimeout', g.a)).toBe('denied');
    console.log(`[A9] window: ${stalls + 1} stalling actions, claims refused at ${refusedAt.join(', ')} ms, accepted at ${lateBy} ms (windowMs ${L.windowMs})`);
  }, 30_000);

  /** Both players spend their whole budget, a first; a is pending at the end. */
  async function spent(): Promise<Game> {
    const g = await started();
    const max = L.maxActsPerPlayer;
    for (let i = 1; i <= max; i++) expect(await move(g, g.a, 'passPriority', i === max ? g.b : g.a), `a's action ${i}`).toBe('ok');
    for (let i = 1; i <= max; i++) expect(await move(g, g.b, 'passPriority', i === max ? g.a : g.b), `b's action ${i}`).toBe('ok');
    expect(await head(g)).toMatchObject({ seq: 2 * max, na: max, nb: max, toAct: g.a });
    return g;
  }

  it('the budget: action maxActsPerPlayer passes, the next is refused; concede still ends the game for the loser', async () => {
    const g = await spent();
    for (const t of ['passPriority', 'playCard', 'advancePhase'] as const) expect(await move(g, g.a, t, g.a), t).toBe('denied');
    expect(await move(g, g.a, 'passPriority', g.b)).toBe('denied');
    expect(await move(g, g.a, 'passPriority', g.a, { na: L.maxActsPerPlayer })).toBe('denied'); // not counting is no way out
    expect(await move(g, g.a, 'passPriority', '', {}, { w: g.a, why: 'game' })).toBe('denied'); // nor is winning
    expect(await move(g, g.b, 'concede', '', {}, { w: g.a, why: 'concede' })).toBe('ok'); // the waiting player, any time
    expect(await head(g)).toMatchObject({ toAct: '', nb: L.maxActsPerPlayer + 1 });
    expect(await s.get(claimPath(g.mid))).toMatchObject({ w: g.a, why: 'concede', by: g.b });
  });

  it('past the budget: claimTimeout by the waiting player after turnMs, and by the pending one', async () => {
    const g = await spent();
    expect(await move(g, g.b, 'claimTimeout', g.a)).toBe('denied');
    await sleep(L.turnMs + 100);
    expect(await move(g, g.b, 'claimTimeout', g.a)).toBe('ok');
    expect((await head(g)).nb).toBe(L.maxActsPerPlayer + 1);
    expect(await move(g, g.a, 'claimTimeout', g.b)).toBe('ok');
    expect(await move(g, g.b, 'passPriority', g.a)).toBe('denied'); // b is out of actions too
  }, 15_000);

  it('claimAbandon: only once the opponent has been away for abandonMs, also past the budget; it always ends the game', async () => {
    const g = await spent();
    const abandon = (o: { toAct?: string; w?: string } = {}) =>
      move(g, g.b, 'claimAbandon', o.toAct ?? '', {}, o.toAct ? undefined : { w: o.w ?? g.b, why: 'abandon' });
    const away = (on: boolean, at: number) => s.put(`matches/${g.mid}/presence/${g.a}`, { on, at });
    expect(await abandon()).toBe('denied'); // no presence row at all
    await away(true, ago(L.abandonMs + SKEW));
    expect(await abandon()).toBe('denied');
    await away(false, ago(L.abandonMs - SKEW));
    expect(await abandon()).toBe('denied');
    await away(false, ago(L.abandonMs + SKEW));
    expect(await abandon({ toAct: g.a })).toBe('denied');
    expect(await abandon({ w: g.a })).toBe('denied');
    expect(await abandon()).toBe('ok');
    expect(await head(g)).toMatchObject({ toAct: '', nb: L.maxActsPerPlayer + 1 });
    expect(await move(g, g.a, 'concede', '', {}, { w: g.b, why: 'concede' })).toBe('denied'); // the log is closed
  });

  it('race: both tabs of the pending player send the same seq; one lands and the counters stay exact', async () => {
    const g = await started();
    for (let i = 0; i < 10; i++) {
      const old = await head(g);
      const twin = moveWrite(g, old, g.a, 'passPriority', g.a);
      const got = await Promise.all([g.A.update(twin), s.as(g.a, { firebase: { sign_in_provider: 'anonymous' }, tab: 2 }).update(twin)]);
      expect(got.sort()).toEqual(['denied', 'ok']);
      expect((await head(g)).na).toBe(old.na + 1);
    }
  });
});
