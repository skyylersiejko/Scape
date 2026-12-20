// matches/{mid}/result (CONTRACT.md §4.9, §6.7): the casual result. The claim
// rides on the ending move (or is a noreveal forfeit), the opponent's ok, the
// dispute while the claim is not FINAL, and the no-contest voids.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { claimPath, disputePath, okPath, voidPath } from '../../src/net/contract';
import {
  DB_EMU,
  L,
  SKEW,
  TS,
  assertFails,
  assertSucceeds,
  cast,
  dig,
  hex64,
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

  describe('claim: log-based (game, concede, afk, abandon) on the ending move', () => {
    it('allowed: game, by the pending player, naming either winner', async () => {
      const g1 = await match('started');
      await assertSucceeds(upd(s.as(g1.a), move(g1.m, 1, g1.a, '', { claim: logClaim(g1.a, 'game', g1.a, 1) })));
      const g2 = await match('started');
      await assertSucceeds(upd(s.as(g2.a), move(g2.m, 1, g2.a, '', { claim: logClaim(g2.b, 'game', g2.a, 1) })));
      expect(await s.get(claimPath(g2.m))).toMatchObject({ w: g2.b, why: 'game', by: g2.a, seq: 1, h: dig('s1') });
    });

    it("allowed: game ended by the waiting player's timeout claim (the default dealt the last damage)", async () => {
      const { b, m } = await match('started', { at: { started: ago(L.turnMs + SKEW) } });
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
      // The waiting player claims the third timeout: b wins against idle a.
      const g1 = await match('started', { at: { started: ago(L.turnMs + SKEW) } });
      await assertSucceeds(upd(s.as(g1.b), move(g1.m, 1, g1.b, '', { t: 'claimTimeout', claim: logClaim(g1.b, 'afk', g1.b, 1) })));
      // The idle player's own client sends the timeout: the other player wins.
      const g2 = await match('started');
      await assertSucceeds(upd(s.as(g2.a), move(g2.m, 1, g2.a, '', { t: 'claimTimeout', claim: logClaim(g2.b, 'afk', g2.a, 1) })));
      // Denied: the idle player naming itself the winner, and afk on a voluntary action.
      const g3 = await match('started');
      await assertFails(upd(s.as(g3.a), move(g3.m, 1, g3.a, '', { t: 'claimTimeout', claim: logClaim(g3.a, 'afk', g3.a, 1) })));
      await assertFails(upd(s.as(g3.a), move(g3.m, 1, g3.a, '', { t: 'passPriority', claim: logClaim(g3.b, 'afk', g3.a, 1) })));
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
          [disputePath(g3.m, g3.a)]: { seq: 0, why: 'reveal', at: TS },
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

  describe('dispute/{uid}: allowed until the claim is FINAL', () => {
    const dispute = (why = 'digest', seq = 1) => ({ seq, why, at: TS });
    /** A claim by a (game, w a) made `claimAgo` ms ago, with b's match presence. */
    async function claimedBy(claimAgo: number, bPresence?: [boolean, number], extra: Record<string, unknown> = {}) {
      const g = await match('started', { presence: bPresence ? { b: bPresence } : undefined });
      await s.patch({
        [`matches/${g.m}/head`]: { seq: 1, by: g.a, at: ago(claimAgo), toAct: '', h: dig('s1') },
        [`matches/${g.m}/result/claim`]: { w: g.a, why: 'game', by: g.a, at: ago(claimAgo), seq: 1, h: dig('s1'), ...extra },
      });
      return g;
    }

    it('allowed: mid-game with no claim, every dispute reason', async () => {
      for (const why of ['parse', 'illegal', 'digest', 'toAct', 'claim', 'reveal', 'start']) {
        const { b, m } = await match('started');
        await assertSucceeds(s.as(b).ref(disputePath(m, b)).set(dispute(why, 0)));
      }
    });

    it('allowed: a fresh claim (no ok; the opponent online, offline only briefly, or never present)', async () => {
      const g1 = await claimedBy(0, [true, ago(10 * L.confirmMs)]);
      await assertSucceeds(s.as(g1.b).ref(disputePath(g1.m, g1.b)).set(dispute('claim')));
      const g2 = await claimedBy(0, [false, ago(L.abandonMs - SKEW)]);
      await assertSucceeds(s.as(g2.b).ref(disputePath(g2.m, g2.b)).set(dispute('claim')));
      const g3 = await claimedBy(10 * L.confirmMs); // no presence row: never final without ok
      await assertSucceeds(s.as(g3.b).ref(disputePath(g3.m, g3.b)).set(dispute('claim')));
    });

    it('allowed: an old claim while the opponent came back online recently (not online for the whole window)', async () => {
      const g = await claimedBy(L.confirmMs + SKEW, [true, ago(L.confirmMs - SKEW)]);
      await assertSucceeds(s.as(g.b).ref(disputePath(g.m, g.b)).set(dispute('claim')));
    });

    it('allowed: after the other player already disputed (a dispute ends finality)', async () => {
      const g = await claimedBy(L.confirmMs + SKEW, [true, ago(10 * L.confirmMs)]);
      await s.put(disputePath(g.m, g.b), { seq: 1, why: 'claim', at: Date.now() });
      await assertSucceeds(s.as(g.a).ref(disputePath(g.m, g.a)).set(dispute('claim')));
    });

    it('denied (FINAL 1): a forfeit claim, abandon or noreveal, is final at once', async () => {
      for (const why of ['abandon', 'noreveal']) {
        const g = await claimedBy(0, [true, Date.now()], { why });
        await assertFails(s.as(g.b).ref(disputePath(g.m, g.b)).set(dispute('claim')));
      }
    });

    it("denied (FINAL 2): the opponent's ok exists", async () => {
      const g = await claimedBy(0, [true, Date.now()]);
      await s.put(okPath(g.m, g.b), Date.now());
      await assertFails(s.as(g.b).ref(disputePath(g.m, g.b)).set(dispute('claim')));
      await assertFails(s.as(g.a).ref(disputePath(g.m, g.a)).set(dispute('claim')));
    });

    it('denied (FINAL 3): the opponent has been offline for abandonMs', async () => {
      const g = await claimedBy(0, gone());
      await assertFails(s.as(g.b).ref(disputePath(g.m, g.b)).set(dispute('claim')));
    });

    it('denied (FINAL 4): the opponent has been online for confirmMs since the claim', async () => {
      const g = await claimedBy(L.confirmMs + SKEW, [true, ago(L.confirmMs + 2 * SKEW)]);
      await assertFails(s.as(g.b).ref(disputePath(g.m, g.b)).set(dispute('claim')));
    });

    it('server time (FINAL 4): allowed right after the claim, denied confirmMs later while online', async () => {
      const online: [boolean, number] = [true, ago(10 * L.confirmMs)];
      const g1 = await match('started', { presence: { b: online } });
      const g2 = await match('started', { presence: { b: online } });
      for (const g of [g1, g2]) {
        await assertSucceeds(upd(s.as(g.a), move(g.m, 1, g.a, '', { claim: logClaim(g.a, 'game', g.a, 1) })));
      }
      await assertSucceeds(s.as(g1.b).ref(disputePath(g1.m, g1.b)).set(dispute('claim')));
      const at = (await s.get(`${claimPath(g2.m)}/at`)) as number;
      await waitPast(at, L.confirmMs);
      await assertFails(s.as(g2.b).ref(disputePath(g2.m, g2.b)).set(dispute('claim')));
    }, 15_000);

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
      for (const why of ['cheat', '', 'DIGEST', 'x'.repeat(65), 7]) await assertFails(d.set({ seq: 1, why, at: TS }));
      for (const seq of [-1, L.maxSeq + 1, 1.5, '1']) await assertFails(d.set({ seq, why: 'digest', at: TS }));
      await assertFails(d.set({ seq: 1, why: 'digest', at: ago(SKEW) }));
      await assertFails(d.set({ seq: 1, why: 'digest', at: Date.now() + SKEW }));
      await assertFails(d.set({ seq: 1, why: 'digest', at: TS, note: 'x' }));
      await assertFails(d.set({ seq: 1, at: TS }));
      await assertFails(d.set({ why: 'digest', at: TS }));
      await assertFails(d.set({ seq: 1, why: 'digest' }));
      await assertSucceeds(d.set({ seq: L.maxSeq, why: 'digest', at: TS }));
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
      const g1 = await match('meta', { at: { meta: ago(L.noShowMs + SKEW) } });
      await s.put(`matches/${g1.m}/setup/c/${g1.a}`, { h: hex64('c'), at: ago(SKEW) });
      await assertSucceeds(s.as(g1.a).ref(voidPath(g1.m)).set(voidOf('noshow', g1.a)));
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
