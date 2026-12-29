// What is wrong with the parts of a challenge on the page as it is now: runs in the browser (page.evaluate), so it uses
// nothing from outside itself. `touch`: a finger needs 44 px.
export function problems(touch: boolean): string[] {
  const out = new Set<string>();
  const PARTS = '.challenge-popup, .challenge-panel, .challenge-key, .dock-bars, #lobby-matchmaking';
  const rgb = (color: string): number[] => (color.match(/[\d.]+/g) ?? []).map(Number);
  const light = (color: readonly number[]): number => {
    const [r, g, b] = color.map((value) => (value / 255 <= 0.03928 ? value / 255 / 12.92 : ((value / 255 + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  /** The color behind the words; a card has a pattern of its own (challenge.css). */
  const ground = (start: Element): number[] => {
    for (let at: Element | null = start; at; at = at.parentElement) {
      const color = rgb(getComputedStyle(at).backgroundColor);
      if (color.length === 3 || color[3] > 0.9) return color.slice(0, 3);
      if (at.classList.contains('challenge-card')) return [0x21, 0x19, 0x36];
    }
    return [18, 12, 30];
  };
  for (const part of document.querySelectorAll<HTMLElement>(PARTS)) {
    for (const el of [part, ...part.querySelectorAll<HTMLElement>('*')]) {
      const r = el.getBoundingClientRect();
      if (r.width <= 1 || r.height <= 1 || !el.checkVisibility({ visibilityProperty: true })) continue;
      const style = getComputedStyle(el);
      const what = `${el.id ? `#${el.id}` : `.${[...el.classList].join('.')}`} "${(el.textContent ?? '').trim().slice(0, 30)}"`;
      const isButton = el.matches('button');
      if ([...el.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && node.textContent?.trim()) && !el.closest('.challenge-unseen')) {
        if (Number.parseFloat(style.fontSize) < 12) out.add(`words of ${style.fontSize}: ${what}`);
        if (el.scrollWidth > el.clientWidth + 1 && style.overflow !== 'visible' && style.textOverflow !== 'ellipsis') out.add(`cut off: ${what}`);
        if (!el.closest('[aria-disabled="true"], :disabled')) {
          const [x, y] = [light(rgb(style.color).slice(0, 3)), light(ground(el))];
          const contrast = (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
          if (contrast < 4.5) out.add(`contrast of ${contrast.toFixed(1)}: ${what}`);
        }
      }
      if (isButton && touch && (r.width < 43.5 || r.height < 43.5)) out.add(`too small for a finger, ${Math.round(r.width)}x${Math.round(r.height)}: ${what}`);
      if (isButton && el.scrollWidth > el.clientWidth + 1) out.add(`too narrow for its words: ${what}`);
      if (r.right > innerWidth + 0.5 || r.left < -0.5 || (el.closest('.challenge-popup') && r.bottom > innerHeight + 0.5)) out.add(`out of the window: ${what}`);
      if (isButton && el.closest('.challenge-popup')) {
        const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
        if (hit !== el && !el.contains(hit)) out.add(`covered: ${what}`);
      }
    }
  }
  if (document.documentElement.scrollWidth > innerWidth) out.add('the page scrolls sideways');
  return [...out];
}

/** The friends in the list Online who can be challenged: whether "Challenge" and "Friends" stand there, how, and what the name has left. */
export function rows(): Array<{ readonly name: string; readonly keys: string[]; readonly how: 'beside' | 'under' | 'over each other' | ''; readonly nameHas: number }> {
  return [...document.querySelectorAll<HTMLElement>('.lobby-online .lobby-player-row')].filter((row) => row.checkVisibility() && row.querySelector('.challenge-key:not([hidden])')).map((row) => {
    const keys = [...row.querySelectorAll<HTMLElement>('button')].filter((key) => key.checkVisibility());
    const [key, friends] = keys.map((one) => one.getBoundingClientRect());
    const how = !friends ? '' : key.right <= friends.left + 0.5 ? 'beside' : friends.bottom <= key.top + 0.5 ? 'under' : 'over each other';
    return { name: row.querySelector('.lobby-player-name-text')?.textContent ?? '', keys: keys.map((one) => one.innerText.trim().toLowerCase()), how, nameHas: Math.round(row.querySelector('.lobby-player-info')?.getBoundingClientRect().width ?? 0) };
  });
}

/** The words and the keys of Willow's board that can't be seen any more, because the folded clock of an own challenge lies on them. */
export function underClock(): string[] | null {
  const clock = document.querySelector<HTMLElement>('#btn-challenge-waiting');
  if (!clock?.checkVisibility()) return null;
  const c = clock.getBoundingClientRect();
  clock.style.visibility = 'hidden';
  /** Whether `el` would be seen where the two meet: a row that is scrolled away under the board's bar is not. */
  const covers = (r: DOMRect, el: Element): boolean => {
    const [left, right, top, bottom] = [Math.max(r.left, c.left), Math.min(r.right, c.right), Math.max(r.top, c.top), Math.min(r.bottom, c.bottom)];
    if (right - left < 1 || bottom - top < 1) return false;
    const seen = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
    return seen !== null && (seen === el || el.contains(seen));
  };
  const out = new Set<string>();
  const board = document.querySelector('.game-screen')!;
  const walk = document.createTreeWalker(board, NodeFilter.SHOW_TEXT);
  while (walk.nextNode()) {
    const { parentElement: parent, textContent: words } = walk.currentNode;
    const range = document.createRange();
    range.selectNodeContents(walk.currentNode);
    if (words?.trim() && [...range.getClientRects()].some((r) => covers(r, parent!))) out.add(words.trim().slice(0, 30));
  }
  for (const key of board.querySelectorAll('button')) if (covers(key.getBoundingClientRect(), key)) out.add(key.id || key.className);
  clock.style.visibility = '';
  return [...out];
}
