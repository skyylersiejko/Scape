// matches/{mid}/head and actions/{key} (CONTRACT.md §4.7, §4.8, §6.5, §6.8,
// §6.9): the start marker, the write-once log with seq + 1 compare-and-set,
// turn ownership, timeouts by server time, concede, abandon, and races. In suites
// of their own: the counters of the head (head-v2.test.ts) and its clocks (clocks.test.ts).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ActionType } from '../../src/game/actions/types';
import { moveUpdate, pickUpdate, startUpdate } from '../../src/net/contract';
import {
  ANC_B,
  DB_EMU,
  L,
  SKEW,
  TS,
  assertFails,
  assertSucceeds,
  cast,
  dig,
  fresh,
  key,
  laterPick,
  logClaim,
  move,
  newMid,
  openSuite,
  payload,
  seedMatch,
  sleep,
  upd,
  waitPast,
  type MatchSeed,
  type Suite,
} from './helpers';

describe.skipIf(!DB_EMU)('matches/{mid}/head + actions/{key}', () => {
  let s: Suite;
  beforeAll(async () => {
    s = await openSuite('moves');
  });
  afterAll(() => s?.close());

  async function match(stage: MatchSeed['stage'], extra: Partial<MatchSeed> = {}) {
    const { a, b, c } = cast();
    const m = newMid();
    await seedMatch(s, m, { a, b, stage, ...extra });
    return { a, b, c, m };
  }
  /** The contract's own move builder on the stored head (what match-core sends). */
  const step = async (m: string, seq: number, by: string, toAct: string, t: ActionType = 'passPriority') => {
    const before = await s.get(`matches/${m}`);
    return moveUpdate({ mid: m, seq, by, a: payload(t), h: dig(`s${seq}`), toAct }, TS, before);
  };
  const head = (m: string) => s.get(`matches/${m}/head`);
  /** The start marker as a client writes it when the picks are there: the first wait began with the later one. */
  const start = async (m: string, by: string, toAct: string, h = dig('start')) => startUpdate(m, by, toAct, h, TS, await laterPick(s, m));
  /** The start marker's place in the log, which no action takes: the contract's actionKey refuses it. */
  const ZERO = 's000000';

  describe('start marker (head seq 0)', () => {
    it('allowed: either player, once both picks exist, through the contract startUpdate', async () => {
      const { a, b, m } = await match('picked');
      await assertSucceeds(upd(s.as(b), await start(m, b, a)));
      expect(await head(m)).toMatchObject({ seq: 0, by: b, toAct: a, h: dig('start') });
    });

    it('allowed: the second pick and the start marker in one update', async () => {
      const { a, b, m } = await match('revealed');
      await assertSucceeds(upd(s.as(a), pickUpdate(m, a, 'misty_isle', TS)));
      await assertSucceeds(
        upd(s.as(b), { ...pickUpdate(m, b, ANC_B, TS), ...startUpdate(m, b, b, dig('start'), TS) }),
      );
      expect((await head(m)).toAct).toBe(b);
    });

    it('denied: before both picks exist (one pick, or none)', async () => {
      const { a, b, m } = await match('revealed');
      const refused = async (g: { a: string; b: string; m: string }) => {
        for (const by of [g.a, g.b]) {
          await assertFails(upd(s.as(by), startUpdate(g.m, by, g.a, dig('start'), TS)));
          await assertFails(upd(s.as(by), await start(g.m, by, g.a))); // since the only pick
        }
        expect(await head(g.m)).toBeNull();
      };
      await refused({ a, b, m });
      await assertSucceeds(upd(s.as(a), pickUpdate(m, a, 'misty_isle', TS)));
      await refused({ a, b, m });
      // Only b's pick exists.
      const g = await match('revealed');
      await assertSucceeds(upd(s.as(g.b), pickUpdate(g.m, g.b, ANC_B, TS)));
      await refused(g);
    });

    it('denied: an action logged with the start marker (at seq 0)', async () => {
      const { a, m } = await match('picked');
      const zero = { by: 'a', a: payload('passPriority'), at: TS, h: dig('start') };
      await assertFails(upd(s.as(a), { ...(await start(m, a, a)), [`matches/${m}/actions/${ZERO}`]: zero }));
      expect(await head(m)).toBeNull();
      expect(await s.get(`matches/${m}/actions`)).toBeNull();
      await assertSucceeds(upd(s.as(a), await start(m, a, a)));
    });

    it("denied: seq not 0, toAct '' or an outsider, by another player, a client clock, a bad digest, extra fields", async () => {
      const { a, b, c, m } = await match('picked');
      const clocks = fresh((await laterPick(s, m))!);
      const h0 = (o: Record<string, unknown>) =>
        s.as(a).ref(`matches/${m}/head`).set({ seq: 0, by: a, at: TS, toAct: a, h: dig('start'), na: 0, nb: 0, ...clocks, ...o });
      await assertFails(h0({ seq: 1 }));
      await assertFails(h0({ seq: -1 }));
      await assertFails(h0({ seq: '0' }));
      await assertFails(h0({ toAct: '' }));
      await assertFails(h0({ toAct: c }));
      await assertFails(h0({ by: b }));
      await assertFails(h0({ at: Date.now() - SKEW }));
      await assertFails(h0({ at: Date.now() + SKEW }));
      await assertFails(h0({ h: 'H0' }));
      await assertFails(h0({ h: '' }));
      await assertFails(h0({ h: 'h'.repeat(17) }));
      await assertFails(h0({ x: 1 }));
      await assertFails(h0({ h: null }));
      await assertFails(upd(s.as(c), await start(m, c, a)));
      await assertFails(upd(s.anon(), await start(m, a, a)));
      await assertSucceeds(h0({}));
    });

    it('denied: a second start marker (the first one wins)', async () => {
      const { a, b, m } = await match('picked');
      const [one, two] = [await start(m, a, a), await start(m, b, a)];
      const results = await Promise.allSettled([upd(s.as(a), one), upd(s.as(b), two)]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      await assertFails(upd(s.as(b), await start(m, b, b, dig('again'))));
    });
  });

  describe('moves', () => {
    it('allowed: the pending player moves (contract moveUpdate), players alternating seq 1..4', async () => {
      const { a, b, m } = await match('started');
      await assertSucceeds(upd(s.as(a), await step(m, 1, a, b)));
      await assertSucceeds(upd(s.as(b), await step(m, 2, b, a)));
      await assertSucceeds(upd(s.as(a), await step(m, 3, a, a, 'endTurn')));
      await assertSucceeds(upd(s.as(a), await step(m, 4, a, b, 'advancePhase')));
      const h = await head(m);
      expect(h).toMatchObject({ seq: 4, by: a, toAct: b, h: dig('s4') });
      const log = await s.get(`matches/${m}/actions`);
      expect(log[key(4)]).toEqual({ by: 'a', a: payload('advancePhase'), at: h.at, h: dig('s4') }); // one update, one server time
      expect(Object.entries<{ by: string }>(log).map(([k, e]) => [k, e.by])).toEqual([[key(1), 'a'], [key(2), 'b'], [key(3), 'a'], [key(4), 'a']]);
    });

    it('allowed: an action with a real payload (playCard with target and Wasp payment)', async () => {
      const { a, b, m } = await match('started');
      const a1 = '{"t":"playCard","cardId":"c3","pay":{"cardId":"c9","k":"discard"},"target":"opponent"}';
      await assertSucceeds(upd(s.as(a), move(m, 1, a, b, { t: 'playCard', a: a1 })));
    });

    it('denied: the waiting player moves, or an outsider, or unauthenticated', async () => {
      const { a, b, c, m } = await match('started');
      await assertFails(upd(s.as(b), await step(m, 1, b, a)));
      for (const seat of ['a', 'b']) await assertFails(upd(s.as(c), move(m, 1, c, a, { seat })));
      await assertFails(upd(s.anon(), await step(m, 1, a, b)));
      expect((await head(m)).seq).toBe(0);
    });

    it("denied: a move under the other player's seat, under a uid, or under no seat there is", async () => {
      const { a, b, m } = await match('started');
      const wrong = (mine: string, other: string, uid: string) => [other, uid, mine.toUpperCase(), '', 'c', 1, true, null];
      for (const seat of wrong('a', 'b', a)) await assertFails(upd(s.as(a), move(m, 1, a, b, { seat })));
      await assertSucceeds(upd(s.as(a), move(m, 1, a, b, { seat: 'a' })));
      for (const seat of wrong('b', 'a', b)) await assertFails(upd(s.as(b), move(m, 2, b, a, { seat })));
      await assertSucceeds(upd(s.as(b), move(m, 2, b, a, { seat: 'b' })));
    });

    it('denied: head without its action, action without head, either alone', async () => {
      const { a, b, m } = await match('started');
      const u = await step(m, 1, a, b);
      await assertFails(upd(s.as(a), { [`matches/${m}/head`]: u[`matches/${m}/head`] }));
      await assertFails(upd(s.as(a), { [`matches/${m}/actions/${key(1)}`]: u[`matches/${m}/actions/${key(1)}`] }));
      expect(await s.get(`matches/${m}/actions`)).toBeNull();
    });

    it('denied: skipping a seq, repeating a seq, a non-integer or negative seq', async () => {
      const { a, b, m } = await match('started');
      await assertFails(upd(s.as(a), move(m, 2, a, b)));
      for (const k of [ZERO, key(1)]) await assertFails(upd(s.as(a), move(m, 0, a, b, { key: k })));
      for (const k of [ZERO, key(1)]) await assertFails(upd(s.as(a), move(m, -1, a, b, { key: k })));
      await assertSucceeds(upd(s.as(a), await step(m, 1, a, a)));
      for (const k of [key(1), key(2)]) await assertFails(upd(s.as(a), move(m, 1, a, b, { key: k })));
      for (const k of [key(1), key(2)]) await assertFails(upd(s.as(a), move(m, 1.5, a, b, { key: k })));
      expect(Object.keys(await s.get(`matches/${m}/actions`))).toEqual([key(1)]);
    });

    it("denied: the key does not match the head's seq (another padded key, the start marker's, an integer key, an unpadded key)", async () => {
      const { a, b, m } = await match('started');
      for (const k of [key(2), ZERO, '1', 's1', 's0000001', 'S000001']) {
        await assertFails(upd(s.as(a), move(m, 1, a, b, { key: k })));
      }
      // A copy of the move at another key in the same update would plant (and block) that slot.
      const planted = { by: 'a', a: payload('passPriority'), at: TS, h: dig('s1') };
      for (const k of [ZERO, key(2), key(5)]) {
        await assertFails(upd(s.as(a), { ...move(m, 1, a, b), [`matches/${m}/actions/${k}`]: planted }));
      }
      expect(await s.get(`matches/${m}/actions`)).toBeNull();
      await assertSucceeds(upd(s.as(a), move(m, 1, a, b)));
    });

    it("denied: digests that don't agree or don't fit, by/at mismatches, toAct not a player", async () => {
      const { a, b, c, m } = await match('started');
      await assertFails(upd(s.as(a), move(m, 1, a, b, { h: dig('x'), headH: dig('y') })));
      await assertFails(upd(s.as(a), move(m, 1, a, b, { h: 'H1' })));
      await assertFails(upd(s.as(a), move(m, 1, a, b, { h: 'h'.repeat(17) })));
      await assertFails(upd(s.as(a), move(m, 1, b, b))); // action and head by b, written by a
      await assertFails(upd(s.as(a), move(m, 1, a, b, { headBy: b })));
      await assertFails(upd(s.as(a), move(m, 1, b, b, { headBy: a, na: 1, nb: 0, ws: TS }))); // the action by b, the head by a with a's own counts
      await assertFails(upd(s.as(a), move(m, 1, a, b, { at: Date.now() - SKEW })));
      await assertFails(upd(s.as(a), move(m, 1, a, b, { at: Date.now() - SKEW, headAt: TS })));
      await assertFails(upd(s.as(a), move(m, 1, a, b, { at: TS, headAt: Date.now() + SKEW })));
      await assertFails(upd(s.as(a), move(m, 1, a, c)));
      await assertFails(upd(s.as(a), move(m, 1, a, 'nobody')));
      await assertSucceeds(upd(s.as(a), move(m, 1, a, b)));
    });

    it('denied: an unknown action type, a payload that is empty, too long or of another type', async () => {
      const { a, b, m } = await match('started');
      // sacrificeAncient was a move of version 2.
      for (const t of ['timeout', 'hack', '', 'passpriority', 'endTurnX', 'XendTurn', 'endTur', 'sacrificeAncient']) {
        await assertFails(upd(s.as(a), move(m, 1, a, b, { t })));
      }
      for (const text of ['', '{}', 'passPriority', '{"t":"passPriority', '{"t": "passPriority"}', "{'t':'passPriority'}", '{"x":1,"t":"passPriority"}', ' {"t":"passPriority"}', '[{"t":"passPriority"}]']) {
        await assertFails(upd(s.as(a), move(m, 1, a, b, { a: text })));
      }
      await assertFails(upd(s.as(a), move(m, 1, a, b, { a: `{"t":"passPriority","x":"${'y'.repeat(L.actionMaxLen)}"}` })));
      // At the length cap exactly: allowed.
      const pad = L.actionMaxLen - '{"t":"passPriority","x":""}'.length;
      await assertSucceeds(upd(s.as(a), move(m, 1, a, b, { a: `{"t":"passPriority","x":"${'y'.repeat(pad)}"}` })));
    });

    it('denied: extra fields in the action or the head, missing action fields', async () => {
      const { a, b, m } = await match('started');
      const u = move(m, 1, a, b);
      const actPath = `matches/${m}/actions/${key(1)}`;
      const headPath = `matches/${m}/head`;
      // n and t stood in an entry of version 2.
      for (const extra of [{ x: 1 }, { n: 1 }, { t: 'passPriority' }]) await assertFails(upd(s.as(a), { ...u, [actPath]: { ...(u[actPath] as object), ...extra } }));
      await assertFails(upd(s.as(a), { ...u, [headPath]: { ...(u[headPath] as object), x: 1 } }));
      for (const f of ['by', 'a', 'at', 'h']) {
        const act = { ...(u[actPath] as Record<string, unknown>) };
        delete act[f];
        await assertFails(upd(s.as(a), { ...u, [actPath]: act }));
      }
    });

    it('denied: rewriting or deleting a logged action, deleting or partly editing the head', async () => {
      const { a, b, m } = await match('started');
      await assertSucceeds(upd(s.as(a), await step(m, 1, a, b)));
      await assertFails(s.as(a).ref(`matches/${m}/actions/${key(1)}`).set({ by: 'a', a: payload('endTurn'), at: TS, h: dig('s1') }));
      await assertFails(s.as(a).ref(`matches/${m}/actions/${key(1)}/a`).set(payload('endTurn')));
      await assertFails(s.as(a).ref(`matches/${m}/actions/${key(1)}`).remove());
      await assertFails(s.as(b).ref(`matches/${m}/head`).remove());
      await assertFails(s.as(b).ref(`matches/${m}/head/toAct`).set(b));
      await assertFails(s.as(b).ref(`matches/${m}/head`).update({ seq: 2, toAct: a, h: dig('s2') })); // no at/by
      await assertFails(s.as(b).ref(`matches/${m}/actions`).remove());
    });

    it('denied: the action log and head once any result exists (claim, void or dispute)', async () => {
      const now = Date.now();
      const results = [
        { claim: { w: 'x', why: 'game', by: 'x', at: now, seq: 0, h: 'h0' } },
        { void: { why: 'stale', by: 'x', at: now } },
        { dispute: { x: { seq: 0, why: 'start', at: now } } },
      ];
      for (const result of results) {
        const { a, b, m } = await match('started');
        await s.put(`matches/${m}/result`, result);
        await assertFails(upd(s.as(a), await step(m, 1, a, b)));
        await assertFails(upd(s.as(b), move(m, 1, b, '', { t: 'concede', claim: logClaim(a, 'concede', b, 1) })));
      }
    });

    it('maxSeq: the move at maxSeq is allowed, the next one is not', async () => {
      const { a, b, m } = await match('started');
      const at = Date.now();
      await s.patch({
        [`matches/${m}/head`]: { seq: L.maxSeq - 1, by: b, at, toAct: a, h: 'hx', na: 10, nb: 10, ...fresh(at) },
        [`matches/${m}/actions/${key(L.maxSeq - 1)}`]: { by: 'b', a: payload('endTurn'), at, h: 'hx' },
      });
      await assertSucceeds(upd(s.as(a), await step(m, L.maxSeq, a, b)));
      await assertFails(upd(s.as(b), await step(m, L.maxSeq + 1, b, a)));
    });

    it('race: two tabs of the pending player write the same slot; exactly one wins', async () => {
      const { a, b, m } = await match('started');
      const tabs = [s.as(a), s.as(a)];
      await Promise.all(tabs.map((t) => t.ref(`matches/${m}/head`).once('value')));
      const results = await Promise.allSettled(
        tabs.map((t, i) => upd(t, move(m, 1, a, b, { h: dig(`tab${i}`) }))),
      );
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const won = results.findIndex((r) => r.status === 'fulfilled');
      expect(await s.get(`matches/${m}/actions/${key(1)}/h`)).toBe(dig(`tab${won}`));
    });

    it("race: the pending player's move and the waiting player's timeout claim; exactly one wins", async () => {
      const { a, b, m } = await match('started', { at: { started: Date.now() - (L.turnGraceMs + SKEW) } });
      const [own, timeout] = [await step(m, 1, a, b), await step(m, 1, b, a, 'claimTimeout')];
      const results = await Promise.allSettled([upd(s.as(a), own), upd(s.as(b), timeout)]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect((await head(m)).seq).toBe(1);
    });
  });

  describe("game end: toAct '' exactly when the update carries the claim", () => {
    it("denied: toAct '' without a claim, or with a claim for another seq", async () => {
      const { a, b, m } = await match('started');
      await assertFails(upd(s.as(a), move(m, 1, a, ''))); // raw: the contract's moveUpdate refuses this too
      await assertFails(upd(s.as(a), move(m, 1, a, '', { claim: logClaim(a, 'game', a, 2) })));
      await assertSucceeds(upd(s.as(a), move(m, 1, a, '', { claim: logClaim(a, 'game', a, 1) })));
      await assertFails(upd(s.as(b), await step(m, 2, b, a)));
    });

    it('denied: a claim on a move that does not end the game', async () => {
      const { a, b, m } = await match('started');
      await assertFails(upd(s.as(a), move(m, 1, a, b, { claim: logClaim(a, 'game', a, 1) })));
    });
  });

  describe('timeouts (claimTimeout): server time', () => {
    it('allowed: the pending player claims its own timeout at any time', async () => {
      const { a, b, m } = await match('started');
      await assertSucceeds(upd(s.as(a), await step(m, 1, a, b, 'claimTimeout')));
    });

    it('denied before turnGraceMs, allowed after it (head.at seeded in the past)', async () => {
      const early = await match('started', { at: { started: Date.now() - (L.turnGraceMs - SKEW) } });
      await assertFails(upd(s.as(early.b), await step(early.m, 1, early.b, early.a, 'claimTimeout')));
      const late = await match('started', { at: { started: Date.now() - (L.turnGraceMs + SKEW) } });
      await assertSucceeds(upd(s.as(late.b), await step(late.m, 1, late.b, late.a, 'claimTimeout')));
    });

    it('denied after turnGraceMs: anything but claimTimeout from the waiting player', async () => {
      const { a, b, m } = await match('started', { at: { started: Date.now() - (L.turnGraceMs + SKEW) } });
      for (const t of ['passPriority', 'endTurn', 'advancePhase', 'claimAbandon'] as const) {
        await assertFails(upd(s.as(b), await step(m, 1, b, a, t)));
      }
    });

    it('server time: the waiting player waits turnGraceMs from the head written by the last move', async () => {
      const { a, b, m } = await match('started');
      await assertSucceeds(upd(s.as(a), await step(m, 1, a, b)));
      const at = (await head(m)).at as number;
      await assertFails(upd(s.as(a), await step(m, 2, a, b, 'claimTimeout')));
      await sleep(Math.max(0, at + L.turnGraceMs - 400 - Date.now()));
      await assertFails(upd(s.as(a), await step(m, 2, a, b, 'claimTimeout'))); // about 0.4 s early
      await waitPast(at, L.turnGraceMs);
      await assertSucceeds(upd(s.as(a), await step(m, 2, a, b, 'claimTimeout')));
    }, 15_000);
  });

  describe('concede', () => {
    it('allowed: either player, any time, with its claim (the conceder loses)', async () => {
      const g1 = await match('started');
      await assertSucceeds(
        upd(s.as(g1.b), move(g1.m, 1, g1.b, '', { t: 'concede', claim: logClaim(g1.a, 'concede', g1.b, 1) })),
      );
      const g2 = await match('started');
      await assertSucceeds(
        upd(s.as(g2.a), move(g2.m, 1, g2.a, '', { t: 'concede', claim: logClaim(g2.b, 'concede', g2.a, 1) })),
      );
    });

    it("denied: a concede that doesn't end the game, or without its claim", async () => {
      const { a, b, m } = await match('started');
      await assertFails(upd(s.as(b), move(m, 1, b, a, { t: 'concede' })));
      await assertFails(upd(s.as(a), move(m, 1, a, b, { t: 'concede' })));
      await assertFails(upd(s.as(b), move(m, 1, b, '', { t: 'concede' })));
    });
  });

  describe('abandon (claimAbandon): the opponent’s match presence off for abandonMs', () => {
    const gone = () => ({ b: [false, Date.now() - (L.abandonMs + SKEW)] as [boolean, number] });

    it('allowed: the present player, waiting or pending, once the opponent has been off for abandonMs', async () => {
      const waiting = await match('started', { presence: gone() });
      await s.put(`matches/${waiting.m}/head/toAct`, waiting.b); // b, the absent player, is pending
      await assertSucceeds(
        upd(
          s.as(waiting.a),
          move(waiting.m, 1, waiting.a, '', { t: 'claimAbandon', claim: logClaim(waiting.a, 'abandon', waiting.a, 1) }),
        ),
      );
      const pending = await match('started', { presence: gone() });
      await assertSucceeds(
        upd(
          s.as(pending.a),
          move(pending.m, 1, pending.a, '', { t: 'claimAbandon', claim: logClaim(pending.a, 'abandon', pending.a, 1) }),
        ),
      );
    });

    it('denied: the opponent online, off for less than abandonMs, or with no presence at all', async () => {
      const cases: Array<MatchSeed['presence']> = [
        { b: [true, Date.now() - 10 * L.abandonMs] },
        { b: [false, Date.now() - (L.abandonMs - SKEW)] },
        undefined,
        { a: [false, Date.now() - (L.abandonMs + SKEW)] }, // the writer's own absence is irrelevant
      ];
      for (const presence of cases) {
        const { a, m } = await match('started', { presence });
        await assertFails(
          upd(s.as(a), move(m, 1, a, '', { t: 'claimAbandon', claim: logClaim(a, 'abandon', a, 1) })),
        );
      }
    });

    it('denied: the pending player cannot use claimAbandon as an ordinary move while the opponent is online', async () => {
      const { a, b, m } = await match('started', { presence: { b: [true, Date.now()] } });
      await assertFails(upd(s.as(a), move(m, 1, a, b, { t: 'claimAbandon' })));
      await assertFails(upd(s.as(a), move(m, 1, a, '', { t: 'claimAbandon', claim: logClaim(a, 'abandon', a, 1) })));
    });

    it("denied: a claimAbandon that doesn't end the game or names the wrong winner", async () => {
      const { a, b, m } = await match('started', { presence: gone() });
      await assertFails(upd(s.as(a), move(m, 1, a, b, { t: 'claimAbandon' })));
      await assertFails(upd(s.as(a), move(m, 1, a, '', { t: 'claimAbandon', claim: logClaim(b, 'abandon', a, 1) })));
      await assertFails(upd(s.as(a), move(m, 1, a, '', { t: 'claimAbandon', claim: logClaim(a, 'game', a, 1) })));
    });

    it('denied before the start marker (no head yet)', async () => {
      const { a, m } = await match('picked', { presence: gone() });
      await assertFails(upd(s.as(a), move(m, 1, a, '', { t: 'claimAbandon', claim: logClaim(a, 'abandon', a, 1) })));
    });

    it('server time: the opponent disconnects (onDisconnect fires), abandon is denied, then allowed abandonMs later', async () => {
      const { a, b, m } = await match('started');
      const bdb = s.as(b);
      await assertSucceeds(bdb.ref(`matches/${m}/presence/${b}`).onDisconnect().set({ on: false, at: TS }));
      await assertSucceeds(bdb.ref(`matches/${m}/presence/${b}`).set({ on: true, at: TS }));
      bdb.goOffline();
      let off = 0;
      for (let i = 0; i < 100 && !off; i++) {
        const p = await s.get(`matches/${m}/presence/${b}`);
        if (p?.on === false) off = p.at;
        else await sleep(100);
      }
      expect(off).toBeGreaterThan(0);
      const claimAbandon = () => upd(s.as(a), move(m, 1, a, '', { t: 'claimAbandon', claim: logClaim(a, 'abandon', a, 1) }));
      await assertFails(claimAbandon());
      await waitPast(off, L.abandonMs);
      await assertSucceeds(claimAbandon());
    }, 20_000);
  });
});
