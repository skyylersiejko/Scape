// npm run icons: makes the icons' files from icons.mjs, for both asset folders. For each icon an SVG (what the game
// and the website show) and a 16 x 16 PNG (for a pixel editor, or anywhere an SVG won't do). Also the list of names
// the game's code knows (src/ui/icon-names.ts) and a page that shows them all (tools/icons/sheet.html). Files of an
// icon that is gone are deleted. test/ui/icons.test.ts checks that everything here matches icons.mjs.
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ICONS } from './icons.mjs';
import { pngOf, svgOf } from './render.mjs';

const BOT_DEMO = join(dirname(fileURLToPath(import.meta.url)), '../..');
/** The game's and the desktop app's icons, and the website's. */
export const FOLDERS = [join(BOT_DEMO, 'public/icons'), join(BOT_DEMO, '../src/res/icons')];
export const NAMES_FILE = join(BOT_DEMO, 'src/ui/icon-names.ts');
export const SHEET_FILE = join(BOT_DEMO, 'tools/icons/sheet.html');

/** Every file this makes, by its path, with its content. */
export function outputs() {
  const files = new Map();
  for (const [name, { rows }] of Object.entries(ICONS)) {
    if (rows.length !== 16 || rows.some((r) => r.length !== 16)) throw new Error(`${name}: not 16 x 16`);
    for (const folder of FOLDERS) {
      files.set(join(folder, `${name}.svg`), svgOf(rows));
      files.set(join(folder, `${name}.png`), pngOf(rows));
    }
  }
  const names = Object.keys(ICONS).map((n) => `  '${n}',`).join('\n');
  files.set(NAMES_FILE, `// Made by tools/icons/build.mjs from tools/icons/icons.mjs (npm run icons): the names of the game's pixel icons,
// whose files are public/icons/<name>.svg and .png.
export const ICON_NAMES = [
${names}
] as const;

export type IconName = (typeof ICON_NAMES)[number];
`);
  files.set(SHEET_FILE, sheet());
  return files;
}

function sheet() {
  const folder = relative(dirname(SHEET_FILE), FOLDERS[0]);
  const cells = Object.entries(ICONS).map(([name, { what }]) => {
    const img = (px) => `<img src="${folder}/${name}.svg" width="${px}" height="${px}" alt="">`;
    return `<figure><div class="dark">${img(16)}${img(32)}${img(48)}</div><div class="light">${img(32)}</div><figcaption><b>${name}</b><br>${what}</figcaption></figure>`;
  });
  return `<!doctype html><meta charset="utf-8"><title>Scape's pixel icons</title>
<!-- Made by tools/icons/build.mjs (npm run icons). -->
<style>
body { margin: 0; padding: 14px; background: #0d0a16; color: #e8e0f5; font: 12px monospace; }
main { display: grid; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); gap: 10px; }
figure { margin: 0; background: #1a1426; border: 2px solid #000; box-shadow: inset 0 0 0 2px #3a2f52; padding: 8px; }
.dark, .light { display: flex; align-items: end; gap: 10px; padding: 8px; }
.dark { background: #120c1e; } .light { background: #e9e2d0; }
img { image-rendering: pixelated; display: block; }
figcaption { margin-top: 6px; line-height: 1.3; color: #b9add2; } figcaption b { color: #fff; font-size: 13px; }
</style>
<main>${cells.join('')}</main>
`;
}

function write() {
  const files = outputs();
  for (const folder of FOLDERS) {
    mkdirSync(folder, { recursive: true });
    for (const file of readdirSync(folder)) {
      if (/\.(svg|png)$/.test(file) && !files.has(join(folder, file))) rmSync(join(folder, file));
    }
  }
  for (const [path, content] of files) {
    if (!existsSync(dirname(path))) mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  console.log(`${Object.keys(ICONS).length} icons, ${files.size} files`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) write();
