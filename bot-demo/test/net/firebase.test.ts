import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveOnlineConfig, type OnlineConfig } from '../../src/net/firebase';

// Stand-ins for the three SDK modules. The counters show whether firebase.ts ever
// imported them; the call log shows how the emulators were wired.
const sdk = vi.hoisted(() => ({
  loads: { app: 0, auth: 0, database: 0 },
  calls: [] as unknown[][],
}));

vi.mock('firebase/app', () => {
  sdk.loads.app += 1;
  return {
    initializeApp: (options: unknown, name?: string) => {
      sdk.calls.push(['initializeApp', options, name]);
      return { name: name ?? '[DEFAULT]' };
    },
    deleteApp: async (app: { name: string }) => { sdk.calls.push(['deleteApp', app.name]); },
  };
});

vi.mock('firebase/auth', () => {
  sdk.loads.auth += 1;
  return {
    browserLocalPersistence: { type: 'LOCAL' },
    inMemoryPersistence: { type: 'NONE' },
    initializeAuth: (app: { name: string }, deps: unknown) => {
      sdk.calls.push(['initializeAuth', app.name, deps]);
      return { app };
    },
    connectAuthEmulator: (_auth: unknown, url: string, options: unknown) => {
      sdk.calls.push(['connectAuthEmulator', url, options]);
    },
  };
});

vi.mock('firebase/database', () => {
  sdk.loads.database += 1;
  return {
    getDatabase: (app: { name: string }) => {
      sdk.calls.push(['getDatabase', app.name]);
      return { app };
    },
    connectDatabaseEmulator: (_db: unknown, host: string, port: number) => {
      sdk.calls.push(['connectDatabaseEmulator', host, port]);
    },
    goOffline: () => { sdk.calls.push(['goOffline']); },
    goOnline: () => { sdk.calls.push(['goOnline']); },
  };
});

type FirebaseModule = typeof import('../../src/net/firebase');

async function freshModule(): Promise<FirebaseModule> {
  vi.resetModules();
  return import('../../src/net/firebase');
}

function count(name: string): number {
  return sdk.calls.filter((c) => c[0] === name).length;
}

function emulatorEnv(): void {
  vi.stubEnv('VITE_FB_MODE', 'emulator');
  vi.stubEnv('VITE_FB_PROJECT_ID', 'demo-scape-fb');
}

beforeEach(() => {
  sdk.calls.length = 0;
  vi.spyOn(console, 'info').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('resolveOnlineConfig', () => {
  it('is unavailable unless VITE_FB_MODE is "emulator"', () => {
    expect(resolveOnlineConfig({})).toEqual({ ok: false, reason: expect.stringContaining('VITE_FB_MODE') });
    expect(resolveOnlineConfig({ VITE_FB_MODE: 'production', VITE_FB_PROJECT_ID: 'demo-x' }).ok).toBe(false);
    expect(resolveOnlineConfig({ VITE_FB_MODE: true }).ok).toBe(false);
  });

  it('accepts only demo- project ids, so a real project can never be reached', () => {
    expect(resolveOnlineConfig({ VITE_FB_MODE: 'emulator' }).ok).toBe(false);
    expect(resolveOnlineConfig({ VITE_FB_MODE: 'emulator', VITE_FB_PROJECT_ID: 'scape-fc6ca' }).ok).toBe(false);
    expect(resolveOnlineConfig({ VITE_FB_MODE: 'emulator', VITE_FB_PROJECT_ID: 'demo-' }).ok).toBe(false);
    expect(resolveOnlineConfig({ VITE_FB_MODE: 'emulator', VITE_FB_PROJECT_ID: 'demo-Scape' }).ok).toBe(false);
  });

  it('defaults to 127.0.0.1 with auth 9099 and database 9000', () => {
    expect(resolveOnlineConfig({ VITE_FB_MODE: ' emulator ', VITE_FB_PROJECT_ID: 'demo-scape-fb' })).toEqual({
      ok: true,
      config: {
        mode: 'emulator',
        projectId: 'demo-scape-fb',
        apiKey: 'demo-key',
        emulatorHost: '127.0.0.1',
        authPort: 9099,
        databasePort: 9000,
        namespace: 'demo-scape-fb-default-rtdb',
        databaseURL: 'http://127.0.0.1:9000?ns=demo-scape-fb-default-rtdb',
      },
    });
  });

  it('takes host and ports from env, but never an API key', () => {
    const r = resolveOnlineConfig({
      VITE_FB_MODE: 'emulator',
      VITE_FB_PROJECT_ID: 'demo-scape-lobby',
      VITE_FB_EMULATOR_HOST: 'studio.local',
      VITE_FB_AUTH_PORT: '19099',
      VITE_FB_DATABASE_PORT: '19000',
      VITE_FB_API_KEY: 'AIzaNotUsed',
    });
    expect(r.ok && r.config).toMatchObject({
      apiKey: 'demo-key',
      emulatorHost: 'studio.local',
      authPort: 19099,
      databasePort: 19000,
      databaseURL: 'http://studio.local:19000?ns=demo-scape-lobby-default-rtdb',
    });
  });

  it('rejects malformed hosts and ports', () => {
    const base = { VITE_FB_MODE: 'emulator', VITE_FB_PROJECT_ID: 'demo-scape-fb' };
    for (const host of ['http://127.0.0.1', '127.0.0.1:9000', 'a b', 'x/y']) {
      expect(resolveOnlineConfig({ ...base, VITE_FB_EMULATOR_HOST: host }).ok).toBe(false);
    }
    for (const port of ['abc', '0', '70000', '90.5', '-1']) {
      expect(resolveOnlineConfig({ ...base, VITE_FB_AUTH_PORT: port }).ok).toBe(false);
      expect(resolveOnlineConfig({ ...base, VITE_FB_DATABASE_PORT: port }).ok).toBe(false);
    }
  });
});

describe('getFirebase without emulator config', () => {
  it('rejects with OnlineUnavailableError and loads nothing', async () => {
    vi.stubEnv('VITE_FB_MODE', '');
    const fb = await freshModule();
    expect(fb.onlineAvailable()).toBe(false);
    const error = await fb.getFirebase().then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(fb.OnlineUnavailableError);
    expect((error as Error).message).toBe("Online play isn't available in this build yet");
    expect(fb.isFirebaseLoaded()).toBe(false);
    expect(sdk.loads).toEqual({ app: 0, auth: 0, database: 0 });
    expect(sdk.calls).toEqual([]);
  });
});

describe('createFirebaseClient', () => {
  const config = (resolveOnlineConfig({ VITE_FB_MODE: 'emulator', VITE_FB_PROJECT_ID: 'demo-scape-test' }) as { config: OnlineConfig }).config;

  it('wires Auth and the database to the emulators', async () => {
    const fb = await freshModule();
    await fb.createFirebaseClient(config, { name: 'one' });
    expect(sdk.calls).toEqual([
      ['initializeApp', { apiKey: 'demo-key', projectId: 'demo-scape-test', databaseURL: 'http://127.0.0.1:9000?ns=demo-scape-test-default-rtdb' }, 'one'],
      ['initializeAuth', 'one', { persistence: { type: 'LOCAL' } }],
      ['connectAuthEmulator', 'http://127.0.0.1:9099', { disableWarnings: true }],
      ['getDatabase', 'one'],
      ['connectDatabaseEmulator', '127.0.0.1', 9000],
    ]);
    expect(fb.isFirebaseLoaded()).toBe(true);
  });

  it('uses in-memory persistence when asked, and deletes the app', async () => {
    const fb = await freshModule();
    const client = await fb.createFirebaseClient(config, { name: 'two', persistence: 'memory' });
    expect(sdk.calls).toContainEqual(['initializeAuth', 'two', { persistence: { type: 'NONE' } }]);
    await fb.deleteFirebaseClient(client);
    expect(sdk.calls).toContainEqual(['deleteApp', 'two']);
  });
});

describe('getFirebase in emulator mode', () => {
  it('creates one client for the page', async () => {
    emulatorEnv();
    const fb = await freshModule();
    expect(fb.onlineAvailable()).toBe(true);
    const [a, b] = await Promise.all([fb.getFirebase(), fb.getFirebase()]);
    expect(a).toBe(b);
    expect(a.config.projectId).toBe('demo-scape-fb');
    expect(count('initializeApp')).toBe(1);
  });
});

describe('connection holds (no connection outside online screens)', () => {
  it('closes the connection a grace period after the last hold is released', async () => {
    vi.useFakeTimers();
    emulatorEnv();
    const fb = await freshModule();
    const release = fb.retainOnline(); // taken before the client exists, like the router does
    await fb.getFirebase();
    vi.advanceTimersByTime(60_000);
    expect(count('goOffline')).toBe(0);

    release();
    release(); // idempotent
    expect(fb.onlineHolds()).toBe(0);
    vi.advanceTimersByTime(fb.OFFLINE_GRACE_MS - 1);
    expect(count('goOffline')).toBe(0);
    vi.advanceTimersByTime(1);
    expect(count('goOffline')).toBe(1);
    expect(fb.isConnectionReleased()).toBe(true);

    const again = fb.retainOnline();
    expect(count('goOnline')).toBe(1);
    expect(fb.isConnectionReleased()).toBe(false);
    const other = fb.retainOnline();
    again();
    vi.advanceTimersByTime(60_000);
    expect(count('goOffline')).toBe(1);
    other();
    vi.advanceTimersByTime(fb.OFFLINE_GRACE_MS);
    expect(count('goOffline')).toBe(2);
  });

  it('a quick return to an online screen keeps the connection', async () => {
    vi.useFakeTimers();
    emulatorEnv();
    const fb = await freshModule();
    const first = fb.retainOnline();
    await fb.getFirebase();
    first();
    vi.advanceTimersByTime(fb.OFFLINE_GRACE_MS / 2);
    const second = fb.retainOnline();
    vi.advanceTimersByTime(60_000);
    expect(count('goOffline')).toBe(0);
    expect(count('goOnline')).toBe(0);
    second();
  });

  it('a client created with no hold goes offline after the grace period', async () => {
    vi.useFakeTimers();
    emulatorEnv();
    const fb = await freshModule();
    await fb.getFirebase();
    vi.advanceTimersByTime(fb.OFFLINE_GRACE_MS);
    expect(count('goOffline')).toBe(1);
  });

  it('holds do nothing before any client exists', async () => {
    vi.useFakeTimers();
    const fb = await freshModule();
    const release = fb.retainOnline();
    release();
    vi.advanceTimersByTime(60_000);
    expect(sdk.calls).toEqual([]);
    expect(fb.isFirebaseLoaded()).toBe(false);
  });
});
