// One small Realtime Database with any number of pages on it, for the chat tests. Not a test file.
//
// It keeps what the chats depend on:
// - a page sees its own update at once, with its own idea of the time, until the server has
//   answered; a refused update is taken back, and no reason is given;
// - an update counts whole or not at all, and the rules (a function of the test) see the database
//   before and after it;
// - an answer can get lost with the connection: then the page sends the update again;
// - a query's listener that loses its permission goes silent, without an error, for good, and
//   get() of that query answers from its old copy (VERDICT-P1 B4);
// - everything takes LATENCY_MS each way, so two pages can really ask at the same time.
// Use it with vi.useFakeTimers() and settle().
import { vi } from 'vitest';
import type { OnlineContext } from '../../src/main';
import { emailKey, utcDay, type ConfigLimits } from '../../src/net/contract';
import type { FirebaseClient } from '../../src/net/firebase';
import { RINGS, SANCTION_FOREVER, isSlowMode, premiumPath, type Rings } from '../../src/net/social-contract';
import { fakePresence, type FakePresence } from '../screens/lobby-fakes';
import { FakeWorld, denied } from './account-fakes';
import { SERVER_TS, serverValue, snapshot } from './fakes';

type Json = Record<string, unknown>;
export type Updates = Json;
export type Read = (path: string) => any;

/** The server's clock is this far ahead of the computer's. The pages know it. */
export const CLOCK_AHEAD_MS = 5_000;
export const LATENCY_MS = 20;

/** One update on its way to the rules. `root` reads the database before it, `next` after it. */
export interface Asked {
  readonly uid: string;
  readonly updates: Updates;
  readonly root: Read;
  readonly next: Read;
  readonly now: number;
}

function valueAt(tree: unknown, path: string): unknown {
  let node = tree;
  for (const key of path.split('/')) if (key !== '') node = (node as Json | null | undefined)?.[key] ?? null;
  return node ?? null;
}

/** A new tree with the updates in it. Empty parents go, as in the database. */
function updated(tree: Json, updates: Updates, now: number): Json {
  const out = structuredClone(tree);
  for (const [path, value] of Object.entries(updates)) {
    const keys = path.split('/');
    const parents: Json[] = [out];
    for (const key of keys.slice(0, -1)) parents.push((parents.at(-1)![key] ??= {}) as Json);
    const [parent, last] = [parents.at(-1)!, keys.at(-1)!];
    if (value === null) delete parent[last];
    else parent[last] = serverValue(value, parent[last], now);
    for (let i = keys.length - 2; i >= 0; i--) if (Object.keys(parents[i + 1]).length === 0) delete parents[i][keys[i]];
  }
  return out;
}

export class FakeServer {
  tree: Json = {};
  readonly pages: FakePage[] = [];
  /** Every update the server has been asked for, in order, with its answer. */
  readonly asked: Array<Asked & { readonly ok: boolean }> = [];
  /** False refuses the update. */
  rule: (asked: Asked) => boolean = () => true;
  mayRead: (path: string, uid: string) => boolean = () => true;

  now(): number {
    return Date.now() + CLOCK_AHEAD_MS;
  }
  value(path: string): any {
    return valueAt(this.tree, path);
  }
  /** What the owner, or somebody who is not on a page of the test, writes. */
  put(updates: Updates): void {
    this.tree = updated(this.tree, updates, this.now());
    for (const page of this.pages) page.hear();
  }
  judge(uid: string, updates: Updates): boolean {
    const now = this.now();
    const before = this.tree;
    const after = updated(before, updates, now);
    const asked: Asked = { uid, updates, now, root: (path) => valueAt(before, path), next: (path) => valueAt(after, path) };
    const ok = this.rule(asked);
    this.asked.push({ ...asked, ok });
    if (ok) this.tree = after;
    return ok;
  }
}

interface Target {
  readonly path: string;
  readonly query?: readonly Constraint[];
}
type Constraint = readonly [kind: 'orderByChild' | 'limitToLast' | 'limitToFirst' | 'endAt' | 'startAt' | 'equalTo', value: any];

/** What the server keeps for everybody on a page who listens to the same thing. */
interface Listen {
  readonly target: Target;
  /** It lost its permission, or its connection: it hears nothing any more. */
  dead: boolean;
  /** The server's data as last heard; undefined before its first answer. */
  remote: unknown;
  readonly calls: Set<{ readonly cb: (snap: ReturnType<typeof snapshot>) => void; readonly fail?: (error: Error) => void; last: string | null }>;
}

const keyOf = (target: Target): string => JSON.stringify([target.path, target.query ?? null]);

function select(value: unknown, query: Target['query']): unknown {
  if (!query || value === null || typeof value !== 'object') return value;
  const by = query.find(([kind]) => kind === 'orderByChild')?.[1] as string;
  let rows = Object.entries(value as Record<string, Json>).sort(([, a], [, b]) => (a[by] as number) - (b[by] as number));
  for (const [kind, arg] of query) {
    if (kind === 'endAt') rows = rows.filter(([, row]) => (row[by] as number) <= arg);
    if (kind === 'startAt') rows = rows.filter(([, row]) => (row[by] as number) >= arg);
    if (kind === 'equalTo') rows = rows.filter(([, row]) => row[by] === arg);
    if (kind === 'limitToLast') rows = rows.slice(-arg);
    if (kind === 'limitToFirst') rows = rows.slice(0, arg);
  }
  return rows.length > 0 ? Object.fromEntries(rows) : null;
}

/** One player's open page, with its connection. */
export class FakePage {
  readonly client: FirebaseClient;
  readonly presence: FakePresence;
  readonly navigate = vi.fn();
  readonly ctx: OnlineContext;
  readonly world: FakeWorld;
  /** Reads and writes the page has made, in order: "get chat/g/h", "update chat/g/h …", "listen …", "off …". */
  readonly log: string[] = [];
  /** The next answers to updates get lost: the server has acted, and the connection drops. */
  loseAnswers = 0;
  /** How far this page's idea of the server's time lags behind it. */
  clockBehindMs = 0;
  /** The next reads of this path fail. */
  readonly failReads = new Map<string, Error>();
  private readonly listens = new Map<string, Listen>();
  private readonly own: Array<{ readonly updates: Updates; readonly at: number; readonly send: () => void }> = [];
  private connected = true;

  constructor(private readonly server: FakeServer, readonly uid: string, account?: { email: string; verified?: boolean }) {
    this.world = new FakeWorld({ uid, ...account });
    const { sdk, auth } = this.world.client;
    this.client = { config: {}, app: {}, db: {}, auth, sdk: { auth: sdk.auth, database: this.database() } } as unknown as FirebaseClient;
    this.presence = fakePresence(uid, 'Guest-1314');
    this.presence.setConnected(true);
    this.ctx = { client: this.client, uid, name: 'Guest-1314', presence: this.presence, serverNow: () => server.now() - this.clockBehindMs, navigate: this.navigate };
    server.pages.push(this);
  }

  /** The connection goes and comes back. Updates without an answer are sent again, as the SDK does. */
  setConnected(connected: boolean): void {
    this.connected = connected;
    if (connected) {
      for (const listen of this.listens.values()) this.start(listen);
      for (const { send } of [...this.own]) send();
    }
    this.presence.setConnected(connected);
  }

  /**
   * A change of the server's data in the page's own copy alone: when a connection ends, the SDK plays
   * there at once what was armed with onDisconnect(), whatever the server has done meanwhile.
   */
  playAlone(updates: Updates): void {
    for (const listen of [...this.listens.values()]) {
      if (listen.remote === undefined) continue;
      const { path, query } = listen.target;
      const tree = updated({ v: {} }, { [`v/${path}`]: listen.remote ?? null }, 0);
      listen.remote = select(valueAt(updated(tree, Object.fromEntries(Object.entries(updates).map(([at, value]) => [`v/${at}`, value])), 0), `v/${path}`), query);
      this.tell(listen);
    }
  }

  listening(path: string): number {
    return [...this.listens.values()].filter((listen) => listen.target.path === path).length;
  }

  /** The server has new data: every live listener hears of it, one latency later. */
  hear(): void {
    const tree = this.server.tree;
    for (const listen of this.listens.values()) {
      if (listen.dead || !this.connected) continue;
      if (!this.server.mayRead(listen.target.path, this.uid)) {
        listen.dead = true;
        if (!listen.target.query) setTimeout(() => this.end(listen), LATENCY_MS);
        continue; // a query says nothing
      }
      const remote = select(valueAt(tree, listen.target.path), listen.target.query);
      setTimeout(() => {
        if (listen.dead) return;
        listen.remote = remote;
        this.tell(listen);
      }, LATENCY_MS);
    }
  }

  /** What the page shows: the server's data with the page's own unanswered updates on top. */
  private shown(listen: Listen): unknown {
    const mine = this.own.filter(({ updates }) => Object.keys(updates).some((path) => path.startsWith(listen.target.path)));
    if (mine.length === 0) return listen.remote;
    let tree: Json = { v: {} };
    tree = updated(tree, { [`v/${listen.target.path}`]: listen.remote ?? null }, 0);
    for (const { updates, at } of mine) {
      tree = updated(tree, Object.fromEntries(Object.entries(updates).map(([path, value]) => [`v/${path}`, value])), at);
    }
    return select(valueAt(tree, `v/${listen.target.path}`), listen.target.query);
  }

  private tell(listen: Listen): void {
    if (listen.remote === undefined) return;
    const value = this.shown(listen);
    const text = JSON.stringify(value);
    for (const call of [...listen.calls]) {
      if (call.last === text || !listen.calls.has(call)) continue;
      call.last = text;
      call.cb(snapshot(structuredClone(value)));
    }
  }

  private tellAll(): void {
    for (const listen of [...this.listens.values()]) this.tell(listen);
  }

  /** The error callback runs, and the SDK forgets the listener. */
  private end(listen: Listen): void {
    const calls = [...listen.calls];
    listen.calls.clear();
    this.listens.delete(keyOf(listen.target));
    for (const { fail } of calls) fail?.(denied());
  }

  private start(listen: Listen): void {
    const allowed = this.server.mayRead(listen.target.path, this.uid);
    listen.dead = !allowed;
    setTimeout(() => {
      if (!allowed) {
        this.end(listen); // a listener that starts without permission is told
      } else if (!listen.dead) {
        listen.remote = select(valueAt(this.server.tree, listen.target.path), listen.target.query);
        this.tell(listen);
      }
    }, 2 * LATENCY_MS);
  }

  private database() {
    const path = ({ path: at }: Target, child = '') => [at, child].filter(Boolean).join('/');
    const name = (target: Target) => `${target.path}${target.query ? `?${target.query.map(([kind, value]) => `${kind}=${value}`).join('&')}` : ''}`;
    const constraint = (kind: Constraint[0]) => (value: unknown): Constraint => [kind, value];
    return {
      ref: (_db: unknown, at = ''): Target => ({ path: at }),
      query: (target: Target, ...query: Constraint[]): Target => ({ path: target.path, query: [...(target.query ?? []), ...query] }),
      orderByChild: constraint('orderByChild'), limitToLast: constraint('limitToLast'), limitToFirst: constraint('limitToFirst'),
      endAt: constraint('endAt'), startAt: constraint('startAt'), equalTo: constraint('equalTo'),
      serverTimestamp: () => SERVER_TS,
      onValue: (target: Target, cb: (snap: ReturnType<typeof snapshot>) => void, fail?: (error: Error) => void) => {
        this.log.push(`listen ${name(target)}`);
        const key = keyOf(target);
        const call = { cb, fail, last: null };
        let listen = this.listens.get(key);
        if (listen) {
          listen.calls.add(call); // also when it is dead: the server is not asked again
          this.tell(listen);
        } else {
          listen = { target, dead: false, remote: undefined, calls: new Set([call]) };
          this.listens.set(key, listen);
          if (this.connected) this.start(listen);
        }
        const joined = listen;
        return () => {
          if (!joined.calls.delete(call)) return;
          this.log.push(`off ${name(target)}`);
          if (joined.calls.size === 0) this.listens.delete(key);
        };
      },
      get: (target: Target) => new Promise<ReturnType<typeof snapshot>>((resolve, reject) => {
        this.log.push(`get ${name(target)}`);
        const error = this.failReads.get(target.path);
        if (error) {
          this.failReads.delete(target.path);
          reject(error);
          return;
        }
        // A listener's copy, however old, answers at once: of the same query, or of a path above.
        const above = [...this.listens.values()].find((listen) => listen.remote !== undefined
          && (target.query || listen.target.query ? keyOf(listen.target) === keyOf(target) : `${target.path}/`.startsWith(`${listen.target.path}/`)));
        if (above) {
          const value = valueAt(this.shown(above), target.path.slice(above.target.path.length));
          resolve(snapshot(target.query ? this.shown(above) : value));
          return;
        }
        if (!this.connected) {
          setTimeout(() => reject(new Error('Error: Client is offline.')), 3_000);
          return;
        }
        setTimeout(() => {
          if (!this.server.mayRead(target.path, this.uid)) setTimeout(() => reject(new Error('Permission denied')), LATENCY_MS);
          else {
            const value = structuredClone(select(this.server.value(target.path), target.query));
            setTimeout(() => resolve(snapshot(value)), LATENCY_MS);
          }
        }, LATENCY_MS);
      }),
      update: (target: Target, values: Json) => {
        const updates = Object.fromEntries(Object.entries(values).map(([key, value]) => [path(target, key), value]));
        return this.write(`update ${Object.keys(updates).join(' ')}`, updates);
      },
      set: (target: Target, value: unknown) => this.write(`set ${target.path}`, { [target.path]: value }),
      remove: (target: Target) => this.write(`remove ${target.path}`, { [target.path]: null }),
      onDisconnect: () => ({ update: async () => {}, cancel: async () => {} }),
      goOffline: () => {},
    };
  }

  private write(entry: string, updates: Updates): Promise<void> {
    this.log.push(entry);
    return new Promise((resolve, reject) => {
      const send = () => {
        if (!this.connected) return; // kept, and sent when the connection is back
        setTimeout(() => {
          const ok = this.server.judge(this.uid, updates);
          if (ok) for (const page of this.server.pages) page.hear();
          if (this.loseAnswers > 0) {
            this.loseAnswers -= 1;
            this.setConnected(false);
            return;
          }
          setTimeout(() => {
            this.own.splice(this.own.indexOf(mine), 1);
            this.tellAll();
            if (ok) resolve();
            else reject(denied());
          }, LATENCY_MS);
        }, LATENCY_MS);
      };
      const mine = { updates, at: this.server.now() - LATENCY_MS, send };
      this.own.push(mine);
      this.tellAll(); // the page's own copy
      send();
    });
  }
}

/** Lets everything that is on its way arrive. */
export const settle = (ms = 10 * LATENCY_MS) => vi.advanceTimersByTimeAsync(ms);

// ── Players ───────────────────────────────────────────────────────────────────

export function guest(server: FakeServer, uid: string): FakePage {
  return new FakePage(server, uid);
}

/** A full account: a username, a verified email and its inbox. */
export function poster(server: FakeServer, uid: string, username: string): FakePage {
  const email = `${uid.toLowerCase()}@test.invalid`;
  server.put({
    [`usernames/${username.toLowerCase()}`]: uid,
    [`profiles/${uid}`]: { n: username, k: username.toLowerCase(), at: 1 },
    [`em/${emailKey(email)}`]: uid,
  });
  return new FakePage(server, uid, { email, verified: true });
}

/** Premium for a player until then, for good unless told otherwise: words to the opponent in a match need it. */
export function premium(server: FakeServer, uid: string, until = SANCTION_FOREVER): void {
  server.put({ [premiumPath(uid)]: { until, by: 'admin', why: 'tester', at: 1, log: 'log1' } });
}

// ── /config and the chats' rules ──────────────────────────────────────────────

/** The limits the chat tests work with: short waits and small days. */
export const CHAT_LIMITS: Partial<ConfigLimits> = {
  chatMs: 2_000, chatDay: 5, chatMaxLen: 280, chatMinAgeMs: 0, lobbyGapMs: 250, lobbySoftDay: 1_000, lobbySlowGapMs: 60_000,
  mchatMs: 1_000, mchatDay: 5, mchatMaxLen: 140, mchatOpenMs: 21_600_000,
  dmMs: 1_000, dmDay: 5, dmMaxLen: 500, dmnMs: 0, dmnDay: 3, frMs: 2_000, frDay: 3, repMs: 5_000, repDay: 3, blkMs: 500, blkDay: 5, dispMs: 1_000, dispDay: 5,
  chalMs: 1_000, chalDay: 5, chalAgainMs: 5_000,
};

export function chatConfig(limits: Partial<ConfigLimits> = {}, flags: object = {}): Updates {
  return {
    'config/flags': { ranked: true, chat: true, dm: true, chatRead: 'all', ...flags },
    'config/limits': { ...CHAT_LIMITS, ...limits },
  };
}

/** Who may read the lobby's messages: the switch, and an account where it asks for one. */
export function chatReads(server: FakeServer) {
  return (path: string, uid: string): boolean => {
    if (path !== 'chat/g/m') return true;
    const mode = server.value('config/flags/chatRead');
    return mode === 'all' || (mode === 'accounts' && server.pages.some((page) => page.uid === uid && page.world.user?.token.provider === 'password'));
  };
}

/**
 * The conditions that a client meets in a race, as SOCIAL.md §4 states them: the number, the gaps,
 * the day, a mute. The real rules are tested by test/rules and by chat.emulator.test.ts.
 */
export function chatRules(rings: Rings = RINGS) {
  return ({ uid, updates, root, next, now }: Asked): boolean => {
    const limit = (name: string): number => root(`config/limits/${name}`) ?? Number.NaN;
    const day = utcDay(now);
    const stamped = (kind: string, gap: string, perDay: string, x?: string): boolean => {
      const [old, row] = [root(`rate/${uid}/${kind}`), next(`rate/${uid}/${kind}`)];
      return row?.at === now && row.d === day && row.n === (old?.d === day ? old.n + 1 : 1) && row.n <= limit(perDay)
        && (!old || now - old.at >= limit(gap)) && row.x === x;
    };
    for (const path of Object.keys(updates)) {
      const [top, id] = path.split('/');
      if (path === 'chat/g/h') {
        const [old, head] = [root(path), next(path)];
        const gap = isSlowMode(old, day, limit('lobbySoftDay')) ? limit('lobbySlowGapMs') : limit('lobbyGapMs');
        if (!old || head.s !== old.s + 1 || head.dn !== (old.d === day ? old.dn + 1 : 1) || now - old.at < gap) return false;
        if (next(`chat/g/m/k${head.s % rings.lobby}`)?.s !== head.s) return false;
        if (root('config/flags/chat') !== true || (root(`mod/s/${uid}/mu`) ?? 0) > now) return false;
        if (!stamped('chat', 'chatMs', 'chatDay')) return false;
      }
      if (top === 'mchat' && path.endsWith('/h')) {
        const head = next(path);
        if (head.s !== (root(path)?.s ?? 0) + 1 || next(`mchat/${id}/m/k${head.s % rings.mchat}`)?.s !== head.s) return false;
        const meta = root(`matches/${id}/meta`);
        const other = meta?.a === uid ? meta.b : meta?.a;
        if (!meta || now - meta.at >= limit('mchatOpenMs') || root(`blocks/${other}/${uid}`)) return false;
        if (!stamped('mchat', 'mchatMs', 'mchatDay', id)) return false;
      }
    }
    return true;
  };
}
