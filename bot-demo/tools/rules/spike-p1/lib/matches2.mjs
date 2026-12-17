// Phase 1 spike: matches/{mid} for protocol v2 (PLAN §3.3-3.7), on top of the
// Phase 0 module. Unchanged nodes (setup, actions, presence, ok) come from
// tools/rules/lib/matches.mjs as they are. Spike code, not for production.
import { AUTH, KEY, NR, OTHER_FALSE, and, elapsed, enumCheck, formatCheck, max2, not, or, re, tern } from '../../lib/expr.mjs';
import { matchesRules } from '../../lib/matches.mjs';
import { ADMIN, CFG, DAY, LOGGED, MID, POSTER, RBAN } from './macros.mjs';
import { CLAIM_WHYS, IMMEDIATE_WHYS } from './params.mjs';

/** root.child('matches/' + $m + '/<sub>') */
export const M = (sub) => `root.child('matches/' + $m + '/${sub}')`;
export const Mx = (prefix, expr, suffix = '') =>
  `root.child('matches/' + $m + '/${prefix}' + ${expr}${suffix ? ` + '${suffix}'` : ''})`;
export const MA = `${M('meta/a')}.val()`;
export const MB = `${M('meta/b')}.val()`;
export const PART = or(`${MA} === auth.uid`, `${MB} === auth.uid`);
export const OTHER = tern(`${MA} === auth.uid`, MB, MA);
export const RANKED_MODE = `${M('meta/mode')}.val() === 'ranked'`;

/**
 * FINAL v2 on a result node. `at(sub)` builds result/<sub>, `atX(prefix, expr)`
 * a computed child. Root for the dispute rule, NR for the apply.
 */
export function finalV2(at, atX, windowMs) {
  const CL = (f) => at(`claim/${f}`);
  const O = tern(`${MA} === ${CL('by')}.val()`, MB, MA);
  return and(
    `${at('claim')}.exists()`,
    `!${at('dispute')}.exists()`,
    or(
      ...IMMEDIATE_WHYS.map((w) => `${CL('why')}.val() === '${w}'`),
      `${atX('ok/', O)}.exists()`,
      and(`${CL('at')}.isNumber()`, elapsed(`${CL('at')}.val()`, windowMs)),
    ),
  );
}
export const finalRoot = (p) => finalV2((s) => M(`result/${s}`), (pre, x) => Mx(`result/${pre}`, x), p.limits.disputeWindowMs);

export function matches2Rules(p) {
  const v1 = matchesRules(p).$m;
  const L = p.limits;
  const PO = (f) => Mx('presence/', OTHER, `/${f}`);
  const ABANDON_OK = and(`${PO('on')}.val() === false`, `${PO('at')}.isNumber()`, elapsed(`${PO('at')}.val()`, L.abandonMs));
  return {
    $m: {
      ...v1,
      '.read': and(AUTH, or("data.child('meta/a').val() === auth.uid", "data.child('meta/b').val() === auth.uid", ADMIN)),
      meta: metaRules(p),
      head: headRules(p, ABANDON_OK),
      result: {
        claim: claimRules(p, v1.result.claim),
        ok: v1.result.ok,
        dispute: disputeRules(p, v1.result.dispute),
        void: voidRules(v1.result.void),
        applied: appliedRules(p),
        ruling: rulingRules(),
      },
    },
  };
}

// --- meta (casual and ranked pairing) --------------------------------------

export const capOk = (x) =>
  or(`root.child('ratings/' + ${x} + '/dd').val() !== ${DAY}`, `root.child('ratings/' + ${x} + '/dn').val() < ${CFG('limits/rankedPerDay')}`);

function metaRules(p) {
  const A = 'auth.uid';
  const B = "newData.child('b').val()";
  const nr = NR(3);
  const f = (k) => `newData.child('${k}').val()`;
  const row = (q, k) => `root.child('config/elo/rows/' + ${f(q)} + '/${k}').val()`;
  const D = `${f('ra')} - ${f('rb')}`;
  const E = `${f('rb')} - ${f('ra')}`;
  const queued = (q, x) => and(`root.child('${q}/' + ${x} + '/v').val() === ${p.version}`, `!root.child('${q}/' + ${x} + '/claim').exists()`);
  const CASUAL = and(
    `${f('mode')} === 'casual'`,
    queued('mm/q', A), queued('mm/q', B),
    `${nr}.child('mm/q/' + auth.uid + '/claim/m').val() === $m`,
    `${nr}.child('mm/q/' + ${B} + '/claim/m').val() === $m`,
  );
  const RANKED = and(
    `${f('mode')} === 'ranked'`,
    POSTER,
    `${CFG('flags/ranked')} === true`,
    queued('mm/r', A), queued('mm/r', B),
    `!root.child('rk/pend/' + auth.uid).exists()`, `!root.child('rk/pend/' + ${B}).exists()`,
    `${nr}.child('mm/r/' + auth.uid + '/claim/m').val() === $m`,
    `${nr}.child('mm/r/' + ${B} + '/claim/m').val() === $m`,
    `${nr}.child('rk/pend/' + auth.uid).val() === $m`,
    `${nr}.child('rk/pend/' + ${B}).val() === $m`,
    // snapshots
    "newData.child('ra').isNumber()", "newData.child('rb').isNumber()",
    `${f('ra')} === root.child('ratings/' + auth.uid + '/r').val()`,
    `${f('rb')} === root.child('ratings/' + ${B} + '/r').val()`,
    `${f('ga')} === root.child('ratings/' + auth.uid + '/g').val()`,
    `${f('gb')} === root.child('ratings/' + ${B} + '/g').val()`,
    `(${f('ra')} > ${f('rb')} ? ${D} : ${E}) <= ${CFG('limits/maxGap')}`,
    // stakes: the rows whose [lo, hi) hold the two differences (A3)
    `${f('qa')}.matches(/^r[0-9]{2}$/)`, `${row('qa', 'lo')} <= ${D}`, `${D} < ${row('qa', 'hi')}`, `${f('sa')} === ${row('qa', 'g')}`,
    `${f('qb')}.matches(/^r[0-9]{2}$/)`, `${row('qb', 'lo')} <= ${E}`, `${E} < ${row('qb', 'hi')}`, `${f('sb')} === ${row('qb', 'g')}`,
    // placement, frozen at pairing (D1: symmetric)
    `${f('pl')} === (${f('ga')} < ${CFG('elo/place')} || ${f('gb')} < ${CFG('elo/place')})`,
    // caps, pair marker, bans
    capOk(A), capOk(B),
    or(`root.child('rk/pair/' + auth.uid + '/' + ${B} + '/d').val() !== ${DAY}`,
       `root.child('rk/pair/' + auth.uid + '/' + ${B} + '/n').val() < ${CFG('limits/pairPerDay')}`),
    `${nr}.child('rk/pp/' + auth.uid + '/' + ${B} + '/m').val() === $m`,
    `${nr}.child('rk/pp/' + ${B} + '/' + auth.uid + '/m').val() === $m`,
    `!root.child('rk/pz/' + auth.uid + '/' + ${B}).exists()`,
    not(RBAN(A)), not(RBAN(B)),
  );
  const rankedOnly = (check) => ({ '.validate': and("newData.parent().child('mode').val() === 'ranked'", check) });
  return {
    '.write': and(
      AUTH,
      '!data.exists()',
      `$m.matches(${re(p.re.mid)})`,
      `${f('a')} === auth.uid`,
      "newData.child('b').isString()",
      `${B}.matches(${re(p.re.uid)})`,
      `${B} !== auth.uid`,
      `root.child('presence/' + ${B} + '/on').val() === true`,
      "!root.child('active/' + auth.uid).exists()",
      `!root.child('active/' + ${B}).exists()`,
      `${nr}.child('active/' + auth.uid).val() === $m`,
      `${nr}.child('active/' + ${B}).val() === $m`,
      `!root.child('blocks/' + ${B} + '/' + auth.uid).exists()`,
      `!root.child('blocks/' + auth.uid + '/' + ${B}).exists()`,
      or(CASUAL, RANKED),
    ),
    '.validate': and(
      "newData.hasChildren(['a', 'b', 'mode', 'v', 'at'])",
      or(`${f('mode')} !== 'ranked'`, "newData.hasChildren(['ra', 'rb', 'ga', 'gb', 'qa', 'qb', 'sa', 'sb', 'pl'])"),
    ),
    a: { '.validate': 'newData.isString()' },
    b: { '.validate': 'newData.isString()' },
    mode: { '.validate': enumCheck(['casual', 'ranked']) },
    v: { '.validate': `newData.val() === ${p.version}` },
    at: { '.validate': 'newData.val() === now' },
    ra: rankedOnly('newData.isNumber()'), rb: rankedOnly('newData.isNumber()'),
    ga: rankedOnly('newData.isNumber()'), gb: rankedOnly('newData.isNumber()'),
    qa: rankedOnly('newData.isString()'), qb: rankedOnly('newData.isString()'),
    sa: rankedOnly('newData.isNumber()'), sb: rankedOnly('newData.isNumber()'),
    pl: rankedOnly('newData.isBoolean()'),
    $other: OTHER_FALSE,
  };
}

// --- head v2: na, nb (action budget) and ws (turn window) --------------------

function headRules(p, ABANDON_OK) {
  const L = p.limits;
  const N = (k) => `newData.child('${k}').val()`;
  const O = (k) => `data.child('${k}').val()`;
  const NM = 'newData.parent()';
  const act = (suffix) => `${NM}.child('actions/' + ${KEY(N('seq'))}${suffix ? ` + '${suffix}'` : ''})`;
  const T = `${act('/t')}.val()`;
  const START = and(
    '!data.exists()',
    `${N('seq')} === 0`,
    `${NM}.child('setup/anc/' + ${MA}).exists()`,
    `${NM}.child('setup/anc/' + ${MB}).exists()`,
    `${N('toAct')} !== ''`,
    `${N('na')} === 0`, `${N('nb')} === 0`, `${N('ws')} === now`,
  );
  const BUDGET = or(
    `${tern(`${MA} === auth.uid`, N('na'), N('nb'))} <= ${L.maxActsPerPlayer}`,
    `${T} === 'concede'`, `${T} === 'claimTimeout'`, `${T} === 'claimAbandon'`,
  );
  const MOVE = and(
    'data.exists()',
    "data.child('seq').isNumber()",
    `${N('seq')} === ${O('seq')} + 1`,
    `${N('seq')} <= ${L.maxSeq}`,
    `${act('')}.exists()`,
    `${N('h')} === ${act('/h')}.val()`,
    "data.child('na').isNumber()", "data.child('nb').isNumber()", "data.child('ws').isNumber()",
    `${N('na')} === ${O('na')} + ${tern(`${MA} === auth.uid`, '1', '0')}`,
    `${N('nb')} === ${O('nb')} + ${tern(`${MB} === auth.uid`, '1', '0')}`,
    `${N('ws')} === ${tern(`${N('toAct')} === ${O('toAct')}`, O('ws'), 'now')}`,
    BUDGET,
    tern(
      `${N('toAct')} === ''`,
      `${NM}.child('result/claim/seq').val() === ${N('seq')}`,
      and(`!${NM}.child('result/claim').exists()`, `${T} !== 'concede'`, `${T} !== 'claimAbandon'`),
    ),
    tern(
      `${T} === 'claimAbandon'`,
      ABANDON_OK,
      or(
        `${O('toAct')} === auth.uid`,
        `${T} === 'concede'`,
        and(
          `${T} === 'claimTimeout'`,
          `${O('toAct')} !== ''`,
          `${O('toAct')} !== auth.uid`,
          "data.child('at').isNumber()",
          or(elapsed(O('at'), L.turnMs), elapsed(O('ws'), L.windowMs)),
        ),
      ),
    ),
  );
  return {
    '.write': and(
      AUTH,
      'newData.exists()',
      PART,
      `!${M('result')}.exists()`,
      `${N('by')} === auth.uid`,
      `${N('at')} === now`,
      "newData.child('seq').isNumber()",
      or(START, MOVE),
    ),
    '.validate': "newData.hasChildren(['seq', 'by', 'at', 'toAct', 'h', 'na', 'nb', 'ws'])",
    seq: { '.validate': 'newData.isNumber()' },
    by: { '.validate': 'newData.isString()' },
    at: { '.validate': 'newData.isNumber()' },
    toAct: { '.validate': `newData.isString() && (newData.val() === '' || newData.val() === ${MA} || newData.val() === ${MB})` },
    h: { '.validate': formatCheck(p.re.digest) },
    na: { '.validate': 'newData.isNumber()' },
    nb: { '.validate': 'newData.isNumber()' },
    ws: { '.validate': 'newData.isNumber()' },
    $other: OTHER_FALSE,
  };
}

// --- result -----------------------------------------------------------------

/** v1's claim plus the ranked noancient forfeit (PLAN §2.3, R §5 item 1). */
function claimRules(p, v1) {
  const RA = Mx('setup/r/', MA, '/at');
  const RB = Mx('setup/r/', MB, '/at');
  const NOANCIENT = and(
    "newData.child('why').val() === 'noancient'",
    RANKED_MODE,
    `!${M('head')}.exists()`,
    "newData.child('w').val() === auth.uid",
    "!newData.hasChild('seq')",
    "!newData.hasChild('h')",
    `${RA}.isNumber()`,
    `${RB}.isNumber()`,
    "newData.parent().parent().child('setup/anc/' + auth.uid).exists()",
    `!${Mx('setup/anc/', OTHER)}.exists()`,
    elapsed(max2(`${RA}.val()`, `${RB}.val()`), p.limits.ancientMs),
  );
  const w = v1['.write'];
  if (!w.endsWith('))')) throw new Error('claim: the Phase 0 .write no longer ends with its (LOG || NOREVEAL) group');
  return { ...v1, '.write': `${w.slice(0, -1)} || (${NOANCIENT}))`, why: { '.validate': enumCheck(CLAIM_WHYS) } };
}

/** Casual only: a missing Ancient pick is a no contest; in ranked it is a forfeit. */
function voidRules(v1) {
  const term = "newData.child('why').val() === 'noancient'";
  if (v1['.write'].split(term).length !== 2) throw new Error('void: expected one noancient branch');
  return { ...v1, '.write': v1['.write'].replace(term, `${term} && !(${RANKED_MODE})`) };
}

/** FINAL v2 on root; a ranked dispute carries its companions (PLAN §3.6). */
function disputeRules(p, v1) {
  const nr = NR(5);
  return {
    $uid: {
      ...v1.$uid,
      '.write': and(
        AUTH,
        'auth.uid === $uid',
        '!data.exists()',
        'newData.exists()',
        PART,
        "!newData.parent().parent().child('void').exists()",
        not(finalRoot(p)),
        or(
          `!(${RANKED_MODE})`,
          and(
            `${nr}.child('mod/disputes/' + $m + '_' + auth.uid).exists()`,
            or(
              `${M('result/dispute')}.exists()`,
              and(
                `${nr}.child('rk/dz/' + ${MA} + '/m').val() === $m`,
                `${nr}.child('rk/dz/' + ${MB} + '/m').val() === $m`,
                `${nr}.child('rk/pz/' + ${MA} + '/' + ${MB}).val() === $m`,
                `${nr}.child('rk/pz/' + ${MB} + '/' + ${MA}).val() === $m`,
              ),
            ),
          ),
        ),
      ),
    },
  };
}

/** The post-write result node, seen from result/applied. */
const NRES = 'newData.parent()';
export const RULED_NR = and(`${NRES}.child('ruling/w').isString()`, `${NRES}.child('ruling/w').val() !== ''`);

/** applied = {w, da, db, by, at}: the write that moves the ratings, exactly once (PLAN §3.5). */
function appliedRules(p) {
  const nr = NR(4);
  const W = "newData.child('w').val()";
  const FINAL_NR = finalV2((s) => `${NRES}.child('${s}')`, (pre, x) => `${NRES}.child('${pre}' + ${x})`, p.limits.disputeWindowMs);
  const PLACE = CFG('elo/place');
  const S = CFG('season/k');
  const stake = (k) => `${M(`meta/${k}`)}.val()`;
  const delta = (self, mine, theirs) =>
    tern(`${M('meta/pl')}.val() === true`, '0', tern(`${W} === ${self}`, stake(mine), `0 - ${stake(theirs)}`));
  const lbOk = (x) =>
    or(
      `${nr}.child('ratings/' + ${x} + '/g').val() < ${PLACE}`,
      RBAN(x),
      `${nr}.child('lb/' + ${S} + '/' + ${x} + '/r').val() === ${nr}.child('ratings/' + ${x} + '/r').val()`,
    );
  return {
    '.write': and(
      AUTH,
      '!data.exists()',
      'newData.exists()',
      or(PART, ADMIN),
      RANKED_MODE,
      "newData.child('by').val() === auth.uid",
      "newData.child('at').val() === now",
      or(RULED_NR, FINAL_NR),
      `${W} === ${tern(RULED_NR, `${NRES}.child('ruling/w').val()`, `${NRES}.child('claim/w').val()`)}`,
      `newData.child('da').val() === ${delta(MA, 'sa', 'sb')}`,
      `newData.child('db').val() === ${delta(MB, 'sb', 'sa')}`,
      `${nr}.child('ratings/' + ${MA} + '/m').val() === $m`,
      `${nr}.child('ratings/' + ${MB} + '/m').val() === $m`,
      `${nr}.child('history/' + ${MA} + '/' + $m).exists()`,
      `${nr}.child('history/' + ${MB} + '/' + $m).exists()`,
      `${nr}.child('rk/pair/' + ${MA} + '/' + ${MB} + '/m').val() === $m`,
      `${nr}.child('rk/pair/' + ${MB} + '/' + ${MA} + '/m').val() === $m`,
      `${nr}.child('wallet/' + ${MA} + '/m').val() === $m`,
      `${nr}.child('wallet/' + ${MB} + '/m').val() === $m`,
      lbOk(MA),
      lbOk(MB),
    ),
    '.validate': "newData.hasChildren(['w', 'da', 'db', 'by', 'at'])",
    w: { '.validate': 'newData.isString()' },
    da: { '.validate': 'newData.isNumber()' },
    db: { '.validate': 'newData.isNumber()' },
    by: { '.validate': 'newData.isString()' },
    at: { '.validate': 'newData.isNumber()' },
    $other: OTHER_FALSE,
  };
}

/** ruling = {w, by, at, note?, log}: an admin, once, on a disputed ranked match or a rulable void. */
function rulingRules() {
  const W = "newData.child('w').val()";
  return {
    '.write': and(
      AUTH,
      ADMIN,
      '!data.exists()',
      'newData.exists()',
      RANKED_MODE,
      or(
        `${M('result/dispute')}.exists()`,
        and(`${M('head')}.exists()`, or(`${M('result/void/why')}.val() === 'maxseq'`, `${M('result/void/why')}.val() === 'stale'`)),
      ),
      "newData.child('by').val() === auth.uid",
      "newData.child('at').val() === now",
      or(`${W} === ''`, `${W} === ${MA}`, `${W} === ${MB}`),
      LOGGED(4, "'ruling'", '$m'),
      `${NR(4)}.child('mod/log/' + newData.child('log').val() + '/w').val() === ${W}`,
    ),
    '.validate': "newData.hasChildren(['w', 'by', 'at', 'log'])",
    w: { '.validate': 'newData.isString()' },
    by: { '.validate': 'newData.isString()' },
    at: { '.validate': 'newData.isNumber()' },
    log: { '.validate': `newData.isString() && newData.val().matches(${MID})` },
    note: { '.validate': 'newData.isString() && newData.val().length <= 200' },
    $other: OTHER_FALSE,
  };
}
