#!/usr/bin/env node
// Deletes old matches, with their in-match chat, to keep the database under the free plan's
// 1 GB (PLAN D8; docs/multiplayer/OPERATIONS.md says when and how). Plain Node 24.
//
//   node tools/prune/prune.mjs                 says what it would delete; deletes nothing
//   node tools/prune/prune.mjs --apply         deletes it
//
// Options:
//   --apply              delete (without it, nothing is written)
//   --days <n>           keep matches whose newest stamp is younger than n days (default and least: 14)
//   --max <n>            delete at most n matches, then stop (small steps)
//   --exact              read each match whole before deleting it and count its bytes exactly
//                        (costs as much download as it frees; without it the bytes are estimated)
//   --list               name every match that goes or stays although old, with its reason
//   --project <id>       the emulator's project (default demo-scape-fb, the app's emulator mode)
//   --emulator <host>    the database emulator (default FIREBASE_DATABASE_EMULATOR_HOST or 127.0.0.1:9100)
//
// It never deletes a match that a player's rk/pend names, one with a dispute nobody reviewed,
// a decided ranked result that is not applied, one still running, one that an open report
// about a player names, or one younger than 14 days. A casual match with no result is no
// longer running once it is older than a day (staleMatchMs): it goes like a finished one.
// Its summary counts the old matches it keeps, by reason ("Kept although old: …").
// Ctrl-C stops it after the step under way; run the same command again to go on.
//
// The real project is the owner's alone and needs both an explicit option and the owner's own
// login, so no test and no other tool can reach it by accident:
//   <access token of your own Google login> | node tools/prune/prune.mjs --live --database-url https://… [--apply]
// The token is read from stdin, never from the command line (OPERATIONS.md, "Pruning").
import { pathToFileURL } from 'node:url';
import { parseOptions, run } from './lib/cli.mjs';
import { DAY_MS, HOLDS, HOLD_TEXT, KEEP_DAYS } from './lib/decide.mjs';
import { prune } from './lib/run.mjs';

const USAGE = 'usage: node tools/prune/prune.mjs [--apply] [--days <n>=14] [--max <n>] [--exact] [--list] '
  + '[--project <demo-…>] [--emulator <127.0.0.1:port>]  (OPERATIONS.md, "Pruning")';
const AGAIN = 'Every match is whole or gone; run the same command again to go on.';

/** The options of an emulator run, or an error. */
export const parseArgs = (args, env = {}) => parseOptions(args, env, { exact: false, keepDays: KEEP_DAYS, max: Infinity }, {
  '--exact': (o) => { o.exact = true; },
  '--days': (o, value, whole) => { o.keepDays = whole(KEEP_DAYS); },
  '--max': (o, value, whole) => { o.max = whole(1); },
});

const mb = (bytes) => `${(bytes / 1e6).toFixed(bytes < 1e5 ? 3 : 1)} MB`;
const days = (ms) => `${Math.floor(ms / DAY_MS)} days`;

/** The run's summary in plain words. */
export function describe(s, o) {
  const lines = [];
  const how = o.exact ? 'counted' : 'estimated from their move counts';
  if (o.apply) {
    lines.push(`Deleted ${s.deleted} match${s.deleted === 1 ? '' : 'es'} (${s.chats} with a chat): ${mb(s.freed)} freed (${how}).`);
  } else {
    lines.push(`Would delete ${s.go} match${s.go === 1 ? '' : 'es'} older than ${o.keepDays} days: about ${mb(s.goBytes)}.`);
  }
  lines.push(`Found ${s.listed} matches. Kept: ${s.young} younger than ${o.keepDays} days.`);
  for (const h of HOLDS) {
    const held = s.held[h];
    if (held.n > 0) lines.push(`Kept although old: ${held.n} ${HOLD_TEXT[h]}${held.oldest > 0 ? ` (oldest ${days(held.oldest)})` : ''}.`);
  }
  if (s.orphans.found > 0) {
    lines.push(o.apply
      ? `Chats whose match was gone: ${s.orphans.deleted} deleted, ${mb(s.orphans.freed)}.`
      : `Chats whose match is gone: ${s.orphans.found} would go too.`);
  }
  if (s.stoppedBy === 'max') lines.push('Stopped at --max. Run the same command again to go on.');
  if (s.stoppedBy === 'stopped') lines.push(`Stopped. ${AGAIN}`);
  if (!o.apply && s.go + s.orphans.found > 0) lines.push('Nothing was deleted. Add --apply to delete.');
  return lines.join('\n');
}

const work = (db, o, shouldStop) => prune(db, {
  apply: o.apply,
  keepDays: o.keepDays,
  max: o.max,
  exact: o.exact,
  shouldStop,
  report: (e) => {
    if (e.kind === 'deleted' && e.deleted % 50 === 0) console.log(`… ${e.deleted} deleted`);
    if (!o.list) return;
    if (e.kind === 'held') console.log(`keep ${e.mid}: ${HOLD_TEXT[e.hold]}${e.age === null ? '' : `, ${days(e.age)}`}`);
    if (e.kind === 'would') console.log(`would delete ${e.mid}: ${days(e.age)}, about ${e.bytes} bytes`);
    if (e.kind === 'deleted') console.log(`deleted ${e.mid}: ${e.bytes} bytes`);
    if (e.kind === 'orphan') console.log(`deleted the chat ${e.mid} (its match was gone): ${e.bytes} bytes`);
  },
});

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await run('prune', { usage: USAGE, parse: parseArgs, doing: ['Deleting', 'deleted'], again: AGAIN, work, describe }, process.argv.slice(2));
}
