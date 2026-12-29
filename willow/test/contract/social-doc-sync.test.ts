// Keeps docs/multiplayer/SOCIAL.md and src/net/social-contract.ts in step. The
// doc's tables between <!-- social-…:begin/end --> must equal what the code
// exports and what its update builders write: each builder is called exactly as
// the doc writes it, and the paths, fields and stamps that come out are
// compared with the doc's.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as S from '../../src/net/social-contract';
import { SOCIAL_CONFIG_KEYS } from './social-config-keys';

const DOC = readFileSync(fileURLToPath(new URL('../../../docs/multiplayer/SOCIAL.md', import.meta.url)), 'utf8');
const exported = S as unknown as Record<string, unknown>;
type Fn = (...args: unknown[]) => unknown;

const TS = { '.sv': 'timestamp' }; // what firebase's serverTimestamp() returns
const MID = '-NtestMatch000000001';
const RID = '-NtestReport00000001';
const LOG = '-NtestLogEntry000001';
const DAY = 20_804;

/** One input that suits every update builder: each takes the fields it knows. */
const INPUT = {
  by: 'p1',
  to: 'p2',
  uid: 'p2',
  tgt: 'p2',
  rates: null,
  day: DAY,
  n: 'Alice',
  toName: 'Bob',
  t: 'hello',
  st: true,
  head: { s: 6, d: DAY, dn: 2 },
  mid: MID,
  id: RID,
  log: LOG,
  k: 'lobby',
  s: 7,
  q: 'hello',
  why: 'abuse',
  note: 'twice today',
  mu: S.SANCTION_FOREVER,
  until: S.SANCTION_FOREVER,
  msg: { s: 7, by: 'p2', t: 'hello' },
};
/** The arguments of the update builders, by the names the doc gives them. */
const UPDATE_ARGS: Record<string, unknown> = {
  p: INPUT,
  ts: TS,
  rings: S.RINGS,
  by: 'p1',
  from: 'p2',
  to: 'p2',
  friend: 'p2',
  uid: 'p2',
  id: RID,
  r: 'acted',
  frOff: true,
  onlyFriends: false,
};
/** What the same names mean inside a path. p1 writes and p2 is the other player, so a swapped pair shows. */
const UPDATE_IDS: Record<string, string> = { by: 'p1', from: 'p2', to: 'p2', friend: 'p2', uid: 'p2', tgt: 'p2', lo: 'p1', hi: 'p2', mid: MID, id: RID, log: LOG, s: '7', slot: 'k7' };

/** The same two tables for the path builders. */
const PATH_ARGS: Record<string, unknown> = { uid: 'p1', friend: 'p2', blocked: 'p2', other: 'p2', to: 'p2', from: 'p1', u: 'p2', v: 'p1', kind: 'dm', s: 7, mid: MID, id: RID };
const PATH_IDS: Record<string, string> = { uid: 'p1', friend: 'p2', blocked: 'p2', other: 'p2', to: 'p2', from: 'p1', lo: 'p1', hi: 'p2', kind: 'dm', slot: 'k7', mid: MID, id: RID };

// ---------------------------------------------------------------------------
// Reading the doc.

/** The rows of the markdown table between <!-- name:begin --> and <!-- name:end -->. */
function tableRows(name: string): string[][] {
  const begin = DOC.indexOf(`<!-- ${name}:begin -->`);
  const end = DOC.indexOf(`<!-- ${name}:end -->`);
  expect(begin, `${name}:begin marker`).toBeGreaterThanOrEqual(0);
  expect(end, `${name}:end marker`).toBeGreaterThan(begin);
  const lines = DOC.slice(begin, end)
    .split('\n')
    .filter((l) => l.startsWith('|'));
  expect(lines.length, `${name} table`).toBeGreaterThan(2);
  return lines.slice(2).map((l) => l.split('|').slice(1, -1).map((c) => c.trim()));
}

/** The `code` spans of a cell, without their quotes. */
const codes = (cell: string): string[] => [...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
/** A cell that lists code spans, or says "none". Nothing else may stand between them. */
function listOf(cell: string): string[] {
  if (cell === 'none') return [];
  expect(cell, 'a list of `code` spans').toMatch(/^`[^`]+`(, `[^`]+`)*$/);
  return codes(cell);
}

/** Puts ids into a path template. Throws on a name that has no value. */
function fill(template: string, ids: Record<string, string>): string {
  return template.replace(/\{([a-z]+)\}/gi, (_, name: string) => {
    if (!(name in ids)) throw new Error(`no value for {${name}} in ${template}`);
    return ids[name];
  });
}

/** Calls an exported builder as the doc writes it, for example `friendPath(uid, friend)`. */
function call(cell: string, args: Record<string, unknown>): { name: string; result: unknown } {
  const m = /^`([A-Za-z]+)\(([^)]*)\)`$/.exec(cell);
  expect(m, `builder cell ${cell}`).not.toBeNull();
  const [, name, list] = m as RegExpExecArray;
  const fn = exported[name] as Fn;
  expect(typeof fn, name).toBe('function');
  const names = list.split(',').map((a) => a.trim()).filter(Boolean);
  for (const a of names) expect(a in args, `${name}: unknown argument ${a}`).toBe(true);
  // `rings` is optional, so it doesn't count in fn.length.
  expect(names.filter((a) => a !== 'rings').length, `${name}: number of arguments`).toBe(fn.length);
  return { name, result: fn(...names.map((a) => args[a])) };
}

const functionsNamed = (ending: string): string[] =>
  Object.keys(exported).filter((k) => k.endsWith(ending) && typeof exported[k] === 'function').sort();

// ---------------------------------------------------------------------------
// What the code writes: every update of the doc's table, plus a report of each
// kind (the table's input files a lobby report).

type Update = Record<string, unknown>;
const updateRows = (): string[][] => tableRows('social-updates');
const documentedUpdates = (): Update[] => updateRows().map(([builder]) => call(builder, UPDATE_ARGS).result as Update);
const reportsOfEachKind = (): Update[] => S.REPORT_KINDS.map((k) => S.reportUpdate({ ...INPUT, k } as unknown as S.ReportInput, TS));
/** Every value the builders write, as [path, value]. */
const written = (): Array<[string, unknown]> => [...documentedUpdates(), ...reportsOfEachKind()].flatMap((u) => Object.entries(u)).filter(([, v]) => v !== null);

// ---------------------------------------------------------------------------

describe('SOCIAL.md stays in step with social-contract.ts', () => {
  it('constants: every exported number is listed with its value and its test value', () => {
    const value: Record<string, number> = {};
    const testValue: Record<string, number> = {};
    for (const [name, v, t] of tableRows('social-constants')) {
      const [key] = listOf(name);
      expect(key in value, `duplicate row ${key}`).toBe(false);
      expect(v, key).toMatch(/^[0-9]+$/);
      expect(t, key).toMatch(/^[0-9]+$/);
      value[key] = Number(v);
      testValue[key] = Number(t);
    }
    const numbers = Object.fromEntries(Object.entries(exported).filter(([, v]) => typeof v === 'number')) as Record<string, number>;
    const mutes = Object.fromEntries(Object.entries(S.MUTE_MS).map(([k, v]) => [`MUTE_MS.${k}`, v]));
    const want = { ...numbers, ...mutes };
    expect(value).toEqual(want);
    expect(testValue).toEqual({ ...want, LOBBY_RING: S.TEST_RINGS.lobby, DM_RING: S.TEST_RINGS.dm, MCHAT_RING: S.TEST_RINGS.mchat });
  });

  it('message text: the two lists of characters', () => {
    const ranges = (cell: string) =>
      cell.split(', ').map((r) => {
        const m = /^U\+([0-9A-F]{4})(?:-([0-9A-F]{4}))?$/.exec(r);
        expect(m, r).not.toBeNull();
        const [, first, last] = m as RegExpExecArray;
        return [Number.parseInt(first, 16), Number.parseInt(last ?? first, 16)];
      });
    const doc = Object.fromEntries(tableRows('social-text').map(([name, units]) => [listOf(name)[0], ranges(units)]));
    expect(doc).toEqual({ TEXT_NEVER_RANGES: S.TEXT_NEVER_RANGES, TEXT_BLANK_RANGES: S.TEXT_BLANK_RANGES });
  });

  it('/config keys: the same list, in the same order, each with a description', () => {
    const rows = tableRows('social-config');
    expect(rows.map(([key]) => listOf(key)[0])).toEqual(SOCIAL_CONFIG_KEYS);
    for (const [key, what] of rows) expect(what.length, key).toBeGreaterThan(10);
  });

  it('vocabularies: every exported word list', () => {
    const doc = Object.fromEntries(tableRows('social-vocab').map(([name, words]) => [listOf(name)[0], listOf(words)]));
    const isWordList = (v: unknown): v is string[] => Array.isArray(v) && v.every((w) => typeof w === 'string');
    const want = Object.fromEntries(Object.entries(exported).filter(([, v]) => isWordList(v)));
    expect(Object.keys(want).length).toBeGreaterThan(4);
    expect(doc).toEqual(want);
  });

  it('paths: every builder gives the documented path, and every builder is listed', () => {
    const listed: string[] = [];
    for (const [pathCell, builderCell] of tableRows('social-paths')) {
      const want = fill(listOf(pathCell)[0], PATH_IDS);
      const root = /^`([A-Z_]+_ROOT)`$/.exec(builderCell);
      if (root) {
        expect(exported[root[1]], root[1]).toBe(want);
        continue;
      }
      const { name, result } = call(builderCell, PATH_ARGS);
      expect(result, name).toBe(want);
      listed.push(name);
    }
    expect(listed.sort()).toEqual(functionsNamed('Path'));
  });

  it('roots: every …_ROOT is given with its value', () => {
    const roots = Object.entries(exported).filter(([k]) => k.endsWith('_ROOT'));
    expect(roots.length).toBeGreaterThan(10);
    for (const [name, value] of roots) expect(DOC, name).toContain(`\`${name}\` = \`${String(value)}\``);
  });

  it('updates: every builder writes and deletes exactly the documented paths', () => {
    const listed: string[] = [];
    for (const [builder, writes, deletes] of updateRows()) {
      const { name, result } = call(builder, UPDATE_ARGS);
      const map = result as Update;
      const paths = (isDelete: boolean) => Object.keys(map).filter((p) => (map[p] === null) === isDelete);
      const want = (cell: string) => listOf(cell).map((t) => fill(t, UPDATE_IDS));
      expect(paths(false).sort(), `${name} writes`).toEqual(want(writes).sort());
      expect(paths(true).sort(), `${name} deletes`).toEqual(want(deletes).sort());
      listed.push(name);
    }
    expect(listed.sort()).toEqual(functionsNamed('Update'));
  });

  // Whole rows matter for security: the rules check a row as it ends up, and a
  // field left out would keep its old value (SOCIAL.md §4, VERDICT-P1 A10).
  it('value shapes: every builder writes whole rows with the documented fields, and each documented shape is written', () => {
    const rows = tableRows('social-paths')
      .filter(([, , value, writers]) => value.startsWith('`{') && writers !== '(container)')
      .map(([path, , value]) => {
        const fields = codes(value)[0].replace(/[{}]/g, '').split(',').map((f) => f.trim());
        return {
          path: listOf(path)[0],
          matches: new RegExp(`^${listOf(path)[0].replace(/\{[a-z]+\}/gi, '[^/]+')}$`),
          required: fields.filter((f) => !f.endsWith('?')),
          optional: fields.filter((f) => f.endsWith('?')).map((f) => f.slice(0, -1)),
          seen: new Set<string>(),
          count: 0,
        };
      });
    for (const [path, value] of written()) {
      const row = rows.find((r) => r.matches.test(path));
      expect(row, `no shape for ${path}`).toBeDefined();
      if (!row) continue;
      const v = value as Record<string, unknown>;
      // Reports and log entries carry the fields of their kind or act as well (§4.9, §4.10).
      const extra: readonly string[] =
        row.path === 'mod/reports/{id}' ? S.REPORT_FIELDS[v.k as S.ReportKind] : row.path === 'mod/log/{id}' ? S.MOD_ACT_FIELDS[v.act as S.ModAct] : [];
      const keys = Object.keys(v);
      expect(keys.filter((k) => !row.optional.includes(k)).sort(), path).toEqual([...row.required, ...extra].sort());
      for (const k of keys) row.seen.add(k);
      row.count++;
    }
    for (const row of rows) {
      expect(row.count, `${row.path} is never written`).toBeGreaterThan(0);
      // An optional field is written with its value by some builder, or it has its own row and its own builder.
      for (const f of row.optional) expect(row.seen.has(f) || rows.some((r) => r.path === `${row.path}/${f}`), `${row.path}: ${f}`).toBe(true);
    }
  });

  it('rate kinds: what each stamp names', () => {
    const means: Record<string, string | undefined> = {
      none: undefined,
      'the match id': MID,
      "the partner's uid": 'p2',
      "the recipient's uid": 'p2',
      "the report's id": RID,
      'the blocked uid': 'p2',
      "the friend's uid": 'p2',
    };
    const rows = tableRows('social-kinds');
    expect(rows.map(([kind]) => listOf(kind)[0])).toEqual([...S.RATE_KINDS]);
    for (const [kindCell, x] of rows) {
      const kind = listOf(kindCell)[0];
      expect(x in means, `${kind}: ${x}`).toBe(true);
      const stamps = written().filter(([path]) => path === `rate/p1/${kind}`);
      if (kind === 'disp' || kind === 'chal') {
        expect(stamps).toEqual([]); // contract.ts writes these (disputeRecordUpdate, challengeUpdate)
        continue;
      }
      expect(stamps.length, kind).toBeGreaterThan(0);
      for (const [, v] of stamps) expect((v as { x?: string }).x, kind).toBe(means[x]);
    }
  });

  it('reports: the evidence fields of every kind', () => {
    const rows = tableRows('social-reports');
    expect(rows.map(([kind]) => listOf(kind)[0])).toEqual([...S.REPORT_KINDS]);
    for (const [kind, fields] of rows) expect(listOf(fields), kind).toEqual([...S.REPORT_FIELDS[listOf(kind)[0] as S.ReportKind]]);
  });

  it('log entries: the fields of every act, and the record written with it', () => {
    const rows = tableRows('social-acts');
    expect(rows.map(([act]) => listOf(act)[0])).toEqual([...S.MOD_ACTS]);
    const updates = documentedUpdates();
    const here = new Set<string>();
    for (const [actCell, who, , fields, link] of rows) {
      const act = listOf(actCell)[0] as S.ModAct;
      expect(['staff', 'admin'], act).toContain(who);
      expect(listOf(fields), act).toEqual([...S.MOD_ACT_FIELDS[act]]);
      // The acts that this file writes: the same update touches the record the doc names.
      for (const u of updates) {
        const entry = Object.entries(u).find(([p, v]) => p.startsWith('mod/log/') && (v as { act?: string } | null)?.act === act);
        if (!entry) continue;
        here.add(act);
        expect(Object.keys(u), act).toContain(fill(codes(link)[0], UPDATE_IDS));
      }
    }
    expect([...here].sort()).toEqual(['del', 'mute', 'prem', 'rban', 'unmute']);
  });

  it('the lobby seed is the one in the code', () => {
    const seed = Object.entries(S.LOBBY_HEAD_SEED).map(([k, v]) => `${k}: ${v}`).join(', ');
    expect(DOC).toContain(`\`LOBBY_HEAD_SEED\` (\`{${seed}}\`)`);
  });

  it('names every export', () => {
    const missing = Object.keys(exported).filter((name) => !new RegExp(`\`${name}\\b`).test(DOC));
    expect(missing).toEqual([]);
  });

  it('points only to sections that exist', () => {
    const sections = new Set([...DOC.matchAll(/^#{2,3} ([0-9]+(?:\.[0-9]+)?)\.? /gm)].map((m) => m[1]));
    expect(sections.size).toBeGreaterThan(20);
    // "CONTRACT §4.2" and "plan (§2.4, …)" point into other documents.
    const own = DOC.replace(/CONTRACT §[0-9.]+/g, '').replace(/plan \([^)]*\)/g, '');
    const missing = [...own.matchAll(/§([0-9]+(?:\.[0-9]+)?)/g)].map((m) => m[1]).filter((ref) => !sections.has(ref));
    expect(missing).toEqual([]);
  });
});
