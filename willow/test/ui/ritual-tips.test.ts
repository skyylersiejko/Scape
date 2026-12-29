// @vitest-environment happy-dom
// The ritual tooltips (ui/ritualTips.ts; the owner, 24 Dec 2026: "put tool tips on all ritual based buttons (can be
// turned off in settings. on by default)"). Every name the game uses for a ritual finds the rule book's entry; a stack
// ritual says that it comes after the stack; the tooltip shows on a mouse's hover and the keyboard's focus, never on a
// touch, and only while the setting is on, which is this device's and on until switched off.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RITUAL_RECIPES, TWO_FOR_A_CARD } from '../../src/game/engine';
import { RITUALS } from '../../src/screens/board/popups';
import {
  DISCARD_THREE, RITUALS_MENU, RITUAL_TIPS_KEY, attachRitualTips, ritualAttrs, ritualOfMessage, ritualTip, ritualTipsOn, setRitualTips,
} from '../../src/ui/ritualTips';
import { ENTRIES, OTHER_RITUALS } from '../../src/ui/rulesLookup';

/** Every ritual message the engine raises, one of each kind, as it writes them (engine.ts). */
const MESSAGES: ReadonlyArray<readonly [message: string, ritual: string]> = [
  ['🔥 IGNITE SURGE: p1 chooses a target for an Ignite that deals 3.', 'Ignite Surge'],
  ['🔥 PRIMAL IGNITE: p1 chooses a target for an Ignite that deals 3.', 'Primal Ignite'],
  ['🔥 THREE OF A NAME: the Insect aimed at takes no damage, and the 2 others beside it take 2 each.', 'Three of a Name'],
  ['🦅 FLOCK CONTROL: p1 chooses which being of the other side to take.', 'Flock Control'],
  ['🚫 VOID CANCEL: p2 loses the whole yard: it is exiled.', 'Void Cancel'],
  ['⚡ DOUBLE CANCEL SPIKE: both Cancels are free, and the Spike deals 2 more.', 'Double Cancel Spike'],
  ['⭐ POWER SUMMON: p1 gets a 2/2 Merfolk.', 'Power Summon'],
  ['🔥 FLAME WAVE: p2 loses a landscape.', 'Flame Wave'],
  ['⚡ STORM FLYER: p1 gets a 3/1 flyer.', 'Storm Flyer'],
  ['🌀 ANCIENT STASIS: a Grow from each player, so neither of the two brings a new Ancient.', 'Ancient Stasis'],
  ['📖 KNOWLEDGE DRAW: each player draws a card.', 'Knowledge Draw'],
  ['🌱 CULTIVATE: p1 gets Merfolk back from the yard, exhausted.', 'Cultivate'],
  ['📚 STUDY: p1 takes 2 damage for casting Ignite from the yard. The card leaves the game afterwards.', 'Study'],
  ['🌀 EVOLVE: p1 pays 3 WP, and a landscape becomes a 3/1 being.', 'Evolve'],
  ['🌿 NOURISH: p1 gives up Merfolk for a landscape from the yard.', 'Nourish'],
  ['💀 LAST BREATH: p1 has 1 WP now and no yard: it is exiled. Nothing deals damage for the rest of this turn.', 'Last Breath'],
  ['🌟 ANCIENT SACRIFICE: p1 draws three cards, then one card goes to the yard.', 'Sac Ancient + 2 Lands'],
  ['⚔ STACK WAR: p2 draws a card for playing the last card.', 'Stack War'],
  ['🌿 TWO FOR A CARD: p1 gave up two of the same name (Insect) and drew a card.', TWO_FOR_A_CARD],
];

let tips: ReturnType<typeof attachRitualTips> | null = null;

beforeEach(() => {
  localStorage.clear();
  document.body.innerHTML = '';
});

afterEach(() => {
  tips?.detach();
  tips = null;
  vi.restoreAllMocks();
});

describe('what each tooltip says', () => {
  it('every name the game uses for a ritual finds the rule book: the engine\'s, the windows\', the buttons\'', () => {
    const names = [
      ...RITUAL_RECIPES.map(r => r.name), ...OTHER_RITUALS.map(r => r.name), ...RITUALS.map(r => r.name),
      TWO_FOR_A_CARD, DISCARD_THREE, RITUALS_MENU,
    ];
    expect(names.filter(name => ritualTip(name) === null)).toEqual([]);
    expect(ritualTip('Not a ritual')).toBeNull();
  });

  it("a ritual's line is the rule book's, word for word; only a stack ritual says that it comes after the stack", () => {
    for (const entry of ENTRIES.filter(e => e.kind === 'ritual')) {
      const tip = ritualTip(entry.title)!;
      expect(tip.text, entry.title).toBe(entry.text);
      expect(tip.recipe, entry.title).toEqual(entry.recipe);
      expect(tip.afterStack, entry.title).toBe(RITUAL_RECIPES.some(r => r.name === entry.title && r.where === 'stack'));
    }
    expect(ritualTip('KNOWLEDGE DRAW')?.title).toBe('Knowledge Draw');
    expect(ritualTip(DISCARD_THREE)?.text).toBe("Whenever you have priority, on either player's turn, you may discard 3 cards and draw a card.");
  });

  it('the ritual a message of the game names at its start, if it names one', () => {
    for (const [message, ritual] of MESSAGES) expect(ritualOfMessage(message), message).toBe(ritual);
    expect(ritualOfMessage('⚡ p1 hit 0 WP: the stack is emptied (1 card to the yard).')).toBeNull();
    expect(ritualOfMessage('Cancel resolved.')).toBeNull();
  });

  it('the attributes are text', () => {
    expect(ritualAttrs('Knowledge Draw')).toBe(' data-ritual="Knowledge Draw"');
    expect(ritualAttrs('<b>', 'On the way: 1 of 4')).toBe(' data-ritual="&lt;b&gt;" data-ritual-now="On the way: 1 of 4"');
  });
});

describe('the setting', () => {
  it('is on until it is switched off on this device, and on again when switched on', () => {
    expect(ritualTipsOn()).toBe(true);
    setRitualTips(false);
    expect([ritualTipsOn(), localStorage.getItem(RITUAL_TIPS_KEY)]).toEqual([false, 'off']);
    setRitualTips(true);
    expect([ritualTipsOn(), localStorage.getItem(RITUAL_TIPS_KEY)]).toEqual([true, null]);
  });
});

describe('when it shows', () => {
  /** A root with a ritual's button and a plain one. */
  function board(): { root: HTMLElement; form: HTMLElement; plain: HTMLElement } {
    const root = document.createElement('div');
    root.innerHTML = `<button id="form"${ritualAttrs('Knowledge Draw', 'On the way: 1 of 2')}><span class="inner">Form</span></button><button id="plain">Other</button>`;
    document.body.appendChild(root);
    return { root, form: root.querySelector<HTMLElement>('#form')!, plain: root.querySelector<HTMLElement>('#plain')! };
  }
  /** A pointer that has moved: every event at a new place. */
  let x = 0;
  const pointer = (el: Element, type: 'pointerover' | 'pointermove' | 'pointerout', pointerType = 'mouse', relatedTarget: Element | null = null) =>
    el.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType, relatedTarget, clientX: ++x }));
  /** Something drawn under the pointer where it rests: the browser says "over", and the place is the last one. */
  const drawnUnder = (el: Element) => el.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse', clientX: x }));
  const shown = (): string | null => document.querySelector('#ritual-tip')?.textContent?.replace(/\s+/g, ' ').trim() ?? null;

  it('a mouse on it: the tooltip, with what stands now first; it goes when the mouse leaves', () => {
    const { root, form, plain } = board();
    tips = attachRitualTips(root);
    pointer(form.querySelector('.inner')!, 'pointerover');
    expect(shown()).toBe("Knowledge Draw Stack ritual · on either player's turn On the way: 1 of 2 Grow→Cancel "
      + 'Grow, Cancel: each player draws a card, also when the Cancel counters that Grow. It happens after every card of the stack has resolved.');
    expect(form.getAttribute('aria-describedby')).toBe('ritual-tip');
    // Within the element it stays; out of it, it goes.
    pointer(form.querySelector('.inner')!, 'pointerout', 'mouse', form);
    expect(shown()).not.toBeNull();
    pointer(form, 'pointerout', 'mouse', plain);
    expect(shown()).toBeNull();
    expect(form.hasAttribute('aria-describedby')).toBe(false);
  });

  it('drawn under a mouse at rest it shows none, until the mouse moves on it', () => {
    const { root, form, plain } = board();
    tips = attachRitualTips(root);
    pointer(plain, 'pointermove');
    drawnUnder(form);
    expect(shown(), 'a window opened under the mouse').toBeNull();
    pointer(form, 'pointermove');
    expect(shown()).toContain('Knowledge Draw');
  });

  it('Escape takes it away until the mouse has left and comes back', () => {
    const { root, form, plain } = board();
    tips = attachRitualTips(root);
    pointer(form, 'pointerover');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    pointer(form, 'pointermove');
    expect(shown(), 'the mouse moves on it').toBeNull();
    pointer(form, 'pointerout', 'mouse', plain);
    pointer(form, 'pointerover');
    expect(shown()).toContain('Knowledge Draw');
  });

  it('the Escape that takes it away is spent, so that a window under it stays; the next one is free', () => {
    const { root, form } = board();
    tips = attachRitualTips(root);
    pointer(form, 'pointerover');
    const isFree = () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect([isFree(), isFree()]).toEqual([false, true]);
  });

  it('a touch shows none: the touch is the press', () => {
    const { root, form } = board();
    tips = attachRitualTips(root);
    pointer(form, 'pointerover', 'touch');
    expect(shown()).toBeNull();
  });

  it("the keyboard's focus shows it; Escape, or the focus leaving, takes it away", () => {
    const { root, form, plain } = board();
    tips = attachRitualTips(root);
    form.matches = (sel: string) => sel === ':focus-visible' || Element.prototype.matches.call(form, sel);
    form.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    expect(shown()).toContain('Knowledge Draw');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(shown()).toBeNull();
    form.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    form.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: plain }));
    expect(shown()).toBeNull();
  });

  it('a scroll moves it with its element while the mouse or the focus stays there, and takes it away otherwise', () => {
    const { root, form, plain } = board();
    tips = attachRitualTips(root);
    let rect = new DOMRect(100, 300, 80, 30);
    form.getBoundingClientRect = () => rect;
    let under: Element | null = form.querySelector('.inner');
    vi.spyOn(document, 'elementFromPoint').mockImplementation(() => under);
    const top = () => document.querySelector<HTMLElement>('#ritual-tip')?.style.top ?? null;

    pointer(form, 'pointerover');
    const first = top();
    rect = new DOMRect(100, 200, 80, 30);
    window.dispatchEvent(new Event('scroll'));
    expect(shown(), 'still under the mouse').not.toBeNull();
    expect([first, top()], 'moved with its element').toEqual(['292px', '192px']);
    under = plain;
    window.dispatchEvent(new Event('scroll'));
    expect(shown(), 'another element under the mouse now').toBeNull();

    // The keyboard's: while its element has the focus and is in view.
    form.matches = (sel: string) => sel === ':focus-visible' || Element.prototype.matches.call(form, sel);
    form.focus();
    form.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    expect(document.activeElement).toBe(form);
    window.dispatchEvent(new Event('resize'));
    expect(shown(), 'focused and in view').not.toBeNull();
    rect = new DOMRect(100, -100, 80, 30);
    window.dispatchEvent(new Event('scroll'));
    expect(shown(), 'scrolled out of view').toBeNull();
  });

  it('drawn anew under a mouse that rests on it, it moves to the new element; under the keyboard, or elsewhere, it goes', () => {
    const { root } = board();
    tips = attachRitualTips(root);
    const html = root.innerHTML;
    const redraw = () => {
      root.innerHTML = html;
      return { form: root.querySelector<HTMLElement>('#form')!, plain: root.querySelector<HTMLElement>('#plain')! };
    };
    let under: Element | null = null;
    vi.spyOn(document, 'elementFromPoint').mockImplementation(() => under);

    pointer(root.querySelector('#form')!, 'pointerover');
    let now = redraw();
    under = now.form.querySelector('.inner');
    tips.check();
    expect(shown()).toContain('Knowledge Draw');
    expect(now.form.getAttribute('aria-describedby'), 'the new element is the one described').toBe('ritual-tip');

    now = redraw();
    under = now.plain;
    tips.check();
    expect(shown(), 'the mouse is on another element now').toBeNull();

    now.form.matches = (sel: string) => sel === ':focus-visible' || Element.prototype.matches.call(now.form, sel);
    now.form.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    expect(shown()).toContain('Knowledge Draw');
    const again = redraw();
    under = again.form;
    tips.check();
    expect(shown(), 'a focus does not survive the drawing').toBeNull();
  });

  it('with the setting off, none; drawn away, it goes with its element; detached, nothing listens', () => {
    const { root, form } = board();
    let on = false;
    tips = attachRitualTips(root, () => on);
    pointer(form, 'pointerover');
    expect(shown()).toBeNull();
    on = true;
    pointer(form, 'pointerout');
    pointer(form, 'pointerover');
    expect(shown()).not.toBeNull();
    root.innerHTML = '';
    tips.check();
    expect(shown()).toBeNull();
    const again = board();
    tips.detach();
    pointer(again.form, 'pointerover');
    expect(shown()).toBeNull();
  });
});
