// A list on the page whose rows stay where they are while it changes: the chat dock's lists, the friends and who is online.

/**
 * Keeps `list`'s children in the order of `items`, one element per key: an element that is there
 * stays (and with it the keyboard), a new one is made, one that has gone is taken out.
 */
export function syncList<T>(list: HTMLElement, items: readonly T[], key: (item: T) => string, make: (item: T) => HTMLElement, fill: (row: HTMLElement, item: T) => void): void {
  const stay = new Set(items.map(key));
  const old = new Map<string, HTMLElement>();
  for (const child of [...list.children] as HTMLElement[]) {
    const id = child.dataset.key;
    if (id === undefined) continue;
    if (stay.has(id)) old.set(id, child);
    else child.remove(); // before the others are looked at: moved over it, they would lose the press that is on them
  }
  let before: Element | null = list.firstElementChild;
  for (const item of items) {
    const id = key(item);
    let row = old.get(id);
    if (!row) {
      row = make(item);
      row.dataset.key = id;
    }
    fill(row, item);
    if (row !== before) list.insertBefore(row, before);
    else before = before.nextElementSibling;
  }
}
