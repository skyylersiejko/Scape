// Phase 1 spike: assembles every P1 stub module into one rules tree and checks
// it with the production size guard (tools/rules/lib/rules.mjs checkLimits).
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

/** Every P1 module. `extra` adds spike-only probe nodes, `emKey` swaps the inbox key macro. */
export function buildP1({ which = TEST, extra = {}, emKey } = {}) {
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
      prefs: prefsRules(),
      chat: chatRules(p),
      mchat: mchatRules(p),
      dm: dmRules(p),
      mod: { ...modRules(p), disputes: disputesRules(p) },
      ...extra,
    },
  };
}

export function p1RulesText(options) {
  const obj = buildP1(options);
  const text = renderRules(obj);
  checkLimits(text, obj);
  return text;
}

/** A read probe: `probe/final/{mid}` is readable exactly while FINAL v2 holds on root. */
export const finalProbe = (which = TEST) => ({
  probe: { final: { $m: { '.read': finalRoot(p1Params(which)) } } },
});
