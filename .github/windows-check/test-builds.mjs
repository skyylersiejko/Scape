// Two versions of the desktop app for the update check, 0.0.1 and 0.0.2: made by electron-builder with the project's
// own settings and one difference, the feed. They look for updates on their own machine (feed.mjs), never on GitHub.
// Run in willow/, once `vite build --config vite.electron.config.ts` has made the page.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const { build } = JSON.parse(readFileSync('package.json', 'utf8'));
for (const version of ['0.0.1', '0.0.2']) {
  const config = {
    ...build,
    extraMetadata: { version },
    directories: { output: `release/${version}` },
    publish: { provider: 'generic', url: 'http://127.0.0.1:48261', useMultipleRangeRequest: false }, // as with GitHub, one range at a time
  };
  writeFileSync('release-check.json', JSON.stringify(config));
  execFileSync(process.execPath, ['node_modules/electron-builder/cli.js', '--config', 'release-check.json', '--win', '--x64', '--publish', 'never'], { stdio: 'inherit' });
}
