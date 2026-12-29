// Builds the staged desktop app: the files of the real package, in the same places, under
// .e2e-dist/electron/ (ignored by git). Nothing outside that folder changes.
//
//   app/package.json          names electron/wrapper.cjs as the entry (the real one: main.cjs)
//   app/electron/             as it is, plus wrapper.cjs and guard.cjs
//   app/node_modules/         what package.json's "dependencies" bring into the package (the updater)
//   app/build/icons/          as they are
//   app/dist/                 vite build --config vite.electron.config.ts, in emulator mode
//
// main.cjs serves ../dist/ from its own folder as app://scape, exactly as it does in the package.
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { builtSettings, emulatorSettings, projectsOf, realFirebase } from './safety.mjs';

export const GAME_DIR = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
export const STAGE = join(GAME_DIR, '.e2e-dist', 'electron');
export const APP = join(STAGE, 'app');
const HERE = fileURLToPath(new URL('.', import.meta.url));

/** The check could not do its work: the run stops and exits with an error (Check.part lets it through). */
export class CannotRun extends Error {
  stopsTheRun = true;
}

/** Every file under `dir`, as paths relative to it with "/". */
export function listFiles(dir) {
  const walk = (at) => readdirSync(at, { withFileTypes: true })
    .flatMap((entry) => (entry.isDirectory() ? walk(join(at, entry.name)) : [join(at, entry.name)]));
  return walk(dir).map((file) => relative(dir, file).split(sep).join('/')).sort();
}

/**
 * The environment for the build and the app: what a program on this Mac needs, and nothing that
 * could change either of them (VITE_*, ELECTRON_*, NODE_OPTIONS) or that they need not see.
 */
export function plainEnv(extra = {}, from = process.env) {
  const kept = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG', '__CF_USER_TEXT_ENCODING'];
  return { ...Object.fromEntries(kept.filter((name) => from[name] !== undefined).map((name) => [name, from[name]])), ...extra };
}

/** Runs a Node script of this project at the lowest priority; throws with its output when it fails. */
export function runTool(what, args, options = {}) {
  const [command, ...rest] = [...(options.prefix ?? []), 'nice', '-n', '19', process.execPath, ...args];
  const done = spawnSync(command, rest, { cwd: GAME_DIR, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options.spawn });
  const output = `${done.stdout ?? ''}${done.stderr ?? ''}${done.error ? String(done.error) : ''}`;
  if (done.status !== 0 && !options.allowFailure) {
    throw new CannotRun(`${what} failed (exit ${done.status ?? done.signal}):\n${output.slice(-3000)}`);
  }
  return { ok: done.status === 0, output };
}

/** Throws away the old stage and builds a new one for `project` (a demo- id). */
export function buildStage(project) {
  if (!/^demo-scape-[a-z0-9-]{1,34}$/.test(project)) throw new CannotRun(`not a demo-scape- project id: ${JSON.stringify(project)}`);
  rmSync(STAGE, { recursive: true, force: true });
  mkdirSync(join(APP, 'electron'), { recursive: true });
  runTool('vite build', [
    join('node_modules', 'vite', 'bin', 'vite.js'), 'build',
    '--config', 'vite.electron.config.ts', '--mode', 'emulator', '--outDir', relative(GAME_DIR, join(APP, 'dist')),
  ], { spawn: { env: plainEnv({ VITE_FB_PROJECT_ID: project, VITE_FB_LIMITS: '' }) } });
  // package.json "build.files": dist, electron and build/icons.
  cpSync(join(GAME_DIR, 'electron'), join(APP, 'electron'), { recursive: true });
  cpSync(join(GAME_DIR, 'build', 'icons'), join(APP, 'build', 'icons'), { recursive: true });
  for (const file of ['wrapper.cjs', 'guard.cjs']) cpSync(join(HERE, file), join(APP, 'electron', file));
  const read = (file) => JSON.parse(readFileSync(join(GAME_DIR, file), 'utf8'));
  for (const folder of shippedModules(read('package-lock.json'))) cpSync(join(GAME_DIR, folder), join(APP, folder), { recursive: true });
  writeFileSync(join(APP, 'package.json'), `${JSON.stringify(stagedPackage(read('package.json')), null, 2)}\n`);
}

/** The staged app's package.json. Its name keeps it away from the folders of the real app even without the wrapper. */
export function stagedPackage({ dependencies }) {
  return { name: 'scape-electron-check', version: '0.0.0', private: true, main: 'electron/wrapper.cjs', dependencies };
}

/** The folders in node_modules that a player's app needs: everything in the lock file that is not for development alone. */
export function shippedModules(lock) {
  return Object.entries(lock.packages)
    .filter(([folder, { dev, optional, devOptional }]) => folder.startsWith('node_modules/') && !dev && !optional && !devOptional)
    .map(([folder]) => folder);
}

/**
 * Reads every file of a built app and reports what could reach a real Firebase project. `ok` only
 * when there is nothing of the kind and the code was built for the emulators with a demo- project;
 * `env` then holds the settings the app will use.
 */
export function inspect(dir) {
  const projects = projectsOf(readFileSync(join(GAME_DIR, '..', '.firebaserc'), 'utf8'));
  const files = listFiles(dir);
  const found = [];
  let bytes = 0;
  let code = '';
  for (const file of files) {
    const text = readFileSync(join(dir, file), 'latin1');
    bytes += statSync(join(dir, file)).size;
    for (const hit of realFirebase(text, projects)) found.push({ file, ...hit });
    if (/\.(js|asar)$/.test(file)) code += `${text}\n`; // an .asar holds the files as they are
  }
  const settings = builtSettings(code);
  const env = emulatorSettings(settings);
  return {
    ok: found.length === 0 && env !== null,
    files: files.length,
    bytes,
    searchedFor: ['API keys', 'app ids', 'project hosts', ...projects.map((id) => `the project id ${id}`)],
    found,
    settings,
    env,
  };
}

/** inspect(), but throws unless the app is safe to start. */
export function assertSafe(dir) {
  const result = inspect(dir);
  if (!result.ok) {
    const what = result.found.map((f) => `${f.file}: ${f.kind} ${f.value}`).join('; ') || `built with ${JSON.stringify(result.settings)}`;
    throw new CannotRun(`the staged app must not be started: ${what}`);
  }
  return result;
}

/**
 * The built files that hold the Firebase SDK, as page-relative URLs. The build gives them names
 * with a hash but keeps the SDK's export names, so the page can import the same modules, and with
 * them the app's own Firebase app, database and auth.
 */
export function sdkChunks(dist) {
  const assets = join(dist, 'assets');
  const files = existsSync(assets) ? readdirSync(assets).filter((name) => name.endsWith('.js')) : [];
  const holding = (name) => {
    const file = files.find((f) => new RegExp(`\\bas ${name}\\b`).test(readFileSync(join(assets, f), 'utf8')));
    if (!file) throw new CannotRun(`no built file exports ${name}; did the build stop splitting the Firebase SDK?`);
    return `./assets/${file}`;
  };
  return { app: holding('getApps'), auth: holding('linkWithCredential'), database: holding('onDisconnect') };
}

/**
 * Every picture the built code can ask for: `named` by file name, the `folders` of the app that
 * hold each, and the `missing` ones. Names must match exactly: macOS ignores upper and lower case,
 * the package's archive (and Linux) does not.
 */
export function pictures(dist) {
  const assets = join(dist, 'assets');
  const code = readdirSync(assets).filter((f) => /\.(js|css)$/.test(f)).map((f) => readFileSync(join(assets, f), 'utf8')).join('\n');
  const named = [...new Set([...code.matchAll(/[\w-]+\.(?:png|jpe?g|webp|gif|svg)\b/g)].map((m) => m[0]))].sort();
  const held = Object.fromEntries(['cards', 'arena', 'icons'].map((folder) => [folder, new Set(readdirSync(join(dist, folder)))]));
  const folders = Object.fromEntries(named.map((name) => [name, Object.keys(held).filter((folder) => held[folder].has(name))]));
  return { named, folders, missing: named.filter((name) => folders[name].length === 0) };
}
