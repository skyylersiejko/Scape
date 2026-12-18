// Ranked play: mm/r (the queue), rk/{pend, pp, pair, dz, pz}, ratings, history,
// lb and wallet. CONTRACT.md §4.12. Matches and their results are in matches.mjs.
//
// A finished ranked game is applied once, in one update that creates the match's
// result/applied and moves both ratings. Everything here that belongs to it asks
// for exactly that: applied is missing on root and there on NR.
import { ADMIN, AUTH, CFG, CFGN, DAY, IS_NOW, IS_NUMBER, LOGGED, MID, NAME, NEW, NOOP_DELETE, NR, OLD, OTHER_FALSE, POSTER, RBAN, and, or, queryFirst, queryLast, tern } from './expr.mjs';
import { queueRules } from './lobby.mjs';

/** One field of match m before this update, and after it. m is an expression for a match id. */
const RM = (m, path) => `root.child('matches/' + ${m} + '/${path}')`;
const NM = (depth, m, path) => `${NR(depth)}.child('matches/' + ${m} + '/${path}')`;
/** x and y are the two players of m, in either seat order. */
const pairOf = (m, x, y) =>
  or(
    and(`${RM(m, 'meta/a')}.val() === ${x}`, `${RM(m, 'meta/b')}.val() === ${y}`),
    and(`${RM(m, 'meta/a')}.val() === ${y}`, `${RM(m, 'meta/b')}.val() === ${x}`),
  );
const playerOf = (m, x) => or(`${RM(m, 'meta/a')}.val() === ${x}`, `${RM(m, 'meta/b')}.val() === ${x}`);
const ranked = (m) => `${RM(m, 'meta/mode')}.val() === 'ranked'`;
/** This same update applies m. */
const applying = (depth, m) => and(`!${RM(m, 'result/applied')}.exists()`, `${NM(depth, m, 'result/applied/w')}.isString()`);
/** This same update writes the first dispute of the ranked match m, by one of its players. */
const firstDispute = (depth, m) =>
  and(ranked(m), playerOf(m, 'auth.uid'), `!${RM(m, 'result/dispute')}.exists()`, `${NR(depth)}.child('matches/' + ${m} + '/result/dispute/' + auth.uid).exists()`);
/** Field m of the row is a match id. */
const HAS_MID = and("newData.child('m').isString()", `${NEW('m')}.matches(${MID})`);
/** A count per UTC day: one more if the row already counts today, else 1. */
const COUNTED_TODAY = and(`${NEW('d')} === ${DAY}`, `${NEW('n')} === ${tern(`${OLD('d')} === ${DAY}`, `${OLD('n')} + 1`, '1')}`);
const IS_STRING = { '.validate': 'newData.isString()' };

/** x may still play ranked today. Also for the ranked meta rule. Without the limit nobody may, also who hasn't played yet. */
export const capOk = (x) =>
  and(CFGN('limits/rankedPerDay'), or(`root.child('ratings/' + ${x} + '/dd').val() !== ${DAY}`, `root.child('ratings/' + ${x} + '/dn').val() < ${CFG('limits/rankedPerDay')}`));

/** mm/r/{uid} = {at, v, r, claim?}: the ranked queue, the casual one with conditions. */
export function rankedQueueRules(p) {
  const L = p.limits;
  const casual = queueRules(p).q.$uid.claim;
  const ME = 'auth.uid === $uid';
  const age = (ms) => and("data.child('at').isNumber()", `now - ${OLD('at')} >= ${ms}`);
  return {
    '.read': and(AUTH, queryFirst('at', p.caps.rankedQueue)),
    '.indexOn': ['at'],
    $uid: {
      '.read': and(AUTH, ME),
      '.write': or(
        // Join.
        and(
          AUTH,
          ME,
          'newData.exists()',
          "!newData.hasChild('claim')",
          "!data.hasChild('claim')",
          POSTER,
          `${CFG('flags/ranked')} === true`,
          "!root.child('active/' + $uid).exists()",
          "!root.child('rk/pend/' + $uid).exists()",
          "root.child('ratings/' + $uid + '/r').isNumber()",
          `${NEW('r')} === root.child('ratings/' + $uid + '/r').val()`,
          `${NEW('at')} === now`,
          capOk('$uid'),
          CFGN('limits/maxOpenDisputes'),
          or("!root.child('rk/dz/' + $uid + '/n').exists()", `root.child('rk/dz/' + $uid + '/n').val() < ${CFG('limits/maxOpenDisputes')}`),
          `!${RBAN('$uid')}`,
        ),
        // Leave; a stale entry; one that is too old, whatever presence says.
        and(AUTH, ME, '!newData.exists()'),
        and(AUTH, '!newData.exists()', "root.child('presence/' + $uid + '/on').val() !== true", age(L.queueStaleMs)),
        and(AUTH, '!newData.exists()', age(L.queueMaxAgeMs)),
      ),
      '.validate': "newData.hasChildren(['at', 'v', 'r'])",
      at: IS_NUMBER,
      v: { '.validate': `newData.val() === ${p.version}` },
      r: IS_NUMBER,
      // The casual claim slot, for a ranked match.
      claim: {
        ...casual,
        '.write': and(casual['.write'].replaceAll("'mm/q/'", "'mm/r/'"), `${NM(4, NEW('m'), 'meta/mode')}.val() === 'ranked'`),
      },
      $other: OTHER_FALSE,
    },
  };
}

export function rkRules() {
  return { pend: pendRules(), pp: pairingsRules(), pair: gamesRules(), dz: openDisputesRules(), pz: pausedPairRules() };
}

/** rk/pend/{uid} = mid: the ranked match that is not settled yet. */
function pendRules() {
  const N = 'newData.val()';
  const O = 'data.val()';
  const after = (m, f) => NM(3, m, f);
  return {
    $uid: {
      '.read': and(AUTH, 'auth.uid === $uid'),
      '.write': or(
        // Set by the pairing, for both players.
        and(
          AUTH,
          '!data.exists()',
          'newData.isString()',
          `${N}.matches(${MID})`,
          `!${RM(N, 'meta')}.exists()`,
          `${after(N, 'meta/mode')}.val() === 'ranked'`,
          `${after(N, 'meta/a')}.val() === auth.uid`,
          or(`${after(N, 'meta/a')}.val() === $uid`, `${after(N, 'meta/b')}.val() === $uid`),
        ),
        // Cleared once the match is applied, void or disputed, or isn't there.
        and(
          AUTH,
          'data.isString()',
          '!newData.exists()',
          or('auth.uid === $uid', playerOf(O, 'auth.uid'), ADMIN),
          or(`!${RM(O, 'meta')}.exists()`, `${after(O, 'result/applied')}.exists()`, `${after(O, 'result/void')}.exists()`, `${after(O, 'result/dispute')}.exists()`),
        ),
        NOOP_DELETE,
      ),
      '.validate': `newData.isString() && ${N}.matches(${MID})`,
    },
  };
}

/** rk/pp/{x}/{y} = {d, n, m}: the pairings of x with y today, both directions, written by the pairing. */
function pairingsRules() {
  const m = NEW('m');
  const after = (f) => `${NM(4, m, `meta/${f}`)}.val()`;
  return {
    $x: {
      $y: {
        '.read': and(AUTH, or('auth.uid === $x', 'auth.uid === $y')),
        '.write': and(
          AUTH,
          'newData.exists()',
          HAS_MID,
          `!${RM(m, 'meta')}.exists()`,
          `${after('mode')} === 'ranked'`,
          or(and(`${after('a')} === $x`, `${after('b')} === $y`), and(`${after('a')} === $y`, `${after('b')} === $x`)),
        ),
        '.validate': and("newData.hasChildren(['d', 'n', 'm'])", COUNTED_TODAY, `${NEW('n')} <= ${CFG('limits/pairingsPerDay')}`),
        d: IS_NUMBER,
        n: IS_NUMBER,
        m: IS_STRING,
        $other: OTHER_FALSE,
      },
    },
  };
}

/** rk/pair/{x}/{y} = {d, n, m}: the applied games of x with y today, both directions, written by the apply. */
function gamesRules() {
  const m = NEW('m');
  return {
    $x: {
      $y: {
        // Admins too: whoever rules on a match applies it, and needs both counts for that.
        '.read': and(AUTH, or('auth.uid === $x', 'auth.uid === $y', ADMIN)),
        '.write': and(AUTH, 'newData.exists()', HAS_MID, ranked(m), pairOf(m, '$x', '$y'), applying(4, m)),
        '.validate': and("newData.hasChildren(['d', 'n', 'm'])", COUNTED_TODAY),
        d: IS_NUMBER,
        n: IS_NUMBER,
        m: IS_STRING,
        $other: OTHER_FALSE,
      },
    },
  };
}

/**
 * rk/dz/{uid} = {n, m, log?}: disputed games of uid that wait for a ruling. One more with a
 * first dispute. An admin sets another player's; its own only in the ruling on a disputed
 * match of its own, one lower: never for a dispute it raised itself, which it can't rule.
 */
function openDisputesRules() {
  const m = NEW('m');
  /**
   * This same update rules on the disputed match m, which $uid played: the count goes one
   * lower, and 0 stays 0. The ruling's own rule refuses a dispute that $uid raised itself,
   * and with it this whole update.
   */
  const OWN_RULING = and(
    HAS_MID,
    playerOf(m, '$uid'),
    `${RM(m, 'result/dispute')}.exists()`,
    `!${RM(m, 'result/ruling')}.exists()`,
    `${NM(3, m, 'result/ruling')}.exists()`,
    `${NEW('n')} === ${tern(and("data.child('n').isNumber()", `${OLD('n')} >= 1`), `${OLD('n')} - 1`, '0')}`,
  );
  return {
    $uid: {
      '.read': and(AUTH, or('auth.uid === $uid', ADMIN)),
      '.write': and(
        AUTH,
        'newData.exists()',
        or(
          and("!newData.hasChild('log')", HAS_MID, playerOf(m, '$uid'), firstDispute(3, m), `${NEW('n')} === ${tern("data.child('n').exists()", `${OLD('n')} + 1`, '1')}`),
          and(ADMIN, "newData.child('n').isNumber()", `${NEW('n')} >= 0`, LOGGED(3, "'dz'", '$uid', 'n'), or('$uid !== auth.uid', OWN_RULING)),
        ),
      ),
      '.validate': "newData.hasChildren(['n', 'm'])",
      n: { '.validate': 'newData.isNumber() && newData.val() % 1 === 0' },
      m: IS_STRING,
      log: IS_STRING,
      $other: OTHER_FALSE,
    },
  };
}

/** rk/pz/{x}/{y} = mid: these two wait for the ruling of that match. */
function pausedPairRules() {
  const N = 'newData.val()';
  return {
    $x: {
      $y: {
        '.read': and(AUTH, or('auth.uid === $x', 'auth.uid === $y', ADMIN)),
        '.write': and(
          AUTH,
          or(
            and('!data.exists()', 'newData.isString()', `${N}.matches(${MID})`, pairOf(N, '$x', '$y'), firstDispute(4, N)),
            and(ADMIN, 'data.isString()', '!newData.exists()', `${NM(4, 'data.val()', 'result/ruling')}.exists()`),
          ),
        ),
        '.validate': `newData.isString() && ${N}.matches(${MID})`,
      },
    },
  };
}

const RATING_FIELDS = ['r', 'g', 'w', 'l', 'st', 'bs', 'best', 'dd', 'dn', 'at'];

/** ratings/{uid} = {r, g, w, l, st, bs, best, dd, dn, at, m?}: the first row by its owner, every later one by an apply. */
export function ratingsRules() {
  const m = NEW('m');
  /** What the match moves this rating by: applied/da for seat a, applied/db for seat b. */
  const DELTA = `${NR(2)}.child('matches/' + ${m} + '/result/applied/' + ${tern(`${RM(m, 'meta/a')}.val() === $uid`, "'da'", "'db'")})`;
  const WON = `${NM(2, m, 'result/applied/w')}.val() === $uid`;
  const FLOOR = CFG('elo/floor');
  const SUM = `${OLD('r')} + ${DELTA}.val()`;
  const FIRST = and(
    '!data.exists()',
    'auth.uid === $uid',
    POSTER,
    `${NAME('$uid')}.isString()`,
    `${NEW('r')} === ${CFG('elo/start')}`,
    `${NEW('best')} === ${NEW('r')}`,
    ...['g', 'w', 'l', 'st', 'bs', 'dd', 'dn'].map((f) => `${NEW(f)} === 0`),
    "!newData.hasChild('m')",
    `${NEW('at')} === now`,
  );
  const APPLY = and(
    'data.exists()',
    HAS_MID,
    ranked(m),
    playerOf(m, '$uid'),
    applying(2, m),
    `${DELTA}.isNumber()`,
    `${NEW('r')} === ${tern(`${SUM} < ${FLOOR}`, FLOOR, SUM)}`,
    `${NEW('g')} === ${OLD('g')} + 1`,
    `${NEW('w')} === ${OLD('w')} + ${tern(WON, '1', '0')}`,
    `${NEW('l')} === ${OLD('l')} + ${tern(WON, '0', '1')}`,
    // The streak: one step on, or back to 1 or -1 when it turns.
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
      '.write': and(AUTH, 'newData.exists()', or(FIRST, APPLY)),
      '.validate': `newData.hasChildren([${RATING_FIELDS.map((f) => `'${f}'`).join(', ')}])`,
      ...Object.fromEntries(RATING_FIELDS.map((f) => [f, IS_NUMBER])),
      m: IS_STRING,
      $other: OTHER_FALSE,
    },
  };
}

/** history/{uid}/{mid} = {o, n, w, d, r, why, at}: one applied game as uid saw it. Written once, by the apply. */
export function historyRules(p) {
  const OPPONENT = tern(`${RM('$m', 'meta/a')}.val() === $uid`, `${RM('$m', 'meta/b')}.val()`, `${RM('$m', 'meta/a')}.val()`);
  const result = (f) => NM(4, '$m', `result/${f}`);
  const RATING = `${NR(4)}.child('ratings/' + $uid + '/r').val()`;
  const is = (value) => ({ '.validate': `newData.val() === ${value}` });
  return {
    $uid: {
      '.read': and(AUTH, queryLast('at', p.caps.history)),
      '.indexOn': ['at'],
      $m: {
        '.read': AUTH,
        '.write': and(AUTH, '!data.exists()', 'newData.exists()', ranked('$m'), playerOf('$m', '$uid'), applying(3, '$m')),
        '.validate': "newData.hasChildren(['o', 'n', 'w', 'd', 'r', 'why', 'at'])",
        o: is(OPPONENT),
        n: is(`${NAME("newData.parent().child('o').val()")}.val()`),
        w: is(`(${result('applied/w')}.val() === $uid)`),
        r: is(RATING),
        d: is(`${RATING} - root.child('ratings/' + $uid + '/r').val()`),
        why: is(tern(and(`${result('ruling/w')}.isString()`, `${result('ruling/w')}.val() !== ''`), "'ruled'", `${result('claim/why')}.val()`)),
        at: IS_NOW,
        $other: OTHER_FALSE,
      },
    },
  };
}

/** lb/{season}/{uid} = {r, n}: the board. Anyone may write a row, but only the truth. */
export function lbRules(p) {
  const rating = (f) => `${NR(3)}.child('ratings/' + $uid + '/${f}').val()`;
  return {
    $s: {
      '.read': and(AUTH, queryLast('r', p.caps.lb)),
      '.indexOn': ['r'],
      $uid: {
        '.write': and(AUTH, 'newData.exists()', `$s === ${CFG('season/k')}`, `!${RBAN('$uid')}`),
        '.validate': and(
          "newData.hasChildren(['r', 'n'])",
          `${rating('g')} >= ${CFG('elo/place')}`,
          `${NEW('r')} === ${rating('r')}`,
          `${NEW('n')} === ${NAME('$uid')}.val()`,
        ),
        r: IS_NUMBER,
        n: IS_STRING,
        $other: OTHER_FALSE,
      },
    },
  };
}

/** wallet/{uid} = {sp, fw, m}: SP, the day of the last ranked win, the last applied match. Written by the apply. */
export function walletRules() {
  const m = NEW('m');
  const old = (f) => tern('data.exists()', OLD(f), '0');
  const WON = `${NM(2, m, 'result/applied/w')}.val() === $uid`;
  const COUNT = { '.validate': 'newData.isNumber() && newData.val() >= 0 && newData.val() % 1 === 0' };
  return {
    $uid: {
      '.read': AUTH,
      '.write': and(
        AUTH,
        'newData.exists()',
        HAS_MID,
        ranked(m),
        playerOf(m, '$uid'),
        applying(2, m),
        `${NEW('sp')} === ${old('sp')} + ${CFG('sp/game')} + ${tern(and(WON, `${old('fw')} !== ${DAY}`), CFG('sp/firstWin'), '0')}`,
        `${NEW('fw')} === ${tern(WON, DAY, old('fw'))}`,
      ),
      '.validate': "newData.hasChildren(['sp', 'fw', 'm'])",
      sp: COUNT,
      fw: COUNT,
      m: IS_STRING,
      $other: OTHER_FALSE,
    },
  };
}
