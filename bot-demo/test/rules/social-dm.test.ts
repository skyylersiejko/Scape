// Direct messages: one thread per pair, written by the two while they are
// friends. SOCIAL.md §4.5. The ring is in social-rings.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as C from '../../src/net/social-contract';
import { DB_EMU, RINGS, TS, type Player } from './helpers';
import { changed, openSocial, pathIn, type Update, type Who, type World } from './social-world';

describe.skipIf(!DB_EMU)('direct messages', () => {
  let w: World;
  let ann: Player;
  let ben: Player;
  beforeAll(async () => {
    w = await openSocial('dm');
    [ann, ben] = [await w.player('ann'), await w.player('ben')];
    await w.befriend(ann, ben);
  });
  afterAll(() => w?.close());

  it('allowed: both friends write in the same thread', async () => {
    await w.takes(ann, await w.dm(ann, ben, 'hi ben'));
    await w.takes(ben, await w.dm(ben, ann, 'hi ann'));
    const { lo, hi } = C.dmPair(ann.uid, ben.uid);
    const at = expect.any(Number);
    expect(await w.s.get('dm')).toEqual({ [lo]: { [hi]: { h: { s: 2, by: ben.uid, at }, m: { k1: { s: 1, by: ann.uid, t: 'hi ben', at }, k2: { s: 2, by: ben.uid, t: 'hi ann', at } } } } });
  });

  it('one thread per pair, however the two ids sort: never a second one in the other order, never one with oneself', async () => {
    const ids = ['Zoe', 'adam', '9lives', 'Adam', 'a1', 'a10'];
    const players: Player[] = [];
    for (const [i, u] of ids.entries()) players.push(await w.s.seedPlayer(u, { n: `Player_${'abcdef'[i]}`, email: `pair${i}@test.invalid` }));
    for (const [i, a] of players.entries()) {
      for (const b of players.slice(i + 1)) {
        await w.befriend(a, b);
        const good = await w.dm(a, b, 'hello');
        const { lo, hi } = C.dmPair(a.uid, b.uid);
        const turned = Object.fromEntries(Object.entries(good).map(([p, v]) => [p.replace(`dm/${lo}/${hi}/`, `dm/${hi}/${lo}/`), v]));
        expect(Object.keys(turned)).not.toEqual(Object.keys(good));
        await w.refusesThenTakes(a, good, { [`${hi} before ${lo}`]: turned });
      }
    }
    // With oneself, even as one's own "friend".
    const me = ann.uid;
    await w.s.put(C.friendPath(me, me), { at: 1 });
    const good = await w.dm(ann, ben, 'x');
    const alone = { [`dm/${me}/${me}/h`]: { s: 1, by: me, at: TS }, [`dm/${me}/${me}/m/k1`]: { s: 1, by: me, t: 'note to self', at: TS }, [C.ratePath(me, 'dm')]: { ...good[C.ratePath(me, 'dm')], x: me } };
    await w.refuses(ann, { 'with herself': alone });
    await w.s.put(C.friendPath(me, me), null);
  });

  it('denied: without a whole friendship, in both directions', async () => {
    const cyd = await w.player('cyd');
    const good = await w.dm(ann, cyd, 'hello');
    await w.refuses(ann, { 'no friends': good });
    for (const [x, y] of [[ann, cyd], [cyd, ann]]) {
      await w.s.put(C.friendPath(x.uid, y.uid), { at: 1 });
      await w.refuses(ann, { [`only ${x.n} has ${y.n}`]: good });
      await w.refuses(cyd, { [`only ${x.n} has ${y.n}, from the other side`]: await w.dm(cyd, ann, 'hello') });
      await w.s.put(C.friendPath(x.uid, y.uid), null);
    }
    await w.befriend(ann, cyd);
    await w.takes(ann, good);
  });

  it('denied: a third player, staff included, and a writer who is muted, unverified or a guest', async () => {
    const good = await w.dm(ann, ben, 'hello');
    const { lo, hi } = C.dmPair(ann.uid, ben.uid);
    for (const [what, who] of [['a friend of both', await w.player('cyd')], ['a mod', await w.mod()], ['an admin', await w.admin()]] as const) {
      await w.befriend(who, ann);
      await w.befriend(who, ben);
      const path = pathIn(good, `dm/${lo}/${hi}/m/`);
      const x = { ...changed(changed(good, path, { by: who.uid }), `dm/${lo}/${hi}/h`, { by: who.uid }), [C.ratePath(who.uid, 'dm')]: good[C.ratePath(ann.uid, 'dm')] };
      for (const target of [ann, ben]) await w.refuses(who, { [`${what}, stamped for ${target.n}`]: { ...x, [C.ratePath(who.uid, 'dm')]: { at: TS, d: good[C.ratePath(ann.uid, 'dm')].d, n: 1, x: target.uid } } });
    }
    const same: Array<[string, Who]> = [
      ['a stranger', { uid: ann.uid, db: w.s.anon() }],
      ['the same player as a guest', { uid: ann.uid, db: w.s.asGuest(ann.uid) }],
      ['the same account, not verified', w.unverified(ann)],
      ["with somebody else's address", { uid: ann.uid, db: w.s.asAccount(ann.uid, { email: ben.email }) }],
    ];
    for (const [what, who] of same) await w.refuses(who, { [what]: good });
    const lift = await w.mute(ann);
    await w.refuses(ann, { muted: good });
    await w.takes(ben, await w.dm(ben, ann, 'the other one still writes'));
    await lift();
    await w.takes(ann, await w.dm(ann, ben, 'not muted any more'));
    for (const [mu, what] of [['tomorrow', 'a damaged end mutes'], [Date.now() - 1, 'a mute that is over']] as const) {
      await w.s.put(C.mutePath(ann.uid), { mu, why: 'spam', at: 1, log: '-Mlog000000000000001' });
      const next = await w.dm(ann, ben, what);
      if (typeof mu === 'string') await w.refuses(ann, { [what]: next });
      else await w.takes(ann, next, what);
    }
    await w.s.put(C.mutePath(ann.uid), null);
  });

  it('ids that are no uids have no thread', async () => {
    const odd = 'zz-odd';
    await w.s.patch({ [`friends/${ann.uid}/${odd}`]: { at: 1 }, [`friends/${odd}/${ann.uid}`]: { at: 1 }, [`friends/${ann.uid}/zzodd`]: { at: 1 }, [`friends/zzodd/${ann.uid}`]: { at: 1 } });
    const to = async (id: string): Promise<Update> => {
      const rate = (await w.dm(ann, ben, 'x'))[C.ratePath(ann.uid, 'dm')];
      return { [`dm/${ann.uid}/${id}/h`]: { s: 1, by: ann.uid, at: TS }, [`dm/${ann.uid}/${id}/m/k1`]: { s: 1, by: ann.uid, t: 'x', at: TS }, [C.ratePath(ann.uid, 'dm')]: { ...rate, x: id } };
    };
    await w.refusesThenTakes(ann, await to('zzodd'), { 'a dash in the id': await to(odd) });
    // And with the odd id first.
    await w.s.patch({ [`friends/${ann.uid}/-odd`]: { at: 1 }, [`friends/-odd/${ann.uid}`]: { at: 1 } });
    const rate = (await w.dm(ann, ben, 'x'))[C.ratePath(ann.uid, 'dm')];
    await w.refuses(ann, { 'the odd id first': { [`dm/-odd/${ann.uid}/h`]: { s: 1, by: ann.uid, at: TS }, [`dm/-odd/${ann.uid}/m/k1`]: { s: 1, by: ann.uid, t: 'x', at: TS }, [C.ratePath(ann.uid, 'dm')]: { ...rate, x: '-odd' } } });
  });

  it('a stamp is for one friend: no other one, none at all, and not for two threads at once', async () => {
    const cyd = await w.player('cyd');
    await w.befriend(ann, cyd);
    const [good, other] = [await w.dm(ann, ben, 'hello'), await w.dm(ann, cyd, 'hello')];
    const stamp = C.ratePath(ann.uid, 'dm');
    const { x: _x, ...noTarget } = good[stamp];
    await w.refusesThenTakes(ann, good, { 'for another friend': changed(good, stamp, { x: cyd.uid }), 'for herself': changed(good, stamp, { x: ann.uid }), 'for nobody': { ...good, [stamp]: noTarget }, 'for both': { ...other, ...good } });
    await w.takes(ben, await w.dm(ben, ann, 'from the other side, for ann'));
  });

  it('the end of a friendship stops the thread at once; friends again, it goes on where it stopped', async () => {
    const s = (await w.s.get(C.dmHeadPath(ann.uid, ben.uid))).s;
    await w.takes(ben, C.removeUpdate(ben.uid, ann.uid));
    await w.refuses(ann, { 'after the end': await w.dm(ann, ben, 'still there?') });
    await w.refuses(ben, { 'by the one who ended it': await w.dm(ben, ann, 'sorry') });
    await w.s.put(C.requestPath(ann.uid, ben.uid), { at: 1, n: ben.n });
    await w.takes(ann, C.acceptUpdate(ann.uid, ben.uid, TS));
    await w.takes(ann, await w.dm(ann, ben, 'there you are'));
    expect((await w.s.get(C.dmHeadPath(ann.uid, ben.uid))).s).toBe(s + 1);
    // A block ends the friendship too.
    await w.takes(ben, await w.block(ben, ann.uid));
    await w.refuses(ann, { 'after the block': await w.dm(ann, ben, 'hello?') });
    await w.refuses(ben, { 'by the one who blocks': await w.dm(ben, ann, 'hello?') });
    await w.s.put(C.blocksPath(ben.uid), null);
    await w.befriend(ann, ben);
  });

  it('nobody deletes a message or a thread, the two least of all', async () => {
    const { lo, hi } = C.dmPair(ann.uid, ben.uid);
    const base = `dm/${lo}/${hi}`;
    const last = C.dmMessagePath(ann.uid, ben.uid, (await w.s.get(`${base}/h`)).s, RINGS);
    expect(await w.s.get(last)).not.toBeNull();
    for (const who of [ann, ben, await w.admin()]) await w.refuses(who, Object.fromEntries([last, `${last}/t`, `${base}/h`, `${base}/m`, base, `dm/${lo}`].map((p) => [p, { [p]: null }])));
  });

  it('the switch, the length, and limits that are missing', async () => {
    const good = await w.dm(ann, ben, 'x'.repeat(280));
    const path = pathIn(good, `${C.dmMessagesPath(ann.uid, ben.uid)}/`);
    const values: Array<[string, unknown[]]> = [
      ['flags/dm', [false, null, 'true', 1]],
      ['limits/dmMs', [null, '0', true]],
      ['limits/dmDay', [null, '1000', true]],
      ['limits/dmMaxLen', [null, '280', true, 279]],
    ];
    for (const [key, bad] of values) {
      const [group, name] = key.split('/');
      const before = (await w.s.get(`config/${group}`))[name];
      for (const v of bad) {
        await w.config({ [key]: v });
        await w.refuses(ann, { [`${key} = ${v}`]: good });
      }
      await w.config({ [key]: before });
    }
    await w.refusesThenTakes(ann, good, { '281 letters': changed(good, path, { t: 'x'.repeat(281) }), nothing: changed(good, path, { t: '' }), 'a number': changed(good, path, { t: 7 }) });
    await w.config({ 'limits/dmMaxLen': 10_000 });
    const long = await w.dm(ann, ben, 'x'.repeat(C.TEXT_HARD_MAX));
    await w.refusesThenTakes(ann, long, { 'over the hard limit': changed(long, pathIn(long, `${C.dmMessagesPath(ann.uid, ben.uid)}/`), { t: 'x'.repeat(C.TEXT_HARD_MAX + 1) }) });
    await w.config({ 'limits/dmMaxLen': 280 });
  });
});
