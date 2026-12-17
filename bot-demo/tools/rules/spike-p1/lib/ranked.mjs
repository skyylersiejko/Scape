// Phase 1 spike: mm/r, rk/{pend,pp,pair,dz,pz}, ratings, history, lb, wallet
// (PLAN §2.2, §3.4-3.6; drafts/ranked.md Appendix B; drafts/retention.md
// Appendix A). Spike code, not for production.
import { AUTH, NR, OTHER_FALSE, and, or, tern } from '../../lib/expr.mjs';
import { queueRules } from '../../lib/lobby.mjs';
import { ADMIN, CFG, CFGN, DAY, LOGGED, MID, POSTER, RBAN, queryFirst, queryLast } from './macros.mjs';
import { capOk } from './matches2.mjs';
import { CAPS, CLAIM_WHYS } from './params.mjs';

const NEW = (f) => `newData.child('${f}').val()`;
const OLD = (f) => `data.child('${f}').val()`;
const int = (extra = '') => ({ '.validate': `newData.isNumber()${extra}` });

/** mm: the casual queue as it is, plus the ranked one. */
export function mmRules(p) {
  const { q } = queueRules(p);
  return { q, r: rankedQueue(p, q) };
}

function rankedQueue(p, q) {
  const L = p.limits;
  const join = and(
    AUTH, 'auth.uid === $uid', 'newData.exists()', "!newData.hasChild('claim')", "!data.hasChild('claim')",
    POSTER, `${CFG('flags/ranked')} === true`,
    "!root.child('active/' + $uid).exists()", "!root.child('rk/pend/' + $uid).exists()",
    "root.child('ratings/' + $uid + '/r').isNumber()",
    `${NEW('r')} === root.child('ratings/' + $uid + '/r').val()`,
    `${NEW('at')} === now`,
    capOk('$uid'),
    or("!root.child('rk/dz/' + $uid + '/n').exists()", `root.child('rk/dz/' + $uid + '/n').val() < ${CFG('limits/maxOpenDisputes')}`),
    `!${RBAN('$uid')}`,
  );
  const claimWrite = q.$uid.claim['.write'].replaceAll("'mm/q/'", "'mm/r/'");
  return {
    '.read': and(AUTH, queryFirst('at', CAPS.rankedQueue)),
    '.indexOn': ['at'],
    $uid: {
      '.read': and(AUTH, 'auth.uid === $uid'),
      '.write': or(
        join,
        and(AUTH, 'auth.uid === $uid', '!newData.exists()'),
        and(AUTH, '!newData.exists()', "root.child('presence/' + $uid + '/on').val() !== true", "data.child('at').isNumber()",
          `now - ${OLD('at')} >= ${L.queueStaleMs}`),
        and(AUTH, '!newData.exists()', "data.child('at').isNumber()", `now - ${OLD('at')} >= ${L.queueMaxAgeMs}`),
      ),
      '.validate': "newData.hasChildren(['at', 'v', 'r'])",
      at: int(),
      v: { '.validate': `newData.val() === ${p.version}` },
      r: int(),
      claim: {
        ...q.$uid.claim,
        '.write': and(claimWrite, `${NR(4)}.child('matches/' + ${NEW('m')} + '/meta/mode').val() === 'ranked'`),
      },
      $other: OTHER_FALSE,
    },
  };
}

/** root matches/{mid expr}/{s} */
const RM = (m, s) => `root.child('matches/' + ${m} + '/${s}')`;
const NM = (depth, m, s) => `${NR(depth)}.child('matches/' + ${m} + '/${s}')`;
/** {x, y} are m's two players, in either seat order (root meta). */
const pairOf = (m, x, y) =>
  or(and(`${RM(m, 'meta/a')}.val() === ${x}`, `${RM(m, 'meta/b')}.val() === ${y}`),
     and(`${RM(m, 'meta/a')}.val() === ${y}`, `${RM(m, 'meta/b')}.val() === ${x}`));
const playerOf = (m, x) => or(`${RM(m, 'meta/a')}.val() === ${x}`, `${RM(m, 'meta/b')}.val() === ${x}`);
/** m is applied by this same update. */
const applying = (depth, m) => and(`!${RM(m, 'result/applied')}.exists()`, `${NM(depth, m, 'result/applied/w')}.isString()`);
const isMid = (f) => and(`newData.child('${f}').isString()`, `${NEW(f)}.matches(${MID})`);
/** The first ranked dispute of m is written by this same update, by the caller. */
const firstDispute = (depth, m) =>
  and(`${RM(m, 'meta/mode')}.val() === 'ranked'`, playerOf(m, 'auth.uid'), `!${RM(m, 'result/dispute')}.exists()`,
    `${NR(depth)}.child('matches/' + ${m} + '/result/dispute/' + auth.uid).exists()`);

export function rkRules() {
  const m = NEW('m');
  return {
    pend: {
      $uid: {
        '.read': and(AUTH, 'auth.uid === $uid'),
        '.write': or(
          and(AUTH, '!data.exists()', 'newData.isString()', `newData.val().matches(${MID})`,
            `!${RM('newData.val()', 'meta')}.exists()`,
            `${NM(3, 'newData.val()', 'meta/mode')}.val() === 'ranked'`,
            `${NM(3, 'newData.val()', 'meta/a')}.val() === auth.uid`,
            or(`${NM(3, 'newData.val()', 'meta/a')}.val() === $uid`, `${NM(3, 'newData.val()', 'meta/b')}.val() === $uid`)),
          and(AUTH, 'data.isString()', '!newData.exists()',
            or('auth.uid === $uid', playerOf('data.val()', 'auth.uid'), ADMIN),
            or(`!${RM('data.val()', 'meta')}.exists()`,
              `${NM(3, 'data.val()', 'result/applied')}.exists()`,
              `${NM(3, 'data.val()', 'result/void')}.exists()`,
              `${NM(3, 'data.val()', 'result/dispute')}.exists()`)),
        ),
        '.validate': `newData.isString() && newData.val().matches(${MID})`,
      },
    },
    pp: {
      $x: { $y: {
        '.read': and(AUTH, or('auth.uid === $x', 'auth.uid === $y')),
        '.write': and(AUTH, 'newData.exists()', isMid('m'), `!${RM(m, 'meta')}.exists()`,
          `${NM(4, m, 'meta/mode')}.val() === 'ranked'`,
          or(and(`${NM(4, m, 'meta/a')}.val() === $x`, `${NM(4, m, 'meta/b')}.val() === $y`),
             and(`${NM(4, m, 'meta/a')}.val() === $y`, `${NM(4, m, 'meta/b')}.val() === $x`))),
        '.validate': and("newData.hasChildren(['d', 'n', 'm'])", `${NEW('d')} === ${DAY}`,
          `${NEW('n')} === ${tern(`${OLD('d')} === ${DAY}`, `${OLD('n')} + 1`, '1')}`,
          `${NEW('n')} <= ${CFG('limits/pairingsPerDay')}`),
        d: int(), n: int(), m: { '.validate': 'newData.isString()' }, $other: OTHER_FALSE,
      } },
    },
    pair: {
      $x: { $y: {
        '.read': and(AUTH, or('auth.uid === $x', 'auth.uid === $y')),
        '.write': and(AUTH, 'newData.exists()', isMid('m'), `${RM(m, 'meta/mode')}.val() === 'ranked'`, pairOf(m, '$x', '$y'), applying(4, m)),
        '.validate': and("newData.hasChildren(['d', 'n', 'm'])", `${NEW('d')} === ${DAY}`,
          `${NEW('n')} === ${tern(`${OLD('d')} === ${DAY}`, `${OLD('n')} + 1`, '1')}`),
        d: int(), n: int(), m: { '.validate': 'newData.isString()' }, $other: OTHER_FALSE,
      } },
    },
    dz: {
      $uid: {
        '.read': and(AUTH, or('auth.uid === $uid', ADMIN)),
        '.write': and(AUTH, 'newData.exists()', or(
          and("!newData.hasChild('log')", isMid('m'), playerOf(m, '$uid'), firstDispute(3, m),
            `${NEW('n')} === ${tern("data.child('n').exists()", `${OLD('n')} + 1`, '1')}`),
          and(ADMIN, "newData.child('n').isNumber()", `${NEW('n')} >= 0`, LOGGED(3, "'dz'", '$uid')),
        )),
        '.validate': "newData.hasChildren(['n', 'm'])",
        n: int(' && newData.val() % 1 === 0'), m: { '.validate': 'newData.isString()' }, log: { '.validate': 'newData.isString()' }, $other: OTHER_FALSE,
      },
    },
    pz: {
      $x: { $y: {
        '.read': and(AUTH, or('auth.uid === $x', 'auth.uid === $y', ADMIN)),
        '.write': and(AUTH, or(
          and('!data.exists()', 'newData.isString()', `newData.val().matches(${MID})`, pairOf('newData.val()', '$x', '$y'), firstDispute(4, 'newData.val()')),
          and(ADMIN, 'data.isString()', '!newData.exists()', `${NM(4, 'data.val()', 'result/ruling')}.exists()`),
        )),
        '.validate': `newData.isString() && newData.val().matches(${MID})`,
      } },
    },
  };
}

const RATING_FIELDS = ['r', 'g', 'w', 'l', 'st', 'bs', 'best', 'dd', 'dn', 'at'];

export function ratingsRules() {
  const m = NEW('m');
  const DX = `${NR(2)}.child('matches/' + ${m} + '/result/applied/' + ${tern(`${RM(m, 'meta/a')}.val() === $uid`, "'da'", "'db'")})`;
  const WON = `${NM(2, m, 'result/applied/w')}.val() === $uid`;
  const FLOOR = CFG('elo/floor');
  const sum = `${OLD('r')} + ${DX}.val()`;
  const INIT = and(
    '!data.exists()', 'auth.uid === $uid', POSTER, "root.child('profiles/' + $uid + '/n').isString()",
    `${NEW('r')} === ${CFG('elo/start')}`, `${NEW('best')} === ${NEW('r')}`,
    ...['g', 'w', 'l', 'st', 'bs', 'dd', 'dn'].map((f) => `${NEW(f)} === 0`),
    "!newData.hasChild('m')", `${NEW('at')} === now`,
  );
  const APPLY = and(
    'data.exists()', isMid('m'), `${RM(m, 'meta/mode')}.val() === 'ranked'`, playerOf(m, '$uid'), applying(2, m),
    `${DX}.isNumber()`,
    `${NEW('r')} === ${tern(`${sum} < ${FLOOR}`, FLOOR, sum)}`,
    `${NEW('g')} === ${OLD('g')} + 1`,
    `${NEW('w')} === ${OLD('w')} + ${tern(WON, '1', '0')}`,
    `${NEW('l')} === ${OLD('l')} + ${tern(WON, '0', '1')}`,
    `${NEW('st')} === ${tern(WON, tern(`${OLD('st')} > 0`, `${OLD('st')} + 1`, '1'), tern(`${OLD('st')} < 0`, `${OLD('st')} - 1`, '-1'))}`,
    `${NEW('bs')} === ${tern(`${NEW('st')} > ${OLD('bs')}`, NEW('st'), OLD('bs'))}`,
    `${NEW('best')} === ${tern(`${NEW('r')} > ${OLD('best')}`, NEW('r'), OLD('best'))}`,
    `${NEW('dd')} === ${DAY}`,
    `${NEW('dn')} === ${tern(`${OLD('dd')} === ${DAY}`, `${OLD('dn')} + 1`, '1')}`,
    `${NEW('at')} === now`,
  );
  return {
    $uid: {
      '.read': AUTH,
      '.write': and(AUTH, 'newData.exists()', or(INIT, APPLY)),
      '.validate': `newData.hasChildren([${RATING_FIELDS.map((f) => `'${f}'`).join(', ')}])`,
      ...Object.fromEntries(RATING_FIELDS.map((f) => [f, int()])),
      m: { '.validate': 'newData.isString()' },
      $other: OTHER_FALSE,
    },
  };
}

export function historyRules() {
  const P = 'newData.parent()'; // the row, seen from one of its fields
  const opp = tern(`${RM('$m', 'meta/a')}.val() === $uid`, `${RM('$m', 'meta/b')}.val()`, `${RM('$m', 'meta/a')}.val()`);
  const res = (s) => NM(4, '$m', `result/${s}`);
  return {
    $uid: {
      '.read': and(AUTH, queryLast('at', CAPS.history)),
      '.indexOn': ['at'],
      $m: {
        '.read': AUTH,
        '.write': and(AUTH, '!data.exists()', 'newData.exists()', `${RM('$m', 'meta/mode')}.val() === 'ranked'`, playerOf('$m', '$uid'), applying(3, '$m')),
        '.validate': "newData.hasChildren(['o', 'n', 'w', 'd', 'r', 'why', 'at'])",
        o: { '.validate': `newData.val() === ${opp}` },
        n: { '.validate': `newData.val() === root.child('profiles/' + ${P}.child('o').val() + '/n').val()` },
        w: { '.validate': `newData.val() === (${res('applied/w')}.val() === $uid)` },
        r: { '.validate': `newData.val() === ${NR(4)}.child('ratings/' + $uid + '/r').val()` },
        d: { '.validate': `newData.val() === ${NR(4)}.child('ratings/' + $uid + '/r').val() - root.child('ratings/' + $uid + '/r').val()` },
        why: { '.validate': `newData.val() === ${tern(and(`${res('ruling/w')}.isString()`, `${res('ruling/w')}.val() !== ''`), "'ruled'", `${res('claim/why')}.val()`)}` },
        at: { '.validate': 'newData.val() === now' },
        $other: OTHER_FALSE,
      },
    },
  };
}

export function lbRules() {
  return {
    $s: {
      '.read': and(AUTH, queryLast('r', CAPS.lb)),
      '.indexOn': ['r'],
      $uid: {
        '.write': and(AUTH, 'newData.exists()', `$s === ${CFG('season/k')}`, `!${RBAN('$uid')}`),
        '.validate': and("newData.hasChildren(['r', 'n'])", `${NR(3)}.child('ratings/' + $uid + '/g').val() >= ${CFG('elo/place')}`,
          `${NEW('r')} === ${NR(3)}.child('ratings/' + $uid + '/r').val()`, `${NEW('n')} === root.child('profiles/' + $uid + '/n').val()`),
        r: int(), n: { '.validate': 'newData.isString()' }, $other: OTHER_FALSE,
      },
    },
  };
}

export function walletRules() {
  const m = NEW('m');
  const OLDSP = tern('data.exists()', OLD('sp'), '0');
  const OLDFW = tern('data.exists()', OLD('fw'), '0');
  const WON = `${NM(2, m, 'result/applied/w')}.val() === $uid`;
  return {
    $uid: {
      '.read': AUTH,
      '.write': and(AUTH, 'newData.exists()', isMid('m'), `${RM(m, 'meta/mode')}.val() === 'ranked'`, playerOf(m, '$uid'), applying(2, m),
        `${NEW('sp')} === ${OLDSP} + ${CFG('sp/game')} + ${tern(and(WON, `${OLDFW} !== ${DAY}`), CFG('sp/firstWin'), '0')}`,
        `${NEW('fw')} === ${tern(WON, DAY, OLDFW)}`),
      '.validate': "newData.hasChildren(['sp', 'fw', 'm'])",
      sp: int(' && newData.val() >= 0 && newData.val() % 1 === 0'),
      fw: int(' && newData.val() >= 0 && newData.val() % 1 === 0'),
      m: { '.validate': 'newData.isString()' },
      $other: OTHER_FALSE,
    },
  };
}

export { CLAIM_WHYS, CFGN };
