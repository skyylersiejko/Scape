// What the suites of chat, friends and moderation share (social-*.test.ts):
// players, updates made by the contract's builders from what the database holds
// at that moment, and the ways a hostile client bends such an update.
//
// A refusal only says something about the part that was bent. So the suites send
// the bent copies first and the same update unbent after them (refusesThenTakes).
import { expect } from 'vitest';
import { DAY_MS, utcDay } from '../../src/net/contract';
import * as C from '../../src/net/social-contract';
import { buildRules, renderRules } from '../../tools/rules/lib/rules.mjs';
import { DB_EMU, L, RINGS, SKEW, TS, openSuite, sleep, uid, type Db, type Player, type Suite } from './helpers';

export type Update = Record<string, any>;
export type Outcome = 'ok' | 'denied';
/** Whoever sends something: a uid with its own connection. */
export interface Who {
  readonly uid: string;
  readonly db: Db;
}

/** 'ok' or 'denied'; any other error is the test's own. */
export async function outcome(p: Promise<unknown>): Promise<Outcome> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    if (/permission.denied/i.test(String(e))) return 'denied';
    throw e;
  }
}

/** Every limit out of the way. The suites about limits set their own. */
export const NO_LIMITS: Record<string, number> = {
  chatMs: 0, chatDay: 1e6, lobbyGapMs: 0, lobbySoftDay: 1e6, lobbySlowGapMs: 0, mchatMs: 0, mchatDay: 1e6, mchatOpenMs: 3_600_000, dmMs: 0, dmDay: 1e6,
  dmnMs: 0, dmnDay: 1e6, frMs: 0, frDay: 1e6, repMs: 0, repDay: 1e6, blkMs: 0, blkDay: 1e6, dispMs: 0, dispDay: 1e6,
  chalMs: 0, chalDay: 1e6, chalAgainMs: 0,
};

/** Keeps a test that counts days clear of 00:00 UTC. */
export async function awayFromMidnight(spanMs: number): Promise<void> {
  const left = DAY_MS - (Date.now() % DAY_MS);
  if (left < spanMs) await sleep(left + 500);
}
export const today = (): number => utcDay(Date.now());

let seq = 0;
/** A fresh push id, for a match, a report or a log entry. */
export const pushId = (): string => `-Msocial${String(++seq).padStart(12, '0')}`;

// ---------------------------------------------------------------------------
// Bending an update.

/** The update without some of its paths. */
export const without = (update: Update, ...paths: string[]): Update => {
  for (const p of paths) if (!(p in update)) throw new Error(`without(): no ${p} in ${Object.keys(update).join(', ')}`);
  return Object.fromEntries(Object.entries(update).filter(([p]) => !paths.includes(p)));
};
/** The update with other values in one row. */
export const changed = (update: Update, path: string, values: Update): Update => {
  if (typeof update[path] !== 'object' || update[path] === null) throw new Error(`changed(): no row ${path} in ${Object.keys(update).join(', ')}`);
  return { ...update, [path]: { ...update[path], ...values } };
};
/** One row written field by field, without the fields in `skip`: those keep what is stored. */
export const byField = (update: Update, path: string, skip: string[] = []): Update => {
  const { [path]: row, ...rest } = update;
  if (typeof row !== 'object' || row === null) throw new Error(`byField(): no row ${path}`);
  for (const f of skip) if (!(f in row)) throw new Error(`byField(): ${path} has no ${f}`);
  return { ...rest, ...Object.fromEntries(Object.entries(row).filter(([f]) => !skip.includes(f)).map(([f, v]) => [`${path}/${f}`, v])) };
};
/** The path of the update that begins with `start`: the message, the report, the log entry. */
export const pathIn = (update: Update, start: string): string => {
  const found = Object.keys(update).filter((p) => p.startsWith(start));
  if (found.length !== 1) throw new Error(`pathIn(): ${found.length} paths begin with ${start} in ${Object.keys(update).join(', ')}`);
  return found[0];
};

/**
 * The update with one of its rows bent, in the ways that no row may be: a bare
 * value in place of the object, a field that doesn't exist, each field missing or
 * an object, a priority on the row or on a field (a string that no reader of val()
 * sees), a client's clock, somebody else as the writer. `rows` are the rows to bend
 * (all of them when left out); `optional` fields may be missing.
 */
export function bentRows(update: Update, me: string, { rows, optional = [] }: { rows?: string[]; optional?: string[] } = {}): Record<string, Update> {
  const out: Record<string, Update> = {};
  for (const [path, row] of Object.entries(update)) {
    if (row === null || typeof row !== 'object' || '.sv' in row || (rows && !rows.includes(path))) continue;
    const put = (what: string, value: unknown) => (out[`${path} ${what}`] = { ...update, [path]: value });
    put('as a string', 'x');
    put('as a long string', 'x'.repeat(5_000));
    put('as a number', 7);
    put('as true', true);
    put('with a field too many', { ...row, zz: 1 });
    put('with an object in a field too many', { ...row, zz: { zz: 1 } });
    put('with a priority', { ...row, '.priority': 'x' });
    for (const f of Object.keys(row)) {
      const { [f]: _gone, ...rest } = row;
      if (!optional.includes(f)) put(`without ${f}`, Object.keys(rest).length ? rest : { zz: 1 });
      put(`with an object as ${f}`, { ...row, [f]: { zz: 1 } });
      put(`with a priority on ${f}`, { ...row, [f]: { '.value': row[f], '.priority': 'x' } });
    }
    if ('at' in row) for (const ms of [-SKEW, SKEW]) put(`with a clock ${ms} ms off`, { ...row, at: Date.now() + ms });
    if ('by' in row) put('in the name of somebody else', { ...row, by: me === 'somebody' ? 'other' : 'somebody' });
  }
  if (Object.keys(out).length === 0) throw new Error(`bentRows(): no such row in ${Object.keys(update).join(', ')}`);
  return out;
}

// ---------------------------------------------------------------------------

/** The rules under test, with some of their nodes open to anyone signed in. */
export function opened(paths: string[]): string {
  const tree = buildRules({ limits: L, rings: RINGS });
  for (const path of paths) {
    const steps = path.split('/');
    const last = steps.pop() as string;
    const above = steps.reduce<any>((node, step) => node?.[step], tree.rules);
    if (!above) throw new Error(`opened(): the rules have no ${steps.join('/')}`);
    above[last] = { '.write': 'auth != null' };
  }
  return renderRules(tree);
}

/** Loads other rules into a namespace of this suite. */
export async function loadRules(ns: string, rules: string): Promise<void> {
  const res = await fetch(`http://${DB_EMU}/.settings/rules.json?ns=${ns}`, { method: 'PUT', headers: { Authorization: 'Bearer owner' }, body: rules });
  if (!res.ok) throw new Error(`rules refused (${res.status}): ${(await res.text()).slice(0, 2_000)}`);
}

export interface World {
  readonly s: Suite;
  /** A verified account with a username and its inbox. */
  player(name?: string): Promise<Player>;
  /** The same account, not verified (yet). */
  unverified(p: Player): Who;
  guest(name?: string): Who;
  mod(name?: string): Promise<Player>;
  admin(name?: string): Promise<Player>;
  /** Sets limits or switches: {'limits/chatMs': 300}. */
  config(values: Record<string, unknown>): Promise<void>;
  /** Makes two players friends, by the owner's hand. */
  befriend(a: Who, b: Who): Promise<void>;
  /** A running match of the two, created `ageMs` ago. */
  match(a: Who, b: Who, ageMs?: number): Promise<string>;
  /** Mutes a player for ten minutes, by the owner's hand. Returns how to lift it. */
  mute(who: Who): Promise<() => Promise<void>>;
  /** Gives a player premium until then, for good unless told otherwise, by the owner's hand: words in a match need it. */
  premium(who: Who, until?: number): Promise<void>;

  /** Sends one update, a few ms after the last one: two acts never share a stamp's millisecond. */
  send(who: Who, update: Update): Promise<Outcome>;
  /** Each bent update is refused, and leaves the database as it was. */
  refuses(who: Who, bent: Record<string, Update>): Promise<void>;
  takes(who: Who, update: Update, what?: string): Promise<void>;
  /** An update as JSON text, sent without the SDK, which refuses some by itself. 'invalid': the server didn't even ask the rules. */
  raw(who: Player, json: string): Promise<Outcome | 'invalid'>;
  /** Each bent update is refused, then the good one passes. */
  refusesThenTakes(who: Who, good: Update, bent: Record<string, Update>): Promise<void>;

  // The contract's updates, from what is stored now.
  post(who: Who & { n?: string }, t: string, more?: Partial<C.LobbyPostInput>): Promise<Update>;
  say(who: Who, mid: string, t: string, more?: Partial<C.MchatInput>): Promise<Update>;
  dm(who: Who, to: Who, t: string, more?: Partial<C.DmInput>): Promise<Update>;
  /** A DM to a player who is no friend, as the client builds it: dmFirstUpdate() while the writer's own row of the list is missing. */
  chat(who: Who & { n?: string }, to: Who & { n?: string }, t: string, more?: Partial<C.DmChatInput>): Promise<Update>;
  ask(who: Who & { n?: string }, to: Who, more?: Partial<C.RequestInput>): Promise<Update>;
  block(who: Who, uid: string): Promise<Update>;
  report(who: Who, tgt: string, p: { k: C.ReportKind } & Update): Promise<Update>;
  close(): Promise<void>;
}

/**
 * A suite with /config, NO_LIMITS unless told otherwise. `open` lists nodes of the
 * rules, such as 'mod/log/$id', that anyone signed in may write as they like: what
 * is refused then, another rule refuses by itself.
 */
export async function openSocial(name: string, { limits = NO_LIMITS, open = [] }: { limits?: Record<string, number>; open?: string[] } = {}): Promise<World> {
  const s = await openSuite(`social-${name}`);
  if (open.length) await loadRules(s.ns, opened(open));
  await s.seedConfig();
  const config = (values: Record<string, unknown>) => s.patch(Object.fromEntries(Object.entries(values).map(([k, v]) => [`config/${k}`, v])));
  await config(Object.fromEntries(Object.entries(limits).map(([k, v]) => [`limits/${k}`, v])));

  const player = (n = 'player') => s.seedPlayer(uid(n));
  const staff = (list: 'mods' | 'admins') => async (n: string) => {
    const p = await player(n);
    await s.put(`${list}/${p.uid}`, true);
    return p;
  };
  const send = async (who: Who, update: Update) => {
    await sleep(2);
    return outcome(who.db.ref().update(update));
  };
  const refuses = async (who: Who, bent: Record<string, Update>) => {
    const before = JSON.stringify(await s.get(''));
    const passed: string[] = [];
    for (const [what, update] of Object.entries(bent)) if ((await send(who, update)) !== 'denied') passed.push(what);
    expect(passed).toEqual([]);
    expect(JSON.stringify(await s.get(''))).toBe(before);
  };
  const takes = async (who: Who, update: Update, what = 'the update as it should be') => expect([what, await send(who, update)]).toEqual([what, 'ok']);
  const rated = async (who: Who) => ({ by: who.uid, rates: await s.get(C.ratesPath(who.uid)), day: today() });

  return {
    s,
    player,
    unverified: (p) => ({ uid: p.uid, db: s.asAccount(p.uid, { verified: false }) }),
    guest: (n = 'guest') => {
      const u = uid(n);
      return { uid: u, db: s.asGuest(u) };
    },
    mod: (n = 'mod') => staff('mods')(n),
    admin: (n = 'admin') => staff('admins')(n),
    config,
    befriend: (a, b) => s.patch({ [C.friendPath(a.uid, b.uid)]: { at: 1 }, [C.friendPath(b.uid, a.uid)]: { at: 1 } }),
    match: async (a, b, ageMs = 1_000) => {
      const mid = pushId();
      await s.put(`matches/${mid}`, { meta: { a: a.uid, b: b.uid, mode: 'casual', v: 2, at: Date.now() - ageMs } });
      return mid;
    },
    mute: async (who) => {
      await s.put(C.mutePath(who.uid), { mu: Date.now() + 600_000, why: 'spam', at: 1, log: pushId() });
      return () => s.put(C.mutePath(who.uid), null);
    },
    premium: (who, until = C.SANCTION_FOREVER) => s.put(C.premiumPath(who.uid), { until, by: who.uid, why: 'tester', at: 1, log: pushId() }),
    send,
    refuses,
    takes,
    raw: async (who, json) => {
      await sleep(2);
      const part = (x: unknown) => Buffer.from(JSON.stringify(x)).toString('base64url');
      const token = { sub: who.uid, user_id: who.uid, email: who.email, email_verified: true, iat: 0, exp: 3600, firebase: { sign_in_provider: 'password' } };
      const res = await fetch(`http://${DB_EMU}/.json?ns=${s.ns}&auth=${part({ alg: 'none', type: 'JWT' })}.${part(token)}.`, { method: 'PATCH', body: json });
      const got = ({ 200: 'ok', 400: 'invalid', 401: 'denied' } as const)[res.status];
      if (!got) throw new Error(`raw(): ${res.status} ${await res.text()}`);
      return got;
    },
    refusesThenTakes: async (who, good, bent) => {
      await refuses(who, bent);
      await takes(who, good);
    },
    post: async (who, t, more) => C.lobbyPostUpdate({ ...(await rated(who)), n: who.n ?? 'Nobody', t, head: await s.get(C.lobbyHeadPath()), ...more }, TS, RINGS),
    say: async (who, mid, t, more) => C.mchatUpdate({ ...(await rated(who)), mid, t, head: await s.get(C.mchatHeadPath(mid)), ...more }, TS, RINGS),
    dm: async (who, to, t, more) => C.dmUpdate({ ...(await rated(who)), to: to.uid, t, head: await s.get(C.dmHeadPath(who.uid, to.uid)), ...more }, TS, RINGS),
    chat: async (who, to, t, more) => {
      const p = { ...(await rated(who)), to: to.uid, t, head: await s.get(C.dmHeadPath(who.uid, to.uid)), n: who.n ?? 'Nobody', toName: to.n ?? 'Nobody', ...more };
      const listed = (await s.get(C.dmListRowPath(who.uid, to.uid))) !== null;
      return (listed ? C.dmListedUpdate : C.dmFirstUpdate)(p, TS, RINGS);
    },
    ask: async (who, to, more) => C.requestUpdate({ ...(await rated(who)), to: to.uid, n: who.n ?? 'Nobody', ...more }, TS),
    block: async (who, blocked) => C.blockUpdate({ ...(await rated(who)), uid: blocked }, TS),
    report: async (who, tgt, p) => C.reportUpdate({ ...(await rated(who)), id: pushId(), tgt, why: 'abuse', ...p } as C.ReportInput, TS, RINGS),
    close: () => s.close(),
  };
}
