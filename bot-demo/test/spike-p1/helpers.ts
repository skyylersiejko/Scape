// Shared helpers for the Phase 1 rules spike (PLAN §5). Same approach as
// test/spike/helpers.ts: every check loads its own rules into its own namespace
// of the local emulator, seeds data as the owner over REST, and writes with the
// real SDK. Namespaces are demo-scape-p1-spike-<check>.
//
// The emulator addresses come only from the environment. There is no default on
// purpose: another project's suite listens on the SDK's default ports.
import { setTimeout as sleep } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { deleteApp, initializeApp, setLogLevel, type FirebaseApp } from 'firebase/app';
import { connectAuthEmulator, getAuth, getIdTokenResult, type Auth, type User } from 'firebase/auth';
import { connectDatabaseEmulator, getDatabase, ref, set, update, type Database } from 'firebase/database';

export { sleep };

export const DB_EMU = process.env.FIREBASE_DATABASE_EMULATOR_HOST ?? '';
export const AUTH_EMU = process.env.FIREBASE_AUTH_EMULATOR_HOST ?? '';
export const PROJECT = 'demo-scape-p1-spike';
export const TS = Object.freeze({ '.sv': 'timestamp' });
/** Client-clock offset for deny cases: never a bare Date.now(). */
export const SKEW = 1000;

// The SDK logs every permission_denied as a warning; the deny cases expect them.
setLogLevel('error');

export const nsFor = (check: string): string => `${PROJECT}-${check}`;

// ---------------------------------------------------------------------------
// Owner access over REST (bypasses the rules)

const dbUrl = (ns: string, path: string): string => {
  const p = path.replace(/^\/+|\/+$/g, '');
  return `http://${DB_EMU}/${p}${p ? '/' : ''}.json?ns=${ns}`;
};
async function owner(ns: string, method: string, path: string, body?: unknown): Promise<any> {
  const res = await fetch(dbUrl(ns, path), {
    method,
    headers: { Authorization: 'Bearer owner' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`owner ${method} ${path}: ${res.status} ${await res.text()}`);
  return res.json();
}

/** PUT rules into one namespace and return the emulator's answer. */
export async function putRules(ns: string, rules: string): Promise<{ ok: boolean; status: number; body: string }> {
  if (Buffer.byteLength(rules) > 256 * 1024) throw new Error('refusing to upload rules over 256 KiB');
  const res = await fetch(`http://${DB_EMU}/.settings/rules.json?ns=${ns}`, {
    method: 'PUT',
    headers: { Authorization: 'Bearer owner' },
    body: rules,
  });
  return { ok: res.ok, status: res.status, body: await res.text() };
}

export interface Space {
  readonly ns: string;
  put(path: string, value: unknown): Promise<void>;
  patch(updates: Record<string, unknown>): Promise<void>;
  get(path: string): Promise<any>;
  rules(text: string): Promise<void>;
  /** A client with a synthetic token. */
  as(uid: string, claims?: Record<string, unknown>): Client;
  guest(uid: string): Client;
  account(uid: string, o?: { email?: string; verified?: boolean }): Client;
  close(): Promise<void>;
}

export interface Client {
  readonly app: FirebaseApp;
  readonly db: Database;
  /** Root multi-path update. */
  update(updates: Record<string, unknown>): Promise<Outcome>;
  set(path: string, value: unknown): Promise<Outcome>;
  close(): Promise<void>;
}

export type Outcome = 'ok' | 'denied';
/** The last error text seen by outcome(), for the verdict's "exact error". */
export let lastError = '';

/** 'ok' or 'denied' (permission_denied); any other error is rethrown. */
export async function outcome(p: Promise<unknown>): Promise<Outcome> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    const msg = String((e as { message?: string })?.message ?? e);
    if (/permission.denied/i.test(msg)) {
      lastError = msg;
      return 'denied';
    }
    throw e;
  }
}

let appSeq = 0;
const openApps = new Set<FirebaseApp>();

function wrap(app: FirebaseApp, db: Database): Client {
  return {
    app,
    db,
    update: (updates) => outcome(update(ref(db), updates)),
    set: (path, value) => outcome(set(ref(db, path), value)),
    close: async () => {
      if (openApps.delete(app)) await deleteApp(app);
    },
  };
}

/** Opens one namespace: loads the rules, then clears the data. */
export async function openSpace(check: string, rules: string): Promise<Space> {
  const ns = nsFor(check);
  const [host, port] = DB_EMU.split(':');
  const cache = new Map<string, Client>();
  const client = (uid: string, claims: Record<string, unknown>): Client => {
    const key = `${uid}|${JSON.stringify(claims)}`;
    const hit = cache.get(key);
    if (hit && openApps.has(hit.app)) return hit;
    const app = initializeApp({ projectId: PROJECT, databaseURL: `http://${DB_EMU}?ns=${ns}` }, `p1-${check}-${uid}-${++appSeq}`);
    openApps.add(app);
    const db = getDatabase(app);
    connectDatabaseEmulator(db, host, Number(port), { mockUserToken: { sub: uid, ...claims } });
    const c = wrap(app, db);
    cache.set(key, c);
    return c;
  };
  const space: Space = {
    ns,
    put: async (path, value) => void (await owner(ns, 'PUT', path, value)),
    patch: async (updates) => void (await owner(ns, 'PATCH', '', updates)),
    get: (path) => owner(ns, 'GET', path),
    rules: async (text) => {
      const r = await putRules(ns, text);
      if (!r.ok) throw new Error(`rules rejected (${r.status}): ${r.body.slice(0, 2000)}`);
    },
    as: (uid, claims = {}) => client(uid, claims),
    guest: (uid) => client(uid, { firebase: { sign_in_provider: 'anonymous' } }),
    account: (uid, o = {}) =>
      client(uid, {
        firebase: { sign_in_provider: 'password' },
        email: o.email ?? `${uid.toLowerCase()}@test.invalid`,
        email_verified: o.verified ?? true,
      }),
    close: closeAll,
  };
  await space.rules(rules);
  await space.put('', null);
  return space;
}

export async function closeAll(): Promise<void> {
  const apps = [...openApps];
  openApps.clear();
  await Promise.all(apps.map((a) => deleteApp(a).catch(() => undefined)));
}

// ---------------------------------------------------------------------------
// Real Auth-emulator users

export const PASSWORD = 'spike-pw-123456';
const RUN = randomUUID().slice(0, 8);
let mailSeq = 0;
/** spike-<n>@test.invalid, unique per run (AGENT-RULES: <agent>-<n>@test.invalid). */
export const newEmail = (tail = ''): string => `spike-${RUN}${String(++mailSeq).padStart(2, '0')}${tail}@test.invalid`;

export interface RealClient extends Client {
  readonly auth: Auth;
}
const users = new Map<string, string>(); // uid -> project (the token's aud)

export function realClient(ns: string, name: string): RealClient {
  const app = initializeApp({ apiKey: 'demo-key', projectId: PROJECT, databaseURL: `http://${DB_EMU}?ns=${ns}` }, `p1-real-${name}-${randomUUID()}`);
  openApps.add(app);
  const auth = getAuth(app);
  connectAuthEmulator(auth, `http://${AUTH_EMU}`, { disableWarnings: true });
  const db = getDatabase(app);
  const [host, port] = DB_EMU.split(':');
  connectDatabaseEmulator(db, host, Number(port));
  return { ...wrap(app, db), auth };
}

/** Remembers a user this run created, so that cleanup deletes exactly these. */
export async function track(user: User): Promise<string> {
  const aud = String((await getIdTokenResult(user)).claims.aud);
  users.set(user.uid, aud);
  return aud;
}

export function authAdmin(project: string, op: string, body: object): Promise<Response> {
  return fetch(`http://${AUTH_EMU}/identitytoolkit.googleapis.com/v1/projects/${project}/accounts:${op}`, {
    method: 'POST',
    headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/** Deletes this run's own users, one by one, by uid. Never the delete-all endpoint. */
export async function deleteTrackedUsers(): Promise<number> {
  let n = 0;
  for (const [uid, project] of users) {
    const res = await authAdmin(project, 'delete', { localId: uid });
    if (res.ok) n++;
    users.delete(uid);
  }
  return n;
}

export interface OobCode {
  email: string;
  requestType: string;
  oobCode: string;
  oobLink: string;
}
/** The out-of-band codes the Auth emulator would have mailed to one of our own addresses. */
export async function oobCodesFor(project: string, email: string): Promise<OobCode[]> {
  const res = await fetch(`http://${AUTH_EMU}/emulator/v1/projects/${project}/oobCodes`);
  const all = ((await res.json()) as { oobCodes?: OobCode[] }).oobCodes ?? [];
  return all.filter((c) => c.email === email);
}

// ---------------------------------------------------------------------------

/** Polls fn until it returns something other than undefined, or throws after timeoutMs. */
export async function waitFor<T>(fn: () => Promise<T | undefined>, timeoutMs = 10_000, stepMs = 50): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error(`waitFor: timed out after ${timeoutMs} ms`);
    await sleep(stepMs);
  }
}

/** Sleeps until the server clock is at least `ms` past `at` (same machine, so Date.now() is it). */
export async function waitPast(at: number, ms: number, margin = 150): Promise<void> {
  const wait = at + ms + margin - Date.now();
  if (wait > 0) await sleep(wait);
}

export const ago = (ms: number): number => Date.now() - ms;
export const DAY_MS = 86_400_000;
export const utcDay = (ms = Date.now()): number => Math.floor(ms / DAY_MS);
/** Keeps day-number tests clear of 00:00 UTC. */
export async function awayFromMidnight(spanMs = 20_000): Promise<void> {
  const left = DAY_MS - (Date.now() % DAY_MS);
  if (left < spanMs) await sleep(left + 500);
}

let uidSeq = 0;
export const newUid = (name: string): string => `${name}${++uidSeq}`;
let midSeq = 0;
export const newMid = (): string => `-Mp1spike${String(++midSeq).padStart(11, '0')}`;

/** p50, p95 and max of a list of milliseconds, for the timing lines. */
export function stats(xs: number[]): string {
  const s = [...xs].sort((x, y) => x - y);
  const q = (f: number) => s[Math.min(s.length - 1, Math.floor(f * s.length))];
  return `n=${s.length} median ${q(0.5).toFixed(1)} ms, p95 ${q(0.95).toFixed(1)} ms, max ${s[s.length - 1].toFixed(1)} ms`;
}
