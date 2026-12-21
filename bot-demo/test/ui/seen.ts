// What a player sees of an element: its text, with each pixel icon (ui/icons.ts) as [its name], so that a test
// says which sign stands where: "[bolt] Pass Priority", "[yard] 3".

/** The icon an <img> of the game shows, by its file's name; null: none of the game's icons. */
export function iconOf(img: Element): string | null {
  if (img.tagName !== 'IMG' || !img.classList.contains('ico')) return null;
  return img.getAttribute('src')?.match(/icons\/([\w-]+)\.svg$/)?.[1] ?? null;
}

/** The element's text, each icon in it as [its name]. */
export function seen(node: Node | null | undefined): string {
  if (!node) return '';
  if (node.nodeType === 3) return node.textContent ?? '';
  const name = node.nodeType === 1 ? iconOf(node as Element) : null;
  if (name) return `[${name}]`;
  return [...node.childNodes].map(seen).join('');
}

/** The same for markup. */
export function seenIn(html: string): string {
  const box = document.createElement('div');
  box.innerHTML = html;
  return seen(box);
}
