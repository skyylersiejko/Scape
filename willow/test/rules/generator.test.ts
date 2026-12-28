// The rules generator (tools/rules): freshness of the committed file, size
// caps, determinism, the macros, and the checks that run on every build, each
// with a mistake it has to find and the right form it has to let pass.
// No emulator needed.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { LIMITS, TEST_LIMITS, TOP_LEVEL_NAMES, emailKey, usernameKey, utcDay } from '../../src/net/contract';
import { RINGS, TEST_RINGS, TEXT_RE, ringSlot } from '../../src/net/social-contract';
import { HARMLESS, checkRules, findProblems } from '../../tools/rules/lib/checks.mjs';
import { BUMPED, CFG, CFGN, CFG_AT, DAY, EKEY, FOLD, KEY, SLOT, and, group, not, oneOf, or, re, tern } from '../../tools/rules/lib/expr.mjs';
import { checkWords } from '../../tools/rules/lib/params.mjs';
import {
  MAX_EXPRESSION_BYTES,
  MAX_RULES_BYTES,
  buildRules,
  buildRulesText,
  checkLimits,
  expressions,
  renderRules,
} from '../../tools/rules/lib/rules.mjs';
import { key } from './helpers';

const COMMITTED = new URL('../../../database.rules.json', import.meta.url);

type Node = { [k: string]: unknown };
const TEST = { limits: TEST_LIMITS, rings: TEST_RINGS };

describe('rules generator', () => {
  it('the committed database.rules.json is the output for production LIMITS (npm run rules:check)', () => {
    expect(readFileSync(COMMITTED, 'utf8')).toBe(buildRulesText());
    expect(buildRulesText({ limits: LIMITS, rings: RINGS })).toBe(buildRulesText());
  });

  it('is deterministic and valid JSON with the denied-by-default root and every top-level name of the contract', () => {
    const a = buildRulesText(TEST);
    expect(buildRulesText(TEST)).toBe(a);
    const parsed = JSON.parse(a) as { rules: Node };
    expect(parsed.rules['.read']).toBe(false);
    expect(parsed.rules['.write']).toBe(false);
    expect(Object.keys(parsed.rules)).toEqual(['.read', '.write', ...TOP_LEVEL_NAMES]);
  });

  it('writes plain ASCII that says the same: what is above it, the text format needs as characters, becomes \\uXXXX', () => {
    const text = buildRulesText();
    expect(text).toMatch(/^[\n\x20-\x7e]*$/);
    expect(JSON.parse(text)).toEqual(JSON.parse(JSON.stringify(buildRules())));
    expect(text).toContain('\\u202f');
    const { t } = buildRules().rules.chat.g.m.$slot;
    expect(t['.validate']).toContain(`newData.val().matches(/${TEXT_RE.source}/)`);
  });

  it('stays under the size caps: file <= 256 KiB, every expression <= 16 KiB', () => {
    for (const options of [{}, TEST]) {
      const text = buildRulesText(options);
      const { total, largest } = checkLimits(text);
      expect(total).toBeLessThanOrEqual(MAX_RULES_BYTES);
      expect(largest.bytes).toBeLessThanOrEqual(MAX_EXPRESSION_BYTES);
      for (const [, , expr] of expressions(JSON.parse(text))) {
        expect(Buffer.byteLength(expr)).toBeLessThanOrEqual(MAX_EXPRESSION_BYTES);
      }
    }
    expect(MAX_RULES_BYTES).toBe(256 * 1024);
    expect(MAX_EXPRESSION_BYTES).toBe(16 * 1024);
  });

  it('rejects oversized output, an oversized expression, and email_verified !== false (checked offline)', () => {
    const big = { rules: { x: { '.read': `auth != null && ${'true && '.repeat(2100)}true` } } };
    expect(() => checkLimits(renderRules(big), big)).toThrow(/over the 16384-byte limit/);
    const many: Node = {};
    for (let i = 0; i < 40; i++) many[`p${i}`] = { '.read': `auth != null && ${'true && '.repeat(900)}true` };
    const huge = { rules: many };
    expect(() => checkLimits(renderRules(huge), huge)).toThrow(/over the 262144-byte limit/);
    const wrong = { rules: { x: { '.write': 'auth.token.email_verified !== false' } } };
    expect(() => checkLimits(renderRules(wrong), wrong)).toThrow(/email_verified === true/);
    const right = { rules: { x: { '.write': 'auth.token.email_verified === true' } } };
    expect(() => checkLimits(renderRules(right), right)).not.toThrow();
  });

  it('KEY(x) builds the same key as actionKey(n) (s + 6 zero-padded digits)', () => {
    // The macro is also a valid JavaScript expression, so evaluate it directly.
    const keyOf = new Function('x', `return ${KEY('x')};`) as (x: number) => string;
    const samples = [1, 2, 9, 10, 11, 99, 100, 101, 999, 1000, 1001, 2999, 3000, 9999, 10000, 99999, 100000, 123456, 999999];
    for (const n of samples) {
      expect(keyOf(n)).toBe(key(n));
      expect(keyOf(n)).toMatch(/^s[0-9]{6}$/);
    }
    for (let n = 1; n <= 3000; n++) expect(keyOf(n)).toBe(key(n));
  });

  it('the macros compute what the contracts compute: fold, inbox key, ring slot, UTC day', () => {
    // As above, with one difference: the rules' replace() replaces every occurrence.
    const js = (args: string, expr: string) => new Function(args, `return ${expr.replaceAll('.replace(', '.replaceAll(')};`);
    const fold = js('x', FOLD('x'));
    for (const n of ['Alice_1', 'O0o0', 'Il1i', 'guest_0', 'ZZ_top_99', 'abcdefghijklmnop', 'QRSTUVWXYZ012345', '6789_']) expect(fold(n)).toBe(usernameKey(n));
    const ekey = js('auth', EKEY);
    for (const email of ['Al.Ice@Example.CO.UK', 'a.b.c@gmail.com', 'A.B.C@GoogleMail.com', 'x_y-z.9@mail.gmail.com.example', 'q@googlemail.com']) {
      expect(ekey({ token: { email } })).toBe(emailKey(email));
    }
    for (const size of [...Object.values(RINGS), ...Object.values(TEST_RINGS)]) {
      const slot = js('s', SLOT('s', size));
      for (const s of [1, size - 1, size, size + 1, 2 * size, 12_345]) expect(slot(s)).toBe(ringSlot(s, size));
    }
    const day = js('now', DAY);
    for (const now of [0, 1, 86_399_999, 86_400_000, Date.UTC(2026, 11, 17, 23, 59, 59, 999), Date.UTC(2028, 1, 29)]) expect(day(now)).toBe(utcDay(now));
    expect(() => BUMPED('typo', 3)).toThrow(/RATE_KINDS/);
  });

  it('test rules differ from production rules only in the limit and ring numbers', () => {
    const strip = (s: string) => s.replace(/\b\d+\b/g, 'N');
    expect(strip(buildRulesText(TEST))).toBe(strip(buildRulesText()));
    expect(buildRulesText(TEST)).not.toBe(buildRulesText());
    expect(buildRulesText(TEST)).toContain(`% ${TEST_RINGS.lobby})`);
    const prod = buildRulesText();
    expect(prod).toContain(`% ${RINGS.lobby})`);
    for (const ms of [LIMITS.turnGraceMs, LIMITS.gameClockMs + LIMITS.turnGraceMs, LIMITS.abandonMs]) expect(prod).toMatch(new RegExp(`>= ${ms}\\b`));
    expect(prod).toContain(`<= ${LIMITS.maxSeq}`);
  });

  it('every object node that grants .write lists its fields and rejects the rest ($other: false)', () => {
    const missing: string[] = [];
    const walk = (node: Node, path: string) => {
      const fields = Object.keys(node).filter((k) => !k.startsWith('.') && !k.startsWith('$'));
      if (typeof node['.write'] === 'string' && fields.length > 0) {
        const other = node.$other as Node | undefined;
        if (!other || other['.validate'] !== false) missing.push(path);
      }
      for (const [k, v] of Object.entries(node)) {
        if (!k.startsWith('.') && v && typeof v === 'object' && !Array.isArray(v)) walk(v as Node, `${path}/${k}`);
      }
    };
    walk(buildRules().rules as Node, '');
    expect(missing).toEqual([]);
  });

  it('every node that a client may write refuses a priority, a text of any length that no other check sees', () => {
    const missing: string[] = [];
    let nodes = 0;
    const walk = (node: Node, path: string, covered: boolean) => {
      const writable = covered || (node['.write'] !== undefined && node['.write'] !== false);
      if (writable && node['.validate'] !== false) {
        nodes += 1;
        if (!String(node['.validate']).startsWith('newData.getPriority() === root.getPriority()')) missing.push(path);
      }
      for (const [k, v] of Object.entries(node)) {
        if (!k.startsWith('.') && v && typeof v === 'object') walk(v as Node, `${path}/${k}`, writable);
      }
    };
    walk(buildRules().rules as Node, '', false);
    expect(missing).toEqual([]);
    expect(nodes).toBeGreaterThan(200);
  });

  it('refuses bad limits and rings, and a maxSeq that does not fit a 6-digit key', () => {
    expect(() => buildRules({ limits: { ...LIMITS, turnGraceMs: 0 } })).toThrow(/turnGraceMs/);
    expect(() => buildRules({ limits: { ...LIMITS, gameClockMs: -1 } })).toThrow(/gameClockMs/);
    expect(() => buildRules({ limits: { ...LIMITS, abandonMs: 1.5 } })).toThrow(/abandonMs/);
    expect(() => buildRules({ limits: { ...LIMITS, maxSeq: 1_000_000 } })).toThrow(/6-digit/);
    expect(() => buildRules({ rings: { ...RINGS, dm: 0 } })).toThrow(/rings\.dm/);
    expect(() => buildRules({ rings: { ...RINGS, lobby: 1001 } })).toThrow(/rings\.lobby/);
  });

  it('fails when the contract adds or drops a word that has a rule of its own, and names the module', () => {
    expect(() => checkWords()).not.toThrow();
    expect(() => checkWords([['VOID_WHYS', ['noshow', 'bored'], ['noshow'], 'lib/matches.mjs']])).toThrow(/VOID_WHYS changed in the contract \(bored\): update lib\/matches\.mjs/);
    expect(() => checkWords([['VOID_WHYS', ['noshow'], ['noshow', 'stale'], 'lib/matches.mjs']])).toThrow(/\(stale\)/);
  });

  it('expression helpers parenthesise by precedence', () => {
    expect(and('a', 'b')).toBe('a && b');
    expect(and('a', 'b || c')).toBe('a && (b || c)');
    expect(and('a', or('b', 'c'))).toBe('a && (b || c)');
    expect(or('a && b', 'c')).toBe('((a && b) || c)');
    expect(tern('a === 1', 'b', 'c && d')).toBe('((a === 1) ? b : (c && d))');
    expect(not('a && b')).toBe('!(a && b)');
    expect(group("root.child('x y').val()")).toBe("root.child('x y').val()");
    expect(re(/^[0-9a-f]{64}$/)).toBe('/^[0-9a-f]{64}$/');
    expect(() => re(/a/)).toThrow(/anchor/);
    expect(() => re(/^a$/i)).toThrow(/flags/);
    expect(oneOf(['a', 'b_c'])).toBe('/^(a|b_c)$/');
    expect(() => oneOf(['a|b'])).toThrow(/plain word/);
  });
});

// ---------------------------------------------------------------------------

/** What the checks find in a small tree, as "check where". */
const found = (rules: Node, sources: Record<string, string> = {}): string[] => findProblems(rules, sources).map((p) => `${p.check} ${p.where}`);
const NO_OTHER = { '.validate': false };
const ME = 'auth != null && auth.uid === $u';
const IS_TEXT = { '.validate': 'newData.isString() && newData.val().length <= 9' };

/** rows/{u} = {by, at, t}, which its owner may overwrite: with every check on the row, as it should be. */
const row = (change: Node = {}): Node => ({
  rows: {
    $u: {
      '.write': `${ME} && newData.exists()`,
      '.validate': "newData.hasChildren(['by', 'at', 't']) && newData.child('by').val() === auth.uid && newData.child('at').val() === now",
      by: { '.validate': 'newData.val() === auth.uid' },
      at: { '.validate': 'newData.val() === now' },
      t: IS_TEXT,
      $other: NO_OTHER,
      ...change,
    },
  },
});

describe('the checks of every build', () => {
  it('a row with everything in its place passes', () => {
    expect(found(row())).toEqual([]);
  });

  it('staff: nothing at, above or below admins and mods may be writable, whoever the rule lets in', () => {
    const read = { $u: { '.read': ME } };
    const byAdmins = "auth != null && root.child('admins/' + auth.uid).val() === true";
    for (const list of ['admins', 'mods']) {
      expect(found({ [list]: read })).toEqual([]);
      expect(found({ [list]: { $u: { ...read.$u, '.write': byAdmins, '.validate': 'newData.val() === true' } } })).toEqual([`staff /${list}/$u`]);
      expect(found({ [list]: { ...read, '.write': byAdmins } })).toContain(`staff /${list}/$u`);
      expect(found({ '.write': byAdmins, [list]: read })).toContain(`staff /${list}`);
    }
  });

  it('index: a list that is read by a query has its .indexOn', () => {
    const list = (more: Node) => ({ list: { '.read': "auth != null && query.orderByChild === 'at' && query.limitToLast <= 50", ...more } });
    expect(found(list({ '.indexOn': ['r', 'at'] }))).toEqual([]);
    expect(found(list({}))).toEqual(['index /list: at']);
    expect(found(list({ '.indexOn': ['r'] }))).toEqual(['index /list: at']);
  });

  it('other: a writable object refuses every field it does not list', () => {
    expect(found(row({ $other: undefined }))).toEqual(['other /rows/$u']);
    expect(found(row({ $other: { '.validate': 'newData.isString()' } }))).toEqual(['other /rows/$u']);
    // An object inside a writable row counts too; one that nobody may write does not.
    expect(found(row({ more: { '.validate': 'newData.hasChildren()', a: IS_TEXT } }))).toEqual(['other /rows/$u/more']);
    expect(found({ rows: { a: IS_TEXT } })).toEqual([]);
  });

  it('bare and field: an object refuses a value, and a value refuses an object', () => {
    const on = { '.validate': 'newData.isBoolean()' };
    const prefs = (validate?: string) => ({ prefs: { $u: { '.write': ME, ...(validate ? { '.validate': validate } : {}), on, $other: NO_OTHER } } });
    expect(found(prefs())).toEqual(['bare /prefs/$u']);
    expect(found(prefs('newData.hasChildren()'))).toEqual([]);
    // One branch that forgets it is enough: this is the presence row of Phase 0.
    expect(found(prefs("newData.hasChildren(['on']) || newData.child('on').val() !== true"))).toEqual(['bare /prefs/$u']);
    expect(found(prefs("newData.hasChildren(['on']) || (newData.hasChildren() && newData.child('on').val() !== true)"))).toEqual([]);

    expect(found(row({ t: {} }))).toEqual(['field /rows/$u/t']);
    expect(found(row({ t: { '.validate': "newData.val() !== ''" } }))).toEqual([]); // an object has no value to compare
    expect(found(row({ t: { '.validate': "newData.parent().hasChild('by')" } }))).toContain('field /rows/$u/t');
    expect(found({ names: { $k: { '.write': 'auth != null && !data.exists()' } } })).toEqual(['field /names/$k']);
    expect(found({ names: { $k: { '.write': 'auth != null && newData.val() === auth.uid' } } })).toEqual([]);
  });

  it('nested: a .write refuses by name the part below it that has a .write of its own', () => {
    const once = (more: string) => `${ME} && !data.exists() && newData.exists()${more}`;
    const report = (more: string) => row({ '.write': once(more), done: { '.write': "root.child('mods/' + auth.uid).val() === true", '.validate': 'newData.val() === auth.uid' } });
    expect(found(report(''))).toEqual(['nested /rows/$u/done']);
    expect(found(report(" && !newData.hasChild('done')"))).toEqual([]);
    expect(found(report(" && !newData.child('done').exists()"))).toEqual([]);
    expect(found(report(" && (!newData.hasChild('done') || $u === 'x')"))).toEqual(['nested /rows/$u/done']);
    // A rule that only deletes can't write what is below.
    expect(found({ box: { '.write': 'auth != null && !newData.exists()', $u: { '.write': ME, '.validate': 'newData.isNumber()' } } })).toEqual(['bare /box']);
    expect(found({ box: { '.write': 'auth != null', '.validate': 'newData.hasChildren()', $u: { '.write': ME, '.validate': 'newData.isNumber()' } } })).toEqual(['nested /box/$u']);
  });

  it('row: in a row that can be overwritten, a check on who, when, before or elsewhere is on the row (VERDICT-P1 A10)', () => {
    const validate = (...checks: string[]) => ({ '.validate': ["newData.hasChildren(['by', 'at', 't'])", ...checks].join(' && ') });
    const [BY, AT] = ["newData.child('by').val() === auth.uid", "newData.child('at').val() === now"];
    expect(found(row(validate()))).toEqual(['row /rows/$u: by', 'row /rows/$u: at']);
    expect(found(row(validate(BY)))).toEqual(['row /rows/$u: at']);
    expect(found(row(validate("auth.uid === newData.child('by').val()", AT)))).toEqual([]);
    expect(found(row({ ...validate(AT), '.write': `${ME} && ${BY}` }))).toEqual([]); // the row's .write counts as well
    // In one branch of an || it guards nothing.
    expect(found(row(validate(AT, `(${BY} || newData.child('t').val() === 'x')`)))).toEqual(['row /rows/$u: by']);
    // Another node, the rest of the row, and the old value.
    const t = (check: string) => ({ ...validate(BY, AT), t: { '.validate': `newData.isString() && ${check}` } });
    for (const check of ["newData.val() === root.child('names/' + $u).val()", "newData.val() === newData.parent().child('by').val()", 'newData.val() !== data.val()', "newData.parent().parent().child('x').exists()"]) {
      expect(found(row(t(check)))).toEqual(['row /rows/$u: t']);
    }
    // Nothing to find: written once, a value that may only stay as it is, a limit from /config.
    expect(found(row({ ...validate(), '.write': `${ME} && !data.exists() && newData.exists()` }))).toEqual([]);
    expect(found(row(t("(data.exists() ? newData.val() === data.val() : newData.val() === root.child('names/' + $u).val())")))).toEqual([]);
    expect(found(row(t(and(CFGN('limits/x'), `newData.val().length <= ${CFG('limits/x')}`))))).toEqual([]);
  });

  it('row: the message is the condition to add', () => {
    const [p] = findProblems(row({ '.validate': "newData.hasChildren(['by', 'at', 't']) && newData.child('at').val() === now", by: { '.validate': "newData.parent().parent().child('x/' + newData.val()).val() === auth.uid" } }));
    expect(p.fix).toContain("Ask on the row for: newData.parent().child('x/' + newData.child('by').val()).val() === auth.uid");
  });

  it('row: every check on the rows of the real chats is needed there', () => {
    const checks: Array<[string, string, string]> = [
      ['chat/g/h', 'at', "newData.child('at').val() === now"],
      ['chat/g/m/$slot', 'by', "newData.child('by').val() === auth.uid"],
      ['chat/g/m/$slot', 'at', "newData.child('at').val() === now"],
      ['chat/g/m/$slot', 'n', "newData.child('n').val() === root.child('profiles/' + auth.uid + '/n').val()"],
      ...['mchat/$mid/h', 'mchat/$mid/m/$slot', 'dm/$lo/$hi/h', 'dm/$lo/$hi/m/$slot'].flatMap((p): Array<[string, string, string]> => [
        [p, 'by', "newData.child('by').val() === auth.uid"],
        [p, 'at', "newData.child('at').val() === now"],
      ]),
    ];
    for (const [path, field, check] of checks) {
      const { rules } = buildRules();
      const node = path.split('/').reduce((n: any, k) => n[k], rules);
      expect(node['.validate']).toContain(` && ${check}`);
      node['.validate'] = node['.validate'].replace(` && ${check}`, '');
      expect(() => checkRules(rules), `${path} without its check of ${field}`).toThrow(`[row] /${path}: ${field}\n`);
    }
  });

  it('config: a missing /config value denies', () => {
    const read = (rule: string) => found({ x: { '.read': `auth != null && ${rule}` } });
    const [flag, max] = [CFG('flags/x'), CFG('limits/x')];
    const node = "root.child('config/limits/x')";
    for (const good of [`${flag} === true`, `now < ${max}`, `now - ${max} > 5`, `(${flag} === 'all' || $u === 'me')`, and(CFGN('limits/x'), `${max} !== 0`), tern(CFGN('limits/x'), `now > ${max}`, 'false'), `$u === ${CFG('season/k')}`, `!(now >= ${max})`]) {
      expect(read(good), good).toEqual([]);
    }
    for (const bad of [`${max} !== 0`, `!(${max} === 0)`, `${max} === null`, `!${CFGN('limits/x')}`, `!(${CFGN('limits/x')} && ${max} < now)`, tern(`${max} === 1`, "$u === 'me'", "$u !== 'me'"), `data.val() === ${max}`]) {
      expect(read(bad), bad).toEqual([`config /x .read: ${node}`]);
    }
    expect(read(`${CFG('limits/x')} === ${CFG('limits/y')}`)).toEqual([`config /x .read: ${node}`, "config /x .read: root.child('config/limits/y')"]);
    expect(read(`${CFG_AT('limits/', '$kind', 'Ms')}.val() !== 1`)).toEqual(["config /x .read: root.child('config/limits/' + $kind + 'Ms')"]);

    // A new value equals a missing one only if it is missing too, so a field that the row asks for is safe.
    const stake = (validate: string) =>
      found({ rows: { $u: { '.write': `${ME} && !data.exists() && newData.exists() && newData.child('s').val() === ${max}`, '.validate': validate, s: { '.validate': 'newData.isNumber()' }, t: IS_TEXT, $other: NO_OTHER } } });
    expect(stake("newData.hasChildren(['s', 't'])")).toEqual([]);
    expect(stake("newData.hasChildren(['t'])")).toEqual([`config /rows/$u .write: ${node}`]);
    expect(stake("newData.hasChildren(['t']) && (newData.child('t').val() !== 'x' || newData.hasChildren(['s']))")).toEqual([`config /rows/$u .write: ${node}`]);
  });

  it('regex: no backslash in a rule, where it means the letter after it', () => {
    const text = (rule: string) => found(row({ t: { '.validate': `newData.isString() && newData.val().matches(${rule})` } }));
    expect(text('/^[a-z]+$/')).toEqual([]);
    for (const bad of ['/^[^\\n]+$/', '/^\\s$/', '/^[\\u0000-\\u001f]$/', '/^a\\/b$/']) expect(text(bad)).toEqual(['regex /rows/$u/t .validate']);
  });

  it('macro: a module uses the macros of expr.mjs instead of writing them out', () => {
    const module = (code: string) => found({}, { 'x.mjs': code });
    expect(module("and(AUTH, VERIFIED, `${CFG('flags/chat')} === true`)")).toEqual([]);
    expect(module("// auth.token.email_verified === true\n/* root.child('config/x')\n * now % 86400000 */\nconst a = 1;")).toEqual([]);
    const written: Array<[string, string]> = [
      ["'auth != null'", 'AUTH'],
      ["\"auth.token.firebase.sign_in_provider === 'password'\"", 'ACCOUNT'],
      ["'auth.token.email_verified === true'", 'VERIFIED'],
      ["`root.child('em/' + $k).val()`", 'EMAIL_PLAIN, EKEY, EM_OK or POSTER'],
      ["\"root.child('admins/' + auth.uid).val() === true\"", 'ADMIN or STAFF'],
      ["\"root.child('mods/' + auth.uid).val() === true\"", 'MOD or STAFF'],
      ["`root.child('profiles/' + ${x} + '/n').val()`", 'NAME'],
      ["\"root.child('config/flags/chat').val() === true\"", 'CFG, CFGN or CFG_AT'],
      ["'now - now % 86400000'", 'DAY'],
      ["\"root.child('mod/s/' + auth.uid + '/mu').val() <= now\"", 'NOTMUTED'],
      ["`root.child('mod/rb/' + ${x} + '/until').val() > now`", 'RBAN'],
      ["`${NR(3)}.child('rate/' + auth.uid + '/dm/at').val() === now`", 'BUMPED'],
      ["`newData.val().matches(${re(TEXT_RE)})`", 'TEXT'],
      ["`$slot === 'k' + (${S} % 500)`", 'SLOT'],
      ["`${NR(3)}.child('mod/log/' + newData.child('log').val() + '/by').val()`", 'LOGGED'],
      ["and('!data.exists()', '!newData.exists()')", 'NOOP_DELETE'],
      ["'query.limitToLast <= 50'", 'queryLast'],
      ["'query.limitToFirst <= 50'", 'queryFirst'],
      ["`$u.toLowerCase()`", 'FOLD or EKEY'],
    ];
    for (const [code, macro] of written) expect(module(`const a = 1;\nconst b = ${code};`)).toContain(`macro x.mjs: ${macro}`);
    expect(findProblems({}, { 'x.mjs': "const a = 1;\nconst b = 'auth != null';" })[0].fix).toContain('line 2');
  });

  it('run on every build, with one short list of hits that are no holes: each has its reason, and none is left over', () => {
    for (const [check, where, why] of HARMLESS) expect([check, where, why.length > 20]).toEqual([check, where, true]);
    expect(() => checkRules(row() as any, { harmless: [], sources: {} })).not.toThrow();
    const bad = row({ $other: undefined });
    expect(() => checkRules(bad, { harmless: [], sources: {} })).toThrow(/1 problem [^]*\[other\] \/rows\/\$u\n +a client could store any other field\. Add \$other: OTHER_FALSE\./);
    expect(() => checkRules(bad, { harmless: [['other', '/rows/$u', 'a reason']], sources: {} })).not.toThrow();
    expect(() => checkRules(row(), { harmless: [['other', '/rows/$u', 'a reason']], sources: {} })).toThrow(/no longer found: take this line out of HARMLESS/);
    // buildRules() runs them on the real rules: a line too many, or one too few, stops it.
    HARMLESS.push(['other', '/nowhere', 'a line that nothing needs']);
    expect(() => buildRules()).toThrow(/\/nowhere/);
    HARMLESS.pop();
    const needed = HARMLESS.pop() as string[];
    expect(() => buildRulesText(TEST)).toThrow(`[${needed[0]}] ${needed[1]}`);
    HARMLESS.push(needed);
    expect(() => buildRules()).not.toThrow();
  });

  it('says where it stops when a rule can not be read', () => {
    expect(() => found({ x: { '.read': 'auth != null && (data.exists()' } })).toThrow(/can't read/);
    expect(() => found({ x: { '.read': 'auth != null data.exists()' } })).toThrow(/can't read " data\.exists\(\)"/);
  });
});
