// matches/{mid}: meta, setup (commit, reveal, Ancient pick), head, the write-once
// action log, match presence, and the result with a ranked match's apply and
// ruling. CONTRACT.md §4.4–§4.9. The rows that an apply changes are in ranked.mjs.
//
// Naming: `root` is the database before the write and NR (newData walked up)
// the database after it, including every other path of the same multi-path
// update (spike T0-2). Inside the match, `newData.parent()…` up to the match
// node is used instead of NR to keep the expressions short.
import { ADMIN, AUTH, CFG, CFGN, CFG_AT, DAY, IS_MOVE, IS_NOW, IS_NUMBER, IS_STRING, KEY, LOGGED, MID, NEW, NR, OLD, OTHER_FALSE, POSTER, RBAN, STRING, UID, and, elapsed, enumCheck, formatCheck, max2, not, oneOf, or, re, tern } from './expr.mjs';
import { areFriends, inNoQueue } from './challenge.mjs';
import { capOk } from './ranked.mjs';
import { skinCheck } from './skins.mjs';

/** root.child('matches/' + $m + '/<sub>'), sub fixed. */
const M = (sub) => `root.child('matches/' + $m + '/${sub}')`;
/** root.child('matches/' + $m + '/<prefix>' + <expr> + '<suffix>'), a computed segment. */
const Mx = (prefix, expr, suffix = '') =>
  `root.child('matches/' + $m + '/${prefix}' + ${expr}${suffix ? ` + '${suffix}'` : ''})`;

/** The match's players, from the pre-write meta (never edited). */
const MA = `${M('meta/a')}.val()`;
const MB = `${M('meta/b')}.val()`;
/** The writer is a participant. Every match rule checks it first, so MA/MB are non-null after it. */
const PART = or(`${MA} === auth.uid`, `${MB} === auth.uid`);
/** The participant who is not the writer (use only after PART). */
const OTHER = tern(`${MA} === auth.uid`, MB, MA);
const RANKED = `${M('meta/mode')}.val() === 'ranked'`;

/**
 * FINAL: nobody can dispute the claim any more. `at(sub)` is the node result/{sub}
 * and `okOf(x)` result/ok/{x}: on root for a dispute, on the new tree for an apply.
 * Each of its three ways is written once or grows with now, and a dispute only
 * comes before them, so what is final stays final. No presence: the loser writes it.
 * `a` and `b` are the match's two players, when the rule is not one of the match's own.
 */
export function final(p, at, okOf, a = MA, b = MB) {
  const OPPONENT = tern(`${a} === ${at('claim/by')}.val()`, b, a); // the claimer's
  return and(
    `${at('claim')}.exists()`,
    `!${at('dispute')}.exists()`,
    or(
      ...p.vocab.finalAtOnceWhys.map((w) => `${at('claim/why')}.val() === '${w}'`),
      `${okOf(OPPONENT)}.exists()`,
      and(`${at('claim/at')}.isNumber()`, elapsed(`${at('claim/at')}.val()`, p.limits.disputeWindowMs)),
    ),
  );
}

export function matchesRules(p) {
  const L = p.limits;

  // The writer's opponent has had match presence off for abandonMs.
  const PO = (f) => Mx('presence/', OTHER, `/${f}`);
  const ABANDON_OK = and(
    `${PO('on')}.val() === false`,
    `${PO('at')}.isNumber()`,
    elapsed(`${PO('at')}.val()`, L.abandonMs),
  );

  return {
    $m: {
      // The two players, and admins, who replay disputed games.
      '.read': and(AUTH, or("data.child('meta/a').val() === auth.uid", "data.child('meta/b').val() === auth.uid", ADMIN)),
      meta: metaRules(p),
      setup: setupRules(p),
      head: headRules(p, ABANDON_OK),
      actions: actionsRules(p),
      presence: matchPresenceRules(),
      result: resultRules(p, ABANDON_OK),
    },
  };
}

/** What a ranked meta has beyond a casual one, frozen at pairing: each rating, game count, Elo row and stake, and placement. */
const RANKED_META = { ra: IS_NUMBER, rb: IS_NUMBER, ga: IS_NUMBER, gb: IS_NUMBER, qa: IS_STRING, qb: IS_STRING, sa: IS_NUMBER, sb: IS_NUMBER, pl: { '.validate': 'newData.isBoolean()' } };

/** meta = {a, b, mode, v, at}, and RANKED_META if ranked: created once, by `a`, in the pairing update. */
function metaRules(p) {
  const A = 'auth.uid';
  const B = NEW('b');
  const nr = NR(3);
  const both = (check) => [A, B].map(check);
  /** x waits in this queue and nobody has claimed it; this same update does. */
  const consents = (queue) => (x) =>
    and(
      `root.child('${queue}/' + ${x} + '/v').val() === ${p.version}`,
      `!root.child('${queue}/' + ${x} + '/claim').exists()`,
      `${nr}.child('${queue}/' + ${x} + '/claim/m').val() === $m`,
    );
  /** x is free, and this same update locks it to this match. */
  const locks = (lock) => (x) => and(`!root.child('${lock}/' + ${x}).exists()`, `${nr}.child('${lock}/' + ${x}).val() === $m`);
  /**
   * x has kept nothing under this id: an id is never used twice. The prune deletes old
   * matches but keeps these rows, and a new match on an old id would meet them: its apply
   * could never write the history row, its dispute never the record, and its first
   * dispute could leave x's count alone. The pairing client picks the id, so only the
   * rules can refuse it; an honest client's push id is always new.
   */
  const unused = (x) =>
    and(
      `!root.child('history/' + ${x} + '/' + $m).exists()`,
      `!root.child('mod/disputes/' + $m + '_' + ${x}).exists()`,
      `root.child('rk/dz/' + ${x} + '/m').val() !== $m`,
    );

  const CASUAL = and(`${NEW('mode')} === 'casual'`, both(consents('mm/q')));

  /**
   * A casual match out of a challenge (chal/{b}): b asked for this writer less than
   * challengeMs ago, nobody has answered, and this same update answers with this match.
   * The two are still friends, and nobody who plays stays in a queue.
   */
  const asked = (f) => `root.child('chal/' + ${B} + '/${f}')`;
  const CHALLENGE = and(
    `${NEW('mode')} === 'casual'`,
    `${CFG('flags/challenge')} === true`,
    `${asked('to')}.val() === auth.uid`,
    `${asked('v')}.val() === ${p.version}`,
    `!${asked('r')}.exists()`,
    `${asked('at')}.isNumber()`,
    `now - ${asked('at')}.val() < ${p.limits.challengeMs}`,
    `${nr}.child('chal/' + ${B} + '/r').val() === $m`,
    areFriends(A, B),
    both((x) => inNoQueue(nr, x)),
  );

  const isRated = (x, r, g) => and(`${NEW(r)} === root.child('ratings/' + ${x} + '/r').val()`, `${NEW(g)} === root.child('ratings/' + ${x} + '/g').val()`);
  const [AB, BA] = [`${NEW('ra')} - ${NEW('rb')}`, `${NEW('rb')} - ${NEW('ra')}`];
  // What x wins by winning: the gain in the one row of the Elo table that holds the
  // difference of the ratings. The key's format first, or it could name another node.
  const stakes = (row, gain, diff) => {
    const at = (f) => `${CFG_AT('elo/rows/', NEW(row), `/${f}`)}.val()`;
    return and(`newData.child('${row}').isString()`, `${NEW(row)}.matches(${re(p.re.eloRow)})`, `${at('lo')} <= ${diff}`, `${diff} < ${at('hi')}`, `${NEW(gain)} === ${at('g')}`);
  };
  const pair = (kind, x, y, f) => `'rk/${kind}/' + ${x} + '/' + ${y}${f ? ` + '/${f}'` : ''}`;
  const RANKED = and(
    `${NEW('mode')} === 'ranked'`,
    `${CFG('flags/ranked')} === true`,
    POSTER, // b proved the same when it joined
    both(consents('mm/r')),
    both(locks('rk/pend')),
    "newData.child('ra').isNumber()",
    "newData.child('rb').isNumber()",
    isRated(A, 'ra', 'ga'),
    isRated(B, 'rb', 'gb'),
    `${tern(`${NEW('ra')} > ${NEW('rb')}`, AB, BA)} <= ${CFG('limits/maxGap')}`,
    stakes('qa', 'sa', AB),
    stakes('qb', 'sb', BA),
    // Placement: nobody's rating moves while either has too few games.
    `${NEW('pl')} === (${NEW('ga')} < ${CFG('elo/place')} || ${NEW('gb')} < ${CFG('elo/place')})`,
    // Today's limits, of each player and of the two together.
    both(capOk),
    CFGN('limits/pairPerDay'),
    or(`root.child(${pair('pair', A, B, 'd')}).val() !== ${DAY}`, `root.child(${pair('pair', A, B, 'n')}).val() < ${CFG('limits/pairPerDay')}`),
    `${nr}.child(${pair('pp', A, B, 'm')}).val() === $m`,
    `${nr}.child(${pair('pp', B, A, 'm')}).val() === $m`,
    `!root.child(${pair('pz', A, B)}).exists()`,
    both((x) => not(RBAN(x))),
  );
  const list = (fields) => `[${fields.map((f) => `'${f}'`).join(', ')}]`;
  return {
    '.write': and(
      AUTH,
      '!data.exists()',
      `$m.matches(${MID})`,
      `${NEW('a')} === auth.uid`,
      "newData.child('b').isString()",
      `${B}.matches(${UID})`,
      `${B} !== auth.uid`,
      both(unused),
      `root.child('presence/' + ${B} + '/on').val() === true`,
      both(locks('active')),
      // No block, whoever of the two set it.
      `!root.child('blocks/' + ${A} + '/' + ${B}).exists()`,
      `!root.child('blocks/' + ${B} + '/' + ${A}).exists()`,
      or(CASUAL, RANKED, CHALLENGE),
    ),
    // A ranked meta has every field of a ranked one, and a casual meta has none of them.
    '.validate': and(
      `newData.hasChildren(${list(['a', 'b', 'mode', 'v', 'at'])})`,
      or(
        and(`${NEW('mode')} === 'ranked'`, `newData.hasChildren(${list(Object.keys(RANKED_META))})`),
        and(`${NEW('mode')} !== 'ranked'`, Object.keys(RANKED_META).map((f) => `!newData.hasChild('${f}')`)),
      ),
    ),
    a: IS_STRING,
    b: IS_STRING,
    mode: { '.validate': enumCheck(p.vocab.matchModes) },
    v: { '.validate': `newData.val() === ${p.version}` },
    at: IS_NOW,
    ...RANKED_META,
    $other: OTHER_FALSE,
  };
}

/**
 * setup/c/{uid} = {h, at, k?}, setup/r/{uid} = {s, at}, setup/anc/{uid} = {d, at}:
 * the owner, a participant, once each, strictly in order (both commits, then
 * reveals, then picks), while the match has no result.
 */
function setupRules(p) {
  const base = and(AUTH, 'auth.uid === $uid', '!data.exists()', 'newData.exists()', PART, `!${M('result')}.exists()`);
  const both = (stage) => and(`${Mx(`setup/${stage}/`, MA)}.exists()`, `${Mx(`setup/${stage}/`, MB)}.exists()`);
  const entry = (writeRule, field, check) => ({
    '.write': writeRule,
    '.validate': `newData.hasChildren(['${field}', 'at'])`,
    [field]: { '.validate': check },
    at: { '.validate': 'newData.val() === now' },
    $other: OTHER_FALSE,
  });
  return {
    c: { $uid: { ...entry(base, 'h', formatCheck(p.re.hex64)), k: { '.validate': skinCheck(p) } } },
    r: { $uid: entry(and(base, both('c')), 's', formatCheck(p.re.hex64)) },
    anc: { $uid: entry(and(base, both('r')), 'd', enumCheck(p.vocab.ancients)) },
  };
}

/**
 * The match was begun by this version. In one of any other version nobody can replay a move or check a
 * claim, so neither is taken: it can only end without a winner.
 */
const THIS_VERSION = (p) => `${M('meta/v')}.val() === ${p.version}`;

/**
 * The game clock of the player that the match waits for (`head` before the write, §6.8) ran out `ms` ago:
 * all their waits that are over, and the one that runs.
 */
const gameClockOver = (p, ms) =>
  `${tern(`${M('head/toAct')}.val() === ${MA}`, `${M('head/ta')}.val()`, `${M('head/tb')}.val()`)} + now - ${M('head/ws')}.val() >= ${p.limits.gameClockMs + ms}`;

/**
 * head = {seq, by, at, toAct, h, na, nb, ws, pw, ta, tb}: the start marker (seq 0) once
 * both Ancients are picked, then one write per move together with its write-once
 * action. na and nb count the moves of a and of b. ws is when the match began to wait for
 * toAct, pw when it began to wait for the other player before that; ta and tb are how
 * long a and b were asked in all their waits before those two.
 */
function headRules(p, ABANDON_OK) {
  const L = p.limits;
  const S = NEW('seq');
  const NM = 'newData.parent()'; // the match after the write
  const act = (suffix) => `${NM}.child('actions/' + ${KEY(S)}${suffix ? ` + '${suffix}'` : ''})`;
  const isMove = (t) => IS_MOVE(`${act('/a')}.val()`, t); // the action this head points at
  const pick = (x) => `${NM}.child('setup/anc/' + ${x} + '/at')`; // when x picked their Ancient
  const TO = NEW('toAct');
  const PREV_TO = OLD('toAct');
  const counted = (x, f) => `${NEW(f)} === ${tern(`${x} === auth.uid`, `${OLD(f)} + 1`, OLD(f))}`;
  // The match begins to wait for x: x's last wait, from pw to ws, is over and joins their time.
  const asked = (x, f) => `${NEW(f)} === ${tern(`${TO} === ${x} && ${PREV_TO} !== ${x}`, `${OLD(f)} + ${OLD('ws')} - ${OLD('pw')}`, OLD(f))}`;
  return {
    '.write': and(
      AUTH,
      'newData.exists()',
      PART,
      THIS_VERSION(p),
      // Any claim, dispute or void freezes the log.
      `!${M('result')}.exists()`,
      `${NEW('by')} === auth.uid`,
      `${NEW('at')} === now`,
      "newData.child('seq').isNumber()",
      or(
        // Start marker: seq 0 once both picks exist (the second pick may be in this update).
        and(
          '!data.exists()',
          `${S} === 0`,
          `${pick(MA)}.isNumber()`,
          `${pick(MB)}.isNumber()`,
          `${TO} !== ''`,
          `${NEW('na')} === 0`,
          `${NEW('nb')} === 0`,
          // The first wait began with the later pick.
          `${NEW('ws')} === ${max2(`${pick(MA)}.val()`, `${pick(MB)}.val()`)}`,
          `${NEW('pw')} === ${NEW('ws')}`,
          `${NEW('ta')} === 0`,
          `${NEW('tb')} === 0`,
        ),
        // Move: seq + 1, with actions/KEY(seq) written in this same update.
        and(
          'data.exists()',
          ...['seq', 'at', 'na', 'nb', 'ws', 'pw', 'ta', 'tb'].map((f) => `data.child('${f}').isNumber()`),
          `${S} === ${OLD('seq')} + 1`,
          `${S} <= ${L.maxSeq}`,
          `${act('')}.exists()`,
          `${NEW('h')} === ${act('/h')}.val()`,
          // The writer's count goes up by one, the other one stays.
          counted(MA, 'na'),
          counted(MB, 'nb'),
          // The wait goes on while the match waits for the same player.
          `${NEW('ws')} === ${tern(`${TO} === ${PREV_TO}`, OLD('ws'), 'now')}`,
          `${NEW('pw')} === ${tern(`${TO} === ${PREV_TO}`, OLD('pw'), OLD('ws'))}`,
          asked(MA, 'ta'),
          asked(MB, 'tb'),
          // The writer's action budget, which never keeps anyone from leaving or claiming a deadline.
          or(
            `${tern(`${MA} === auth.uid`, NEW('na'), NEW('nb'))} <= ${L.maxActsPerPlayer}`,
            ...p.vocab.budgetFreeActions.map(isMove),
          ),
          // The game ends (toAct '') exactly when this update carries the claim for this seq;
          // concede and claimAbandon always end it.
          tern(
            `${TO} === ''`,
            `${NM}.child('result/claim/seq').val() === ${S}`,
            and(`!${NM}.child('result/claim').exists()`, not(isMove('concede')), not(isMove('claimAbandon'))),
          ),
          // Who may write it.
          tern(
            isMove('claimAbandon'),
            // Anyone's claimAbandon needs the opponent's presence off for abandonMs.
            ABANDON_OK,
            or(
              // the pending player, any action, until turnGraceMs after the end of their game clock: then only that
              // their time is up. Or a stream of moves could keep the other player's claim out.
              and(`${PREV_TO} === auth.uid`, or(isMove('claimTimeout'), not(gameClockOver(p, L.turnGraceMs)))),
              isMove('concede'), // either player, any time
              and(
                // the waiting player, turnGraceMs after the last action (a turn clock may be used up: when it
                // runs out, the players' own clients know), or that long after the end of the game clock
                isMove('claimTimeout'),
                `${PREV_TO} !== ''`,
                `${PREV_TO} !== auth.uid`,
                or(elapsed(OLD('at'), L.turnGraceMs), gameClockOver(p, L.turnGraceMs)),
              ),
            ),
          ),
          // A claimTimeout, whoever writes it, not before the time from which its writer's own client may claim it,
          // which the entry says itself.
          or(`!${act('/due')}.exists()`, `now >= ${act('/due')}.val()`),
        ),
      ),
    ),
    '.validate': "newData.hasChildren(['seq', 'by', 'at', 'toAct', 'h', 'na', 'nb', 'ws', 'pw', 'ta', 'tb'])",
    seq: IS_NUMBER,
    by: IS_STRING,
    at: IS_NUMBER,
    toAct: { '.validate': `newData.isString() && (newData.val() === '' || newData.val() === ${MA} || newData.val() === ${MB})` },
    h: { '.validate': formatCheck(p.re.digest) },
    na: IS_NUMBER,
    nb: IS_NUMBER,
    ws: IS_NUMBER,
    pw: IS_NUMBER,
    ta: IS_NUMBER,
    tb: IS_NUMBER,
    $other: OTHER_FALSE,
  };
}

/**
 * An action's payload: it begins with a type there is, {"t":"<t>"… encodeAction() writes
 * only letters, digits and _ - { } [ ] " : , (CONTRACT §4.8), so anything outside printable
 * ASCII is no canonical action, and a stored one takes one byte a character.
 */
const payload = (types) => new RegExp(`^[{]"t":"(${types.join('|')})"[ -~]*$`);

/** actions/{KEY(n)} = {by, a, at, h, due?}: write-once, only together with head seq n. */
function actionsRules(p) {
  const NM = 'newData.parent().parent()';
  const SEQ = `${NM}.child('head/seq')`;
  return {
    $k: {
      '.write': and(
        AUTH,
        '!data.exists()',
        'newData.exists()',
        PART,
        `${SEQ}.isNumber()`,
        `${SEQ}.val() >= 1`,
        `$k === ${KEY(`${SEQ}.val()`)}`,
        `${NEW('by')} === ${tern(`${MA} === auth.uid`, "'a'", "'b'")}`,
        `${NEW('at')} === now`,
        `${NEW('h')} === ${NM}.child('head/h').val()`,
      ),
      '.validate': "newData.hasChildren(['by', 'a', 'at', 'h'])",
      by: IS_STRING,
      a: { '.validate': `newData.isString() && newData.val().length <= ${p.limits.actionMaxLen} && newData.val().matches(${re(payload(p.vocab.actionTypes))})` },
      at: IS_NUMBER,
      h: { '.validate': formatCheck(p.re.digest) },
      // when a claimTimeout is due, by its writer's own client (headRules)
      due: { '.validate': and('newData.isNumber()', IS_MOVE("newData.parent().child('a').val()", 'claimTimeout')) },
      $other: OTHER_FALSE,
    },
  };
}

/** presence/{uid} = {on, at}: match presence, the owner (a participant), never deleted. */
function matchPresenceRules() {
  return {
    $uid: {
      '.write': and(AUTH, 'auth.uid === $uid', 'newData.exists()', PART),
      // Every write is stamped now: the abandon clock and FINAL read `at`.
      '.validate': "newData.hasChildren(['on', 'at']) && newData.child('at').val() === now",
      on: { '.validate': 'newData.isBoolean()' },
      at: IS_NUMBER,
      $other: OTHER_FALSE,
    },
  };
}

/** result = {claim, ok/{uid}, dispute/{uid}, void, applied, ruling}: each written once, never edited or deleted. */
function resultRules(p, ABANDON_OK) {
  const L = p.limits;
  const V = p.vocab;
  const NM = 'newData.parent().parent()'; // the match after the write, from result/claim and result/void
  const W = "newData.child('w').val()";
  const WHY = "newData.child('why').val()";
  const CS = "newData.child('seq').val()";
  const endedBy = (t) => IS_MOVE(`${NM}.child('actions/' + ${KEY(CS)} + '/a').val()`, t);

  // A log-based claim rides on the move that ends the game.
  const LOG_CLAIM = and(
    or(...V.logWhys.map((w) => `${WHY} === '${w}'`)),
    "newData.child('seq').isNumber()",
    `${CS} >= 1`,
    `${CS} === ${NM}.child('head/seq').val()`,
    `!root.child('matches/' + $m + '/actions/' + ${KEY(CS)}).exists()`,
    `${NM}.child('actions/' + ${KEY(CS)}).exists()`,
    `newData.child('h').val() === ${NM}.child('head/h').val()`,
    `${NM}.child('head/toAct').val() === ''`,
    tern(
      `${WHY} === 'concede'`,
      // the conceder loses
      and(endedBy('concede'), `${W} !== auth.uid`),
      tern(
        `${WHY} === 'abandon'`,
        // the present player wins, and the opponent really is gone
        and(endedBy('claimAbandon'), `${W} === auth.uid`, ABANDON_OK),
        and(
          not(endedBy('concede')),
          not(endedBy('claimAbandon')),
          // afk, time: a timeout ended it, and the idle (pending) player loses. That their game clock is over
          // the rules know themselves; whoever says it of their own needs no proof.
          or(
            `${WHY} === 'game'`,
            and(
              endedBy('claimTimeout'),
              `${W} !== ${M('head/toAct')}.val()`,
              or(`${WHY} === 'afk'`, `${M('head/toAct')}.val() === auth.uid`, gameClockOver(p, L.turnGraceMs)),
            ),
          ),
        ),
      ),
    ),
  );

  // Setup forfeits: the opponent stopped before the game began, and the writer wins.
  const CA = Mx('setup/c/', MA, '/at');
  const CB = Mx('setup/c/', MB, '/at');
  const RA = Mx('setup/r/', MA, '/at');
  const RB = Mx('setup/r/', MB, '/at');
  // Both committed, I revealed, the opponent did not within revealMs of the later commit.
  const NOREVEAL = and(
    `${WHY} === 'noreveal'`,
    `${CA}.isNumber()`,
    `${CB}.isNumber()`,
    `${Mx('setup/r/', 'auth.uid')}.exists()`,
    `!${Mx('setup/r/', OTHER)}.exists()`,
    elapsed(max2(`${CA}.val()`, `${CB}.val()`), L.revealMs),
  );
  // Both revealed, I picked (perhaps in this update), the opponent did not within
  // ancientMs of the later reveal. In a casual match that is a no contest, see the
  // voids. In a ranked one both hands can be worked out by now, so a free way out
  // would be a way to dodge a bad hand: the opponent loses.
  const NOANCIENT = and(
    `${WHY} === 'noancient'`,
    `${RA}.isNumber()`,
    `${RB}.isNumber()`,
    `${NM}.child('setup/anc/' + auth.uid).exists()`,
    `!${Mx('setup/anc/', OTHER)}.exists()`,
    elapsed(max2(`${RA}.val()`, `${RB}.val()`), L.ancientMs),
  );
  const FORFEIT = and(
    `!${M('head')}.exists()`,
    `${W} === auth.uid`,
    "!newData.hasChild('seq')",
    "!newData.hasChild('h')",
    or(NOREVEAL, and(RANKED, NOANCIENT)),
  );

  const FINAL = final(p, (sub) => M(`result/${sub}`), (x) => Mx('result/ok/', x));
  // A ranked dispute brings its record for the admins, and the match's first one also
  // counts against both players and keeps the pair apart until a ruling.
  const nr = NR(5); // from result/dispute/$uid
  const RECORDED = and(
    `${nr}.child('mod/disputes/' + $m + '_' + auth.uid).exists()`,
    or(
      `${M('result/dispute')}.exists()`,
      and(
        [MA, MB].map((x) => `${nr}.child('rk/dz/' + ${x} + '/m').val() === $m`),
        [[MA, MB], [MB, MA]].map(([x, y]) => `${nr}.child('rk/pz/' + ${x} + '/' + ${y}).val() === $m`),
      ),
    ),
  );

  // Voids (no contest), each from the writer's own state.
  const NOSHOW = and(
    `${WHY} === 'noshow'`,
    `${NM}.child('setup/c/' + auth.uid).exists()`,
    `!${Mx('setup/c/', OTHER)}.exists()`,
    `${M('meta/at')}.isNumber()`,
    elapsed(`${M('meta/at')}.val()`, L.noShowMs),
  );
  const STALE = and(`${WHY} === 'stale'`, `${M('meta/at')}.isNumber()`, elapsed(`${M('meta/at')}.val()`, L.staleMatchMs));
  const MAXSEQ = and(`${WHY} === 'maxseq'`, `${M('head/seq')}.isNumber()`, `${M('head/seq')}.val() >= ${L.maxSeq}`);
  // Begun under the rules of another version, which nobody can play on under these.
  const VERSION = and(`${WHY} === 'version'`, not(THIS_VERSION(p)));

  return {
    claim: {
      '.write': and(
        AUTH,
        '!data.exists()',
        'newData.exists()',
        PART,
        THIS_VERSION(p),
        "newData.child('by').val() === auth.uid",
        "newData.child('at').val() === now",
        or(`${W} === ${MA}`, `${W} === ${MB}`),
        "!newData.parent().child('void').exists()",
        "!newData.parent().child('dispute').exists()",
        "newData.child('why').isString()",
        or(LOG_CLAIM, FORFEIT),
      ),
      '.validate': "newData.hasChildren(['w', 'why', 'by', 'at'])",
      w: IS_STRING,
      why: { '.validate': enumCheck(V.claimWhys) },
      by: IS_STRING,
      at: IS_NUMBER,
      seq: IS_NUMBER,
      h: { '.validate': formatCheck(p.re.digest) },
      $other: OTHER_FALSE,
    },
    ok: {
      $uid: {
        // The claimer's opponent agrees.
        '.write': and(
          AUTH,
          'auth.uid === $uid',
          '!data.exists()',
          'newData.exists()',
          PART,
          `${M('result/claim')}.exists()`,
          `${M('result/claim/by')}.val() !== auth.uid`,
        ),
        '.validate': 'newData.val() === now',
      },
    },
    dispute: {
      $uid: {
        // Either player, until a claim is final or an admin has ruled. Never
        // rate-limited: who can't dispute must watch a false claim become final.
        '.write': and(
          AUTH,
          'auth.uid === $uid',
          '!data.exists()',
          'newData.exists()',
          PART,
          "!newData.parent().parent().child('void').exists()",
          `!${M('result/ruling')}.exists()`,
          not(FINAL),
          or(not(RANKED), RECORDED),
        ),
        // It names the version that replayed the match. An app of an older version that the same player has
        // still open somewhere finds a mismatch in every game of this one, and must not end it.
        '.validate': and("newData.hasChildren(['seq', 'why', 'at'])", or(not(THIS_VERSION(p)), "newData.hasChild('v')")),
        seq: {
          '.validate': `newData.isNumber() && newData.val() >= 0 && newData.val() <= ${L.maxSeq} && newData.val() % 1 === 0`,
        },
        why: {
          '.validate': `newData.isString() && newData.val().length <= ${p.disputeWhyMaxLen} && newData.val().matches(${oneOf(V.disputeWhys)})`,
        },
        at: { '.validate': 'newData.val() === now' },
        v: { '.validate': `newData.val() === ${M('meta/v')}.val()` },
        $other: OTHER_FALSE,
      },
    },
    void: {
      '.write': and(
        AUTH,
        '!data.exists()',
        'newData.exists()',
        PART,
        "newData.child('by').val() === auth.uid",
        "newData.child('at').val() === now",
        "!newData.parent().child('claim').exists()",
        "!newData.parent().child('dispute').exists()",
        "newData.child('why').isString()",
        or(NOSHOW, and(not(RANKED), NOANCIENT), STALE, MAXSEQ, VERSION),
      ),
      '.validate': "newData.hasChildren(['why', 'by', 'at'])",
      why: { '.validate': enumCheck(V.voidWhys) },
      by: IS_STRING,
      at: IS_NUMBER,
      $other: OTHER_FALSE,
    },
    applied: appliedRules(p),
    ruling: rulingRules(p),
  };
}

/**
 * applied = {w, da, db, by, at}: this match has changed both ratings. By either
 * player or an admin, once the match is decided. It exists only together with every
 * row it changes, and each of those rows (ranked.mjs) asks for an `applied` that is
 * new in the same update: so there is the whole apply, once, or none of it.
 */
function appliedRules(p) {
  const RES = 'newData.parent()'; // the result after the write: the loser's ok may come along
  const nr = NR(4);
  const W = NEW('w');
  const RULED = and(`${RES}.child('ruling/w').isString()`, `${RES}.child('ruling/w').val() !== ''`);
  const FINAL = final(p, (sub) => `${RES}.child('${sub}')`, (x) => `${RES}.child('ok/' + ${x})`);
  const stake = (f) => `${M(`meta/${f}`)}.val()`;
  /** What x gains or loses: its own stake if it won, the other one's if not, nothing in placement. */
  const change = (x, mine, theirs) => tern(`${stake('pl')} === true`, '0', tern(`${W} === ${x}`, stake(mine), `0 - ${stake(theirs)}`));
  const rating = (x, f) => `${nr}.child('ratings/' + ${x} + '/${f}').val()`;
  const changed = (x, y) =>
    and(
      `${rating(x, 'm')} === $m`,
      `${nr}.child('history/' + ${x} + '/' + $m).exists()`,
      `${nr}.child('rk/pair/' + ${x} + '/' + ${y} + '/m').val() === $m`,
      `${nr}.child('wallet/' + ${x} + '/m').val() === $m`,
      // The board is true: no row for who isn't placed or is banned, else the new rating.
      or(`${rating(x, 'g')} < ${CFG('elo/place')}`, RBAN(x), `${nr}.child('lb/' + ${CFG('season/k')} + '/' + ${x} + '/r').val() === ${rating(x, 'r')}`),
    );
  return {
    '.write': and(
      AUTH,
      '!data.exists()',
      'newData.exists()',
      or(PART, ADMIN),
      RANKED,
      `${NEW('by')} === auth.uid`,
      `${NEW('at')} === now`,
      // An admin's ruling names the winner, else the claim once it is final.
      tern(RULED, `${W} === ${RES}.child('ruling/w').val()`, and(FINAL, `${W} === ${RES}.child('claim/w').val()`)),
      `${NEW('da')} === ${change(MA, 'sa', 'sb')}`,
      `${NEW('db')} === ${change(MB, 'sb', 'sa')}`,
      changed(MA, MB),
      changed(MB, MA),
    ),
    '.validate': "newData.hasChildren(['w', 'da', 'db', 'by', 'at'])",
    w: IS_STRING,
    da: IS_NUMBER,
    db: IS_NUMBER,
    by: IS_STRING,
    at: IS_NUMBER,
    $other: OTHER_FALSE,
  };
}

/**
 * ruling = {w, by, at, note?, log}: an admin decides a ranked no contest, once: a
 * disputed match, or one that had started and is void as maxseq or stale. w is the
 * winner, or '' if the no contest stands. On a match of its own an admin names no
 * winner and rules on no dispute it raised itself: with either it could undo its own loss.
 * It may let the no contest stand on the other player's dispute or on a void, since
 * the owner may be the only admin, and a dispute nobody can close keeps both counts
 * and the pair's marker for good. A dispute of its own waits for another admin.
 */
function rulingRules(p) {
  const W = NEW('w');
  const VOID = `${M('result/void/why')}.val()`;
  return {
    '.write': and(
      AUTH,
      ADMIN,
      '!data.exists()',
      'newData.exists()',
      RANKED,
      or(`${M('result/dispute')}.exists()`, and(`${M('head')}.exists()`, or(`${VOID} === 'maxseq'`, `${VOID} === 'stale'`))),
      `${NEW('by')} === auth.uid`,
      `${NEW('at')} === now`,
      or(`${W} === ''`, `${W} === ${MA}`, `${W} === ${MB}`),
      or(and(`${MA} !== auth.uid`, `${MB} !== auth.uid`), and(`${W} === ''`, `!${Mx('result/dispute/', 'auth.uid')}.exists()`)),
      LOGGED(4, "'ruling'", '$m', 'w'),
    ),
    '.validate': "newData.hasChildren(['w', 'by', 'at', 'log'])",
    w: IS_STRING,
    by: IS_STRING,
    at: IS_NUMBER,
    log: IS_STRING,
    note: STRING(p.maxLen.rulingNote),
    $other: OTHER_FALSE,
  };
}
