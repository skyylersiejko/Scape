// A stand-in for the Auth and database servers as account.ts sees them, in one page: not a test file.
//
// It keeps the differences that account.ts depends on:
// - the address is verified on the server first, then in the user object (reload), then in the
//   token (getIdToken(true)), and only the token counts;
// - a write shows up in the page's own listeners before the server has answered, and is taken back
//   when the server refuses it, without a reason;
// - beforeAuthStateChanged runs when the password was right and the user has not changed yet.
import type { User } from 'firebase/auth';
import type { FirebaseClient } from '../../src/net/firebase';
import { SERVER_TS, snapshot } from './fakes';

type Tree = { [key: string]: unknown };
interface Listener { readonly path: string; readonly cb: (snap: ReturnType<typeof snapshot>) => void; readonly fail?: (error: Error) => void }

/** What the rules answer: no reason, as from the real server. */
export const denied = () => Object.assign(new Error('PERMISSION_DENIED: Permission denied'), { code: 'PERMISSION_DENIED' });
export const authError = (code: string, extra: object = {}) => Object.assign(new Error(`Firebase: Error (${code}).`), { code, ...extra });

export interface AccountRecord { uid: string; password: string; verified: boolean }

/** One page with its player. `log` has every call that changes something or asks for a token, in order. */
export class FakeWorld {
  readonly log: string[] = [];
  readonly tree: Tree = {};
  /** The Auth server's accounts, by address. */
  readonly records = new Map<string, AccountRecord>();
  readonly client: FirebaseClient;
  user: FakeUser | null;
  /** Called for every write before it is judged; returns false to refuse it. */
  rule: (writes: Tree) => boolean = () => true;
  /** Called for every single read; returns false to refuse it. */
  mayRead: (path: string) => boolean = () => true;
  /** The next call of this name (an SDK function) fails with this error. */
  readonly failures = new Map<string, unknown[]>();
  /** Holds back the server's answer to the next write until it is called. */
  holdWrite: Promise<void> | null = null;
  /** Listeners on these paths get no first answer, as while the connection is slow: only what is written there later. */
  readonly slow = new Set<string>();
  private readonly listeners = new Set<Listener>();
  private readonly tokenListeners = new Set<(user: User | null) => void>();
  private readonly before = new Set<(user: User | null) => unknown>();

  constructor(user: { uid: string; email?: string; verified?: boolean }) {
    this.user = new FakeUser(this, user.uid, user.email ?? null);
    if (user.email) {
      this.records.set(user.email, { uid: user.uid, password: 'the right one', verified: user.verified ?? false });
      this.user.emailVerified = this.user.token.verified = user.verified ?? false;
    }
    this.client = { config: {}, app: {}, db: {}, auth: this.auth(), sdk: { auth: this.authSdk(), database: this.database() } } as unknown as FirebaseClient;
  }

  fail(name: string, error: unknown): void {
    this.failures.set(name, [...(this.failures.get(name) ?? []), error]);
  }

  private async call(name: string, entry = name): Promise<void> {
    this.log.push(entry);
    const error = this.failures.get(name)?.shift();
    if (error !== undefined) throw error;
  }

  // ── Auth ──

  private auth() {
    const world = this;
    return { get currentUser() { return world.user; } };
  }

  emitToken(): void {
    for (const listener of [...this.tokenListeners]) listener(this.user as unknown as User | null);
  }

  private async switchTo(next: FakeUser | null): Promise<void> {
    try {
      for (const listener of [...this.before]) await listener(next as unknown as User | null);
    } catch {
      throw authError('auth/login-blocked');
    }
    this.user = next;
    this.log.push(`user ${next?.uid ?? 'nobody'}`);
    this.emitToken();
  }

  private authSdk() {
    return {
      onIdTokenChanged: (_auth: unknown, listener: (user: User | null) => void) => {
        this.tokenListeners.add(listener);
        queueMicrotask(() => { if (this.tokenListeners.has(listener)) listener(this.user as unknown as User | null); });
        return () => void this.tokenListeners.delete(listener);
      },
      beforeAuthStateChanged: (_auth: unknown, listener: (user: User | null) => unknown) => {
        this.before.add(listener);
        return () => void this.before.delete(listener);
      },
      EmailAuthProvider: { credential: (email: string, password: string) => ({ email, password }) },
      linkWithCredential: async (user: FakeUser, { email, password }: { email: string; password: string }) => {
        await this.call('linkWithCredential', 'link');
        if (this.records.has(email)) throw authError('auth/email-already-in-use', { customData: { email } });
        this.records.set(email, { uid: user.uid, password, verified: false });
        user.email = email;
        user.isAnonymous = false;
        user.token.provider = 'password';
        this.emitToken();
      },
      sendEmailVerification: () => this.call('sendEmailVerification', 'mail verify'),
      sendPasswordResetEmail: async (_auth: unknown, email: string) => {
        await this.call('sendPasswordResetEmail', 'mail reset');
        if (!this.records.has(email)) throw authError('auth/user-not-found');
      },
      signInWithEmailAndPassword: async (_auth: unknown, email: string, password: string) => {
        await this.call('signInWithEmailAndPassword', 'password');
        const record = this.records.get(email);
        if (!record) throw authError('auth/user-not-found');
        if (record.password !== password) throw authError('auth/wrong-password', { customData: { email } });
        const user = new FakeUser(this, record.uid, email);
        user.emailVerified = user.token.verified = record.verified;
        await this.switchTo(user);
      },
      signOut: async () => {
        await this.call('signOut', 'sign out');
        await this.switchTo(null);
      },
    };
  }

  // ── Database ──

  value(path: string): unknown {
    let node: unknown = this.tree;
    for (const key of path.split('/')) node = (node as Tree | null | undefined)?.[key] ?? null;
    return node ?? null;
  }

  /** Writes as the server does, and tells the listeners. */
  put(writes: Tree): void {
    for (const [path, value] of Object.entries(writes)) {
      const keys = path.split('/');
      const last = keys.pop()!;
      let node: Tree = this.tree;
      for (const key of keys) node = (node[key] ??= {}) as Tree;
      if (value === null) delete node[last];
      else node[last] = structuredClone(value); // the caller's own object stays as it is
    }
    for (const { path, cb } of [...this.listeners]) {
      if (Object.keys(writes).some((at) => at === path || at.startsWith(`${path}/`) || path.startsWith(`${at}/`))) cb(snapshot(this.value(path)));
    }
  }

  private async write(name: string, writes: Tree): Promise<void> {
    this.log.push(`${name} ${Object.keys(writes).join(' ')}`);
    const before = Object.fromEntries(Object.keys(writes).map((path) => [path, this.value(path)]));
    const hold = this.holdWrite;
    this.holdWrite = null;
    this.put(writes); // the page sees its own write at once
    const ok = this.rule(writes);
    await hold;
    if (ok) return;
    const now = Object.fromEntries(Object.keys(writes).map((path) => [path, this.taken[path] ?? before[path]]));
    this.put(now);
    throw denied();
  }
  /** What somebody else wrote meanwhile: shown once our own refused write is taken back. */
  taken: Tree = {};

  listenerCount(path: string): number {
    return [...this.listeners].filter((listener) => listener.path === path).length;
  }
  failListener(path: string): void {
    for (const listener of [...this.listeners]) if (listener.path === path) listener.fail?.(denied());
  }

  private database() {
    const at = (ref: { path: string }, child: string) => (ref.path === '' ? child : `${ref.path}/${child}`);
    return {
      ref: (_db: unknown, path = '') => ({ path }),
      serverTimestamp: () => SERVER_TS,
      get: async (ref: { path: string }) => {
        const error = this.failures.get(`get ${ref.path}`)?.shift();
        if (error !== undefined) throw error;
        if (!this.mayRead(ref.path)) throw new Error('Permission denied'); // a refused read has no code
        return snapshot(this.value(ref.path));
      },
      onValue: (ref: { path: string }, cb: Listener['cb'], fail?: Listener['fail']) => {
        const listener = { path: ref.path, cb, fail };
        this.listeners.add(listener);
        queueMicrotask(() => { if (this.listeners.has(listener) && !this.slow.has(ref.path)) cb(snapshot(this.value(ref.path))); });
        return () => void this.listeners.delete(listener);
      },
      update: (ref: { path: string }, writes: Tree) =>
        this.write('update', Object.fromEntries(Object.entries(writes).map(([key, value]) => [at(ref, key), value]))),
      set: (ref: { path: string }, value: unknown) => this.write('set', { [ref.path]: value }),
      remove: (ref: { path: string }) => this.write('remove', { [ref.path]: null }),
      onDisconnect: (ref: { path: string }) => ({
        update: async () => { this.log.push(`arm ${ref.path}`); },
        cancel: async () => { this.log.push(`disarm ${ref.path}`); },
      }),
      goOffline: () => { this.log.push('offline'); },
    };
  }
}

export class FakeUser {
  isAnonymous: boolean;
  emailVerified = false;
  readonly token: { provider: string; verified: boolean };
  constructor(private readonly world: FakeWorld, readonly uid: string, public email: string | null) {
    this.isAnonymous = email === null;
    this.token = { provider: email === null ? 'anonymous' : 'password', verified: false };
  }
  async reload(): Promise<void> {
    this.world.log.push('reload user');
    const error = this.world.failures.get('reload')?.shift();
    if (error !== undefined) throw error;
    if (this.email !== null) this.emailVerified = this.world.records.get(this.email)?.verified ?? false;
  }
  async getIdToken(force = false): Promise<string> {
    if (!force) return 'token';
    this.world.log.push('new token');
    const error = this.world.failures.get('getIdToken')?.shift();
    if (error !== undefined) throw error;
    if (this.email !== null) this.token.verified = this.world.records.get(this.email)?.verified ?? false;
    this.world.emitToken();
    return 'token';
  }
  async getIdTokenResult(): Promise<{ claims: { email_verified: boolean }; signInProvider: string }> {
    return { claims: { email_verified: this.token.verified }, signInProvider: this.token.provider };
  }
}
