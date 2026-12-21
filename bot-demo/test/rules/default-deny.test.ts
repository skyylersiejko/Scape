// Whatever no rule allows is denied (CONTRACT.md §1 and §4.10, SOCIAL.md §4):
// unknown and legacy names, whole containers, unknown children of a match, lists
// without their bounded query, and every part of the social features for strangers, for other
// players and for tokens that don't qualify. What an allowed write must look like
// is in the suite of its area.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DISPUTES_QUERY_MAX,
  HISTORY_QUERY_MAX,
  LB_QUERY_MAX,
  LOBBY_QUERY_MAX,
  PRESENCE_GAP_MS,
  QUEUE_QUERY_MAX,
  RANKED_QUEUE_QUERY_MAX,
  TOP_LEVEL_NAMES,
  achievementPath,
  achievementsPath,
  claimUsernameUpdate,
  pastPath,
  pastRowPath,
  emailKey,
  inboxClaimUpdate,
  initRatingUpdate,
  utcDay,
} from '../../src/net/contract';
import {
  DM_LIST_QUERY_MAX,
  DM_WINDOW_MAX,
  FREQ_QUERY_MAX,
  LOBBY_WINDOW_MAX,
  MODLOG_QUERY_MAX,
  REPORTS_QUERY_MAX,
  acceptUpdate,
  blockUpdate,
  deleteUpdate,
  dmFirstUpdate,
  dmListRowPath,
  dmPair,
  dmUpdate,
  emoteText,
  lobbyPostUpdate,
  mchatUpdate,
  prefsUpdate,
  rateStamp,
  reportUpdate,
  requestUpdate,
} from '../../src/net/social-contract';
import { DB_EMU, RINGS, TS, V, addressOf, assertFails, assertSucceeds, cast, newMid, openSuite, seedMatch, uid, upd, type Db, type Suite } from './helpers';

/** 'accepted' or 'denied'; any other error is the test's own. */
const says = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return 'accepted';
  } catch (e) {
    if (/permission.denied/i.test(String(e))) return 'denied';
    throw e;
  }
};
const START = 1200;
const ratingRow = { r: START, g: 0, w: 0, l: 0, st: 0, bs: 0, best: START, dd: 0, dn: 0, at: 1 };

describe.skipIf(!DB_EMU)('denied by default', () => {
  let s: Suite;
  beforeAll(async () => {
    s = await openSuite('default');
    await s.seedConfig();
  });
  afterAll(() => s?.close());

  /** The same player with every kind of token, and nobody at all. */
  const everyone = (u: string): Array<[string, Db]> => [
    ['a stranger', s.anon()],
    ['a guest', s.asGuest(u)],
    ['an unverified account', s.asAccount(u, { verified: false })],
    ['a verified account', s.asAccount(u)],
  ];

  it('denied: reads and writes of legacy and unknown top-level paths, whoever asks', async () => {
    const { a } = cast();
    const paths = [`users/${a}`, `pairs/${a}/x`, 'gameRooms/x', 'matchmakingQueue/x', 'globalChat/x', 'anything'];
    for (const [who, db] of everyone(a)) {
      for (const p of paths) {
        expect([who, p, await says(db.ref(p).set(true)), await says(db.ref(p).once('value'))]).toEqual([who, p, 'denied', 'denied']);
      }
      await assertFails(db.ref().once('value'));
      await assertFails(db.ref().update({ x: 1 }));
    }
  });

  it('denied: writing a container, at the top or above its rows, and reading all of it', async () => {
    const { uid: a, k } = await s.seedPlayer(uid('alice'));
    const { lo, hi } = dmPair(a, uid('bob'));
    const m = newMid();
    const inner = [
      ...['mm/q', 'mm/r', 'rk/pend', 'rk/pp', `rk/pp/${a}`, 'rk/pair', 'rk/dz', 'rk/pz', `history/${a}`, 'lb/S1', `rate/${a}`, 'chat/g', 'chat/g/m', `mchat/${m}`, `mchat/${m}/m`],
      ...[`dm/${lo}`, `dm/${lo}/${hi}`, `dm/${lo}/${hi}/m`, `friends/${a}`, `freq/${a}`, `blocks/${a}`, 'mod/s', 'mod/rb', 'mod/reports', 'mod/log', 'mod/disputes', 'config/flags', 'config/limits'],
    ];
    const ownToRead = [`rate/${a}`, `friends/${a}`, `blocks/${a}`];
    await assertSucceeds(s.asAccount(a).ref(`usernames/${k}`).once('value')); // the player itself is in order
    for (const [who, db] of everyone(a)) {
      for (const p of [...TOP_LEVEL_NAMES, ...inner]) {
        expect([who, p, await says(db.ref(p).set({ x: { x: { at: TS } } })), await says(db.ref(p).remove())]).toEqual([who, p, 'denied', 'denied']);
        const open = p.startsWith('config') || (who !== 'a stranger' && ownToRead.includes(p));
        expect([who, p, await says(db.ref(p).once('value'))]).toEqual([who, p, open ? 'accepted' : 'denied']);
      }
    }
  });

  it('denied: whole rows written one level too high (presence, mm, active, matches)', async () => {
    const { a, b } = cast();
    const db = s.as(a);
    await assertFails(db.ref('presence').set({ [a]: { on: true, at: TS, n: 'Guest-1' } }));
    await assertFails(db.ref('mm').set({ q: { [a]: { at: TS, v: V } } }));
    await assertFails(db.ref('mm/q').set({ [a]: { at: TS, v: V } }));
    await assertFails(db.ref('active').set({ [a]: newMid() }));
    const m = newMid();
    await assertFails(db.ref('matches').set({ [m]: { meta: { a, b, mode: 'casual', v: V, at: TS } } }));
    await assertFails(db.ref(`matches/${m}`).set({ meta: { a, b, mode: 'casual', v: V, at: TS } }));
  });

  it('denied: unknown children of a match and of its containers, even for its players', async () => {
    const { a, b } = cast();
    const m = newMid();
    await seedMatch(s, m, { a, b, stage: 'started' });
    const db = s.as(a);
    await assertSucceeds(db.ref(`matches/${m}`).once('value'));
    for (const p of [
      `matches/${m}/chat/x`,
      `matches/${m}/state`,
      `matches/${m}/result/applied`,
      `matches/${m}/result/sp/${a}`,
      `matches/${m}/setup/seed`,
      `matches/${m}/presence`,
      `matches/${m}/actions`,
      `matches/${m}/result`,
      `matches/${m}/setup`,
    ]) {
      await assertFails(db.ref(p).set({ x: 1 }));
    }
    await assertFails(db.ref(`matches/${m}`).remove());
  });

  // Each area's own update, as the contracts build it. Refused: a stranger,
  // another player, and the same player with every token that doesn't qualify.
  // Accepted: the same update with the least token that does, so a refusal is
  // never about a mistake in the update.
  type Needs = 'guest' | 'account' | 'poster';
  type Act = [needs: Needs, build: () => Promise<[by: string, update: Record<string, unknown>]>];
  const day = () => utcDay(Date.now());
  const rated = (by: string) => ({ by, rates: null, day: day() });
  const player = (name: string) => s.seedPlayer(uid(name));
  const acts: Record<string, Act> = {
    'usernames, profiles': ['account', async () => {
      const me = uid('newbie');
      return [me, claimUsernameUpdate(me, me, TS)];
    }],
    em: ['poster', async () => {
      const me = uid('newbie');
      return [me, inboxClaimUpdate(me, addressOf(me))];
    }],
    ratings: ['poster', async () => {
      const me = await player('alice');
      return [me.uid, initRatingUpdate(me.uid, START, TS)];
    }],
    'mm/r': ['poster', async () => {
      const me = await player('alice');
      await s.put(`ratings/${me.uid}`, ratingRow);
      return [me.uid, { [`mm/r/${me.uid}`]: { at: TS, v: V, r: START } }];
    }],
    ach: ['account', async () => {
      const me = uid('newbie');
      return [me, { [achievementPath(me, 'willow')]: TS }];
    }],
    rate: ['guest', async () => {
      const me = uid('guy');
      return [me, { [`rate/${me}/mchat`]: rateStamp(null, day(), TS) }];
    }],
    blocks: ['guest', async () => {
      const me = uid('guy');
      return [me, blockUpdate({ ...rated(me), uid: uid('rude') }, TS)];
    }],
    prefs: ['guest', async () => {
      const me = uid('guy');
      return [me, prefsUpdate(me, true, false)];
    }],
    freq: ['poster', async () => {
      const [me, you] = [await player('alice'), await player('bob')];
      return [me.uid, requestUpdate({ ...rated(me.uid), to: you.uid, n: me.n }, TS)];
    }],
    friends: ['poster', async () => {
      const [me, you] = [await player('alice'), await player('bob')];
      await s.put(`freq/${me.uid}/${you.uid}`, { at: 1, n: you.n });
      return [me.uid, acceptUpdate(me.uid, you.uid, TS)];
    }],
    'chat/g': ['poster', async () => {
      const me = await player('alice');
      return [me.uid, lobbyPostUpdate({ ...rated(me.uid), n: me.n, t: 'hello', head: await s.get('chat/g/h') }, TS, RINGS)];
    }],
    dm: ['poster', async () => {
      const [me, you] = [await player('alice'), await player('bob')];
      await s.patch({ [`friends/${me.uid}/${you.uid}`]: { at: 1 }, [`friends/${you.uid}/${me.uid}`]: { at: 1 } });
      return [me.uid, dmUpdate({ ...rated(me.uid), to: you.uid, t: 'hello', head: null }, TS, RINGS)];
    }],
    'dm and dml, between players who are no friends': ['poster', async () => {
      const [me, you] = [await player('alice'), await player('bob')];
      return [me.uid, dmFirstUpdate({ ...rated(me.uid), to: you.uid, t: 'hello', head: null, n: me.n, toName: you.n }, TS, RINGS)];
    }],
    mchat: ['guest', async () => {
      const { a, b } = cast();
      const mid = newMid();
      await seedMatch(s, mid, { a, b, stage: 'started' });
      return [a, mchatUpdate({ ...rated(a), mid, t: emoteText('gg'), head: null }, TS, RINGS)];
    }],
    past: ['guest', async () => {
      const { a, b } = cast();
      const mid = newMid();
      await seedMatch(s, mid, { a, b, stage: 'started' });
      await s.put(`matches/${mid}/result/claim`, { w: a, why: 'concede', by: b, at: Date.now(), seq: 3 });
      return [a, { [pastRowPath(a, 1)]: { s: 1, m: mid, k: 'casual', o: b, r: 'won', t: 2, l: 30, at: TS } }];
    }],
    'mod/reports, by kind name': ['poster', async () => {
      const [me, you] = [await player('alice'), await player('bob')];
      return [me.uid, reportUpdate({ ...rated(me.uid), id: newMid(), k: 'name', tgt: you.uid, q: you.n, why: 'name' }, TS, RINGS)];
    }],
    'mod/reports, by kind player': ['guest', async () => {
      const { a, b } = cast();
      const mid = newMid();
      await seedMatch(s, mid, { a, b, stage: 'started' });
      return [a, reportUpdate({ ...rated(a), id: newMid(), k: 'player', tgt: b, mid, why: 'abuse' }, TS, RINGS)];
    }],
  };

  it.each(Object.keys(acts))('%s: closed to strangers, to other players and to tokens that do not qualify', async (area) => {
    const [needs, build] = acts[area];
    const [me, update] = await build();
    const other = await s.seedPlayer(uid('other'));
    const refused: Array<[string, Db]> = [
      ['a stranger', s.anon()],
      ['another player', other.db],
      ...(needs === 'guest' ? [] : [['a guest', s.asGuest(me)] as [string, Db]]),
      ...(needs !== 'poster' ? [] : ([['an unverified account', s.asAccount(me, { verified: false })], ['an account without an address', s.asAccount(me, { email: null })], ["an account with someone else's inbox", s.asAccount(me, { email: other.email })]] as Array<[string, Db]>)),
    ];
    for (const [who, db] of refused) expect([area, who, await says(upd(db, update))]).toEqual([area, who, 'denied']);
    const least = { guest: () => s.asGuest(me), account: () => s.asAccount(me, { verified: false }), poster: () => s.asAccount(me) }[needs]();
    expect([area, `with the token of a ${needs}`, await says(upd(least, update))]).toEqual([area, `with the token of a ${needs}`, 'accepted']);
  });

  it('presence: a player appears under a guest name or its own username, never under another one', async () => {
    const me = await player('alice');
    const you = await player('bob');
    const appear = (db: Db, who: string, n: unknown) => says(db.ref(`presence/${who}`).set({ on: true, at: TS, n }));
    /** The gap since the row's last write has passed, so a refusal is about the name. */
    const paced = () => s.put(`presence/${me.uid}/at`, Date.now() - PRESENCE_GAP_MS - 500);
    expect(await appear(me.db, me.uid, me.n)).toBe('accepted');
    await paced();
    expect(await appear(me.db, me.uid, 'Guest-1234')).toBe('accepted');
    await paced();
    for (const n of [you.n, me.n.toUpperCase(), `${me.n}x`, 'Nobody_1', '', 7, null]) expect([n, await appear(me.db, me.uid, n)]).toEqual([n, 'denied']);
    const guest = uid('guy');
    expect([await appear(s.asGuest(guest), guest, me.n), await appear(s.asGuest(guest), guest, guest)]).toEqual(['denied', 'denied']);
    // One field at a time, as a client can write it.
    expect(await says(me.db.ref(`presence/${me.uid}/n`).set(you.n))).toBe('denied');
    expect(await says(me.db.ref(`presence/${me.uid}`).update({ n: you.n, at: TS }))).toBe('denied');
    expect(await s.get(`presence/${me.uid}/n`)).toBe('Guest-1234');
    expect(await says(me.db.ref(`presence/${me.uid}`).update({ n: me.n, at: TS }))).toBe('accepted'); // nothing else was in the way
  });

  it('what only a pairing, an apply or a dispute writes is refused alone, even to a player of the match', async () => {
    const [me, you] = [await player('alice'), await player('bob')];
    const mid = newMid();
    await seedMatch(s, mid, { a: me.uid, b: you.uid, stage: 'started' });
    await s.put(`ratings/${me.uid}`, ratingRow);
    const rows: Record<string, unknown> = {
      [`ratings/${me.uid}`]: { ...ratingRow, r: 2000, g: 1, w: 1, st: 1, bs: 1, best: 2000, dd: day(), dn: 1, at: TS, m: mid },
      [`history/${me.uid}/${mid}`]: { o: you.uid, n: you.n, w: true, d: 16, r: START + 16, why: 'game', at: TS },
      [`lb/S1/${me.uid}`]: { r: START, n: me.n }, // true, but not placed yet
      [`wallet/${me.uid}`]: { sp: 9999, fw: day(), m: mid },
      [`rk/pend/${me.uid}`]: mid,
      [`rk/pp/${me.uid}/${you.uid}`]: { d: day(), n: 1, m: mid },
      [`rk/pair/${me.uid}/${you.uid}`]: { d: day(), n: 1, m: mid },
      [`rk/dz/${you.uid}`]: { n: 1, m: mid },
      [`rk/pz/${me.uid}/${you.uid}`]: mid,
      [`mod/disputes/${mid}_${me.uid}`]: { m: mid, u: me.uid, k: 'casual', why: 'claim', seq: 1, at: TS },
    };
    for (const [path, value] of Object.entries(rows)) {
      expect([path, await says(me.db.ref(path).set(value)), await s.get(path)]).toEqual([path, 'denied', path === `ratings/${me.uid}` ? ratingRow : null]);
    }
  });

  it('what staff do is refused to everyone else; a deletion by a mod passes', async () => {
    const [me, you] = [await player('alice'), await player('bob')];
    const mod = await s.asMod(uid('mod'));
    const slot = 'chat/g/m/k5';
    const msg = { s: 5, by: you.uid, n: you.n, t: 'hello', at: 1 };
    await s.put(slot, msg);
    await s.put('mod/reports/-Mreports000000000001', { by: you.uid, k: 'player', tgt: me.uid, why: 'spam', mid: newMid(), at: 1 });
    const log = '-Mlog000000000000001';
    const updates: Record<string, (by: string) => Record<string, unknown>> = {
      mute: (by) => ({ [`mod/s/${you.uid}`]: { mu: Date.now() + 60_000, why: 'x', at: TS, log }, [`mod/log/${log}`]: { by, act: 'mute', tgt: you.uid, mu: Date.now() + 60_000, at: TS } }),
      'ranked ban': (by) => ({ [`mod/rb/${you.uid}`]: { until: Date.now() + 60_000, why: 'x', at: TS, log }, [`mod/log/${log}`]: { by, act: 'rban', tgt: you.uid, until: Date.now() + 60_000, at: TS } }),
      premium: (by) => ({ [`premium/${you.uid}`]: { until: Date.now() + 60_000, by, why: 'x', at: TS, log }, [`mod/log/${log}`]: { by, act: 'prem', tgt: you.uid, until: Date.now() + 60_000, why: 'x', at: TS } }),
      'premium for oneself': (by) => ({ [`premium/${by}`]: { until: Date.now() + 60_000, by, why: 'x', at: TS, log }, [`mod/log/${log}`]: { by, act: 'prem', tgt: by, until: Date.now() + 60_000, why: 'x', at: TS } }),
      'log entry': (by) => ({ [`mod/log/${log}`]: { by, act: 'mute', tgt: you.uid, mu: Date.now() + 60_000, at: TS } }),
      'closing a report': (by) => ({ 'mod/reports/-Mreports000000000001/done': { by, r: 'acted', at: TS } }),
      deletion: (by) => deleteUpdate({ by, msg }, TS, RINGS),
    };
    for (const [who, db] of [...everyone(me.uid), ['the player it is about', you.db] as [string, Db]]) {
      const by = who === 'the player it is about' ? you.uid : me.uid;
      for (const [what, update] of Object.entries(updates)) expect([who, what, await says(upd(db, update(by)))]).toEqual([who, what, 'denied']);
    }
    const modUid = Object.keys(await s.get('mods'))[0];
    await assertSucceeds(upd(mod, deleteUpdate({ by: modUid, msg }, TS, RINGS)));
    expect(await s.get(slot)).toBeNull();
  });

  it('reads: a row of one player is closed to the others, and everything but /config to strangers', async () => {
    const me = await player('alice');
    const other = await player('bob');
    const mine = [`rate/${me.uid}`, `friends/${me.uid}`, `blocks/${me.uid}`, `prefs/${me.uid}`, pastPath(me.uid), dmListRowPath(me.uid, other.uid), `mod/s/${me.uid}`, `mod/rb/${me.uid}`, `premium/${me.uid}`, `rk/pend/${me.uid}`, `rk/dz/${me.uid}`, `mm/r/${me.uid}`, `active/${me.uid}`, `admins/${me.uid}`, `mods/${me.uid}`, `em/${emailKey(me.email)}`];
    const shared = [`presence/${me.uid}`, `profiles/${me.uid}`, `usernames/${me.k}`, `ratings/${me.uid}`, `wallet/${me.uid}`, achievementsPath(me.uid), `history/${me.uid}/${newMid()}`, 'chat/g/h'];
    const read = async (db: Db, p: string) => says(db.ref(p).once('value'));
    const stranger = s.anon();
    for (const p of mine) expect([p, await read(me.db, p), await read(other.db, p), await read(stranger, p)]).toEqual([p, 'accepted', 'denied', 'denied']);
    for (const p of shared) expect([p, await read(other.db, p), await read(stranger, p)]).toEqual([p, 'accepted', 'denied']);
  });

  it('lists: only by their own query, with a limit within the cap', async () => {
    const me = await player('alice');
    const you = await player('bob');
    const { lo, hi } = dmPair(me.uid, you.uid);
    const admin = await s.asAdmin(uid('admin'));
    type Limit = 'limitToFirst' | 'limitToLast';
    const lists: Array<[path: string, child: string, limit: Limit, max: number, reader: Db]> = [
      ['mm/q', 'at', 'limitToFirst', QUEUE_QUERY_MAX, me.db],
      ['mm/r', 'at', 'limitToFirst', RANKED_QUEUE_QUERY_MAX, me.db],
      [`history/${you.uid}`, 'at', 'limitToLast', HISTORY_QUERY_MAX, me.db],
      ['lb/S1', 'r', 'limitToLast', LB_QUERY_MAX, me.db],
      ['chat/g/m', 's', 'limitToLast', LOBBY_WINDOW_MAX, me.db],
      [`dm/${lo}/${hi}/m`, 's', 'limitToLast', DM_WINDOW_MAX, me.db],
      [`freq/${me.uid}`, 'at', 'limitToLast', FREQ_QUERY_MAX, me.db],
      [`dml/${me.uid}`, 'at', 'limitToLast', DM_LIST_QUERY_MAX, me.db],
      ['mod/reports', 'at', 'limitToLast', REPORTS_QUERY_MAX, admin],
      ['mod/log', 'at', 'limitToLast', MODLOG_QUERY_MAX, admin],
      ['mod/disputes', 'at', 'limitToLast', DISPUTES_QUERY_MAX, admin],
    ];
    const stranger = s.anon();
    for (const [path, child, limit, max, db] of lists) {
      const ask = (by: string, n: number, how: Limit = limit, as = db) => says(as.ref(path).orderByChild(by)[how](n).once('value'));
      const wrongEnd: Limit = limit === 'limitToFirst' ? 'limitToLast' : 'limitToFirst';
      expect([path, await ask(child, max), await ask(child, 1)]).toEqual([path, 'accepted', 'accepted']);
      expect([path, await says(db.ref(path).once('value')), await says(db.ref(path).orderByChild(child).once('value'))]).toEqual([path, 'denied', 'denied']);
      expect([path, await ask(child, max + 1), await ask('zz', 1), await ask(child, 1, wrongEnd), await ask(child, 1, limit, stranger)]).toEqual([path, 'denied', 'denied', 'denied', 'denied']);
      if (db === admin) expect([path, await ask(child, 1, limit, me.db)]).toEqual([path, 'denied']);
    }
    // The lobby's list also asks for the players who are online.
    const online = (n: number, on = true) => says(me.db.ref('presence').orderByChild('on').equalTo(on).limitToFirst(n).once('value'));
    expect([await online(LOBBY_QUERY_MAX), await online(LOBBY_QUERY_MAX + 1), await online(1, false)]).toEqual(['accepted', 'denied', 'denied']);
  });
});
