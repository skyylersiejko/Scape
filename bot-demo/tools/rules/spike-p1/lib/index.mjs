// Phase 1 spike: assembles every P1 stub module into one rules tree and checks
// it with the production size guard (tools/rules/lib/rules.mjs checkLimits).
import { AUTH, and, or } from '../../lib/expr.mjs';
import { activeRules } from '../../lib/lobby.mjs';
import { checkLimits, renderRules } from '../../lib/rules.mjs';
import { adminsRules, configRules, emRules, modsRules, presence2Rules, profilesRules, usernamesRules } from './accounts.mjs';
import { chatRules, dmRules, mchatRules } from './chat.mjs';
import { disputesRules } from './disputes.mjs';
import { finalRoot, matches2Rules } from './matches2.mjs';
import { modRules } from './mod.mjs';
import { TEST, p1Params } from './params.mjs';
import { historyRules, lbRules, mmRules, ratingsRules, rkRules, walletRules } from './ranked.mjs';
import { blocksRules, freqRules, friendsRules, prefsRules, rateRules } from './social.mjs';

/**
 * A delete that changes nothing: no data before, none after. An update is all or
 * nothing, so without this branch one optional delete of a lock that is already
 * gone refuses the whole apply or dispute that carries it (A2).
 */
export const NOOP_DELETE = and(AUTH, '!data.exists()', '!newData.exists()');

/** Every recommended change. */
export const FIXED = Object.freeze({ noopDelete: true, rowChecks: true, shapeChecks: true });

/** Adds the NOOP_DELETE branch to the two locks that applies and disputes clear. */
function withNoopDeletes(tree) {
  for (const lock of [tree.rules.active.$uid, tree.rules.rk.pend.$uid]) lock['.write'] = or(lock['.write'], NOOP_DELETE);
  return tree;
}

/**
 * Every P1 module. `extra` adds spike-only probe nodes, `emKey` swaps the inbox
 * key macro. `noopDelete` (A2), `rowChecks` (A10) and `shapeChecks` (A12) are
 * the rule changes recommended in VERDICT-P1.md; FIXED turns all three on.
 */
export function buildP1({ which = TEST, extra = {}, emKey, noopDelete = false, rowChecks = false, shapeChecks = false } = {}) {
  const tree = p1Tree(which, extra, emKey, rowChecks, shapeChecks);
  return noopDelete ? withNoopDeletes(tree) : tree;
}

function p1Tree(which, extra, emKey, rowChecks, shapeChecks) {
  const p = p1Params(which);
  return {
    rules: {
      '.read': false,
      '.write': false,
      config: configRules(),
      admins: adminsRules(),
      mods: modsRules(),
      usernames: usernamesRules(),
      profiles: profilesRules(),
      em: emRules(emKey),
      presence: presence2Rules(p),
      mm: mmRules(p),
      active: activeRules(p),
      matches: matches2Rules(p),
      rk: rkRules(),
      ratings: ratingsRules(),
      history: historyRules(),
      lb: lbRules(),
      wallet: walletRules(),
      rate: rateRules(),
      friends: friendsRules(),
      freq: freqRules(),
      blocks: blocksRules(),
      prefs: prefsRules({ shapeChecks }),
      chat: chatRules(p, { rowChecks }),
      mchat: mchatRules(p, { rowChecks }),
      dm: dmRules(p, { rowChecks }),
      mod: { ...modRules(p), disputes: disputesRules(p, { shapeChecks }) },
      ...extra,
    },
  };
}

/**
 * renderRules with every character from DEL up written as a JSON \uXXXX escape.
 * The one-line text regex needs the characters themselves in the rule (A13);
 * this keeps the file pure ASCII, with nothing invisible in it.
 */
export const renderAscii = (obj) =>
  renderRules(obj).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

export function p1RulesText(options) {
  const obj = buildP1(options);
  const text = renderAscii(obj);
  checkLimits(text, obj);
  return text;
}

/** A read probe: `probe/final/{mid}` is readable exactly while FINAL v2 holds on root. */
export const finalProbe = (which = TEST) => ({
  probe: { final: { $m: { '.read': finalRoot(p1Params(which)) } } },
});
