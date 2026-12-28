// The game's pixel icons (tools/icons/icons.mjs; the files in public/icons), as the screen shows them: a picture
// beside words, never an emoji. An icon is 16 px; a sign that stands alone over a dialog is 32 or 48. Next to its
// words it is only seen; standing for words that are not written beside it, it says them to a screen reader.
import { el } from './dom';
import { esc } from './escape';
import type { IconName } from './icon-names';

export type { IconName };
export type IconSize = 16 | 32 | 48;

export interface IconOptions {
  /** Its words, when none are written beside it (a button that is only the icon). */
  readonly label?: string;
  readonly size?: IconSize;
}

/** The icon's picture: next to the page in a browser, inside the desktop app. */
export const iconUrl = (name: IconName): string => `${import.meta.env.BASE_URL}icons/${name}.svg`;

const classOf = (size: IconSize): string => (size === 16 ? 'ico' : `ico ico-${size}`);

/** The icon as markup, for the screens written as HTML. */
export function icon(name: IconName, { label, size = 16 }: IconOptions = {}): string {
  const words = label ? `alt="${esc(label)}"` : 'alt="" aria-hidden="true"';
  return `<img class="${classOf(size)}" src="${iconUrl(name)}" width="${size}" height="${size}" ${words} draggable="false">`;
}

/** The icon as an element, for the screens built with el(). */
export function iconEl(name: IconName, { label, size = 16 }: IconOptions = {}): HTMLImageElement {
  return el('img', {
    class: classOf(size),
    attrs: { src: iconUrl(name), width: size, height: size, alt: label ?? '', 'aria-hidden': label ? null : 'true', draggable: 'false' },
  });
}
