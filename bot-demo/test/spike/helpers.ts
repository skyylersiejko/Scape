// Shared helpers for the Phase 0 rules spike (T0 checks, D2 §8).
// Every check loads its own rules file from tools/rules/spike into its own
// RTDB emulator namespace (demo-scape-spike-<check>-default-rtdb), so the
// suites can run in parallel without touching anyone else's data.
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { deleteApp, initializeApp, setLogLevel, type FirebaseApp } from 'firebase/app';
import { connectDatabaseEmulator, getDatabase, type Database } from 'firebase/database';

export { sleep };

/** host:port of the RTDB emulator, or '' (suites skip themselves). */
export const DB_EMU = process.env.FIREBASE_DATABASE_EMULATOR_HOST ?? '';
/** host:port of the Auth emulator, or ''. */
export const AUTH_EMU = process.env.FIREBASE_AUTH_EMULATOR_HOST ?? '';
export const PROJECT = 'demo-scape-spike';

// The SDK logs every permission_denied as a warning; the deny cases are expected.
setLogLevel('error');

export const nsFor = (check: string): string => `${PROJECT}-${check}-default-rtdb`;

export function rulesText(file: string): string {
  return readFileSync(new URL(`../../tools/rules/spike/${file}`, import.meta.url), 'utf8');
}

function dbUrl(ns: string, path: string): string {
  const p = path.replace(/^\/+|\/+$/g, '');
  return `http://${DB_EMU}/${p}${p ? '/' : ''}.json?ns=${ns}`;
}

/** PUT a rules document into one namespace; returns the emulator's answer. */
export async function putRules(ns: string, rules: string): Promise<{ ok: boolean; status: number; body: string }> {
  const res = await fetch(`http://${DB_EMU}/.settings/rules.json?ns=${ns}`, {
    method: 'PUT',
    headers: { Authorization: 'Bearer owner' },
    body: rules,
  });
  return { ok: res.ok, status: res.status, body: await res.text() };
}

export async function loadRules(ns: string, file: string): Promise<void> {
  const r = await putRules(ns, rulesText(file));
  if (!r.ok) throw new Error(`rules ${file} rejected (${r.status}): ${r.body}`);
}

/** Owner write (bypasses rules). */
export async function adminSet(ns: string, path: string, value: unknown): Promise<void> {
  const res = await fetch(dbUrl(ns, path), {
    method: 'PUT',
    headers: { Authorization: 'Bearer owner' },
    body: JSON.stringify(value),
  });
  if (!res.ok) throw new Error(`adminSet ${path}: ${res.status} ${await res.text()}`);
}

/** Owner read (bypasses rules), raw REST JSON. */
export async function adminGet(ns: string, path: string): Promise<any> {
  const res = await fetch(dbUrl(ns, path), { headers: { Authorization: 'Bearer owner' } });
  if (!res.ok) throw new Error(`adminGet ${path}: ${res.status} ${await res.text()}`);
  return res.json();
}

export const clearNs = (ns: string): Promise<void> => adminSet(ns, '', null);

export interface Client {
  app: FirebaseApp;
  db: Database;
  close(): Promise<void>;
}

let appSeq = 0;
const openApps = new Set<FirebaseApp>();

/**
 * A modular-SDK client on one namespace, signed in with a synthetic emulator
 * token (the same mechanism @firebase/rules-unit-testing uses). `claims` are
 * merged into the token, e.g. { firebase: { sign_in_provider: 'anonymous' } }.
 */
export function dbClient(ns: string, uid?: string, claims: Record<string, unknown> = {}): Client {
  const app = initializeApp(
    { projectId: PROJECT, databaseURL: `http://${DB_EMU}?ns=${ns}` },
    `spike-${ns}-${uid ?? 'unauth'}-${++appSeq}`,
  );
  openApps.add(app);
  const db = getDatabase(app);
  const [host, port] = DB_EMU.split(':');
  connectDatabaseEmulator(db, host, Number(port), uid ? { mockUserToken: { sub: uid, ...claims } } : undefined);
  return {
    app,
    db,
    close: async () => {
      if (openApps.delete(app)) await deleteApp(app);
    },
  };
}

export async function closeAll(): Promise<void> {
  const apps = [...openApps];
  openApps.clear();
  await Promise.all(apps.map((a) => deleteApp(a).catch(() => undefined)));
}

export type Outcome = 'ok' | 'denied';

/** Resolves 'ok' or 'denied' (permission_denied); any other error is rethrown. */
export async function outcome(p: Promise<unknown>): Promise<Outcome> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    const msg = String((e as { message?: string })?.message ?? e);
    if (/permission.denied/i.test(msg)) return 'denied';
    throw e;
  }
}

/** Polls fn until it returns something other than undefined, or throws after timeoutMs. */
export async function waitFor<T>(fn: () => Promise<T | undefined>, timeoutMs: number, stepMs = 100): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error(`waitFor timed out after ${timeoutMs} ms`);
    await sleep(stepMs);
  }
}
