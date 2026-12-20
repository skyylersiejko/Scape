// Friend requests, friendships, blocks and preferences. SOCIAL.md §4.6 and §4.7.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as C from '../../src/net/social-contract';
import { DB_EMU, TS, type Player } from './helpers';
import { bentRows, changed, openSocial, without, type Update, type Who, type World } from './social-world';

describe.skipIf(!DB_EMU)('friends, requests, blocks and preferences', () => {
  let w: World;
  let ann: Player;
  let ben: Player;
  let cyd: Player;
  beforeAll(async () => {
    w = await openSocial('friends');
    [ann, ben, cyd] = [await w.player('ann'), await w.player('ben'), await w.player('cyd')];
  });
  afterAll(() => w?.close());

  const pair = async (): Promise<[Player, Player]> => [await w.player('pat'), await w.player('rob')];
  const requested = (to: Who, from: Player) => w.s.put(C.requestPath(to.uid, from.uid), { at: 1, n: from.n });
  const friendship = async (a: Who, b: Who) => [await w.s.get(C.friendPath(a.uid, b.uid)), await w.s.get(C.friendPath(b.uid, a.uid))].map((x) => x !== null);
  const requests = async (a: Who, b: Who) => [await w.s.get(C.requestPath(a.uid, b.uid)), await w.s.get(C.requestPath(b.uid, a.uid))].map((x) => x !== null);
  /** The same account with tokens that don't qualify. */
  const lesser = (p: Player): Array<[string, Who]> => [
    ['a stranger', { uid: p.uid, db: w.s.anon() }],
    ['a guest', { uid: p.uid, db: w.s.asGuest(p.uid) }],
    ['not verified', w.unverified(p)],
    ["somebody else's address", { uid: p.uid, db: w.s.asAccount(p.uid, { email: cyd.email }) }],
  ];

  describe('a request', () => {
    it('allowed: a verified account to another account with a username; muted players too', async () => {
      const [a, b] = await pair();
      await w.mute(a);
      await w.takes(a, await w.ask(a, b));
      expect(await w.s.get(C.requestPath(b.uid, a.uid))).toEqual({ at: expect.any(Number), n: a.n });
      await w.takes(b, await w.ask(b, a), 'a request may cross another one');
    });

    it('denied: bent in any way, without its stamp, or twice', async () => {
      const [a, b] = await pair();
      const good = await w.ask(a, b);
      const [row, stamp] = [C.requestPath(b.uid, a.uid), C.ratePath(a.uid, 'fr')];
      const { x: _x, ...noTarget } = good[stamp];
      await w.refusesThenTakes(a, good, {
        ...bentRows(good, a.uid, { rows: [row] }),
        'no stamp': without(good, stamp),
        'a stamp for somebody else': changed(good, stamp, { x: cyd.uid }),
        'a stamp for nobody': { ...good, [stamp]: noTarget },
        "another player's name": changed(good, row, { n: ben.n }),
        'other capitals': changed(good, row, { n: a.n.toUpperCase() }),
        'two players with one stamp': { ...(await w.ask(a, cyd)), ...good },
        "in somebody else's name": { [C.requestPath(b.uid, cyd.uid)]: { at: TS, n: cyd.n }, [stamp]: good[stamp] },
        "from somebody else, under his own name": { [C.requestPath(b.uid, cyd.uid)]: { at: TS, n: a.n }, [stamp]: good[stamp] },
        "in his own list, from somebody else": { [C.requestPath(a.uid, cyd.uid)]: { at: TS, n: cyd.n }, [stamp]: changed(good, stamp, { x: a.uid })[stamp] },
      });
      const again = await w.ask(a, b);
      await w.refuses(a, { 'the same again': again, 'a new time': { [`${row}/at`]: TS, [stamp]: again[stamp] }, 'another name': { [`${row}/n`]: ben.n } });
      await w.refuses(b, { 'the recipient edits it': { [`${row}/n`]: ben.n } });
    });

    it('denied: a token that does not qualify, and an account without a username', async () => {
      const [a, b] = await pair();
      const good = await w.ask(a, b);
      for (const [what, who] of lesser(a)) await w.refuses(who, { [what]: good });
      await w.takes(a, good);
      const nameless = await w.player('nameless');
      await w.s.put(`profiles/${nameless.uid}`, null);
      await w.refuses(nameless, { 'no username': await w.ask(nameless, b) });
    });

    it('denied: to oneself, to a guest, to nobody, to an id that is none', async () => {
      const a = await w.player('pat');
      const good = await w.ask(a, ben);
      const to = (id: string): Update => ({ [`freq/${id}/${a.uid}`]: good[C.requestPath(ben.uid, a.uid)], [C.ratePath(a.uid, 'fr')]: { ...good[C.ratePath(a.uid, 'fr')], x: id } });
      await w.s.put('profiles/no-uid', { n: 'Odd_one', k: 'odd_one', at: 1 });
      await w.s.put('profiles/numbered', { n: 7, k: 'x', at: 1 });
      await w.refusesThenTakes(a, to(ben.uid), { 'to himself': to(a.uid), 'to a guest': to(w.guest().uid), 'to nobody': to('nobody'), 'to an id with a dash': to('no-uid'), 'to a damaged profile': to('numbered') });
    });

    it('a player who takes no requests gets none, and switches them on again', async () => {
      const [a, b] = await pair();
      const good = await w.ask(a, b);
      await w.takes(b, C.prefsUpdate(b.uid, true, false));
      await w.refuses(a, { 'no requests, please': good });
      await w.takes(b, C.prefsUpdate(b.uid, false, false));
      await w.takes(a, good);
    });

    it('denied: while either of the two blocks the other, and between friends', async () => {
      const [a, b] = await pair();
      const good = await w.ask(a, b);
      for (const [x, y] of [[a, b], [b, a]]) {
        await w.s.put(C.blockPath(x.uid, y.uid), { at: 1 });
        await w.refuses(a, { [`${x.n} blocks ${y.n}`]: good, ...(x === a ? { 'lifting his block in the same update': { ...good, [C.blockPath(a.uid, b.uid)]: null } } : {}) });
        await w.s.put(C.blockPath(x.uid, y.uid), null);
      }
      await w.befriend(a, b);
      await w.refuses(a, { 'friends already': good, 'ending it in the same update': { ...good, [C.friendPath(a.uid, b.uid)]: null, [C.friendPath(b.uid, a.uid)]: null } });
      await w.takes(a, C.removeUpdate(a.uid, b.uid));
      await w.takes(a, good, 'after the end');
    });

    it('declined by one end, taken back by the other, by nobody else; then it may come again', async () => {
      const [a, b] = await pair();
      for (const [what, who, update] of [['declined', b, C.declineUpdate(b.uid, a.uid)], ['taken back', a, C.cancelUpdate(a.uid, b.uid)]] as const) {
        await w.takes(a, await w.ask(a, b));
        for (const other of [cyd, await w.mod(), await w.admin()]) await w.refuses(other, { [`${what} by ${other.n}`]: update });
        await w.refuses({ uid: who.uid, db: w.s.anon() }, { [`${what} by a stranger`]: update });
        await w.takes(who, update, what);
        expect(await requests(a, b)).toEqual([false, false]);
        await w.takes(who, update, `${what}, with nothing there`);
      }
      // A delete never looks at the token's provider or at the address.
      await requested(b, a);
      await w.takes(w.unverified(b), C.declineUpdate(b.uid, a.uid), 'declined by an unverified account');
    });

    it.each(['frMs', 'frDay'])('a missing or damaged limits/%s closes them', async (key) => {
      const [a, b] = await pair();
      const before = (await w.s.get('config/limits'))[key];
      const good = await w.ask(a, b);
      for (const v of [null, String(before), true]) {
        await w.config({ [`limits/${key}`]: v });
        await w.refuses(a, { [`${key} = ${v}`]: good });
      }
      await w.config({ [`limits/${key}`]: before });
      await w.takes(a, good);
    });
  });

  describe('a friendship', () => {
    it('allowed: whoever was asked accepts; both directions appear and every request between the two goes', async () => {
      for (const crossing of [false, true]) {
        const [a, b] = await pair();
        await requested(b, a);
        if (crossing) await requested(a, b);
        await w.takes(b, C.acceptUpdate(b.uid, a.uid, TS), `accepted${crossing ? ', both had asked' : ''}`);
        expect([await friendship(a, b), await requests(a, b)]).toEqual([[true, true], [false, false]]);
        expect(await w.s.get(C.friendPath(a.uid, b.uid))).toEqual({ at: expect.any(Number) });
      }
    });

    it('denied: nobody becomes a friend without having been asked', async () => {
      const [a, b] = await pair();
      const accept = C.acceptUpdate(b.uid, a.uid, TS);
      await w.refuses(b, { 'nobody asked': accept });
      await requested(b, a);
      await w.refuses(a, { 'the one who asked accepts': accept, 'in his own name': C.acceptUpdate(a.uid, b.uid, TS) });
      for (const other of [cyd, await w.admin()]) await w.refuses(other, { [`accepted by ${other.n}`]: accept, [`${other.n} in his own name`]: C.acceptUpdate(other.uid, a.uid, TS) });
      for (const [what, who] of lesser(b)) await w.refuses(who, { [what]: accept });
      // A request from somebody else is no consent.
      await requested(b, cyd);
      await requested(ben, a);
      await w.refuses(b, { 'two at once, one of them never asked': { ...accept, ...C.acceptUpdate(b.uid, ben.uid, TS) } });
      await w.takes(b, accept);
    });

    it('denied: one direction alone, a request that stays, bent rows, twice', async () => {
      const [a, b] = await pair();
      await requested(b, a);
      await requested(a, b);
      const good = C.acceptUpdate(b.uid, a.uid, TS);
      const [ab, ba] = [C.friendPath(a.uid, b.uid), C.friendPath(b.uid, a.uid)];
      const stamp = C.ratePath(b.uid, 'fr');
      await w.refusesThenTakes(b, good, {
        ...bentRows(good, b.uid),
        'only his own list': without(good, ab),
        "only the other one's list": without(good, ba),
        'the request stays': without(good, C.requestPath(b.uid, a.uid)),
        'the crossing request stays': without(good, C.requestPath(a.uid, b.uid)),
        'both requests stay': without(good, C.requestPath(b.uid, a.uid), C.requestPath(a.uid, b.uid)),
        'with a new request of his own': { ...good, [C.requestPath(a.uid, b.uid)]: { at: TS, n: b.n }, [stamp]: (await w.ask(b, a))[stamp] },
      });
      await w.refuses(b, { 'the same again': good, 'a new date': { [`${ba}/at`]: TS } });
      // Not even with a request, which friends can't send each other.
      await requested(b, a);
      await w.refuses(b, { 'between friends': good });
    });

    it('one request gives consent once: after the end nobody renews it without asking again', async () => {
      const [a, b] = await pair();
      await w.takes(a, await w.ask(a, b));
      await w.takes(b, C.acceptUpdate(b.uid, a.uid, TS));
      await w.takes(a, C.removeUpdate(a.uid, b.uid));
      await w.refuses(b, { 'the old consent': C.acceptUpdate(b.uid, a.uid, TS) });
      await w.refuses(a, { 'from the other side': C.acceptUpdate(a.uid, b.uid, TS) });
      await w.takes(b, await w.ask(b, a), 'asked again');
      await w.takes(a, C.acceptUpdate(a.uid, b.uid, TS), 'and accepted');
    });

    it('ended by either of the two, in both directions at once, and by nobody else', async () => {
      const [a, b] = await pair();
      for (const who of [a, b]) {
        await w.befriend(a, b);
        const good = C.removeUpdate(who.uid, who === a ? b.uid : a.uid);
        const [mine, theirs] = Object.keys(good);
        for (const other of [cyd, await w.mod(), await w.admin()]) await w.refuses(other, { [`by ${other.n}`]: good });
        await w.refuses({ uid: who.uid, db: w.s.anon() }, { 'by a stranger': good });
        await w.refusesThenTakes(who, good, { 'his own list alone': without(good, theirs), "the other one's list alone": without(good, mine), 'one gone, one new': { [mine]: null, [theirs]: { at: TS } } });
        await w.takes(who, good, 'with nothing there');
      }
      // Half a friendship, which only damage can leave, goes the same way.
      await w.s.put(C.friendPath(a.uid, b.uid), { at: 1 });
      await w.takes(w.unverified(b), C.removeUpdate(b.uid, a.uid), 'half of one, by an unverified account');
    });

    it('with an id that is none there is no friendship', async () => {
      const a = await w.player('pat');
      for (const id of ['no-uid', a.uid]) {
        await w.s.put(`freq/${a.uid}/${id}`, { at: 1, n: 'Odd_one' });
        await w.refuses(a, { [`with ${id}`]: { [`friends/${a.uid}/${id}`]: { at: TS }, [`friends/${id}/${a.uid}`]: { at: TS }, [`freq/${a.uid}/${id}`]: null } });
      }
    });
  });

  describe('a block', () => {
    it('allowed: guests and accounts, anyone but themselves; again and again; lifted without a stamp', async () => {
      for (const who of [w.guest(), w.unverified(await w.player('pat')), ann]) {
        for (const what of ['new', 'again']) await w.takes(who, await w.block(who, ben.uid), what);
        expect(await w.s.get(C.blocksPath(who.uid))).toEqual({ [ben.uid]: { at: expect.any(Number) } });
        await w.takes(who, C.unblockUpdate(who.uid, ben.uid));
        await w.takes(who, C.unblockUpdate(who.uid, ben.uid), 'with nothing there');
        expect(await w.s.get(C.blocksPath(who.uid))).toBeNull();
      }
    });

    it('ends the friendship and both requests in the same update', async () => {
      const [a, b] = await pair();
      await w.befriend(a, b);
      await requested(a, b);
      await requested(b, a);
      await w.takes(a, await w.block(a, b.uid));
      expect([await friendship(a, b), await requests(a, b)]).toEqual([[false, false], [false, false]]);
      await w.refuses(b, { 'a request': await w.ask(b, a) });
      await w.refuses(a, { 'a request to the blocked player': await w.ask(a, b) });
      await w.takes(a, C.unblockUpdate(a.uid, b.uid));
      expect(await friendship(a, b)).toEqual([false, false]);
      await w.takes(b, await w.ask(b, a), 'after the block');
      // SOCIAL.md §4.7: a client that leaves the rest out only keeps its own friend.
      await w.befriend(a, b);
      const alone = await w.block(a, b.uid);
      await w.takes(a, { [C.blockPath(a.uid, b.uid)]: alone[C.blockPath(a.uid, b.uid)], [C.ratePath(a.uid, 'blk')]: alone[C.ratePath(a.uid, 'blk')] });
      expect(await friendship(a, b)).toEqual([true, true]);
    });

    it('denied: bent, without its stamp, for oneself, for an id that is none, in somebody else\'s list', async () => {
      const a = await w.player('pat');
      const good = await w.block(a, ben.uid);
      const [row, stamp] = [C.blockPath(a.uid, ben.uid), C.ratePath(a.uid, 'blk')];
      const { x: _x, ...noTarget } = good[stamp];
      const of = (u: string, b: string): Update => ({ [`blocks/${u}/${b}`]: good[row], [stamp]: { ...good[stamp], x: b } });
      await w.refusesThenTakes(a, good, {
        ...bentRows(good, a.uid, { rows: [row] }),
        'no stamp': without(good, stamp),
        'a stamp for somebody else': changed(good, stamp, { x: cyd.uid }),
        'a stamp for nobody': { ...good, [stamp]: noTarget },
        'two players with one stamp': { ...good, [C.blockPath(a.uid, cyd.uid)]: good[row] },
        himself: of(a.uid, a.uid),
        'an id with a dash': of(a.uid, 'no-uid'),
        'an id that is too long': of(a.uid, 'x'.repeat(129)),
        "in ben's list": of(ben.uid, cyd.uid),
      });
      await w.refuses(a, { 'a new time without a stamp': { [`${row}/at`]: TS } });
      for (const who of [ben, await w.admin()]) await w.refuses(who, { [`lifted by ${who.n}`]: { [row]: null } });
      await w.refuses({ uid: a.uid, db: w.s.anon() }, { 'lifted by a stranger': { [row]: null } });
    });

    it.each(['blkMs', 'blkDay'])('a missing or damaged limits/%s closes new ones; lifting one still works', async (key) => {
      const a = await w.player('pat');
      const before = (await w.s.get('config/limits'))[key];
      await w.takes(a, await w.block(a, ben.uid));
      const good = await w.block(a, cyd.uid);
      for (const v of [null, String(before), true]) {
        await w.config({ [`limits/${key}`]: v });
        await w.refuses(a, { [`${key} = ${v}`]: good });
      }
      await w.takes(a, C.unblockUpdate(a.uid, ben.uid));
      await w.config({ [`limits/${key}`]: before });
      await w.takes(a, good);
    });
  });

  it('preferences: two switches, the owner\'s alone, for guests too; never a bare value', async () => {
    for (const who of [w.guest(), ann]) {
      const path = C.prefsPath(who.uid);
      for (const [v, only] of [[true, false], [false, true], [true, true]]) {
        await w.takes(who, C.prefsUpdate(who.uid, v, only));
        expect(await w.s.get(path)).toEqual({ frOff: v, onlyFriends: only });
      }
      await w.refusesThenTakes(who, C.prefsUpdate(who.uid, false, false), {
        ...bentRows(C.prefsUpdate(who.uid, true, false), who.uid),
        'a word': { [path]: { frOff: 'yes', onlyFriends: false } },
        'a number': { [path]: { frOff: true, onlyFriends: 1 } },
        'one switch alone': { [path]: { frOff: true } },
        'a field beside it': { [`${path}/zz`]: 1 },
        'the switch as a word': { [`${path}/frOff`]: 'yes' },
        'the other switch as a word': { [`${path}/onlyFriends`]: 'yes' },
      });
      for (const [what, other] of [['another player', ben], ['an admin', await w.admin()], ['a stranger', { uid: who.uid, db: w.s.anon() }]] as Array<[string, Who]>) {
        await w.refuses(other, { [`${what} writes it`]: { [path]: { frOff: true } }, [`${what} deletes it`]: { [path]: null } });
      }
      await w.takes(who, { [path]: null }, 'deleted');
    }
  });
});
