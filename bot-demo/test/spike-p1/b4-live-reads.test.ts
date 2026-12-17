// B4 (PLAN §5.2): config/flags/chatRead is checked by the chat read rule. Does
// flipping it cut a listener that is already running, or only new reads? And
// what does cut a running listener?
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EmailAuthProvider, linkWithCredential, signInAnonymously, signOut } from 'firebase/auth';
import { enableLogging, get, goOffline, goOnline, limitToLast, onValue, orderByChild, query, ref } from 'firebase/database';
import { FIXED, p1RulesText } from '../../tools/rules/spike-p1/lib/index.mjs';
import { AUTH_EMU, DB_EMU, PASSWORD, closeAll, deleteTrackedUsers, newEmail, openSpace, outcome, realClient, sleep, track, type Client, type RealClient, type Space } from './helpers';
import { CONFIG, TEST_RINGS } from './world';

afterAll(async () => {
  await deleteTrackedUsers();
  await closeAll();
});

describe.skipIf(!DB_EMU || !AUTH_EMU)('B4 the chatRead switch', () => {
  let s: Space;
  const admin = 'adminsp5';
  const RULES = p1RulesText(FIXED);
  beforeAll(async () => {
    s = await openSpace('b4', RULES);
    await s.put('config', CONFIG);
    await s.put(`admins/${admin}`, true);
  });

  let seq = 0;
  const say = async (t: string) => {
    seq++;
    await s.put(`chat/g/m/k${seq % TEST_RINGS.lobby}`, { s: seq, by: 'someone1', n: 'Someone_1', t, at: Date.now() });
  };
  const window = (c: Client) => query(ref(c.db, 'chat/g/m'), orderByChild('s'), limitToLast(50));
  const read = (c: Client) => outcome(get(window(c)));
  interface Live { last: () => string | null; cut: () => string | null; stop: () => void }
  const listen = (c: Client): Live => {
    let last: string | null = null;
    let cut: string | null = null;
    const stop = onValue(window(c), (snap) => { last = null; snap.forEach((m) => void (last = m.val().t)); }, (e) => { cut = e.message; });
    return { last: () => last, cut: () => cut, stop };
  };
  const flag = async (v: 'all' | 'accounts' | 'none') => expect(await s.account(admin).set('config/flags/chatRead', v)).toBe('ok');

  /** Says something, and tells whether the listener heard it. */
  const state = async (L: Live): Promise<string> => {
    const t = `message ${seq + 1}`;
    await say(t);
    await sleep(400);
    return L.cut() ? 'error' : L.last() === t ? 'live' : 'silent';
  };
  let n = 0;
  const guest = () => s.guest(`readersp${++n}g`);
  const account = () => s.account(`readersp${++n}a`);
  const started = async (c: Client): Promise<Live> => {
    const L = listen(c);
    await sleep(300);
    expect(await state(L)).toBe('live');
    return L;
  };

  it('a flip cuts running listeners at once, and silently: no message and no error arrives; new reads are refused', async () => {
    await flag('all');
    const [g, a] = [await started(guest()), await started(account())];
    await flag('accounts');
    expect([await state(g), await state(a)]).toEqual(['silent', 'live']);
    expect([await read(guest()), await read(account())]).toEqual(['denied', 'ok']);
    await flag('none');
    expect([await state(g), await state(a)]).toEqual(['silent', 'silent']);
    expect([await read(guest()), await read(account())]).toEqual(['denied', 'denied']);
    expect([g.cut(), a.cut()]).toEqual([null, null]);
  }, 30_000);

  it('a cut listener stays dead when the flag returns, even without a message in between, and hides the truth from its own client', async () => {
    await flag('all');
    const c = guest();
    const L = await started(c);
    const lastHeard = L.last();
    await flag('none');
    await sleep(200);
    await flag('all');
    expect(await state(L)).toBe('silent');
    // The SDK thinks the listener is running, so it answers from that old copy.
    const cached: string[] = [];
    (await get(window(c))).forEach((m) => void cached.push(m.val().t));
    expect(cached.at(-1)).toBe(lastHeard);
    const twin = listen(c);
    await sleep(300);
    expect(await state(twin)).toBe('silent');
    // Stopping every listener of the query and starting again works…
    L.stop();
    twin.stop();
    const again = await started(c);
    // …and so does a reconnect, if the flag is back by then.
    await flag('none');
    await sleep(200);
    await flag('all');
    expect(await state(again)).toBe('silent');
    goOffline(c.db);
    goOnline(c.db);
    await sleep(400);
    expect(await state(again)).toBe('live');
    // Reconnecting while it is still closed brings the error at last.
    await flag('none');
    goOffline(c.db);
    goOnline(c.db);
    await sleep(400);
    expect(again.cut()).toMatch(/permission_denied/);
  }, 30_000);

  it('a rules upload that closes the read, and a sign-out, cut the same way', async () => {
    await flag('all');
    const L = await started(guest());
    const tree = JSON.parse(RULES);
    tree.rules.chat.g.m['.read'] = false;
    await s.rules(JSON.stringify(tree));
    expect([await state(L), await read(guest())]).toEqual(['silent', 'denied']);
    await s.rules(RULES);
    expect([await state(L), await read(guest())]).toEqual(['silent', 'ok']);

    const real = realClient(s.ns, 'b4out');
    await track((await signInAnonymously(real.auth)).user);
    const R = await started(real);
    await signOut(real.auth);
    await sleep(300);
    expect(await state(R)).toBe('silent');
    await track((await signInAnonymously(real.auth)).user);
    await sleep(300);
    expect(await state(R)).toBe('silent');
  }, 30_000);

  it('what does not cut: a token refresh, a guest linking an account, the same rules again, an unrelated flag', async () => {
    await flag('all');
    const real: RealClient = realClient(s.ns, 'b4link');
    const { user: g } = await signInAnonymously(real.auth);
    await track(g);
    const L = await started(real);
    await g.getIdToken(true);
    expect(await state(L), 'after a token refresh').toBe('live');
    const { user } = await linkWithCredential(g, EmailAuthProvider.credential(newEmail(), PASSWORD));
    await user.getIdToken(true);
    expect(await state(L), 'after linking').toBe('live');
    await flag('accounts'); // now an account, so it may stay
    expect(await state(L), 'accounts only').toBe('live');
    await s.rules(RULES);
    expect(await state(L), 'the same rules again').toBe('live');
    expect(await s.account(admin).set('config/flags/dm', false)).toBe('ok');
    expect(await state(L), 'another flag').toBe('live');
    expect(await s.account(admin).set('config/flags/dm', true)).toBe('ok');
  }, 30_000);

  it('the client pattern that works: watch the flag, stop the listener on every change, start it when reading is allowed', async () => {
    await flag('all');
    const c = guest();
    let L: Live | null = null;
    onValue(ref(c.db, 'config/flags/chatRead'), (snap) => {
      L?.stop();
      L = snap.val() === 'all' ? listen(c) : null;
    });
    await sleep(400);
    const now = async () => (L ? state(L) : 'stopped');
    const got = [await now()];
    for (const v of ['none', 'all', 'accounts', 'all'] as const) {
      await flag(v);
      await sleep(400);
      got.push(await now());
    }
    expect(got).toEqual(['live', 'stopped', 'live', 'stopped', 'live']);
  }, 30_000);

  it('why it is silent: the server announces the cut, but the SDK does not recognise its own query; a plain listener gets the error', async () => {
    await flag('all');
    // `mods` is read whole, by admins only: a plain path whose rule depends on data, like the chat query.
    const boss = 'adminsp6';
    await s.put(`admins/${boss}`, true);
    const c = s.account(boss);
    const lines: string[] = [];
    enableLogging((m: string) => void lines.push(m));
    try {
      let plain: string | null = null;
      onValue(ref(c.db, 'mods'), () => undefined, (e) => { plain = e.message; });
      const L = await started(c);
      await s.put(`admins/${boss}`, null);
      await flag('none');
      await sleep(400);
      expect(plain).toMatch(/permission_denied/);
      expect([L.cut(), await state(L)]).toEqual([null, 'silent']);
    } finally {
      enableLogging(false);
    }
    const revoked = lines.filter((m) => /handleServerMessage c /.test(m)).map((m) => m.slice(m.indexOf('handleServerMessage c ') + 22));
    console.log(`[B4] the server said: ${revoked.join(' | ')}`);
    const asked = lines.find((m) => /Listen called for \/chat\/g\/m/.test(m));
    console.log(`[B4] the SDK had asked for: ${asked?.slice(asked.indexOf('Listen called'))}`);
    // One for each listener. The SDK logs for every client of this file, and the
    // previous test's watcher starts its chat listener again when the flag returns,
    // so there can be a second line for the chat.
    expect(revoked.filter((m) => m.startsWith('{"p":"mods"'))).toHaveLength(1);
    const chat = revoked.filter((m) => m.startsWith('{"p":"chat/g/m"'));
    expect(chat.length).toBeGreaterThanOrEqual(1);
    for (const m of chat) expect(m).toContain('"sin"');
    expect(asked).not.toContain('sin');
  }, 30_000);
});
