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
import { emulatorDatabase } from './lib/db.mjs';
import { liveOptions } from './lib/live.mjs';
import { HOUR_MS, SWEEP_HOURS, sweep } from './lib/sweep.mjs';

export const USAGE = 'usage: node tools/prune/sweep.mjs [--apply] [--list] [--project <demo-…>] [--emulator <127.0.0.1:port>]  '
  + '(OPERATIONS.md, "Pruning old matches")';
const DEFAULT_PROJECT = 'demo-scape-fb';
const DEFAULT_EMULATOR = '127.0.0.1:9100';

/**
 * The options of an emulator run, or an error. --live is taken apart by main() alone.
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} env
 */
export function parseArgs(args, env = {}) {
  const o = { apply: false, list: false, project: DEFAULT_PROJECT, emulator: env.FIREBASE_DATABASE_EMULATOR_HOST || DEFAULT_EMULATOR };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    const value = () => {
      const v = args[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`${arg} needs a value`);
      return v;
    };
    switch (arg) {
      case '--apply': o.apply = true; break;
      case '--list': o.list = true; break;
      case '--project': o.project = value(); break;
      case '--emulator': o.emulator = value(); break;
      default: throw new Error(`unknown option ${arg}`);
    }
  }
  return o;
}

const hours = (ms) => `${Math.floor(ms / HOUR_MS)} hours`;
const rows = (n) => `${n} row${n === 1 ? '' : 's'}`;
const says = (n) => (n === 1 ? 'says' : 'say');

/** The run's summary in plain words. */
export function describe(s, o) {
  const lines = [];
  const old = s.stale > 0 && s.oldest > 0 ? ` (the oldest ${hours(s.oldest)})` : '';
  if (o.apply) lines.push(`Set ${s.swept} of ${rows(s.stale)} offline that said online for ${SWEEP_HOURS} hours or more${old}.`);
  else lines.push(`Would set ${rows(s.stale)} offline that ${says(s.stale)} online for ${SWEEP_HOURS} hours or more${old}.`);
  lines.push(`Found ${rows(s.online)} that ${says(s.online)} online.`);
  if (s.stoppedBy === 'stopped') lines.push('Stopped. Run the same command again to go on.');
  if (!o.apply && s.stale > 0) lines.push('Nothing was written. Add --apply to set them offline.');
  return lines.join('\n');
}

export async function main(args, env = process.env) {
  let o;
  let db;
  try {
    if (args.includes('--live')) ({ o, db } = liveOptions(args, (rest) => parseArgs(rest)));
    else {
      o = parseArgs(args, env);
      db = emulatorDatabase({ host: o.emulator, project: o.project });
    }
  } catch (error) {
    console.error(`sweep: ${error.message}\n${USAGE}`);
    return 2;
  }
  let stop = false;
  const onSignal = () => {
    if (stop) process.exit(130);
    stop = true;
    console.log('Stopping after this update… (Ctrl-C again to quit at once)');
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  console.log(`Scape sweep: ${db.label}${db.live ? ' (THE REAL DATABASE)' : ''}. ${o.apply ? 'Writing.' : 'Dry run: nothing is written.'}`);
  if (db.live && o.apply) {
    console.log('Writing in 10 s. Ctrl-C to stop.');
    for (let i = 0; i < 100 && !stop; i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
    if (stop) return 130;
  }
  try {
    const summary = await sweep(db, {
      apply: o.apply,
      shouldStop: () => stop,
      report: (e) => {
        if (!o.list) return;
        const age = e.age === null ? 'no time' : hours(e.age);
        console.log(`${e.kind === 'swept' ? 'set offline' : 'would set offline'} ${e.uid}: ${age}`);
      },
    });
    console.log(describe(summary, o));
    return summary.stoppedBy === 'stopped' ? 130 : 0;
  } catch (error) {
    console.error(`sweep: ${error.message}\nRun the same command again to go on.`);
    return 1;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
