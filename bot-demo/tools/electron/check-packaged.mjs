#!/usr/bin/env node
// What works when Scape's desktop app runs from its packaged files, at its own address
// (app://scape)? This builds the app for the local emulators, stages it as the package lays it
// out, runs checks C1-C17 in it, and writes test-results/electron/report.json: for each check
// pass, fail, pending or skipped, what was found and how long it took.
//
// From bot-demo/, with Scape's emulators up (about two minutes):
//   nice -n 19 node tools/electron/check-packaged.mjs
//
//   --only C7,C13     only the groups of checks these belong to (GROUPS); goes to report.partial.json
//   --tmp <folder>    where throwaway profiles go (default: the system's temporary folder)
//   --keep            keep the profiles and the package of C13
//   --reuse-stage     do not build again (for work on this script)
//
// It exits with an error only when it could not do its work: no emulators, no build, no Electron,
// no Chrome, or a build that could reach a real Firebase project. A check that fails is a result.
//
// The app's windows open behind all others, without the focus and without a Dock icon, one at a
// time. The profiles are new folders; the folders of an installed Scape are never opened. The app
// can reach the emulators and this script's own servers (PORTS), nothing else (lib/wrapper.cjs).
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { parseArgs } from 'node:util';
import { accountsGroup } from './lib/accounts-group.mjs';
import { Backend } from './lib/backend.mjs';
import { Desktops } from './lib/desktop.mjs';
import { guardsGroup } from './lib/guards-group.mjs';
import { onlineGroup } from './lib/online-group.mjs';
import { packageGroup } from './lib/package-group.mjs';
import { pageGroup } from './lib/page-group.mjs';
import { TITLES, differences, newChecks, table } from './lib/report.mjs';
import { APP, BOT_DEMO, CannotRun, assertSafe, buildStage } from './lib/stage.mjs';

const PROJECT = 'demo-scape-p1-electron';
/** Servers of our own: the browser's copy of the app (C10), a silent font server (C3), one that allows no other origin (C6). */
const PORTS = { opponent: 5560, silentFonts: 5561, anyServer: 5562 };
const OUT = join(BOT_DEMO, 'test-results', 'electron');

/** Checks that share visits to the app. C4 and C5 look at every visit. */
const GROUPS = [
  { name: 'page', checks: ['C1', 'C2', 'C3', 'C4', 'C5', 'C11', 'C12', 'C16'], run: pageGroup },
  { name: 'guards', checks: ['C1', 'C5', 'C14', 'C15'], run: guardsGroup },
  { name: 'online', checks: ['C4', 'C5', 'C6', 'C8', 'C9', 'C10', 'C17'], run: onlineGroup },
  { name: 'accounts', checks: ['C5', 'C7'], run: accountsGroup },
  { name: 'package', checks: ['C13'], run: packageGroup },
];

/** Where this differs from the app that players install. Goes into the report. */
const NOT_LIKE_THE_REAL_APP = [
  'electron/wrapper.cjs starts first and then runs electron/main.cjs unchanged; main.cjs\'s window opens once the check listens.',
  'Electron runs as its own development binary with the app\'s folder; only C13 runs the app as a package.',
  'The profile is a new, empty folder.',
  'The app reaches the local emulators and nothing else; Google\'s servers were never asked.',
  'Windows open behind the others, without the focus, and are not slowed down while covered, as macOS does with a real window.',
  'Downloads go to a folder without the Mac\'s save dialog; writing the clipboard is refused at the last step.',
  'alert() and confirm() are answered by the check, without the Mac\'s own message box.',
  'A stand-in takes the place of the Mac\'s keychain.',
];

function options() {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        only: { type: 'string' },
        tmp: { type: 'string' },
        keep: { type: 'boolean', default: false },
        'reuse-stage': { type: 'boolean', default: false },
      },
    }));
  } catch (error) {
    throw new CannotRun(error.message);
  }
  const only = values.only?.split(',').map((id) => id.trim().toUpperCase()) ?? null;
  const unknown = only?.filter((id) => !(id in TITLES)) ?? [];
  if (unknown.length > 0) throw new CannotRun(`--only: no such check: ${unknown.join(', ')}`);
  return { ...values, only };
}

/** The app's commit, and whether its files differ from it. */
function commit() {
  const git = (...args) => execFileSync('git', ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args], { cwd: BOT_DEMO, encoding: 'utf8' }).trim();
  return { commit: git('rev-parse', 'HEAD'), changedFiles: git('status', '--porcelain', '--', '.').split('\n').filter(Boolean).length };
}

async function main() {
  const wanted = options();
  mkdirSync(join(OUT, 'shots'), { recursive: true });
  const started = new Date();
  const checks = newChecks();
  const groups = GROUPS.filter((group) => !wanted.only || group.checks.some((id) => wanted.only.includes(id)));
  for (const [id, check] of Object.entries(checks)) {
    if (!groups.some((group) => group.checks.includes(id))) check.skip('Not asked for in this run.');
  }

  if (!wanted['reuse-stage'] || !existsSync(APP)) {
    console.log('building the stage…');
    buildStage(PROJECT);
  }
  const { env, settings: _settings, ok: _ok, ...safety } = assertSafe(APP);
  console.log(`staged ${safety.files} files in ${relative(BOT_DEMO, APP)}; none names a real project or key`);
  const backend = new Backend(env);
  await backend.assertUp();

  const tmp = mkdtempSync(join(wanted.tmp ?? tmpdir(), 'scape-electron-'));
  const desktops = new Desktops({ allow: backend.addresses, tmp });
  const run = {
    backend,
    checks,
    desktops,
    ports: PORTS,
    keep: wanted.keep,
    versions: {},
    wants: (id) => !wanted.only || wanted.only.includes(id),
    /** A picture of the page for whoever reads the report. Never the reason a check fails. */
    shot: (page, name) => page?.screenshot({ path: join(OUT, 'shots', `${name}.png`) }).catch(() => {}),
  };
  const cleanUp = async () => {
    await desktops.stopAll();
    for (const desktop of desktops.all) for (const uid of desktop.players) backend.players.add(uid);
    const deleted = await backend.deletePlayers();
    await backend.restore();
    if (!wanted.keep) rmSync(tmp, { recursive: true, force: true });
    return deleted;
  };
  process.once('SIGINT', () => {
    console.error('stopping…');
    void cleanUp().finally(() => process.exit(130));
  });
  let playersDeleted = 0;
  try {
    await backend.prepare();
    for (const group of groups) {
      console.log(`${group.name}: ${group.checks.join(' ')}…`);
      await group.run(run);
      await desktops.stopAll(); // after a failed check, something may still be open
    }
  } finally {
    playersDeleted = await cleanUp();
  }

  const report = {
    startedAt: started.toISOString(),
    ms: Date.now() - started.getTime(),
    groups: groups.map((group) => group.name),
    checks: Object.fromEntries(Object.entries(checks).map(([id, check]) => [id, check.toJSON()])),
    app: commit(),
    versions: { ...desktops.all[0]?.versions, ...run.versions },
    stage: { folder: relative(BOT_DEMO, APP), ...safety, builtFor: env },
    notLikeTheRealApp: NOT_LIKE_THE_REAL_APP,
    leftBehind: { processes: desktops.leftovers(), players: backend.players.size, playersDeleted },
    tookTheFocus: desktops.all.filter((d) => d.tookFocus).map((d) => d.label),
  };
  save(report, wanted.only ? 'report.partial' : 'report');
}

/** Writes the report, keeps the last one beside it, and says what is different from it. */
function save(report, name) {
  const file = join(OUT, `${name}.json`);
  const before = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
  if (before) renameSync(file, join(OUT, `${name}.previous.json`));
  writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`\n${table(report.checks)}\n`);
  console.log(`${relative(BOT_DEMO, file)} written after ${(report.ms / 1000).toFixed(0)} s`);
  if (!before || before.groups?.join() !== report.groups.join()) return;
  const changed = differences(before, report);
  console.log(changed.length === 0
    ? `the same results as the run of ${before.startedAt}`
    : `different from the run of ${before.startedAt}:\n  ${changed.join('\n  ')}`);
}

main().catch((error) => {
  console.error(error instanceof CannotRun ? `check-packaged could not do its work: ${error.message}` : error);
  process.exitCode = 1;
});
