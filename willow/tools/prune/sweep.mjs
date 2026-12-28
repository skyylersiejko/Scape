#!/usr/bin/env node
// Sets lobby presence rows offline that have said "online" for more than 12 hours: rows whose
// player left without the handler that marks a player offline, as a script can on purpose, and
// that would otherwise stay in every player's list of who is online for good. Run it with the
// prune (docs/multiplayer/OPERATIONS.md, "Pruning old matches"). Plain Node 24.
//
//   node tools/prune/sweep.mjs              says how many rows it would set offline; writes nothing
//   node tools/prune/sweep.mjs --apply      sets them offline
//
// Options:
//   --apply              write (without it, nothing is written)
//   --list               name every row it sets offline, or would, with its age
//   --hours <n>          rows that nobody has written for so many hours (default 12; 0: every one)
//   --project <id>       the emulator's project (default demo-scape-fb, the app's emulator mode)
//   --emulator <host>    the database emulator (default FIREBASE_DATABASE_EMULATOR_HOST or 127.0.0.1:9100)
//
// It writes `on: false` and the server's time as `at`, nothing else: the name and the status stay.
// A player who is really online turns its own row back on about 2 s later. Ctrl-C stops it after the
// update under way; run the same command again to go on.
//
// The real project is the owner's alone, as for the prune:
//   <access token of your own Google login> | node tools/prune/sweep.mjs --live --database-url https://… [--apply]
// The token is read from stdin, never from the command line (OPERATIONS.md, "Pruning old matches").
import { pathToFileURL } from 'node:url';
import { parseOptions, run } from './lib/cli.mjs';
import { HOUR_MS, SWEEP_HOURS, sweep } from './lib/sweep.mjs';

const USAGE = 'usage: node tools/prune/sweep.mjs [--apply] [--list] [--hours <n>] [--project <demo-…>] [--emulator <127.0.0.1:port>]  '
  + '(OPERATIONS.md, "Pruning old matches")';
const AGAIN = 'Run the same command again to go on.';

/** The options of an emulator run, or an error. */
export const parseArgs = (args, env = {}) => parseOptions(args, env, { hours: SWEEP_HOURS }, {
  '--hours': (o, _value, whole) => { o.hours = whole(0); },
});

const hours = (ms) => `${Math.floor(ms / HOUR_MS)} hours`;
const rows = (n) => `${n} row${n === 1 ? '' : 's'}`;
const says = (n) => (n === 1 ? 'says' : 'say');

/** The run's summary in plain words. */
export function describe(s, o) {
  const lines = [];
  const old = s.stale > 0 && s.oldest > 0 ? ` (the oldest ${hours(s.oldest)})` : '';
  const age = o.hours > 0 ? ` for ${o.hours} ${o.hours === 1 ? 'hour' : 'hours'} or more` : '';
  if (o.apply) lines.push(`Set ${s.swept} of ${rows(s.stale)} offline that said online${age}${old}.`);
  else lines.push(`Would set ${rows(s.stale)} offline that ${says(s.stale)} online${age}${old}.`);
  lines.push(`Found ${rows(s.online)} that ${says(s.online)} online.`);
  if (s.stoppedBy === 'stopped') lines.push(`Stopped. ${AGAIN}`);
  if (!o.apply && s.stale > 0) lines.push('Nothing was written. Add --apply to set them offline.');
  return lines.join('\n');
}

const work = (db, o, shouldStop) => sweep(db, {
  apply: o.apply,
  hours: o.hours,
  shouldStop,
  report: (e) => {
    if (o.list) console.log(`${e.kind === 'swept' ? 'set offline' : 'would set offline'} ${e.uid}: ${e.age === null ? 'no time' : hours(e.age)}`);
  },
});

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await run('sweep', { usage: USAGE, parse: parseArgs, doing: ['Writing', 'written'], again: AGAIN, work, describe }, process.argv.slice(2));
}
