// The game's version in the bottom-right corner of every screen (N20.12). The owner, 24 Dec 2026: "also version
// number should always be on the bottom right corner in yellow pixel letters". It is bot-demo/package.json's version,
// the installers' own, put into every page that Vite serves or builds (the website's game, the desktop app, the test
// pages), so that it stands from the first paint whatever screen comes. Its look, and the room that the screens leave
// it: src/style.css (#app-version, --version-room).
import { readFileSync } from 'node:fs';
import type { Plugin } from 'vite';

/** The game's version, as in bot-demo/package.json: 1.4.2. */
export function gameVersion(file: URL = new URL('../package.json', import.meta.url)): string {
  const { version } = JSON.parse(readFileSync(file, 'utf8')) as { version?: unknown };
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`bot-demo/package.json has no version like 1.4.2: ${JSON.stringify(version)}`);
  }
  return version;
}

/** Puts the label into every page: `v` and the version, for the eye only (screen readers skip it). */
export function versionLabel(version: string = gameVersion()): Plugin {
  return {
    name: 'scape-version-label',
    transformIndexHtml: () => [{
      tag: 'div',
      attrs: { id: 'app-version', 'aria-hidden': 'true' },
      children: `v${version}`,
      injectTo: 'body',
    }],
  };
}
