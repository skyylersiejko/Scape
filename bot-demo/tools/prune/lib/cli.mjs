// The command line of the prune and of the sweep: the options both have, the way to the database,
// what is said before it begins, how to stop it, and how it ends. Both can write in the real
// database, so one stops them in the same way and both wait before they begin.
import { emulatorDatabase } from './db.mjs';
import { liveOptions } from './live.mjs';

/** The app's emulator mode. */
const EMULATOR = Object.freeze({ project: 'demo-scape-fb', host: '127.0.0.1:9100' });

/**
 * An option: puts what it says into the options. `value` takes the argument after it; `whole`
 * takes it as a whole number of at least `least`.
 * @typedef {(o: object, value: () => string, whole: (least: number) => number) => void} Option
 */

/** @type {Record<string, Option>} */
const SHARED = {
  '--apply': (o) => { o.apply = true; },
  '--list': (o) => { o.list = true; },
  '--project': (o, value) => { o.project = value(); },
  '--emulator': (o, value) => { o.emulator = value(); },
};

/**
 * The options of an emulator run, or an error. --live is not known here: run() takes it before,
 * and refuses to mix it with the emulator's options.
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} env
 * @param {Record<string, unknown>} [defaults] of the command's own options
 * @param {Record<string, Option>} [own] the command's own options
 */
export function parseOptions(args, env, defaults = {}, own = {}) {
  const o = { apply: false, list: false, project: EMULATOR.project, emulator: env.FIREBASE_DATABASE_EMULATOR_HOST || EMULATOR.host, ...defaults };
  const options = new Map(Object.entries({ ...SHARED, ...own }));
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    const value = () => {
      const v = args[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`${arg} needs a value`);
      return v;
    };
    const whole = (least) => {
      const v = value();
      if (!/^[0-9]+$/.test(v) || Number(v) < least) throw new Error(`${arg} needs a whole number of at least ${least}, not ${v}`);
      return Number(v);
    };
    const take = options.get(arg);
    if (!take) throw new Error(`unknown option ${arg}`);
    take(o, value, whole);
  }
  return o;
}

/**
 * @typedef {object} Command
 * @property {string} usage
 * @property {(args: string[], env?: NodeJS.ProcessEnv) => any} parse
 * @property {[string, string]} doing What it does with --apply, and what doesn't happen without: ['Deleting', 'deleted'].
 * @property {string} again How to go on after it has stopped in the middle.
 * @property {(db: import('./db.mjs').Database, o: any, shouldStop: () => boolean) => Promise<{ stoppedBy: string | null }>} work
 * @property {(summary: any, o: any) => string} describe
 */

/**
 * Runs a command. Ctrl-C stops it after the step under way, a second one at once.
 * @param {string} name
 * @param {Command} command
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<number>} the exit code: 0 done, 1 an error, 2 not begun (its options), 130 stopped
 */
export async function run(name, { usage, parse, doing, again, work, describe }, args, env = process.env) {
  let o;
  let db;
  try {
    if (args.includes('--live')) ({ o, db } = liveOptions(args, (rest) => parse(rest)));
    else {
      o = parse(args, env);
      db = emulatorDatabase({ host: o.emulator, project: o.project });
    }
  } catch (error) {
    console.error(`${name}: ${error.message}\n${usage}`);
    return 2;
  }
  let stop = false;
  const onSignal = () => {
    if (stop) process.exit(130);
    stop = true;
    console.log('Stopping after this step… (Ctrl-C again to quit at once)');
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  try {
    console.log(`Scape ${name}: ${db.label}${db.live ? ' (THE REAL DATABASE)' : ''}. ${o.apply ? `${doing[0]}.` : `Dry run: nothing is ${doing[1]}.`}`);
    if (db.live && o.apply) {
      console.log(`${doing[0]} in 10 s. Ctrl-C to stop.`);
      for (let i = 0; i < 100 && !stop; i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
      if (stop) return 130;
    }
    const summary = await work(db, o, () => stop);
    console.log(describe(summary, o));
    return summary.stoppedBy === 'stopped' ? 130 : 0;
  } catch (error) {
    console.error(`${name}: ${error.message}\n${again}`);
    return 1;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}
