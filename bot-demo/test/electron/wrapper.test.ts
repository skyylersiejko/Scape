import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * The staged app's entry file (tools/electron/lib/wrapper.cjs) keeps the packaged-app check away
 * from a player's own data and from whoever uses this Mac. It runs here in plain Node, with a
 * stand-in for Electron, in front of the real electron/main.cjs. Electron never starts.
 */

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const MARKER = '.scape-electron-check';

interface Result {
  calls: Array<[string, ...unknown[]]>;
  answers: Record<string, boolean>;
  permissions: Record<string, boolean>;
  beforeStart?: string[];
  seen: { requests: unknown[]; windows: unknown[]; downloads: unknown[]; permissions: unknown[]; opened: string[] } | null;
}

let dir = '';
let profile = '';

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'scape-wrapper-')));
  mkdirSync(join(dir, 'electron'));
  for (const file of ['main.cjs', 'preload.cjs']) cpSync(here(`../../electron/${file}`), join(dir, 'electron', file));
  for (const file of ['wrapper.cjs', 'guard.cjs']) cpSync(here(`../../tools/electron/lib/${file}`), join(dir, 'electron', file));
  profile = join(dir, 'profile');
  mkdirSync(profile);
  writeFileSync(join(profile, MARKER), '');
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function run(env: Record<string, string>): Result {
  const done = spawnSync(process.execPath, ['--require', here('./electron-stand-in.cjs'), join(dir, 'electron', 'wrapper.cjs')], {
    encoding: 'utf8', env: { PATH: process.env.PATH ?? '', ...env },
  });
  expect(done.status, done.stderr).toBe(0);
  return JSON.parse(done.stdout) as Result;
}

const named = (result: Result, what: string) => result.calls.filter(([name]) => name === what).map(([, ...args]) => args);
const windowOptions = (result: Result) => named(result, 'new BrowserWindow')[0]?.[0] as Record<string, unknown> & { webPreferences: Record<string, unknown> };

describe('the profile', () => {
  it.each([
    ['none is named', () => ({})],
    ['it is empty', () => ({ SCAPE_CHECK_PROFILE: '' })],
    ['it is relative', () => ({ SCAPE_CHECK_PROFILE: 'profile' })],
    ['the check did not make it', () => ({ SCAPE_CHECK_PROFILE: dir })],
    ['it does not exist', () => ({ SCAPE_CHECK_PROFILE: join(dir, 'nowhere') })],
  ])('quits before it touches or opens anything when %s', (_why, env) => {
    const result = run(env());
    expect(result.calls).toEqual([['exit', 78]]);
    expect(result.seen).toBeNull();
  });

  it('is the app\'s only folder, set before main.cjs runs', () => {
    const { calls } = run({ SCAPE_CHECK_PROFILE: profile });
    const paths = Object.fromEntries(calls.filter(([what]) => what === 'setPath').map(([, name, path]) => [name, path]));
    expect(paths).toEqual({ userData: profile, sessionData: profile, crashDumps: join(profile, 'Crashpad') });
    expect(calls).toContainEqual(['setAppLogsPath', join(profile, 'logs')]);
    const order = calls.map(([what]) => what);
    expect(order).toContain('setName'); // main.cjs's first act
    expect(order.lastIndexOf('setPath')).toBeLessThan(order.indexOf('setName'));
  });
});

describe('the window', () => {
  it('is main.cjs\'s own, shown without the focus and not slowed down', () => {
    const result = run({ SCAPE_CHECK_PROFILE: profile });
    const options = windowOptions(result);
    expect(options).toMatchObject({ width: 1440, height: 900, title: 'Scape', show: false });
    expect(options.webPreferences).toEqual({
      preload: join(dir, 'electron', 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, navigateOnDragDrop: false, backgroundThrottling: false,
    });
    expect(named(result, 'loadURL')).toEqual([['app://scape/index.html']]);
    expect(named(result, 'showInactive')).toHaveLength(1);
    expect(named(result, 'show')).toEqual([]);
    expect(named(result, 'focus')).toEqual([]);
  });

  it('stays hidden when asked to', () => {
    expect(named(run({ SCAPE_CHECK_PROFILE: profile, SCAPE_CHECK_HIDDEN: '1' }), 'showInactive')).toEqual([]);
  });

  it('waits for start() when held, so that the check can listen first, with the scheme registered before Electron is ready', () => {
    const result = run({ SCAPE_CHECK_PROFILE: profile, SCAPE_CHECK_HOLD: '1' });
    expect(result.beforeStart).toContain('registerSchemesAsPrivileged');
    expect(result.beforeStart).not.toContain('handle');
    expect(result.beforeStart).not.toContain('new BrowserWindow');
    expect(named(result, 'handle')).toHaveLength(1);
    expect(named(result, 'new BrowserWindow')).toHaveLength(1);
  });
});

describe('what the page may do', () => {
  it('reaches the allowed addresses and nothing else, and writes every request down', () => {
    const ask = ['http://127.0.0.1:9199/x', 'ws://127.0.0.1:9100/.ws', 'http://127.0.0.1:9099/', 'https://fonts.googleapis.com/css2', 'https://example.firebaseio.com/'];
    const result = run({ SCAPE_CHECK_PROFILE: profile, SCAPE_CHECK_NETWORK: JSON.stringify({ allow: ['127.0.0.1:9199', '127.0.0.1:9100'] }), ASK: JSON.stringify(ask) });
    expect(ask.map((url) => result.answers[url])).toEqual([true, true, false, false, false]);
    expect(result.seen?.requests).toHaveLength(ask.length);
    const switches = Object.fromEntries(named(result, 'appendSwitch').map(([name, value]) => [name, value]));
    expect(switches['host-resolver-rules']).toContain('MAP * ~NOTFOUND');
  });

  it('reaches nothing when nothing is allowed', () => {
    expect(run({ SCAPE_CHECK_PROFILE: profile, ASK: JSON.stringify(['http://127.0.0.1:9199/']) }).answers).toEqual({ 'http://127.0.0.1:9199/': false });
  });

  it('leaves the clipboard alone and saves downloads into its own folder', () => {
    const result = run({ SCAPE_CHECK_PROFILE: profile });
    expect(result.permissions).toEqual({ 'clipboard-sanitized-write': false, 'clipboard-read': false, fullscreen: true });
    const path = join(profile, 'downloads', 'scape-check.json');
    expect(named(result, 'setSavePath')).toEqual([[path]]);
    expect(result.seen?.downloads).toMatchObject([{ state: 'completed', path, bytes: 7 }]);
  });
});

it('opens no browser: an address that the app hands to the system is only written down', () => {
  const result = run({ SCAPE_CHECK_PROFILE: profile });
  expect([result.seen?.opened, named(result, 'openExternal')]).toEqual([['https://example.org/issues'], []]);
});

it('is not part of Scape: the package holds electron/**, and these files are not in it', () => {
  expect(existsSync(here('../../electron/wrapper.cjs'))).toBe(false);
  expect(existsSync(here('../../electron/guard.cjs'))).toBe(false);
});
