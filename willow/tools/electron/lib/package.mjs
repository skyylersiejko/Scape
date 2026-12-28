// C13: the real package, made by electron-builder from the stage with the project's own build
// settings (package.json, "build"), as the archive that the app's updates are made of and without
// the disk image. No download: Electron comes from node_modules, and the builder runs without any
// network.
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { APP, GAME_DIR, STAGE, listFiles, plainEnv, runTool } from './stage.mjs';

const OUT = join(STAGE, 'package');
/** Not the real name or id, so that macOS never takes this one for an installed Scape. */
export const NAME = 'Scape Electron Check';
const APP_ID = 'com.scape.electron-check';
const LSREGISTER = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';
const NO_NETWORK = ['/usr/bin/sandbox-exec', '-p', '(version 1)(allow default)(deny network*)'];

/** The project's build settings, pointed at the stage. `build` is package.json's. Pure. */
export function builderConfig(build, { out, electronDist, electronVersion }) {
  return {
    ...build,
    appId: APP_ID,
    productName: NAME,
    directories: { output: out },
    electronDist,
    electronVersion,
    npmRebuild: false,
    mac: { ...build.mac, target: ['zip'], identity: null },
  };
}

/**
 * Makes the package. Resolves to { ok: true, bundle, executable, resources, megabytes, feed, wanted } or
 * { ok: false, reason }. `feed` is where this app looks for new versions, line by line, and `wanted`
 * what the settings say.
 */
export function buildPackage() {
  if (process.platform !== 'darwin') return { ok: false, reason: 'This script makes the Mac package only.' };
  removePackage();
  mkdirSync(OUT, { recursive: true });
  const electron = join(GAME_DIR, 'node_modules', 'electron');
  const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
  const { build } = read(join(GAME_DIR, 'package.json'));
  const config = builderConfig(build, {
    out: OUT, electronDist: join(electron, 'dist'), electronVersion: read(join(electron, 'package.json')).version,
  });
  const file = join(STAGE, 'electron-builder.json');
  writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
  const done = runTool('electron-builder', [
    join('node_modules', 'electron-builder', 'cli.js'), '--projectDir', APP, '--config', file, '--mac', 'zip', `--${process.arch}`, '--publish', 'never',
  ], {
    prefix: NO_NETWORK,
    allowFailure: true,
    spawn: { timeout: 300_000, env: plainEnv({ CSC_IDENTITY_AUTO_DISCOVERY: 'false', NO_UPDATE_NOTIFIER: '1' }) },
  });
  const bundle = join(OUT, process.arch === 'arm64' ? 'mac-arm64' : 'mac', `${NAME}.app`);
  const contents = join(bundle, 'Contents');
  if (!done.ok || !existsSync(join(contents, 'Resources', 'app.asar'))) {
    return { ok: false, reason: `electron-builder made no package without a network: ${done.output.trim().split('\n').slice(-3).join(' ').slice(0, 600)}` };
  }
  const bytes = listFiles(bundle).reduce((sum, name) => sum + lstatSync(join(bundle, name)).size, 0);
  const resources = join(contents, 'Resources');
  const feedFile = join(resources, 'app-update.yml');
  return {
    ok: true,
    bundle,
    executable: join(contents, 'MacOS', NAME),
    resources,
    megabytes: Math.round(bytes / 1e6),
    feed: existsSync(feedFile) ? readFileSync(feedFile, 'utf8').trim().split('\n') : [],
    wanted: Object.entries(build.publish).map(([name, value]) => `${name}: ${value}`),
  };
}

/** Deletes the package. macOS notes an app and its helpers when they start, so those notes go first. */
export function removePackage() {
  const bundle = join(OUT, process.arch === 'arm64' ? 'mac-arm64' : 'mac', `${NAME}.app`);
  const inside = join(bundle, 'Contents', 'Frameworks');
  if (existsSync(inside)) {
    const helpers = readdirSync(inside).filter((name) => name.endsWith('.app')).map((name) => join(inside, name));
    for (const app of [...helpers, bundle]) {
      try {
        execFileSync(LSREGISTER, ['-u', app], { stdio: 'ignore' });
      } catch { /* it was not noted */ }
    }
  }
  rmSync(OUT, { recursive: true, force: true });
}
