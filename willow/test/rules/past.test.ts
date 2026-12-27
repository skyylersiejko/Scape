// Each player's last games, past/{uid}: written by the player's own page once the result is
// settled, and checked against the match. CONTRACT.md §4.18.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PAST_RING, pastPath, pastRowPath, type MatchMeta, type MatchResult, type MatchSetup, type PastRow } from '../../src/net/contract';
import { pastEntryOf } from '../../src/net/pastGames';
import { ANC_A, ANC_B, DB_EMU, L, TS, cast, dig, newMid, openSuite, seedMatch, waitPast, type Suite } from './helpers';
import { bentRows, outcome, type Update, type Who } from './social-world';

type Row = Omit<PastRow, 'at'> & { at: unknown };

describe.skipIf(!DB_EMU)('past games', () => {
  let s: Suite;
  beforeAll(async () => {
    s = await openSuite('past');
    await s.seedConfig();
  });
  afterAll(() => s?.close());

  const send = async (who: Who, update: Update) => outcome(who.db.ref().update(update));
  const row = (n: number, m: string, o: string, more: Partial<Row> = {}): Row => ({ s: n, m, k: 'casual', o, r: 'won', t: 12, l: 540, at: TS, ...more });
  const put = (uid: string, r: Row): Update => ({ [pastRowPath(uid, r.s)]: r });
  /** A started match of a and b, both Ancients picked, with these parts of its result (written by the owner). */
  async function played(result: Record<string, unknown>, mode: 'casual' | 'ranked' = 'casual', at?: number): Promise<{ a: string; b: string; m: string }> {
    const { a, b } = cast();
    const m = newMid();
    await seedMatch(s, m, { a, b, stage: 'started', at: at === undefined ? undefined : { meta: at } });
    await s.patch({ [`matches/${m}/meta/mode`]: mode, [`matches/${m}/result`]: result, [`active/${a}`]: null, [`active/${b}`]: null });
    return { a, b, m };
  }
  const claim = (w: string, why: string, by: string, at = Date.now()) => ({ w, why, by, at, seq: 9, h: dig('end') });

  it('allowed: a final result, for each player as it saw it, with its Ancients', async () => {
    const { a, b, m } = await played({});
    await s.patch({ [`matches/${m}/result`]: { claim: claim(a, 'game', a), ok: { [b]: Date.now() } } });
    const [as, bs] = [{ uid: a, db: s.as(a) }, { uid: b, db: s.as(b) }];
    expect(await send(as, put(a, row(1, m, b, { a: ANC_A, b: ANC_B, n: 'Guest-1234' })))).toBe('ok');
    expect(await send(bs, put(b, row(1, m, a, { r: 'lost', a: ANC_B, b: ANC_A })))).toBe('ok');
    expect(await s.get(pastPath(a))).toEqual({ k1: { s: 1, m, k: 'casual', o: b, n: 'Guest-1234', r: 'won', a: ANC_A, b: ANC_B, t: 12, l: 540, at: expect.any(Number) } });
    // Nobody else reads it.
    expect(await outcome(as.db.ref(pastPath(a)).once('value'))).toBe('ok');
    expect(await outcome(bs.db.ref(pastPath(a)).once('value'))).toBe('denied');
    expect(await outcome(s.anon().ref(pastPath(a)).once('value'))).toBe('denied');
  });

  it('denied: a result that is not the match\'s, or not settled yet', async () => {
    // A claim nobody has agreed to is open until the window is over.
    const { a, b, m } = await played({});
    const at = Date.now();
    await s.patch({ [`matches/${m}/result/claim`]: claim(a, 'game', a, at) });
    const me = { uid: a, db: s.as(a) };
    const them = { uid: b, db: s.as(b) };
    for (const r of ['won', 'lost', 'none'] as const) expect([r, await send(me, put(a, row(1, m, b, { r })))]).toEqual([r, 'denied']);
    await waitPast(at, L.disputeWindowMs);
    for (const r of ['lost', 'none'] as const) expect([r, await send(me, put(a, row(1, m, b, { r })))]).toEqual([r, 'denied']);
    expect(await send(them, put(b, row(1, m, a)))).toBe('denied'); // b lost
    expect(await send(me, put(a, row(1, m, b)))).toBe('ok');
    expect(await send(them, put(b, row(1, m, a, { r: 'lost' })))).toBe('ok');
  });

  it('a concede and a forfeit are final at once; a void and a dispute are no contest', async () => {
    const conceded = await played({ claim: claim('', 'concede', '') });
    await s.patch({ [`matches/${conceded.m}/result/claim`]: claim(conceded.b, 'concede', conceded.b) });
    expect(await send({ uid: conceded.a, db: s.as(conceded.a) }, put(conceded.a, row(1, conceded.m, conceded.b, { r: 'lost' })))).toBe('ok');
    const voided = await played({ void: { why: 'noshow', by: 'x', at: 1 } });
    const vs = { uid: voided.a, db: s.as(voided.a) };
    for (const r of ['won', 'lost'] as const) expect([r, await send(vs, put(voided.a, row(1, voided.m, voided.b, { r })))]).toEqual([r, 'denied']);
    expect(await send(vs, put(voided.a, row(1, voided.m, voided.b, { r: 'none', t: 0, l: 61 })))).toBe('ok');
    const disputed = await played({});
    await s.patch({ [`matches/${disputed.m}/result`]: { claim: claim(disputed.a, 'game', disputed.a), dispute: { [disputed.b]: { seq: 3, why: 'digest', at: Date.now() } } } });
    const ds = { uid: disputed.a, db: s.as(disputed.a) };
    expect(await send(ds, put(disputed.a, row(1, disputed.m, disputed.b)))).toBe('denied');
    expect(await send(ds, put(disputed.a, row(1, disputed.m, disputed.b, { r: 'none' })))).toBe('ok');
  });

  it('ranked: the applied winner, the rating change from history, a ruling, and the cup it was paired in', async () => {
    const { a, b, m } = await played({ claim: claim('', 'game', ''), applied: { w: '', da: 0, db: 0, by: '', at: 1 } }, 'ranked');
    await s.patch({ [`matches/${m}/result`]: { claim: claim(b, 'game', b), applied: { w: a, da: 16, db: -16, by: a, at: Date.now() } }, [`history/${a}/${m}`]: { o: b, n: 'Bob', w: true, d: 16, r: 1216, why: 'game', at: 1 } });
    const me = { uid: a, db: s.as(a) };
    expect(await send(me, put(a, row(1, m, b, { k: 'casual' })))).toBe('denied');
    expect(await send(me, put(a, row(1, m, b, { k: 'ranked', r: 'lost' })))).toBe('denied'); // the claim said b; the apply says a
    expect(await send(me, put(a, row(1, m, b, { k: 'ranked', d: 17 })))).toBe('denied');
    expect(await send(me, put(a, row(1, m, b, { k: 'ranked', d: 16 })))).toBe('ok');
    // Without its history row there is no change to show.
    const them = { uid: b, db: s.as(b) };
    expect(await send(them, put(b, row(1, m, a, { k: 'ranked', r: 'lost', d: -16 })))).toBe('denied');
    expect(await send(them, put(b, row(1, m, a, { k: 'ranked', r: 'lost' })))).toBe('ok');

    // A ruling names the winner of a disputed game.
    const ruled = await played({}, 'ranked');
    await s.patch({ [`matches/${ruled.m}/result`]: { claim: claim(ruled.a, 'game', ruled.a), dispute: { [ruled.b]: { seq: 3, why: 'digest', at: 1 } }, ruling: { w: ruled.b, by: 'adm', at: 1, log: newMid() } } });
    const rs = { uid: ruled.a, db: s.as(ruled.a) };
    expect(await send(rs, put(ruled.a, row(1, ruled.m, ruled.b, { k: 'ranked', r: 'none' })))).toBe('denied');
    expect(await send(rs, put(ruled.a, row(1, ruled.m, ruled.b, { k: 'ranked', r: 'lost' })))).toBe('ok');

    // The cup: only a ranked game paired in its hours.
    const now = Date.now();
    const k = '2026-12-19';
    await s.put(`config/cups/${k}`, { from: now - 60_000, to: now + 60_000, end: now + 120_000 });
    const cupGame = await played({ claim: claim('', 'concede', '') }, 'ranked', now - 1_000);
    await s.patch({ [`matches/${cupGame.m}/result/claim`]: claim(cupGame.a, 'concede', cupGame.b) });
    const cs = { uid: cupGame.a, db: s.as(cupGame.a) };
    expect(await send(cs, put(cupGame.a, row(1, cupGame.m, cupGame.b, { k: 'ranked', c: '2026-12-26' })))).toBe('denied');
    expect(await send(cs, put(cupGame.a, row(1, cupGame.m, cupGame.b, { k: 'ranked', c: 'saturday' })))).toBe('denied');
    expect(await send(cs, put(cupGame.a, row(1, cupGame.m, cupGame.b, { k: 'ranked', c: k })))).toBe('ok');
    const early = await played({ claim: claim('', 'concede', '') }, 'ranked', now - 120_000);
    await s.patch({ [`matches/${early.m}/result/claim`]: claim(early.a, 'concede', early.b) });
    expect(await send({ uid: early.a, db: s.as(early.a) }, put(early.a, row(1, early.m, early.b, { k: 'ranked', c: k })))).toBe('denied');
    const casual = await played({ claim: claim('', 'concede', '') }, 'casual', now - 1_000);
    await s.patch({ [`matches/${casual.m}/result/claim`]: claim(casual.a, 'concede', casual.b) });
    expect(await send({ uid: casual.a, db: s.as(casual.a) }, put(casual.a, row(1, casual.m, casual.b, { c: k })))).toBe('denied');
  });

  it('the rows the page itself makes (pastEntryOf) pass: quick play, ranked after the apply, the cup', async () => {
    const now = Date.now();
    const cup = { k: '2026-12-12', from: now - 60_000, to: now + 60_000, end: now + 120_000 };
    await s.put(`config/cups/${cup.k}`, { from: cup.from, to: cup.to, end: cup.end });
    const written = async (game: { a: string; b: string; m: string }, d: number | null = null) => {
      const [meta, setup, result] = await Promise.all(['meta', 'setup', 'result'].map((part) => s.get(`matches/${game.m}/${part}`)));
      const played = { mid: game.m, me: game.a, meta: meta as MatchMeta, setup: setup as MatchSetup, turns: 17, opponentName: 'Guest-77' };
      const entry = pastEntryOf(played, result as MatchResult, Date.now(), [cup], L, d);
      expect(entry).not.toBeNull();
      return [entry, await send({ uid: game.a, db: s.as(game.a) }, put(game.a, { ...entry!, s: 1, at: TS }))];
    };
    const quick = await played({ claim: claim('', 'concede', '') });
    await s.patch({ [`matches/${quick.m}/result/claim`]: claim(quick.a, 'concede', quick.b) });
    expect(await written(quick)).toEqual([expect.objectContaining({ k: 'casual', r: 'won', a: ANC_A, b: ANC_B, n: 'Guest-77', t: 17 }), 'ok']);
    const ranked = await played({ claim: claim('', 'game', ''), applied: { w: '', da: 0, db: 0, by: '', at: 1 } }, 'ranked', now - 600_000);
    await s.patch({
      [`matches/${ranked.m}/result`]: { claim: claim(ranked.b, 'game', ranked.b), applied: { w: ranked.b, da: -9, db: 9, by: ranked.b, at: Date.now() } },
      [`history/${ranked.a}/${ranked.m}`]: { o: ranked.b, n: 'Bob', w: false, d: -9, r: 1191, why: 'game', at: 1 },
    });
    expect(await written(ranked, -9)).toEqual([expect.objectContaining({ k: 'ranked', r: 'lost', d: -9 }), 'ok']);
    const cupGame = await played({ claim: claim('', 'concede', '') }, 'ranked', now - 1_000);
    await s.patch({ [`matches/${cupGame.m}/result/claim`]: claim(cupGame.a, 'concede', cupGame.b) });
    expect(await written(cupGame)).toEqual([expect.objectContaining({ k: 'ranked', c: cup.k, r: 'won' }), 'ok']);
  });

  it('denied: another player\'s list, a match the player did not play, the wrong opponent or Ancients, a bent row', async () => {
    const { a, b, m } = await played({ claim: claim('', 'concede', '') });
    await s.patch({ [`matches/${m}/result/claim`]: claim(a, 'concede', b) });
    const { c } = cast();
    const me = { uid: a, db: s.as(a) };
    const good = put(a, row(1, m, b, { a: ANC_A, b: ANC_B }));
    const path = pastRowPath(a, 1);
    const bent: Record<string, Update> = {
      'another opponent': put(a, row(1, m, c)),
      'herself as the opponent': put(a, row(1, m, a)),
      'her Ancient wrong': put(a, row(1, m, b, { a: ANC_B })),
      "the opponent's Ancient wrong": put(a, row(1, m, b, { b: ANC_A })),
      'an Ancient that does not exist': put(a, row(1, m, b, { a: 'nest' as never })),
      'a match that does not exist': put(a, row(1, newMid(), b)),
      'a match id that is no id': put(a, row(1, 'x/y', b)),
      'in another slot': { [pastRowPath(a, 2)]: row(1, m, b) },
      'a name that is no name': put(a, row(1, m, b, { n: 'a b' })),
      'turns below 0': put(a, row(1, m, b, { t: -1 })),
      'seconds as a word': put(a, row(1, m, b, { l: '9' as never })),
      ...bentRows(good, a, { optional: ['a', 'b'] }),
    };
    for (const [what, update] of Object.entries(bent)) expect([what, await send(me, update)]).toEqual([what, 'denied']);
    for (const [what, who] of [['her opponent', { uid: b, db: s.as(b) }], ['a third player', { uid: c, db: s.as(c) }], ['a stranger', { uid: a, db: s.anon() }]] as const) {
      expect([what, await send(who, good)]).toEqual([what, 'denied']);
    }
    expect(await send(me, good)).toBe('ok');
    expect(await s.get(path)).toMatchObject({ s: 1, m, a: ANC_A });
  });

  it('a ring of PAST_RING: a later game overwrites the oldest, an earlier one or the same number never', async () => {
    const { a, b, m } = await played({ claim: claim('', 'concede', '') });
    await s.patch({ [`matches/${m}/result/claim`]: claim(a, 'concede', b) });
    const me = { uid: a, db: s.as(a) };
    expect(await send(me, put(a, row(PAST_RING + 1, m, b)))).toBe('ok');
    expect(await send(me, put(a, row(1, m, b)))).toBe('denied'); // the same slot, an older game
    expect(await send(me, put(a, row(PAST_RING + 1, m, b, { t: 99 })))).toBe('denied'); // the same game again
    expect(await send(me, put(a, row(2 * PAST_RING + 1, m, b)))).toBe('ok');
    expect(await s.get(pastRowPath(a, 1))).toMatchObject({ s: 2 * PAST_RING + 1 });
    for (const del of [pastRowPath(a, 1), pastPath(a)]) expect([del, await send(me, { [del]: null })]).toEqual([del, 'denied']);
  });
});
