// The lobby chat: who may post, under which name, with which text, and what the
// head counts. SOCIAL.md §4.3. The ring itself is in social-rings, the gaps and
// daily counts in social-limits, the characters of a text in social-text.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as C from '../../src/net/social-contract';
import { DB_EMU, RINGS, type Player } from './helpers';
import { changed, openSocial, pathIn, today, type Update, type Who, type World } from './social-world';

const HOUR = 3_600_000;
const msgOf = (update: Update) => pathIn(update, 'chat/g/m/');
const HEAD = C.lobbyHeadPath();

describe.skipIf(!DB_EMU)('lobby chat', () => {
  let w: World;
  let ann: Player;
  let ben: Player;
  beforeAll(async () => {
    w = await openSocial('lobby');
    [ann, ben] = [await w.player('ann'), await w.player('ben')];
  });
  afterAll(() => w?.close());

  it('allowed: a verified account with a username and its inbox; staff too', async () => {
    for (const who of [ann, await w.mod(), await w.admin()]) {
      await w.takes(who, await w.post(who, `hello from ${who.n}`));
      const s = (await w.s.get(HEAD)).s;
      expect(await w.s.get(C.lobbyMessagePath(s, RINGS))).toEqual({ s, by: who.uid, n: who.n, t: `hello from ${who.n}`, at: expect.any(Number) });
    }
  });

  it('denied: everyone else, staff without a verified address included', async () => {
    const s = w.s;
    const noInbox = await w.player('noinbox');
    await s.put(`em/${noInbox.email.replaceAll('.', ',')}`, null);
    const taken = await w.player('taken');
    await s.put(`em/${taken.email.replaceAll('.', ',')}`, ben.uid);
    const mod = await w.mod();
    const guest = await w.player('was'); // a guest whose uid has everything that an account has
    const who: Record<string, Who> = {
      'a stranger': { uid: ann.uid, db: s.anon() },
      'a guest': { uid: guest.uid, db: s.asGuest(guest.uid) },
      'an unverified account': w.unverified(ann),
      'an account without an address': { uid: ann.uid, db: s.asAccount(ann.uid, { email: null }) },
      "an account with somebody else's address": { uid: ann.uid, db: s.asAccount(ann.uid, { email: ben.email }) },
      'an account that has not claimed its inbox': noInbox,
      'an account whose inbox is another one\'s': taken,
      'a mod who is not verified': w.unverified(mod),
    };
    for (const [what, x] of Object.entries(who)) await w.refuses(x, { [what]: await w.post({ ...x, n: (await s.get(`profiles/${x.uid}/n`)) as string }, 'hello') });
    await w.takes(ann, await w.post(ann, 'the same account, verified'));
  });

  it('the name is the writer\'s own username, letter by letter; without one nobody posts', async () => {
    const good = await w.post(ann, 'hello');
    const named = (n: unknown) => changed(good, msgOf(good), { n });
    await w.refusesThenTakes(ann, good, {
      "another player's name": named(ben.n),
      'other capitals': named(ann.n.toUpperCase()),
      'a space after it': named(`${ann.n} `),
      'a guest name': named('Guest-1234'),
      'no text': named(7),
      'an empty name': named(''),
    });
    const nameless = await w.player('nameless');
    await w.s.put(`profiles/${nameless.uid}`, null);
    const post = await w.post(nameless, 'hello');
    const { n: _n, ...without } = post[msgOf(post)];
    await w.refuses(nameless, { 'with a name that is not claimed': post, 'without a name': { ...post, [msgOf(post)]: without } });
  });

  it('muted: no post until the mute is over; a damaged end counts as muted', async () => {
    const path = C.mutePath(ben.uid);
    const row = { why: 'spam', at: 1, log: '-Mlog000000000000001' };
    const good = await w.post(ben, 'hello');
    for (const mu of [Date.now() + 2_000, C.SANCTION_FOREVER, 'tomorrow', true, { x: 1 }]) {
      await w.s.put(path, { ...row, mu });
      await w.refuses(ben, { [`mu = ${JSON.stringify(mu)}`]: good });
    }
    await w.s.put(path, { ...row, mu: Date.now() - 1 });
    await w.takes(ben, good, 'a mute that is over');
    await w.s.put(path, null);
    await w.takes(ben, await w.post(ben, 'no mute'));
  });

  it('the switch: only true opens it, for staff too', async () => {
    const admin = await w.admin();
    const [a, b] = [await w.post(ann, 'hello'), await w.post(admin, 'hello')];
    for (const v of [false, null, 'true', 1, 'all']) {
      await w.config({ 'flags/chat': v });
      await w.refuses(ann, { [`flags/chat = ${v}`]: a });
      await w.refuses(admin, { [`flags/chat = ${v}, an admin`]: b });
    }
    await w.config({ 'flags/chat': true });
    await w.takes(ann, a);
  });

  it('the age of the username: off at 0, else the profile must be old enough', async () => {
    const [fresh, old] = [await w.s.seedPlayer('fresh', { n: 'Fresh_1', at: Date.now() - HOUR }), await w.s.seedPlayer('old', { n: 'Old_1', at: Date.now() - 3 * HOUR })];
    await w.takes(fresh, await w.post(fresh, 'at 0 anyone posts'));
    await w.config({ 'limits/chatMinAgeMs': 2 * HOUR });
    await w.refuses(fresh, { 'an hour old': await w.post(fresh, 'hello') });
    await w.takes(old, await w.post(old, 'three hours old'));
    for (const at of [null, 'long ago', Date.now() + HOUR]) {
      await w.s.put('profiles/old/at', at);
      await w.refuses(old, { [`claimed at ${at}`]: await w.post(old, 'hello') });
    }
    for (const v of [null, '0', false]) {
      await w.config({ 'limits/chatMinAgeMs': v });
      await w.refuses(ann, { [`chatMinAgeMs = ${v}`]: await w.post(ann, 'hello') });
    }
    await w.config({ 'limits/chatMinAgeMs': 0 });
    await w.takes(old, await w.post(old, 'no age needed at 0'));
  });

  it('the length: 1 to chatMaxLen, never more than TEXT_HARD_MAX; an overlong name of a field or text is refused', async () => {
    const good = await w.post(ann, 'hello');
    const text = (t: unknown) => changed(good, msgOf(good), { t });
    await w.config({ 'limits/chatMaxLen': 20 });
    await w.refuses(ann, { 'nothing': text(''), '21 letters': text('x'.repeat(21)), 'a number': text(7), 'true': text(true) });
    await w.takes(ann, text('x'.repeat(20)), '20 letters');
    await w.config({ 'limits/chatMaxLen': 10_000 });
    const next = await w.post(ann, 'hello');
    const long = (n: number) => changed(next, msgOf(next), { t: 'x'.repeat(n) });
    await w.refusesThenTakes(ann, long(C.TEXT_HARD_MAX), { 'one over the hard limit': long(C.TEXT_HARD_MAX + 1) });
    await w.config({ 'limits/chatMaxLen': 280 });
  });

  it('what the head counts: the number of the post, the UTC day, and the posts of that day', async () => {
    await w.takes(ann, await w.post(ann, 'one'));
    const old: C.LobbyHead = await w.s.get(HEAD);
    const good = await w.post(ann, 'two');
    const head = (values: Update) => changed(good, HEAD, values);
    await w.refusesThenTakes(ann, good, {
      'the count as it was': head({ dn: old.dn }),
      'counted twice': head({ dn: old.dn + 2 }),
      'counted from 1 again': head({ dn: 1 }),
      'no number': head({ dn: 'x' }),
      yesterday: head({ d: today() - 1 }),
      'yesterday, from 1': head({ d: today() - 1, dn: 1 }),
      'tomorrow, from 1': head({ d: today() + 1, dn: 1 }),
      'a fraction of a day': head({ d: today() + 0.5, dn: 1 }),
    });
    expect(await w.s.get(HEAD)).toEqual({ s: old.s + 1, at: expect.any(Number), d: today(), dn: old.dn + 1 });
  });

  it('without the head that the owner writes, the lobby is closed', async () => {
    const head = await w.s.get(HEAD);
    const good = await w.post(ann, 'hello');
    await w.s.put(HEAD, null);
    const first = C.lobbyPostUpdate({ by: ann.uid, rates: await w.s.get(C.ratesPath(ann.uid)), day: today(), n: ann.n, t: 'first', head: C.LOBBY_HEAD_SEED }, good[HEAD].at, RINGS);
    await w.refuses(ann, { 'the next post': good, 'a first post': first, 'a head of her own': { [HEAD]: C.LOBBY_HEAD_SEED } });
    await w.s.put(HEAD, C.LOBBY_HEAD_SEED);
    await w.takes(ann, first, 'the first post after the seed');
    await w.s.put(HEAD, head);
  });

  it.each(['chatMs', 'chatDay', 'chatMaxLen', 'chatMinAgeMs', 'lobbyGapMs', 'lobbySoftDay', 'lobbySlowGapMs'])('a missing or damaged limits/%s closes the lobby at any time of the day, whether that post needs it or not', async (key) => {
    const limits = await w.s.get('config/limits');
    const moments: Array<[string, Partial<C.LobbyHead>, Update]> = [['the first post of a day', { d: today() - 1 }, {}], ['a later one', { d: today(), dn: 5 }, {}], ['in slow mode', { d: today(), dn: 5 }, { lobbySoftDay: 5 }]];
    for (const [when, head, values] of moments) {
      const now: Update = { ...limits, ...values };
      await w.s.patch({ 'config/limits': now, [HEAD]: { ...(await w.s.get(HEAD)), ...head } });
      const good = await w.post(ann, 'hello');
      for (const v of [null, String(now[key]), true, { x: now[key] }]) {
        await w.config({ [`limits/${key}`]: v });
        await w.refuses(ann, { [`${when}, ${key} = ${JSON.stringify(v)}`]: good });
      }
      await w.config({ [`limits/${key}`]: now[key] });
      await w.takes(ann, good, when);
    }
    await w.s.put('config/limits', limits);
  });
});
