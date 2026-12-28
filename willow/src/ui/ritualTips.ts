// The tooltips that explain a ritual (the owner, 24 Dec 2026: "on hover over any stack rituals button, the tooltip
// explains the ritual"; "put tool tips on all ritual based buttons (can be turned off in settings. on by default)").
//
// Every element of the board and its windows that makes a ritual or names one carries data-ritual="<its name>": the
// rule book's name ("Knowledge Draw"), or a name the game writes in capitals ("KNOWLEDGE DRAW", "ANCIENT SACRIFICE"). With a
// mouse or a pen on it, or the keyboard's focus, one tooltip stands beside it: the ritual's name, what kind of ritual
// it is, its cards in their order, and the rule book's line, word for word (rulesLookup.ts, the website's rule book); a
// stack ritual also says that it comes after the stack. A touch shows none: the touch is the press.
//
// The setting belongs to this device (RITUAL_TIPS_KEY) and is on until it is switched off in the game's settings.
// Where nothing can be stored it is on.
import { browserStore } from '../net/store';
import { esc } from './escape';
import { icon } from './icons';
import { ENTRIES, STACK_RITUAL, type Entry, type Recipe } from './rulesLookup';
import '../styles/ritualTips.css';

export const RITUAL_TIPS_KEY = 'scape.ritualTips.v1';

/** The tooltips are on: unless the player switched them off on this device. */
export function ritualTipsOn(): boolean {
  try {
    return browserStore()?.getItem(RITUAL_TIPS_KEY) !== 'off';
  } catch {
    return true;
  }
}

/** Switch them on or off on this device. Where nothing can be stored, nothing changes. */
export function setRitualTips(on: boolean): void {
  try {
    if (on) browserStore()?.removeItem(RITUAL_TIPS_KEY);
    else browserStore()?.setItem(RITUAL_TIPS_KEY, 'off');
  } catch {
    // Storage switched off or full: the setting lasts as it is.
  }
}

/** What a tooltip says. */
export interface RitualTip {
  readonly title: string;
  /** What kind of ritual, when it can be made. */
  readonly meta: string;
  readonly recipe: Recipe;
  /** The rule book's line, word for word. */
  readonly text: string;
  /** A stack ritual: it comes after every card of the stack has resolved (protocol 7). */
  readonly afterStack: boolean;
}

/** The game's names of rituals, in its messages and on its buttons, that the rule book has under another. */
const ALIASES: Readonly<Record<string, string>> = {
  'ancient sacrifice': 'Sac Ancient + 2 Lands',
};

/** "Discard 3, draw 1": no ritual of the rule book's, but a line of its own (GENERAL), and a ritual's button in the game. */
export const DISCARD_THREE = 'Discard 3, draw 1';
/** The bar's Rituals button: the player rituals, made in its window. */
export const RITUALS_MENU = 'Rituals';

const fromEntry = (title: string, entry: Entry): RitualTip =>
  ({ title, meta: entry.meta, recipe: entry.recipe, text: entry.text, afterStack: entry.meta === STACK_RITUAL });

/** What the tooltip of `name` says; null: the name is no ritual the game knows. */
export function ritualTip(name: string): RitualTip | null {
  const lower = name.trim().toLowerCase();
  if (lower === DISCARD_THREE.toLowerCase()) {
    const rule = ENTRIES.find(e => e.kind === 'rule' && e.line?.[0] === 'GENERAL' && e.line[1] === 5);
    return rule ? fromEntry(DISCARD_THREE, rule) : null;
  }
  if (lower === RITUALS_MENU.toLowerCase()) {
    return {
      title: RITUALS_MENU, meta: 'Player rituals', recipe: [], afterStack: false,
      text: 'Cultivate, Study, Evolve, Nourish and Sac Ancient + 2 Lands are made in this window, each with its button. '
        + 'It also lists the rituals of the stack and of the ritual zone, and what else the rules let you do.',
    };
  }
  const wanted = ALIASES[lower] ?? name.trim();
  const entry = ENTRIES.find(e => e.kind === 'ritual' && e.title.toLowerCase() === wanted.toLowerCase());
  return entry ? fromEntry(entry.title, entry) : null;
}

/** The ritual a message of the game names at its start, after its sign ("KNOWLEDGE DRAW: each player draws a card!"), if it is one. */
export function ritualOfMessage(message: string): string | null {
  const named = /^\S+\s+([A-Z0-9][-A-Z0-9 +]*?):/.exec(message.trim());
  if (!named) return null;
  const tip = ritualTip(named[1]);
  return tip ? tip.title : null;
}

/** The attributes that give an element its tooltip: in markup, inside its opening tag. `now`: what stands now, first. */
export const ritualAttrs = (name: string, now = ''): string => ` data-ritual="${esc(name)}"${now ? ` data-ritual-now="${esc(now)}"` : ''}`;

/** The tooltip's inside. */
export function ritualTipHtml(tip: RitualTip, now = ''): string {
  // An arrow stands between two cards that follow each other, and "or" alone between two that stand for each other.
  const cards = tip.recipe.map((card, i) => (card === 'or'
    ? '<span class="ritual-tip-or">or</span>'
    : `${i > 0 && tip.recipe[i - 1] !== 'or' ? '<span class="ritual-tip-then">→</span>' : ''}<span class="ritual-tip-card">${icon(card.icon)}${esc(card.words)}</span>`)).join('');
  return `
    <div class="ritual-tip-title">${icon('ritual')} ${esc(tip.title)}</div>
    <div class="ritual-tip-meta">${esc(tip.meta)}</div>
    ${now ? `<div class="ritual-tip-now">${esc(now)}</div>` : ''}
    ${cards ? `<div class="ritual-tip-cards">${cards}</div>` : ''}
    <div class="ritual-tip-text">${esc(tip.text)}</div>
    ${tip.afterStack ? '<div class="ritual-tip-after">It happens after every card of the stack has resolved.</div>' : ''}`;
}

/** A screen's tooltips: `check` after each drawing, `hide` when something else takes the place, `detach` at the end. */
export interface RitualTips {
  check(): void;
  hide(): void;
  detach(): void;
}

/** The space between the element and its tooltip, and between the tooltip and the window's edge. */
const GAP = 8;

/**
 * The tooltips of the elements with data-ritual under `root`, while `isOn()`. One at a time, in the document's body so
 * that no drawing of the screen takes it away. It comes when the pointer moves onto its element, not when the element is
 * drawn under a pointer at rest. It goes when the pointer or the focus leaves, and on Escape. A scroll or
 * a new window size moves it with its element while the mouse or the focus stays there, and takes it away otherwise.
 * When its element is drawn anew, it moves to the new one under a mouse that rests there, and goes otherwise.
 */
export function attachRitualTips(root: HTMLElement, isOn: () => boolean = ritualTipsOn): RitualTips {
  const doc = root.ownerDocument;
  let shown: HTMLElement | null = null;
  let tipEl: HTMLElement | null = null;
  /** Where a mouse or a pen was last seen over the root, and whether the tooltip shown came from it (not the keyboard). */
  let pointer: { x: number; y: number } | null = null;
  let byPointer = false;
  /** The element the mouse is on that has had its tooltip: after Escape it gets none again until the mouse has left it. */
  let visited: HTMLElement | null = null;

  const hide = (): void => {
    shown?.removeAttribute('aria-describedby');
    shown = null;
    tipEl?.remove();
    tipEl = null;
  };

  /** The window's size, as far as the document knows it. */
  const view = (): { width: number; height: number } =>
    ({ width: doc.defaultView?.innerWidth ?? 0, height: doc.defaultView?.innerHeight ?? 0 });

  /** The tooltip over its element where there is room, else under it; never past the window's edges. */
  const place = (target: HTMLElement): void => {
    if (!tipEl) return;
    const at = target.getBoundingClientRect();
    const size = tipEl.getBoundingClientRect();
    const { width, height } = view();
    const above = at.top - size.height - GAP;
    const top = above >= GAP ? above : Math.min(at.bottom + GAP, Math.max(GAP, height - size.height - GAP));
    const left = Math.min(Math.max(GAP, at.left + at.width / 2 - size.width / 2), Math.max(GAP, width - size.width - GAP));
    tipEl.style.top = `${Math.round(top)}px`;
    tipEl.style.left = `${Math.round(left)}px`;
  };

  const show = (target: HTMLElement, fromPointer: boolean): void => {
    const tip = isOn() ? ritualTip(target.dataset.ritual ?? '') : null;
    if (!tip) {
      hide();
      return;
    }
    byPointer = fromPointer;
    if (shown === target && tipEl) return;
    hide();
    tipEl = doc.createElement('div');
    tipEl.id = 'ritual-tip';
    tipEl.className = 'ritual-tip';
    tipEl.setAttribute('role', 'tooltip');
    tipEl.innerHTML = ritualTipHtml(tip, target.dataset.ritualNow ?? '');
    tipEl.style.visibility = 'hidden';
    doc.body.appendChild(tipEl);
    place(target);
    tipEl.style.visibility = '';
    shown = target;
    target.setAttribute('aria-describedby', 'ritual-tip');
  };

  const named = (node: EventTarget | null): HTMLElement | null =>
    node instanceof Element ? node.closest<HTMLElement>('[data-ritual]') : null;
  const keyboard = (el: HTMLElement): boolean => {
    try {
      return el.matches(':focus-visible');
    } catch {
      return true; // a browser without :focus-visible: every focus
    }
  };

  /**
   * The mouse on an element: its tooltip, once the mouse has moved there. A window that opens under a mouse at rest
   * has its own words to read, and a tooltip would lie over them.
   */
  const onPointer = (e: PointerEvent): void => {
    if (e.pointerType === 'touch') return;
    const rests = pointer !== null && pointer.x === e.clientX && pointer.y === e.clientY;
    pointer = { x: e.clientX, y: e.clientY };
    const target = named(e.target);
    if (rests || target === visited) return;
    visited = target;
    if (target && root.contains(target)) show(target, true);
  };
  const onOut = (e: PointerEvent): void => {
    const left = named(e.target);
    if (!left || (e.relatedTarget instanceof Node && left.contains(e.relatedTarget))) return;
    if (left === visited) visited = null;
    if (left === shown) hide();
  };
  const onFocusIn = (e: FocusEvent): void => {
    const target = named(e.target);
    if (target && root.contains(target) && keyboard(target)) show(target, false);
  };
  const onFocusOut = (e: FocusEvent): void => {
    if (shown && named(e.target) === shown) hide();
  };
  const onKey = (e: KeyboardEvent): void => {
    if (e.key !== 'Escape' || !shown) return;
    hide();
    e.preventDefault(); // this Escape was for the tooltip: the window under it stays
  };
  /** A scroll or a new window size: the tooltip moves with its element while the mouse or the focus stays on it. */
  const onShift = (): void => {
    if (!shown) return;
    const at = shown.getBoundingClientRect();
    const { width, height } = view();
    const stays = byPointer
      ? pointer !== null && named(doc.elementFromPoint(pointer.x, pointer.y)) === shown
      : doc.activeElement === shown && at.bottom > 0 && at.top < height && at.right > 0 && at.left < width;
    if (stays) place(shown);
    else hide();
  };

  root.addEventListener('pointerover', onPointer);
  root.addEventListener('pointermove', onPointer, { passive: true });
  root.addEventListener('pointerout', onOut);
  root.addEventListener('focusin', onFocusIn);
  root.addEventListener('focusout', onFocusOut);
  doc.addEventListener('keydown', onKey);
  doc.defaultView?.addEventListener('scroll', onShift, true);
  doc.defaultView?.addEventListener('resize', onShift);

  return {
    check: () => {
      if (!shown) return;
      if (!isOn()) {
        hide();
        return;
      }
      if (shown.isConnected) return;
      // Drawn anew: where the mouse still rests on the same ritual's element, the tooltip moves to it; else it goes.
      const under = byPointer && pointer ? named(doc.elementFromPoint(pointer.x, pointer.y)) : null;
      if (under && root.contains(under) && under.dataset.ritual === shown.dataset.ritual) show(under, true);
      else hide();
    },
    hide,
    detach: () => {
      hide();
      root.removeEventListener('pointerover', onPointer);
      root.removeEventListener('pointermove', onPointer);
      root.removeEventListener('pointerout', onOut);
      root.removeEventListener('focusin', onFocusIn);
      root.removeEventListener('focusout', onFocusOut);
      doc.removeEventListener('keydown', onKey);
      doc.defaultView?.removeEventListener('scroll', onShift, true);
      doc.defaultView?.removeEventListener('resize', onShift);
    },
  };
}
