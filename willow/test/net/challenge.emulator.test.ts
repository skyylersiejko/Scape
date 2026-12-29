// Challenges to friends on the emulators: real accounts, the real rules, and the page's own two
// modules (challenge.ts beside matchmaking.ts, as parts/online.ts puts them together) in a client for
// each player. Here is what only the server can decide, in several rounds each: two challenges that
// cross, a yes against a take-back, two devices that answer at once, a connection that drops, and a
// search that begins or finds somebody meanwhile. The words and the waits: challenge.test.ts.
//
// Skipped unless FIREBASE_DATABASE_EMULATOR_HOST is set, e.g. from willow/:
//   FIREBASE_DATABASE_EMULATOR_HOST=127.0.0.1:9100 FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9199 \
//     nice -n 19 npx vitest run --maxWorkers=1 test/net/challenge.emulator.test.ts
// CHALLENGE_PROJECT_ID=demo-scape-<id> picks another project (and namespace) than demo-scape-challenge.
// It clears that namespace, and deletes the Auth users it made, by uid. About 45 s: a player's next search
// and the next status in the lobby each have a gap of 2 s to wait for.
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { OnlineContext } from '../../src/main';
import { accountOf } from '../../src/net/account';
import { ensureGuest } from '../../src/net/auth';
import { createChallenges, type Challenges } from '../../src/net/challenge';
import { LIMITS, QUEUE_JOIN_GAP_MS, activePath, challengePath } from '../../src/net/contract';
import { createFirebaseClient, deleteFirebaseClient, resolveOnlineConfig, type FirebaseClient, type OnlineConfig } from '../../src/net/firebase';
import { createMatchmaker, isSearching, type Matchmaker } from '../../src/net/matchmaking';
import { startPresence } from '../../src/net/presence';
import { serverNow, watchServerTime } from '../../src/net/serverTime';
import { memoryStore } from '../../src/net/store';
import { buildRulesText } from '../../tools/rules/lib/rules.mjs';
import { AUTH_HOST, deleteUsers, verifyByMail } from './account-emulator';

const DB_HOST = process.env.FIREBASE_DATABASE_EMULATOR_HOST ?? '';
const PROJECT_ID = process.env.CHALLENGE_PROJECT_ID || 'demo-scape-challenge';
if (!PROJECT_ID.startsWith('demo-scape-')) throw new Error(`CHALLENGE_PROJECT_ID must start with demo-scape-, not ${PROJECT_ID}`);
const NS = `${PROJECT_ID}-default-rtdb`;
const tool = (file: string) => JSON.parse(readFileSync(new URL(`../../tools/config/${file}`, import.meta.url), 'utf8'));
/** Without gaps: how often a player may challenge is in test/rules/challenge.test.ts. */
const CONFIG = tool('config.test.json');
Object.assign(CONFIG.limits, { chalMs: 0, chalDay: 10_000, chalAgainMs: 0 });
const RUN = `${Date.now() % 100_000_000}`;
const PASSWORD = 'not-a-real-password';

/** A page: one client with what the online part of the app makes of it. */
interface Page {
  readonly label: string;
  readonly uid: string;
  readonly name: string;
  readonly ctx: OnlineContext;
  readonly client: FirebaseClient;
  mm: Matchmaker;
  challenges: Challenges;
}

describe.skipIf(!DB_HOST)(`challenges on the emulators (${PROJECT_ID})`, { timeout: 60_000 }, () => {
  let config: OnlineConfig;
  let [ann, ben, cyd, bensPhone]: Page[] = [];
  const pages = () => [ann, ben, cyd, bensPhone];
  const uids = new Set<string>();
  const reported: string[] = [];

  async function rest(path: string, method = 'GET', body?: unknown): Promise<any> {
    const res = await fetch(`http://${DB_HOST}/${path}.json?ns=${NS}`, {
      method, headers: { Authorization: 'Bearer owner' }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`owner ${method} ${path}: HTTP ${res.status} ${await res.text()}`);
    return res.json();
  }
  async function until<T>(what: string, read: () => T | Promise<T>, accept: (value: T) => boolean = Boolean, timeoutMs = 15_000): Promise<T> {
    const stopAt = Date.now() + timeoutMs;
    for (;;) {
      const value = await read();
      if (accept(value)) return value;
      if (Date.now() > stopAt) throw new Error(`timed out waiting for ${what}; last value ${JSON.stringify(value)}`);
      await sleep(20);
    }
  }

  const login = (label: string) => ({ email: `challenge-${RUN}${label.toLowerCase()}@example.com`, password: PASSWORD });

  /** A page in a browser of its own: a new account, or one that `of` has already, on another device. */
  async function open(label: string, of?: Page): Promise<Page> {
    const client = await createFirebaseClient(config, { name: `challenge-${label}`, persistence: 'memory' });
    client.sdk.app.setLogLevel('error'); // the SDK logs every refused write; losing a race is one
    if (of) await client.sdk.auth.signInWithEmailAndPassword(client.auth, login(of.label).email, PASSWORD);
    const { uid, name } = of ?? (await ensureGuest(client, { store: memoryStore(), page: null }));
    uids.add(uid);
    watchServerTime(client);
    const presence = startPresence(client, { uid, name });
    await until(`${label} online`, () => presence.isConnected());
    const ctx: OnlineContext = { client, uid, name, presence, serverNow, navigate() {} };
    const account = accountOf(ctx);
    const username = of?.name ?? `${label}${RUN.slice(-4)}`;
    if (!of) {
      expect(await account.create({ ...login(label), username })).toEqual({ mail: null, username: null });
      await verifyByMail(login(label).email);
      expect(await account.checkVerified()).toBe(true);
    }
    await until(`${label}: a full account`, () => account.state.step, (step) => step === 'ready');
    return { label, uid, name: username, ctx, client, ...modules(label, ctx) };
  }

  /** What parts/online.ts makes for the page. The lobby follows the lock, too, so the SDK answers a read of it from what it has. */
  function modules(label: string, ctx: OnlineContext): Pick<Page, 'mm' | 'challenges'> {
    const retainOnline = () => () => {};
    const onError = (error: unknown, what: string) => void reported.push(`${label} ${what}: ${String(error)}`);
    const mm = createMatchmaker(ctx, { retainOnline, onError });
    return { mm, challenges: createChallenges(ctx, { retainOnline, onError, search: { searching: () => isSearching(mm.state()), cancel: () => mm.cancel() } }) };
  }

  const challenge = (from: Page, to: Page) => from.challenges.challenge({ uid: to.uid, name: to.name });
  const heard = (page: Page, from: Page) => until(`${page.label} hears from ${from.label}`, () => page.challenges.incoming().some((one) => one.from.uid === from.uid));
  /** `from`'s challenge is out, and `to` can accept it. */
  const challenged = async (from: Page, to: Page) => {
    await challenge(from, to);
    await until(`${from.label} waits`, () => from.challenges.state().phase === 'waiting');
    await heard(to, from);
  };
  /** The match that a page is about to open, by the challenge or by its search. */
  const opening = ({ challenges, mm }: Page): string | null => {
    const [one, two] = [challenges.state(), mm.state()];
    return one.phase === 'starting' ? one.mid : two.phase === 'paired' ? two.mid : null;
  };
  /** Nothing is on its way any more: every page knows how it ended. */
  const settled = async () => {
    const busy = () => pages().some(({ challenges, mm }) => ['sending', 'accepting', 'waiting'].includes(challenges.state().phase) || mm.state().phase === 'joining');
    let since = Date.now();
    await until('an end', () => {
      if (busy()) since = Date.now();
      return { quiet: Date.now() - since, now: pages().map(({ label, challenges, mm }) => `${label} ${challenges.state().phase}, ${mm.state().phase}`) };
    }, ({ quiet }) => quiet > 250);
  };
  /**
   * Whatever happened: nobody is in two matches, each lock names the match of its player, and each
   * page is about to open just that one. Returns who plays whom.
   */
  async function whoPlays(): Promise<string[]> {
    await settled();
    const [matches, locks] = [await rest('matches') ?? {}, await rest('active') ?? {}];
    const labels = new Map([ann, ben, cyd].map(({ uid, label }) => [uid, label]));
    const played = Object.entries<any>(matches).map(([mid, { meta }]) => ({ mid, of: [meta.a, meta.b] as string[] }));
    for (const page of pages()) {
      const mine = played.filter(({ of }) => of.includes(page.uid)).map(({ mid }) => mid);
      expect(mine.length, `matches of ${page.label}`).toBeLessThanOrEqual(1);
      expect(locks[page.uid] ?? null, `the lock of ${page.label}`).toBe(mine[0] ?? null);
      // A second device that has done nothing finds the match in the lobby.
      if (page !== bensPhone || opening(page) !== null) await until(`${page.label} opens ${mine[0] ?? 'nothing'}`, () => opening(page), (mid) => mid === (mine[0] ?? null));
    }
    await until('no challenge left', () => rest('chal'), (rows) => rows === null);
    return played.map(({ of }) => of.map((uid) => labels.get(uid)).sort().join('-')).sort();
  }
  /** Everybody is back in the lobby, with nothing going on. */
  async function clear(): Promise<void> {
    for (const { mm, challenges, ctx } of pages()) {
      if (isSearching(mm.state())) await mm.cancel();
      mm.reset();
      challenges.reset();
      if (ctx.presence.getStatus() !== 'lobby') await ctx.presence.setStatus('lobby'); // what the end of a match does
    }
    await rest('', 'PATCH', { matches: null, active: null, chal: null, mm: null });
    for (const { uid, client } of pages()) {
      const { get, ref } = client.sdk.database;
      await until('the end of the last match', async () => (await get(ref(client.db, activePath(uid)))).val() === null);
    }
    for (const { challenges, mm } of pages()) await until('nothing going on', () => challenges.state().phase === 'idle' && challenges.incoming().length === 0 && mm.state().phase === 'idle');
    await until('everybody in the lobby', () => rest('presence'), (rows) => pages().every(({ uid }) => rows[uid]?.on === true && rows[uid].st === 'lobby'));
  }
  /** The page's next search goes out at once: its last one is a gap ago. */
  const rested = async ({ uid }: Page) => sleep(Math.max(0, ((await rest(`rate/${uid}/q/at`)) ?? 0) + QUEUE_JOIN_GAP_MS + 150 - Date.now()));
  /** Plays `round` so many times, and counts who played whom ('' for nobody). */
  async function rounds(n: number, round: (i: number) => Promise<unknown>): Promise<Record<string, number>> {
    const seen: Record<string, number> = {};
    for (let i = 0; i < n; i += 1) {
      await round(i);
      const how = (await whoPlays()).join(' and ');
      seen[how] = (seen[how] ?? 0) + 1;
      await clear();
    }
    return seen;
  }
  const total = (seen: Record<string, number>) => Object.values(seen).reduce((sum, n) => sum + n, 0);

  beforeAll(async () => {
    const [host, dbPort] = DB_HOST.split(':');
    const resolved = resolveOnlineConfig({
      VITE_FB_MODE: 'emulator', VITE_FB_PROJECT_ID: PROJECT_ID, VITE_FB_EMULATOR_HOST: host,
      VITE_FB_DATABASE_PORT: dbPort, VITE_FB_AUTH_PORT: AUTH_HOST.split(':')[1],
    });
    if (!resolved.ok) throw new Error(resolved.reason);
    config = resolved.config;
    const rules: unknown = JSON.parse(buildRulesText({ limits: LIMITS }));
    await rest('.settings/rules', 'PUT', rules);
    expect(await rest('.settings/rules')).toEqual(rules);
    await rest('', 'DELETE');
    await rest('', 'PATCH', { ...tool('seed.json'), config: CONFIG });
    ann = await open('Ann');
    ben = await open('Ben');
    cyd = await open('Cyd');
    bensPhone = await open('BensPhone', ben);
    const at = Date.now() - 60_000;
    const all = [ann, ben, cyd];
    await rest('friends', 'PUT', Object.fromEntries(all.map((one) => [one.uid, Object.fromEntries(all.filter((two) => two !== one).map((two) => [two.uid, { at }]))])));
    for (const { client, uid } of pages()) client.sdk.database.onValue(client.sdk.database.ref(client.db, activePath(uid)), () => {});
  }, 120_000);
  beforeEach(clear, 30_000);
  afterEach(() => expect(reported.splice(0)).toEqual([]));
  afterAll(async () => {
    for (const page of pages()) if (page) {
      page.challenges.dispose();
      page.mm.dispose();
      accountOf(page.ctx).stop();
      await deleteFirebaseClient(page.client).catch(() => {});
    }
    await sleep(200);
    await rest('', 'DELETE');
    await deleteUsers(uids);
  });

  it('a challenge and a yes: one match, on both pages', async () => {
    await challenged(ann, ben);
    expect(await rest('active')).toBeNull();
    await ben.challenges.accept(ann.uid);
    expect(await whoPlays()).toEqual(['Ann-Ben']);
  });

  it('two friends challenge each other at the same moment: one match, without another press', async () => {
    expect(await rounds(6, () => Promise.all([challenge(ann, ben), challenge(ben, ann)]))).toEqual({ 'Ann-Ben': 6 });
  });

  it('a yes and a take-back at the same moment: one match on both pages, or none', async () => {
    const seen = await rounds(9, async (i) => {
      await challenged(ann, ben);
      // The take-back is up to 8 ms earlier or later: on this machine an answer takes about as long.
      const lead = (i - 4) * 2;
      await Promise.all([sleep(Math.max(0, lead)).then(() => ann.challenges.takeBack()), sleep(Math.max(0, -lead)).then(() => ben.challenges.accept(ann.uid))]);
    });
    expect(Object.keys(seen).filter((how) => !['', 'Ann-Ben'].includes(how))).toEqual([]);
    expect(total(seen)).toBe(9);
  });

  it('two devices of one player say yes at once: one match, and both devices have it', async () => {
    const seen = await rounds(4, async () => {
      await challenged(ann, ben);
      await heard(bensPhone, ann);
      await Promise.all([ben.challenges.accept(ann.uid), bensPhone.challenges.accept(ann.uid)]);
      expect(opening(bensPhone)).toBe(opening(ben));
    });
    expect(seen).toEqual({ 'Ann-Ben': 4 });
  });

  it("the challenger's connection drops as the friend says yes: the match, or no challenge any more", async () => {
    const seen = await rounds(6, async (i) => {
      await challenged(ann, ben);
      const { goOffline, goOnline } = ann.client.sdk.database;
      if (i % 2 === 0) goOffline(ann.client.db);
      const yes = ben.challenges.accept(ann.uid);
      await sleep(i);
      goOffline(ann.client.db);
      await yes;
      await sleep(100);
      goOnline(ann.client.db);
      await until('Ann is back', () => ann.ctx.presence.isConnected());
    });
    expect(Object.keys(seen).filter((how) => !['', 'Ann-Ben'].includes(how))).toEqual([]);
    expect(total(seen)).toBe(6);
  });

  it('the challenger presses Play Online as the friend says yes: the match or the search, never both', async () => {
    const seen = await rounds(6, async (i) => {
      await rested(ann);
      await challenged(ann, ben);
      // A search looks for its last one first, so it takes a moment longer than a yes.
      await Promise.all([sleep(i * 5).then(() => ann.mm.join()).catch(() => {}), sleep(20).then(() => ben.challenges.accept(ann.uid))]);
      await settled();
      const [waits, plays] = [(await rest(`mm/q/${ann.uid}`)) !== null, (await rest(activePath(ann.uid))) !== null];
      expect([waits, plays].filter(Boolean)).toHaveLength(1);
    });
    expect(Object.keys(seen).filter((how) => !['', 'Ann-Ben'].includes(how))).toEqual([]);
    expect(total(seen)).toBe(6);
  });

  it('a search finds somebody else for the friend as they say yes: one match for them', async () => {
    const seen = await rounds(6, async (i) => {
      await Promise.all([rested(ben), rested(cyd)]);
      await challenged(ann, ben);
      await cyd.mm.join();
      void ben.mm.join().catch(() => {}); // Cyd's page pairs the two as soon as it sees Ben's entry
      await sleep(i * 4);
      await ben.challenges.accept(ann.uid);
      const { a, b } = await rest(`matches/${await until('Ben has a match', () => opening(ben))}/meta`);
      if (![a, b].includes(ann.uid)) await ann.challenges.takeBack();
    });
    expect(Object.keys(seen).filter((how) => !['Ben-Cyd', 'Ann-Ben'].includes(how))).toEqual([]);
    expect(total(seen)).toBe(6);
  });

  it('a lock that is left from an old match keeps challenges away until it is gone', async () => {
    for (const { uid } of [ben, ann]) {
      await rest(activePath(uid), 'PUT', '-Nx_9abcdefghijklmno');
      await challenge(ann, ben);
      expect(ann.challenges.state()).toMatchObject({ phase: 'ended', why: 'failed' });
      expect(await rest(challengePath(ann.uid))).toBeNull();
      await clear();
    }
    await challenged(ann, ben);
    await ben.challenges.decline(ann.uid);
    expect(await until('the no', () => ann.challenges.state(), ({ phase }) => phase === 'ended')).toMatchObject({ why: 'declined' });
  });
});
