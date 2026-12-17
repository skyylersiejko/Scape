// A10 (PLAN §2.4, §5.1; drafts/social.md S4, S5, S8): the ring slots and the
// staff actions on them. Does a staff delete need its exact log entry, can a
// report be closed after its evidence was overwritten, and does overwriting a
// ring slot leave nothing of the old message behind?
//
// The last question has two halves. A client may write a slot as one value or
// field by field, and a field it does not write keeps its old value.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildP1, p1RulesText, renderAscii } from '../../tools/rules/spike-p1/lib/index.mjs';
import { DB_EMU, SKEW, TS, ago, awayFromMidnight, closeAll, newUid, openSpace, sleep, utcDay, type Client, type Outcome, type Space } from './helpers';
import { CONFIG, TEST_RINGS as RING, playerSeed, rating, seedCasual } from './world';

/** No waiting between posts; the gaps have their own test. */
const OPEN_LIMITS = {
  ...CONFIG.limits, chatMs: 0, chatDay: 1e6, lobbyGapMs: 0, lobbySoftDay: 1e6, lobbySlowGapMs: 0, mchatMs: 0, mchatDay: 1e6, mchatOpenMs: 3_600_000,
  dmMs: 0, dmDay: 1e6, repMs: 0, repDay: 1e6,
};
interface Person { uid: string; name: string; c: Client }
type Msg = Record<string, unknown>;
interface Post { slot: string; s: number; head: [string, Msg]; msg: Msg; rate: [string, Msg] }

async function people(s: Space, ...names: string[]): Promise<Person[]> {
  const out = names.map((name) => {
    const uid = newUid(name.toLowerCase());
    return { uid, name: `${name}_x${uid.slice(name.length)}`, c: s.account(uid) };
  });
  await s.patch(Object.assign({}, ...out.map((p) => playerSeed(p.uid, p.name, rating()))));
  return out;
}
const bump = async (s: Space, uid: string, kind: string, x?: string): Promise<[string, Msg]> => {
  await sleep(3); // a stamp must be newer than the last one
  const old = await s.get(`rate/${uid}/${kind}`);
  return [`rate/${uid}/${kind}`, { at: TS, d: utcDay(), n: old?.d === utcDay() ? old.n + 1 : 1, ...(x ? { x } : {}) }];
};
const id = (() => { let n = 0; return (tag: string) => `-Mp1${tag}${String(++n).padStart(16 - tag.length, '0')}`; })();

/** The three rings, each as a post builder. */
async function lobby(s: Space, p: Person, t: string): Promise<Post> {
  const h = await s.get('chat/g/h');
  const n = h.s + 1;
  const d = utcDay();
  return {
    slot: `chat/g/m/k${n % RING.lobby}`, s: n, head: ['chat/g/h', { s: n, at: TS, d, dn: h.d === d ? h.dn + 1 : 1 }],
    msg: { s: n, by: p.uid, n: p.name, t, at: TS }, rate: await bump(s, p.uid, 'chat'),
  };
}
async function inMatch(s: Space, p: Person, mid: string, t: string): Promise<Post> {
  const n = ((await s.get(`mchat/${mid}/h/s`)) ?? 0) + 1;
  return { slot: `mchat/${mid}/m/k${n % RING.mchat}`, s: n, head: [`mchat/${mid}/h`, { s: n, by: p.uid, at: TS }], msg: { s: n, by: p.uid, t, at: TS }, rate: await bump(s, p.uid, 'mchat', mid) };
}
async function direct(s: Space, p: Person, q: Person, t: string): Promise<Post> {
  const [lo, hi] = [p.uid, q.uid].sort();
  const n = ((await s.get(`dm/${lo}/${hi}/h/s`)) ?? 0) + 1;
  return { slot: `dm/${lo}/${hi}/m/k${n % RING.dm}`, s: n, head: [`dm/${lo}/${hi}/h`, { s: n, by: p.uid, at: TS }], msg: { s: n, by: p.uid, t, at: TS }, rate: await bump(s, p.uid, 'dm', q.uid) };
}
const whole = (x: Post) => ({ [x.head[0]]: x.head[1], [x.slot]: x.msg, [x.rate[0]]: x.rate[1] });
/** The same post written field by field, without the fields in `skip` (they keep their old value). */
const byField = (x: Post, skip: string[] = [], headSkip: string[] = []) => ({
  ...Object.fromEntries(Object.entries(x.head[1]).filter(([f]) => !headSkip.includes(f)).map(([f, v]) => [`${x.head[0]}/${f}`, v])),
  ...Object.fromEntries(Object.entries(x.msg).filter(([f]) => !skip.includes(f)).map(([f, v]) => [`${x.slot}/${f}`, v])),
  [x.rate[0]]: x.rate[1],
});
const MODES = [
  ['as planned', false],
  ['with row checks', true],
] as const;

describe.skipIf(!DB_EMU)('A10 rings and moderation', () => {
  describe.each(MODES)('rules %s', (_label, rowChecks) => {
    let s: Space;
    let staff: Person;
    let eve: Person;
    let vic: Person;
    beforeAll(async () => {
      await awayFromMidnight(60_000);
      s = await openSpace(rowChecks ? 'a10-row' : 'a10', p1RulesText({ rowChecks, noopDelete: true }));
      await s.put('config', { ...CONFIG, limits: OPEN_LIMITS });
      await s.put('chat/g/h', { s: 0, at: 0, d: 0, dn: 0 });
      [staff, eve, vic] = await people(s, 'Staff', 'Eve', 'Vic');
      await s.put(`mods/${staff.uid}`, true);
    });
    afterAll(closeAll);

    const post = async (p: Person, t: string, extra: Msg = {}): Promise<Post> => {
      const x = await lobby(s, p, t);
      Object.assign(x.msg, extra);
      expect(await p.c.update(whole(x)), t).toBe('ok');
      return x;
    };
    /** Posts until the next message lands in `slot` again. */
    const roundTo = async (p: Person, slot: string) => {
      for (;;) {
        const x = await lobby(s, p, 'filler');
        if (x.slot === slot) return;
        expect(await p.c.update(whole(x))).toBe('ok');
      }
    };

    it('a whole-value post replaces the old message completely, staff badge included', async () => {
      const a = await post(staff, 'staff note', { st: true });
      expect(await s.get(a.slot)).toMatchObject({ st: true, by: staff.uid });
      await roundTo(vic, a.slot);
      await post(vic, 'mine now');
      expect(await s.get(a.slot)).toEqual({ s: a.s + RING.lobby, by: vic.uid, n: vic.name, t: 'mine now', at: expect.any(Number) });
      const x = await lobby(s, vic, 'with a badge');
      expect(await vic.c.update(whole({ ...x, msg: { ...x.msg, st: true } }))).toBe('denied'); // a player can't add it
    });

    it('field by field: a complete post is accepted either way', async () => {
      const x = await lobby(s, eve, 'piece by piece');
      expect(await eve.c.update(byField(x))).toBe('ok');
      expect(await s.get(x.slot)).toMatchObject({ by: eve.uid, n: eve.name, t: 'piece by piece' });
    });

    const attack: Outcome = rowChecks ? 'denied' : 'ok';
    it(`ATTACK ${attack}: field by field, keeping the old author, puts Eve's words under Vic's name`, async () => {
      const v = await post(vic, 'good luck everyone');
      await roundTo(eve, v.slot);
      const x = await lobby(s, eve, 'something vile');
      expect(await eve.c.update(byField(x, ['by', 'n']))).toBe(attack);
      const got = await s.get(v.slot);
      expect([got.by, got.n, got.t]).toEqual(rowChecks ? [vic.uid, vic.name, 'good luck everyone'] : [vic.uid, vic.name, 'something vile']);
    });

    it(`ATTACK ${attack}: keeping the old badge makes Eve look like staff`, async () => {
      const v = await post(staff, 'please be kind', { st: true });
      await roundTo(eve, v.slot);
      const x = await lobby(s, eve, 'send me your password');
      expect(await eve.c.update(byField(x))).toBe(attack);
      const got = await s.get(v.slot);
      expect([got.by, got.st]).toEqual(rowChecks ? [staff.uid, true] : [eve.uid, true]);
      if (rowChecks) expect(await eve.c.update(whole(await lobby(s, eve, 'plain text')))).toBe('ok'); // the slot is not stuck
      // Staff may still reuse a slot that has the badge.
      const w = await post(staff, 'again', { st: true });
      await roundTo(staff, w.slot);
      expect(await staff.c.update(byField(await lobby(s, staff, 'field by field')))).toBe('ok');
    });

    it(`ATTACK ${attack}: in a match and in DMs the same trick forges evidence, and the report passes its check`, async () => {
      const g = await seedCasual(s, { claim: false });
      await s.patch({ [`matches/${g.mid}/meta/a`]: vic.uid, [`matches/${g.mid}/meta/b`]: eve.uid, [`friends/${vic.uid}/${eve.uid}`]: { at: 1 }, [`friends/${eve.uid}/${vic.uid}`]: { at: 1 } });
      const [lo, hi] = [vic.uid, eve.uid].sort();
      for (const [kind, build, where] of [
        ['mchat', (p: Person, t: string) => inMatch(s, p, g.mid, t), { mid: g.mid }],
        ['dm', (p: Person, t: string) => direct(s, p, p === eve ? vic : eve, t), { lo, hi }],
      ] as const) {
        const v = await build(vic, 'good game');
        expect(await vic.c.update(whole(v)), kind).toBe('ok');
        for (let i = 1; i < (kind === 'dm' ? RING.dm : RING.mchat); i++) expect(await eve.c.update(whole(await build(eve, `filler ${i}`)))).toBe('ok');
        const x = await build(eve, 'a threat');
        expect(x.slot).toBe(v.slot);
        expect(await eve.c.update(byField(x, ['by'])), kind).toBe(attack);
        expect((await s.get(v.slot)).by).toBe(vic.uid);
        // Eve now reports Vic, quoting the stored message as the rules demand.
        const rep = id('rep');
        const report = { by: eve.uid, k: kind, tgt: vic.uid, why: 'abuse', at: TS, slot: v.slot.split('/').pop(), s: x.s, q: 'a threat', ...where };
        const r = await bump(s, eve.uid, 'rep', rep);
        expect(await eve.c.update({ [`mod/reports/${rep}`]: report, [r[0]]: r[1] }), `${kind} report`).toBe(attack);
      }
    });

    it(`ATTACK ${attack}: keeping an old typed text lets a guest or a muted player "type" in a match`, async () => {
      const g = await seedCasual(s, { claim: false });
      const uid = newUid('guest');
      const guest: Person = { uid, name: 'Guest-0001', c: s.guest(uid) };
      await s.patch({ [`matches/${g.mid}/meta/a`]: vic.uid, [`matches/${g.mid}/meta/b`]: guest.uid });
      const v = await inMatch(s, vic, g.mid, 'typed by Vic');
      expect(await vic.c.update(whole(v))).toBe('ok');
      expect(await guest.c.update(whole(await inMatch(s, guest, g.mid, 'typed by a guest')))).toBe('denied');
      for (let i = 1; i < RING.mchat; i++) expect(await guest.c.update(whole(await inMatch(s, guest, g.mid, ':gg:')))).toBe('ok');
      const x = await inMatch(s, guest, g.mid, '');
      expect(await guest.c.update(byField(x, ['t']))).toBe(attack);
      if (rowChecks) expect(await guest.c.update(byField(await inMatch(s, guest, g.mid, ':wp:')))).toBe('ok');
      // The same for a muted player, over Vic's own newer text.
      await s.put(`mod/s/${vic.uid}`, { mu: Date.now() + 600_000, why: 'test', at: 1, log: 'x' });
      const y = await inMatch(s, vic, g.mid, 'typed while muted');
      expect(await vic.c.update(whole(y))).toBe('denied');
      await s.put(y.slot, { ...y.msg, s: y.s - RING.mchat, t: 'typed before the mute', at: 1 });
      expect(await vic.c.update(byField(y, ['t']))).toBe(attack);
      await s.put(`mod/s/${vic.uid}`, null);
    });

    it('a rate stamp written without its new time does not count as one', async () => {
      const x = await lobby(s, eve, 'no stamp');
      const { at: _at, ...rest } = x.rate[1];
      const post = { [x.head[0]]: x.head[1], [x.slot]: x.msg };
      expect(await eve.c.update({ ...post, ...Object.fromEntries(Object.entries(rest).map(([f, v]) => [`${x.rate[0]}/${f}`, v])) })).toBe('denied');
      expect(await eve.c.update({ ...post, [`${x.rate[0]}/at`]: TS })).toBe('denied'); // nor the time without the count
      expect(await eve.c.update(whole(x))).toBe('ok');
    });

    it(`ATTACK ${attack}: keeping the head's old time skips the gap between lobby posts`, async () => {
      await s.put('config/limits/lobbyGapMs', 1_500);
      await sleep(1_550);
      const x = await lobby(s, eve, 'one');
      expect(await eve.c.update(byField(x, [], ['at']))).toBe(attack);
      if (rowChecks) expect(await eve.c.update(whole(await lobby(s, eve, 'one')))).toBe('ok');
      expect(await eve.c.update(whole(await lobby(s, eve, 'two')))).toBe(attack); // at once
      await s.put('config/limits/lobbyGapMs', 0);
    }, 10_000);

    it('the newest message cannot be changed: not by its author, not whole, not by field, not along with the next post', async () => {
      const x = await post(eve, 'first version');
      const again = { ...x.msg, t: 'second version' };
      const rate = await bump(s, eve.uid, 'chat');
      for (const upd of [
        { [x.slot]: again, [rate[0]]: rate[1] },
        { [x.slot]: again, [x.head[0]]: x.head[1], [rate[0]]: rate[1] },
        { [`${x.slot}/t`]: 'second version' },
        { [`${x.slot}/t`]: 'second version', [rate[0]]: rate[1] },
        { [x.slot]: null },
        { [`${x.slot}/t`]: null },
      ]) expect(await eve.c.update(upd), JSON.stringify(Object.keys(upd))).toBe('denied');
      const next = await lobby(s, eve, 'next');
      expect(await eve.c.update({ ...whole(next), [`${x.slot}/t`]: 'second version' })).toBe('denied');
      expect(await vic.c.update({ [x.slot]: { ...x.msg, by: vic.uid, n: vic.name } })).toBe('denied');
      const skip = { ...next, s: next.s + 1, msg: { ...next.msg, s: next.s + 1 }, head: [next.head[0], { ...next.head[1], s: next.s + 1 }] as [string, Msg] };
      expect(await eve.c.update(whole({ ...skip, slot: `chat/g/m/k${(next.s + 1) % RING.lobby}` }))).toBe('denied'); // skipping a number
      expect((await s.get(x.slot)).t).toBe('first version');
      expect(await eve.c.update(whole(next))).toBe('ok');
    });

    it('a staff delete needs its exact log entry in the same update', async () => {
      const x = await post(eve, 'buy my coins');
      const other = await post(vic, 'hello');
      const key = (n: number) => `mod/log/g${n}`;
      const log = (m: Post, by = staff.uid) => ({ by, act: 'del', tgt: m.msg.by, at: TS, s: m.s, slot: m.slot.split('/').pop(), q: m.msg.t });
      const del = (entry: Msg, k = key(x.s)) => staff.c.update({ [x.slot]: null, [k]: entry });
      const good = log(x);
      const { q: _q, ...noText } = good;
      const { s: _s, ...noSeq } = good;
      const wrong: Array<[string, Promise<Outcome>]> = [
        ['the delete alone', staff.c.set(x.slot, null)],
        ['the log alone, the message still there', staff.c.set(key(x.s), good)],
        ['other text', del({ ...good, q: 'buy my coin' })], ['no text', del(noText)], ['no sequence', del(noSeq)],
        ['another author', del({ ...good, tgt: vic.uid })], ['another sequence', del({ ...good, s: x.s + 1 })],
        ['another slot', del({ ...good, slot: other.slot.split('/').pop() })], ['a client clock', del({ ...good, at: ago(SKEW) })],
        ['another staff name', del({ ...good, by: vic.uid })], ['another act', del({ ...good, act: 'mute' })],
        ['another key', del(good, key(x.s + 1))], ['a push id as key', del(good, `mod/log/${id('log')}`)],
        ['one log for two messages', staff.c.update({ [x.slot]: null, [other.slot]: null, [key(x.s)]: good })],
        ['one field only', staff.c.update({ [`${x.slot}/t`]: null, [key(x.s)]: good })],
        ['a replacement text', staff.c.update({ [`${x.slot}/t`]: '[removed]', [key(x.s)]: good })],
        ['the author', eve.c.update({ [x.slot]: null, [key(x.s)]: log(x, eve.uid) })],
        ['a guest', s.guest('guestsp1').update({ [x.slot]: null, [key(x.s)]: log(x, 'guestsp1') })],
      ];
      for (const [what, got] of wrong) expect(await got, what).toBe('denied');
      expect((await s.get(x.slot)).t).toBe('buy my coins');
      expect(await del(good)).toBe('ok');
      expect([await s.get(x.slot), (await s.get(key(x.s))).q]).toEqual([null, 'buy my coins']);
      expect(await del(good), 'twice').toBe('denied');
      expect(await staff.c.set(`${key(x.s)}/q`, 'edited'), 'editing the log').toBe('denied');
      expect(await staff.c.set(key(x.s), null), 'deleting the log').toBe('denied');
      // An admin may, and two messages with two entries go in one update.
      const admin = newUid('admin');
      await s.put(`admins/${admin}`, true);
      const y = await post(vic, 'one more');
      expect(await s.account(admin).update({ [other.slot]: null, [key(other.s)]: log(other, admin), [y.slot]: null, [key(y.s)]: log(y, admin) })).toBe('ok');
      // Deleting the newest message does not stop the chat.
      await post(eve, 'after the delete');
    });

    it('a report is closed by staff after its evidence was overwritten; only once, and only by staff', async () => {
      const x = await post(eve, 'you are all noobs');
      const rep = id('rep');
      const report = { by: vic.uid, k: 'lobby', tgt: eve.uid, why: 'abuse', at: TS, slot: x.slot.split('/').pop(), s: x.s, q: x.msg.t };
      const rate = await bump(s, vic.uid, 'rep', rep);
      const file = (r: Msg, path = `mod/reports/${rep}`) => vic.c.update({ [path]: r, [rate[0]]: rate[1] });
      const done = { by: staff.uid, r: 'acted', at: TS };
      expect(await file({ ...report, q: 'something worse' }), 'false evidence').toBe('denied');
      expect(await file({ ...report, tgt: staff.uid }), 'another target').toBe('denied');
      expect(await file({ ...report, done: { by: vic.uid, r: 'dismissed', at: TS } }), 'closed at birth').toBe('denied');
      expect(await file(report)).toBe('ok');
      await roundTo(vic, x.slot);
      await post(vic, 'the evidence is gone');
      expect((await s.get(x.slot)).t).not.toBe(report.q);
      for (const p of [vic, eve]) expect(await p.c.set(`mod/reports/${rep}/done`, { ...done, by: p.uid })).toBe('denied');
      expect(await staff.c.set(`mod/reports/${rep}/done`, { ...done, r: 'banned' })).toBe('denied');
      expect(await staff.c.set(`mod/reports/${rep}/done`, { ...done, at: ago(SKEW) })).toBe('denied');
      expect(await staff.c.set(`mod/reports/${rep}/q`, 'edited')).toBe('denied');
      expect(await staff.c.set(`mod/reports/${rep}/done`, done)).toBe('ok');
      expect(await staff.c.set(`mod/reports/${rep}/done`, { ...done, r: 'dismissed' }), 'twice').toBe('denied');
      expect(await s.get(`mod/reports/${rep}`)).toMatchObject({ q: 'you are all noobs', done: { by: staff.uid, r: 'acted' } });
    });
  });

  it("the plan's fallback alone (refuse an old badge) is not enough: the old author still works", async () => {
    const s = await openSpace('a10-badge', p1RulesText({ rowChecks: 'badge' }));
    await s.put('config', { ...CONFIG, limits: OPEN_LIMITS });
    await s.put('chat/g/h', { s: 0, at: 0, d: 0, dn: 0 });
    const [staff, eve, vic] = await people(s, 'Staff', 'Eve', 'Vic');
    await s.put(`mods/${staff.uid}`, true);
    const first = await lobby(s, staff, 'staff note');
    expect(await staff.c.update(whole({ ...first, msg: { ...first.msg, st: true } }))).toBe('ok');
    for (let i = 1; i < RING.lobby; i++) expect(await vic.c.update(whole(await lobby(s, vic, `message ${i}`)))).toBe('ok');
    expect(await eve.c.update(byField(await lobby(s, eve, 'like staff')))).toBe('denied');
    expect(await eve.c.update(whole(await lobby(s, eve, 'as myself')))).toBe('ok');
    const x = await lobby(s, eve, "in Vic's name"); // over Vic's first message
    expect(await eve.c.update(byField(x, ['by', 'n']))).toBe('ok');
    expect(await s.get(x.slot)).toMatchObject({ by: vic.uid, n: vic.name, t: "in Vic's name" });
    await closeAll();
  });

  it('control: with the evidence in the report row\'s .validate, closing it fails once the message is overwritten', async () => {
    const tree = buildP1({ rowChecks: true }) as { rules: any };
    const $id = tree.rules.mod.reports.$id;
    // Move the last term (the evidence branches) from .write to .validate.
    const at = $id['.write'].lastIndexOf(" && ((newData.child('k').val() === 'lobby'");
    expect(at).toBeGreaterThan(0);
    const evidence = $id['.write'].slice(at + 4);
    $id['.write'] = $id['.write'].slice(0, at);
    $id['.validate'] = `${$id['.validate']} && ${evidence}`;
    const s = await openSpace('a10-ctl', renderAscii(tree));
    await s.put('config', { ...CONFIG, limits: OPEN_LIMITS });
    await s.put('chat/g/h', { s: 0, at: 0, d: 0, dn: 0 });
    const [staff, eve, vic] = await people(s, 'Staff', 'Eve', 'Vic');
    await s.put(`mods/${staff.uid}`, true);
    const x = await lobby(s, eve, 'rude');
    expect(await eve.c.update(whole(x))).toBe('ok');
    const reports = [id('rep'), id('rep')];
    for (const rep of reports) {
      const r = await bump(s, vic.uid, 'rep', rep);
      expect(await vic.c.update({ [`mod/reports/${rep}`]: { by: vic.uid, k: 'lobby', tgt: eve.uid, why: 'abuse', at: TS, slot: x.slot.split('/').pop(), s: x.s, q: 'rude' }, [r[0]]: r[1] })).toBe('ok');
    }
    const done = (rep: string) => staff.c.set(`mod/reports/${rep}/done`, { by: staff.uid, r: 'acted', at: TS });
    expect(await done(reports[0])).toBe('ok'); // the message is still there
    await s.put(`${x.slot}/t`, 'overwritten');
    expect(await done(reports[1])).toBe('denied');
    await closeAll();
  });
});
