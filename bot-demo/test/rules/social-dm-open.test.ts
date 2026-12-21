// Direct messages between players who aren't friends, and each player's list of
// those chats, dml/{uid}. SOCIAL.md §4.5 and §4.7. Friends' threads are in social-dm.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as C from '../../src/net/social-contract';
import { DB_EMU, RINGS, TS, type Player } from './helpers';
import { bentRows, changed, openSocial, pathIn, today, without, type Who, type World } from './social-world';

describe.skipIf(!DB_EMU)('direct messages between players who are no friends', () => {
  let w: World;
  let ann: Player;
  let ben: Player;
  beforeAll(async () => {
    w = await openSocial('dm-open');
    [ann, ben] = [await w.player('ann'), await w.player('ben')];
  });
  afterAll(() => w?.close());

  const list = (u: Who, o: Who) => C.dmListRowPath(u.uid, o.uid);

  it('allowed: the first message starts a chat in both lists, and the answer is no new chat', async () => {
    const first = await w.chat(ann, ben, 'hi, good game');
    expect(Object.keys(first)).toContain(C.ratePath(ann.uid, 'dmn'));
    await w.takes(ann, first);
    const answer = await w.chat(ben, ann, 'thanks!');
    expect(Object.keys(answer)).not.toContain(C.ratePath(ben.uid, 'dmn'));
    await w.takes(ben, answer);
    const at = expect.any(Number);
    expect(await w.s.get(list(ann, ben))).toEqual({ s: 2, by: ben.uid, n: ben.n, at });
    expect(await w.s.get(list(ben, ann))).toEqual({ s: 2, by: ben.uid, n: ann.n, at });
    expect(await w.s.get(C.dmHeadPath(ann.uid, ben.uid))).toEqual({ s: 2, by: ben.uid, at });
    // Neither of them was stamped for a new chat a second time.
    expect((await w.s.get(C.ratePath(ann.uid, 'dmn'))).n).toBe(1);
    expect(await w.s.get(C.ratePath(ben.uid, 'dmn'))).toBeNull();
  });

  it('denied: a message without both rows of the list, or a list row without its message', async () => {
    const cyd = await w.player('cyd');
    const good = await w.chat(ann, cyd, 'hello');
    const [mine, theirs] = [list(ann, cyd), list(cyd, ann)];
    const message = pathIn(good, `${C.dmMessagesPath(ann.uid, cyd.uid)}/`);
    const head = C.dmHeadPath(ann.uid, cyd.uid);
    await w.refusesThenTakes(ann, good, {
      'as between friends': await w.dm(ann, cyd, 'hello'),
      'without her own row': without(good, mine),
      'without his row': without(good, theirs),
      'without the stamp of a new chat': without(good, C.ratePath(ann.uid, 'dmn')),
      'the stamp for somebody else': changed(good, C.ratePath(ann.uid, 'dmn'), { x: ben.uid }),
      'the rows alone': { [mine]: good[mine], [theirs]: good[theirs], [C.ratePath(ann.uid, 'dmn')]: good[C.ratePath(ann.uid, 'dmn')] },
      'the rows with another number': changed(changed(good, mine, { s: 2 }), theirs, { s: 2 }),
      'his row with another number': changed(good, theirs, { s: 2 }),
      'with her own name in her row': changed(good, mine, { n: ann.n }),
      'with his name in his row': changed(good, theirs, { n: cyd.n }),
      'with a head by him': changed(changed(good, head, { by: cyd.uid }), message, { by: cyd.uid }),
      ...bentRows(good, ann.uid, { rows: [mine, theirs] }),
    });
    // A row alone never passes, also once both exist.
    const next = await w.chat(cyd, ann, 'hi');
    await w.refuses(cyd, { 'rows alone': { [list(cyd, ann)]: { ...next[list(cyd, ann)] }, [list(ann, cyd)]: { ...next[list(ann, cyd)] } } });
  });

  it('a new chat is stamped, and limits/dmnDay new chats a day are all there are; answers go on', async () => {
    await w.config({ 'limits/dmnDay': 2 });
    const me = await w.player('dee');
    const others = [await w.player('eve'), await w.player('fay'), await w.player('gus')];
    await w.takes(me, await w.chat(me, others[0], 'one'));
    await w.takes(me, await w.chat(me, others[1], 'two'));
    expect((await w.s.get(C.ratePath(me.uid, 'dmn'))).n).toBe(2);
    await w.refuses(me, { 'a third new chat': await w.chat(me, others[2], 'three') });
    // Written to, the player answers; a chat of the list goes on.
    await w.takes(others[2], await w.chat(others[2], me, 'hello dee'));
    await w.takes(me, await w.chat(me, others[2], 'hi gus'));
    await w.takes(me, await w.chat(me, others[0], 'still here'));
    // Nor does a stamp alone count past the day's limit.
    await w.refuses(me, { 'one more stamp': { [C.ratePath(me.uid, 'dmn')]: { at: TS, d: today(), n: 3, x: others[1].uid } } });
    await w.config({ 'limits/dmnDay': 1e6 });
    for (const [key, bad] of [['limits/dmnMs', [null, '0']], ['limits/dmnDay', [null, '9']]] as const) {
      const hal = await w.player('hal');
      for (const v of bad) {
        await w.config({ [key]: v });
        await w.refuses(hal, { [`${key} = ${v}`]: await w.chat(hal, ann, 'hello') });
      }
      await w.config({ [key]: key === 'limits/dmnMs' ? 0 : 1e6 });
      await w.takes(hal, await w.chat(hal, ann, 'hello'));
    }
  });

  it('a block in either direction stops every DM, between friends too', async () => {
    const [ivy, jon] = [await w.player('ivy'), await w.player('jon')];
    await w.takes(ivy, await w.chat(ivy, jon, 'hi'));
    for (const [x, y] of [[ivy, jon], [jon, ivy]]) {
      await w.s.put(C.blockPath(x.uid, y.uid), { at: 1 });
      await w.refuses(ivy, { [`${x.n} blocks ${y.n}`]: await w.chat(ivy, jon, 'hello?') });
      await w.refuses(jon, { [`${x.n} blocks ${y.n}, from the other side`]: await w.chat(jon, ivy, 'hello?') });
      // A friendship that the block left in place (the rules don't force the unfriending) helps nothing.
      await w.befriend(ivy, jon);
      await w.refuses(ivy, { [`${x.n} blocks ${y.n}, as friends`]: await w.dm(ivy, jon, 'hello?') });
      await w.s.patch({ [C.friendPath(ivy.uid, jon.uid)]: null, [C.friendPath(jon.uid, ivy.uid)]: null, [C.blockPath(x.uid, y.uid)]: null });
    }
    await w.takes(jon, await w.chat(jon, ivy, 'back again'));
  });

  it('onlyFriends: either one switched on stops chats with players who are no friends, never with friends', async () => {
    const [kim, lea] = [await w.player('kim'), await w.player('lea')];
    for (const who of [kim, lea]) {
      await w.takes(who, C.prefsUpdate(who.uid, false, true));
      await w.refuses(kim, { [`${who.n} has it on`]: await w.chat(kim, lea, 'hello') });
      await w.refuses(lea, { [`${who.n} has it on, from the other side`]: await w.chat(lea, kim, 'hello') });
      await w.befriend(kim, lea);
      await w.takes(kim, await w.dm(kim, lea, 'friends write anyway'));
      await w.s.patch({ [C.friendPath(kim.uid, lea.uid)]: null, [C.friendPath(lea.uid, kim.uid)]: null });
      await w.takes(who, C.prefsUpdate(who.uid, false, false));
    }
    // frOff is another switch.
    await w.takes(lea, C.prefsUpdate(lea.uid, true, false));
    await w.takes(kim, await w.chat(kim, lea, 'hello'));
  });

  it('denied: a guest, an unverified or muted writer, a player without a username, or one who writes to herself', async () => {
    const mia = await w.player('mia');
    const good = await w.chat(mia, ann, 'hello');
    const same: Array<[string, Who]> = [
      ['a stranger', { uid: mia.uid, db: w.s.anon() }],
      ['the same player as a guest', { uid: mia.uid, db: w.s.asGuest(mia.uid) }],
      ['the same account, not verified', w.unverified(mia)],
    ];
    for (const [what, who] of same) await w.refuses(who, { [what]: good });
    const lift = await w.mute(mia);
    await w.refuses(mia, { muted: good });
    await lift();
    // Without a username on either side the rows can't carry it.
    const nameless = await w.player('ned');
    await w.s.put(`profiles/${nameless.uid}/n`, null);
    await w.refuses(mia, { 'to a player without a username': await w.chat(mia, nameless, 'hello', { toName: 'ned' }) });
    await w.refuses(nameless, { 'by a player without a username': await w.chat(nameless, mia, 'hello', { n: 'ned' }) });
    const guest = w.guest('olly');
    await w.refuses(mia, { 'to a guest': await w.chat(mia, guest, 'hello', { toName: 'olly' }) });
    await w.takes(mia, good);
    const self = { [`${C.DM_LIST_ROOT}/${mia.uid}/${mia.uid}`]: { s: 1, by: mia.uid, n: mia.n, at: TS } };
    await w.refuses(mia, { 'her own row for herself': self });
  });

  it('the list: its owner reads it by its own query; nobody else, and nobody deletes a row', async () => {
    const path = C.dmListPath(ann.uid);
    const ask = (who: Who, n: number, by = 'at') => who.db.ref(path).orderByChild(by).limitToLast(n).once('value');
    const outcome = (p: Promise<unknown>) => p.then(() => 'ok', (e: unknown) => (/permission.denied/i.test(String(e)) ? 'denied' : Promise.reject(e)));
    expect(await outcome(ask(ann, C.DM_LIST_QUERY_MAX))).toBe('ok');
    expect(Object.keys((await ann.db.ref(path).orderByChild('at').limitToLast(5).once('value')).val() ?? {})).toContain(ben.uid);
    // Each read is handled from its start: the database may refuse a later one before the loop reaches it.
    for (const [what, p] of [
      ['too many', outcome(ask(ann, C.DM_LIST_QUERY_MAX + 1))],
      ['another order', outcome(ask(ann, 5, 's'))],
      ['without a query', outcome(ann.db.ref(path).once('value'))],
      ['by another player', outcome(ask(ben, 5))],
      ['by a stranger', outcome(w.s.anon().ref(path).orderByChild('at').limitToLast(5).once('value'))],
    ] as const) expect([what, await p]).toEqual([what, 'denied']);
    expect(await outcome(ann.db.ref(list(ann, ben)).once('value'))).toBe('ok');
    expect(await outcome(ben.db.ref(list(ann, ben)).once('value'))).toBe('denied');
    for (const who of [ann, ben, await w.admin()]) await w.refuses(who, { 'her row': { [list(ann, ben)]: null }, 'his row': { [list(ben, ann)]: null }, 'her list': { [path]: null } });
  });

  it('the thread itself stays one per pair, and its ring works as between friends', async () => {
    const [pia, quin] = [await w.player('pia'), await w.player('quin')];
    for (let i = 0; i < RINGS.dm + 2; i++) {
      const [from, to] = i % 2 === 0 ? [pia, quin] : [quin, pia];
      await w.takes(from, await w.chat(from, to, `message ${i + 1}`));
    }
    const head = await w.s.get(C.dmHeadPath(pia.uid, quin.uid));
    expect(head.s).toBe(RINGS.dm + 2);
    expect((await w.s.get(list(pia, quin))).s).toBe(head.s);
    expect(Object.keys(await w.s.get(C.dmMessagesPath(pia.uid, quin.uid))).length).toBe(RINGS.dm);
  });
});
