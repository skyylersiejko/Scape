// The prune's loop: list the matches, read the little each decision needs, delete in small
// steps. Every step deletes one match and its chat in one update, so a run that stops (Ctrl-C,
// --max, an error) leaves every match whole or gone, and the next run simply goes on: what is
// gone is not listed any more. Nothing outside matches/{mid} and mchat/{mid} is written;
// history, ratings, the board, wallets, achievements, dispute records, reports and the moderation log stay.
// Besides the matches it reads rk/pend and mod/reports once a run: what they name stays.
import { LIMITS, isMatchId } from '../../../src/net/contract.ts';
import { DAY_MS, HOLDS, KEEP_DAYS, estimateBytes, jsonBytes, lastActivity, reportedMatches, verdict } from './decide.mjs';

/** Matches read at a time. */
const PAGE = 25;
/** Reads in flight at once. */
const PARALLEL = 4;

/**
 * @typedef {object} PruneOptions
 * @property {boolean} [apply] Delete. Without it nothing is written: the run only counts.
 * @property {number} [keepDays] At least KEEP_DAYS (14).
 * @property {number} [max] Delete at most this many matches, then stop.
 * @property {boolean} [exact] Read each match whole before deleting it, to count its bytes exactly.
 * @property {number} [now] The time to judge ages by (ms); default Date.now().
 * @property {{ disputeWindowMs: number, staleMatchMs: number }} [limits] Default the production LIMITS.
 * @property {() => boolean} [shouldStop] Asked before every deletion: true stops the run there.
 * @property {(event: PruneEvent) => void} [report] Hears each deletion and each old match that stays.
 */

/**
 * @typedef {object} PruneEvent One match decided.
 * @property {'held' | 'would' | 'deleted' | 'orphan'} kind held: old but kept; would: goes with --apply;
 *   deleted: gone with its chat; orphan: a chat whose match was gone, deleted.
 * @property {string} mid
 * @property {string} [hold] Why it stays (HOLDS), for held.
 * @property {number | null} [age] Ms since its newest stamp.
 * @property {number} [bytes] Freed, or that would be.
 * @property {number} [deleted] Matches deleted so far in this run.
 */

/**
 * @typedef {object} PruneSummary
 * @property {number} listed matches found
 * @property {number} go matches that may be deleted (in a dry run: would be)
 * @property {number} goBytes about how many bytes those are
 * @property {number} deleted matches deleted
 * @property {number} chats in-match chats deleted with them
 * @property {number} freed bytes freed by those deletions (estimated, or counted with exact)
 * @property {number} young matches kept because they are younger than the keep period
 * @property {Record<string, { n: number, oldest: number }>} held old matches kept, by reason, with the oldest age (ms)
 * @property {{ found: number, deleted: number, freed: number }} orphans chats whose match is gone
 * @property {'max' | 'stopped' | null} stoppedBy
 */

/**
 * @param {import('./db.mjs').Database} db
 * @param {PruneOptions} [options]
 * @returns {Promise<PruneSummary>}
 */
export async function prune(db, options = {}) {
  const keepDays = options.keepDays ?? KEEP_DAYS;
  if (!(Number.isInteger(keepDays) && keepDays >= KEEP_DAYS)) throw new Error(`keepDays must be a whole number of at least ${KEEP_DAYS}`);
  const max = options.max ?? Infinity;
  const now = options.now ?? Date.now();
  const keepMs = keepDays * DAY_MS;
  const cutoff = now - keepMs;
  const limits = options.limits ?? LIMITS;
  const report = options.report ?? (() => {});
  const shouldStop = options.shouldStop ?? (() => false);

  /** @type {PruneSummary} */
  const s = {
    listed: 0, go: 0, goBytes: 0, deleted: 0, chats: 0, freed: 0, young: 0,
    held: Object.fromEntries(HOLDS.map((h) => [h, { n: 0, oldest: 0 }])),
    orphans: { found: 0, deleted: 0, freed: 0 },
    stoppedBy: null,
  };

  const listed = Object.keys((await db.get('matches', { shallow: true })) ?? {}).sort();
  s.listed = listed.length;
  const pend = new Set(Object.values((await db.get('rk/pend')) ?? {}).filter((v) => typeof v === 'string'));
  // Every report, open or closed, in one read: no index tells the open ones apart.
  const reported = reportedMatches(await db.get('mod/reports'));

  pages: for (let i = 0; i < listed.length; i += PAGE) {
    const facts = await inParallel(listed.slice(i, i + PAGE), (mid) => readFacts(db, mid, cutoff));
    for (const f of facts) {
      const v = verdict(f, { pend, reported, now, keepMs, limits });
      if (!v.old && v.hold !== 'broken') {
        s.young += 1;
        continue;
      }
      if (!v.go) {
        const held = s.held[v.hold];
        held.n += 1;
        held.oldest = Math.max(held.oldest, v.last > 0 ? now - v.last : 0);
        report({ kind: 'held', mid: f.mid, hold: v.hold, age: v.last > 0 ? now - v.last : null });
        continue;
      }
      const estimate = estimateBytes(f);
      s.go += 1;
      s.goBytes += estimate;
      if (!options.apply) {
        report({ kind: 'would', mid: f.mid, bytes: estimate, age: now - v.last });
        continue;
      }
      if (s.deleted >= max) {
        s.stoppedBy = 'max';
        break pages;
      }
      if (shouldStop()) {
        s.stoppedBy = 'stopped';
        break pages;
      }
      const bytes = options.exact ? await wholeBytes(db, f.mid) : estimate;
      await db.remove([`matches/${f.mid}`, `mchat/${f.mid}`]);
      s.deleted += 1;
      if (f.chat) s.chats += 1;
      s.freed += bytes;
      report({ kind: 'deleted', mid: f.mid, bytes, deleted: s.deleted });
    }
  }
  if (s.stoppedBy) return s;

  // Chats whose match is gone (deleted by hand in the console, say). A chat can't be written
  // without its match, so once the match is gone its chat is only weight. Each is checked again
  // right before it goes, against a match that was paired after the list above was read.
  const known = new Set(listed);
  const chats = Object.keys((await db.get('mchat', { shallow: true })) ?? {}).filter((mid) => isMatchId(mid) && !known.has(mid)).sort();
  for (const mid of chats) {
    const [meta, head] = await Promise.all([db.get(`matches/${mid}/meta`), db.get(`mchat/${mid}/h`)]);
    if (meta !== null) continue;
    const last = lastActivity({ mid, meta: null, chat: head });
    if (last > 0 && now - last < keepMs) continue;
    s.orphans.found += 1;
    if (!options.apply) continue;
    if (s.deleted + s.orphans.deleted >= max) {
      s.stoppedBy = 'max';
      break;
    }
    if (shouldStop()) {
      s.stoppedBy = 'stopped';
      break;
    }
    const bytes = jsonBytes(await db.get(`mchat/${mid}`));
    await db.remove([`mchat/${mid}`]);
    s.orphans.deleted += 1;
    s.orphans.freed += bytes;
    report({ kind: 'orphan', mid, bytes });
  }
  return s;
}

/**
 * What the decision needs of one match. A match created after the cutoff is young whatever
 * else it holds, so its meta is all that is read. The rest is small: the result, the head
 * (the move count, not the moves), the chat's head and the reviews of its disputes.
 * @returns {Promise<import('./decide.mjs').MatchFacts>}
 */
export async function readFacts(db, mid, cutoff) {
  if (!isMatchId(mid)) return { mid, meta: null };
  const meta = await db.get(`matches/${mid}/meta`);
  if (meta && typeof meta.at === 'number' && meta.at >= cutoff) return { mid, meta };
  const [result, head, chat] = await Promise.all([
    db.get(`matches/${mid}/result`),
    db.get(`matches/${mid}/head`),
    db.get(`mchat/${mid}/h`),
  ]);
  const disputers = Object.keys(result?.dispute ?? {}).filter((uid) => /^[A-Za-z0-9]{1,128}$/.test(uid));
  const reviews = Object.fromEntries(await Promise.all(
    disputers.map(async (uid) => [uid, await db.get(`mod/disputes/${mid}_${uid}/rv`)]),
  ));
  return { mid, meta, result, head, chat, reviews };
}

/** The bytes of the whole match and its chat, read once (costs that much download). */
async function wholeBytes(db, mid) {
  const [match, chat] = await Promise.all([db.get(`matches/${mid}`), db.get(`mchat/${mid}`)]);
  return jsonBytes(match) + jsonBytes(chat);
}

async function inParallel(items, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, items.length) }, worker));
  return out;
}
