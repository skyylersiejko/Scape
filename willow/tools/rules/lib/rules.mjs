// Assembles the Realtime Database rules from the path modules, one for every
// top-level name of the contract, and checks the sizes. Every build also runs the
// checks of checks.mjs, which look for known mistakes. HARMLESS, the list of their
// hits that are no holes, is at the top of that file: whoever changes a rule that
// it names changes the list too.
import { emRules, profilesRules, usernamesRules } from './accounts.mjs';
import { achievementRules } from './achievements.mjs';
import { challengeRules } from './challenge.mjs';
import { chatRules, dmListRules, dmRules, mchatRules } from './chat.mjs';
import { checkRules } from './checks.mjs';
import { adminsRules, configRules, modsRules } from './config.mjs';
import { cupRules } from './cup.mjs';
import { disputesRules } from './disputes.mjs';
import { NOOP_DELETE, and, or } from './expr.mjs';
import { activeRules, presenceRules, queueRules } from './lobby.mjs';
import { matchesRules } from './matches.mjs';
import { modRules } from './mod.mjs';
import { PRODUCTION_LIMITS, PRODUCTION_RINGS, TOP_LEVEL_NAMES, rulesParams } from './params.mjs';
import { lineageRules } from './lineage.mjs';
import { pastRules } from './past.mjs';
import { premiumRules } from './premium.mjs';
import { historyRules, lbRules, rankedQueueRules, ratingsRules, rkRules, walletRules } from './ranked.mjs';
import { shopRules } from './skins.mjs';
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
  chal: challengeRules,
  usernames: usernamesRules,
  profiles: profilesRules,
  em: emRules,
  ratings: ratingsRules,
  history: historyRules,
  lb: lbRules,
  wallet: walletRules,
  rk: rkRules,
  ach: achievementRules,
  shop: shopRules,
  cup: cupRules,
  past: pastRules,
  lineage: lineageRules,
  rate: rateRules,
  chat: chatRules,
  mchat: mchatRules,
  dm: dmRules,
  dml: dmListRules,
  friends: friendsRules,
  freq: freqRules,
  blocks: blocksRules,
  prefs: prefsRules,
  mod: (p) => ({ ...modRules(p), disputes: disputesRules(p) }),
  admins: adminsRules,
  mods: modsRules,
  premium: premiumRules,
  config: configRules,
};

/** active/{uid}, plus the delete of a lock that is already gone (CONTRACT.md §4.3). */
function lockRules(p) {
  const { $uid } = activeRules(p);
  return { $uid: { ...$uid, '.write': or($uid['.write'], NOOP_DELETE) } };
}

/**
 * Any node can carry a priority beside its value: a string of any length that
 * val(), hasChildren() and $other don't show, and that everybody who reads the node
 * downloads. The game has none, so no node that a client may write takes one. The
 * root has none either, because nobody writes there. The condition compares with it
 * because checks.mjs takes "getPriority() === null" for something that is never true.
 */
const NO_PRIORITY = 'newData.getPriority() === root.getPriority()';

/** The tree with NO_PRIORITY in the .validate of every node that some .write covers. */
function withoutPriorities(node, covered = false) {
  const writable = covered || (node['.write'] !== undefined && node['.write'] !== false);
  const isNode = (k, v) => !k.startsWith('.') && v && typeof v === 'object';
  const out = Object.fromEntries(Object.entries(node).map(([k, v]) => [k, isNode(k, v) ? withoutPriorities(v, writable) : v]));
  if (writable && node['.validate'] !== false) out['.validate'] = and(NO_PRIORITY, node['.validate']);
  return out;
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
    rules[name] = withoutPriorities(MODULES[name](p));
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
