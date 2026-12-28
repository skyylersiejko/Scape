#!/usr/bin/env node
// Before a release: will the installed apps take what was just built as their update (electron/updates.cjs)?
// release.sh asks this once both installers are there, before anything leaves this Mac:
//
//   node tools/electron/check-update.mjs <the new version> <the last released version>
//
// - latest-mac.yml and latest.yml, which the apps read first, name the new version, and files of the size and
//   with the checksum that they have. One left over from an earlier build would offer an old version, or a file
//   that every app refuses.
// - Both packages look for their own updates at the releases that package.json names.
// - The new Mac app fits what the last one asks of its updates: from 1.6.0 on a certificate of the same Apple
//   team (build/mac-requirements.txt), before that one of the same name. Every installed app would refuse any
//   other, and its player would have to download the new one by hand. Names of certificates are never printed.
// - The new Mac app itself asks for the team. One that asked for the name of its certificate would refuse
//   everything that is signed with the next one.
// - The new Mac app runs on every macOS that the last one runs on. After a step to a newer Electron it may not,
//   and an app on an older Mac would replace itself with one that can't be opened there.
//
// It exits with an error and says what is wrong. Nothing is changed.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';

const GAME_DIR = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const INSTALLED = '/Applications/Scape.app';

const readYaml = (file) => yaml.load(readFileSync(file, 'utf8'));

/** What is wrong with the files in `dir`, one sentence each; none when an app can update itself with them. */
export function fileProblems(dir, version, publish) {
  const problems = [];
  for (const [name, ending, app] of [
    ['latest-mac.yml', '-mac.zip', process.arch === 'arm64' ? 'mac-arm64/Scape.app/Contents/Resources' : 'mac/Scape.app/Contents/Resources'],
    ['latest.yml', '-win.exe', 'win-unpacked/resources'],
  ]) {
    if (!existsSync(join(dir, name))) {
      problems.push(`${name} is missing.`);
      continue;
    }
    const newest = readYaml(join(dir, name));
    if (newest.version !== version) problems.push(`${name} is for version ${newest.version}, not ${version}.`);
    const files = newest.files ?? [];
    const update = files.find(({ url }) => url.endsWith(`${version}${ending}`));
    if (!update) problems.push(`${name} names no file that ends in ${version}${ending}.`);
    else if (!existsSync(join(dir, `${update.url}.blockmap`))) problems.push(`${update.url}.blockmap is missing.`);
    for (const { url, size, sha512 } of files) {
      const file = join(dir, url);
      if (basename(url) !== url || !existsSync(file)) problems.push(`${name} names ${url}, which is not there.`);
      else if (statSync(file).size !== size || createHash('sha512').update(readFileSync(file)).digest('base64') !== sha512) problems.push(`${url} is not the file that ${name} describes.`);
    }
    const feedFile = join(dir, app, 'app-update.yml');
    const feed = existsSync(feedFile) ? readYaml(feedFile) : {};
    if (!Object.entries(publish).every(([key, value]) => feed[key] === value)) problems.push(`The app in ${app.split('/')[0]} does not look for updates at ${publish.owner}/${publish.repo}.`);
  }
  return problems;
}

/** What an app asks of its updates (Squirrel.Mac, SQRLCodeSignature). It can hold the name of a certificate. */
function askedBy(app) {
  const { stdout } = spawnSync('/usr/bin/codesign', ['-d', '-r-', app], { encoding: 'utf8' });
  const [, asked] = /^(?:# )?designated => (.+)$/m.exec(stdout) ?? [];
  if (!asked) throw new Error(`${app} is not signed.`);
  return asked;
}

/** Whether an app signed as `last` takes `next` for its update. */
export const fitsSignature = (last, next) => spawnSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', `-R=${askedBy(last)}`, next], { stdio: 'ignore' }).status === 0;

/** Whether `app` takes an update that is signed with another certificate of its team. */
export const asksForTeam = (app) => /^anchor apple generic and certificate leaf\[subject\.OU\] = "?\w+"?$/.test(askedBy(app));

const infoOf = (app, key) => spawnSync('/usr/libexec/PlistBuddy', ['-c', `Print :${key}`, join(app, 'Contents', 'Info.plist')], { encoding: 'utf8' }).stdout.trim();
const versionOf = (app) => infoOf(app, 'CFBundleShortVersionString');

/** Whether `next` can be opened on every macOS on which `last` can. */
export const runsWhere = (last, next) => Number.parseFloat(infoOf(next, 'LSMinimumSystemVersion')) <= Number.parseFloat(infoOf(last, 'LSMinimumSystemVersion'));

/** Calls `look` with the last released app: the one installed on this Mac, or else the one in that release's disk image. */
async function withLastApp(version, { owner, repo }, look) {
  if (versionOf(INSTALLED) === version) return look(INSTALLED, `the installed ${version}`);
  const dir = mkdtempSync(join(tmpdir(), 'scape-last-release-'));
  const disk = join(dir, 'disk');
  try {
    const name = `Scape-${version}-mac.dmg`;
    const answer = await fetch(`https://github.com/${owner}/${repo}/releases/download/v${version}/${name}`);
    if (!answer.ok) throw new Error(`The last release's ${name} can't be fetched (${answer.status}).`);
    writeFileSync(join(dir, name), Buffer.from(await answer.arrayBuffer()));
    execFileSync('/usr/bin/hdiutil', ['attach', '-quiet', '-nobrowse', '-readonly', '-mountpoint', disk, join(dir, name)]);
    return look(join(disk, 'Scape.app'), `the released ${version}`);
  } finally {
    spawnSync('/usr/bin/hdiutil', ['detach', '-quiet', disk]);
    rmSync(dir, { recursive: true, force: true });
  }
}

async function main([version, last]) {
  if (!version || !last) throw new Error('usage: check-update.mjs <the new version> <the last released version>');
  const { publish } = JSON.parse(readFileSync(join(GAME_DIR, 'package.json'), 'utf8')).build;
  const dir = join(GAME_DIR, 'release');
  const problems = fileProblems(dir, version, publish);
  const app = join(dir, process.arch === 'arm64' ? 'mac-arm64' : 'mac', 'Scape.app');
  if (!asksForTeam(app)) problems.push('The Mac app asks its updates for more than the same Apple team (build/mac-requirements.txt): with the next certificate it would take none.');
  await withLastApp(last, publish, (lastApp, which) => {
    if (fitsSignature(lastApp, app)) console.log(`The Mac app fits the signature of ${which}.`);
    else problems.push(`The Mac app does not fit the signature of ${which}: no installed app would take it. It must be signed with a certificate of the same Apple team; CSC_NAME in the environment says which one electron-builder takes.`);
    if (!runsWhere(lastApp, app)) problems.push(`The Mac app needs macOS ${infoOf(app, 'LSMinimumSystemVersion')}, ${which} only ${infoOf(lastApp, 'LSMinimumSystemVersion')}: on an older Mac it would replace itself with an app that can't be opened there. Those apps have to be told to stay as they are (minimumSystemVersion in latest-mac.yml) before this can be released.`);
  });
  if (problems.length > 0) throw new Error(problems.join('\n'));
  console.log(`latest-mac.yml and latest.yml fit the files of ${version}.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
