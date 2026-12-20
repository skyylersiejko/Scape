// Shared helpers for the Phase 0 rules suites (bot-demo/test/rules).
//
// Each suite loads the GENERATED rules, built with the contract's TEST_LIMITS
// (deadlines of 2-3 s instead of 30-90 s), into its own emulator namespace
// `demo-scape-rules-<suite>` through @firebase/rules-unit-testing, so suites run
// in parallel without sharing data. Suites skip when
// FIREBASE_DATABASE_EMULATOR_HOST is unset.
//
// Test hygiene (spike VERDICT.md):
// - deny cases that hinge on `at === now` use client times offset by ±1000 ms,
//   never a bare Date.now() (on localhost that can equal the server's now);
// - deadline checks seed `at` values in the past through the owner (which the
//   server compares against its real `now`), or really wait a TEST_LIMITS
//   deadline: the server's `now` cannot be faked;
// - players are synthetic guests with an explicit anonymous sign-in provider.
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
import { ANCIENT_IDS, PROTOCOL_VERSION, TEST_LIMITS, actionKey, type Limits } from '../../src/net/contract';
import { buildRulesText } from '../../tools/rules/lib/rules.mjs';

export { assertFails, assertSucceeds, sleep };

// The SDK logs every permission_denied as a warning; the deny cases expect them.
setLogLevel('error');

/** host:port of the RTDB emulator, or '' (the suites skip themselves). */
export const DB_EMU = process.env.FIREBASE_DATABASE_EMULATOR_HOST ?? '';
export const PROJECT = 'demo-scape-rules';
/** The write-side server timestamp placeholder (serverTimestamp() / ServerValue.TIMESTAMP). */
export const TS = Object.freeze({ '.sv': 'timestamp' });
export const L: Limits = TEST_LIMITS;
export const V = PROTOCOL_VERSION;
/** Client-clock offsets for deny cases: never a bare Date.now(). */
export const SKEW = 1000;

export type Db = ReturnType<RulesTestContext['database']>;

export interface Suite {
  readonly env: RulesTestEnvironment;
  readonly ns: string;
  /** A signed-in guest (anonymous sign-in provider) on its own connection. */
  as(uid: string): Db;
  /** An unauthenticated client. */
  anon(): Db;
  /** Owner writes and reads (rules bypassed), over REST. */
  put(path: string, value: unknown): Promise<void>;
  patch(updates: Record<string, unknown>): Promise<void>;
  get(path: string): Promise<any>;
  close(): Promise<void>;
}

/** The rules under test: the generator's output for these limits. */
export function testRules(limits: Limits = L): string {
  return buildRulesText({ limits });
}

export async function openSuite(name: string, limits: Limits = L): Promise<Suite> {
  const ns = `${PROJECT}-${name}`;
  const [host, port] = DB_EMU.split(':');
  const env = await initializeTestEnvironment({
    projectId: ns,
    database: { host, port: Number(port), rules: testRules(limits) },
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
  return {
    env,
    ns,
    as: (uid) => env.authenticatedContext(uid, { firebase: { sign_in_provider: 'anonymous' } }).database(),
    anon: () => env.unauthenticatedContext().database(),
    put: async (path, value) => void (await owner('PUT', path, value)),
    patch: async (updates) => void (await owner('PATCH', '', updates)),
    get: (path) => owner('GET', path),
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
  if (upTo('started')) node.head = { seq: 0, by: s.a, at: at('started'), toAct: s.toAct ?? s.a, h: dig('start') };
  if (s.presence) {
    node.presence = {};
    for (const who of ['a', 'b'] as const) {
      const p = s.presence[who];
      if (p) node.presence[s[who]] = { on: p[0], at: p[1] };
    }
  }
  return node;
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
  t?: string;
  a?: string;
  h?: string;
  headH?: string;
  at?: unknown;
  headAt?: unknown;
  n?: number;
  key?: string;
  headBy?: string;
  claim?: Record<string, unknown>;
}

/** The canonical payload for a payload-free action type: {"t":"<t>"}. */
export const payload = (t: string): string => `{"t":"${t}"}`;

/**
 * One move as a multi-path update from the root: the write-once action, the
 * head with seq, and optionally the claim (the contract's moveUpdate shape).
 */
export function move(mid: string, seq: number, by: string, toAct: string, o: MoveOpts = {}): Record<string, unknown> {
  const t = o.t ?? 'passPriority';
  const h = o.h ?? dig(`s${seq}`);
  const out: Record<string, unknown> = {
    [`matches/${mid}/actions/${o.key ?? key(seq)}`]: {
      n: o.n ?? seq,
      by,
      t,
      a: o.a ?? payload(t),
      at: o.at ?? TS,
      h,
    },
    [`matches/${mid}/head`]: { seq, by: o.headBy ?? by, at: o.headAt ?? o.at ?? TS, toAct, h: o.headH ?? h },
  };
  if (o.claim) out[`matches/${mid}/result/claim`] = o.claim;
  return out;
}

/** A log-based claim for the move at seq. */
export function logClaim(w: string, why: string, by: string, seq: number, h = dig(`s${seq}`)): Record<string, unknown> {
  return { w, why, by, at: TS, seq, h };
}

/** Root multi-path update. */
export function upd(db: Db, updates: Record<string, unknown>): Promise<unknown> {
  return db.ref().update(updates);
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
