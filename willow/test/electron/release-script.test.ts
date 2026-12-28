import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/** The first part of release.sh, which changes nothing: a small repository, its origin and a `gh`, all in a folder. */

const script = fileURLToPath(new URL('../../../release.sh', import.meta.url));
let dir = '';
let checkout = '';

const put = (name: string, text: string, mode = 0o644) => {
  mkdirSync(dirname(join(dir, name)), { recursive: true });
  writeFileSync(join(dir, name), text, { mode });
};
const git = (...args: string[]) => execFileSync('git', ['-C', checkout, '-c', 'user.name=x', '-c', 'user.email=x@example.com', ...args], { stdio: 'pipe' });
const contract = (protocol: number | null) => put('copy/willow/src/net/contract.ts', protocol === null ? 'export {};\n' : `// …\nexport const PROTOCOL_VERSION = ${protocol};\n`);

/** Master is one commit after v1.5.0. `before` and `now` are the protocol versions of both; `tag` leaves the older one's name out. */
function repository(before: number | null, now: number | null, tag = true): void {
  const origin = join(dir, 'github.com/skyylersiejko/Scape.git');
  mkdirSync(origin, { recursive: true });
  execFileSync('git', ['init', '--quiet', '--bare', '--initial-branch=master', origin]);
  put('copy/.gitignore', 'node_modules/\n.env.live.local\n');
  put('copy/package.json', '{"version":"1.5.0"}');
  put('copy/willow/package.json', '{"version":"1.5.0"}');
  put('copy/src/components/Main/Main.js', '<p> version 1.5.0</p>\n');
  put('copy/src/components/PlayPromo/PlayPromo.js', 'const INSTALLER_VERSION = "1.5.0";\nconst RELEASE_BASE = "https://github.com/skyylersiejko/Scape/releases/download";\n');
  put('copy/willow/.env.live.local', 'VITE_FB_PROJECT_ID=scape-fc6ca\n');
  for (const tool of ['node_modules/.bin/react-scripts', ...['tsc', 'vite', 'electron-builder'].map((name) => `willow/node_modules/.bin/${name}`)]) put(`copy/${tool}`, '#!/bin/sh\n', 0o755);
  copyFileSync(script, join(checkout, 'release.sh'));
  chmodSync(join(checkout, 'release.sh'), 0o755);
  contract(before);
  execFileSync('git', ['init', '--quiet', '--initial-branch=master', checkout]);
  git('remote', 'add', 'origin', origin);
  git('add', '-A');
  git('commit', '--quiet', '-m', 'Release v1.5.0');
  if (tag) git('tag', '-a', 'v1.5.0', '-m', 'Scape v1.5.0');
  contract(now);
  git('add', '-A');
  git('commit', '--quiet', '--allow-empty', '-m', 'Something new');
  git('push', '--quiet', 'origin', 'master', '--tags');
}
/** The latest release on GitHub. */
let latest = 'v1.5.0';
/** What it says, and its exit code. `gh` says yes to everything, and names the latest release. */
function release(...args: string[]): { code: number | null; said: string } {
  put('bin/gh', `#!/bin/sh\n[ "$1 $2" = "release view" ] && echo '${latest}'\nexit 0\n`, 0o755);
  put('notes.md', '- new\n');
  const { status, stdout, stderr } = spawnSync(join(checkout, 'release.sh'), args, { cwd: checkout, encoding: 'utf8', input: '', env: { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}` } });
  return { code: status, said: `${stdout}${stderr}` };
}
const untouched = () => expect([git('status', '--porcelain').toString(), git('log', '-1', '--format=%s').toString().trim()]).toEqual(['', 'Something new']);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'scape-release-script-'));
  checkout = join(dir, 'copy');
  latest = 'v1.5.0';
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe.runIf(process.platform === 'darwin')('release.sh and the protocol version', () => {
  it('says nothing of it when it is the last release\'s', () => {
    repository(9, 9);
    const { code, said } = release('--check', '1.6.0');
    expect([code, said]).toEqual([0, expect.stringMatching(/Preflight OK: v1\.5\.0 -> v1\.6\.0 from \w+/)]);
    expect(said).not.toContain('rotocol');
    untouched();
  });

  it.each<[string, number, boolean, string]>([
    ['goes up', 8, true, '8 -> 9'],
    ['can\'t be compared', 8, false, 'unknown -> 9'],
  ])('%s: it names the runbook, and takes no --deploy', (_what, before, tag, change) => {
    repository(before, 9, tag);
    const runbook = '"A release with a new protocol version" in docs/multiplayer/OPERATIONS.md';
    const looked = release('--check', '1.6.0');
    expect(looked.code).toBe(0);
    expect(looked.said).toContain(`Protocol version ${change}: follow ${runbook}`);
    const deployed = release('1.6.0', '--notes', join(dir, 'notes.md'), '--deploy');
    expect(deployed.code).toBe(1);
    expect(deployed.said).toContain(`protocol version ${change}: no --deploy. The website goes live last, by hand: ${runbook}`);
    untouched();
  });

  it('compares with what the players have: the last version can be one that has a tag and was never published', () => {
    repository(9, 9);
    contract(8);
    git('add', '-A');
    git('commit', '--quiet', '-m', 'as v1.4.2 was');
    git('tag', '-a', 'v1.4.2', '-m', 'Scape v1.4.2');
    git('push', '--quiet', 'origin', 'v1.4.2');
    git('reset', '--quiet', '--hard', 'HEAD~1');
    latest = 'v1.4.2';
    const { code, said } = release('--check', '1.5.1');
    expect(code).toBe(0);
    expect(said).toContain('v1.5.0 was never published: the players have v1.4.2');
    expect(said).toContain('Protocol version 8 -> 9: follow');
    expect(release('1.5.1', '--notes', join(dir, 'notes.md'), '--deploy').said).toContain('protocol version 8 -> 9: no --deploy.');
    untouched();
  });

  it('stops when GitHub does not name its latest release', () => {
    repository(9, 9);
    latest = '';
    expect(release('--check', '1.6.0')).toEqual({ code: 1, said: expect.stringContaining('GitHub does not say which release of skyylersiejko/Scape is its latest') });
  });

  it('stops when it finds no protocol version', () => {
    repository(9, null);
    expect(release('--check', '1.6.0')).toEqual({ code: 1, said: expect.stringContaining('PROTOCOL_VERSION not found') });
  });
});
