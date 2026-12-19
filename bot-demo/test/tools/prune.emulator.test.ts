// The prune command (tools/prune) against the database emulator with the real rules loaded
// (database.rules.json, production limits): matches in every state, made old by seeding old
// stamps, each "never" a case of its own; a dry run that writes nothing; runs stopped in the
// middle and started again; the command line itself; and, under the rules, players who find
// their history where it was and a lock on a deleted match that they can clear, and a report
// about a player that keeps its match until it is closed (review quota Q5). Beside it, the sweep
// of lobby presence rows (tools/prune/sweep.mjs, review quota Q3): a row left online by a client
// that never armed its handler goes offline, and a player who is really online turns its own
// row back on about 2 s later.
//
// Skipped unless FIREBASE_DATABASE_EMULATOR_HOST is set, e.g. from bot-demo/:
//   PRUNE_PROJECT_ID=demo-scape-<you>-prune FIREBASE_DATABASE_EMULATOR_HOST=127.0.0.1:9100 \
//     nice -n 19 npx vitest run --maxWorkers=1 test/tools/prune.emulator.test.ts
// PRUNE_PROJECT_ID picks the project (and namespace), demo-scape-prune by default. It clears that
// namespace before and after, and leaves open rules behind. It makes no Auth users: its clients
// carry mock tokens.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { deleteApp, initializeApp, type FirebaseApp } from 'firebase/app';
import * as database from 'firebase/database';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { actionKey, utcDay } from '../../src/net/contract';
import type { FirebaseClient } from '../../src/net/firebase';
import { ONLINE_QUERY_LIMIT, startPresence } from '../../src/net/presence';
import { reportUpdate } from '../../src/net/social-contract';
import { jsonBytes } from '../../tools/prune/lib/decide.mjs';
import { emulatorDatabase } from '../../tools/prune/lib/db.mjs';
import { prune } from '../../tools/prune/lib/run.mjs';
import { sweep } from '../../tools/prune/lib/sweep.mjs';

const DB_HOST = process.env.FIREBASE_DATABASE_EMULATOR_HOST ?? '';
const PROJECT_ID = process.env.PRUNE_PROJECT_ID || 'demo-scape-prune';
if (!/^demo-scape-[a-z0-9-]{1,40}$/.test(PROJECT_ID)) throw new Error(`PRUNE_PROJECT_ID must be a demo-scape- project, not ${PROJECT_ID}`);
const NS = `${PROJECT_ID}-default-rtdb`;
const BOT_DEMO = fileURLToPath(new URL('../../', import.meta.url));
const RULES = readFileSync(new URL('../../../database.rules.json', import.meta.url), 'utf8');
/** The test values of /config: a report needs its limits, and repMs is 300 ms there. */
const TEST_CONFIG = JSON.parse(readFileSync(new URL('../../tools/config/config.test.json', import.meta.url), 'utf8'));
const OPEN_RULES = JSON.stringify({ rules: { '.read': true, '.write': true } });
const DAY = 86_400_000;
const HOUR = 3_600_000;
const OLD = 20;

/** Owner access to this suite's namespace (rules bypassed): seeding and checks. */
async function rest(path: string, method = 'GET', body?: unknown): Promise<any> {
  const res = await fetch(`http://${DB_HOST}/${path}.json?ns=${NS}`, {
    method, headers: { Authorization: 'Bearer owner' }, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`owner ${method} ${path}: HTTP ${res.status} ${await res.text()}`);
  return res.json();
}

// ── A world of matches ──────────────────────────────────────────────────────

let mids = 0;
const newMid = (tag: string) => `-Nops${tag.replace(/[^A-Za-z0-9]/g, '').slice(0, 8)}${String(++mids).padStart(15 - Math.min(8, tag.length), '0')}`.slice(0, 20);
const A = 'opsAlice01';
const B = 'opsBobby02';
const hex = (c: string) => c.repeat(64).slice(0, 64);

function setupOf(t: number, upTo: 'c' | 'r' | 'anc' = 'anc'): Record<string, unknown> {
  const s: Record<string, unknown> = { c: { [A]: { h: hex('a'), at: t }, [B]: { h: hex('b'), at: t } } };
  if (upTo !== 'c') s.r = { [A]: { s: hex('c'), at: t }, [B]: { s: hex('d'), at: t } };
  if (upTo === 'anc') s.anc = { [A]: { d: 'nest_of_swarm', at: t }, [B]: { d: 'misty_isle', at: t } };
  return s;
}

/** n moves, alternating, as the client encodes them. */
function actionsOf(n: number, t: number): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (let i = 1; i <= n; i += 1) {
    const type = i % 3 === 0 ? 'endTurn' : 'passPriority';
    out[actionKey(i)] = { n: i, by: i % 2 ? A : B, t: type, a: `{"t":"${type}","p":"${i % 2 ? A : B}"}`, at: t, h: `h${i}` };
  }
  return out;
}

function matchOf(mode: 'casual' | 'ranked', t: number, moves: number, result: Record<string, unknown> | null, upTo: 'c' | 'r' | 'anc' = 'anc') {
  const meta: Record<string, unknown> = { a: A, b: B, mode, v: 2, at: t };
  if (mode === 'ranked') Object.assign(meta, { ra: 1200, rb: 1210, ga: 12, gb: 15, qa: 'r16', qb: 'r16', sa: 16, sb: 16, pl: false });
  const node: Record<string, unknown> = { meta, setup: setupOf(t, upTo), presence: { [A]: { on: false, at: t }, [B]: { on: false, at: t } } };
  if (moves > 0) {
    node.head = { seq: moves, by: A, at: t, toAct: result ? '' : A, h: `h${moves}`, na: Math.ceil(moves / 2), nb: Math.floor(moves / 2), ws: t };
    node.actions = actionsOf(moves, t);
  }
  if (result) node.result = result;
  return node;
}

const claim = (t: number, why = 'game') => ({ w: A, why, by: A, at: t, seq: 30, h: 'h30' });
const ok = (t: number) => ({ [B]: t });
const chatOf = (t: number, n = 3) => ({
  h: { s: n, by: A, at: t },
  m: Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i + 1}`, { s: i + 1, by: i % 2 ? B : A, t: i % 2 ? 'gg' : 'good luck', at: t }])),
});
const dispute = (t: number) => ({ [B]: { seq: 30, why: 'illegal', at: t } });
const record = (mid: string, mode: string, t: number, reviewed: boolean) => ({
  m: mid, u: B, k: mode, why: 'illegal', seq: 30, at: t, ...(reviewed ? { rv: { by: 'opsAdmin01', r: 'rejected', at: t, log: '-Nopslog000000000001' } } : {}),
});

/** A report about B, of a player in the match (k player) or of a message in its chat (k mchat), open or closed. */
const report = (mid: string, k: 'player' | 'mchat', t: number, closed: boolean) => ({
  by: A, k, tgt: B, why: 'cheat', at: t, mid, ...(k === 'mchat' ? { slot: 'k1', s: 1, q: 'good luck' } : {}),
  ...(closed ? { done: { by: 'opsAdmin01', r: 'dismissed', at: t } } : {}),
});

interface Case {
  readonly mid: string;
  /** What the prune must do: delete it, or keep it for this reason ('young' for its age). */
  readonly expect: 'go' | 'young' | 'pend' | 'running' | 'unreviewed' | 'unapplied' | 'broken' | 'reported';
  readonly what: string;
}

/** Seeds every state; returns the cases and what else was written beside them. */
async function seedWorld(t0: number): Promise<{ cases: Record<string, Case>; chats: Record<string, string> }> {
  const old = t0 - OLD * DAY;
  const cases: Record<string, Case> = {};
  const updates: Record<string, unknown> = {};
  const add = (name: string, expect: Case['expect'], what: string, node: unknown, extra: Record<string, unknown> = {}) => {
    const mid = newMid(name);
    cases[name] = { mid, expect, what };
    if (node !== undefined) updates[`matches/${mid}`] = node;
    for (const [path, value] of Object.entries(extra)) updates[path.replaceAll('$mid', mid)] = typeof value === 'function' ? value(mid) : value;
  };
  const ranked = (result: Record<string, unknown> | null, moves = 30) => matchOf('ranked', old, moves, result);
  const casual = (result: Record<string, unknown> | null, moves = 30) => matchOf('casual', old, moves, result);

  // What goes.
  add('casualGame', 'go', 'a casual game, confirmed, with a chat', casual({ claim: claim(old), ok: ok(old) }), {
    'mchat/$mid': chatOf(old), [`active/${A}`]: (mid: string) => mid,
  });
  add('casualTime', 'go', 'a casual claim final by time', casual({ claim: claim(old) }));
  add('casualVoid', 'go', 'a casual noshow void', matchOf('casual', old, 0, { void: { why: 'noshow', by: A, at: old } }, 'c'));
  add('rankedApplied', 'go', 'a ranked game, applied', ranked({ claim: claim(old), ok: ok(old), applied: { w: A, da: 16, db: -16, by: B, at: old } }), {
    [`history/${A}/$mid`]: { o: B, n: 'Bobby', w: true, d: 16, r: 1216, why: 'game', at: old },
    [`history/${B}/$mid`]: { o: A, n: 'Alice', w: false, d: -16, r: 1194, why: 'game', at: old },
  });
  add('rankedRuled', 'go', 'a ranked dispute, reviewed and ruled a no contest', ranked({
    claim: claim(old), dispute: dispute(old), ruling: { w: '', by: 'opsAdmin01', at: old, log: '-Nopslog000000000002' },
  }), { [`mod/disputes/$mid_${B}`]: (mid: string) => record(mid, 'ranked', old, true) });
  add('casualReviewed', 'go', 'a casual dispute, reviewed', casual({ claim: claim(old), dispute: dispute(old) }), {
    [`mod/disputes/$mid_${B}`]: (mid: string) => record(mid, 'casual', old, true),
  });

  // What never goes.
  add('pend', 'pend', "a ranked void that a player's rk/pend still names", matchOf('ranked', old, 0, { void: { why: 'noshow', by: A, at: old } }, 'c'), {
    [`rk/pend/${A}`]: (mid: string) => mid,
  });
  add('unreviewed', 'unreviewed', 'a casual dispute whose record waits for its review', casual({ claim: claim(old), dispute: dispute(old) }), {
    [`mod/disputes/$mid_${B}`]: (mid: string) => record(mid, 'casual', old, false),
  });
  add('noRecord', 'unreviewed', 'a casual dispute without a record (guests only)', casual({ claim: claim(old), dispute: dispute(old) }));
  add('noRuling', 'unreviewed', 'a ranked dispute, reviewed but not ruled', ranked({ claim: claim(old), dispute: dispute(old) }), {
    [`mod/disputes/$mid_${B}`]: (mid: string) => record(mid, 'ranked', old, true),
  });
  add('unapplied', 'unapplied', 'a ranked game, final, not applied', ranked({ claim: claim(old), ok: ok(old) }));
  add('ruledUnapplied', 'unapplied', 'a ranked dispute ruled for a player, not applied', ranked({
    claim: claim(old), dispute: dispute(old), ruling: { w: A, by: 'opsAdmin01', at: old, log: '-Nopslog000000000003' },
  }), { [`mod/disputes/$mid_${B}`]: (mid: string) => record(mid, 'ranked', old, true) });
  add('running', 'running', 'a ranked game nobody finished', ranked(null));
  add('setupOnly', 'running', 'a ranked handshake nobody finished', matchOf('ranked', old, 0, null, 'c'));
  // A casual match with no result goes once it is older than a day by its meta (staleMatchMs)
  // and 14 days by its newest stamp; younger, it stays.
  add('abandoned', 'go', 'a casual game nobody finished', casual(null));
  add('abandonedSetup', 'go', 'a casual handshake nobody finished', matchOf('casual', old, 0, null, 'c'));
  add('abandonedYoung', 'young', 'a casual game nobody finished, 13 days old', matchOf('casual', t0 - 13 * DAY, 30, null));
  // Open reports about a player keep their match; a closed one, or one of another kind, doesn't.
  add('reported', 'reported', 'a casual game that an open report about a player names', casual({ claim: claim(old), ok: ok(old) }), {
    'mod/reports/-Nopsreport0000000001': (mid: string) => report(mid, 'player', old, false),
  });
  add('reportedAbandoned', 'reported', 'a casual game nobody finished, named by an open report about a player', casual(null), {
    'mod/reports/-Nopsreport0000000002': (mid: string) => report(mid, 'player', old, false),
  });
  add('reportClosed', 'go', 'a casual game whose report about a player is closed', casual({ claim: claim(old), ok: ok(old) }), {
    'mod/reports/-Nopsreport0000000003': (mid: string) => report(mid, 'player', old, true),
  });
  add('reportOfChat', 'go', 'a casual game named by an open report about a message in it', casual({ claim: claim(old), ok: ok(old) }), {
    'mod/reports/-Nopsreport0000000004': (mid: string) => report(mid, 'mchat', old, false),
  });
  add('young', 'young', 'a casual game 13 days old', matchOf('casual', t0 - 13 * DAY, 30, { claim: claim(t0 - 13 * DAY), ok: ok(t0 - 13 * DAY) }));
  add('youngRuling', 'young', 'a month-old ranked void that an admin ruled two days ago', matchOf('ranked', t0 - 30 * DAY, 30, {
    void: { why: 'stale', by: A, at: t0 - 29 * DAY }, ruling: { w: '', by: 'opsAdmin01', at: t0 - 2 * DAY, log: '-Nopslog000000000004' },
  }));
  add('broken', 'broken', 'a match without its meta', { head: { seq: 3, by: A, at: old, toAct: A, h: 'h3', na: 2, nb: 1, ws: old } });

  // Chats whose match is gone.
  const chats = { oldOrphan: newMid('orphan'), youngOrphan: newMid('orphanY') };
  updates[`mchat/${chats.oldOrphan}`] = chatOf(old, 2);
  updates[`mchat/${chats.youngOrphan}`] = chatOf(t0 - DAY, 2);
  // Beside them, rows the prune must never touch.
  updates[`profiles/${A}`] = { n: 'Alice', k: 'allce', at: old };
  updates[`profiles/${B}`] = { n: 'Bobby', k: 'bobby', at: old };
  updates['config/elo/place'] = 10;
  await rest('', 'PATCH', updates);
  return { cases, chats };
}

/** Everything in the namespace but matches and mchat, to show that the prune wrote nothing else. */
async function besides(): Promise<Record<string, unknown>> {
  const all = (await rest('')) ?? {};
  delete all.matches;
  delete all.mchat;
  return all;
}

async function sizeOf(mid: string): Promise<number> {
  return jsonBytes(await rest(`matches/${mid}`)) + jsonBytes(await rest(`mchat/${mid}`));
}

/** Waits until `check` holds, asking every 50 ms. */
async function until(what: string, check: () => Promise<boolean> | boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting until ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

// ── The suite ───────────────────────────────────────────────────────────────

describe.skipIf(!DB_HOST)(`the prune command on the emulator (${PROJECT_ID}, real rules)`, { timeout: 60_000 }, () => {
  // Vitest reads a skipped describe's body too: without an emulator there is no database to build.
  const db = DB_HOST ? emulatorDatabase({ host: DB_HOST, project: PROJECT_ID }) : (undefined as never);
  const apps: FirebaseApp[] = [];

  beforeAll(async () => {
    await rest('', 'DELETE');
    await rest('.settings/rules', 'PUT', RULES);
    expect(await rest('.settings/rules')).toEqual(JSON.parse(RULES));
  });
  afterAll(async () => {
    for (const app of apps) await deleteApp(app);
    await rest('', 'DELETE');
    await rest('.settings/rules', 'PUT', OPEN_RULES);
  });

  /** A player's client under the rules: a guest's mock token, no Auth user. */
  function player(uid: string): database.Database {
    const app = initializeApp({ projectId: PROJECT_ID, databaseURL: `http://${DB_HOST}?ns=${NS}` }, `prune-${uid}-${apps.length}`);
    apps.push(app);
    const d = database.getDatabase(app);
    const [host, port] = DB_HOST.split(':');
    database.connectDatabaseEmulator(d, host, Number(port), { mockUserToken: { sub: uid, firebase: { sign_in_provider: 'anonymous' } } as never });
    return d;
  }

  describe('matches in every state', () => {
    let world: Awaited<ReturnType<typeof seedWorld>>;
    let before: Record<string, unknown>;
    let sizes: Record<string, number>;

    beforeAll(async () => {
      await rest('', 'DELETE');
      world = await seedWorld(Date.now());
      before = (await rest('')) ?? {};
      sizes = {};
      for (const [name, c] of Object.entries(world.cases)) sizes[name] = await sizeOf(c.mid);
    });

    it('a dry run writes nothing and counts each state', async () => {
      const seen: Array<{ kind: string; mid: string; hold?: string }> = [];
      const s = await prune(db, { report: (e: { kind: string; mid: string; hold?: string }) => void seen.push(e) });
      expect(await rest('')).toEqual(before);
      const cases = Object.values(world.cases);
      const count = (want: Case['expect']) => cases.filter((c) => c.expect === want).length;
      expect(s).toMatchObject({
        listed: cases.length, go: count('go'), deleted: 0, young: count('young'),
        held: {
          broken: { n: count('broken') }, pend: { n: count('pend') }, running: { n: count('running') },
          unreviewed: { n: count('unreviewed') }, unapplied: { n: count('unapplied') }, reported: { n: count('reported') },
        },
        orphans: { found: 1, deleted: 0 },
        stoppedBy: null,
      });
      for (const c of cases.filter((x) => x.expect !== 'young')) {
        const e = seen.find((x) => x.mid === c.mid);
        expect(e, c.what).toMatchObject(c.expect === 'go' ? { kind: 'would' } : { kind: 'held', hold: c.expect });
      }
      // The estimate is near what the matches really hold (these moves are short ones).
      const real = Object.entries(world.cases).filter(([, c]) => c.expect === 'go').reduce((sum, [name]) => sum + sizes[name], 0);
      expect(s.goBytes).toBeGreaterThan(real * 0.8);
      expect(s.goBytes).toBeLessThan(real * 2);
    });

    describe('with --apply', () => {
      let summary: Awaited<ReturnType<typeof prune>>;
      let rest_: Record<string, unknown>;
      beforeAll(async () => {
        summary = await prune(db, { apply: true, exact: true });
        rest_ = await besides();
      });
      const gone = async (mid: string) => (await rest(`matches/${mid}`, 'GET')) === null && (await rest(`mchat/${mid}`)) === null;
      const whole = async (name: string) => {
        const c = world.cases[name];
        return (await sizeOf(c.mid)) === sizes[name];
      };

      it('deletes exactly the settled old matches, with their chats, and counts the bytes it freed', async () => {
        const go = Object.entries(world.cases).filter(([, c]) => c.expect === 'go');
        for (const [name, c] of go) expect(await gone(c.mid), `${name}: ${c.what}`).toBe(true);
        expect(summary.deleted).toBe(go.length);
        expect(summary.chats).toBe(1);
        expect(summary.freed).toBe(go.reduce((sum, [name]) => sum + sizes[name], 0));
        expect(summary.orphans).toMatchObject({ found: 1, deleted: 1 });
      });

      it('writes nothing beside matches and in-match chats: history, records, locks and profiles stay', async () => {
        const kept = { ...before } as Record<string, unknown>;
        delete kept.matches;
        delete kept.mchat;
        expect(rest_).toEqual(kept);
        const applied = world.cases.rankedApplied.mid;
        expect(await rest(`history/${A}/${applied}`)).toMatchObject({ o: B, w: true, r: 1216 });
        expect(await rest(`mod/disputes/${world.cases.rankedRuled.mid}_${B}`)).toMatchObject({ rv: { r: 'rejected' } });
      });

      it('never a match that a player\'s rk/pend names', async () => expect(await whole('pend')).toBe(true));
      it('never a dispute whose record waits for its review', async () => expect(await whole('unreviewed')).toBe(true));
      it('never a dispute without a record: nobody could review it', async () => expect(await whole('noRecord')).toBe(true));
      it('never a ranked dispute without the admin\'s ruling, even with its records reviewed', async () => expect(await whole('noRuling')).toBe(true));
      it('never a final ranked result that is not applied', async () => expect(await whole('unapplied')).toBe(true));
      it('never a ranked dispute ruled for a player while the apply is missing', async () => expect(await whole('ruledUnapplied')).toBe(true));
      it('never a ranked match still running, in play or in its handshake', async () => {
        expect(await whole('running')).toBe(true);
        expect(await whole('setupOnly')).toBe(true);
      });
      it('a casual match nobody finished goes, in play or in its handshake, once 14 days old', async () => {
        expect(await gone(world.cases.abandoned.mid)).toBe(true);
        expect(await gone(world.cases.abandonedSetup.mid)).toBe(true);
        expect(await whole('abandonedYoung')).toBe(true);
      });
      it('never a match that an open report about a player names; a closed report or one about a message holds nothing', async () => {
        expect(await whole('reported')).toBe(true);
        expect(await whole('reportedAbandoned')).toBe(true);
        expect(await gone(world.cases.reportClosed.mid)).toBe(true);
        expect(await gone(world.cases.reportOfChat.mid)).toBe(true);
        expect(await rest('mod/reports/-Nopsreport0000000003')).toMatchObject({ k: 'player', done: { r: 'dismissed' } });
      });
      it('never a match younger than 14 days, counted from its newest stamp', async () => {
        expect(await whole('young')).toBe(true);
        expect(await whole('youngRuling')).toBe(true);
      });
      it('never a match it cannot read the meta of', async () => expect(await whole('broken')).toBe(true));
      it('a chat whose match is gone goes when it is old, and stays while it is young', async () => {
        expect(await rest(`mchat/${world.chats.oldOrphan}`)).toBeNull();
        expect(await rest(`mchat/${world.chats.youngOrphan}/h`)).toMatchObject({ s: 2 });
      });

      it('under the rules, players still read their history, and clear a lock on a deleted match', async () => {
        const alice = player(A);
        const row = await database.get(database.ref(alice, `history/${A}/${world.cases.rankedApplied.mid}`));
        expect(row.val()).toMatchObject({ o: B, n: 'Bobby', w: true });
        // The match is gone, so its lock may go (CONTRACT §4.3), and nothing brings the match back.
        expect(await rest(`active/${A}`)).toBe(world.cases.casualGame.mid);
        await database.remove(database.ref(alice, `active/${A}`));
        expect(await rest(`active/${A}`)).toBeNull();
        await expect(database.set(database.ref(alice, `matches/${world.cases.casualGame.mid}/presence/${A}`), { on: false, at: database.serverTimestamp() }))
          .rejects.toThrow(/permission/i);
        expect(await rest(`matches/${world.cases.casualGame.mid}`)).toBeNull();
      });

      it('a second run finds nothing more to delete', async () => {
        const again = await prune(db, { apply: true });
        expect(again).toMatchObject({ deleted: 0, orphans: { found: 0 } });
      });
    });
  });

  describe('a run stopped in the middle', () => {
    let mids_: string[];
    let sizes: number[];
    beforeAll(async () => {
      await rest('', 'DELETE');
      const old = Date.now() - OLD * DAY;
      const updates: Record<string, unknown> = {};
      mids_ = Array.from({ length: 7 }, (_, i) => newMid(`stop${i}`)).sort();
      mids_.forEach((mid, i) => {
        updates[`matches/${mid}`] = matchOf('casual', old, 10 + i, { claim: claim(old), ok: ok(old) });
        if (i % 2 === 0) updates[`mchat/${mid}`] = chatOf(old, 1 + i);
      });
      await rest('', 'PATCH', updates);
      sizes = [];
      for (const mid of mids_) sizes.push(await sizeOf(mid));
    });

    /** Each match whole (as seeded) or gone with its chat; never a part of one. */
    async function states(): Promise<Array<'whole' | 'gone'>> {
      const out: Array<'whole' | 'gone'> = [];
      for (const [i, mid] of mids_.entries()) {
        const size = await sizeOf(mid);
        if (size === 0) out.push('gone');
        else if (size === sizes[i]) out.push('whole');
        else throw new Error(`${mid} is neither whole nor gone (${size} of ${sizes[i]} bytes)`);
      }
      return out;
    }

    it('stops at --max, then by a stop signal, and the next run finishes: each match whole or gone, the bytes add up', async () => {
      const first = await prune(db, { apply: true, exact: true, max: 3 });
      expect(first).toMatchObject({ deleted: 3, stoppedBy: 'max' });
      expect(await states()).toEqual(['gone', 'gone', 'gone', 'whole', 'whole', 'whole', 'whole']);

      let asked = 0;
      const second = await prune(db, { apply: true, exact: true, shouldStop: () => ++asked > 2 });
      expect(second).toMatchObject({ deleted: 2, stoppedBy: 'stopped' });
      expect(await states()).toEqual(['gone', 'gone', 'gone', 'gone', 'gone', 'whole', 'whole']);

      const third = await prune(db, { apply: true, exact: true });
      expect(third).toMatchObject({ deleted: 2, stoppedBy: null });
      expect(await states()).toEqual(Array(7).fill('gone'));
      expect(first.freed + second.freed + third.freed).toBe(sizes.reduce((x, y) => x + y, 0));
      expect(first.chats + second.chats + third.chats).toBe(4);
    });
  });

  it('a chat whose match came after the list of matches was read stays, though it looks like an orphan', async () => {
    await rest('', 'DELETE');
    const old = Date.now() - OLD * DAY;
    const mid = newMid('late');
    await rest('', 'PATCH', { [`matches/${mid}`]: matchOf('casual', old, 4, { claim: claim(old), ok: ok(old) }), [`mchat/${mid}`]: chatOf(old) });
    // The list of matches is read before the match exists; the list of chats after.
    const late = { ...db, get: async (path: string, o?: { shallow?: boolean }) => (path === 'matches' ? null : db.get(path, o)) };
    const s = await prune(late, { apply: true });
    expect(s).toMatchObject({ listed: 0, deleted: 0, orphans: { found: 0, deleted: 0 } });
    expect(await rest(`mchat/${mid}/h`)).toMatchObject({ s: 3 });
  });

  describe('an open report about a player, under the rules (review quota Q5)', () => {
    let mid: string;
    beforeAll(async () => {
      await rest('', 'DELETE');
      await rest('config', 'PUT', TEST_CONFIG);
      const old = Date.now() - OLD * DAY;
      mid = newMid('report');
      // A casual game that B conceded 20 days ago; both players have gone.
      await rest('', 'PATCH', { [`matches/${mid}`]: matchOf('casual', old, 4, { claim: { w: A, why: 'concede', by: B, at: old, seq: 4, h: 'h4' } }) });
    });

    /** A report about a player, filed by a player of the match through the rules. */
    async function fileReport(who: database.Database, by: string, tgt: string): Promise<string> {
      const id = database.push(database.ref(who, 'mod/reports')).key!;
      const rates = await rest(`rate/${by}`);
      await database.update(database.ref(who), reportUpdate({ id, by, tgt, rates, day: utcDay(Date.now()), why: 'cheat', k: 'player', mid }, database.serverTimestamp()));
      return id;
    }

    it('keeps the match while the report is open, where its players can report it again, and deletes it once it is closed', async () => {
      const alice = player(A);
      const first = await fileReport(alice, A, B);
      const kept = await prune(db, { apply: true });
      expect(kept).toMatchObject({ deleted: 0, held: { reported: { n: 1 } } });
      expect(await rest(`matches/${mid}/meta`)).toMatchObject({ a: A, b: B });
      // The other player reports the same match: the rules still find its players in it.
      const second = await fileReport(player(B), B, A);
      // Staff close both; the next run deletes the match, and the reports stay.
      for (const id of [first, second]) await rest(`mod/reports/${id}/done`, 'PUT', { by: 'opsAdmin01', r: 'dismissed', at: Date.now() });
      const after = await prune(db, { apply: true });
      expect(after).toMatchObject({ deleted: 1, held: { reported: { n: 0 } } });
      expect(await rest(`matches/${mid}`)).toBeNull();
      expect(await rest(`mod/reports/${first}`)).toMatchObject({ k: 'player', mid, done: { r: 'dismissed' } });
      // Only now is there nothing left to check a new report against.
      await new Promise((resolve) => setTimeout(resolve, TEST_CONFIG.limits.repMs + 200));
      await expect(fileReport(alice, A, B)).rejects.toThrow(/permission/i);
    });
  });

  describe('the presence sweep beside the prune (review quota Q3)', () => {
    /** Who is online, as a player's lobby list reads it through the rules. */
    async function lobby(d: database.Database): Promise<string[]> {
      const q = database.query(database.ref(d, 'presence'), database.orderByChild('on'), database.equalTo(true), database.limitToFirst(ONLINE_QUERY_LIMIT));
      return Object.keys((await database.get(q)).val() ?? {}).sort();
    }

    it('sets offline only the rows that have said online for 12 hours or more, and writes only on and at', async () => {
      await rest('', 'DELETE');
      const now = Date.now();
      const rows = {
        ghostGuest: { on: true, at: now - 3 * DAY, n: 'Guest-1234', st: 'lobby' },
        ghostUser: { on: true, at: now - 12 * HOUR - 60_000, n: 'Bobby', st: 'queue' },
        fresh: { on: true, at: now - 11 * HOUR, n: 'Guest-5678', st: 'match' },
        offline: { on: false, at: now - 3 * DAY, n: 'Guest-9999', st: 'lobby' },
        fragment: { on: false, at: now - 3 * DAY },
      };
      await rest('', 'PATCH', { presence: rows, [`profiles/${B}`]: { n: 'Bobby', k: 'bobby', at: now - 3 * DAY } });
      const before = await rest('');

      const dry = await sweep(db);
      expect(dry).toMatchObject({ online: 3, stale: 2, oldest: expect.any(Number), swept: 0, stoppedBy: null });
      expect(dry.oldest).toBeGreaterThanOrEqual(3 * DAY);
      expect(await rest('')).toEqual(before);

      const t = Date.now();
      const s = await sweep(db, { apply: true });
      expect(s).toMatchObject({ online: 3, stale: 2, swept: 2, stoppedBy: null });
      const after = await rest('presence');
      for (const uid of ['ghostGuest', 'ghostUser'] as const) {
        // The name and the status stay; `at` is the server's time of the sweep.
        expect(after[uid], uid).toEqual({ ...rows[uid], on: false, at: expect.any(Number) });
        expect(after[uid].at, uid).toBeGreaterThanOrEqual(t - 1000);
      }
      for (const uid of ['fresh', 'offline', 'fragment'] as const) expect(after[uid], uid).toEqual(rows[uid]);
      expect(await rest(`profiles/${B}`)).toEqual(before.profiles[B]);
      expect(await sweep(db, { apply: true })).toMatchObject({ online: 1, stale: 0, swept: 0 });
    });

    it('a row a script left online without its handler goes offline for good; a player who is really online turns its own row back on', async () => {
      await rest('', 'DELETE');
      // The ghost: a guest writes its row online through the rules without arming onDisconnect, and leaves.
      const G = 'opsGhost03';
      const ghost = player(G);
      await database.set(database.ref(ghost, `presence/${G}`), { on: true, at: database.serverTimestamp(), n: 'Guest-4321', st: 'lobby' });
      database.goOffline(ghost);
      expect(await rest(`presence/${G}`)).toMatchObject({ on: true, n: 'Guest-4321' });

      // The honest player: the app's own presence, connected, its handler armed.
      const H = 'opsHonest04';
      const honest = player(H);
      const errors: unknown[] = [];
      const presence = startPresence({ db: honest, sdk: { database } } as unknown as FirebaseClient, { uid: H, name: 'Guest-1234', onError: (e) => errors.push(e) });
      await until('the player is connected', () => presence.isConnected());
      await presence.setStatus('lobby'); // resolves once its row is written
      expect(await rest(`presence/${H}`)).toMatchObject({ on: true, n: 'Guest-1234', st: 'lobby' });
      expect(await lobby(honest)).toEqual([G, H]);
      const seen: unknown[] = [];
      const off = database.onValue(database.ref(honest, `presence/${H}/on`), (snap) => void seen.push(snap.val()));
      await until('the listener has the row', () => seen.length > 0);

      // Neither row is 12 hours old yet: judge them as the sweep would 13 hours from now.
      const t = Date.now();
      const s = await sweep(db, { apply: true, now: t + 13 * HOUR });
      expect(s).toMatchObject({ online: 2, stale: 2, swept: 2 });
      await until('the player turns its row back on', async () => (await rest(`presence/${H}`))?.on === true);
      const healed = await rest(`presence/${H}`);
      expect(healed).toEqual({ on: true, at: expect.any(Number), n: 'Guest-1234', st: 'lobby' });
      expect(healed.at).toBeGreaterThanOrEqual(t - 1000);
      // It was offline in between, as the player's own client saw it.
      expect(seen[0]).toBe(true);
      expect(seen).toContain(false);
      expect(seen.at(-1)).toBe(true);
      expect(await rest(`presence/${G}`)).toEqual({ on: false, at: expect.any(Number), n: 'Guest-4321', st: 'lobby' });
      expect(await lobby(honest)).toEqual([H]);
      expect(errors).toEqual([]);

      off();
      await presence.stop();
      expect(await rest(`presence/${H}`)).toMatchObject({ on: false, n: 'Guest-1234' });
    });

    describe('its command line', () => {
      const cli = (...args: string[]) => {
        const r = spawnSync(process.execPath, ['tools/prune/sweep.mjs', '--project', PROJECT_ID, '--emulator', DB_HOST, ...args], {
          cwd: BOT_DEMO, encoding: 'utf8', timeout: 60_000, env: { ...process.env, FIREBASE_DATABASE_EMULATOR_HOST: '' },
        });
        return { code: r.status, out: r.stdout.trim().split('\n'), err: r.stderr };
      };

      it('says what it would set offline and writes nothing; then sets it offline', async () => {
        await rest('', 'DELETE');
        const now = Date.now();
        await rest('presence', 'PUT', {
          ghostCli: { on: true, at: now - 2 * DAY, n: 'Guest-1111', st: 'lobby' },
          freshCli: { on: true, at: now - HOUR, n: 'Guest-2222', st: 'lobby' },
        });
        const dry = cli('--list');
        expect(dry.code, dry.err).toBe(0);
        expect(dry.out).toEqual([
          `Scape sweep: the emulator at ${DB_HOST}, namespace ${NS}. Dry run: nothing is written.`,
          'would set offline ghostCli: 48 hours',
          'Would set 1 row offline that says online for 12 hours or more (the oldest 48 hours).',
          'Found 2 rows that say online.',
          'Nothing was written. Add --apply to set them offline.',
        ]);
        expect(await rest('presence/ghostCli/on')).toBe(true);

        const apply = cli('--apply', '--list');
        expect(apply.code, apply.err).toBe(0);
        expect(apply.out).toEqual([
          `Scape sweep: the emulator at ${DB_HOST}, namespace ${NS}. Writing.`,
          'set offline ghostCli: 48 hours',
          'Set 1 of 1 row offline that said online for 12 hours or more (the oldest 48 hours).',
          'Found 2 rows that say online.',
        ]);
        expect(await rest('presence')).toEqual({
          ghostCli: { on: false, at: expect.any(Number), n: 'Guest-1111', st: 'lobby' },
          freshCli: { on: true, at: now - HOUR, n: 'Guest-2222', st: 'lobby' },
        });
      });

      it('refuses a project that is not an emulator one, a host that is not this machine, and an unknown option', () => {
        const run = (...args: string[]) => spawnSync(process.execPath, ['tools/prune/sweep.mjs', ...args], { cwd: BOT_DEMO, encoding: 'utf8' });
        const real = run('--project', 'scape-123', '--emulator', DB_HOST);
        expect(real.status).toBe(2);
        expect(real.stderr).toMatch(/an emulator project starts with demo-/);
        const far = run('--emulator', '192.0.2.1:9100');
        expect(far.status).toBe(2);
        expect(far.stderr).toMatch(/on this machine/);
        const odd = run('--hours', '1', '--emulator', DB_HOST);
        expect(odd.status).toBe(2);
        expect(odd.stderr).toMatch(/unknown option --hours\nusage: node tools\/prune\/sweep\.mjs/);
      });
    });
  });

  describe('the command line', () => {
    const cli = (...args: string[]) => {
      const r = spawnSync(process.execPath, ['tools/prune/prune.mjs', '--project', PROJECT_ID, '--emulator', DB_HOST, ...args], {
        cwd: BOT_DEMO, encoding: 'utf8', timeout: 60_000, env: { ...process.env, FIREBASE_DATABASE_EMULATOR_HOST: '' },
      });
      return { code: r.status, out: r.stdout.trim().split('\n'), err: r.stderr };
    };
    let mids2: string[];
    beforeAll(async () => {
      await rest('', 'DELETE');
      const old = Date.now() - OLD * DAY;
      mids2 = [newMid('cliA'), newMid('cliB'), newMid('cliRun')].sort();
      await rest('', 'PATCH', {
        [`matches/${mids2[0]}`]: matchOf('casual', old, 5, { claim: claim(old), ok: ok(old) }),
        [`matches/${mids2[1]}`]: matchOf('casual', old, 5, { claim: claim(old), ok: ok(old) }),
        [`matches/${mids2[2]}`]: matchOf('ranked', old, 5, null), // a casual one would go after a day
      });
    });

    it('says what it would delete and deletes nothing; then deletes in steps', async () => {
      const dry = cli('--list');
      expect(dry.code, dry.err).toBe(0);
      expect(dry.out[0]).toBe(`Scape prune: the emulator at ${DB_HOST}, namespace ${NS}. Dry run: nothing is deleted.`);
      expect(dry.out).toContain(`keep ${mids2[2]}: still running (no final result), 20 days`);
      expect(dry.out.filter((line) => /^would delete -Nopscli[AB]0+\d+: 20 days, about \d+ bytes$/.test(line))).toHaveLength(2);
      expect(dry.out).toContain('Kept although old: 1 still running (no final result) (oldest 20 days).');
      expect(dry.out.at(-1)).toBe('Nothing was deleted. Add --apply to delete.');
      expect(dry.out.some((line) => /^Would delete 2 matches older than 14 days: about 0\.0\d\d MB\.$/.test(line))).toBe(true);
      expect(Object.keys(await rest('matches', 'GET'))).toHaveLength(3);

      const step = cli('--apply', '--max', '1', '--list');
      expect(step.code, step.err).toBe(0);
      expect(step.out.filter((line) => line.startsWith('deleted '))).toEqual([expect.stringMatching(new RegExp(`^deleted ${mids2[0]}: \\d+ bytes$`))]);
      expect(step.out).toContain('Stopped at --max. Run the same command again to go on.');

      const rest2 = cli('--apply');
      expect(rest2.code, rest2.err).toBe(0);
      expect(rest2.out.some((line) => /^Deleted 1 match \(0 with a chat\): 0\.0\d\d MB freed \(estimated from their move counts\)\.$/.test(line))).toBe(true);
      expect(Object.keys(await rest('matches', 'GET'))).toEqual([mids2[2]]);
    });

    it('refuses a project that is not an emulator one, and a host that is not this machine', () => {
      const real = spawnSync(process.execPath, ['tools/prune/prune.mjs', '--project', 'scape-123', '--emulator', DB_HOST], { cwd: BOT_DEMO, encoding: 'utf8' });
      expect(real.status).toBe(2);
      expect(real.stderr).toMatch(/an emulator project starts with demo-/);
      const far = spawnSync(process.execPath, ['tools/prune/prune.mjs', '--emulator', '192.0.2.1:9100'], { cwd: BOT_DEMO, encoding: 'utf8' });
      expect(far.status).toBe(2);
      expect(far.stderr).toMatch(/on this machine/);
    });
  });
});
