// Willow's lineage of each player, lineage/{uid}: what she has learned from that player, read and
// written by that player alone, by a verified account; one version more at each write, at least
// LINEAGE_GAP_MS apart; Forget deletes it at any time. CONTRACT.md §4.19.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  LINEAGE_GAIN_MAX, LINEAGE_GAP_MS, LINEAGE_KEY_MAX, LINEAGE_MAX, LINEAGE_MOVE_MAX, LINEAGE_N_MAX, LINEAGE_USES_MAX,
  lineagePath, lineageSlot, lineageUpdate, type LineageLesson,
} from '../../src/net/contract';
import { DB_EMU, TS, uid, waitPast, type Db, type Suite, openSuite } from './helpers';
import { outcome, type Update } from './social-world';

type Lesson = Omit<LineageLesson, 'at'>;
const LESSON: Lesson = { k: 'k|me:in,in,mf|them:wa|wp:4|dp:0', m: 'k:in.in', n: 1, g: 4.75, u: 0 };

describe.skipIf(!DB_EMU)("Willow's lineage", () => {
  let s: Suite;
  beforeAll(async () => {
    s = await openSuite('lineage');
    await s.seedConfig();
  });
  afterAll(() => s?.close());

  const send = (db: Db, update: Update) => outcome(db.ref().update(update));
  /** A verified account with its inbox, which may write its lineage. */
  const account = async (name: string) => {
    const p = await s.seedPlayer(uid(name));
    return { uid: p.uid, db: p.db };
  };
  /** The first write of a row: version 1, learning on, these slots. */
  const first = (who: string, slots: Record<string, Lesson | null> = { e000: LESSON }, on = true) => lineageUpdate(who, { v: 0, on, slots }, TS);
  /** A first write with one slot as given, written out by hand. */
  const raw = (who: string, slot: string, value: unknown, top: Record<string, unknown> = {}): Update => ({
    [`${lineagePath(who)}/on`]: true, [`${lineagePath(who)}/v`]: 1, [`${lineagePath(who)}/at`]: TS, [`${lineagePath(who)}/e/${slot}`]: value, ...top,
  });

  it('allowed: a verified account writes its own, reads it back, and nobody else reads it', async () => {
    const me = await account('ann');
    const them = await account('bob');
    expect(await send(me.db, first(me.uid))).toBe('ok');
    expect(await s.get(lineagePath(me.uid))).toEqual({ on: true, v: 1, at: expect.any(Number), e: { e000: { ...LESSON, at: expect.any(Number) } } });
    expect(await outcome(me.db.ref(lineagePath(me.uid)).once('value'))).toBe('ok');
    expect(await outcome(me.db.ref(`${lineagePath(me.uid)}/v`).once('value'))).toBe('ok');
    expect(await outcome(them.db.ref(lineagePath(me.uid)).once('value'))).toBe('denied');
    expect(await outcome(s.as(uid('guest')).ref(lineagePath(me.uid)).once('value'))).toBe('denied');
    expect(await outcome(s.anon().ref(lineagePath(me.uid)).once('value'))).toBe('denied');
    expect(await outcome(them.db.ref('lineage').once('value'))).toBe('denied');
  });

  it('denied: a guest, an account not verified, one without its inbox, and anybody for another player', async () => {
    const guest = uid('guest');
    expect(await send(s.as(guest), first(guest))).toBe('denied');
    const unverified = uid('una');
    await s.seedPlayer(unverified);
    expect(await send(s.asAccount(unverified, { verified: false }), first(unverified))).toBe('denied');
    const noInbox = uid('nob');
    expect(await send(s.asAccount(noInbox), first(noInbox))).toBe('denied');
    const me = await account('cid');
    const them = await account('dee');
    expect(await send(them.db, first(me.uid))).toBe('denied');
    expect(await send(s.anon(), first(me.uid))).toBe('denied');
    expect(await s.get(lineagePath(me.uid))).toBeNull();
  });

  it('a lesson: its slot, its texts, its numbers and its time, and nothing else', async () => {
    const me = await account('eve');
    const bad: Array<[string, string, unknown]> = [
      ['slot e250', 'e250', { ...LESSON, at: TS }],
      ['slot e1000', 'e1000', { ...LESSON, at: TS }],
      ['slot e00', 'e00', { ...LESSON, at: TS }],
      ['slot x000', 'x000', { ...LESSON, at: TS }],
      ['k too long', 'e001', { ...LESSON, k: 'a'.repeat(LINEAGE_KEY_MAX + 1), at: TS }],
      ['k uppercase', 'e001', { ...LESSON, k: 'K|me:in', at: TS }],
      ['k with a space', 'e001', { ...LESSON, k: 'k|me in', at: TS }],
      ['k with a slash', 'e001', { ...LESSON, k: 'k/me', at: TS }],
      ['k empty', 'e001', { ...LESSON, k: '', at: TS }],
      ['k a number', 'e001', { ...LESSON, k: 7, at: TS }],
      ['m too long', 'e001', { ...LESSON, m: 'a'.repeat(LINEAGE_MOVE_MAX + 1), at: TS }],
      ['m with a quote', 'e001', { ...LESSON, m: "k:'in'", at: TS }],
      ['n 0', 'e001', { ...LESSON, n: 0, at: TS }],
      ['n over the most', 'e001', { ...LESSON, n: LINEAGE_N_MAX + 1, at: TS }],
      ['n a fraction', 'e001', { ...LESSON, n: 1.5, at: TS }],
      ['g below 0', 'e001', { ...LESSON, g: -0.01, at: TS }],
      ['g over the most', 'e001', { ...LESSON, g: LINEAGE_GAIN_MAX + 0.01, at: TS }],
      ['g a text', 'e001', { ...LESSON, g: '4', at: TS }],
      ['u below 0', 'e001', { ...LESSON, u: -1, at: TS }],
      ['u over the most', 'e001', { ...LESSON, u: LINEAGE_USES_MAX + 1, at: TS }],
      ['u a fraction', 'e001', { ...LESSON, u: 0.5, at: TS }],
      ['an old time', 'e001', { ...LESSON, at: 1_000 }],
      ['no time', 'e001', { ...LESSON }],
      ['no move', 'e001', { k: LESSON.k, n: 1, g: 1, u: 0, at: TS }],
      ['another field', 'e001', { ...LESSON, x: 1, at: TS }],
      ['a bare text', 'e001', 'k:in.in'],
    ];
    for (const [what, slot, value] of bad) expect([what, await send(me.db, raw(me.uid, slot, value))]).toEqual([what, 'denied']);
    expect(await send(me.db, raw(me.uid, 'e001', { ...LESSON, at: TS }))).toBe('ok');
    expect(await s.get(`${lineagePath(me.uid)}/e`)).toEqual({ e001: { ...LESSON, at: expect.any(Number) } });
  });

  it('the row: on, v and the time, a bare e and another field are refused; the fullest lessons fit', async () => {
    const me = await account('fay');
    const row = lineagePath(me.uid);
    const lesson = { ...LESSON, at: TS };
    const bad: Array<[string, Update]> = [
      ['on not a boolean', { ...raw(me.uid, 'e000', lesson), [`${row}/on`]: 'yes' }],
      ['no on', { ...raw(me.uid, 'e000', lesson), [`${row}/on`]: null }],
      ['v 2 for a new row', { ...raw(me.uid, 'e000', lesson), [`${row}/v`]: 2 }],
      ['v 0', { ...raw(me.uid, 'e000', lesson), [`${row}/v`]: 0 }],
      ['v a text', { ...raw(me.uid, 'e000', lesson), [`${row}/v`]: '1' }],
      ['an old time', { ...raw(me.uid, 'e000', lesson), [`${row}/at`]: 1_000 }],
      ['no time', { ...raw(me.uid, 'e000', lesson), [`${row}/at`]: null }],
      ['a bare e', { [`${row}/on`]: true, [`${row}/v`]: 1, [`${row}/at`]: TS, [`${row}/e`]: 'lessons' }],
      ['another field', { ...raw(me.uid, 'e000', lesson), [`${row}/x`]: 1 }],
    ];
    for (const [what, update] of bad) expect([what, await send(me.db, update)]).toEqual([what, 'denied']);
    // Every slot, each with the longest texts and the largest numbers: about 57 KB.
    const fullest: Lesson = { k: 'k'.repeat(LINEAGE_KEY_MAX), m: 'm'.repeat(LINEAGE_MOVE_MAX), n: LINEAGE_N_MAX, g: LINEAGE_GAIN_MAX, u: LINEAGE_USES_MAX };
    const every = Object.fromEntries(Array.from({ length: LINEAGE_MAX }, (_, i) => [lineageSlot(i), fullest]));
    expect(await send(me.db, first(me.uid, every, false))).toBe('ok');
    const read = await s.get(row);
    expect([read.on, read.v, Object.keys(read.e).length, JSON.stringify(read).length <= 60 * 1024]).toEqual([false, 1, LINEAGE_MAX, true]);
  });

  it(`versions: one more than the last, at least ${LINEAGE_GAP_MS / 1000} s after it; a lesson's field alone is refused`, async () => {
    const me = await account('gus');
    const row = lineagePath(me.uid);
    expect(await send(me.db, first(me.uid))).toBe('ok');
    const at = (await s.get(`${row}/at`)) as number;
    const next = (v: number, slots: Record<string, Lesson | null>) => lineageUpdate(me.uid, { v, on: true, slots }, TS);
    // Too soon, even with the right version.
    expect(await send(me.db, next(1, { e001: LESSON }))).toBe('denied');
    await waitPast(at, LINEAGE_GAP_MS);
    // The version the other device wrote over, the same one again, and one skipped.
    expect(await send(me.db, next(0, { e001: LESSON }))).toBe('denied');
    expect(await send(me.db, { ...next(1, { e001: LESSON }), [`${row}/v`]: 1 })).toBe('denied');
    expect(await send(me.db, next(2, { e001: LESSON }))).toBe('denied');
    // A lesson's field alone, without its time: refused, though the version and the time are right.
    expect(await send(me.db, { [`${row}/v`]: 2, [`${row}/at`]: TS, [`${row}/on`]: true, [`${row}/e/e000/n`]: 2 })).toBe('denied');
    // A slot written, another emptied, learning switched off: one more version.
    expect(await send(me.db, lineageUpdate(me.uid, { v: 1, on: false, slots: { e000: null, e001: { ...LESSON, n: 2 } } }, TS))).toBe('ok');
    expect(await s.get(row)).toEqual({ on: false, v: 2, at: expect.any(Number), e: { e001: { ...LESSON, n: 2, at: expect.any(Number) } } });
    // And right after it, nothing more for a while.
    expect(await send(me.db, next(2, { e002: LESSON }))).toBe('denied');
  }, LINEAGE_GAP_MS + 15_000);

  it('Forget: the player deletes the whole row at any time, also right after a write; nobody else can', async () => {
    const me = await account('hal');
    const them = await account('ivy');
    expect(await send(me.db, first(me.uid))).toBe('ok');
    expect(await outcome(them.db.ref(lineagePath(me.uid)).remove())).toBe('denied');
    expect(await outcome(s.as(uid('guest')).ref(lineagePath(me.uid)).remove())).toBe('denied');
    // A slot alone can't go without a version.
    expect(await outcome(me.db.ref(`${lineagePath(me.uid)}/e/e000`).remove())).toBe('denied');
    expect(await outcome(me.db.ref(lineagePath(me.uid)).remove())).toBe('ok');
    expect(await s.get(lineagePath(me.uid))).toBeNull();
    // A new row begins at version 1 again, at once.
    expect(await send(me.db, first(me.uid))).toBe('ok');
    // Deleting where nothing is: harmless, also for a guest's own.
    const guest = uid('guest');
    expect(await outcome(s.as(guest).ref(lineagePath(guest)).remove())).toBe('ok');
  });
});
