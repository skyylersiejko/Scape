// Who reads what of chat, friends, moderation and premium, and by which query. A read rule
// bounds how much one read downloads: without it every player could load every list
// whole, and the free plan's month of downloads is small. SOCIAL.md §4, §6.3.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as C from '../../src/net/social-contract';
import { DB_EMU, RINGS, TS, sleep, type Player } from './helpers';
import { openSocial, outcome, pathIn, pushId, type Outcome, type Update, type Who, type World } from './social-world';

type Ref = ReturnType<Who['db']['ref']>;
type Query = ReturnType<Ref['orderByChild']>;
/** How a list is asked for. */
type Ask = (list: Ref) => Query;

describe.skipIf(!DB_EMU)('reads', () => {
  let w: World;
  let ann: Player;
  let ben: Player;
  let cyd: Player;
  let mod: Player;
  let admin: Player;
  let gus: Who;
  let nobody: Who; // not signed in
  let mid: string;
  let threadOf: string;
  beforeAll(async () => {
    w = await openSocial('reads');
    [ann, ben, cyd, mod, admin] = [await w.player('ann'), await w.player('ben'), await w.player('cyd'), await w.mod(), await w.admin()];
    [gus, nobody] = [w.guest('gus'), { uid: 'nobody', db: w.s.anon() }];
    await w.befriend(ann, ben);
    for (let i = 1; i <= RINGS.lobby + 2; i++) await w.takes(i % 2 ? ann : ben, await w.post(i % 2 ? ann : ben, `post ${i}`));
    for (let i = 1; i <= RINGS.dm + 1; i++) await w.takes(i % 2 ? ann : ben, await w.dm(i % 2 ? ann : ben, i % 2 ? ben : ann, `message ${i}`));
    threadOf = C.dmPath(ann.uid, ben.uid);
    mid = await w.match(gus, ann);
    await w.takes(gus, await w.say(gus, mid, C.emoteText('gg')));
    for (const who of [ann, ben, gus]) {
      await w.takes(who, await w.block(who, cyd.uid));
      await w.takes(who, C.prefsUpdate(who.uid, true, false));
    }
    for (const from of [await w.player('eve'), await w.player('fay'), await w.player('guy')]) await w.takes(from, await w.ask(from, cyd));
    for (let i = 0; i < 3; i++) await w.takes(ann, await w.report(ann, ben.uid, { k: 'name', q: ben.n }));
    for (const who of [ann, ben, gus]) {
      await w.takes(admin, C.muteUpdate({ by: admin.uid, uid: who.uid, mu: Date.now() + 600_000, why: 'spam', log: pushId() }, TS));
      await w.takes(admin, C.rbanUpdate({ by: admin.uid, uid: who.uid, until: Date.now() + 600_000, why: 'alts', log: pushId() }, TS));
    }
    await w.takes(admin, C.unmuteUpdate({ by: admin.uid, uid: ben.uid, why: 'appealed', log: pushId() }, TS));
    await w.takes(admin, C.unrbanUpdate({ by: admin.uid, uid: ben.uid, why: 'appealed', log: pushId() }, TS));
    for (const who of [ann, ben, gus]) await w.takes(admin, C.premiumUpdate({ by: admin.uid, uid: who.uid, until: Date.now() + 600_000, why: 'tester', log: pushId() }, TS));
    await w.takes(admin, C.endPremiumUpdate({ by: admin.uid, uid: ben.uid, why: 'test over', log: pushId() }, TS));
  });
  afterAll(() => w?.close());

  /** The children that a read returns, in their order, or that it was refused. */
  const rows = async (who: Who, path: string, ask: Ask = (r) => r): Promise<any[] | 'denied'> => {
    const found: any[] = [];
    const got = await outcome(ask(who.db.ref(path || '/')).get().then((snap) => void snap.forEach((child) => void found.push(child.val()))));
    return got === 'ok' ? found : 'denied';
  };
  const reads = async (who: Who, path: string, ask?: Ask): Promise<Outcome> => ((await rows(who, path, ask)) === 'denied' ? 'denied' : 'ok');
  const everybody = () => ({ nobody, gus, ann, ben, cyd, mod, admin });
  const readersOf = async (path: string, ask?: Ask): Promise<string[]> => {
    const out: string[] = [];
    for (const [name, who] of Object.entries(everybody())) if ((await reads(who, path, ask)) === 'ok') out.push(name);
    return out;
  };

  describe('lists', () => {
    /** Every list that is only read by query: the field it is ordered by, the most one query gives, who may ask. */
    const LISTS: Record<string, { path: () => string; by: string; cap: number; readers: string[]; notBy: string }> = {
      'the lobby': { path: C.lobbyMessagesPath, by: 's', cap: C.LOBBY_WINDOW_MAX, readers: ['gus', 'ann', 'ben', 'cyd', 'mod', 'admin'], notBy: 'at' },
      'a DM thread': { path: () => C.dmMessagesPath(ann.uid, ben.uid), by: 's', cap: C.DM_WINDOW_MAX, readers: ['ann', 'ben'], notBy: 'at' },
      'friend requests': { path: () => C.requestsPath(cyd.uid), by: 'at', cap: C.FREQ_QUERY_MAX, readers: ['cyd'], notBy: 'n' },
      reports: { path: () => C.REPORTS_ROOT, by: 'at', cap: C.REPORTS_QUERY_MAX, readers: ['mod', 'admin'], notBy: 'tgt' },
      'the moderation log': { path: () => C.MODLOG_ROOT, by: 'at', cap: C.MODLOG_QUERY_MAX, readers: ['mod', 'admin'], notBy: 'act' },
    };

    describe.each(Object.keys(LISTS))('%s', (name) => {
      const { path, by, cap, readers, notBy } = LISTS[name];
      const last = (n: number): Ask => (r) => r.orderByChild(by).limitToLast(n);
      const reader = () => everybody()[readers[0] as 'ann'];

      it('allowed: the newest rows, up to the cap, and the page before them', async () => {
        const all = Object.values((await w.s.get(path())) as Record<string, any>).sort((x, y) => x[by] - y[by]);
        expect(all.length).toBeGreaterThan(2);
        expect(await rows(reader(), path(), last(2))).toEqual(all.slice(-2));
        expect(await rows(reader(), path(), last(cap))).toEqual(all.slice(-cap));
        const before = all[all.length - 2][by] - 1;
        expect(await rows(reader(), path(), (r) => r.orderByChild(by).endAt(before).limitToLast(cap))).toEqual(all.filter((x) => x[by] <= before));
      });

      it('the server has an index for it, so that a query does not load the list first', async () => {
        const query = (child: string) => fetch(`http://${DB_EMU}/${path()}.json?ns=${w.s.ns}&orderBy="${child}"&limitToLast=1`, { headers: { Authorization: 'Bearer owner' } });
        expect((await query(by)).status).toBe(200);
        expect((await query(notBy)).status).toBe(400); // "Index not defined"
      });

      it('denied: more at once, in another order, from the other end, or the whole list', async () => {
        const asks: Record<string, Ask> = {
          'one over the cap': last(cap + 1), 'a thousand': last(1_000), 'the oldest': (r) => r.orderByChild(by).limitToFirst(1), 'without a limit': (r) => r.orderByChild(by),
          'a range without a limit': (r) => r.orderByChild(by).startAt(0).endAt(1), 'one value without a limit': (r) => r.orderByChild(by).equalTo(1),
          'by another field': (r) => r.orderByChild(notBy).limitToLast(1), 'by a part of the field': (r) => r.orderByChild(`${by}/x`).limitToLast(1),
          'by key': (r) => r.orderByKey().limitToLast(1), 'by value': (r) => r.orderByValue().limitToLast(1), 'by priority': (r) => r.orderByPriority().limitToLast(1), 'a limit without an order': (r) => r.limitToLast(1), plain: (r) => r,
        };
        for (const [what, ask] of Object.entries(asks)) expect([what, await readersOf(path(), ask)]).toEqual([what, []]);
      });

      it('only for those it is meant for', async () => {
        expect(await readersOf(path(), last(1))).toEqual(readers);
      });
    });

    it('mutes and ranked bans: staff read them whole, or those that still run, by their index', async () => {
      for (const [root, end] of [[C.MUTES_ROOT, 'mu'], [C.RANKED_BANS_ROOT, 'until']]) {
        expect(await readersOf(root)).toEqual(['mod', 'admin']);
        const running: Ask = (r) => r.orderByChild(end).startAt(Date.now());
        expect(await readersOf(root, running)).toEqual(['mod', 'admin']);
        expect(await rows(mod, root)).toHaveLength(3);
        const now = await rows(mod, root, running);
        expect([now.length, (now as any[]).every((x) => x[end] > Date.now())]).toEqual([2, true]);
        const res = await fetch(`http://${DB_EMU}/${root}.json?ns=${w.s.ns}&orderBy="${end}"&startAt=1`, { headers: { Authorization: 'Bearer owner' } });
        expect(res.status).toBe(200);
      }
    });

    it('premium: admins read it whole, or the memberships that still run, by their index; mods do not', async () => {
      const running: Ask = (r) => r.orderByChild('until').startAt(Date.now());
      expect(await readersOf(C.PREMIUM_ROOT)).toEqual(['admin']);
      expect(await readersOf(C.PREMIUM_ROOT, running)).toEqual(['admin']);
      expect(await rows(admin, C.PREMIUM_ROOT)).toHaveLength(3);
      const now = await rows(admin, C.PREMIUM_ROOT, running);
      expect([now.length, (now as any[]).every((x) => x.until > Date.now())]).toEqual([2, true]);
      const res = await fetch(`http://${DB_EMU}/${C.PREMIUM_ROOT}.json?ns=${w.s.ns}&orderBy="until"&startAt=1`, { headers: { Authorization: 'Bearer owner' } });
      expect(res.status).toBe(200);
    });
  });

  it('single nodes: each is read by those the contract names, and by nobody else', async () => {
    const staff = ['mod', 'admin'];
    const signedIn = ['gus', 'ann', 'ben', 'cyd', ...staff];
    const request = C.requestPath(cyd.uid, (await w.s.get(C.requestsPath(cyd.uid)).then(Object.keys))[0]);
    await w.s.put(C.requestPath(cyd.uid, ann.uid), { at: 1, n: ann.n });
    const NODES: Array<[string, string[]]> = [
      [C.lobbyHeadPath(), signedIn],
      [C.mchatPath(mid), ['gus', 'ann']], [C.mchatHeadPath(mid), ['gus', 'ann']], [C.mchatMessagesPath(mid), ['gus', 'ann']], [C.mchatMessagePath(mid, 1, RINGS), ['gus', 'ann']],
      [C.dmHeadPath(ann.uid, ben.uid), ['ann', 'ben']],
      [C.friendsPath(ann.uid), ['ann']], [C.friendPath(ann.uid, ben.uid), ['ann']], [C.friendsPath(gus.uid), ['gus']],
      [request, ['cyd']], [C.requestPath(cyd.uid, ann.uid), ['ann', 'cyd']],
      [C.blocksPath(ann.uid), ['ann']], [C.blocksPath(gus.uid), ['gus']], [C.blockPath(ann.uid, cyd.uid), ['ann']], // a blocked player isn't told
      [C.prefsPath(ann.uid), ['ann']], [C.prefsPath(gus.uid), ['gus']],
      [C.ratesPath(ann.uid), ['ann']], [C.ratesPath(gus.uid), ['gus']], [C.ratePath(ann.uid, 'chat'), ['ann']],
      [C.mutePath(ann.uid), ['ann', ...staff]], [C.mutePath(gus.uid), ['gus', ...staff]],
      [C.rankedBanPath(ann.uid), ['ann', ...staff]], [C.rankedBanPath(gus.uid), ['gus', ...staff]],
      [C.premiumPath(ann.uid), ['ann', 'admin']], [C.premiumPath(gus.uid), ['gus', 'admin']],
      [C.adminPath(admin.uid), ['admin']], [C.adminPath(ann.uid), ['ann']], [C.modPath(mod.uid), staff], [C.modPath(ann.uid), ['ann', 'admin']], [C.MODS_ROOT, ['admin']],
    ];
    for (const [path, readers] of NODES) expect([path, await readersOf(path)]).toEqual([path, readers]);
    await w.s.put(C.requestPath(cyd.uid, ann.uid), null);
  });

  it('nobody, staff included, reads a list whole, a row of it by itself, or a level above', async () => {
    const [report, entry] = [Object.keys(await w.s.get(C.REPORTS_ROOT))[0], Object.keys(await w.s.get(C.MODLOG_ROOT))[0]];
    await w.takes(mod, C.reportDoneUpdate(report, mod.uid, 'acted', TS));
    const paths = [
      '', 'rate', 'chat', C.LOBBY_CHAT_ROOT, C.lobbyMessagesPath(), C.lobbyMessagePath(9, RINGS), `${C.lobbyMessagePath(9, RINGS)}/t`,
      'mchat', 'dm', threadOf.split('/').slice(0, 2).join('/'), threadOf, C.dmMessagesPath(ann.uid, ben.uid), C.dmMessagePath(ann.uid, ben.uid, 5, RINGS), `${C.dmMessagePath(ann.uid, ben.uid, 5, RINGS)}/t`,
      'friends', 'freq', C.requestsPath(cyd.uid), 'blocks', 'prefs',
      'mod', C.REPORTS_ROOT, C.reportPath(report), C.reportDonePath(report), C.MODLOG_ROOT, C.modLogPath(entry), C.ADMINS_ROOT,
    ];
    for (const path of paths) {
      expect([path, await w.s.get(path)]).not.toEqual([path, null]);
      expect([path, await readersOf(path)]).toEqual([path, []]);
    }
  });

  it('a thread stays readable for the two when the friendship ends', async () => {
    await w.takes(ben, C.removeUpdate(ben.uid, ann.uid));
    expect(await readersOf(C.dmMessagesPath(ann.uid, ben.uid), (r) => r.orderByChild('s').limitToLast(5))).toEqual(['ann', 'ben']);
    await w.befriend(ann, ben);
  });

  // ---------------------------------------------------------------------------

  describe('flags/chatRead', () => {
    const last: Ask = (r) => r.orderByChild('s').limitToLast(20);
    const all = ['gus', 'ann', 'ben', 'cyd', 'mod', 'admin'];
    const accounts = all.slice(1);

    it('all, accounts, none: who reads the lobby; anything else is none', async () => {
      const values: Array<[unknown, string[]]> = [['all', all], ['accounts', accounts], ['none', []], [null, []], ['ALL', []], ['guests', []], ['', []], [true, []], [1, []], [{ all: true }, []]];
      for (const [value, readers] of values) {
        await w.config({ 'flags/chatRead': value });
        expect([value, await readersOf(C.lobbyMessagesPath(), last)]).toEqual([value, readers]);
        expect([value, await readersOf(C.lobbyHeadPath())]).toEqual([value, all]); // the head stays: the client's clock and counts
      }
      // An account counts from the start, verified or not.
      await w.config({ 'flags/chatRead': 'accounts' });
      expect(await reads(w.unverified(cyd), C.lobbyMessagesPath(), last)).toBe('ok');
      await w.config({ 'flags/chatRead': 'all' });
    });

    /** A listener on a connection of its own: what it was told, message by message. */
    const listen = async (who: Who, path: string, ask: Ask) => {
      const heard: string[] = [];
      const query = ask(who.db.ref(path));
      await new Promise<void>((ready, failed) => {
        query.on('value', (snap) => {
          const texts: string[] = [];
          snap.forEach((child) => void texts.push(child.val().t ?? child.val().why));
          heard.push(texts.at(-1) ?? '');
          ready();
        }, failed);
      });
      return heard;
    };
    const until = async (done: () => boolean) => {
      for (let i = 0; i < 100 && !done(); i++) await sleep(20);
      await sleep(60); // whoever else was told has heard it by now
    };
    const say = async (t: string) => {
      const s = (await w.s.get(C.lobbyHeadPath())).s + 1;
      await w.s.patch({ [`${C.lobbyHeadPath()}/s`]: s, [C.lobbyMessagePath(s, RINGS)]: { s, by: ann.uid, n: ann.n, t, at: Date.now() } });
    };

    it('changing it cuts the listeners that are already running, at once', async () => {
      const guest = await listen(w.guest('lee'), C.lobbyMessagesPath(), last);
      const account = await listen({ uid: cyd.uid, db: w.s.asAccount(cyd.uid) }, C.lobbyMessagesPath(), last);
      const staff = await listen({ uid: mod.uid, db: w.s.asAccount(mod.uid) }, C.lobbyMessagesPath(), last);
      // The head stays readable, so whoever hears of it has heard of every message before it.
      let head = 0;
      w.s.asGuest('mia').ref(C.lobbyHeadPath()).on('value', (snap) => void (head = snap.val().s));
      await say('one');
      await until(() => [guest, account, staff].every((x) => x.at(-1) === 'one'));
      expect([guest.at(-1), account.at(-1), staff.at(-1)]).toEqual(['one', 'one', 'one']);
      await w.config({ 'flags/chatRead': 'accounts' });
      await say('two');
      await until(() => account.at(-1) === 'two' && staff.at(-1) === 'two');
      expect([guest.at(-1), account.at(-1), staff.at(-1)]).toEqual(['one', 'two', 'two']);
      await w.config({ 'flags/chatRead': 'none' });
      await say('three');
      const s = (await w.s.get(C.lobbyHeadPath())).s;
      await until(() => head === s);
      expect([head, guest.at(-1), account.at(-1), staff.at(-1)]).toEqual([s, 'one', 'two', 'two']);
      await w.config({ 'flags/chatRead': 'all' });
    });

    it('whoever stops being staff stops hearing of reports', async () => {
      const [temp, stays] = [await w.mod('temp'), await w.mod('stays')];
      const newest: Ask = (r) => r.orderByChild('at').limitToLast(5);
      const [gone, still] = [await listen(temp, C.REPORTS_ROOT, newest), await listen(stays, C.REPORTS_ROOT, newest)];
      await w.s.put(C.modPath(temp.uid), null);
      const update: Update = await w.report(cyd, ben.uid, { k: 'name', q: ben.n, why: 'other' });
      const before = gone.length;
      await w.takes(cyd, update);
      await until(() => still.at(-1) === 'other');
      expect([still.at(-1), gone.length]).toEqual(['other', before]);
      expect(await w.s.get(pathIn(update, `${C.REPORTS_ROOT}/`))).not.toBeNull();
    });
  });
});
