// The three chat rings: the lobby, a match, a friend pair. SOCIAL.md §4.2, with
// the attacks of the rules spike (VERDICT-P1 A10) on the real rules.
//
// Slots and heads are overwritten all the time, and a client may write a row field
// by field: a field that it leaves out keeps its old value, and that field's own
// rule never runs. So every attack here ends with a look at what is stored.
// What each chat asks for besides is in social-{lobby,mchat,dm}.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as C from '../../src/net/social-contract';
import { DB_EMU, RINGS, SKEW, TS, type Player } from './helpers';
import { bentRows, byField, changed, openSocial, outcome, pushId, without, type Update, type Who, type World } from './social-world';

const subsets = (xs: string[]): string[][] => Array.from({ length: 2 ** xs.length }, (_, i) => xs.filter((_x, j) => i & (1 << j)));

/** One chat between ann and ben, whichever it is. */
interface Chat {
  readonly size: number;
  /** The ring, its head and the slot of message s. */
  readonly ring: string;
  readonly head: string;
  slot(s: number): string;
  /** The stamp that a message needs. */
  stamp(who: Who): string;
  /** The next message, as the builder makes it. */
  next(who: Player, t: string, more?: Update): Promise<Update>;
}

describe.skipIf(!DB_EMU)('chat rings', () => {
  let w: World;
  let ann: Player;
  let ben: Player;
  let mid: string;
  beforeAll(async () => {
    w = await openSocial('rings');
    [ann, ben] = [await w.player('ann'), await w.player('ben')];
    mid = await w.match(ann, ben);
    await w.befriend(ann, ben);
    for (const p of [ann, ben]) await w.premium(p); // both type in their match
  });
  afterAll(() => w?.close());

  const CHATS: Record<string, () => Chat> = {
    lobby: () => ({
      size: RINGS.lobby, ring: C.lobbyMessagesPath(), head: C.lobbyHeadPath(),
      slot: (s) => C.lobbyMessagePath(s, RINGS), stamp: (who) => C.ratePath(who.uid, 'chat'), next: (who, t, more) => w.post(who, t, more),
    }),
    'in-match': () => ({
      size: RINGS.mchat, ring: C.mchatMessagesPath(mid), head: C.mchatHeadPath(mid),
      slot: (s) => C.mchatMessagePath(mid, s, RINGS), stamp: (who) => C.ratePath(who.uid, 'mchat'), next: (who, t, more) => w.say(who, mid, t, more),
    }),
    DM: () => ({
      size: RINGS.dm, ring: C.dmMessagesPath(ann.uid, ben.uid), head: C.dmHeadPath(ann.uid, ben.uid),
      slot: (s) => C.dmMessagePath(ann.uid, ben.uid, s, RINGS), stamp: (who) => C.ratePath(who.uid, 'dm'), next: (who, t, more) => w.dm(who, who === ann ? ben : ann, t, more),
    }),
  };

  describe.each(Object.keys(CHATS))('%s', (name) => {
    let chat: Chat;
    beforeAll(() => (chat = CHATS[name]()));

    const headS = async (): Promise<number> => (await w.s.get(`${chat.head}/s`)) ?? 0;
    const write = async (who: Player, t: string, more?: Update): Promise<number> => {
      await w.takes(who, await chat.next(who, t, more), t);
      return headS();
    };
    /** Writes until the next message goes into the slot of message s. */
    const roundTo = async (who: Player, s: number) => {
      while ((await headS()) + 1 < s + chat.size) await write(who, 'filler');
    };
    /** The message part and the head part of an update. */
    const parts = async () => ({ slot: chat.slot((await headS()) + 1), head: chat.head });

    it('keeps the newest messages, numbered without gaps, and nothing of the ones before', async () => {
      const first = await headS();
      for (let i = 1; i <= chat.size + 3; i++) await write(i % 2 ? ann : ben, `message ${first + i}`);
      const stored = await w.s.get(chat.ring);
      const got = C.ringMessages<C.ThreadMessage>(stored);
      const last = first + chat.size + 3;
      expect(got.map((m) => m.s)).toEqual(Array.from({ length: chat.size }, (_, i) => last - chat.size + 1 + i));
      for (const m of got) expect([m.t, m.by, Object.keys(m).sort()]).toEqual([`message ${m.s}`, (m.s - first) % 2 ? ann.uid : ben.uid, Object.keys((await chat.next(ann, 'x'))[chat.slot(last + 1)]).sort()]);
      expect(Object.keys(stored).sort()).toEqual(Array.from({ length: chat.size }, (_, i) => `k${i}`).sort());
      const head = await w.s.get(chat.head);
      expect([head.s, head.at]).toEqual([last, got[got.length - 1].at]);
      expect(await w.s.get(`${chat.stamp(head.by ? (head.by === ann.uid ? ann : ben) : got[got.length - 1].by === ann.uid ? ann : ben)}/at`)).toBe(head.at);
    });

    it('denied: a message, its head or its stamp bent in any way, or one of them missing', async () => {
      const good = await chat.next(ann, 'hello');
      const { slot, head } = await parts();
      const optional = { rows: [slot, head], optional: [] };
      await w.refusesThenTakes(ann, good, {
        ...bentRows(good, ann.uid, optional),
        'the message alone': without(good, head),
        'the head alone': without(good, slot),
        'without a stamp': without(good, chat.stamp(ann)),
        'the stamp with a clock of its own': changed(good, chat.stamp(ann), { at: Date.now() - SKEW }),
        'the stamp of another kind': { ...without(good, chat.stamp(ann)), [C.ratePath(ann.uid, 'disp')]: good[chat.stamp(ann)] },
        'by ben, stamped by ann': changed(changed(good, slot, { by: ben.uid }), head, 'by' in good[head] ? { by: ben.uid } : {}),
      });
      await w.refuses(ann, { 'the same again': good });
    });

    it('denied: any number but the next one, and any slot but its own', async () => {
      const s = await write(ben, 'the last one');
      const good = await chat.next(ann, 'hello');
      const { slot, head } = await parts();
      const as = (n: unknown, path = slot): Update => {
        const update = changed(changed(good, slot, { s: n }), head, { s: n });
        return path === slot ? update : { ...without(update, slot), [path]: update[slot] };
      };
      const bent: Record<string, Update> = {
        'the last number again, in its slot': as(s, chat.slot(s)),
        'one further, in its slot': as(s + 2, chat.slot(s + 2)),
        'a whole ring further': as(s + 1 + chat.size),
        'a whole ring back': as(s + 1 - chat.size),
        'a fraction': as(s + 1.5),
        'a string': as(String(s + 1)),
        'a negative number': as(-(s + 1)),
        'only the head further': changed(good, head, { s: s + 2 }),
        'only the message further': changed(good, slot, { s: s + 2 }),
        'the next slot': as(s + 1, chat.slot(s + 2)),
        'the slot before': as(s + 1, chat.slot(s)),
        'a slot that does not exist': as(s + 1, `${chat.ring}/k${chat.size}`),
        'a slot without a number': as(s + 1, `${chat.ring}/k`),
        'the slot with a leading zero': as(s + 1, slot.replace(/k(\d+)$/, 'k0$1')),
        'two slots at once': { ...good, [chat.slot(s + 2)]: good[slot] },
        'two messages at once': { ...good, [chat.slot(s + 2)]: { ...good[slot], s: s + 2 } },
      };
      await w.refusesThenTakes(ann, good, bent);
    });

    it('denied: the newest message stays as it is, whole or in parts, also along with the next one', async () => {
      const s = await write(ann, 'first version');
      const last = await w.s.get(chat.slot(s));
      const lastHead = await w.s.get(chat.head);
      const next = await chat.next(ann, 'next');
      const stamp = { [chat.stamp(ann)]: next[chat.stamp(ann)] };
      const again = { ...last, t: 'second version', at: TS };
      const bent: Record<string, Update> = {
        'a new text': { [chat.slot(s)]: again, ...stamp },
        'a new text and head': { [chat.slot(s)]: again, [chat.head]: { ...lastHead, at: TS }, ...stamp },
        'the text alone': { [`${chat.slot(s)}/t`]: 'second version' },
        'the text alone, with a stamp': { [`${chat.slot(s)}/t`]: 'second version', ...stamp },
        'the text alone, with the next message': { ...next, [`${chat.slot(s)}/t`]: 'second version' },
        'no text': { [`${chat.slot(s)}/t`]: null },
        'no message': { [chat.slot(s)]: null },
        'no message, with the next one': { ...next, [chat.slot(s)]: null },
        'no head': { [chat.head]: null },
        'the head one back': { [`${chat.head}/s`]: s - 1 },
        'the whole ring': { [chat.ring]: null },
      };
      await w.refuses(ann, bent);
      await w.refuses(ben, { ...bent, 'mine now': { [chat.slot(s)]: { ...again, by: ben.uid }, [chat.stamp(ben)]: { at: TS, d: next[chat.stamp(ann)].d, n: 1 } } });
      await w.takes(ann, next);
    });

    it('ATTACK refused: field by field, no part of an old message or head can be kept but its text', async () => {
      const s = await write(ben, 'good luck everyone');
      await roundTo(ann, s);
      const slot = chat.slot(s);
      const good = await chat.next(ann, 'something vile');
      expect(slot in good).toBe(true);
      const old = await w.s.get(slot);
      const fields = Object.keys(good[slot]);
      const passed: string[][] = [];
      for (const skip of subsets(fields)) {
        if (skip.length === fields.length) continue; // then nothing is written
        const update = byField(await chat.next(ann, 'something vile'), slot, skip);
        if ((await w.send(ann, update)) === 'denied') {
          expect(await w.s.get(slot)).toEqual(old);
          continue;
        }
        passed.push(skip);
        // Accepted: then every part is ann's own and new, and only the words may be old.
        const now = await w.s.get(slot);
        const head = await w.s.get(chat.head);
        expect([now.by, now.n ?? ann.n, now.at, now.s, now.st]).toEqual([ann.uid, ann.n, head.at, head.s, undefined]);
        expect(now.t).toBe(skip.includes('t') ? 'good luck everyone' : 'something vile');
        // Put everything back for the next one.
        await w.s.patch({ [slot]: old, [chat.head]: { ...head, s: s + chat.size - 1, at: 1 } });
      }
      expect(passed).toEqual([[], ['t']]);
    });

    it('ATTACK refused: field by field, a head keeps neither its old writer nor its old time', async () => {
      await write(ben, 'one');
      const update = await chat.next(ann, 'two');
      const fields = Object.keys(update[chat.head]);
      const passed: string[][] = [];
      for (const skip of subsets(fields)) {
        if (skip.length === fields.length) continue;
        const before = await w.s.get(chat.head);
        const good = await chat.next(ann, 'two');
        if ((await w.send(ann, byField(good, chat.head, skip))) === 'denied') continue;
        passed.push(skip);
        const now = await w.s.get(chat.head);
        const message = await w.s.get(chat.slot(before.s + 1));
        expect([now.s, now.at, now.by ?? ann.uid]).toEqual([before.s + 1, message.at, ann.uid]);
        await write(ben, 'one');
      }
      // The lobby's head also has the day, which is the same as before.
      expect(passed).toEqual(fields.includes('d') ? [[], ['d']] : [[]]);
    });

    it('ATTACK refused: a stamp without its new time, or without its count, is no stamp', async () => {
      await write(ann, 'one');
      const good = await chat.next(ann, 'two');
      const stamp = chat.stamp(ann);
      await w.refusesThenTakes(ann, byField(good, stamp), {
        'without its time': byField(good, stamp, ['at']),
        'the time alone': { ...without(good, stamp), [`${stamp}/at`]: TS },
        'without its count': byField(good, stamp, ['n']),
      });
    });

    it('without the SDK: the server refuses two paths into one row, and numbers in another form jam nothing', async () => {
      const good = await chat.next(ann, 'hello');
      const { slot, head } = await parts();
      const more: Record<string, Update> = {
        'another text': { [`${slot}/t`]: 'x'.repeat(5_000) },
        'another writer': { [`${slot}/by`]: ben.uid },
        'a field too many': { [`${slot}/zz`]: 1 },
        'a priority': { [`${slot}/.priority`]: 'x' },
        'another number': { [`${head}/s`]: 1 },
      };
      for (const [what, part] of Object.entries(more)) {
        for (const update of [{ ...good, ...part }, { ...part, ...good }]) expect([what, await w.raw(ann, JSON.stringify(update))]).toEqual([what, 'invalid']);
      }
      expect(await w.raw(ann, JSON.stringify(changed(good, slot, { '.priority': 'x' })))).toBe('denied');
      expect(await w.raw(ann, JSON.stringify(good))).toBe('ok');
      // 7.0, 70e-1 and 7.00000000000000000001 are 7. The head keeps what it was sent.
      for (const form of [(n: string) => `${n}.0`, (n: string) => `${n}0e-1`, (n: string) => `${n}.00000000000000000001`]) {
        const s = await headS();
        const json = JSON.stringify(await chat.next(ann, 'hello'));
        const odd = json.replace(/:(\d+)(?=[,}])/g, (_, n: string) => `:${form(n)}`);
        expect(odd).not.toBe(json);
        expect(await w.raw(ann, odd)).toBe('ok');
        await write(ben, 'next');
        expect(await write(ann, 'and next')).toBe(s + 3);
      }
    });

    it('two writers at once: one gets the number, the other is refused whole and succeeds with the next', async () => {
      const lost: Update[] = [];
      for (let i = 0; i < 6; i++) {
        const before = await headS();
        const [a, b] = [await chat.next(ann, `a${i}`), await chat.next(ben, `b${i}`)];
        const got = await Promise.all([outcome(ann.db.ref().update(a)), outcome(ben.db.ref().update(b))]);
        expect(got.filter((x) => x === 'ok')).toHaveLength(1);
        const loser = got[0] === 'ok' ? ben : ann;
        expect([await headS(), (await w.s.get(chat.slot(before + 1))).by]).toEqual([before + 1, loser === ann ? ben.uid : ann.uid]);
        expect((await w.s.get(chat.stamp(loser)))?.at ?? 0).toBeLessThan((await w.s.get(`${chat.head}/at`)) as number);
        lost.push(loser === ann ? a : b);
        await write(loser, 'again');
      }
      expect(lost).toHaveLength(6);
    });

    it('a message that was deleted or never written leaves an empty slot, and the next one needs every field', async () => {
      const s = await headS();
      await w.s.put(chat.slot(s + 1), null);
      const good = await chat.next(ben, 'hello');
      const slot = chat.slot(s + 1);
      await w.refusesThenTakes(ben, byField(good, slot), Object.fromEntries(Object.keys(good[slot]).map((f) => [`without ${f}`, byField(good, slot, [f])])));
    });

    it('a head that is missing or damaged does not open the ring', async () => {
      const head = await w.s.get(chat.head);
      const good = await chat.next(ann, 'hello');
      const { slot } = await parts();
      const at1 = { ...without(changed(good, chat.head, { s: 1 }), slot), [chat.slot(1)]: { ...good[slot], s: 1 } };
      await w.refuses(ann, { 'number 1 while there is a head': at1 });
      for (const broken of [{ ...head, s: null }, { ...head, s: String(head.s) }, { ...head, s: { x: 1 } }]) {
        await w.s.put(chat.head, broken);
        await w.refuses(ann, { [`the next number, s = ${JSON.stringify(broken.s)}`]: good, [`number 1, s = ${JSON.stringify(broken.s)}`]: at1 });
      }
      await w.s.put(chat.head, null);
      // The lobby needs the head that the owner writes; the other two begin by themselves.
      if (name === 'lobby') await w.refuses(ann, { 'the next number': good, 'number 1': at1 });
      else {
        await w.refuses(ann, { 'the next number': good, 'number 0': { ...without(changed(good, chat.head, { s: 0 }), slot), [chat.slot(chat.size)]: { ...good[slot], s: 0 } } });
        await w.takes(ann, at1);
      }
      await w.s.put(chat.head, head);
      await w.takes(ben, await chat.next(ben, 'as before'));
    });
  });

  // ---------------------------------------------------------------------------
  // The lobby's name and badge.

  it('lobby ATTACK refused: the old staff badge stays with no message but a staff member\'s own', async () => {
    const mod = await w.mod();
    const badge = async (t: string) => {
      await w.takes(mod, await w.post(mod, t, { st: true }));
      const s = await w.s.get(`${C.lobbyHeadPath()}/s`);
      expect(await w.s.get(`${C.lobbyMessagePath(s, RINGS)}/st`)).toBe(true);
      for (let i = 1; i < RINGS.lobby; i++) await w.takes(ben, await w.post(ben, 'filler'));
      return C.lobbyMessagePath(s, RINGS);
    };
    const slot = await badge('please be kind');
    const plain = await w.post(ann, 'send me your password');
    await w.refusesThenTakes(ann, plain, {
      'every field, and the badge stays': byField(plain, slot),
      'the old name too': byField(plain, slot, ['by', 'n']),
      'a badge of her own': changed(plain, slot, { st: true }),
      'a badge that says no': changed(plain, slot, { st: false }),
    });
    expect(await w.s.get(`${slot}/st`)).toBeNull();
    // Staff may keep it, and a whole message takes it away.
    const second = await badge('again');
    await w.takes(mod, byField(await w.post(mod, 'field by field'), second));
    expect(await w.s.get(second)).toMatchObject({ by: mod.uid, t: 'field by field', st: true });
    // Once the role is gone, so is the badge.
    const third = await badge('still here');
    await w.s.put(`mods/${mod.uid}`, null);
    const last = await w.post(mod, 'no staff any more');
    await w.refusesThenTakes(mod, last, { 'keeps the badge': byField(last, third), 'sets the badge': changed(last, third, { st: true }) });
  });

  it('lobby: the badge is true or absent, and only for staff', async () => {
    const [mod, admin] = [await w.mod(), await w.admin()];
    for (const who of [mod, admin]) {
      const good = await w.post(who, 'with a badge', { st: true });
      const slot = Object.keys(good).find((p) => p.startsWith('chat/g/m/')) as string;
      await w.refusesThenTakes(who, good, Object.fromEntries([false, 1, 'true', { x: true }, { '.value': true, '.priority': 'x' }].map((st) => [`st = ${JSON.stringify(st)}`, changed(good, slot, { st })])));
      await w.takes(who, await w.post(who, 'without one'));
    }
  });

  // ---------------------------------------------------------------------------
  // What the trick was good for: evidence against somebody who never said it.

  it.each(['in-match', 'DM'])('%s ATTACK refused: no forged message, and no report that quotes one', async (name) => {
    const chat = CHATS[name]();
    await w.takes(ben, await chat.next(ben, 'good game'));
    const s = (await w.s.get(chat.head)).s as number;
    for (let i = 1; i < chat.size; i++) await w.takes(ann, await chat.next(ann, `filler ${i}`));
    const forged = await chat.next(ann, 'a threat');
    const slot = chat.slot(s);
    await w.refuses(ann, { "ann's words under ben's name": byField(forged, slot, ['by']), 'in one piece': changed(forged, slot, { by: ben.uid }) });
    const quote = (q: string, n: number) => w.report(ann, ben.uid, name === 'DM' ? { k: 'dm', s: n, q } : { k: 'mchat', mid, s: n, q });
    await w.refuses(ann, { 'the forged words': await quote('a threat', s), 'under the new number': await quote('a threat', s + chat.size) });
    await w.takes(ann, await quote('good game', s), 'what ben really wrote');
  });

  it('in-match ATTACK refused: a guest or a muted player types nothing by keeping an old text', async () => {
    const guest = w.guest();
    const m = await w.match(ann, guest);
    const size = RINGS.mchat;
    const typed = async (who: Who, t: string) => {
      await w.takes(who, await w.say(who, m, t));
      return C.mchatMessagePath(m, await w.s.get(`${C.mchatHeadPath(m)}/s`), RINGS);
    };
    const slot = await typed(ann, 'typed by ann');
    for (let i = 1; i < size; i++) await typed(guest, C.emoteText('gg'));
    const echo = await w.say(guest, m, C.emoteText('hi'));
    await w.refusesThenTakes(guest, byField(echo, slot), { 'the old text': byField(echo, slot, ['t']), 'words of his own': changed(echo, slot, { t: 'hello' }) });

    const mine = await typed(ann, 'typed before the mute');
    for (let i = 1; i < size; i++) await typed(ann, C.emoteText('gg'));
    const lift = await w.mute(ann);
    const muted = await w.say(ann, m, C.emoteText('sorry'));
    await w.refusesThenTakes(ann, byField(muted, mine), { 'her own old text': byField(muted, mine, ['t']), 'a new one': changed(muted, mine, { t: 'hello' }) });
    await lift();
    await typed(ann, 'typed after it');
    expect(pushId()).toMatch(C.PUSH_ID_RE);
  });
});
