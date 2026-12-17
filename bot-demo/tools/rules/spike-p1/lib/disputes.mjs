// Phase 1 spike: mod/disputes/{mid}_{uid} = {m, u, k, why, seq, at} plus the
// children x (diagnostics) and rv (review). PLAN §2.4, §3.6, §4.3.
import { AUTH, NR, OTHER_FALSE, and, enumCheck, formatCheck, oneOf, or } from '../../lib/expr.mjs';
import { ADMIN, BUMPED, LOGGED, MID, queryLast } from './macros.mjs';
import { CAPS, DISPUTE_REVIEWS } from './params.mjs';

/**
 * `shapeChecks` (A12): a parent's .write grant covers its children, so the record
 * must refuse a ready-made `rv`; and a node whose fields are all optional must
 * ask for children, or it takes a bare string of any length.
 */
export function disputesRules(p, { shapeChecks = false } = {}) {
  const N = (f) => `newData.child('${f}').val()`;
  const RM = (s) => `root.child('matches/' + ${N('m')} + '/meta/${s}')`;
  const opp = `(${RM('a')}.val() === auth.uid ? ${RM('b')}.val() : ${RM('a')}.val())`;
  const ACCOUNT_INVOLVED = or("auth.token.firebase.sign_in_provider === 'password'", `root.child('profiles/' + ${opp} + '/n').isString()`);
  return {
    '.read': and(AUTH, ADMIN, queryLast('at', CAPS.disputes)),
    '.indexOn': ['at'],
    $k: {
      '.read': and(AUTH, or(ADMIN, "data.child('u').val() === auth.uid")),
      '.write': and(AUTH, '!data.exists()', 'newData.exists()', shapeChecks ? "!newData.hasChild('rv')" : '', "newData.child('m').isString()", `${N('m')}.matches(${MID})`,
        `$k === ${N('m')} + '_' + auth.uid`, `${N('u')} === auth.uid`,
        or(`${RM('a')}.val() === auth.uid`, `${RM('b')}.val() === auth.uid`),
        `${NR(3)}.child('matches/' + ${N('m')} + '/result/dispute/' + auth.uid).exists()`,
        `${N('k')} === ${RM('mode')}.val()`,
        or(`${RM('mode')}.val() === 'ranked'`, and(ACCOUNT_INVOLVED, BUMPED('disp', 3, N('m'))))),
      '.validate': "newData.hasChildren(['m', 'u', 'k', 'why', 'seq', 'at'])",
      m: { '.validate': 'newData.isString()' },
      u: { '.validate': 'newData.isString()' },
      k: { '.validate': enumCheck(['casual', 'ranked']) },
      why: { '.validate': `newData.isString() && newData.val().matches(${oneOf(p.vocab.disputeWhys)})` },
      seq: { '.validate': `newData.isNumber() && newData.val() >= 0 && newData.val() <= ${p.limits.maxSeq} && newData.val() % 1 === 0` },
      at: { '.validate': 'newData.val() === now' },
      x: {
        '.write': and(AUTH, '!data.exists()', 'newData.exists()', "root.child('mod/disputes/' + $k + '/u').val() === auth.uid"),
        ...(shapeChecks ? { '.validate': 'newData.hasChildren()' } : {}),
        v: { '.validate': 'newData.isNumber()' },
        hp: { '.validate': formatCheck(p.re.digest) },
        hx: { '.validate': formatCheck(p.re.digest) },
        d: { '.validate': 'newData.isString() && newData.val().length <= 200' },
        ua: { '.validate': 'newData.isString() && newData.val().length <= 160' },
        cv: { '.validate': 'newData.isString() && newData.val().length <= 40' },
        $other: OTHER_FALSE,
      },
      rv: {
        '.write': and(AUTH, ADMIN, '!data.exists()', 'newData.exists()', "root.child('mod/disputes/' + $k).exists()", LOGGED(4, "'review'", '$k')),
        '.validate': "newData.hasChildren(['by', 'r', 'at', 'log'])",
        by: { '.validate': 'newData.val() === auth.uid' },
        r: { '.validate': enumCheck(DISPUTE_REVIEWS) },
        at: { '.validate': 'newData.val() === now' },
        log: { '.validate': 'newData.isString()' },
        note: { '.validate': 'newData.isString() && newData.val().length <= 200' },
        $other: OTHER_FALSE,
      },
      $other: OTHER_FALSE,
    },
  };
}
