// Firebase client foundation for online play (Phase 0).
//
// The Firebase SDK is never part of the start bundle. It is fetched with dynamic
// import() only when an online screen opens, so a Willow game neither downloads
// the SDK nor opens a connection. The Spark plan allows 100 simultaneous Realtime
// Database connections in total, which is why that matters.
//
// Phase 0 runs only against the local emulators. The client is configured from
// Vite env (see bot-demo/.env.emulator, used with `vite --mode emulator`). Any
// other build reports online play as unavailable and never connects anywhere:
// there is deliberately no production configuration in this file.
//
// Rule for every other module: never import values from 'firebase/*' statically.
// Use `import type` for types and call the SDK through `client.sdk.*`
// (test/net/no-static-firebase-imports.test.ts enforces this).

import type { FirebaseApp } from 'firebase/app';
import type { Auth } from 'firebase/auth';
import type { Database } from 'firebase/database';

export type AppSdk = typeof import('firebase/app');
export type AuthSdk = typeof import('firebase/auth');
export type DatabaseSdk = typeof import('firebase/database');

/** The three lazily loaded SDK modules. */
export interface FirebaseSdk {
  readonly app: AppSdk;
  readonly auth: AuthSdk;
  readonly database: DatabaseSdk;
}

/** A configured Firebase app wired to the emulators. */
export interface FirebaseClient {
  readonly config: OnlineConfig;
  readonly sdk: FirebaseSdk;
  readonly app: FirebaseApp;
  readonly auth: Auth;
  readonly db: Database;
}

export interface OnlineConfig {
  readonly mode: 'emulator';
  /** Always a `demo-` project id, so nothing can reach a real Firebase project. */
  readonly projectId: string;
  readonly apiKey: string;
  readonly emulatorHost: string;
  readonly authPort: number;
  readonly databasePort: number;
  /** RTDB namespace, `<projectId>-default-rtdb`. */
  readonly namespace: string;
  /** `http://<host>:<databasePort>?ns=<namespace>` */
  readonly databaseURL: string;
}

export type OnlineConfigResult =
  | { readonly ok: true; readonly config: OnlineConfig }
  | { readonly ok: false; readonly reason: string };

/** Shown wherever online play is requested in a build without emulator config. */
export const ONLINE_UNAVAILABLE_MESSAGE = "Online play isn't available in this build yet";

/** The emulators accept any API key; this placeholder is the documented demo value. */
export const EMULATOR_API_KEY = 'demo-key';
export const DEFAULT_EMULATOR_HOST = '127.0.0.1';
export const DEFAULT_AUTH_EMULATOR_PORT = 9099;
export const DEFAULT_DATABASE_EMULATOR_PORT = 9000;

/** How long the connection stays open after the last online screen closes. */
export const OFFLINE_GRACE_MS = 3000;

const DEMO_PROJECT_ID = /^demo-[a-z0-9-]{1,40}$/;
const HOST_NAME = /^[A-Za-z0-9.-]{1,253}$/;

/**
 * Reads the online configuration from Vite env. Pure: no imports, no network.
 *
 * - `VITE_FB_MODE` must be `emulator` (the only mode Phase 0 supports).
 * - `VITE_FB_PROJECT_ID` must start with `demo-`.
 * - `VITE_FB_EMULATOR_HOST` defaults to 127.0.0.1; `VITE_FB_AUTH_PORT` and
 *   `VITE_FB_DATABASE_PORT` default to 9099 and 9000.
 */
export function resolveOnlineConfig(env: Readonly<Record<string, unknown>>): OnlineConfigResult {
  const mode = text(env.VITE_FB_MODE);
  if (mode !== 'emulator') {
    return { ok: false, reason: 'VITE_FB_MODE is not "emulator"' };
  }
  const projectId = text(env.VITE_FB_PROJECT_ID);
  if (!DEMO_PROJECT_ID.test(projectId)) {
    return { ok: false, reason: 'VITE_FB_PROJECT_ID must be a demo- project id in emulator mode' };
  }
  const emulatorHost = text(env.VITE_FB_EMULATOR_HOST) || DEFAULT_EMULATOR_HOST;
  if (!HOST_NAME.test(emulatorHost)) {
    return { ok: false, reason: 'VITE_FB_EMULATOR_HOST must be a host name or IPv4 address' };
  }
  const authPort = port(env.VITE_FB_AUTH_PORT, DEFAULT_AUTH_EMULATOR_PORT);
  const databasePort = port(env.VITE_FB_DATABASE_PORT, DEFAULT_DATABASE_EMULATOR_PORT);
  if (authPort === null || databasePort === null) {
    return { ok: false, reason: 'VITE_FB_AUTH_PORT and VITE_FB_DATABASE_PORT must be ports (1-65535)' };
  }
  const namespace = `${projectId}-default-rtdb`;
  return {
    ok: true,
    config: {
      mode: 'emulator',
      projectId,
      apiKey: EMULATOR_API_KEY,
      emulatorHost,
      authPort,
      databasePort,
      namespace,
      databaseURL: `http://${emulatorHost}:${databasePort}?ns=${namespace}`,
    },
  };
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function port(value: unknown, fallback: number): number | null {
  const raw = text(value);
  if (raw === '') return fallback;
  if (!/^\d{1,5}$/.test(raw)) return null;
  const n = Number(raw);
  return n >= 1 && n <= 65535 ? n : null;
}

/** Thrown by getFirebase() when this build has no usable online configuration. */
export class OnlineUnavailableError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(ONLINE_UNAVAILABLE_MESSAGE);
    this.name = 'OnlineUnavailableError';
    this.reason = reason;
  }
}

/** True when this build can go online. Synchronous; loads nothing. */
export function onlineAvailable(): boolean {
  return resolveOnlineConfig(import.meta.env).ok;
}

// ── Lazy SDK ──────────────────────────────────────────────────────────────────

let sdkPromise: Promise<FirebaseSdk> | null = null;

function loadSdk(): Promise<FirebaseSdk> {
  if (!sdkPromise) {
    sdkPromise = Promise.all([
      import('firebase/app'),
      import('firebase/auth'),
      import('firebase/database'),
    ]).then(([app, auth, database]) => ({ app, auth, database }));
    // A failed chunk download must not poison later attempts.
    sdkPromise.catch(() => { sdkPromise = null; });
  }
  return sdkPromise;
}

/** True once anything has asked for the SDK in this page. */
export function isFirebaseLoaded(): boolean {
  return sdkPromise !== null;
}

export interface CreateClientOptions {
  /** Firebase app name; the default app when omitted. Tests use one name per client. */
  readonly name?: string;
  /**
   * 'local' (default) keeps the anonymous uid across reloads (browserLocalPersistence),
   * which rejoin needs. 'memory' is for headless tests.
   */
  readonly persistence?: 'local' | 'memory';
}

/**
 * Loads the SDK and creates an app wired to the emulators. Nothing connects yet:
 * the database connects on first use and Auth only on sign-in.
 * Most code should call getFirebase(); this is the building block, also used by tests.
 */
export async function createFirebaseClient(
  config: OnlineConfig,
  options: CreateClientOptions = {},
): Promise<FirebaseClient> {
  const sdk = await loadSdk();
  const app = sdk.app.initializeApp(
    { apiKey: config.apiKey, projectId: config.projectId, databaseURL: config.databaseURL },
    options.name,
  );
  const auth = sdk.auth.initializeAuth(app, {
    persistence: options.persistence === 'memory'
      ? sdk.auth.inMemoryPersistence
      : sdk.auth.browserLocalPersistence,
  });
  // disableWarnings: the SDK's warning is a fixed banner over the bottom of the page
  // (it would cover the hand). The demo- project check above is the real safeguard.
  sdk.auth.connectAuthEmulator(auth, `http://${config.emulatorHost}:${config.authPort}`, {
    disableWarnings: true,
  });
  const db = sdk.database.getDatabase(app);
  sdk.database.connectDatabaseEmulator(db, config.emulatorHost, config.databasePort);
  return { config, sdk, app, auth, db };
}

/** Deletes the app: closes its database connection (onDisconnect handlers fire) and Auth. */
export async function deleteFirebaseClient(client: FirebaseClient): Promise<void> {
  await client.sdk.app.deleteApp(client.app);
}

// ── The page's client and its connection budget ───────────────────────────────

let client: FirebaseClient | null = null;
let clientPromise: Promise<FirebaseClient> | null = null;

/**
 * The page's Firebase client, created on first call. Rejects with
 * OnlineUnavailableError (without loading anything) when this build has no
 * emulator configuration.
 */
export function getFirebase(): Promise<FirebaseClient> {
  if (clientPromise) return clientPromise;
  const resolved = resolveOnlineConfig(import.meta.env);
  if (!resolved.ok) return Promise.reject(new OnlineUnavailableError(resolved.reason));
  const pending = createFirebaseClient(resolved.config).then((created) => {
    client = created;
    console.info(
      `[scape] online play uses the Firebase emulators at ${created.config.emulatorHost} ` +
      `(auth ${created.config.authPort}, database ${created.config.databasePort}, project ${created.config.projectId})`,
    );
    if (holds === 0) scheduleOffline();
    return created;
  });
  clientPromise = pending;
  pending.catch(() => {
    if (clientPromise === pending) clientPromise = null;
  });
  return pending;
}

let holds = 0;
let offline = false;
let offlineTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Keeps the page's database connection open until the returned function is called.
 *
 * The app shell holds it while an online screen (lobby, match) is mounted. When the
 * last hold is released the connection closes after OFFLINE_GRACE_MS (D2 §5.8: no
 * connection during local Willow games); presence onDisconnect then marks the player
 * offline. Taking a hold again reconnects, and presence re-announces itself.
 * Anything that must stay connected outside those screens (for example a queue
 * entry kept while the player waits in a Willow game) takes its own hold.
 */
export function retainOnline(): () => void {
  holds += 1;
  clearOfflineTimer();
  if (client && offline) {
    client.sdk.database.goOnline(client.db);
    offline = false;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holds -= 1;
    if (holds === 0) scheduleOffline();
  };
}

/** Number of outstanding retainOnline() holds (for diagnostics and tests). */
export function onlineHolds(): number {
  return holds;
}

/** True after the page's connection was closed for lack of holds. */
export function isConnectionReleased(): boolean {
  return offline;
}

function scheduleOffline(): void {
  clearOfflineTimer();
  if (!client) return;
  offlineTimer = setTimeout(() => {
    offlineTimer = null;
    if (holds === 0 && client && !offline) {
      client.sdk.database.goOffline(client.db);
      offline = true;
    }
  }, OFFLINE_GRACE_MS);
}

function clearOfflineTimer(): void {
  if (offlineTimer !== null) {
    clearTimeout(offlineTimer);
    offlineTimer = null;
  }
}
