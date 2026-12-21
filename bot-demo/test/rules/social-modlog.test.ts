// The moderation log, the mutes, ranked bans and premium it records, and the deletion
// of lobby messages. SOCIAL.md §4.8, §4.10, §4.12 and the delete of §4.3.
//
// An act and its log entry are one update, and each rule asks for the other. With
// both rules in place nobody can tell which of the two refused, so the second and
// third part open one side and let the other one answer alone: the two sides are
// in different modules, and one day somebody changes only one of them.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NEWS_TITLE_MAX, configFlagUpdate, disputeRecordKey, disputeReviewUpdate, newsUpdate, rkDzPath, rulingUpdate } from '../../src/net/contract';
import * as C from '../../src/net/social-contract';
import { DB_EMU, RINGS, SKEW, TS, type Player } from './helpers';
import { bentRows, byField, changed, openSocial, pathIn, pushId, without, type Update, type Who, type World } from './social-world';

const HOUR = C.MUTE_MS.h1;
/** When the piece of news of these tests ends. */
const NEWS_END = 2_000_000_000_000;
const entryOf = (update: Update) => pathIn(update, 'mod/log/');

/** Mutes, ranked bans and premium: the same row with another name for its end, and other staff. Premium's row names its giver too. */
const SANCTIONS = {
  mute: {
    end: 'mu', act: 'mute', liftAct: 'unmute', by: 'mod', path: C.mutePath,
    put: (by: string, uid: string, more: Partial<C.MuteInput> = {}): Update => C.muteUpdate({ by, uid, mu: Date.now() + HOUR, why: 'spam', log: pushId(), ...more }, TS),
    lift: (by: string, uid: string): Update => C.unmuteUpdate({ by, uid, why: 'appealed', log: pushId() }, TS),
  },
  'ranked ban': {
    end: 'until', act: 'rban', liftAct: 'rban', by: 'admin', path: C.rankedBanPath,
    put: (by: string, uid: string, more: Partial<C.MuteInput> = {}): Update => {
      const { mu, ...rest } = more;
      return C.rbanUpdate({ by, uid, until: mu ?? Date.now() + HOUR, why: 'alts', log: pushId(), ...rest }, TS);
    },
    lift: (by: string, uid: string): Update => C.unrbanUpdate({ by, uid, why: 'appealed', log: pushId() }, TS),
  },
  premium: {
    end: 'until', act: 'prem', liftAct: 'prem', by: 'admin', path: C.premiumPath,
    put: (by: string, uid: string, more: Partial<C.MuteInput> = {}): Update => {
      const { mu, ...rest } = more;
      return C.premiumUpdate({ by, uid, until: mu ?? Date.now() + HOUR, why: 'tester', log: pushId(), ...rest }, TS);
    },
    lift: (by: string, uid: string): Update => C.endPremiumUpdate({ by, uid, why: 'moved on', log: pushId() }, TS),
  },
} as const;
type SanctionName = keyof typeof SANCTIONS;
const SANCTION_NAMES = Object.keys(SANCTIONS) as SanctionName[];

describe.skipIf(!DB_EMU)('moderation: an act and its log entry', () => {
  let w: World;
  let mod: Player;
  let admin: Player;
  let ann: Player;
  const staff = (by: 'mod' | 'admin') => (by === 'mod' ? mod : admin);
  beforeAll(async () => {
    w = await openSocial('modlog');
    [mod, admin, ann] = [await w.mod(), await w.admin(), await w.player('ann')];
  });
  afterAll(() => w?.close());

  /** Everyone who is no staff, and those who look like it. */
  const nobodies = async (): Promise<Array<[string, Who]>> => {
    const p = await w.player('pat');
    const was = await w.player('was');
    const named = await w.player('named');
    await w.s.patch({ [`mods/${was.uid}`]: false, [`admins/${named.uid}`]: 'true' });
    return [['a stranger', { uid: p.uid, db: w.s.anon() }], ['a guest', w.guest()], ['an unverified account', w.unverified(p)], ['an account', p], ['mods/{uid} = false', was], ["admins/{uid} = 'true'", named]];
  };

  describe.each(SANCTION_NAMES)('%s', (name) => {
    const { end, act, liftAct, by, path, put, lift } = SANCTIONS[name];

    it('allowed: set, replace by another end and reason, lift early, set again for good; each leaves its entry', async () => {
      const me = staff(by);
      const bob = await w.player('bob');
      const acts: Array<[string, Update]> = [
        [act, put(me.uid, bob.uid)],
        [act, put(me.uid, bob.uid, { mu: Date.now() + 2 * HOUR, why: 'kept at it' })],
        [liftAct, lift(me.uid, bob.uid)],
        [liftAct, lift(me.uid, bob.uid)], // nothing left to lift: harmless, and logged
        [act, put(me.uid, bob.uid, { mu: C.SANCTION_FOREVER, why: 'x'.repeat(C.NOTE_MAX_LEN) })],
      ];
      for (const [what, update] of acts) {
        await w.takes(me, update, what);
        const row = await w.s.get(path(bob.uid));
        const entry = await w.s.get(`mod/log/${row.log}`);
        expect(entry).toEqual({ by: me.uid, act: what, tgt: bob.uid, [end]: row[end], why: row.why, at: row.at });
        expect(row[end] === row.at).toBe(update[path(bob.uid)][end] === TS);
      }
    });

    it('denied: either row alone, bent in any way, or a pair that disagrees', async () => {
      const me = staff(by);
      const bob = await w.player('bob');
      const good = put(me.uid, bob.uid);
      const [row, entry] = [path(bob.uid), entryOf(good)];
      await w.refusesThenTakes(me, good, {
        ...bentRows(good, me.uid),
        'without its entry': without(good, entry),
        'the entry without its act': without(good, row),
        'another reason in the entry': changed(good, entry, { why: 'harmless' }),
        'another end in the entry': changed(good, entry, { [end]: good[row][end] + 1 }),
        'another player in the entry': changed(good, entry, { tgt: ann.uid }),
        'another entry named in the row': changed(good, row, { log: pushId() }),
        'a reason that is too long': changed(changed(good, entry, { why: 'x'.repeat(201) }), row, { why: 'x'.repeat(201) }),
        ...Object.fromEntries(C.MOD_ACTS.filter((a) => a !== act).map((a) => [`logged as ${a}`, changed(good, entry, { act: a })])),
        'logged as an act that does not exist': changed(good, entry, { act: 'ban' }),
      });
    });

    it('denied: an end in the past, and an end of now or later that the entry calls by the wrong act', async () => {
      const me = staff(by);
      const bob = await w.player('bob');
      const ended = (ms: number) => {
        const update = put(me.uid, bob.uid);
        return changed(changed(update, path(bob.uid), { [end]: Date.now() + ms }), entryOf(update), { [end]: Date.now() + ms });
      };
      const words = put(me.uid, bob.uid);
      const bent: Record<string, Update> = {
        'ended a second ago': ended(-SKEW),
        'ended an hour ago': ended(-HOUR),
        'ends at a word': changed(changed(words, path(bob.uid), { [end]: 'soon' }), entryOf(words), { [end]: 'soon' }),
      };
      const lifted = lift(me.uid, bob.uid);
      if (act !== liftAct) bent['a lift logged as the act itself'] = changed(lifted, entryOf(lifted), { act });
      await w.refusesThenTakes(me, lifted, bent);
    });

    it('denied: an id that is used, that a deletion could get, or that is no push id', async () => {
      const me = staff(by);
      const bob = await w.player('bob');
      const first = put(me.uid, bob.uid);
      await w.takes(me, first);
      const used = first[path(bob.uid)].log;
      const under = (id: string): Update => ({ [path(bob.uid)]: { ...first[path(bob.uid)], log: id }, [`mod/log/${id}`]: first[entryOf(first)] });
      const second = put(me.uid, bob.uid, { why: 'again' });
      await w.refusesThenTakes(me, second, {
        'the entry of the last act': { [path(bob.uid)]: { ...second[path(bob.uid)], log: used, why: 'spam', [end]: first[path(bob.uid)][end] } },
        'the same id again': under(used),
        'g and a number': under('g7'),
        'a push id that begins with g': under('gMsocial000000000001'),
        'too short': under('-Msocial00000000001'),
        'too long': under('-Msocial0000000000001'),
        'other characters': under('-Msocial0000000 0001'),
      });
    });

    it('denied: about an id that is no uid, also to lift it', async () => {
      const me = staff(by);
      const bob = await w.player('bob');
      for (const [what, good] of [['set', put(me.uid, bob.uid)], ['lift', lift(me.uid, bob.uid)]] as const) {
        const [row, entry] = [path(bob.uid), entryOf(good)];
        const of = (id: string): Update => ({ [row.replace(bob.uid, id)]: good[row], [entry]: { ...good[entry], tgt: id } });
        await w.refusesThenTakes(me, of(bob.uid), Object.fromEntries(['no-uid', 'x y', 'x'.repeat(129), 'bob_1'].map((id) => [`${what}: ${id}`, of(id)])));
      }
    });

    it('denied: a new act that keeps a part of the old row, or its time', async () => {
      const me = staff(by);
      const bob = await w.player('bob');
      await w.takes(me, put(me.uid, bob.uid, { mu: Date.now() + 300 }));
      await w.s.put(`${path(bob.uid)}/${end}`, Date.now() - 60_000); // it ended a minute ago
      const old = await w.s.get(path(bob.uid));
      const next = put(me.uid, bob.uid, { mu: C.SANCTION_FOREVER, why: 'again' });
      const keeps = (f: string, inEntry: Update = {}) => byField(changed(next, entryOf(next), inEntry), path(bob.uid), [f]);
      await w.refusesThenTakes(me, byField(next, path(bob.uid)), {
        'the old log': keeps('log'),
        'the old reason': keeps('why'),
        'the old time': keeps('at'),
        'the old end': keeps(end),
        'the old end, and the entry says so': keeps(end, { [end]: old[end] }),
      });
    });

    it('denied: nobody lifts one by deleting it, and nobody edits a field', async () => {
      const bob = await w.player('bob');
      await w.takes(staff(by), put(staff(by).uid, bob.uid));
      const row = path(bob.uid);
      for (const who of [mod, admin, bob]) {
        await w.refuses(who, { delete: { [row]: null }, 'shorten it': { [`${row}/${end}`]: TS }, 'another reason': { [`${row}/why`]: 'none' }, 'no reason': { [`${row}/why`]: null } });
      }
    });

    it('denied to everyone who is not staff, about themselves too', async () => {
      const bob = await w.player('bob');
      await w.takes(staff(by), put(staff(by).uid, bob.uid));
      for (const [what, who] of [...(await nobodies()), ['the player it is about', bob] as [string, Who]]) {
        await w.refuses(who, { [`${what}: set`]: put(who.uid, ann.uid), [`${what}: lift`]: lift(who.uid, who === bob ? ann.uid : bob.uid) });
      }
      // The builder refuses to aim at the writer, so this one is made by hand.
      const own = lift(admin.uid, bob.uid);
      await w.refuses(bob, { 'bob lifts his own': changed(own, entryOf(own), { by: bob.uid }) });
    });
  });

  it('who may mute whom: a mod never staff and never itself, an admin a mod but no admin and not itself', async () => {
    const [mod2, admin2] = [await w.mod(), await w.admin()];
    const { put, lift } = SANCTIONS.mute;
    const self = (who: Player): Update => {
      const update = put(ann.uid, who.uid);
      return changed(update, entryOf(update), { by: who.uid });
    };
    await w.refusesThenTakes(mod, put(mod.uid, ann.uid), { 'a mod an admin': put(mod.uid, admin.uid), 'a mod a mod': put(mod.uid, mod2.uid), 'a mod itself': self(mod) });
    await w.refusesThenTakes(admin, put(admin.uid, mod2.uid), { 'an admin an admin': put(admin.uid, admin2.uid), 'an admin itself': self(admin) });
    // What an admin set on a mod, no mod lifts, the muted one least of all.
    const own = lift(admin.uid, mod2.uid);
    await w.refuses(mod, { 'another mod lifts it': lift(mod.uid, mod2.uid) });
    await w.refuses(mod2, { 'the muted mod lifts it': changed(own, entryOf(own), { by: mod2.uid }) });
    await w.takes(mod2, put(mod2.uid, ann.uid), 'a muted mod still mutes');
    await w.takes(admin, own, 'an admin lifts it');
    // Staff whose entry is gone are players again.
    await w.s.put(`mods/${mod2.uid}`, null);
    await w.refuses(mod2, { 'a mod no more': put(mod2.uid, ann.uid) });
    await w.takes(mod, put(mod.uid, mod2.uid));
  });

  it('who may ban whom from ranked: admins only, and anyone but themselves', async () => {
    const [mod2, admin2] = [await w.mod(), await w.admin()];
    const { put } = SANCTIONS['ranked ban'];
    const own = put(ann.uid, admin.uid);
    await w.refuses(mod, { 'a mod a player': put(mod.uid, ann.uid), 'a mod a mod': put(mod.uid, mod2.uid) });
    await w.refuses(admin, { 'an admin itself': changed(own, entryOf(own), { by: admin.uid }) });
    for (const p of [ann, mod2, admin2]) await w.takes(admin, put(admin.uid, p.uid));
  });

  it('who may give premium: admins only, to anyone, themselves too; the row names who gave it', async () => {
    const [mod2, admin2, bob] = [await w.mod(), await w.admin(), await w.player('bob')];
    const { put, lift } = SANCTIONS.premium;
    await w.refuses(mod, { 'a mod gives itself': put(mod.uid, mod.uid), 'a mod gives a player': put(mod.uid, ann.uid), 'a mod ends one': lift(mod.uid, ann.uid) });
    await w.refuses(bob, { 'a player gives itself': put(bob.uid, bob.uid) });
    for (const p of [admin, ann, mod2, admin2]) await w.takes(admin, put(admin.uid, p.uid), `an admin gives ${p.n}`);
    // Another admin who gives it again names itself, also when the row is written field by field.
    const path = C.premiumPath(ann.uid);
    const again = put(admin2.uid, ann.uid, { why: 'renewed' });
    await w.refusesThenTakes(admin2, byField(again, path), { 'the last giver kept': byField(again, path, ['by']) });
    expect((await w.s.get(path)).by).toBe(admin2.uid);
    await w.takes(admin2, lift(admin2.uid, admin.uid), 'an admin ends the premium of another admin');
  });

  it('a deletion: the message goes with its exact entry, by any staff, and only once', async () => {
    const [eve, vic] = [await w.player('eve'), await w.player('vic')];
    await w.takes(eve, await w.post(eve, 'buy my coins'));
    await w.takes(vic, await w.post(vic, 'hello'));
    const [x, other] = C.ringMessages<C.LobbyMessage>(await w.s.get(C.lobbyMessagesPath()));
    const good = C.deleteUpdate({ by: mod.uid, msg: x }, TS, RINGS);
    const [slot, entry] = [C.lobbyMessagePath(x.s, RINGS), `mod/log/${C.delLogId(x.s)}`];
    const { [entry]: log } = good;
    const bent: Record<string, Update> = {
      ...bentRows(good, mod.uid),
      'the message alone': { [slot]: null },
      'the entry alone': { [entry]: log },
      'another text': changed(good, entry, { q: 'buy my coin' }),
      'another author': changed(good, entry, { tgt: vic.uid }),
      'another number': changed(good, entry, { s: x.s + 1 }),
      'another slot': changed(good, entry, { slot: C.ringSlot(other.s, RINGS.lobby) }),
      'the slot written otherwise': changed(good, entry, { slot: `k0${x.s % RINGS.lobby}` }),
      'the entry of the next message': { [slot]: null, [`mod/log/${C.delLogId(other.s)}`]: log },
      'a push id': { [slot]: null, [`mod/log/${pushId()}`]: log },
      'two messages, one entry': { ...good, [C.lobbyMessagePath(other.s, RINGS)]: null },
      'the text alone': { [`${slot}/t`]: null, [entry]: log },
      'another text in its place': { [`${slot}/t`]: '[removed]', [entry]: log },
      'the author for somebody else': { [`${slot}/by`]: vic.uid, [entry]: log },
      'a new message in its place': { [slot]: { ...x, t: 'all good', at: TS, by: mod.uid, n: mod.n }, [entry]: log },
      ...Object.fromEntries(C.MOD_ACTS.filter((a) => a !== 'del').map((a) => [`logged as ${a}`, changed(good, entry, { act: a })])),
    };
    for (const [what, who] of [...(await nobodies()), ['the author', eve] as [string, Who]]) await w.refuses(who, { [what]: C.deleteUpdate({ by: who.uid, msg: x }, TS, RINGS) });
    await w.refusesThenTakes(mod, good, bent);
    expect([await w.s.get(slot), (await w.s.get(entry)).q]).toEqual([null, 'buy my coins']);
    await w.refuses(mod, { 'the same again': good, 'an empty slot without an entry': { [slot]: null } });

    // Two messages with two entries may go together, and the chat goes on.
    await w.takes(eve, await w.post(eve, 'one more'));
    const [y, z] = C.ringMessages<C.LobbyMessage>(await w.s.get(C.lobbyMessagesPath()));
    await w.takes(admin, { ...C.deleteUpdate({ by: admin.uid, msg: y }, TS, RINGS), ...C.deleteUpdate({ by: admin.uid, msg: z }, TS, RINGS) });
    expect(await w.s.get(C.lobbyMessagesPath())).toBeNull();
    await w.takes(vic, await w.post(vic, 'after the delete'));
    expect((await w.s.get(C.lobbyHeadPath())).s).toBe(4);
  });

  it('a message that a later text rule would refuse can still be deleted', async () => {
    const s = 4_000; // k0
    await w.s.put('chat/g/m/k0', { s, by: ann.uid, n: ann.n, t: 'two\nlines', at: 1 });
    await w.takes(mod, C.deleteUpdate({ by: mod.uid, msg: { s, by: ann.uid, t: 'two\nlines' } }, TS, RINGS));
  });

  it('a switch: an entry must tell the truth, but a flip without one can not be refused', async () => {
    const id = pushId();
    const off = configFlagUpdate('chatRead', 'accounts', admin.uid, id, TS);
    const entry = entryOf(off);
    await w.refuses(mod, { 'a mod flips it': changed(off, entry, { by: mod.uid }) });
    await w.refusesThenTakes(admin, off, {
      ...bentRows(off, admin.uid, { rows: [entry] }),
      'the value it had': changed(off, entry, { v: 'all' }),
      'a value that does not exist': { ...changed(off, entry, { v: 'nobody' }), 'config/flags/chatRead': 'nobody' },
      'another switch': changed(off, entry, { tgt: 'chat' }),
      'a switch that does not exist': changed(off, entry, { tgt: 'mod' }),
      'a limit': changed(off, entry, { tgt: '../limits/chatDay', v: 1 }),
      'a number': changed(off, entry, { v: 1 }),
    });
    expect((await w.s.get(entry)).v).toBe('accounts');
    for (const [flag, values] of [['ranked', [false, true]], ['chat', [false, true]], ['dm', [false, true]], ['chatRead', ['none', 'all']]] as const) {
      for (const v of values) await w.takes(admin, configFlagUpdate(flag, v as never, admin.uid, pushId(), TS), `${flag} = ${v}`);
    }
    // SOCIAL.md §4.10: the one gap. A flip without an entry passes, and so does an entry that only repeats the value.
    await w.takes(admin, { 'config/flags/chat': true });
    const repeat = configFlagUpdate('chat', true, admin.uid, pushId(), TS);
    await w.takes(admin, without(repeat, 'config/flags/chat'));
  });

  it('what contract.ts logs passes too: a review, and a changed count of open disputes', async () => {
    const mid = pushId();
    const key = disputeRecordKey(mid, ann.uid);
    await w.s.patch({ [`mod/disputes/${key}`]: { m: mid, u: ann.uid, k: 'casual', why: 'digest', seq: 5, at: 1 }, [rkDzPath(ann.uid)]: { n: 2, m: mid } });
    const review = disputeReviewUpdate({ mid, uid: ann.uid, by: admin.uid, r: 'engine', log: pushId() }, TS);
    await w.refuses(mod, { 'a mod reviews': disputeReviewUpdate({ mid, uid: ann.uid, by: mod.uid, r: 'engine', log: pushId() }, TS) });
    await w.refusesThenTakes(admin, review, { 'the entry alone': { [entryOf(review)]: review[entryOf(review)] }, 'another record': changed(review, entryOf(review), { tgt: disputeRecordKey(mid, mod.uid) }) });
    const id = pushId();
    const count: Update = { [rkDzPath(ann.uid)]: { n: 1, m: mid, log: id }, [`mod/log/${id}`]: { by: admin.uid, act: 'dz', tgt: ann.uid, n: 1, at: TS } };
    await w.refusesThenTakes(admin, count, { 'another count in the entry': changed(count, `mod/log/${id}`, { n: 0 }), 'the entry alone': { [`mod/log/${id}`]: count[`mod/log/${id}`] } });
  });

  it('an entry never changes: nobody edits a field, adds one, deletes it or writes it again, admins included', async () => {
    for (const [act, update] of Object.entries(await oneOfEach(w, { mod, admin }, ann))) {
      const path = entryOf(update);
      await w.s.put(path, update[path]);
      const e: Update = await w.s.get(path);
      for (const who of [mod, admin]) {
        await w.refuses(who, {
          [`${act}: delete`]: { [path]: null },
          [`${act}: again, with its act`]: update,
          [`${act}: a new field`]: { [`${path}/zz`]: 1 },
          ...Object.fromEntries(Object.entries(e).flatMap(([f, v]) => [[`${act}: ${f} as it was`, { [`${path}/${f}`]: v }], [`${act}: no ${f}`, { [`${path}/${f}`]: null }], [`${act}: another ${f}`, { [`${path}/${f}`]: typeof v === 'number' ? v + 1 : 'other' }]])),
        });
      }
    }
  });
});

// ---------------------------------------------------------------------------

/** One good update of each act, with the entry at `mod/log/…` and the act next to it. */
async function oneOfEach(w: World, by: Record<'mod' | 'admin', Player>, tgt: Player): Promise<Record<C.ModAct, Update>> {
  const mid = pushId();
  const s = 9; // k1
  await w.s.patch({
    'chat/g/m/k1': { s, by: tgt.uid, n: tgt.n, t: 'rude', at: 1 },
    [`mod/disputes/${disputeRecordKey(mid, tgt.uid)}`]: { m: mid, u: tgt.uid, k: 'ranked', why: 'digest', seq: 5, at: 1 },
  });
  const meta = { a: tgt.uid, b: by.mod.uid, mode: 'ranked', v: 2, at: 1 };
  const id = pushId();
  return {
    mute: SANCTIONS.mute.put(by.mod.uid, tgt.uid),
    unmute: SANCTIONS.mute.lift(by.mod.uid, tgt.uid),
    del: C.deleteUpdate({ by: by.mod.uid, msg: { s, by: tgt.uid, t: 'rude' } }, TS, RINGS),
    ruling: rulingUpdate({ mid, meta: meta as never, by: by.admin.uid, w: tgt.uid, log: pushId(), disputed: null }, TS),
    review: disputeReviewUpdate({ mid, uid: tgt.uid, by: by.admin.uid, r: 'upheld', log: pushId() }, TS),
    dz: { [rkDzPath(tgt.uid)]: { n: 0, m: mid, log: id }, [`mod/log/${id}`]: { by: by.admin.uid, act: 'dz', tgt: tgt.uid, n: 0, at: TS } },
    rban: SANCTIONS['ranked ban'].put(by.admin.uid, tgt.uid),
    prem: SANCTIONS.premium.put(by.admin.uid, tgt.uid),
    flag: configFlagUpdate('chat', false, by.admin.uid, pushId(), TS),
    news: newsUpdate('n1', { t: 'A cup', b: 'On Saturday', go: 'cup', from: 0, end: NEWS_END }, by.admin.uid, pushId(), TS),
  };
}
const MAY: Record<C.ModAct, 'mod' | 'admin'> = { mute: 'mod', unmute: 'mod', del: 'mod', ruling: 'admin', review: 'admin', dz: 'admin', rban: 'admin', prem: 'admin', flag: 'admin', news: 'admin' };

describe.skipIf(!DB_EMU)("the entry's own rule, with every act open to anyone", () => {
  let w: World;
  let by: Record<'mod' | 'admin', Player>;
  let ann: Player;
  let acts: Record<C.ModAct, Update>;
  beforeAll(async () => {
    w = await openSocial('modlog-entry', { open: ['mod/s/$uid', 'mod/rb/$uid', 'chat/g/m/$slot', 'matches/$m/result/ruling', 'mod/disputes/$k/rv', 'rk/dz/$uid', 'config/flags/chat', 'config/flags/zz', 'config/news/$slot', 'premium/$uid'] });
    by = { mod: await w.mod(), admin: await w.admin() };
    ann = await w.player('ann');
    acts = await oneOfEach(w, by, ann);
  });
  afterAll(() => w?.close());

  /** What each field of an entry may not be, next to what bentRows() tries. */
  const wrong: Record<string, unknown[]> = {
    tgt: ['', 'x/y', 'a b', 'x'.repeat(129), 'nobody', 'chat', pushId(), `${pushId()}_x`],
    mu: [0, Date.now() - SKEW, Date.now() + SKEW, TS, 'x'],
    until: [0, Date.now() - SKEW, Date.now() + SKEW, TS, 'x'],
    why: ['another reason', 'x'.repeat(C.NOTE_MAX_LEN + 1)],
    s: [0, 1, 8, 17, 9.5, '9'],
    slot: ['k0', 'k9', 'k01', '1', 'k', 'k1/t'],
    q: ['', 'rude!', 'Rude', 'x'.repeat(C.TEXT_HARD_MAX + 1)],
    w: ['', 'nobody', 'x'.repeat(129)],
    n: [1, -1, '0'],
    v: [true, 'false', 'all', 'none', 0],
    t: ['', 'a cup', 'A cup ', 'x'.repeat(NEWS_TITLE_MAX + 1)],
    end: [0, NEWS_END - 1, NEWS_END + 1, 'soon', TS],
  };

  it.each([...C.MOD_ACTS])('%s: exactly its fields, with the values of the act, under an id of its own', async (act) => {
    const who = by[MAY[act]];
    const good = acts[act];
    const entry = entryOf(good);
    const row: Update = good[entry];
    expect(Object.keys(row).sort()).toEqual(['act', 'at', 'by', 'tgt', ...C.MOD_ACT_FIELDS[act]].sort());
    const foreign = [...new Set(Object.values(C.MOD_ACT_FIELDS).flat())].filter((f) => !(f in row));
    const sample: Update = { mu: Date.now(), until: Date.now(), why: 'x', s: 9, slot: 'k1', q: 'rude', w: ann.uid, n: 0, v: false, t: 'A cup', end: NEWS_END };
    const moved = (id: string): Update => ({ ...without(good, entry), ...relinked(good, entry, id), [`mod/log/${id}`]: row });
    await w.refuses(ann, { 'by a player': changed(good, entry, { by: ann.uid }) });
    if (MAY[act] === 'admin') await w.refuses(by.mod, { 'by a mod': changed(good, entry, { by: by.mod.uid }) });
    await w.refusesThenTakes(who, good, {
      ...bentRows(good, who.uid, { rows: [entry] }),
      ...(act === 'flag' ? {} : { 'without the act': { [entry]: row } }),
      ...Object.fromEntries(foreign.map((f) => [`with ${f} of another act`, changed(good, entry, { [f]: sample[f] })])),
      ...Object.fromEntries(Object.entries(wrong).filter(([f]) => f in row).flatMap(([f, values]) => values.filter((v) => v !== row[f]).map((v) => [`${f} = ${JSON.stringify(v)}`.slice(0, 60), changed(good, entry, { [f]: v })]))),
      ...Object.fromEntries(C.MOD_ACTS.filter((a) => a !== act).map((a) => [`called ${a}`, changed(good, entry, { act: a })])),
      ...Object.fromEntries((act === 'del' ? [pushId(), 'g1', 'g09', 'g9x'] : ['g9', 'gMsocial000000000001', '-Msocial00000000001', '-Msocial0000000000001', 'x']).map((id) => [`under the id ${id}`, moved(id)])),
    });
    await w.refuses(who, { 'the same entry again': good });
  });

  /** Where each act writes its values, for this target, and the format that its target has. */
  const ROWS: Partial<Record<C.ModAct, (tgt: string) => string>> = {
    mute: (u) => `mod/s/${u}`, unmute: (u) => `mod/s/${u}`, rban: (u) => `mod/rb/${u}`, prem: (u) => `premium/${u}`, dz: (u) => `rk/dz/${u}`,
    ruling: (m) => `matches/${m}/result/ruling`, review: (k) => `mod/disputes/${k}/rv`, flag: (f) => `config/flags/${f}`,
    news: (slot) => `config/news/${slot}`,
  };
  /** The act and its entry with these values in both, under new ids; undefined takes a value away. */
  const both = (act: C.ModAct, values: Update, tgt?: string): Update => {
    const [good, id] = [acts[act], pushId()];
    const entry: Update = { ...good[entryOf(good)], ...values, ...(tgt === undefined ? {} : { tgt }) };
    const row = (ROWS[act] as (t: string) => string)(entry.tgt);
    const drop = (x: Update) => Object.fromEntries(Object.entries(x).filter(([, v]) => v !== undefined));
    const value = act === 'flag' ? (entry.v ?? null) : drop({ ...good[(ROWS[act] as (t: string) => string)(good[entryOf(good)].tgt)], ...values, log: id });
    return { [row]: value, [`mod/log/${id}`]: drop(entry) };
  };

  it.each(C.MOD_ACTS.filter((a) => a !== 'del'))('%s: a value that is missing or no such value stays out, though the act has the same', async (act) => {
    const bad: Record<string, unknown[]> = { mu: ['soon', true], until: ['soon', true], why: ['x'.repeat(C.NOTE_MAX_LEN + 1), 7], w: ['x'.repeat(129), 7], n: ['0', true], v: ['nobody', 1], t: ['x'.repeat(NEWS_TITLE_MAX + 1), 7], end: ['soon', true] };
    const bent: Record<string, Update> = {};
    for (const f of C.MOD_ACT_FIELDS[act]) for (const v of [undefined, ...bad[f]]) bent[`${f} = ${v}`] = both(act, { [f]: v });
    // Nor does the entry tell a good story about an act that did something else.
    const good = both(act, {});
    const row = Object.keys(good).find((p) => !p.startsWith('mod/log/')) as string;
    const other: Update = { mu: Date.now() + HOUR, until: Date.now() + 2 * HOUR, why: 'another', w: '', n: 5, t: 'Another', end: NEWS_END + 1 };
    for (const f of C.MOD_ACT_FIELDS[act]) bent[`${f} is another one in the act`] = act === 'flag' ? { ...good, [row]: true } : changed(good, row, { [f]: other[f] });
    await w.refusesThenTakes(by[MAY[act]], good, bent);
  });

  it.each(C.MOD_ACTS.filter((a) => a !== 'del'))('%s: about something that can not be its target, though the act is there too', async (act) => {
    const uids = ['no-uid', 'x'.repeat(129), 'a b'];
    const odd: Record<string, string[]> = { mute: uids, unmute: uids, rban: uids, prem: uids, dz: uids, ruling: ['short', `${pushId()}x`], review: [pushId(), `${pushId()}_no-uid`, 'x_y'], flag: ['zz'], news: ['zz', 'n5', 'n00', 'n'] };
    await w.refusesThenTakes(by[MAY[act]], both(act, {}), Object.fromEntries(odd[act].map((tgt) => [tgt, both(act, {}, tgt)])));
  });

  it('one act has one entry: a second one that tells the same stays out', async () => {
    for (const act of C.MOD_ACTS.filter((a) => a !== 'del' && a !== 'flag')) {
      const good = both(act, {});
      const row = good[entryOf(good)];
      await w.refusesThenTakes(by[MAY[act]], good, { [`${act}: two entries`]: { ...good, [`mod/log/${pushId()}`]: row } });
      await w.refuses(by[MAY[act]], { [`${act}: another entry later`]: { [`mod/log/${pushId()}`]: row } });
    }
  });

  it('a deletion: the number is the one that is stored, not only one of the same slot', async () => {
    await w.s.put('chat/g/m/k1', { s: 25, by: ann.uid, n: ann.n, t: 'rude', at: 1 });
    const of = (s: number): Update => ({ 'chat/g/m/k1': null, [`mod/log/g${s}`]: { by: by.mod.uid, act: 'del', tgt: ann.uid, s, slot: 'k1', q: 'rude', at: TS } });
    await w.refusesThenTakes(by.mod, of(25), { 'a lap before': of(17), 'a lap later': of(33) });
  });

  /** The act's row with another entry's id, where it names one. */
  const relinked = (good: Update, entry: string, id: string): Update =>
    Object.fromEntries(Object.entries(good).filter(([p, v]) => p !== entry && v !== null && typeof v === 'object' && 'log' in v).map(([p, v]) => [p, { ...v, log: id }]));
});

describe.skipIf(!DB_EMU)("the act's own rule, with the log open to anyone", () => {
  let w: World;
  let by: Record<'mod' | 'admin', Player>;
  let ann: Player;
  beforeAll(async () => {
    w = await openSocial('modlog-act', { open: ['mod/log/$id'] });
    by = { mod: await w.mod(), admin: await w.admin() };
    ann = await w.player('ann');
  });
  afterAll(() => w?.close());

  it.each(SANCTION_NAMES)('%s: a new entry with the same writer, player, act, end and reason', async (name) => {
    const { end, act, liftAct, path, put, lift } = SANCTIONS[name];
    const who = by[SANCTIONS[name].by];
    const bob = await w.player('bob');
    const good = put(who.uid, bob.uid);
    const entry = entryOf(good);
    const lifted = lift(who.uid, bob.uid);
    const old = pushId();
    await w.s.put(`mod/log/${old}`, { ...good[entry], at: 1 }); // an entry that says the same, but isn't of this update
    const bent: Record<string, Update> = {
      'no entry': without(good, entry),
      'an old entry': changed(without(good, entry), path(bob.uid), { log: old }),
      'an id that is no push id': { [path(bob.uid)]: { ...good[path(bob.uid)], log: 'x' }, 'mod/log/x': good[entry] },
      'an empty entry': { ...good, [entry]: { zz: 1 } },
      ...Object.fromEntries(Object.keys(good[entry]).filter((f) => f !== 'at').map((f) => [`no ${f} in the entry`, { ...good, [entry]: Object.fromEntries(Object.entries(good[entry]).filter(([k]) => k !== f)) }])),
      'another writer': changed(good, entry, { by: ann.uid }),
      'another player': changed(good, entry, { tgt: ann.uid }),
      'another act': changed(good, entry, { act: liftAct === act ? 'mute' : liftAct }),
      'another end': changed(good, entry, { [end]: good[entry][end] + 1 }),
      'another reason': changed(good, entry, { why: 'harmless' }),
    };
    await w.refusesThenTakes(who, good, bent);
    if (act !== liftAct) await w.refusesThenTakes(who, lifted, { 'a lift called by the act itself': changed(lifted, entryOf(lifted), { act }) });
    // With the log open the row still stands by itself, whatever the entry agrees to.
    const next = put(who.uid, bob.uid, { why: 'again' });
    const [row, entry2] = [path(bob.uid), entryOf(next)];
    const agreed = (values: Update) => changed(changed(next, row, values), entry2, values);
    const { why: _r, ...rowWithout } = next[row];
    const { why: _e, ...entryWithout } = next[entry2];
    await w.refusesThenTakes(who, next, {
      ...bentRows(next, who.uid, { rows: [row] }),
      'no reason in either': { [row]: rowWithout, [entry2]: entryWithout },
      'a reason that is too long in both': agreed({ why: 'x'.repeat(C.NOTE_MAX_LEN + 1) }),
      'a number as the reason of both': agreed({ why: 7 }),
      'a word as the end of both': agreed({ [end]: 'soon' }),
      'the past as the end of both': agreed({ [end]: Date.now() - SKEW }),
    });
  });

  it('who may act is in the act\'s rule too, not only in the entry\'s', async () => {
    const bob = await w.player('bob');
    const was = await w.player('was');
    await w.s.put(`mods/${was.uid}`, false);
    const { mute, 'ranked ban': rban, premium } = SANCTIONS;
    for (const who of [ann, was, w.guest()]) await w.refuses(who, { [`${who.uid} mutes`]: mute.put(who.uid, bob.uid), [`${who.uid} lifts`]: mute.lift(who.uid, bob.uid) });
    for (const who of [ann, was, by.mod]) await w.refuses(who, { [`${who.n} bans`]: rban.put(who.uid, bob.uid), [`${who.n} lifts a ban`]: rban.lift(who.uid, bob.uid) });
    for (const who of [ann, was, by.mod]) await w.refuses(who, { [`${who.n} gives premium`]: premium.put(who.uid, bob.uid), [`${who.n} gives itself premium`]: premium.put(who.uid, who.uid), [`${who.n} ends premium`]: premium.lift(who.uid, bob.uid) });
    await w.takes(by.mod, mute.put(by.mod.uid, bob.uid));
    await w.takes(by.admin, rban.put(by.admin.uid, bob.uid));
    await w.takes(by.admin, premium.put(by.admin.uid, by.admin.uid));
  });

  it('a deletion: nobody but staff, and an entry under the number of this message, by whoever deletes it', async () => {
    const s = 9;
    await w.s.put('chat/g/m/k1', { s, by: ann.uid, n: ann.n, t: 'rude', at: 1 });
    const good = C.deleteUpdate({ by: by.mod.uid, msg: { s, by: ann.uid, t: 'rude' } }, TS, RINGS);
    const entry = entryOf(good);
    await w.refuses(ann, { 'the author': changed(good, entry, { by: ann.uid }) });
    await w.refusesThenTakes(by.mod, good, {
      'no entry': without(good, entry),
      'under another number': { 'chat/g/m/k1': null, 'mod/log/g10': good[entry] },
      'in the name of an admin': changed(good, entry, { by: by.admin.uid }),
      // Staff take a message away; they never put other words into somebody's mouth.
      'other words in its place': { ...good, 'chat/g/m/k1': { s, by: ann.uid, n: ann.n, t: 'sorry', at: TS } },
      'other words alone': { ...without(good, 'chat/g/m/k1'), 'chat/g/m/k1/t': 'sorry' },
      'a part of it': { ...without(good, 'chat/g/m/k1'), 'chat/g/m/k1/t': null },
      'the same message as their own': { ...good, 'chat/g/m/k1': { s, by: by.mod.uid, n: by.mod.n, t: 'rude', at: TS } },
    });
  });
});
