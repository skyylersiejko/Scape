// Shared helpers for the rules suites (willow/test/rules).
//
// Each suite loads the GENERATED rules, built with the contracts' TEST_LIMITS
// (deadlines of 2-3 s instead of 30-90 s) and TEST_RINGS (chats of 4-8 slots),
// into its own emulator namespace `<prefix>-<suite>` through
// @firebase/rules-unit-testing, so suites run in parallel without sharing data.
// The prefix is RULES_NS_PREFIX, or `demo-scape-rules`: whoever works at the same
// time as somebody else sets their own. Suites skip when
// FIREBASE_DATABASE_EMULATOR_HOST is unset.
//
// Test hygiene (spike VERDICT.md):
// - deny cases that hinge on `at === now` use client times offset by ±1000 ms,
//   never a bare Date.now() (on localhost that can equal the server's now);
// - deadline checks seed `at` values in the past through the owner (which the
//   server compares against its real `now`), or really wait a TEST_LIMITS
//   deadline: the server's `now` cannot be faked;
// - a token always says how its player signed in: as() and asGuest() are
//   anonymous, asAccount() is an email account, verified unless told otherwise;
// - a suite that touches accounts, chat or ranked play starts with seedConfig():
//   a missing /config value closes its feature.
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestContext,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import { setLogLevel } from 'firebase/app';
import { ANCIENT_IDS, DAY_MS, PROTOCOL_VERSION, TEST_LIMITS, actionKey, emailKey, isUsername, usernameKey, type Limits } from '../../src/net/contract';
import { TEST_RINGS, type Rings } from '../../src/net/social-contract';
import { launchSeed, testConfig } from '../../tools/config/lib/config.mjs';
import { buildRulesText } from '../../tools/rules/lib/rules.mjs';

export { assertFails, assertSucceeds, sleep };

// The SDK logs every permission_denied as a warning; the deny cases expect them.
setLogLevel('error');

/** host:port of the RTDB emulator, or '' (the suites skip themselves). */
export const DB_EMU = process.env.FIREBASE_DATABASE_EMULATOR_HOST ?? '';
/** The namespace prefix of every suite. */
export const PROJECT = process.env.RULES_NS_PREFIX ?? 'demo-scape-rules';
if (!/^demo-scape[-a-z0-9]*$/.test(PROJECT)) throw new Error(`RULES_NS_PREFIX must begin with demo-scape: ${PROJECT}`);
/** The write-side server timestamp placeholder (serverTimestamp() / ServerValue.TIMESTAMP). */
export const TS = Object.freeze({ '.sv': 'timestamp' });
export const L: Limits = TEST_LIMITS;
/** The ring sizes of the rules under test: pass them to the update builders too. */
export const RINGS: Rings = TEST_RINGS;
export const V = PROTOCOL_VERSION;
/** Client-clock offsets for deny cases: never a bare Date.now(). */
export const SKEW = 1000;

export type Db = ReturnType<RulesTestContext['database']>;
/** Each client's way to read its database as the owner: upd() needs it. */
const ownerRead = new WeakMap<Db, Suite['get']>();

/** What an account's token says. */
export interface Token {
  /** The address was verified when the token was issued. Default true. */
  verified?: boolean;
  /** Default addressOf(uid); null: a token without an address. */
  email?: string | null;
}

/** A player that seedPlayer() has set up, with a client of its own. */
export interface Player {
  readonly uid: string;
  readonly db: Db;
  /** The username, and its key in usernames/. */
  readonly n: string;
  readonly k: string;
  readonly email: string;
}

export interface Suite {
  readonly env: RulesTestEnvironment;
  readonly ns: string;
  /** A signed-in guest (anonymous sign-in provider) on its own connection. */
  as(uid: string): Db;
  asGuest(uid: string): Db;
  /** An email account: the token alone, with nothing in the database. */
  asAccount(uid: string, token?: Token): Db;
  /** A verified account with its entry in admins/ or mods/, which this writes. */
  asAdmin(uid: string): Promise<Db>;
  asMod(uid: string): Promise<Db>;
  /** An unauthenticated client. */
  anon(): Db;
  /** The test values of /config, the reserved usernames and the lobby chat's first head. */
  seedConfig(): Promise<void>;
  /**
   * An account that may play ranked and post: username, profile (a day old, or
   * since `at`) and inbox. Its ratings row is its own to write.
   */
  seedPlayer(uid: string, o?: { n?: string; email?: string; at?: number }): Promise<Player>;
  /** Owner writes and reads (rules bypassed), over REST. */
  put(path: string, value: unknown): Promise<void>;
  patch(updates: Record<string, unknown>): Promise<void>;
  get(path: string): Promise<any>;
  close(): Promise<void>;
}

/** The rules under test: the generator's output for these limits and ring sizes. */
export function testRules(limits: Limits = L, rings: Rings = RINGS): string {
  return buildRulesText({ limits, rings });
}

/** The default address of a test account. */
export const addressOf = (uid: string): string => `${uid.toLowerCase()}@test.invalid`;

export async function openSuite(name: string, limits: Limits = L, rings: Rings = RINGS): Promise<Suite> {
  const ns = `${PROJECT}-${name}`;
  const [host, port] = DB_EMU.split(':');
  const env = await initializeTestEnvironment({
    projectId: ns,
    database: { host, port: Number(port), rules: testRules(limits, rings) },
  });
  const url = (path: string) => {
    const p = path.replace(/^\/+|\/+$/g, '');
    return `http://${DB_EMU}/${p}${p ? '/' : ''}.json?ns=${ns}`;
  };
  const owner = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(url(path), {
      method,
      headers: { Authorization: 'Bearer owner' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`owner ${method} ${path}: ${res.status} ${await res.text()}`);
    return res.json();
  };
  await owner('PUT', '', null);
  const put = async (path: string, value: unknown) => void (await owner('PUT', path, value));
  const patch = async (updates: Record<string, unknown>) => void (await owner('PATCH', '', updates));
  const get = (path: string) => owner('GET', path);
  const clientOf = (context: RulesTestContext) => {
    const db = context.database();
    ownerRead.set(db, get);
    return db;
  };
  const asGuest = (uid: string) => clientOf(env.authenticatedContext(uid, { firebase: { sign_in_provider: 'anonymous' } }));
  const asAccount = (uid: string, { verified = true, email = addressOf(uid) }: Token = {}) =>
    clientOf(env.authenticatedContext(uid, { ...(email === null ? {} : { email }), email_verified: verified, firebase: { sign_in_provider: 'password' } }));
  const asStaff = (list: 'admins' | 'mods') => async (uid: string) => {
    await put(`${list}/${uid}`, true);
    return asAccount(uid);
  };
  return {
    env,
    ns,
    as: asGuest,
    asGuest,
    asAccount,
    asAdmin: asStaff('admins'),
    asMod: asStaff('mods'),
    anon: () => clientOf(env.unauthenticatedContext()),
    seedConfig: async () => {
      await put('config', testConfig());
      await patch(launchSeed());
    },
    seedPlayer: async (uid, { n = uid, email = addressOf(uid), at = Date.now() - DAY_MS } = {}) => {
      if (!isUsername(n)) throw new Error(`seedPlayer: "${n}" can't be a username, pass one as n`);
      const k = usernameKey(n);
      await patch({ [`profiles/${uid}`]: { n, k, at }, [`usernames/${k}`]: uid, [`em/${emailKey(email)}`]: uid });
      return { uid, db: asAccount(uid, { email }), n, k, email };
    },
    put,
    patch,
    get,
    close: async () => {
      await env.cleanup();
    },
  };
}

let seq = 0;
/** A fresh uid for one test (letters and digits, as UID_RE requires). */
export function uid(name: string): string {
  return `${name}${++seq}`;
}
/** Fresh uids for the usual cast: a (creator), b (opponent), c (outsider). */
export function cast(): { a: string; b: string; c: string } {
  return { a: uid('alice'), b: uid('bob'), c: uid('carol') };
}

let midSeq = 0;
/** A fresh match id: 20 characters of [-0-9A-Za-z_], like a push id. */
export function newMid(): string {
  return `-Mrules${String(++midSeq).padStart(13, '0')}`;
}

/** Action-log key for seq n: the contract's actionKey ('s' + 6 zero-padded digits). */
export const key = actionKey;

/** 64 lowercase hex characters derived from a label. */
export function hex64(label: string): string {
  return createHash('sha256').update(label).digest('hex');
}

/** A digest-shaped string (DIGEST_RE: 1-16 of [0-9a-z]). */
export function dig(label: string | number): string {
  return `h${label}`.toLowerCase().replace(/[^0-9a-z]/g, '').slice(0, 16);
}

export const [ANC_A, ANC_B] = [ANCIENT_IDS[1], ANCIENT_IDS[0]];

/** Lobby presence as the client writes it. */
export function presenceValue(on: boolean, n = 'Guest-1234', at: unknown = TS): Record<string, unknown> {
  return { on, at, n };
}

export type Stage = 'meta' | 'committed' | 'revealed' | 'picked' | 'started';
const STAGES: Stage[] = ['meta', 'committed', 'revealed', 'picked', 'started'];

export interface MatchSeed {
  a: string;
  b: string;
  /** How far the handshake got. */
  stage: Stage;
  /** Server-time stamps of each stage; default: now. */
  at?: Partial<Record<Stage, number>>;
  /** Match presence of a and b: [on, at]; omitted means none written. */
  presence?: Partial<Record<'a' | 'b', [boolean, number]>>;
  /** Who acts first after the start marker (default a). */
  toAct?: string;
}

/** What a head says about the clocks (CONTRACT.md §4.7): the two last waits began at ws and pw, the ones before took ta and tb. */
export interface Times { ws: number; pw: number; ta: number; tb: number }
/** The clocks of a head whose first wait began at `at`: nobody has been asked before. */
export const fresh = (at: number): Times => ({ ws: at, pw: at, ta: 0, tb: 0 });

/** A match node in the given stage, as the owner seeds it. */
export function matchNode(s: MatchSeed): Record<string, any> {
  const now = Date.now();
  const at = (st: Stage) => s.at?.[st] ?? now;
  const upTo = (st: Stage) => STAGES.indexOf(s.stage) >= STAGES.indexOf(st);
  const node: Record<string, any> = { meta: { a: s.a, b: s.b, mode: 'casual', v: V, at: at('meta') } };
  const setup: Record<string, any> = {};
  if (upTo('committed')) {
    setup.c = { [s.a]: { h: hex64(`c${s.a}`), at: at('committed') }, [s.b]: { h: hex64(`c${s.b}`), at: at('committed') } };
  }
  if (upTo('revealed')) {
    setup.r = { [s.a]: { s: hex64(`r${s.a}`), at: at('revealed') }, [s.b]: { s: hex64(`r${s.b}`), at: at('revealed') } };
  }
  if (upTo('picked')) {
    setup.anc = { [s.a]: { d: ANC_A, at: at('picked') }, [s.b]: { d: ANC_B, at: at('picked') } };
  }
  if (Object.keys(setup).length) node.setup = setup;
  if (upTo('started')) node.head = { seq: 0, by: s.a, at: at('started'), toAct: s.toAct ?? s.a, h: dig('start'), na: 0, nb: 0, ...fresh(at('started')) };
  if (s.presence) {
    node.presence = {};
    for (const who of ['a', 'b'] as const) {
      const p = s.presence[who];
      if (p) node.presence[s[who]] = { on: p[0], at: p[1] };
    }
  }
  return node;
}

/** When the later of the two picks was made: the first wait begins with it. Undefined while nobody has picked. */
export async function laterPick(suite: Suite, mid: string): Promise<number | undefined> {
  const picks: Array<{ at: number }> = Object.values((await suite.get(`matches/${mid}/setup/anc`)) ?? {});
  return picks.length ? Math.max(...picks.map((p) => p.at)) : undefined;
}

/** Seeds matches/{mid} (and the active locks) through the owner. */
export async function seedMatch(suite: Suite, mid: string, s: MatchSeed): Promise<void> {
  await suite.patch({
    [`matches/${mid}`]: matchNode(s),
    [`active/${s.a}`]: mid,
    [`active/${s.b}`]: mid,
  });
}

export interface MoveOpts {
  /** The action's type, for the shortest payload of it. */
  t?: string;
  a?: string;
  h?: string;
  headH?: string;
  at?: unknown;
  headAt?: unknown;
  /** The writer's seat. Left out, it is the right one: see upd(). */
  seat?: unknown;
  key?: string;
  headBy?: string;
  claim?: Record<string, unknown>;
  /** The head's counters. Left out, they are the right ones: see upd(). */
  na?: unknown;
  nb?: unknown;
  ws?: unknown;
  pw?: unknown;
  ta?: unknown;
  tb?: unknown;
}

const COUNTERS = ['na', 'nb', 'ws', 'pw', 'ta', 'tb'] as const;

/** The writer's seat, or a counter of the head: move() doesn't know the match it goes into, so upd() works it out. */
class Open {
  constructor(readonly mid: string, readonly by: string, readonly toAct: string, readonly field: 'seat' | (typeof COUNTERS)[number]) {}
  /** Worked out from the match as it is stored (CONTRACT.md §4.7, §4.8). */
  from({ meta, head }: { meta: { a: string; b: string }; head?: Record<string, any> }): unknown {
    const { field } = this;
    if (field === 'seat') return this.by === meta.a ? 'a' : 'b';
    const old = head ?? { na: 0, nb: 0, ...fresh(0) };
    if (field === 'na' || field === 'nb') return old[field] + (this.by === (field === 'na' ? meta.a : meta.b) ? 1 : 0);
    if (this.toAct === old.toAct) return old[field]; // the wait goes on
    if (field === 'ws') return TS;
    if (field === 'pw') return old.ws;
    // Whoever is asked now had their last wait from pw to ws.
    return old[field] + (this.toAct === (field === 'ta' ? meta.a : meta.b) ? old.ws - old.pw : 0);
  }
}

/** The canonical payload for a payload-free action type: {"t":"<t>"}. */
export const payload = (t: string): string => `{"t":"${t}"}`;

/**
 * One move as a multi-path update from the root: the write-once action, the
 * head with seq, and optionally the claim (the contract's moveUpdate shape).
 */
export function move(mid: string, seq: number, by: string, toAct: string, o: MoveOpts = {}): Record<string, unknown> {
  const h = o.h ?? dig(`s${seq}`);
  const open = (field: Open['field']) => new Open(mid, by, toAct, field);
  const out: Record<string, unknown> = {
    [`matches/${mid}/actions/${o.key ?? key(seq)}`]: {
      by: o.seat === undefined ? open('seat') : o.seat,
      a: o.a ?? payload(o.t ?? 'passPriority'),
      at: o.at ?? TS,
      h,
    },
    [`matches/${mid}/head`]: {
      seq,
      by: o.headBy ?? by,
      at: o.headAt ?? o.at ?? TS,
      toAct,
      h: o.headH ?? h,
      ...Object.fromEntries(COUNTERS.map((f) => [f, o[f] === undefined ? open(f) : o[f]])),
    },
  };
  if (o.claim) out[`matches/${mid}/result/claim`] = o.claim;
  return out;
}

/** A log-based claim for the move at seq. */
export function logClaim(w: string, why: string, by: string, seq: number, h = dig(`s${seq}`)): Record<string, unknown> {
  return { w, why, by, at: TS, seq, h };
}

/** Root multi-path update. What move() left open is worked out from the stored match, read right before. */
export async function upd(db: Db, updates: Record<string, unknown>): Promise<unknown> {
  const matches = new Map<string, any>();
  const filled = async (v: unknown): Promise<unknown> => {
    if (v instanceof Open) {
      if (!matches.has(v.mid)) matches.set(v.mid, await ownerRead.get(db)!(`matches/${v.mid}`));
      return v.from(matches.get(v.mid));
    }
    if (!v || typeof v !== 'object' || '.sv' in v) return v;
    return Object.fromEntries(await Promise.all(Object.entries(v).map(async ([k, x]) => [k, await filled(x)])));
  };
  return db.ref().update((await filled(updates)) as Record<string, unknown>);
}

/** Polls the owner view until fn returns a value, or throws after timeoutMs. */
export async function waitFor<T>(fn: () => Promise<T | undefined>, timeoutMs = 10_000, stepMs = 100): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error(`waitFor: timed out after ${timeoutMs} ms`);
    await sleep(stepMs);
  }
}

/** Sleeps until the server clock is at least `ms` past `at` (plus a margin). */
export async function waitPast(at: number, ms: number, margin = 250): Promise<void> {
  const wait = at + ms + margin - Date.now();
  if (wait > 0) await sleep(wait);
}
