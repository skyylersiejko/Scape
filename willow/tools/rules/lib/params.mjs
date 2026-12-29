// Everything the rules hard-code, taken from the two contracts:
// src/net/contract.ts (docs/multiplayer/CONTRACT.md) and
// src/net/social-contract.ts (docs/multiplayer/SOCIAL.md). Neither has runtime
// imports, so plain Node 24 loads them through type stripping. Nothing is copied
// by hand, and a contract change shows up as a stale database.rules.json
// (`npm run rules:check`).
//
// Modules get all of it as `p`. What only a macro needs is imported by expr.mjs.
// Values the owner can change without a release are in /config, never here: CFG().
import * as C from '../../../src/net/contract.ts';
import * as S from '../../../src/net/social-contract.ts';

/** The claim reasons decided by the action log; the others are decided by the setup. */
const LOG_WHYS = ['game', 'concede', 'afk', 'time', 'abandon'];
const SETUP_WHYS = ['noreveal', 'noancient'];

/**
 * Word lists with rules for single words: [name, the contract's list, the words
 * that have their rule, where]. A list that is only used whole (RATE_KINDS,
 * EMOTES, REPORT_WHYS, …) needs no line here: a new word changes the file.
 */
const RULED_WORDS = [
  ['CLAIM_WHYS', C.CLAIM_WHYS, [...LOG_WHYS, ...SETUP_WHYS], 'lib/matches.mjs'],
  ['FORFEIT_WHYS', C.FORFEIT_WHYS, ['abandon', ...SETUP_WHYS], 'lib/matches.mjs'],
  ['VOID_WHYS', C.VOID_WHYS, ['noshow', 'noancient', 'stale', 'maxseq', 'version'], 'lib/matches.mjs'],
  ['MATCH_MODES', C.MATCH_MODES, ['casual', 'ranked'], 'lib/matches.mjs'],
  ['HISTORY_WHYS', C.HISTORY_WHYS, [...LOG_WHYS, ...SETUP_WHYS, 'ruled'], 'lib/ranked.mjs'],
  ['CONFIG_FLAGS', C.CONFIG_FLAGS, ['ranked', 'chat', 'dm', 'chatRead', 'challenge'], 'lib/config.mjs'],
  ['CHAT_READ_MODES', C.CHAT_READ_MODES, ['all', 'accounts', 'none'], 'lib/chat.mjs'],
  ['CUP_ACHIEVEMENTS', C.CUP_ACHIEVEMENTS, [...Object.keys(C.CUP_BADGES), 'champion'], 'lib/achievements.mjs'],
  ['MATCH_ACHIEVEMENTS', C.MATCH_ACHIEVEMENTS, ['first', 'giant', 'imagine', ...C.ANCIENT_IDS], 'lib/achievements.mjs'],
  ['REPORT_KINDS', S.REPORT_KINDS, ['lobby', 'dm', 'mchat', 'name', 'player'], 'lib/mod.mjs'],
  ['MOD_ACTS', S.MOD_ACTS, ['mute', 'unmute', 'del', 'ruling', 'review', 'dz', 'rban', 'flag', 'news', 'prem'], 'lib/mod.mjs'],
  ['PAST_RESULTS', C.PAST_RESULTS, ['won', 'lost', 'none'], 'lib/past.mjs'],
];

/** A word the contract adds or drops needs its rule first, so the build fails instead of guessing. */
export function checkWords(lists = RULED_WORDS) {
  for (const [name, now, ruled, where] of lists) {
    const changed = [...now.filter((w) => !ruled.includes(w)), ...ruled.filter((w) => !now.includes(w))];
    if (changed.length) {
      throw new Error(`rules: ${name} changed in the contract (${changed.join(', ')}): update ${where}, then RULED_WORDS in lib/params.mjs`);
    }
  }
}

function checkNumbers(limits, rings) {
  for (const k of Object.keys(C.LIMITS)) {
    const v = limits[k];
    if (!Number.isSafeInteger(v) || v <= 0) throw new Error(`rules: limits.${k} must be a positive integer, got ${v}`);
  }
  if (limits.maxSeq > C.ACTION_KEY_MAX_SEQ) {
    throw new Error(`rules: maxSeq ${limits.maxSeq} does not fit a 6-digit action key`);
  }
  for (const k of Object.keys(S.RINGS)) {
    const v = rings[k];
    if (!Number.isSafeInteger(v) || v <= 0 || !S.SLOT_RE.test(`k${v - 1}`)) {
      throw new Error(`rules: rings.${k} must be a positive integer whose slot keys match ${S.SLOT_RE}, got ${v}`);
    }
  }
}

/** The card backs (SKIN_RE) that have `code` in one of `places`, which stand side by side (SKIN_PLACES). */
function skinsWith(code, places) {
  const any = (n) => (n > 2 ? `.{${n}}` : '.'.repeat(n));
  const last = Object.values(C.SKIN_PLACES).flat().length - 1;
  const ways = places.map((_, i) => any(i) + code + any(places.length - 1 - i));
  return new RegExp(`^${any(places[0])}${ways.length > 1 ? `(${ways.join('|')})` : ways[0]}${any(last - places.at(-1))}$`);
}

/**
 * The parameters of one rules build. Both default to production; tests pass
 * TEST_LIMITS, so that deadlines are seconds long, and TEST_RINGS, so that a
 * chat ring wraps after a few messages.
 */
export function rulesParams(limits = C.LIMITS, rings = S.RINGS) {
  checkNumbers(limits, rings);
  checkWords();
  for (const t of ['concede', 'claimTimeout', 'claimAbandon']) {
    if (!C.ACTION_TYPES.includes(t)) throw new Error(`rules: action type ${t} is missing from ACTION_TYPES`);
  }

  return Object.freeze({
    version: C.PROTOCOL_VERSION,
    limits: Object.freeze({ ...limits }),
    /** Slots per chat ring: lobby, dm, mchat. */
    rings: Object.freeze({ ...rings }),
    /** Formats, for re(…) and formatCheck(…). UID, MID and TEXT are macros of expr.mjs. */
    re: Object.freeze({
      mid: C.MATCH_ID_RE,
      hex64: C.HEX64_RE,
      digest: C.DIGEST_RE,
      guestName: C.GUEST_NAME_RE,
      username: C.USERNAME_RE,
      usernameKey: C.USERNAME_KEY_RE,
      picture: C.PICTURE_RE,
      skin: C.SKIN_RE,
      eloRow: C.ELO_ROW_RE,
      cupKey: C.CUP_KEY_RE,
      disputeKey: C.DISPUTE_RECORD_KEY_RE,
      slot: S.SLOT_RE,
      emote: S.EMOTE_RE,
      lineageSlot: C.LINEAGE_SLOT_RE,
      lineageCode: C.LINEAGE_CODE_RE,
    }),
    /** Word lists, for enumCheck(…) and oneOf(…). */
    vocab: Object.freeze({
      ancients: [...C.ANCIENT_IDS],
      actionTypes: [...C.ACTION_TYPES],
      budgetFreeActions: [...C.BUDGET_FREE_ACTIONS],
      matchModes: [...C.MATCH_MODES],
      presenceStatuses: [...C.PRESENCE_STATUSES],
      claimWhys: [...C.CLAIM_WHYS],
      logWhys: LOG_WHYS,
      finalAtOnceWhys: [...C.FINAL_AT_ONCE_WHYS],
      voidWhys: [...C.VOID_WHYS],
      disputeWhys: [...C.DISPUTE_WHYS],
      disputeReviews: [...C.DISPUTE_REVIEWS],
      configFlags: [...C.CONFIG_FLAGS],
      chatReadModes: [...C.CHAT_READ_MODES],
      newsSlots: [...C.NEWS_SLOTS],
      newsPlaces: [...C.NEWS_PLACES],
      rateKinds: [...S.RATE_KINDS],
      reportKinds: [...S.REPORT_KINDS],
      reportWhys: [...S.REPORT_WHYS],
      reportResults: [...S.REPORT_RESULTS],
      modActs: [...S.MOD_ACTS],
      pastResults: [...C.PAST_RESULTS],
    }),
    /** What proves which achievement (achievements.mjs). */
    achievements: Object.freeze({
      rated: C.RATED_ACHIEVEMENTS,
      nights: C.NIGHTS_NEEDED,
      badges: C.CUP_BADGES,
      crown: C.CUP_CROWN_MIN,
      giant: C.GIANT_GAIN,
      reported: [...C.REPORTED_ACHIEVEMENTS],
    }),
    /** The parts of a card back that are not free: which codes use one, and what opens it; and what the shop sells (skins.mjs). */
    skins: Object.freeze({
      locks: C.SKIN_LOCKS.map((lock) => ({
        uses: skinsWith(lock.code, C.SKIN_PLACES[lock.part]),
        needs: 'item' in lock ? [`shop/' + $uid + '/${lock.item}`] : lock.rows.map((row) => `ach/' + $uid + '/${row}`),
      })),
      items: [...C.SHOP_ITEMS],
    }),
    /** The Saturday Cup: from which win in a row on a win brings more (cup.mjs). */
    cup: Object.freeze({ run: C.CUP_RUN }),
    /** The friend's no to a challenge (challenge.mjs). */
    challengeNo: C.CHALLENGE_NO,
    /** Slots of each player's last games (past.mjs). */
    past: Object.freeze({ ring: C.PAST_RING }),
    /** Willow's lineage of each player: the bounds of a lesson, and the shortest time between two writes (lineage.mjs). */
    lineage: Object.freeze({
      keyMax: C.LINEAGE_KEY_MAX,
      moveMax: C.LINEAGE_MOVE_MAX,
      nMax: C.LINEAGE_N_MAX,
      gainMax: C.LINEAGE_GAIN_MAX,
      usesMax: C.LINEAGE_USES_MAX,
      gapMs: C.LINEAGE_GAP_MS,
    }),
    /** No username key begins with this: it would look like a guest's name. */
    guestPrefix: C.USERNAME_GUEST_PREFIX,
    /** The fields a report of each kind, and a log entry of each act, carries beside the common ones. */
    reportFields: S.REPORT_FIELDS,
    modActFields: S.MOD_ACT_FIELDS,
    /** Most rows one list read may ask for, for queryFirst(…) and queryLast(…). */
    lobbyQueryMax: C.LOBBY_QUERY_MAX,
    queueQueryMax: C.QUEUE_QUERY_MAX,
    caps: Object.freeze({
      rankedQueue: C.RANKED_QUEUE_QUERY_MAX,
      challenges: C.CHALLENGES_QUERY_MAX,
      lb: C.LB_QUERY_MAX,
      history: C.HISTORY_QUERY_MAX,
      disputes: C.DISPUTES_QUERY_MAX,
      cup: C.CUP_QUERY_MAX,
      lobbyWindow: S.LOBBY_WINDOW_MAX,
      dmWindow: S.DM_WINDOW_MAX,
      dmList: S.DM_LIST_QUERY_MAX,
      freq: S.FREQ_QUERY_MAX,
      reports: S.REPORTS_QUERY_MAX,
      modlog: S.MODLOG_QUERY_MAX,
    }),
    /** Longest strings, for STRING(…), in UTF-16 units. */
    disputeWhyMaxLen: C.DISPUTE_WHY_MAX_LEN,
    maxLen: Object.freeze({
      text: S.TEXT_HARD_MAX,
      note: S.NOTE_MAX_LEN,
      rateTarget: S.RATE_TARGET_MAX_LEN,
      rulingNote: C.RULING_NOTE_MAX_LEN,
      disputeDetail: C.DISPUTE_DETAIL_MAX_LEN,
      disputeUa: C.DISPUTE_UA_MAX_LEN,
      disputeBuild: C.DISPUTE_BUILD_MAX_LEN,
      newsTitle: C.NEWS_TITLE_MAX,
      newsText: C.NEWS_TEXT_MAX,
    }),
  });
}

export const PRODUCTION_LIMITS = C.LIMITS;
export const TEST_LIMITS = C.TEST_LIMITS;
export const PRODUCTION_RINGS = S.RINGS;
export const TEST_RINGS = S.TEST_RINGS;
/** Every top-level name of the database, in the order of the file. */
export const TOP_LEVEL_NAMES = C.TOP_LEVEL_NAMES;
