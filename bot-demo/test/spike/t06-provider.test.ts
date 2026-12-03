// T0-6 (D2 §3.1, §3.3(c)): auth.token.firebase.sign_in_provider and
// auth.token.email_verified as the RTDB rules see them, for synthetic tokens
// (@firebase/rules-unit-testing 6) and for real Auth-emulator tokens: anonymous,
// email/password, and anonymous -> linkWithCredential(email) -> getIdToken(true).
// Rules: tools/rules/spike/t06-provider.rules.json
//
// Note: the Auth emulator maps every API-key (SDK) request to its default
// project (`demo-scape` for the shared suite), whatever projectId the app uses.
// These tests read the project from the token's `aud` and delete their users.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertFails, assertSucceeds, initializeTestEnvironment, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { deleteApp, initializeApp, type FirebaseApp } from 'firebase/app';
import {
  connectAuthEmulator,
  createUserWithEmailAndPassword,
  EmailAuthProvider,
  getAuth,
  getIdTokenResult,
  linkWithCredential,
  signInAnonymously,
} from 'firebase/auth';
import { connectDatabaseEmulator, getDatabase, ref, set, type Database } from 'firebase/database';
import { AUTH_EMU, clearNs, DB_EMU, loadRules, nsFor, outcome, PROJECT, sleep, type Outcome } from './helpers';

const NS = nsFor('t06');
const PASSWORD = 'spike-pw-123456';

beforeAll(async () => {
  if (!DB_EMU) return;
  await loadRules(NS, 't06-provider.rules.json');
  await clearNs(NS);
});

describe.skipIf(!DB_EMU)('T0-6 synthetic tokens (@firebase/rules-unit-testing 6 authenticatedContext)', () => {
  let env: RulesTestEnvironment;
  const url = `http://${DB_EMU}?ns=${NS}`;

  beforeAll(async () => {
    const [host, port] = DB_EMU.split(':');
    env = await initializeTestEnvironment({ projectId: PROJECT, database: { host, port: Number(port) } });
  });
  afterAll(() => env.cleanup());

  it("allowed/denied: { firebase: { sign_in_provider: 'anonymous' } } is a guest", async () => {
    const db = env.authenticatedContext('guest1', { firebase: { sign_in_provider: 'anonymous' } }).database(url);
    await assertSucceeds(db.ref('anonOnly/guest1').set(true));
    await assertFails(db.ref('pwOnly/guest1').set(true));
    await assertFails(db.ref('notGuest/guest1').set(true));
    await assertFails(db.ref('verified/guest1').set(true));
    await assertFails(db.ref('hasEmail/guest1').set(true));
  });

  it("allowed/denied: { firebase: { sign_in_provider: 'password' }, email, email_verified: true }", async () => {
    const db = env
      .authenticatedContext('alice', {
        firebase: { sign_in_provider: 'password' },
        email: 'alice@spike.test',
        email_verified: true,
      })
      .database(url);
    await assertSucceeds(db.ref('pwOnly/alice').set(true));
    await assertSucceeds(db.ref('notGuest/alice').set(true));
    await assertSucceeds(db.ref('verified/alice').set(true));
    await assertSucceeds(db.ref('hasEmail/alice').set(true));
    await assertFails(db.ref('anonOnly/alice').set(true));
    await assertFails(db.ref('pwOnly/bob').set(true));
  });

  it("default authenticatedContext token has sign_in_provider 'custom' (not a guest)", async () => {
    const db = env.authenticatedContext('carol').database(url);
    await assertSucceeds(db.ref('echo/carol').set({ p: 'custom' }));
    await assertFails(db.ref('echo/carol').set({ p: 'anonymous' }));
    await assertSucceeds(db.ref('notGuest/carol').set(true));
  });
});

describe.skipIf(!DB_EMU || !AUTH_EMU)('T0-6 real tokens from the Auth emulator (firebase 13 JS SDK)', () => {
  const apps: FirebaseApp[] = [];
  const users: { uid: string; aud: string }[] = [];

  function realClient(name: string) {
    const app = initializeApp(
      { apiKey: 'demo-key', projectId: PROJECT, databaseURL: `http://${DB_EMU}?ns=${NS}` },
      `t06-${name}-${randomUUID()}`,
    );
    apps.push(app);
    const auth = getAuth(app);
    connectAuthEmulator(auth, `http://${AUTH_EMU}`, { disableWarnings: true });
    const db = getDatabase(app);
    const [host, port] = DB_EMU.split(':');
    connectDatabaseEmulator(db, host, Number(port));
    return { auth, db };
  }
  const w = (db: Database, path: string) => outcome(set(ref(db, path), true));
  /** Retries a write until the live RTDB connection carries the new token. */
  async function eventually(db: Database, path: string, ms = 5000): Promise<{ r: Outcome; tries: number; ms: number }> {
    const t0 = Date.now();
    let tries = 0;
    let r: Outcome = 'denied';
    while (Date.now() - t0 < ms) {
      tries++;
      r = await w(db, path);
      if (r === 'ok') break;
      await sleep(50);
    }
    return { r, tries, ms: Date.now() - t0 };
  }
  const adminAuth = (aud: string, op: string, body: object) =>
    fetch(`http://${AUTH_EMU}/identitytoolkit.googleapis.com/v1/projects/${aud}/accounts:${op}`, {
      method: 'POST',
      headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

  afterAll(async () => {
    for (const u of users) await adminAuth(u.aud, 'delete', { localId: u.uid }).catch(() => undefined);
    await Promise.all(apps.map((a) => deleteApp(a).catch(() => undefined)));
  });

  it("anonymous sign-in: sign_in_provider 'anonymous' in the token and in rules; no email_verified claim", async () => {
    const { auth, db } = realClient('anon');
    const { user } = await signInAnonymously(auth);
    const tok = await getIdTokenResult(user);
    users.push({ uid: user.uid, aud: String(tok.claims.aud) });
    console.log(`[T0-6] anonymous: aud=${tok.claims.aud} provider=${tok.signInProvider} email_verified=${tok.claims.email_verified}`);
    expect(tok.signInProvider).toBe('anonymous');
    expect(tok.claims.email_verified).toBeUndefined();
    expect(await w(db, `anonOnly/${user.uid}`)).toBe('ok');
    expect(await w(db, `pwOnly/${user.uid}`)).toBe('denied');
    expect(await w(db, `notGuest/${user.uid}`)).toBe('denied');
  });

  it("linkWithCredential(email) + getIdToken(true): same uid, provider 'password', email_verified false, seen by rules on the live connection", async () => {
    const { auth, db } = realClient('link');
    const { user } = await signInAnonymously(auth);
    const uid = user.uid;
    const aud = String((await getIdTokenResult(user)).claims.aud);
    users.push({ uid, aud });
    expect(await w(db, `anonOnly/${uid}`)).toBe('ok');

    const email = `spike-${randomUUID()}@spike.test`;
    const linked = await linkWithCredential(user, EmailAuthProvider.credential(email, PASSWORD));
    expect(linked.user.uid).toBe(uid);
    const noForce = await getIdTokenResult(linked.user);
    const firstTry = await w(db, `notGuest/${uid}`); // before any forced refresh

    await linked.user.getIdToken(true);
    const tok = await getIdTokenResult(linked.user);
    const seen = await eventually(db, `notGuest/${uid}`);
    console.log(
      `[T0-6] link: provider before force=${noForce.signInProvider}, after force=${tok.signInProvider}; ` +
        `email_verified=${tok.claims.email_verified}; identities=${JSON.stringify((tok.claims.firebase as { identities?: unknown })?.identities)}; ` +
        `notGuest write right after link=${firstTry}; after getIdToken(true): ${seen.r} in ${seen.tries} tries/${seen.ms} ms`,
    );
    expect(tok.claims.user_id ?? tok.claims.sub).toBe(uid);
    expect(tok.signInProvider).toBe('password');
    expect(tok.claims.email_verified).toBe(false);
    expect(tok.claims.email).toBe(email);
    expect(seen.r).toBe('ok');
    expect(await w(db, `pwOnly/${uid}`)).toBe('ok');
    expect(await w(db, `hasEmail/${uid}`)).toBe('ok');
    expect(await w(db, `anonOnly/${uid}`)).toBe('denied');
    expect(await w(db, `verified/${uid}`)).toBe('denied');
  }, 20_000);

  it("email/password sign-up: 'password', email_verified false; true after verification + getIdToken(true)", async () => {
    const { auth, db } = realClient('pw');
    const email = `spike-${randomUUID()}@spike.test`;
    const { user } = await createUserWithEmailAndPassword(auth, email, PASSWORD);
    const tok = await getIdTokenResult(user);
    const aud = String(tok.claims.aud);
    users.push({ uid: user.uid, aud });
    expect(tok.signInProvider).toBe('password');
    expect(tok.claims.email_verified).toBe(false);
    expect(await w(db, `pwOnly/${user.uid}`)).toBe('ok');
    expect(await w(db, `verified/${user.uid}`)).toBe('denied');

    const res = await adminAuth(aud, 'update', { localId: user.uid, emailVerified: true });
    expect(res.ok).toBe(true);
    await user.getIdToken(true);
    expect((await getIdTokenResult(user)).claims.email_verified).toBe(true);
    const seen = await eventually(db, `verified/${user.uid}`);
    console.log(`[T0-6] verified: rules saw email_verified=true after ${seen.tries} tries/${seen.ms} ms`);
    expect(seen.r).toBe('ok');
  }, 20_000);
});
