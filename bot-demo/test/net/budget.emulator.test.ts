// @vitest-environment happy-dom
// The connection budget (src/net/budget.ts) with the real SDK, rules and server: a page as main.ts
// builds it gives its connection back when nobody has used it for a while, the others then see the
// player go, and the next press brings both back. Only the clock is moved. The rest of what the
// budget does: budget.test.ts.
//
// Skipped unless FIREBASE_DATABASE_EMULATOR_HOST is set. Run by path, from bot-demo/:
//   FIREBASE_DATABASE_EMULATOR_HOST=127.0.0.1:9100 FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9199 \
//     nice -n 19 npx vitest run --maxWorkers=1 test/net/budget.emulator.test.ts
// Uses the demo project demo-scape-reconnect-budget, or the one RECONNECT_BUDGET_PROJECT_ID names,
// and empties it.
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ensureGuest } from '../../src/net/auth';
import { HIDDEN_MS, IDLE_MS, createOnlinePage } from '../../src/net/budget';
import { configPath, presencePath, queueEntryPath } from '../../src/net/contract';
import { deleteFirebaseClient, getFirebase, isConnectionReleased, type FirebaseClient } from '../../src/net/firebase';
import { createMatchmaker, type Matchmaker } from '../../src/net/matchmaking';
import { startPresence, type PresenceHandle } from '../../src/net/presence';
import { serverNow } from '../../src/net/serverTime';
import { createTabGuard, webLock } from '../../src/net/tabLock';
import { AUTH_HOST, DB_HOST, NS, PROJECT_ID, rest, until } from '../match/resilience/emulator';
import { FakeLocks } from './tabLock-fakes';

// The helper takes its project from MATCH_RES_PROJECT_ID when it is loaded: this file's own,
// given back afterwards for the files that follow in this worker.
const usual = vi.hoisted(() => {
  const value = process.env.MATCH_RES_PROJECT_ID;
  process.env.MATCH_RES_PROJECT_ID = process.env.RECONNECT_BUDGET_PROJECT_ID || 'demo-scape-reconnect-budget';
  return value;
});
afterAll(() => {
  if (usual === undefined) delete process.env.MATCH_RES_PROJECT_ID;
  else process.env.MATCH_RES_PROJECT_ID = usual;
});

const cover = () => document.querySelector<HTMLElement>('#online-cover')?.dataset.cover ?? null;
const press = () => void window.dispatchEvent(new Event('pointerdown'));

let hidden = false;
Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
function setHidden(value: boolean): void {
  hidden = value;
  document.dispatchEvent(new Event('visibilitychange'));
}

/** The page's clock jumps ahead. It goes on from there, and so do the timers. */
let ahead = 0;
const later = (ms: number) => void (ahead += ms);
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe.skipIf(!DB_HOST)(`the connection budget on the emulators (${PROJECT_ID})`, { timeout: 40_000 }, () => {
  const locks = new FakeLocks();
  let client: FirebaseClient;
  let uid: string;
  let presence: PresenceHandle;
  let mm: Matchmaker;
  let release: () => void;

  const isOn = async () => (await rest(`${presencePath(uid)}/on`)) as boolean | null;
  async function untilOn(expected: boolean): Promise<void> {
    const stopAt = Date.now() + 10_000;
    while ((await isOn()) !== expected) {
      if (Date.now() > stopAt) throw new Error(`presence did not become on: ${expected}`);
      await sleep(50);
    }
  }

  beforeAll(async () => {
    // The built rules: the generator can't run in a DOM environment.
    const rules = await fetch(`http://${DB_HOST}/.settings/rules.json?ns=${NS}`, {
      method: 'PUT', headers: { Authorization: 'Bearer owner' }, body: readFileSync('../database.rules.json', 'utf8'),
    });
    expect(rules.status).toBe(200);
    await rest('', 'PUT', null);
    const [host, port] = DB_HOST.split(':');
    vi.stubEnv('VITE_FB_MODE', 'emulator');
    vi.stubEnv('VITE_FB_PROJECT_ID', PROJECT_ID);
    vi.stubEnv('VITE_FB_EMULATOR_HOST', host);
    vi.stubEnv('VITE_FB_DATABASE_PORT', port);
    vi.stubEnv('VITE_FB_AUTH_PORT', AUTH_HOST.split(':')[1]);
    vi.spyOn(console, 'info').mockImplementation(() => {});
    document.body.innerHTML = '<div id="app"></div>';
    const { now } = Date;
    vi.spyOn(Date, 'now').mockImplementation(() => now() + ahead);

    const online = createOnlinePage({
      navigate: () => {},
      guard: () => createTabGuard({ lock: (onLost) => webLock(locks, onLost), channel: null }),
      reload: () => { throw new Error('the page was loaded again'); },
    });
    release = online.hold();
    await online.admitted();
    client = await getFirebase();
    ({ uid } = await ensureGuest(client, { store: null, page: null }));
    presence = startPresence(client, { uid, name: 'Guest-1234' });
    mm = createMatchmaker({ client, uid, presence, serverNow });
    await online.opened({ client, uid, cancelSearch: () => void mm.cancel(), leave: () => mm.dispose() });
    await untilOn(true);
  }, 60_000);

  afterAll(async () => {
    release?.();
    mm?.dispose();
    await presence?.stop();
    if (client) await deleteFirebaseClient(client);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rest('', 'PUT', null);
  });

  it('an idle lobby: the others see the player go, and the first press brings them back', async () => {
    later(IDLE_MS - 5_000);
    await sleep(2_500);
    expect([await isOn(), cover()]).toEqual([true, null]);
    later(5_000);
    await until('the page to rest', () => cover() === 'resting');
    await untilOn(false);
    expect([isConnectionReleased(), presence.isConnected()]).toEqual([true, false]);
    await until('the lock to be given back', () => !locks.held);

    press();
    await untilOn(true);
    await until('the cover to go', () => cover() === null);
    expect(locks.held).toBe(true);
  });

  it('a page in the background goes sooner, and comes back with the player', async () => {
    setHidden(true);
    later(HIDDEN_MS);
    await untilOn(false);
    setHidden(false);
    await untilOn(true);
    await until('the cover to go', () => cover() === null);
  });

  it('a search keeps the page online for as long as it takes', async () => {
    await mm.join();
    expect(await rest(queueEntryPath(uid))).not.toBeNull();
    setHidden(true);
    later(IDLE_MS + HIDDEN_MS);
    await sleep(5_000); // a second to notice, three to close
    expect([await isOn(), presence.isConnected(), cover()]).toEqual([true, true, null]);
    setHidden(false);
  });

  it('a newer version on the servers ends the search', async () => {
    await rest(`${configPath()}/version`, 'PUT', { engine: 99 });
    await until('the cover', () => cover() === 'outdated');
    await until('the search to end', () => mm.state().phase === 'idle');
    const stopAt = Date.now() + 5_000;
    while ((await rest(queueEntryPath(uid))) !== null) {
      if (Date.now() > stopAt) throw new Error('the queue entry stayed');
      await sleep(50);
    }
  });
});
