// Phase 1 spike: the shared macros of PLAN §4.2, written with the generator's
// own helpers (tools/rules/lib/expr.mjs). Spike code: p1-rules-base owns the
// real macros. Nothing here is loaded by the game or by rules:build.
import { NR, and, oneOf, or, re, tern } from '../../lib/expr.mjs';

/** uid and push-id formats (contract.ts UID_RE, MATCH_ID_RE). */
export const MID = re(/^[-0-9A-Za-z_]{20}$/);
export const UID = re(/^[A-Za-z0-9]{1,128}$/);
export const USERNAME = re(/^[A-Za-z0-9_]{3,16}$/);
/** A folded key has no 0, 1 or i; rn->m and vv->w can make it shorter than the name. */
export const USERNAME_KEY = re(/^[a-z0-9_]{2,16}$/);

export const GUEST = "auth.token.firebase.sign_in_provider === 'anonymous'";
export const ACCOUNT = "auth.token.firebase.sign_in_provider === 'password'";
export const VERIFIED = 'auth.token.email_verified === true';

/**
 * EKEY: the inbox key. The Gmail domains are parameters only so that the spike
 * can run the same string operations on a real token whose address ends in
 * test.invalid (AGENT-RULES: real Auth users use @test.invalid).
 */
export function ekey({ gmail = '@gmail.com', googlemail = '@googlemail.com' } = {}) {
  const E = `auth.token.email.toLowerCase().replace('${googlemail}', '${gmail}')`;
  return tern(
    `${E}.endsWith('${gmail}')`,
    `${E}.replace('${gmail}', '').replace('.', '') + '${gmail.replaceAll('.', ',')}'`,
    `${E}.replace('.', ',')`,
  );
}
export const EKEY = ekey();
export const EMAIL_PLAIN = "auth.token.email.toLowerCase().matches(/^[a-z0-9._-]+@[a-z0-9.-]+$/)";
export const emOk = (key = EKEY) => and('auth.token.email != null', `root.child('em/' + ${key}).val() === auth.uid`);
export const EM_OK = emOk();
export const POSTER = and(ACCOUNT, VERIFIED, EM_OK);

export const ADMIN = "root.child('admins/' + auth.uid).val() === true";
export const MOD = "root.child('mods/' + auth.uid).val() === true";
export const STAFF = or(ADMIN, MOD);

export const CFG = (p) => `root.child('config/${p}').val()`;
export const CFGN = (p) => `root.child('config/${p}').isNumber()`;
export const DAY = '((now - now % 86400000) / 86400000)';

const MU = "root.child('mod/s/' + auth.uid + '/mu')";
export const NOTMUTED = or(`!${MU}.exists()`, and(`${MU}.isNumber()`, `${MU}.val() <= now`));

/** Ranked ban: mod/rb/{x}/until is in the future. */
export const RBAN = (x) =>
  `(root.child('mod/rb/' + ${x} + '/until').isNumber() && root.child('mod/rb/' + ${x} + '/until').val() > now)`;

/** The rate stamp rate/{me}/{kind} is new in this update [and names the target x]. */
export const BUMPED = (kind, depth, x) =>
  and(
    `${NR(depth)}.child('rate/' + auth.uid + '/${kind}/at').val() === now`,
    `root.child('rate/' + auth.uid + '/${kind}/at').val() !== now`,
    x ? `${NR(depth)}.child('rate/' + auth.uid + '/${kind}/x').val() === ${x}` : '',
  );

/**
 * One line with at least one visible character (A13).
 *
 * The rules regex parser has no \\s or \\S, reads \\n, \\x1f and \\u0000 as the
 * plain letters, and lets `.` match a newline. So the classes are built from raw
 * characters, and no endpoint may be a line terminator (it ends the literal) or
 * a format character such as U+200F (it is dropped from the source).
 */
const span = (a, b = a) => (a === b ? String.fromCharCode(a) : `${String.fromCharCode(a)}-${String.fromCharCode(b)}`);
/** C0, DEL and C1 controls, U+2028/2029 and the bidi embeddings U+202A-202E. */
export const CTL_CLASS = [[0, 0x1f], [0x7f, 0x9f], [0x2027, 0x202f]].map(([a, b]) => span(a, b)).join('');
/** Those, plus every space and zero-width character. */
export const BLANK_CLASS = [[0, 0x20], [0x7f, 0xa0], [0x1680], [0x2000, 0x2010], [0x2027, 0x202f], [0x205f, 0x2070], [0x3000], [0xfefe, 0xff00]]
  .map(([a, b]) => span(a, b)).join('');
export const SINGLE_LINE = `/^[^${CTL_CLASS}]*[^${BLANK_CLASS}][^${CTL_CLASS}]*$/`;
/** The drafts' two spellings; neither compiles (A13). */
export const SINGLE_LINE_S3 = '/^[^\\u0000-\\u001f]*[^\\s\\u0000-\\u001f][^\\u0000-\\u001f]*$/';
export const SINGLE_LINE_DOT = '/^.*\\S.*$/';
/** `node` is newData in the text's own rule, or newData.child('t') in its row's. */
export const TEXT = (maxKey, node = 'newData') =>
  and(
    `${node}.isString()`,
    `${node}.val().length >= 1`,
    CFGN(`limits/${maxKey}`),
    `${node}.val().length <= ${CFG(`limits/${maxKey}`)}`,
    `${node}.val().length <= 500`,
    `${node}.val().matches(${SINGLE_LINE})`,
  );

/** fold(x): the username claim key. replace() replaces every occurrence (A6). */
export const FOLD = (x) =>
  `${x}.toLowerCase().replace('0', 'o').replace('1', 'l').replace('i', 'l').replace('rn', 'm').replace('vv', 'w')`;

/** A bounded list read: orderByChild(child) + limitToLast(n <= max). */
export const queryLast = (child, max) =>
  and(`query.orderByChild === '${child}'`, 'query.limitToLast !== null', `query.limitToLast <= ${max}`);
/** The Phase 0 shape: orderByChild(child) + limitToFirst(n <= max). */
export const queryFirst = (child, max) =>
  and(`query.orderByChild === '${child}'`, 'query.limitToFirst !== null', `query.limitToFirst <= ${max}`);

/** A fresh mod/log entry written in this same update, linked from newData.log. */
export const LOGGED = (depth, act, tgt) => {
  const L = "newData.child('log').val()";
  return and(
    "newData.child('log').isString()",
    `${L}.matches(${MID})`,
    `!root.child('mod/log/' + ${L}).exists()`,
    `${NR(depth)}.child('mod/log/' + ${L} + '/by').val() === auth.uid`,
    `${NR(depth)}.child('mod/log/' + ${L} + '/act').val() === ${act}`,
    `${NR(depth)}.child('mod/log/' + ${L} + '/tgt').val() === ${tgt}`,
  );
};

export { oneOf };
