// Assembles the Realtime Database rules from the path modules, one for every
// top-level name of the contract, and checks the result: the sizes, and the
// mistakes that the emulator doesn't report (README.md, "The checks").
import { readFileSync, readdirSync } from 'node:fs';
import { emRules, profilesRules, usernamesRules } from './accounts.mjs';
import { chatRules, dmRules, mchatRules } from './chat.mjs';
import { adminsRules, configRules, modsRules } from './config.mjs';
import { disputesRules } from './disputes.mjs';
import { MACRO_MARKS, NOOP_DELETE, or } from './expr.mjs';
import { activeRules, presenceRules, queueRules } from './lobby.mjs';
import { matchesRules } from './matches.mjs';
import { modRules } from './mod.mjs';
import { PRODUCTION_LIMITS, PRODUCTION_RINGS, TOP_LEVEL_NAMES, rulesParams } from './params.mjs';
import { historyRules, lbRules, rankedQueueRules, ratingsRules, rkRules, walletRules } from './ranked.mjs';
import { blocksRules, freqRules, friendsRules, prefsRules, rateRules } from './social.mjs';

/** Firebase's documented cap on a serialized rules file (UTF-8). */
export const MAX_RULES_BYTES = 256 * 1024;
/**
 * Cap on any single rule expression. 16 KiB compiled in 40 ms on the
 * emulator; about 256 KiB crashed its parser (spike, 3 Dec 2026).
 */
export const MAX_EXPRESSION_BYTES = 16 * 1024;

/** Who builds what: top-level name → its rules for the parameters `p` (params.mjs). */
const MODULES = {
  presence: presenceRules,
  mm: (p) => ({ ...queueRules(p), r: rankedQueueRules(p) }),
  matches: matchesRules,
  active: lockRules,
  usernames: usernamesRules,
  profiles: profilesRules,
  em: emRules,
  ratings: ratingsRules,
  history: historyRules,
  lb: lbRules,
  wallet: walletRules,
  rk: rkRules,
  rate: rateRules,
  chat: chatRules,
  mchat: mchatRules,
  dm: dmRules,
  friends: friendsRules,
  freq: freqRules,
  blocks: blocksRules,
  prefs: prefsRules,
  mod: (p) => ({ ...modRules(p), disputes: disputesRules(p) }),
  admins: adminsRules,
  mods: modsRules,
  config: configRules,
};

/** active/{uid}, plus the delete of a lock that is already gone (CONTRACT.md §4.3). */
function lockRules(p) {
  const { $uid } = activeRules(p);
  return { $uid: { ...$uid, '.write': or($uid['.write'], NOOP_DELETE) } };
}

/**
 * The rules object: everything not listed is denied. `limits` and `rings`
 * default to production; tests pass TEST_LIMITS and TEST_RINGS. Throws when
 * checkRules() finds something.
 */
export function buildRules({ limits = PRODUCTION_LIMITS, rings = PRODUCTION_RINGS } = {}) {
  const p = rulesParams(limits, rings);
  /** @type {Record<string, any>} */
  const rules = { '.read': false, '.write': false };
  for (const name of TOP_LEVEL_NAMES) {
    if (!MODULES[name]) throw new Error(`rules: no module builds ${name} (TOP_LEVEL_NAMES): add it to MODULES in lib/rules.mjs`);
    rules[name] = MODULES[name](p);
  }
  for (const name of Object.keys(MODULES)) {
    if (!rules[name]) throw new Error(`rules: ${name} is not in TOP_LEVEL_NAMES of contract.ts: add it there or take it out of MODULES`);
  }
  checkRules(rules);
  return { rules };
}

/** Every rule expression: [path, kind, text]. */
export function expressions(rulesObject) {
  const out = [];
  const walk = (node, path) => {
    for (const [k, v] of Object.entries(node)) {
      if (k === '.read' || k === '.write' || k === '.validate') {
        if (typeof v === 'string') out.push([path || '/', k, v]);
      } else if (v && typeof v === 'object' && !Array.isArray(v)) {
        walk(v, `${path}/${k}`);
      }
    }
  };
  walk(rulesObject.rules ?? rulesObject, '');
  return out;
}

/**
 * Throws unless the serialized rules are at most MAX_RULES_BYTES and every
 * expression at most MAX_EXPRESSION_BYTES. Returns the sizes for reporting.
 */
export function checkLimits(text, rulesObject = JSON.parse(text)) {
  const total = Buffer.byteLength(text, 'utf8');
  if (total > MAX_RULES_BYTES) {
    throw new Error(`rules: ${total} bytes is over the ${MAX_RULES_BYTES}-byte limit`);
  }
  let largest = { path: '', kind: '', bytes: 0 };
  for (const [path, kind, expr] of expressions(rulesObject)) {
    const bytes = Buffer.byteLength(expr, 'utf8');
    if (bytes > MAX_EXPRESSION_BYTES) {
      throw new Error(`rules: ${path} ${kind} is ${bytes} bytes, over the ${MAX_EXPRESSION_BYTES}-byte limit`);
    }
    if (/email_verified\s*!==?\s*false/.test(expr)) {
      throw new Error(`rules: ${path} ${kind}: write email_verified === true, never !== false`);
    }
    if (bytes > largest.bytes) largest = { path, kind, bytes };
  }
  return { total, largest };
}

/**
 * Deterministic serialization: insertion order, 2-space indent, final newline.
 * Every character from DEL up becomes a JSON \uXXXX escape: the text format
 * needs control and zero-width characters themselves in its regex, and this way
 * nothing in the file is invisible. JSON turns them back; a \u inside a rule
 * would mean the letters (VERDICT-P1 A13).
 */
export function renderRules(rulesObject) {
  const escape = (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`;
  return `${JSON.stringify(rulesObject, null, 2)}\n`.replace(/[\u007f-\uffff]/g, escape);
}

/** Builds, renders and checks: the text of database.rules.json for these limits. */
export function buildRulesText(options = {}) {
  const obj = buildRules(options);
  const text = renderRules(obj);
  checkLimits(text, obj);
  return text;
}

// ---------------------------------------------------------------------------
// The checks. Every build runs them.

/**
 * Hits that are no holes: [check, where, why nobody gains anything]. A line that
 * no longer matches anything fails the build, so take it out with the fix.
 */
export const HARMLESS = [
  ['row', '/presence/$uid: at', 'its owner writes it alone, and no rule reads it'],
  ['row', '/presence/$uid: n', 'on the row it would refuse an armed onDisconnect (VERDICT-P1 A7); an old name was the same player\'s'],
  ['row', '/rate/$uid/$kind: at', 'a stamp counts only with at === now, which BUMPED() asks for'],
  ['row', '/mod/s/$uid: mu', 'staff only, and the linked log entry has the same end'],
  ['row', '/mod/s/$uid: at', 'staff only, and the linked log entry has the time'],
  ['row', '/mod/rb/$uid: until', 'admins only, and the linked log entry has the same end'],
  ['row', '/mod/rb/$uid: at', 'admins only, and the linked log entry has the time'],
  ['row', '/matches/$m/head: toAct', 'the two players of a match never change'],
  ['bare', '/presence/$uid', 'its owner writes it alone, and without on: true nobody sees it'],
  ['nested', '/mod/disputes/$k/x', 'the same player may write it right afterwards anyway'],
  ['macro', 'lobby.mjs: queryFirst', 'the two list reads of Phase 0, with the caps of the contract'],
];

/** Throws with every problem that is not on the list, and with every line of the list that is not needed. */
export function checkRules(rules, { harmless = HARMLESS, sources = moduleSources() } = {}) {
  const found = findProblems(rules, sources);
  const is = (p, [check, where]) => p.check === check && p.where === where;
  const bad = found.filter((p) => !harmless.some((h) => is(p, h))).map((p) => `[${p.check}] ${p.where}\n    ${p.fix}`);
  const stale = harmless.filter((h) => !found.some((p) => is(p, h))).map((h) => `[${h[0]}] ${h[1]}\n    no longer found: take this line out of HARMLESS in lib/rules.mjs`);
  const all = [...bad, ...stale];
  if (all.length) throw new Error(`rules: ${all.length} problem${all.length > 1 ? 's' : ''} (README.md, "The checks")\n  ${all.join('\n  ')}`);
}

/** The path modules' own text: name → source. */
function moduleSources() {
  const dir = new URL('.', import.meta.url);
  const names = readdirSync(dir).filter((f) => f.endsWith('.mjs') && f !== 'expr.mjs' && f !== 'rules.mjs');
  return Object.fromEntries(names.sort().map((f) => [f, readFileSync(new URL(f, dir), 'utf8')]));
}

/** Everything the checks find in a rules tree and in the modules' sources: [{check, where, fix}]. */
export function findProblems(rules, sources = {}) {
  const out = [];
  const add = (check, where, fix) => out.push({ check, where, fix });
  for (const [path, kind, text] of expressions(rules).filter((e) => e[2].includes('\\'))) {
    add('regex', `${path} ${kind}`, 'a backslash. Rules read \\n, \\x1f and \\u0000 as plain letters and have no \\s: put the character itself into the class (renderRules() keeps the file ASCII).');
  }
  if (out.length) return out; // the other checks could not read such a rule
  for (const n of everyNode(rules)) {
    const at = `/${n.path.join('/')}`;
    if (['admins', 'mods'].includes(n.path[0]) && n.grants.length) {
      add('staff', at, 'a client could appoint staff. Take the .write out: only the console writes admins and mods.');
    }
    for (const [, child] of String(n.node['.read']).matchAll(/query\.orderByChild === '([^']+)'/g)) {
      if (![n.node['.indexOn']].flat().includes(child)) add('index', `${at}: ${child}`, `the .read queries by ${child}. Add '.indexOn': ['${child}'].`);
    }
    for (const [kind, key] of missingConfig(n.node)) {
      add('config', `${at} ${kind}: ${key}`, 'the rule can be true because this value is missing. Compare it with ===, <, <=, > or >=, or put CFGN() in front; never !==, ! or a ?: on it.');
    }
    if (n.grants.length) checkWritable(n, at, add);
  }
  for (const [file, source] of Object.entries(sources)) {
    const lines = withoutComments(source).split('\n');
    for (const [mark, macro] of MACRO_MARKS) {
      const hits = lines.flatMap((line, i) => (mark.test(line) ? [i + 1] : []));
      if (hits.length) add('macro', `${file}: ${macro}`, `written out in line ${hits.join(', ')}. Use ${macro} of expr.mjs.`);
    }
  }
  return out;
}

/** The checks of a node that some .write covers. */
function checkWritable(n, at, add) {
  const { node, path, fields } = n;
  const validate = node['.validate'] ?? 'true';
  const isObject = fields.length > 0 || n.wild;
  if (fields.length && !n.wild && node.$other?.['.validate'] !== false) {
    add('other', at, 'a client could store any other field. Add $other: OTHER_FALSE.');
  }
  if (isObject && possible(validate, { nodes: { newData: 'plain' } })) {
    add('bare', at, "a bare value, such as a string of any length, passes in place of the object. Ask for newData.hasChildren([…]) in every branch of the row's .validate.");
  }
  if (!isObject && possible(validate, { nodes: { newData: 'object' } }) && n.grants.some((g) => possible(g.rule, g.depth === path.length ? { nodes: { newData: 'object' } } : {}))) {
    add('field', at, 'an object of any size passes in place of the value. Check its type, such as newData.isString(), and its length or format.');
  }
  if (node['.write'] !== undefined) {
    for (const g of n.above.filter((x) => possible(x.rule, { yes: ['newData.exists()', ...inside('newData', path.slice(x.depth))] }))) {
      const step = path[g.depth];
      const how = step.startsWith('$') ? `Nothing there can refuse ${step} by name, so let it cover deletes only, or nothing.` : `Add "!newData.hasChild('${step}')" there.`;
      add('nested', at, `the .write of /${path.slice(0, g.depth).join('/')} covers it too. ${how}`);
    }
  }
  for (const [field, check] of childOnlyChecks(n)) {
    add('row', `${at}: ${field}`, `a write that leaves ${field} out keeps the old value and skips its check. Ask on the row for: ${check}`);
  }
}

/** Every node of the tree, with the .write rules above it and those at and above it. */
function* everyNode(node, path = [], above = []) {
  const write = node['.write'];
  const grants = write === undefined || write === false || write === 'false' ? above : [...above, { rule: write, depth: path.length }];
  const kids = Object.entries(node).filter(([k, v]) => !k.startsWith('.') && v && typeof v === 'object');
  yield {
    node,
    path,
    above,
    grants,
    fields: kids.filter(([k]) => !k.startsWith('$')),
    wild: kids.some(([k]) => k.startsWith('$') && k !== '$other'),
  };
  for (const [k, v] of kids) yield* everyNode(v, [...path, k], grants);
}

/** "Each step of this path is there, seen from `node`", as far as the steps have names. */
function inside(node, path) {
  const out = [];
  for (const step of path) {
    if (step.startsWith('$')) break;
    node += `.child('${step}')`;
    out.push(`${node}.exists()`);
  }
  return out;
}

const withoutComments = (source) => source.replace(/\/\*[^]*?\*\//g, (c) => c.replace(/[^\n]/g, '')).replace(/(^|\s)\/\/.*$/gm, '');

/** The /config values that open a rule by being missing: [kind, value]. */
function missingConfig(node) {
  const validate = parse(node['.validate'] ?? 'true');
  // A delete passes .write alone; a new value .validate too, by one of the ways that it allows.
  const ways = terms(validate).reduce((all, t) => all.flatMap((way) => either(t).map((o) => [...way, o.text])), [['newData.exists()']]);
  const cases = { '.read': [{}], '.write': [{ no: ['newData.exists()'] }, ...ways.map((yes) => ({ yes }))], '.validate': [{ yes: ['newData.exists()'] }] };
  return Object.entries(cases).flatMap(([kind, given]) => {
    if (typeof node[kind] !== 'string') return [];
    const tree = parse(node[kind]);
    const opens = (key) => {
      const nodes = { [key]: 'missing' };
      const valid = possible(validate, { yes: ['newData.exists()'], nodes });
      return given.some((c) => (valid || !c.yes) && evaluate(tree, facts({ ...c, nodes })) & (T << MISSING));
    };
    return [...new Set(find(tree, isConfig).map((x) => x.text))].filter(opens).map((key) => [kind, key]);
  });
}

/**
 * The fields of a row that can be overwritten whose check on identity, time, the
 * old value or another node is missing on the row: [field, the check as the row
 * writes it].
 */
function childOnlyChecks({ node, path, grants, fields }) {
  if (fields.length < 2) return []; // nothing else to write, so nothing can be left out
  const there = ['data.exists()', 'newData.exists()'];
  /** Can a write to an existing row pass, given this about the row? */
  const passes = ({ yes = [], no = [] }) => {
    const row = { yes: [...there, ...yes], no };
    const from = (depth) => (depth === path.length ? row : { yes: [...there, ...inside('data', path.slice(depth)), ...inside('newData', path.slice(depth))] });
    return possible(node['.validate'] ?? 'true', row) && grants.some((g) => possible(g.rule, from(g.depth)));
  };
  if (!passes({})) return []; // written once
  const out = [];
  for (const [field, rules] of fields) {
    if (rules['.validate'] === undefined) continue;
    const [before, after] = [`data.child('${field}')`, `newData.child('${field}')`];
    const kept = [`${before}.exists()`, `${after}.exists()`, `${after}.val() === ${before}.val()`];
    for (const term of terms(parse(rules['.validate'])).filter((t) => find(t, isOutside).length)) {
      // The same check, seen from the row.
      const check = term.bare.replace(/\b(newData|data)\b(\.parent\(\))?/g, (_, snap, up) => (up ? snap : snap === 'data' ? before : after));
      if (!possible(`!(${check})`, { yes: [...there, ...kept] })) continue; // it holds for every value that stays
      if (passes({ yes: kept, no: [check] })) out.push([field, check]);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Reading an expression: what can it come to? Searching its words is not enough,
// because a condition in one branch of an || guards nothing.

const TOKEN = /\s*('[^']*'|"[^"]*"|\d+(?:\.\d+)?|[A-Za-z_$][\w$]*|[=!]==?|[<>]=?|&&|\|\||[-+*/%!?:.,()[\]])/y;
const REGEX = /\s*(\/(?:\[[^\]]*\]|[^/[])+\/)/y;
const LEVELS = [['||'], ['&&'], ['===', '!==', '==', '!='], ['<', '<=', '>', '>='], ['+', '-'], ['*', '/', '%']];

const parsed = new Map();
/**
 * The expression as a tree: {op, kids, text, bare}. Equal parts have equal texts,
 * whatever parentheses the rule has; `bare` is the text without outer ones.
 */
function parse(rule) {
  if (rule.op) return rule;
  const text = String(rule);
  if (!parsed.has(text)) parsed.set(text, parseFresh(text));
  return parsed.get(text);
}

const leaf = (op, kids, text, more) => ({ op, kids, text, bare: text, ...more });
const group = (op, kids, bare) => ({ op, kids, text: `(${bare})`, bare });

function parseFresh(text) {
  let at = 0;
  const next = (pattern = TOKEN) => {
    pattern.lastIndex = at;
    return pattern.exec(text)?.[1];
  };
  const take = (want, pattern = TOKEN) => {
    const token = next(pattern);
    if (token === undefined || (want && token !== want)) throw new Error(`rules: can't read "${text.slice(at, at + 40)}" in: ${text.slice(0, 200)}`);
    at = pattern.lastIndex;
    return token;
  };
  const list = (end) => {
    const items = [];
    while (next() !== end) {
      items.push(whole());
      if (next() !== end) take(',');
    }
    take(end);
    return items;
  };
  const whole = () => {
    const c = binary(0);
    if (next() !== '?') return c;
    take('?');
    const a = whole();
    take(':');
    const b = whole();
    return group('?', [c, a, b], `${c.text} ? ${a.text} : ${b.text}`);
  };
  const binary = (level) => {
    if (level === LEVELS.length) return unary();
    let a = binary(level + 1);
    while (LEVELS[level].includes(next())) {
      const op = take();
      const b = binary(level + 1);
      // a !== b is !(a === b): what is known of one is known of the other.
      if (level === 2 && op[0] === '!') a = group('!', [group('===', [a, b], `${a.text} === ${b.text}`)], `${a.text} !== ${b.text}`);
      else a = group(level === 2 ? '===' : op, [a, b], `${a.op === op ? a.bare : a.text} ${level === 2 ? '===' : op} ${b.text}`);
    }
    return a;
  };
  const unary = () => {
    if (next() !== '!' && next() !== '-') return postfix();
    const op = take();
    const a = unary();
    return leaf(op === '-' ? 'minus' : '!', [a], `${op}${a.text}`);
  };
  const call = (of, name, args) => leaf('call', [of, ...args], `${of.text}.${name}(${args.map((x) => x.bare).join(', ')})`, { of, name, args });
  const postfix = () => {
    let a = primary();
    while (next() === '.') {
      take('.');
      const name = take();
      if (next() !== '(') a = leaf('member', [a], `${a.text}.${name}`, { of: a, name });
      else {
        take('(');
        const args = list(')');
        a = name === 'hasChild' ? call(call(a, 'child', args), 'exists', []) : call(a, name, args);
      }
    }
    return a;
  };
  const primary = () => {
    if (next() === '/') return leaf('value', [], take(undefined, REGEX));
    const token = take();
    if (token === '(') {
      const a = whole();
      take(')');
      return a;
    }
    if (token === '[') {
      const items = list(']');
      return leaf('value', items, `[${items.map((x) => x.bare).join(', ')}]`);
    }
    return leaf(/^['"\d]/.test(token) ? 'value' : 'name', [], token);
  };
  const tree = whole();
  if (text.slice(at).trim()) take('the end');
  return tree;
}

/** Every part of a tree that passes the test. */
const find = (tree, test) => [...(test(tree) ? [tree] : []), ...tree.kids.flatMap((k) => find(k, test))];
/** The conditions that must all hold, and those of which one must. */
const terms = (tree) => (tree.op === '&&' ? tree.kids.flatMap(terms) : [tree]);
const either = (tree) => (tree.op === '||' ? tree.kids.flatMap(either) : [tree]);
/** A node of the database: root, data or newData, or a step from one. */
const isNode = (x) => (x.op === 'name' ? ['root', 'data', 'newData'].includes(x.text) : x.op === 'call' && ['child', 'parent'].includes(x.name) && isNode(x.of));
const firstWord = (x) => (x.op === '+' ? firstWord(x.kids[0]) : x.text);
const isConfig = (x) => x.op === 'call' && x.name === 'child' && /^'config\b/.test(firstWord(x.args[0]));
/**
 * Something that a value can't vouch for by itself: who, when, what was there
 * before, or another node. A limit of /config is none: a value that stays was
 * within it when it came.
 */
const isOutside = (x) => (x.op === 'name' ? ['auth', 'now', 'data'].includes(x.text) : x.op === 'call' && (x.name === 'parent' || (x.name === 'child' && x.of.text === 'root' && !isConfig(x))));

/**
 * What an expression can come to: true, false, null, another value, or several of
 * them. An error is none, because it refuses the whole rule. The same four,
 * shifted by MISSING, are outcomes that only a missing /config value brings about.
 */
const [T, F, N, V] = [1, 2, 4, 8];
const ANY = T | F | N | V;
const MISSING = 4;
const HOLDS = T | (T << MISSING);

/**
 * What a check takes for granted. `nodes` says what is at a node, by its text:
 * 'gone', 'there', 'plain' (a value), 'object', or 'missing' (a /config value that
 * isn't there). `yes` and `no` are expressions that hold or don't, with all that
 * follows from them: when "a || b" doesn't hold, neither a nor b does.
 */
function facts({ yes = [], no = [], nodes = {} }) {
  const known = { nodes: new Map(Object.entries(nodes)), terms: new Map() };
  for (const text of yes) learn(known, parse(text), true);
  for (const text of no) learn(known, parse(text), false);
  return known;
}

function learn(known, x, holds) {
  const at = (node, state) => known.nodes.get(node) === 'missing' || known.nodes.set(node, state);
  if (x.op === '!') learn(known, x.kids[0], !holds);
  else if (x.op === (holds ? '&&' : '||')) for (const k of x.kids) learn(known, k, holds);
  else if (x.op === 'call' && x.name === 'exists') at(x.of.text, holds ? 'there' : 'gone');
  else {
    known.terms.set(x.text, holds ? T : F);
    if (x.op === '===') known.terms.set(`(${x.kids[1].text} === ${x.kids[0].text})`, holds ? T : F);
    if (x.op === 'call' && holds && isNode(x.of)) at(x.of.text, 'there'); // isString(), hasChildren(…), …
    if (x.op === 'call' && holds && x.name === 'hasChildren') for (const k of x.args[0]?.kids ?? []) at(`${x.of.text}.child(${k.bare})`, 'there');
  }
}

/** What is known once x has come out true, or false: for the rest of an && or ||, and for the branches of a ?:. */
function after(known, x, holds) {
  const key = holds ? 'ifTrue' : 'ifFalse';
  if (!x[key]) learn((x[key] = { nodes: new Map(), terms: new Map() }), x, holds);
  return { ...x[key], up: known };
}

/** What a check takes for granted goes before what a branch teaches. */
function lookUp(known, kind, text) {
  let found;
  for (let k = known; k; k = k.up) found = k[kind].get(text) ?? found;
  return found;
}

/** Can this rule be true, given these facts? */
const possible = (rule, given) => (evaluate(parse(rule), facts(given)) & HOLDS) !== 0;

function evaluate(x, known) {
  const told = lookUp(known, 'terms', x.text);
  if (told) return told;
  const of = (i, holds) => evaluate(x.kids[i], holds === undefined ? known : after(known, x.kids[0], holds));
  switch (x.op) {
    case 'value':
      return V;
    case 'name':
      return { true: T, false: F, null: N, auth: N | V }[x.text] ?? V;
    case 'member': // auth.uid, auth.token.…, query.…, a length
      return x.name === 'length' ? onValue(of(0), V) : x.text === 'auth.uid' ? V : ANY;
    case 'call':
      if (isNode(x.of)) return atNode(x, stateOf(x.of, known));
      return onValue(of(0), ['matches', 'beginsWith', 'endsWith', 'contains'].includes(x.name) ? T | F : V);
    case 'minus':
      return onValue(of(0), V);
    case '!':
      return each(of(0), (v) => (v === T ? F : v === F ? T : 0));
    case '&&':
      return each(of(0), (v) => (v === F ? F : v === T ? of(1, true) : 0));
    case '||': {
      const left = of(0);
      const right = left & (F | (F << MISSING)) ? of(1, false) : 0;
      // A right side that holds decides alone, whatever made the left side false.
      return each(left, (v) => (v === T ? T : v === F ? right & ~HOLDS : 0)) | (right & HOLDS);
    }
    case '?':
      return each(of(0), (v) => (v === T ? of(1, true) : v === F ? of(2, false) : 0));
    case '===':
      return each(of(0), (v) => each(of(1), (w) => (v !== w ? F : v === V ? T | F : T)));
    default: // < <= > >= + - * / %: an error on anything but two values
      return each(of(0), (v) => each(of(1), (w) => (v === V && w === V ? (/[<>]/.test(x.op) ? T | F : V) : 0)));
  }
}

/** What f makes of every outcome. What follows from a missing value is there only because of it. */
function each(outcomes, f) {
  let out = 0;
  for (const v of [T, F, N, V]) {
    if (outcomes & v) out |= f(v);
    if (outcomes & (v << MISSING)) {
      const r = f(v);
      out |= ((r | (r >> MISSING)) & ANY) << MISSING;
    }
  }
  return out;
}
const onValue = (outcomes, result) => each(outcomes, (v) => (v === V ? result : 0));

/** What is known to be at a node. Below nothing, and below a value, is nothing. */
function stateOf(node, known) {
  const state = lookUp(known, 'nodes', node.text);
  if (state || node.name !== 'child') return state;
  const up = stateOf(node.of, known);
  return up === 'plain' ? 'gone' : up === 'gone' || up === 'missing' ? up : undefined;
}

/** A question to a node: .exists(), .val(), .hasChildren(…), .isString(), … */
function atNode({ name }, state) {
  if (state === 'missing') return atNode({ name }, 'gone') << MISSING;
  if (name === 'child' || name === 'parent') return V;
  if (state === 'gone') return name === 'val' ? N : F;
  // The value of an object is an error here: nothing a rule compares it with is one.
  if (name === 'val') return state === 'object' ? 0 : state ? T | F | V : ANY;
  if (name === 'exists') return state ? T : T | F;
  if (name === 'hasChildren') return state === 'plain' ? F : T | F;
  return state === 'object' ? F : T | F; // isString, isNumber, isBoolean
}
