// Expression helpers and macros for the Realtime Database rules generator.
// Every helper returns a rules-language expression as a string. The rules
// language has no functions or variables, so these macros are how the rules
// stay readable: build.mjs expands them into database.rules.json.
//
// Null safety (spike T0-9): comparing null with <, <=, >, >= and doing
// arithmetic or string concatenation with null are ERRORS, and an error
// anywhere that is evaluated denies the whole rule, even under `!` or inside
// an `||` branch that a later branch would have granted. `===` and `!==`
// with null are fine. So every value that can be missing is guarded with
// exists(), isNumber() or isString() earlier in the same `&&` chain, and
// `&&`, `||` and `?:` short-circuit, so a guarded term is never evaluated.
//
// Formats and word lists come from the two contracts, never as copies.
import { DAY_MS, MATCH_ID_RE, PLAIN_EMAIL_RE, UID_RE, USERNAME_FOLDS } from '../../../src/net/contract.ts';
import { RATE_KINDS, TEXT_HARD_MAX, TEXT_RE } from '../../../src/net/social-contract.ts';

/** True when `e` has no operator outside parentheses and string literals. */
function isAtomic(e) {
  let depth = 0;
  let quote = '';
  for (let i = 0; i < e.length; i++) {
    const c = e[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = '';
      continue;
    }
    if (c === "'" || c === '"') quote = c;
    else if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (depth === 0 && (c === ' ' || c === '?' || c === ':' || c === '&' || c === '|')) return false;
  }
  return true;
}

/** Wraps `e` in parentheses unless it is atomic. */
export function group(e) {
  return isAtomic(e) ? e : `(${e})`;
}

/** e1 && e2 && …; terms that contain a top-level || or ?: are parenthesised. */
export function and(...terms) {
  const ts = terms.flat().filter((t) => t !== '' && t !== undefined && t !== null);
  if (ts.length === 0) throw new Error('and(): no terms');
  if (ts.length === 1) return ts[0];
  return ts.map((t) => (needsGroupInAnd(t) ? `(${t})` : t)).join(' && ');
}

/** True when `e` has, outside parentheses and strings, `?`, `||` or (withAnd) `&&`. */
function hasTopLevel(e, withAnd) {
  let depth = 0;
  let quote = '';
  for (let i = 0; i < e.length; i++) {
    const c = e[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = '';
      continue;
    }
    if (c === "'" || c === '"') quote = c;
    else if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (depth === 0 && (c === '?' || (c === '|' && e[i + 1] === '|') || (withAnd && c === '&' && e[i + 1] === '&'))) {
      return true;
    }
  }
  return false;
}

const needsGroupInAnd = (e) => hasTopLevel(e, false);
/** Inside an || chain, && terms are parenthesised too, for readability only. */
const needsGroupInOr = (e) => hasTopLevel(e, true);

/** (e1 || e2 || …), always parenthesised so it can sit inside an && chain. */
export function or(...terms) {
  const ts = terms.flat().filter((t) => t !== '' && t !== undefined && t !== null);
  if (ts.length === 0) throw new Error('or(): no terms');
  if (ts.length === 1) return group(ts[0]);
  return `(${ts.map((t) => (needsGroupInOr(t) ? `(${t})` : t)).join(' || ')})`;
}

/** !(e) */
export function not(e) {
  return `!${group(e)}`;
}

/** (c ? a : b) */
export function tern(c, a, b) {
  return `(${group(c)} ? ${group(a)} : ${group(b)})`;
}

/** Signed in. */
export const AUTH = 'auth != null';

/**
 * NR: the database as it will be after the whole write (multi-path updates
 * included, spike T0-2), reached from a rule `depth` levels below the root.
 */
export function NR(depth) {
  if (!Number.isInteger(depth) || depth < 1) throw new Error(`NR(): bad depth ${depth}`);
  return `newData${'.parent()'.repeat(depth)}`;
}

/**
 * KEY(x): the action-log key for seq x, 's' + x as 6 zero-padded digits
 * (s000001). The same function as contract.ts actionKey(n) for 1 <= n <= 999999
 * (a test checks this). `x` must already be known to be a number: `x < 10` on
 * null is an error.
 */
export function KEY(x) {
  const v = group(x);
  return (
    `('s' + (${v} < 10 ? '00000' : ${v} < 100 ? '0000' : ${v} < 1000 ? '000' : ` +
    `${v} < 10000 ? '00' : ${v} < 100000 ? '0' : '') + ${v})`
  );
}

/**
 * The payload `a` of a move, an expression, is one of type `t`: encodeAction() writes the
 * type first, {"t":"<t>"…, and the quote after it keeps a longer name apart. An error on null.
 */
export const IS_MOVE = (a, t) => `${a}.beginsWith('{"t":"${t}"')`;

/** `now - at >= ms`; the caller guards `at` with isNumber() first. */
export function elapsed(at, ms) {
  return `now - ${at} >= ${ms}`;
}

/** The larger of two numbers (both already known to be numbers). */
export function max2(x, y) {
  return `(${x} > ${y} ? ${x} : ${y})`;
}

/** A rules regex literal from a JS RegExp (no flags, no '/' in the source). */
export function re(regexp) {
  if (!(regexp instanceof RegExp)) throw new Error('re(): not a RegExp');
  if (regexp.flags !== '') throw new Error(`re(): flags are not used here: /${regexp.source}/${regexp.flags}`);
  if (regexp.source.includes('/')) throw new Error(`re(): '/' in /${regexp.source}/`);
  if (!regexp.source.startsWith('^') || !regexp.source.endsWith('$')) {
    throw new Error(`re(): anchor the pattern: /${regexp.source}/`);
  }
  return `/${regexp.source}/`;
}

/** An anchored alternation regex literal for a vocabulary of plain words. */
export function oneOf(values) {
  if (!Array.isArray(values) || values.length === 0) throw new Error('oneOf(): empty vocabulary');
  for (const v of values) {
    if (typeof v !== 'string' || !/^[A-Za-z0-9_]+$/.test(v)) throw new Error(`oneOf(): not a plain word: ${v}`);
  }
  return `/^(${values.join('|')})$/`;
}

/** `.validate` text for a string from a fixed vocabulary. */
export function enumCheck(values) {
  if (values.length === 1) return `newData.val() === '${values[0]}'`;
  return `newData.isString() && newData.val().matches(${oneOf(values)})`;
}

/** `.validate` text for a string matching a contract regex. */
export function formatCheck(regexp) {
  return `newData.isString() && newData.val().matches(${re(regexp)})`;
}

/** Rejects every child not listed beside it. */
export const OTHER_FALSE = Object.freeze({ '.validate': false });

// ---------------------------------------------------------------------------
// The row a rule belongs to, and whole rules for a single field.

/** Field f of the row after the write, and before it. Null when it is missing. */
export const NEW = (f) => `newData.child('${f}').val()`;
export const OLD = (f) => `data.child('${f}').val()`;

/**
 * Rules of one field. They run only when that field itself is written, so in a
 * row that can be overwritten, who, when and whether belong on the row too
 * (README, "The checks").
 */
export const IS_NUMBER = Object.freeze({ '.validate': 'newData.isNumber()' });
/** Text whose format or value the rule of its row checks. */
export const IS_STRING = Object.freeze({ '.validate': 'newData.isString()' });
export const IS_NOW = Object.freeze({ '.validate': 'newData.val() === now' });
export const IS_ME = Object.freeze({ '.validate': 'newData.val() === auth.uid' });
/** A string of at most `max` UTF-16 units. */
export const STRING = (max) => ({ '.validate': `newData.isString() && newData.val().length <= ${max}` });

// ---------------------------------------------------------------------------
// Shared macros (PLAN §4.2, CONTRACT §4.11, SOCIAL §1). Each is defined here and
// nowhere else: copies are how definitions drift apart, so the generator refuses
// a module that writes one out by itself (MACRO_MARKS below). Each says what it
// guards itself; whatever it doesn't is the caller's.

/** uids and push ids (match, report and log ids), for `matches(…)` before either becomes part of a path. */
export const UID = re(UID_RE);
export const MID = re(MATCH_ID_RE);

/** Who is asking, from the token. Put AUTH first: every other macro here reads auth. */
export const ACCOUNT = "auth.token.firebase.sign_in_provider === 'password'";
export const VERIFIED = 'auth.token.email_verified === true';

const EMAIL = 'auth.token.email.toLowerCase()';
const GMAIL = `${EMAIL}.replace('@googlemail.com', '@gmail.com')`;
/** The token's address is one that can claim an inbox (isPlainEmail of contract.ts). False without an address. */
export const EMAIL_PLAIN = and('auth.token.email != null', `${EMAIL}.matches(${re(PLAIN_EMAIL_RE)})`);
/**
 * The inbox key of the token's address: emailKey() of contract.ts, as a rule
 * (a test keeps the two equal). An error without an address: guard it.
 */
export const EKEY = tern(
  `${GMAIL}.endsWith('@gmail.com')`,
  `${GMAIL}.replace('@gmail.com', '').replace('.', '') + '@gmail,com'`,
  `${GMAIL}.replace('.', ',')`,
);
/** The inbox of the token's address is this account's. False without an address. */
export const EM_OK = and('auth.token.email != null', `root.child('em/' + ${EKEY}).val() === auth.uid`);
/** May play ranked, post in chat and write to friends: an account, verified, with an inbox of its own. */
export const POSTER = and(ACCOUNT, VERIFIED, EM_OK);

/** Staff: entries that only the console can write. */
export const ADMIN = "root.child('admins/' + auth.uid).val() === true";
export const MOD = "root.child('mods/' + auth.uid).val() === true";
export const STAFF = or(ADMIN, MOD);

/** The username of x, as a node: compare its `.val()`, or ask `.isString()`. x must be a string. */
export const NAME = (x) => `root.child('profiles/' + ${x} + '/n')`;
/**
 * fold(x): usernameKey() of contract.ts, as a rule (a test keeps the two equal):
 * replace() replaces every occurrence. x must be a string.
 */
export const FOLD = (x) => `${x}.toLowerCase()${USERNAME_FOLDS.map(([from, to]) => `.replace('${from}', '${to}')`).join('')}`;

/**
 * The value at config/<path>. Null when it is missing, and then the rule must
 * deny: compare with ===, <, <=, > or >=, or put CFGN in front. Never !== or !.
 */
export const CFG = (path) => `root.child('config/${path}').val()`;
/** config/<path> is a number. */
export const CFGN = (path) => `root.child('config/${path}').isNumber()`;
/**
 * The node at config/<path><key><rest> for a computed key (an expression): add
 * .isNumber() or .val(). Check the key's format first: a key with a slash walks
 * to another node. `tree` is where to look: root, or NR(depth) for new values.
 */
export const CFG_AT = (path, key, rest = '', tree = 'root') => `${tree}.child('config/${path}' + ${key}${rest ? ` + '${rest}'` : ''})`;

/** The UTC day number of now: utcDay(serverNow()) of contract.ts. */
export const DAY = `((now - now % ${DAY_MS}) / ${DAY_MS})`;

/** The writer is not muted: no end stored, or one that has passed. A damaged end mutes. */
const MU = "root.child('mod/s/' + auth.uid + '/mu')";
export const NOTMUTED = or(`!${MU}.exists()`, and(`${MU}.isNumber()`, `${MU}.val() <= now`));
/** x is banned from ranked: mod/rb/{x}/until is in the future. x must be a string. */
export const RBAN = (x) =>
  `(root.child('mod/rb/' + ${x} + '/until').isNumber() && root.child('mod/rb/' + ${x} + '/until').val() > now)`;
/** The writer has premium: premium/{auth.uid}/until is in the future (premium.mjs). A damaged end gives none. */
const PREM_UNTIL = "root.child('premium/' + auth.uid + '/until')";
export const PREMIUM = and(`${PREM_UNTIL}.isNumber()`, `${PREM_UNTIL}.val() > now`);

/**
 * This same update stamps the writer's rate row of one kind [for the target x].
 * The check on root keeps two updates of the same millisecond from sharing a stamp.
 */
export function BUMPED(kind, depth, x) {
  if (!RATE_KINDS.includes(kind)) throw new Error(`BUMPED(): '${kind}' is not one of RATE_KINDS (${RATE_KINDS.join(', ')})`);
  const row = `rate/' + auth.uid + '/${kind}`;
  return and(
    `${NR(depth)}.child('${row}/at').val() === now`,
    `root.child('${row}/at').val() !== now`,
    x ? `${NR(depth)}.child('${row}/x').val() === ${x}` : '',
  );
}

/**
 * A message: one line with something visible in it, 1 to config/limits/<maxKey>
 * UTF-16 units and never more than TEXT_HARD_MAX. `node` is newData in the
 * text's own rule, newData.child('t') in the rule of its row. Guards itself.
 */
export const TEXT = (maxKey, node = 'newData') =>
  and(
    `${node}.isString()`,
    `${node}.val().length >= 1`,
    CFGN(`limits/${maxKey}`),
    `${node}.val().length <= ${CFG(`limits/${maxKey}`)}`,
    `${node}.val().length <= ${TEXT_HARD_MAX}`,
    `${node}.val().matches(${re(TEXT_RE)})`,
  );

/** The ring slot of message s: ringSlot(s, size) of social-contract.ts. s must be known to be a number. */
export const SLOT = (s, size) => `'k' + (${s} % ${size})`;

/**
 * The row's `log` field names a mod/log entry that this same update creates, by
 * this writer, with this act and target (both expressions) and with the same
 * values as the row in the fields `same`. Guards itself.
 */
export function LOGGED(depth, act, tgt, ...same) {
  const entry = (f) => `${NR(depth)}.child('mod/log/' + ${NEW('log')} + '/${f}').val()`;
  return and(
    "newData.child('log').isString()",
    `${NEW('log')}.matches(${MID})`,
    `!root.child('mod/log/' + ${NEW('log')}).exists()`,
    `${entry('by')} === auth.uid`,
    `${entry('act')} === ${act}`,
    `${entry('tgt')} === ${tgt}`,
    ...same.map((f) => `${entry(f)} === ${NEW(f)}`),
  );
}

/**
 * A delete that changes nothing: no data before, none after. An update is all or
 * nothing, so without this branch the optional delete of a lock that is already
 * gone refuses the whole apply or dispute that carries it (CONTRACT §1 fact 10).
 */
export const NOOP_DELETE = and(AUTH, '!data.exists()', '!newData.exists()');

/**
 * A bounded list read: orderByChild(child) with limitToLast(n), newest or
 * highest, or limitToFirst(n), n at most `max`. The node needs `.indexOn: [child]`.
 */
export const queryLast = (child, max) =>
  and(`query.orderByChild === '${child}'`, 'query.limitToLast !== null', `query.limitToLast <= ${max}`);
export const queryFirst = (child, max) =>
  and(`query.orderByChild === '${child}'`, 'query.limitToFirst !== null', `query.limitToFirst <= ${max}`);

/** Text that gives away a written-out macro in the source of a module, and what to use instead. */
export const MACRO_MARKS = Object.freeze([
  [/auth != null/, 'AUTH'],
  [/\? '00000'/, 'KEY'],
  [/sign_in_provider/, 'ACCOUNT'],
  [/email_verified/, 'VERIFIED'],
  [/auth\.token\.email\b|'em\/'|PLAIN_EMAIL_RE/, 'EMAIL_PLAIN, EKEY, EM_OK or POSTER'],
  [/\.toLowerCase\(\)|USERNAME_FOLDS/, 'FOLD or EKEY'],
  [/'admins\/' \+ auth\.uid/, 'ADMIN or STAFF'],
  [/'mods\/' \+ auth\.uid/, 'MOD or STAFF'],
  [/'profiles\/' \+ [^\n]* \+ '\/n'/, 'NAME'],
  [/'config\//, 'CFG, CFGN or CFG_AT'],
  [/now % |86_?400_?000|DAY_MS/, 'DAY'],
  [/'mod\/s\/' \+ auth\.uid/, 'NOTMUTED'],
  [/'mod\/rb\/' \+ [^\n]* > now/, 'RBAN'],
  [/'premium\/' \+ auth\.uid/, 'PREMIUM'],
  [/'rate\/' \+ auth\.uid/, 'BUMPED'],
  [/TEXT_RE/, 'TEXT'],
  [/'k' \+/, 'SLOT'],
  [/'mod\/log\/' \+/, 'LOGGED'],
  [/!data\.exists\(\)(', '| && )!newData\.exists\(\)/, 'NOOP_DELETE'],
  [/query\.limitToLast/, 'queryLast'],
  [/query\.limitToFirst/, 'queryFirst'],
]);
