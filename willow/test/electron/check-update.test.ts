import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { release, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { asksForTeam, coreOf, fileProblems, fitsSignature, keepsOlderAway, runsWhere, sameId } from '../../tools/electron/check-update.mjs';

/** What release.sh asks before a release leaves the Mac (tools/electron/check-update.mjs), and the settings behind it. */

const own = JSON.parse(readFileSync(fileURLToPath(new URL('../../package.json', import.meta.url)), 'utf8'));
const releaseScript = readFileSync(fileURLToPath(new URL('../../../release.sh', import.meta.url)), 'utf8');
const VERSION = '1.6.0';
const mac = process.arch === 'arm64' ? 'mac-arm64' : 'mac';

let dir = '';
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'scape-release-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const put = (name: string, text: string) => {
  mkdirSync(dirname(join(dir, name)), { recursive: true });
  writeFileSync(join(dir, name), text);
};
const describeFile = (name: string) => {
  const bytes = readFileSync(join(dir, name));
  return `  - url: ${name}\n    sha512: ${createHash('sha512').update(bytes).digest('base64')}\n    size: ${bytes.length}\n`;
};
/** What electron-builder leaves in release/ after both builds. */
function built(version = VERSION) {
  for (const name of [`Scape-${version}-mac.zip`, `Scape-${version}-mac.dmg`, `Scape-Setup-${version}-win.exe`]) put(name, `the bytes of ${name}`);
  for (const name of [`Scape-${version}-mac.zip`, `Scape-Setup-${version}-win.exe`]) put(`${name}.blockmap`, 'map');
  put('latest-mac.yml', `version: ${version}\nfiles:\n${describeFile(`Scape-${version}-mac.zip`)}${describeFile(`Scape-${version}-mac.dmg`)}path: Scape-${version}-mac.zip\n`);
  put('latest.yml', `version: ${version}\nfiles:\n${describeFile(`Scape-Setup-${version}-win.exe`)}path: Scape-Setup-${version}-win.exe\n`);
  for (const at of [`${mac}/Scape.app/Contents/Resources`, 'win-unpacked/resources']) put(`${at}/app-update.yml`, 'owner: skyylersiejko\nrepo: Scape\nprovider: github\nupdaterCacheDirName: scape-willow-updater\n');
}
const problems = () => fileProblems(dir, VERSION, own.build.publish);

describe('the files that the installed apps update themselves with', () => {
  it('are all there and fit each other', () => {
    built();
    expect(problems()).toEqual([]);
  });

  it.each<[string, () => void, string[]]>([
    ['from an earlier build', () => { rmSync(join(dir, 'latest.yml')); built('1.5.9'); }, [
      'latest-mac.yml is for version 1.5.9, not 1.6.0.', 'latest-mac.yml names no file that ends in 1.6.0-mac.zip.', 'latest.yml is for version 1.5.9, not 1.6.0.', 'latest.yml names no file that ends in 1.6.0-win.exe.',
    ]],
    ['a yml that was not written', () => rmSync(join(dir, 'latest-mac.yml')), ['latest-mac.yml is missing.']],
    ['an installer that was built again since', () => appendFileSync(join(dir, `Scape-Setup-${VERSION}-win.exe`), '!'), [`Scape-Setup-${VERSION}-win.exe is not the file that latest.yml describes.`]],
    ['the same length, other bytes', () => put(`Scape-${VERSION}-mac.zip`, `the bytes of Scape-${VERSION}-mac.zi_`), [`Scape-${VERSION}-mac.zip is not the file that latest-mac.yml describes.`]],
    ['no block map', () => rmSync(join(dir, `Scape-${VERSION}-mac.zip.blockmap`)), [`Scape-${VERSION}-mac.zip.blockmap is missing.`]],
    ['no archive for the Mac', () => rmSync(join(dir, `Scape-${VERSION}-mac.zip`)), [`latest-mac.yml names Scape-${VERSION}-mac.zip, which is not there.`]],
    ['an app that would look elsewhere', () => put('win-unpacked/resources/app-update.yml', 'provider: generic\nurl: http://127.0.0.1\n'), ['The app in win-unpacked does not look for updates at skyylersiejko/Scape.']],
    ['an app that would look nowhere', () => rmSync(join(dir, mac), { recursive: true }), [`The app in ${mac} does not look for updates at skyylersiejko/Scape.`]],
  ])('%s: it says so', (_what, breaks, said) => {
    built();
    breaks();
    expect(problems()).toEqual(said);
  });
});

describe('the build settings', () => {
  it('name the public releases of the repository, over https and without a token', () => {
    expect(own.build.publish).toEqual({ provider: 'github', owner: 'skyylersiejko', repo: 'Scape' });
    expect(releaseScript).toContain(`REPO="${own.build.publish.owner}/${own.build.publish.repo}"`);
  });

  it('keep the id that the installed apps have, old name and all: they look in the update for an app of their own', () => {
    expect(own.build.appId).toBe('com.scape.botdemo');
  });

  it('make what each system updates itself with: the zip on a Mac, the installer on Windows, which never asks for an administrator', () => {
    expect(own.build.mac.target).toEqual(['dmg', 'zip']);
    expect(own.build.win.target.map(({ target }: { target: string }) => target)).toEqual(['nsis']);
    expect(own.build.nsis).toEqual({ packElevateHelper: false });
  });

  it('let the Mac app ask its updates for the Apple team, not for the name of one certificate', () => {
    const asked = readFileSync(fileURLToPath(new URL(`../../build/${own.build.mac.requirements}`, import.meta.url)), 'utf8');
    expect(asked.replace(/\/\*[^]*?\*\//g, '').trim()).toMatch(/^designated => anchor apple generic and certificate leaf\[subject\.OU\] = "[A-Z0-9]{10}"$/);
  });

  it('ship the updater in its exact version and nothing else', () => {
    expect(own.dependencies).toEqual({ 'electron-updater': '6.8.11' });
  });

  it('never publish by themselves, whatever tag or token is in the environment', () => {
    const calls = [...Object.values(own.scripts as Record<string, string>), ...releaseScript.split('\n')]
      .flatMap((line) => line.split('&&')).filter((command) => /(^|\/|\s)electron-builder(\s|$|\))/.test(command) && !command.includes('for bin'));
    expect(calls).toHaveLength(3);
    for (const call of calls) expect(call).toContain('--publish never');
  });
});

describe.runIf(process.platform === 'darwin')('signatures', () => {
  /** `asks`: what it asks of its updates; without it macOS says that for itself. No certificate: then it stands for itself alone. */
  const app = (name: string, asks?: string) => {
    const at = join(dir, name);
    put(`${name}/Contents/Info.plist`, '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>x</string><key>CFBundleIdentifier</key><string>com.example.x</string></dict></plist>');
    put(`${name}/Contents/Resources/what.txt`, name);
    mkdirSync(join(at, 'Contents', 'MacOS'));
    cpSync('/usr/bin/true', join(at, 'Contents', 'MacOS', 'x'));
    execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', ...(asks ? [`-r=designated => ${asks}`] : []), at], { stdio: 'ignore' });
    return at;
  };

  it('an app takes an update that is signed as it is, and no other', () => {
    const [one, other] = [app('one.app'), app('other.app')];
    expect(fitsSignature(one, one)).toBe(true);
    expect(fitsSignature(one, other)).toBe(false);
    appendFileSync(join(one, 'Contents', 'Resources', 'what.txt'), '!'); // changed after it was signed
    expect(fitsSignature(one, one)).toBe(false);
    expect(() => fitsSignature(dir, one)).toThrow(/is not signed/);
  });

  it.each<[string, string | undefined, boolean]>([
    ['its team', 'anchor apple generic and certificate leaf[subject.OU] = "ABCDE12345"', true],
    ['the name of a certificate', 'identifier "com.example.x" and anchor apple generic and certificate leaf[subject.CN] = "Somebody (ABCDE12345)"', false],
    ['its team and one kind of certificate', 'anchor apple generic and certificate leaf[subject.OU] = "ABCDE12345" and certificate leaf[subject.CN] = "Somebody"', false],
    ['itself', undefined, false],
  ])('an app that asks for %s', (_what, asks, team) => {
    expect(asksForTeam(app('asks.app', asks))).toBe(team);
  });
});

describe.runIf(process.platform === 'darwin')('what the new Mac app is', () => {
  const app = (key: string, value: string) => {
    put(`${value}.app/Contents/Info.plist`, `<?xml version="1.0"?><plist version="1.0"><dict><key>${key}</key><string>${value}</string></dict></plist>`);
    return join(dir, `${value}.app`);
  };
  const needs = (macOS: string) => app('LSMinimumSystemVersion', macOS);

  it.each([
    ['13.0', '13.0', true], ['13.0', '12.0', true], ['13.0', '14.0', false], ['10.15', '11.0', false],
  ])('for macOS %s, the next one for %s: it can be opened wherever the last one can: %s', (before, now, takes) => {
    expect(runsWhere(needs(before), needs(now))).toBe(takes);
  });

  it('under another id no installed app would find it', () => {
    const [one, other] = [app('CFBundleIdentifier', 'com.example.one'), app('CFBundleIdentifier', 'com.example.other')];
    expect([sameId(one, one), sameId(one, other)]).toEqual([true, false]);
  });

  it.each<[string, string, boolean]>([
    ['minimumSystemVersion: 23.0.0', 'as electron-updater counts', true],
    ['minimumSystemVersion: 24.1.0', 'more than it needs', true],
    ['minimumSystemVersion: 22.6.0', 'less than it needs', false],
    ['minimumSystemVersion: 14.0.0', 'the number of macOS: every Mac has more', false],
    ['minimumSystemVersion: "14.0"', 'which can not even be compared', false],
    ['minimumSystemVersion: 23.0', 'a number, and not three parts', false],
    ['', 'nothing said', false],
  ])('one for macOS 14 keeps the older Macs away with "%s" (%s): %s', (line, _what, keeps) => {
    put('latest-mac.yml', `version: 1.7.0\n${line}\n`);
    expect(keepsOlderAway(dir, needs('14.0'))).toBe(keeps);
  });

  it('that count of its own is the one of this Mac', () => {
    expect([coreOf('12.0'), coreOf('14.0'), coreOf('15.4'), coreOf('26.1'), coreOf('27.0')]).toEqual(['21.0.0', '23.0.0', '24.0.0', '25.0.0', '27.0.0']);
    const here = execFileSync('/usr/bin/sw_vers', ['-productVersion'], { encoding: 'utf8' });
    expect(coreOf(here).split('.')[0]).toBe(release().split('.')[0]);
  });
});
