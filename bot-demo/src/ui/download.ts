// A file that the game makes and the browser saves.

import { el } from './dom';

/** Hands `text` to the browser as a download. False when the page can't. */
export function download(name: string, text: string, type: string): boolean {
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return false;
  const url = URL.createObjectURL(new Blob([text], { type }));
  try {
    const link = el('a', { attrs: { href: url, download: name, hidden: true } });
    document.body.append(link);
    link.click();
    link.remove();
    return true;
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}
