// @vitest-environment happy-dom
// The pixel icons: their source (tools/icons/icons.mjs) and the files made from it (npm run icons) for the game
// (public/icons) and the website (../src/res/icons) say the same, and the screen's helpers point at them.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ICONS, PALETTE } from '../../tools/icons/icons.mjs';
import { FOLDERS, outputs } from '../../tools/icons/build.mjs';
import { ICON_NAMES } from '../../src/ui/icon-names';
import { icon, iconEl, iconUrl } from '../../src/ui/icons';

const icons = ICONS as Record<string, { what: string; rows: string[] }>;

describe('the pixel icons', () => {
  it('each is 16 x 16, drawn in the palette, with words that say what it is for', () => {
    for (const [name, { what, rows }] of Object.entries(icons)) {
      expect([name, rows.length, rows.every((r) => r.length === 16)]).toEqual([name, 16, true]);
      expect([name, [...rows.join('')].filter((ch) => ch !== '.' && !(ch in PALETTE))]).toEqual([name, []]);
      expect(what, name).toMatch(/\S/);
    }
  });

  it('the files in both asset folders are what the source makes, and none else: npm run icons after a change', () => {
    const files = outputs() as Map<string, string | Uint8Array>;
    const stale = [...files].filter(([path, content]) => !existsSync(path) || !readFileSync(path).equals(Buffer.from(content)));
    expect(stale.map(([path]) => path)).toEqual([]);
    for (const folder of FOLDERS as string[]) {
      const extra = readdirSync(folder).filter((f) => /\.(svg|png)$/.test(f) && !files.has(join(folder, f)));
      expect(extra).toEqual([]);
    }
  });

  it('the game knows every icon by name, and no name without its icon', () => {
    expect([...ICON_NAMES]).toEqual(Object.keys(icons));
  });
});

describe('icon() and iconEl()', () => {
  it('beside words an icon is only seen; standing alone it says its words', () => {
    expect(icon('yard')).toBe(`<img class="ico" src="${iconUrl('yard')}" width="16" height="16" alt="" aria-hidden="true" draggable="false">`);
    expect(icon('gear', { label: 'Settings', size: 32 })).toContain('class="ico ico-32"');
    expect(icon('gear', { label: 'Set "x" <y>' })).toContain('alt="Set &quot;x&quot; &lt;y&gt;"');
    expect(iconUrl('bolt')).toMatch(/icons\/bolt\.svg$/);
  });

  it('as an element it says the same as the markup', () => {
    const quiet = iconEl('chat');
    expect([quiet.alt, quiet.getAttribute('aria-hidden'), quiet.className, quiet.getAttribute('src')]).toEqual(['', 'true', 'ico', iconUrl('chat')]);
    const said = iconEl('chat', { label: 'Chats', size: 48 });
    expect([said.alt, said.getAttribute('aria-hidden'), said.className, said.width]).toEqual(['Chats', null, 'ico ico-48', 48]);
  });
});
