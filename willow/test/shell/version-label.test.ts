// The version in the corner (N20.12): tools/versionLabel.ts puts `v` and willow/package.json's version into every
// page that Vite serves or builds, the website's game and the desktop app; src/style.css draws it, and the screens
// leave it room. Where it stands on the screens and what lies under it: the board, lobby and accounts browser suites
// (test/e2e/lib/versionLabel.ts).
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Plugin } from 'vite';
import { expect, it } from 'vitest';
import { gameVersion, versionLabel } from '../../tools/versionLabel';

const read = (file: string) => readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
const VERSION = (JSON.parse(read('package.json')) as { version: string }).version;

it("is the game's own version, in every page, for the eye only", () => {
  expect(gameVersion()).toBe(VERSION);
  const transform = versionLabel().transformIndexHtml as () => unknown;
  expect(transform()).toEqual([{ tag: 'div', attrs: { id: 'app-version', 'aria-hidden': 'true' }, children: `v${VERSION}`, injectTo: 'body' }]);
});

it('refuses a package without a version like 1.4.2', () => {
  const dir = mkdtempSync(join(tmpdir(), 'scape-version-'));
  try {
    for (const version of [undefined, '1.4', 'v1.4.2', '1.4.2-beta']) {
      const file = join(dir, 'package.json');
      writeFileSync(file, JSON.stringify({ version }));
      expect(() => gameVersion(pathToFileURL(file))).toThrow(/no version like 1\.4\.2/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each(['vite.config.ts', 'vite.electron.config.ts'])('is in every build of %s', async (file) => {
  const { default: config } = (await import(`../../${file}`)) as { default: (env: { mode: string; command: string }) => { plugins: Plugin[] } };
  for (const mode of ['production', 'emulator', 'development']) {
    expect(config({ mode, command: 'build' }).plugins.map((plugin) => plugin.name), mode).toContain('scape-version-label');
  }
});

it('stands in yellow pixel letters in the bottom-right corner, over everything, and takes no click', () => {
  const rule = /#app-version \{([^}]*)\}/.exec(read('src/style.css'))?.[1] ?? '';
  expect(rule).toContain('position: fixed; right: calc(8px + env(safe-area-inset-right)); bottom: calc(6px + env(safe-area-inset-bottom)); z-index: 2147483000;');
  expect(rule).toContain("font: 12px/1 'Press Start 2P', monospace; color: var(--neon-gold); text-shadow: 2px 2px 0 #000;");
  expect(rule).toContain('pointer-events: none;');
});

it('has its corner: the room that the screens leave it holds the label', () => {
  const room = Number(/--version-room: (\d+)px;/.exec(read('src/style.css'))?.[1]);
  // 12 px for each letter of Press Start 2P at 12 px, 2 px of shadow, and 8 px to the edge.
  expect(8 + 12 * `v${VERSION}`.length + 2, 'a longer version needs a larger --version-room').toBeLessThanOrEqual(room);
  for (const [file, rule] of [
    ['src/styles/dock.css', 'right: calc(var(--version-room) + 16px + env(safe-area-inset-right))'],
    ['src/styles/board.css', 'padding: 0 var(--version-room) 0 0'],
    ['src/styles/lobby.css', '.lobby-tabs { gap: 0; padding-bottom: 20px;'],
    ['src/styles/picker.css', '@media (max-width: 599.98px) { .ancient-selection-hand { padding-bottom:22px; } }'],
    ['src/style.css', '.game-screen:not(.wide) .game-log { padding-right: var(--version-room); }'],
    ['src/styles/phone.css', 'padding: 0 var(--version-room) 0 var(--edge)'],
  ]) {
    expect(read(file), file).toContain(rule);
  }
});
