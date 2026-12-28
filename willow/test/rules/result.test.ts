// matches/{mid}/result (CONTRACT.md §4.9, §6.7): the claim, which rides on the
// ending move or is a noreveal forfeit, the opponent's ok, the dispute, and the
// no-contest voids. In suites of their own: final-v2, noancient, when a game clock
// is over (clocks), and what only a ranked match has (ranked-dispute, apply, ruling).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DISPUTE_WHYS, PROTOCOL_VERSION, activePath, claimPath, disputePath, okPath, resultDispute, startUpdate, voidPath, type DisputeWhy,
} from '../../src/net/contract';
import {
  DB_EMU,
  L,
  SKEW,
  TS,
  V,
  assertFails,
  assertSucceeds,
  cast,
  dig,
  hex64,
  laterPick,
  logClaim,
  move,
  newMid,
  openSuite,
  seedMatch,
  upd,
  waitPast,
  type MatchSeed,
  type Suite,
} from './helpers';

describe.skipIf(!DB_EMU)('matches/{mid}/result', () => {
  let s: Suite;
  beforeAll(async () => {
    s = await openSuite('result');
  });
  afterAll(() => s?.close());

  async function match(stage: MatchSeed['stage'], extra: Partial<MatchSeed> = {}) {
    const { a, b, c } = cast();
    const m = newMid();
    await seedMatch(s, m, { a, b, stage, ...extra });
    return { a, b, c, m };
  }
  const ago = (ms: number) => Date.now() - ms;
  const gone = (ms = L.abandonMs + SKEW): [boolean, number] => [false, ago(ms)];

  describe('claim: log-based (game, concede, afk, time, abandon) on the ending move', () => {
    it('allowed: game, by the pending player, naming either winner', async () => {
      const g1 = await match('started');
      await assertSucceeds(upd(s.as(g1.a), move(g1.m, 1, g1.a, '', { claim: logClaim(g1.a, 'game', g1.a, 1) })));
      const g2 = await match('started');
      await assertSucceeds(upd(s.as(g2.a), move(g2.m, 1, g2.a, '', { claim: logClaim(g2.b, 'game', g2.a, 1) })));
      expect(await s.get(claimPath(g2.m))).toMatchObject({ w: g2.b, why: 'game', by: g2.a, seq: 1, h: dig('s1') });
    });

    it("allowed: game ended by the waiting player's timeout claim (the default dealt the last damage)", async () => {
      const { b, m } = await match('started', { at: { started: ago(L.turnGraceMs + SKEW) } });
      await assertSucceeds(upd(s.as(b), move(m, 1, b, '', { t: 'claimTimeout', claim: logClaim(b, 'game', b, 1) })));
      expect(await s.get(`${claimPath(m)}/w`)).toBe(b);
    });

    it('denied: a claim without its ending move (alone, or pointing at the start marker)', async () => {
      const { a, m } = await match('started');
      await assertFails(s.as(a).ref(claimPath(m)).set(logClaim(a, 'game', a, 1)));
      await assertFails(s.as(a).ref(claimPath(m)).set(logClaim(a, 'game', a, 0, dig('start'))));
      expect(await s.get(`matches/${m}/result`)).toBeNull();
    });

    it("denied: claim fields that don't match the move (seq, h), by/at mismatches, an outsider as winner, unknown why, missing seq", async () => {
      const { a, b, c, m } = await match('started');
      const end = (claim: Record<string, unknown>) => upd(s.as(a), move(m, 1, a, '', { claim }));
      await assertFails(end({ ...logClaim(a, 'game', a, 1), h: dig('other') }));
      await assertFails(end(logClaim(a, 'game', b, 1)));
      await assertFails(end({ ...logClaim(a, 'game', a, 1), at: ago(SKEW) }));
      await assertFails(end({ ...logClaim(a, 'game', a, 1), at: Date.now() + SKEW }));
      await assertFails(end(logClaim(c, 'game', a, 1)));
      await assertFails(end(logClaim('', 'game', a, 1)));
      await assertFails(end(logClaim(a, 'win', a, 1)));
      await assertFails(end(logClaim(a, 'noreveal', a, 1)));
      const { seq: _seq, ...noSeq } = logClaim(a, 'game', a, 1);
      await assertFails(end(noSeq));
      await assertFails(end({ ...logClaim(a, 'game', a, 1), x: 1 }));
      await assertSucceeds(end(logClaim(a, 'game', a, 1)));
    });

    it('denied: why and the ending action type disagree (game on a concede or claimAbandon)', async () => {
      const g1 = await match('started');
      await assertFails(upd(s.as(g1.a), move(g1.m, 1, g1.a, '', { t: 'concede', claim: logClaim(g1.b, 'game', g1.a, 1) })));
      const g2 = await match('started', { presence: { b: gone() } });
      await assertFails(upd(s.as(g2.a), move(g2.m, 1, g2.a, '', { t: 'claimAbandon', claim: logClaim(g2.a, 'game', g2.a, 1) })));
      await assertFails(upd(s.as(g2.a), move(g2.m, 1, g2.a, '', { t: 'passPriority', claim: logClaim(g2.a, 'abandon', g2.a, 1) })));
    });

    it('concede: allowed for the loser naming the opponent; denied naming itself or on another action', async () => {
      const { a, b, m } = await match('started');
      await assertFails(upd(s.as(b), move(m, 1, b, '', { t: 'concede', claim: logClaim(b, 'concede', b, 1) })));
      await assertFails(upd(s.as(a), move(m, 1, a, '', { t: 'passPriority', claim: logClaim(b, 'concede', a, 1) })));
      await assertSucceeds(upd(s.as(b), move(m, 1, b, '', { t: 'concede', claim: logClaim(a, 'concede', b, 1) })));
    });

    it('afk: allowed on a claimTimeout with the idle (pending) player losing; denied otherwise', async () => {
      // The waiting player claims the timeout: b wins against idle a.
      const g1 = await match('started', { at: { started: ago(L.turnGraceMs + SKEW) } });
      await assertSucceeds(upd(s.as(g1.b), move(g1.m, 1, g1.b, '', { t: 'claimTimeout', claim: logClaim(g1.b, 'afk', g1.b, 1) })));
      // The idle player's own client sends the timeout: the other player wins.
      const g2 = await match('started');
      await assertSucceeds(upd(s.as(g2.a), move(g2.m, 1, g2.a, '', { t: 'claimTimeout', claim: logClaim(g2.b, 'afk', g2.a, 1) })));
      // Denied: the idle player naming itself the winner, and afk on a voluntary action.
      const g3 = await match('started');
      await assertFails(upd(s.as(g3.a), move(g3.m, 1, g3.a, '', { t: 'claimTimeout', claim: logClaim(g3.a, 'afk', g3.a, 1) })));
      await assertFails(upd(s.as(g3.a), move(g3.m, 1, g3.a, '', { t: 'passPriority', claim: logClaim(g3.b, 'afk', g3.a, 1) })));
    });

    it('time: allowed on a claimTimeout, by the loser as it is and by the winner once the loser\'s game clock is over', async () => {
      for (const [loser, winner] of [['a', 'b'], ['b', 'a']] as const) {
        for (const mode of ['casual', 'ranked']) {
          /** The match has waited for the loser for `ms`, and their last move came just now. */
          const waited = async (ms: number) => {
            const g = await match('started', { at: { started: ago(ms) } });
            await s.patch({ [`matches/${g.m}/meta/mode`]: mode, [`matches/${g.m}/head/toAct`]: g[loser], [`matches/${g.m}/head/at`]: Date.now() });
            return { ...g, end: (by: string, w: string) => upd(s.as(by), move(g.m, 1, by, '', { t: 'claimTimeout', claim: logClaim(w, 'time', by, 1) })) };
          };
          const own = await waited(0);
          await assertSucceeds(own.end(own[loser], own[winner]));
          const early = await waited(L.gameClockMs + L.turnGraceMs - SKEW);
          await assertFails(early.end(early[winner], early[winner]));
          const over = await waited(L.gameClockMs + L.turnGraceMs + SKEW);
          await assertFails(over.end(over[winner], over[loser])); // nobody loses by the other one's clock
          await assertFails(over.end(over[loser], over[loser]));
          await assertFails(over.end(over.c, over[winner]));
          await assertSucceeds(over.end(over[winner], over[winner]));
          expect(await s.get(claimPath(over.m))).toMatchObject({ w: over[winner], why: 'time', by: over[winner], seq: 1, h: dig('s1') });
        }
      }
    });

    it('time: denied on any other move than a claimTimeout, however long the clock has been over', async () => {
      const g = await match('started', { at: { started: ago(2 * L.gameClockMs) }, presence: { b: gone() } });
      for (const t of ['passPriority', 'endTurn', 'playCard', 'concede', 'claimAbandon']) {
        for (const w of [g.a, g.b]) await assertFails(upd(s.as(g.a), move(g.m, 1, g.a, '', { t, claim: logClaim(w, 'time', g.a, 1) })));
      }
      await assertFails(upd(s.as(g.b), move(g.m, 1, g.b, '', { t: 'concede', claim: logClaim(g.b, 'time', g.b, 1) })));
      await assertSucceeds(upd(s.as(g.a), move(g.m, 1, g.a, '', { t: 'claimTimeout', claim: logClaim(g.b, 'time', g.a, 1) })));
    });

    it('denied: the reason of a setup forfeit on the ending move, which would make it final at once', async () => {
      for (const mode of ['casual', 'ranked']) {
        const g = await match('started', { at: { started: ago(L.turnGraceMs + SKEW) } });
        await s.put(`matches/${g.m}/meta/mode`, mode);
        for (const t of ['claimTimeout', 'passPriority'] as const) {
          for (const why of ['noreveal', 'noancient', 'timeout', '']) {
            await assertFails(upd(s.as(g.b), move(g.m, 1, g.b, '', { t, claim: logClaim(g.b, why, g.b, 1) })));
            await assertFails(upd(s.as(g.a), move(g.m, 1, g.a, '', { t, claim: logClaim(g.b, why, g.a, 1) })));
          }
        }
        await assertSucceeds(upd(s.as(g.b), move(g.m, 1, g.b, '', { t: 'claimTimeout', claim: logClaim(g.b, 'afk', g.b, 1) })));
      }
    });

    it('denied: a second claim, a claim after a void or a dispute, a claim together with a void, an outsider, unauthenticated', async () => {
      const g1 = await match('started');
      await assertSucceeds(upd(s.as(g1.a), move(g1.m, 1, g1.a, '', { claim: logClaim(g1.a, 'game', g1.a, 1) })));
      await assertFails(s.as(g1.b).ref(claimPath(g1.m)).set(logClaim(g1.b, 'game', g1.b, 1)));
      await assertFails(upd(s.as(g1.b), move(g1.m, 2, g1.b, '', { claim: logClaim(g1.b, 'game', g1.b, 2) })));

      const g2 = await match('started', { at: { meta: ago(L.staleMatchMs + SKEW) } });
      await assertFails(
        upd(s.as(g2.a), {
          ...move(g2.m, 1, g2.a, '', { claim: logClaim(g2.a, 'game', g2.a, 1) }),
          [voidPath(g2.m)]: { why: 'stale', by: g2.a, at: TS },
        }),
      );
      await s.put(voidPath(g2.m), { why: 'stale', by: g2.b, at: Date.now() });
      await assertFails(upd(s.as(g2.a), move(g2.m, 1, g2.a, '', { claim: logClaim(g2.a, 'game', g2.a, 1) })));

      const g3 = await match('started');
      await s.put(disputePath(g3.m, g3.b), { seq: 0, why: 'start', at: Date.now() });
      await assertFails(upd(s.as(g3.a), move(g3.m, 1, g3.a, '', { claim: logClaim(g3.a, 'game', g3.a, 1) })));

      const g4 = await match('started');
      await assertFails(upd(s.as(g4.c), move(g4.m, 1, g4.c, '', { claim: logClaim(g4.c, 'game', g4.c, 1) })));
      await assertFails(upd(s.anon(), move(g4.m, 1, g4.a, '', { claim: logClaim(g4.a, 'game', g4.a, 1) })));
    });
  });

  describe('claim: noreveal (setup forfeit)', () => {
    /** Both committed `committedAgo` ms ago; reveals as given. */
    async function handshake(committedAgo: number, reveals: Array<'a' | 'b'>) {
      const g = await match('committed', { at: { meta: ago(committedAgo + 100), committed: ago(committedAgo) } });
      for (const who of reveals) {
        const u = who === 'a' ? g.a : g.b;
        await s.put(`matches/${g.m}/setup/r/${u}`, { s: hex64(`r${u}`), at: ago(committedAgo - 10) });
      }
      return g;
    }
    const noreveal = (w: string, by: string, extra: Record<string, unknown> = {}) => ({ w, why: 'noreveal', by, at: TS, ...extra });

    it('allowed: I revealed, the opponent did not, revealMs after the later commit', async () => {
      const { a, m } = await handshake(L.revealMs + SKEW, ['a']);
      await assertSucceeds(s.as(a).ref(claimPath(m)).set(noreveal(a, a)));
    });

    it('denied: too early, measured from the LATER commit', async () => {
      const g1 = await handshake(L.revealMs - SKEW, ['a']);
      await assertFails(s.as(g1.a).ref(claimPath(g1.m)).set(noreveal(g1.a, g1.a)));
      const g2 = await handshake(L.revealMs + SKEW, ['a']);
      await s.put(`matches/${g2.m}/setup/c/${g2.b}/at`, ago(L.revealMs - SKEW)); // b committed later
      await assertFails(s.as(g2.a).ref(claimPath(g2.m)).set(noreveal(g2.a, g2.a)));
    });

    it('the same for either seat, whoever committed later', async () => {
      for (const me of ['a', 'b'] as const) {
        for (const later of ['a', 'b'] as const) {
          const g = await handshake(L.revealMs + 2 * SKEW, [me]);
          const set = () => s.as(g[me]).ref(claimPath(g.m)).set(noreveal(g[me], g[me]));
          await s.put(`matches/${g.m}/setup/c/${g[later]}/at`, ago(L.revealMs - SKEW));
          await assertFails(set());
          await s.put(`matches/${g.m}/setup/c/${g[later]}/at`, ago(L.revealMs + SKEW));
          await assertSucceeds(set());
        }
      }
    });

    it("denied: I didn't reveal, the opponent did reveal, the opponent didn't commit, I name the opponent, seq/h present", async () => {
      const g1 = await handshake(L.revealMs + SKEW, []);
      await assertFails(s.as(g1.a).ref(claimPath(g1.m)).set(noreveal(g1.a, g1.a)));
      const g2 = await handshake(L.revealMs + SKEW, ['a', 'b']);
      await assertFails(s.as(g2.a).ref(claimPath(g2.m)).set(noreveal(g2.a, g2.a)));
      const g3 = await handshake(L.revealMs + SKEW, ['a']);
      await assertFails(s.as(g3.b).ref(claimPath(g3.m)).set(noreveal(g3.b, g3.b))); // the withholder
      await assertFails(s.as(g3.a).ref(claimPath(g3.m)).set(noreveal(g3.b, g3.a)));
      await assertFails(s.as(g3.a).ref(claimPath(g3.m)).set(noreveal(g3.a, g3.a, { seq: 0 })));
      await assertFails(s.as(g3.a).ref(claimPath(g3.m)).set(noreveal(g3.a, g3.a, { h: dig('x') })));
      await assertFails(s.as(g3.c).ref(claimPath(g3.m)).set(noreveal(g3.c, g3.c)));
      await assertSucceeds(s.as(g3.a).ref(claimPath(g3.m)).set(noreveal(g3.a, g3.a)));
      const g4 = await match('meta', { at: { meta: ago(L.revealMs * 3) } });
      await s.put(`matches/${g4.m}/setup/c/${g4.a}`, { h: hex64('c'), at: ago(L.revealMs * 2) });
      await s.put(`matches/${g4.m}/setup/r/${g4.a}`, { s: hex64('r'), at: ago(L.revealMs * 2) });
      await assertFails(s.as(g4.a).ref(claimPath(g4.m)).set(noreveal(g4.a, g4.a)));
    });

    it('denied: after a void or a dispute, or together with a dispute', async () => {
      const g1 = await handshake(L.revealMs + SKEW, ['a']);
      await s.put(voidPath(g1.m), { why: 'stale', by: g1.b, at: Date.now() });
      await assertFails(s.as(g1.a).ref(claimPath(g1.m)).set(noreveal(g1.a, g1.a)));
      const g2 = await handshake(L.revealMs + SKEW, ['a']);
      await s.put(disputePath(g2.m, g2.b), { seq: 0, why: 'reveal', at: Date.now() });
      await assertFails(s.as(g2.a).ref(claimPath(g2.m)).set(noreveal(g2.a, g2.a)));
      const g3 = await handshake(L.revealMs + SKEW, ['a']);
      await assertFails(
        upd(s.as(g3.a), {
          [claimPath(g3.m)]: noreveal(g3.a, g3.a),
          [disputePath(g3.m, g3.a)]: resultDispute({ seq: 0, why: 'reveal' }, TS),
        }),
      );
      expect(await s.get(`matches/${g3.m}/result`)).toBeNull();
      await assertSucceeds(s.as(g3.a).ref(claimPath(g3.m)).set(noreveal(g3.a, g3.a)));
    });

    it('denied: once the log has started (a head exists)', async () => {
      const { a, b, m } = await match('started', { at: { committed: ago(L.revealMs + SKEW) } });
      await s.put(`matches/${m}/setup/r/${b}`, null);
      await assertFails(s.as(a).ref(claimPath(m)).set(noreveal(a, a)));
    });

    it('server time: denied right after the reveal, allowed revealMs after the later commit', async () => {
      const { a, b, m } = await match('meta');
      await assertSucceeds(s.as(a).ref(`matches/${m}/setup/c/${a}`).set({ h: hex64('ca'), at: TS }));
      await assertSucceeds(s.as(b).ref(`matches/${m}/setup/c/${b}`).set({ h: hex64('cb'), at: TS }));
      await assertSucceeds(s.as(a).ref(`matches/${m}/setup/r/${a}`).set({ s: hex64('ra'), at: TS }));
      const later = (await s.get(`matches/${m}/setup/c/${b}/at`)) as number;
      await assertFails(s.as(a).ref(claimPath(m)).set(noreveal(a, a)));
      await waitPast(later, L.revealMs);
      await assertSucceeds(s.as(a).ref(claimPath(m)).set(noreveal(a, a)));
    }, 15_000);
  });

  describe('ok/{uid}', () => {
    async function claimed() {
      const g = await match('started');
      await assertSucceeds(upd(s.as(g.a), move(g.m, 1, g.a, '', { claim: logClaim(g.a, 'game', g.a, 1) })));
      return g;
    }

    it("allowed: the claimer's opponent agrees, stamped with server time", async () => {
      const { b, m } = await claimed();
      await assertSucceeds(s.as(b).ref(okPath(m, b)).set(TS));
      expect(typeof (await s.get(okPath(m, b)))).toBe('number');
    });

    it("denied: the claimer, the other player's slot, an outsider, unauthenticated, no claim yet", async () => {
      const { a, b, c, m } = await claimed();
      await assertFails(s.as(a).ref(okPath(m, a)).set(TS));
      await assertFails(s.as(a).ref(okPath(m, b)).set(TS));
      await assertFails(s.as(b).ref(okPath(m, a)).set(TS));
      await assertFails(s.as(c).ref(okPath(m, c)).set(TS));
      await assertFails(s.anon().ref(okPath(m, b)).set(TS));
      const fresh = await match('started');
      await assertFails(s.as(fresh.b).ref(okPath(fresh.m, fresh.b)).set(TS));
    });

    it('denied: a client clock (±1000 ms), a non-number, a second ok, a delete', async () => {
      const { b, m } = await claimed();
      await assertFails(s.as(b).ref(okPath(m, b)).set(ago(SKEW)));
      await assertFails(s.as(b).ref(okPath(m, b)).set(Date.now() + SKEW));
      await assertFails(s.as(b).ref(okPath(m, b)).set(true));
      await assertSucceeds(s.as(b).ref(okPath(m, b)).set(TS));
      await assertFails(s.as(b).ref(okPath(m, b)).set(TS));
      await assertFails(s.as(b).ref(okPath(m, b)).remove());
    });
  });

  // When a claim is final, and so can't be disputed any more, is in final-v2.test.ts.
  describe('dispute/{uid}', () => {
    const dispute = (why: DisputeWhy = 'digest', seq = 1) => resultDispute({ seq, why }, TS);
    it('allowed: mid-game with no claim, every dispute reason', async () => {
      for (const why of DISPUTE_WHYS) {
        const { b, m } = await match('started');
        await assertSucceeds(s.as(b).ref(disputePath(m, b)).set(dispute(why, 0)));
      }
    });

    it('denied: after a void, or with a void in the same update', async () => {
      const g = await match('started', { at: { meta: ago(L.staleMatchMs + SKEW) } });
      await assertFails(
        upd(s.as(g.b), { [disputePath(g.m, g.b)]: dispute(), [voidPath(g.m)]: { why: 'stale', by: g.b, at: TS } }),
      );
      await s.put(voidPath(g.m), { why: 'stale', by: g.a, at: Date.now() });
      await assertFails(s.as(g.b).ref(disputePath(g.m, g.b)).set(dispute()));
    });

    it('denied: bad reasons and seqs, a client clock, extra or missing fields', async () => {
      const { b, m } = await match('started');
      const d = s.as(b).ref(disputePath(m, b));
      const without = (field: string) => Object.fromEntries(Object.entries(dispute()).filter(([name]) => name !== field));
      for (const why of ['cheat', '', 'DIGEST', 'x'.repeat(65), 7]) await assertFails(d.set({ ...dispute(), why }));
      for (const seq of [-1, L.maxSeq + 1, 1.5, '1']) await assertFails(d.set({ ...dispute(), seq }));
      await assertFails(d.set({ ...dispute(), at: ago(SKEW) }));
      await assertFails(d.set({ ...dispute(), at: Date.now() + SKEW }));
      await assertFails(d.set({ ...dispute(), note: 'x' }));
      for (const field of ['why', 'seq', 'at']) await assertFails(d.set(without(field)));
      await assertSucceeds(d.set(dispute('digest', L.maxSeq)));
    });

    it("an app of an older version that is still open can't end its player's game of this one", async () => {
      const { b, m } = await match('started');
      const d = s.as(b).ref(disputePath(m, b));
      const old = { seq: 1, why: 'digest', at: TS }; // as version 8 writes it
      await assertFails(d.set(old));
      for (const v of [PROTOCOL_VERSION - 1, PROTOCOL_VERSION + 1, String(PROTOCOL_VERSION), true]) await assertFails(d.set({ ...old, v }));
      await assertSucceeds(d.set({ ...old, v: PROTOCOL_VERSION }));
      // A game of the older version can still be disputed by the version that plays it, and by no other.
      const before = async () => {
        const g = await match('started');
        await s.put(`matches/${g.m}/meta/v`, PROTOCOL_VERSION - 1);
        return s.as(g.b).ref(disputePath(g.m, g.b));
      };
      await assertSucceeds((await before()).set(old));
      await assertFails((await before()).set({ ...old, v: PROTOCOL_VERSION }));
    });

    it("denied: the other player's slot, an outsider, unauthenticated, a second dispute, a delete", async () => {
      const { a, b, c, m } = await match('started');
      await assertFails(s.as(a).ref(disputePath(m, b)).set(dispute()));
      await assertFails(s.as(c).ref(disputePath(m, c)).set(dispute()));
      await assertFails(s.anon().ref(disputePath(m, b)).set(dispute()));
      await assertSucceeds(s.as(b).ref(disputePath(m, b)).set(dispute()));
      await assertFails(s.as(b).ref(disputePath(m, b)).set(dispute('parse')));
      await assertFails(s.as(b).ref(disputePath(m, b)).remove());
    });
  });

  describe('void: no contest', () => {
    const voidOf = (why: string, by: string, extra: Record<string, unknown> = {}) => ({ why, by, at: TS, ...extra });

    it('noshow: allowed with my commit (before or in the same update) once noShowMs passed and the opponent never committed', async () => {
      for (const me of ['a', 'b'] as const) {
        const g1 = await match('meta', { at: { meta: ago(L.noShowMs + SKEW) } });
        await s.put(`matches/${g1.m}/setup/c/${g1[me]}`, { h: hex64('c'), at: ago(SKEW) });
        await assertSucceeds(s.as(g1[me]).ref(voidPath(g1.m)).set(voidOf('noshow', g1[me])));
      }
      const g2 = await match('meta', { at: { meta: ago(L.noShowMs + SKEW) } });
      await assertSucceeds(
        upd(s.as(g2.b), {
          [`matches/${g2.m}/setup/c/${g2.b}`]: { h: hex64('c'), at: TS },
          [voidPath(g2.m)]: voidOf('noshow', g2.b),
        }),
      );
    });

    it('noshow: denied before noShowMs, when the opponent committed, or without my own commit', async () => {
      const g1 = await match('meta', { at: { meta: ago(L.noShowMs - SKEW) } });
      await s.put(`matches/${g1.m}/setup/c/${g1.a}`, { h: hex64('c'), at: Date.now() });
      await assertFails(s.as(g1.a).ref(voidPath(g1.m)).set(voidOf('noshow', g1.a)));
      const g2 = await match('committed', { at: { meta: ago(L.noShowMs + SKEW) } });
      await assertFails(s.as(g2.a).ref(voidPath(g2.m)).set(voidOf('noshow', g2.a)));
      const g3 = await match('meta', { at: { meta: ago(L.noShowMs + SKEW) } });
      await assertFails(s.as(g3.a).ref(voidPath(g3.m)).set(voidOf('noshow', g3.a)));
    });

    it('noancient: allowed with my pick (before or in the same update) ancientMs after the later reveal', async () => {
      const old = { meta: ago(10_000), committed: ago(9_000), revealed: ago(L.ancientMs + SKEW) };
      const g1 = await match('revealed', { at: old });
      await s.put(`matches/${g1.m}/setup/anc/${g1.a}`, { d: 'misty_isle', at: ago(SKEW) });
      await assertSucceeds(s.as(g1.a).ref(voidPath(g1.m)).set(voidOf('noancient', g1.a)));
      const g2 = await match('revealed', { at: old });
      await assertSucceeds(
        upd(s.as(g2.b), {
          [`matches/${g2.m}/setup/anc/${g2.b}`]: { d: 'nest_of_swarm', at: TS },
          [voidPath(g2.m)]: voidOf('noancient', g2.b),
        }),
      );
    });

    it('noancient: denied too early (from the LATER reveal), when the opponent picked, without my pick, or before both reveals', async () => {
      const g1 = await match('revealed', { at: { revealed: ago(L.ancientMs + SKEW) } });
      await s.put(`matches/${g1.m}/setup/r/${g1.b}/at`, ago(L.ancientMs - SKEW));
      await s.put(`matches/${g1.m}/setup/anc/${g1.a}`, { d: 'misty_isle', at: Date.now() });
      await assertFails(s.as(g1.a).ref(voidPath(g1.m)).set(voidOf('noancient', g1.a)));
      const g2 = await match('picked', { at: { revealed: ago(L.ancientMs + SKEW) } });
      await assertFails(s.as(g2.a).ref(voidPath(g2.m)).set(voidOf('noancient', g2.a)));
      const g3 = await match('revealed', { at: { revealed: ago(L.ancientMs + SKEW) } });
      await assertFails(s.as(g3.a).ref(voidPath(g3.m)).set(voidOf('noancient', g3.a)));
      const g4 = await match('committed', { at: { committed: ago(L.ancientMs * 3) } });
      await s.put(`matches/${g4.m}/setup/r/${g4.a}`, { s: hex64('r'), at: ago(L.ancientMs * 2) });
      await s.put(`matches/${g4.m}/setup/anc/${g4.a}`, { d: 'misty_isle', at: ago(L.ancientMs * 2) });
      await assertFails(s.as(g4.a).ref(voidPath(g4.m)).set(voidOf('noancient', g4.a)));
    });

    it('stale: allowed staleMatchMs after the match was created, denied before', async () => {
      const g1 = await match('started', { at: { meta: ago(L.staleMatchMs + SKEW) } });
      await assertSucceeds(s.as(g1.b).ref(voidPath(g1.m)).set(voidOf('stale', g1.b)));
      const g2 = await match('started', { at: { meta: ago(L.staleMatchMs - SKEW) } });
      await assertFails(s.as(g2.b).ref(voidPath(g2.m)).set(voidOf('stale', g2.b)));
    });

    it('maxseq: allowed once head.seq reached maxSeq, denied below it or with no head', async () => {
      const g1 = await match('started');
      await s.put(`matches/${g1.m}/head/seq`, L.maxSeq);
      await assertSucceeds(s.as(g1.a).ref(voidPath(g1.m)).set(voidOf('maxseq', g1.a)));
      const g2 = await match('started');
      await s.put(`matches/${g2.m}/head/seq`, L.maxSeq - 1);
      await assertFails(s.as(g2.a).ref(voidPath(g2.m)).set(voidOf('maxseq', g2.a)));
      const g3 = await match('picked');
      await assertFails(s.as(g3.a).ref(voidPath(g3.m)).set(voidOf('maxseq', g3.a)));
    });

    it('version: a match of another version, at any stage and whatever is in it, by either player; denied for one of this version', async () => {
      for (const stage of ['meta', 'committed', 'revealed', 'picked', 'started'] as const) {
        for (const v of [V - 1, V + 1, 1]) {
          for (const who of ['a', 'b'] as const) {
            const g = await match(stage);
            expect(await s.get(`matches/${g.m}/meta/v`)).toBe(V);
            const write = () => s.as(g[who]).ref(voidPath(g.m)).set(voidOf('version', g[who]));
            await assertFails(write());
            await s.put(`matches/${g.m}/meta/v`, v);
            await assertFails(s.as(g.c).ref(voidPath(g.m)).set(voidOf('version', g.c)));
            await assertSucceeds(write());
            // Both are free again.
            for (const x of [g.a, g.b]) await assertSucceeds(s.as(x).ref(activePath(x)).remove());
          }
        }
      }
      // The head of a match of version 8 had no pw, ta and tb. And one that is decided stays decided.
      const old = await match('started');
      await s.patch({ [`matches/${old.m}/meta/v`]: 8, ...Object.fromEntries(['pw', 'ta', 'tb'].map((f) => [`matches/${old.m}/head/${f}`, null])) });
      await assertFails(upd(s.as(old.a), move(old.m, 1, old.a, old.b, { ws: TS, pw: await s.get(`matches/${old.m}/head/ws`), ta: 0, tb: 0 })));
      await assertSucceeds(s.as(old.b).ref(voidPath(old.m)).set(voidOf('version', old.b)));
      const done = await match('started');
      await s.patch({ [`matches/${done.m}/meta/v`]: 8, [claimPath(done.m)]: { w: done.a, why: 'game', by: done.a, at: Date.now(), seq: 1, h: dig('s1') } });
      await assertFails(s.as(done.b).ref(voidPath(done.m)).set(voidOf('version', done.b)));
    });

    it('a match of another version takes no start marker, no move and no claim: nobody can replay it, or check what somebody says of it', async () => {
      const silent = { at: { meta: ago(L.revealMs + 2 * SKEW), committed: ago(L.revealMs + SKEW) } };
      const revealed = async (extra: Partial<MatchSeed>) => {
        const g = await match('committed', extra);
        await s.put(`matches/${g.m}/setup/r/${g.a}`, { s: hex64(`r${g.a}`), at: ago(SKEW) });
        return g;
      };
      type Made = Awaited<ReturnType<typeof match>>;
      const ways: Array<[what: string, make: () => Promise<Made>, write: (g: Made) => Promise<unknown>]> = [
        ['the start marker', () => match('picked'), async (g) => upd(s.as(g.a), startUpdate(g.m, g.a, g.a, dig('start'), TS, await laterPick(s, g.m)))],
        ['a move', () => match('started'), (g) => upd(s.as(g.a), move(g.m, 1, g.a, g.b))],
        ['a won game', () => match('started'), (g) => upd(s.as(g.a), move(g.m, 1, g.a, '', { claim: logClaim(g.a, 'game', g.a, 1) }))],
        ['a concede', () => match('started'), (g) => upd(s.as(g.b), move(g.m, 1, g.b, '', { t: 'concede', claim: logClaim(g.a, 'concede', g.b, 1) }))],
        ['a player who left', () => match('started', { presence: { b: gone() } }), (g) => upd(s.as(g.a), move(g.m, 1, g.a, '', { t: 'claimAbandon', claim: logClaim(g.a, 'abandon', g.a, 1) }))],
        ['a player who never revealed', () => revealed(silent), (g) => s.as(g.a).ref(claimPath(g.m)).set({ w: g.a, why: 'noreveal', by: g.a, at: TS })],
      ];
      for (const [what, make, write] of ways) {
        for (const v of [V - 1, V + 1, null]) {
          const g = await make();
          await s.put(`matches/${g.m}/meta/v`, v);
          await assertFails(write(g));
          expect([what, v, await s.get(`matches/${g.m}/result`)]).toEqual([what, v, null]);
          await s.put(`matches/${g.m}/meta/v`, V);
          await assertSucceeds(write(g));
        }
      }
      // What was claimed before the rules changed is as it was: agreed to, or disputed by the version that played it.
      const claimed = async () => {
        const g = await match('started');
        await s.patch({ [`matches/${g.m}/meta/v`]: V - 1, [claimPath(g.m)]: { w: g.a, why: 'game', by: g.a, at: Date.now(), seq: 1, h: dig('s1') } });
        return g;
      };
      const [agreed, disputed] = [await claimed(), await claimed()];
      await assertSucceeds(s.as(agreed.b).ref(okPath(agreed.m, agreed.b)).set(TS));
      await assertSucceeds(s.as(disputed.b).ref(disputePath(disputed.m, disputed.b)).set({ seq: 1, why: 'claim', at: TS }));
    });

    it('denied: any reason but the one that holds, since only some of them can be ruled in a ranked match', async () => {
      const young = (ms: number) => ({ meta: ago(ms + 3 * SKEW), committed: ago(ms + 2 * SKEW), revealed: ago(ms + SKEW) });
      const states: Array<[why: string, make: () => Promise<{ a: string; m: string }>]> = [
        ['noshow', async () => {
          const g = await match('meta', { at: { meta: ago(L.noShowMs + SKEW) } });
          await s.put(`matches/${g.m}/setup/c/${g.a}`, { h: hex64('c'), at: ago(SKEW) });
          return g;
        }],
        ['noancient', async () => {
          const g = await match('revealed', { at: young(L.ancientMs) });
          await s.put(`matches/${g.m}/setup/anc/${g.a}`, { d: 'misty_isle', at: ago(SKEW) });
          return g;
        }],
        ['stale', () => match('started', { at: { meta: ago(L.staleMatchMs + SKEW) } })],
        ['maxseq', async () => {
          const g = await match('started');
          await s.put(`matches/${g.m}/head/seq`, L.maxSeq);
          return g;
        }],
        ['version', async () => {
          const g = await match('started');
          await s.put(`matches/${g.m}/meta/v`, V - 1);
          return g;
        }],
      ];
      for (const [why, make] of states) {
        const { a, m } = await make();
        for (const other of ['noshow', 'noancient', 'stale', 'maxseq', 'version', 'noreveal', ''].filter((x) => x !== why)) {
          await assertFails(s.as(a).ref(voidPath(m)).set(voidOf(other, a)));
        }
        await assertSucceeds(s.as(a).ref(voidPath(m)).set(voidOf(why, a)));
      }
    });

    it('denied: after a claim or a dispute, a second void, by/at/why mismatches, extra fields, outsiders', async () => {
      const at = { meta: ago(L.staleMatchMs + SKEW) };
      const g1 = await match('started', { at });
      await s.put(`${claimPath(g1.m)}`, { w: g1.a, why: 'game', by: g1.a, at: Date.now(), seq: 1, h: dig('s1') });
      await assertFails(s.as(g1.b).ref(voidPath(g1.m)).set(voidOf('stale', g1.b)));
      const g2 = await match('started', { at });
      await s.put(disputePath(g2.m, g2.a), { seq: 0, why: 'start', at: Date.now() });
      await assertFails(s.as(g2.b).ref(voidPath(g2.m)).set(voidOf('stale', g2.b)));
      const g3 = await match('started', { at });
      const v = s.as(g3.a).ref(voidPath(g3.m));
      await assertFails(v.set(voidOf('stale', g3.b)));
      await assertFails(v.set({ ...voidOf('stale', g3.a), at: ago(SKEW) }));
      await assertFails(v.set(voidOf('abandoned', g3.a)));
      await assertFails(v.set(voidOf('stale', g3.a, { x: 1 })));
      await assertFails(v.set({ why: 'stale', by: g3.a }));
      await assertFails(s.as(g3.c).ref(voidPath(g3.m)).set(voidOf('stale', g3.c)));
      await assertFails(s.anon().ref(voidPath(g3.m)).set(voidOf('stale', g3.a)));
      await assertSucceeds(v.set(voidOf('stale', g3.a)));
      await assertFails(s.as(g3.b).ref(voidPath(g3.m)).set(voidOf('stale', g3.b)));
    });
  });

  describe('nothing under result is edited or deleted', () => {
    it('denied: deleting or editing a claim, an ok, a dispute or a void; writing the result container', async () => {
      const g = await match('started');
      await assertSucceeds(upd(s.as(g.a), move(g.m, 1, g.a, '', { claim: logClaim(g.a, 'game', g.a, 1) })));
      await assertSucceeds(s.as(g.b).ref(okPath(g.m, g.b)).set(TS));
      await s.put(disputePath(g.m, g.a), { seq: 1, why: 'claim', at: Date.now() });
      await s.put(voidPath(g.m), { why: 'stale', by: g.a, at: Date.now() });
      for (const p of [claimPath(g.m), okPath(g.m, g.b), disputePath(g.m, g.a), voidPath(g.m)]) {
        await assertFails(s.as(g.a).ref(p).remove());
        await assertFails(s.as(g.b).ref(p).remove());
      }
      await assertFails(s.as(g.a).ref(`${claimPath(g.m)}/w`).set(g.b));
      await assertFails(s.as(g.b).ref(`${voidPath(g.m)}/why`).set('noshow'));
      await assertFails(s.as(g.a).ref(`matches/${g.m}/result`).remove());
      await assertFails(s.as(g.a).ref(`matches/${g.m}/result/applied`).set(true));
    });
  });
});
