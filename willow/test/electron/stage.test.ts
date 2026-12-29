import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NAME, builderConfig } from '../../tools/electron/lib/package.mjs';
import { CannotRun, assertSafe, buildStage, pictures, plainEnv, sdkChunks, shippedModules, stagedPackage } from '../../tools/electron/lib/stage.mjs';

/** Staging the packaged app (tools/electron/lib/{stage,package}.mjs): everything short of building and starting it. */

const own = JSON.parse(readFileSync(fileURLToPath(new URL('../../package.json', import.meta.url)), 'utf8'));

let dir = '';
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'scape-stage-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

function put(files: Record<string, string>): string {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

describe('assertSafe', () => {
  const settings = 'e={VITE_FB_MODE:"emulator",VITE_FB_PROJECT_ID:"demo-scape-x"}';

  it('returns the settings of a build that can reach the emulators only', () => {
    const result = assertSafe(put({ 'dist/assets/index.js': settings, 'dist/cards/a.png': 'picture' }));
    expect(result.env).toEqual({ VITE_FB_MODE: 'emulator', VITE_FB_PROJECT_ID: 'demo-scape-x' });
    expect(result.files).toBe(2);
    expect(result.found).toEqual([]);
  });

  it.each([
    ['a key in the code', { 'dist/assets/index.js': `${settings};k="${`AIza${'x'.repeat(35)}`}"` }],
    ['the live project in any other file', { 'dist/assets/index.js': settings, 'dist/legal.html': 'scape-fc6ca' }],
    ['the live project inside an archive', { 'app.asar': `${settings}scape-fc6ca` }],
    ['no emulator settings', { 'dist/assets/index.js': 'nothing' }],
  ])('throws on %s, naming it without repeating a key', (_what, files) => {
    const check = () => assertSafe(put(files as Record<string, string>));
    expect(check).toThrow(CannotRun);
    expect(check).toThrow(/must not be started/);
    expect(check).not.toThrow(/x{20}/);
  });

  it('reads the settings out of the package\'s archive too', () => {
    expect(assertSafe(put({ 'app.asar': `{"files":{}}${settings}` })).env?.VITE_FB_PROJECT_ID).toBe('demo-scape-x');
  });
});

describe('buildStage', () => {
  it.each(['scape-fc6ca', 'demo-other', 'demo-scape-', 'demo-scape-x && true', ''])('refuses the project %j before it deletes or builds anything', (project) => {
    expect(() => buildStage(project)).toThrow(/not a demo-scape- project id/);
  });
});

it('the build and the app get a plain environment: no build settings, no Electron switches, no secrets', () => {
  const env = plainEnv({ VITE_FB_PROJECT_ID: 'demo-scape-x' }, {
    PATH: '/bin', HOME: '/Users/x', VITE_FB_PROJECT_ID: 'scape-fc6ca', ELECTRON_RUN_AS_NODE: '1', ELECTRON_DEV: 'true', NODE_OPTIONS: '--inspect', GH_TOKEN: 'secret',
  });
  expect(env).toEqual({ PATH: '/bin', HOME: '/Users/x', VITE_FB_PROJECT_ID: 'demo-scape-x' });
});

describe('the staged and the packaged app never look like an installed Scape', () => {
  // Electron names an app's folder for its data after productName or name; macOS knows apps by their id.
  const real = [own.name, own.build.productName, own.build.appId];

  it('stage', () => {
    const staged = stagedPackage(own) as { name: string; productName?: string };
    expect(real).not.toContain(staged.name);
    expect(staged.productName).toBeUndefined();
  });

  it('package: the project\'s own settings, unsigned, without the disk image', () => {
    const config = builderConfig(own.build, { out: '/out', electronDist: '/electron', electronVersion: '1.2.3' });
    expect(config.productName).toBe(NAME);
    expect(real).not.toContain(config.productName);
    expect(real).not.toContain(config.appId);
    expect(config.files).toEqual(own.build.files);
    expect(config.mac).toEqual({ ...own.build.mac, target: ['zip'], identity: null });
    expect(config.publish).toEqual(own.build.publish);
    expect(config.directories).toEqual({ output: '/out' });
  });
});

it('the stage has the modules that the package ships, and none of the tools', () => {
  const lock = JSON.parse(readFileSync(fileURLToPath(new URL('../../package-lock.json', import.meta.url)), 'utf8'));
  const shipped = shippedModules(lock);
  expect(shipped).toContain('node_modules/electron-updater');
  expect(shipped.filter((folder) => /\/(electron|electron-builder|firebase|vite|vitest|typescript)$/.test(folder))).toEqual([]);
  expect((stagedPackage(own) as { dependencies: unknown }).dependencies).toEqual(own.dependencies);
});

describe('pictures', () => {
  it('finds the pictures the code names, where they are, and the missing ones by exact name', () => {
    const dist = put({
      'assets/index-a1.js': 'a="Scape_Merfolk.png",b=`${x}Scape_Arena.png`,c="Scape_Gone.png",d="scape_merfolk.png"',
      'assets/index-a1.css': 'a{background:url(../arena/Scape_Arena.png)}b{background:url(../icons/ritual.svg)}',
      'cards/Scape_Merfolk.png': '',
      'cards/Scape_Unused.png': '',
      'arena/Scape_Arena.png': '',
      'arena/Scape_Merfolk.png': '',
      'icons/ritual.svg': '',
    });
    const found = pictures(dist);
    expect(found.named).toEqual(['Scape_Arena.png', 'Scape_Gone.png', 'Scape_Merfolk.png', 'ritual.svg', 'scape_merfolk.png']);
    expect(found.folders['Scape_Merfolk.png']).toEqual(['cards', 'arena']);
    expect(found.folders['Scape_Arena.png']).toEqual(['arena']);
    expect(found.folders['ritual.svg']).toEqual(['icons']); // a stylesheet names one
    expect(found.missing).toEqual(['Scape_Gone.png', 'scape_merfolk.png']); // case counts, as in the package
  });
});

describe('sdkChunks', () => {
  it('finds the built files that hold the Firebase SDK by the names they export', () => {
    const dist = put({
      'assets/index-a1.js': 'import("./index.esm-1.js")',
      'assets/index.esm-1.js': 'export{a as getApps,b as initializeApp}',
      'assets/index.esm-2.js': 'export{c as linkWithCredential}',
      'assets/index.esm-3.js': 'export{d as onDisconnect,e as getAppsNot}',
    });
    expect(sdkChunks(dist)).toEqual({ app: './assets/index.esm-1.js', auth: './assets/index.esm-2.js', database: './assets/index.esm-3.js' });
  });

  it('says so when the build no longer has them', () => {
    expect(() => sdkChunks(put({ 'assets/index.js': 'export{a as getApps}' }))).toThrow(/no built file exports linkWithCredential/);
  });
});
