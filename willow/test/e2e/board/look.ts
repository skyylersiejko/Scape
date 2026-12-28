// What the board's browser suite (board.e2e.test.ts) asks of every picture of the board.

export interface Asked {
  /** The least width and height of a button, px. */
  button: number;
  /** The least width of a card that can be seen and clicked in a full row, px. Of a landscape half of it: they are all the same card. */
  strip: number;
  /** The smallest text, px. */
  text: number;
}

/**
 * In the page: what is wrong with the board that is on it, one line each; nothing when all is well.
 * Playwright sends this function as text, so it uses nothing from outside its body.
 *
 *  - The page doesn't scroll, and every card of both sides is inside the window, whole. (The player's deck and yard
 *    hang off its foot: their part in the window is asked as a button's.)
 *  - Cards of different zones don't meet. In one zone they may overlap like a fan, each with a strip of its
 *    own in view, over which nothing else lies: that strip is what the pointer finds.
 *  - But for a blocker, which stands in front of its attacker (screens/board/blockers.ts): it may lie over a quarter
 *    of the height of a card in another zone, and over the cards of its own row. Never over a button, whose turn it
 *    is, or another blocker's strip.
 *  - What is around the board (the match's own items, the stack) lies on no card, no button and no number.
 *  - Text is as large as asked, what the buttons and the lines say is not cut off, and buttons are large
 *    enough, apart from each other, and not covered.
 *  - The player's ritual zone, what is over it and what is under it stay in its column, which is as high as the rows
 *    beside it.
 *
 * With a dialog open it asks the dialog alone: its text and its buttons, each of which can be scrolled to.
 */
export function problems(asked: Asked): string[] {
  const out: string[] = [];
  const all = (sel: string, root: ParentNode = document): HTMLElement[] => [...root.querySelectorAll<HTMLElement>(sel)];
  const seen = (el: Element): boolean => {
    if (el.getClientRects().length === 0) return false;
    for (let at: Element | null = el; at; at = at.parentElement) if (Number(getComputedStyle(at).opacity) === 0) return false;
    return getComputedStyle(el).visibility !== 'hidden';
  };
  const box = (el: Element): DOMRect => el.getBoundingClientRect();
  const px = (r: DOMRect): string => `${Math.round(r.left)},${Math.round(r.top)} ${Math.round(r.width)}x${Math.round(r.height)}`;
  const meet = (a: DOMRect, b: DOMRect): boolean =>
    Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1;
  const inside = (r: DOMRect): boolean => r.left >= -0.5 && r.top >= -0.5 && r.right <= innerWidth + 0.5 && r.bottom <= innerHeight + 0.5;
  const what = (el: Element): string => el.id || el.className.toString().split(' ').slice(0, 2).join('.') || el.tagName.toLowerCase();

  const page = document.scrollingElement!;
  if (page.scrollWidth > innerWidth || page.scrollHeight > innerHeight) out.push(`the page scrolls: ${page.scrollWidth}x${page.scrollHeight} in ${innerWidth}x${innerHeight}`);

  const game = document.querySelector('.game-screen')!;
  const dialog = all('.overlay, .turn-popup-overlay', game).filter(seen).at(-1);
  const root = dialog ?? document.body;
  const ZONES = '#opp-landscapes, #opp-being-zone, #my-landscapes, #my-being-zone, #attack-zone, #ritual-zone, #hand-cards, .ancient-col';
  const cards = dialog ? [] : all('.card', game).filter((c) => seen(c) && c.closest(ZONES));
  const zone = (c: Element): Element => c.closest(ZONES)!;
  const card = (c: HTMLElement): string => `${c.dataset.def} in ${what(zone(c))}`;
  const inFront = (c: Element): boolean => c.closest('.being-slot') !== null;
  /** `a` and `b` meet as a blocker and what it stands in front of may. */
  const edgeOnly = (a: Element, b: Element): boolean => {
    if (inFront(a) === inFront(b)) return false;
    const under = box(inFront(a) ? b : a), over = box(inFront(a) ? a : b);
    return Math.min(under.bottom, over.bottom) - Math.max(under.top, over.top) <= under.height / 4;
  };
  for (const c of cards) {
    const r = box(c);
    if (!inside(r)) out.push(`${card(c)} is not whole in the window: ${px(r)}`);
    for (const d of cards) if (zone(c) !== zone(d) && cards.indexOf(c) < cards.indexOf(d) && meet(r, box(d)) && !edgeOnly(c, d)) out.push(`${card(c)} (${px(r)}) meets ${card(d)} (${px(box(d))})`);
    let strip = 0;
    const over = new Set<string>();
    for (let x = Math.ceil(r.left) + 1; x < r.right - 1; x++) {
      const top = document.elementFromPoint(x, r.top + r.height / 2);
      const found = top?.closest('.card') ?? null;
      if (found === c || (found && inFront(found) && !inFront(c))) strip += 1;
      else if (!found || zone(found) !== zone(c)) over.add(top ? what(top) : 'nothing');
    }
    const least = c.dataset.def === 'landscape' && zone(c).id.endsWith('landscapes') ? asked.strip / 2 : asked.strip;
    if (strip < Math.min(least, r.width - 4)) out.push(`${card(c)}: only ${strip} px of it can be seen`);
    if (over.size > 0) out.push(`${card(c)} is covered by ${[...over].join(', ')}`);
  }

  const column = dialog ? null : game.querySelector('.wide .ritual-col');
  if (column) {
    const c = box(column);
    for (const part of all(':scope > *', column).filter(seen)) {
      const r = box(part);
      if (r.top < c.top - 1 || r.bottom > c.bottom + 1) out.push(`${what(part)} (${px(r)}) is out of the ritual column (${px(c)})`);
    }
  }

  const turn = dialog ? null : game.querySelector('.center-turn-label');
  for (const c of cards) if (turn && inFront(c) && meet(box(turn), box(c))) out.push(`${card(c)} is over whose turn it is`);

  const buttons = all('button', root).filter(seen);
  /** The player's deck and yard hang off the window's foot (styles/board.css): what of them is in the window is asked. */
  const inView = (b: Element, r: DOMRect): DOMRect => (b.closest('.my-piles') ? new DOMRect(r.left, r.top, r.width, Math.min(r.bottom, innerHeight) - r.top) : r);
  for (const b of buttons) {
    if (dialog) b.scrollIntoView({ block: 'nearest' });
    const r = inView(b, box(b));
    if (!inside(r)) out.push(`the button ${what(b)} is not whole in the window: ${px(r)}`);
    if (r.width < asked.button || r.height < asked.button) out.push(`the button ${what(b)} is small: ${px(r)}`);
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    if (!top || !b.contains(top)) out.push(`the button ${what(b)} is under ${top ? what(top) : 'nothing'}`);
    for (const c of buttons) if (buttons.indexOf(b) < buttons.indexOf(c) && !b.contains(c) && meet(r, inView(c, box(c)))) out.push(`the buttons ${what(b)} and ${what(c)} meet`);
    for (const c of cards) if (meet(r, box(c))) out.push(`the button ${what(b)} (${px(r)}) is on ${card(c)} (${px(box(c))})`);
  }

  // The stack, and a match's own items: a wrapper is as large as what is in it, so its parts are asked.
  const items = dialog ? [] : [...all('.stack-popup'), ...all('.match-chrome').flatMap((c) => [...c.querySelectorAll<HTMLElement>('.matchchat-toggle, .matchchat-bubble, .auto-pass-chip, .auto-pass-hint, .auto-pass-notice, .match-notice, .match-time-notice, #match-stakes')])]
    .filter((el) => seen(el) && (el.textContent ?? '').trim() !== '');
  const numbers = all('.opp-wp-circle, .opp-hand-cards, .my-wp-circle, .pile-count, .phase-indicator, .center-turn-label, .game-clock', game).filter(seen);
  for (const i of items) {
    const r = box(i);
    if (!inside(r)) out.push(`${what(i)} is not whole in the window: ${px(r)}`);
    for (const n of numbers) if (meet(r, box(n))) out.push(`${what(i)} (${px(r)}) is on ${what(n)} (${px(box(n))})`);
    for (const c of cards) if (meet(r, box(c))) out.push(`${what(i)} (${px(r)}) is on ${card(c)} (${px(box(c))})`);
    for (const b of buttons) if (!i.contains(b) && !b.contains(i) && meet(r, box(b))) out.push(`${what(i)} (${px(r)}) is on the button ${what(b)} (${px(box(b))})`);
    for (const j of items) if (items.indexOf(i) < items.indexOf(j) && !i.contains(j) && !j.contains(i) && meet(r, box(j))) out.push(`${what(i)} (${px(r)}) meets ${what(j)} (${px(box(j))})`);
  }
  // Both game clocks, on no card and no button; and the rope, while it burns: a blocker stands over it, or a tab, but it covers neither.
  for (const t of all('.game-clock', game).filter(seen)) {
    const r = box(t);
    if (!inside(r)) out.push(`${what(t)} is not whole in the window: ${px(r)}`);
    for (const c of cards) if (meet(r, box(c))) out.push(`${what(t)} (${px(r)}) is on ${card(c)} (${px(box(c))})`);
    for (const b of buttons) if (meet(r, box(b))) out.push(`${what(t)} (${px(r)}) is on the button ${what(b)} (${px(box(b))})`);
  }
  for (const rope of all('#rope', game).filter(seen)) {
    rope.style.pointerEvents = 'auto'; // it lets the pointer through: it takes it for this look
    const r = box(rope);
    for (const under of [...cards, ...buttons]) {
      const o = box(under);
      if (!meet(r, o)) continue;
      const hit = document.elementFromPoint((Math.max(r.left, o.left) + Math.min(r.right, o.right)) / 2, (Math.max(r.top, o.top) + Math.min(r.bottom, o.bottom)) / 2);
      if (hit && rope.contains(hit)) out.push(`the rope (${px(r)}) lies over ${cards.includes(under) ? card(under) : what(under)} (${px(o)})`);
    }
    rope.style.pointerEvents = '';
  }

  for (const el of all('*', root)) {
    if (![...el.childNodes].some((n) => n.nodeType === 3 && (n.textContent ?? '').trim() !== '') || !seen(el) || el.closest('script, style')) continue;
    let size = parseFloat(getComputedStyle(el).fontSize);
    for (let at: Element | null = el; at; at = at.parentElement) {
      const t = getComputedStyle(at).transform;
      if (t !== 'none') { const m = new DOMMatrix(t); size *= Math.hypot(m.a, m.b); }
    }
    // Size 0 is text put away on purpose: a phase that is only a square (its name is in its tooltip).
    if (size > 0 && size < asked.text - 0.05) out.push(`the text "${(el.textContent ?? '').trim().slice(0, 30)}" (${what(el)}) is ${size.toFixed(1)} px`);
  }
  for (const el of all('.center-phase-text, .center-turn-label, .center-phase-desc, .action-bar button, .foot-right > button, .phase-step.active, .zone-label, .opp-counts, #priority-timer, .pile-count, .pile-exile, .ritual-hint, .drop-hint, .stack-popup, #match-stakes, .overlay button', root)) {
    if (!seen(el) || el.clientWidth === 0) continue;
    // 2 px: the frame of a button that pulses.
    if (el.scrollWidth > el.clientWidth + 2 || el.scrollHeight > el.clientHeight + 2) out.push(`"${(el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 60)}" (${what(el)}) is cut off: ${el.scrollWidth}x${el.scrollHeight} in ${el.clientWidth}x${el.clientHeight}`);
  }
  return [...new Set(out)];
}
