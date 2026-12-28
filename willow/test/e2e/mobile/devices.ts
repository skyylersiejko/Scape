// The mobile browser suite's devices and its look at a screen (scenario E12). Not a test file.
//
// Six emulated devices (isMobile, hasTouch, DPR 2 or 3), each a browser context of its own. A look
// at a screen checks, as the plan asks: nothing scrolls sideways (scrollWidth <= innerWidth), every
// control is 44x44 at least on a touch screen, every input's text is 16 px at least, no text is
// under 11 px, no word and nothing pressable lies under the page's rulebook button, the words on a gold,
// green or salmon button have a contrast of 4.5:1 at least, and saves a picture as
// test-results/mobile/<screen>-<device>.png. What may break a rule is in an allow-list, each entry
// with its reason; the report lists them.
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser, BrowserContext, Page } from 'playwright-core';
import { expect } from 'vitest';
import { installPausedClock } from '../lib/clock.ts';
import { ConsoleCapture } from '../lib/console.ts';
import { TEST_RESULTS_DIR } from '../lib/paths.ts';

export interface Device {
  readonly name: string;
  readonly width: number;
  readonly height: number;
  readonly dpr: number;
}

export const DEVICES: readonly Device[] = [
  { name: 'phone-390x844', width: 390, height: 844, dpr: 3 },
  { name: 'phone-844x390', width: 844, height: 390, dpr: 3 },
  { name: 'phone-360x800', width: 360, height: 800, dpr: 3 },
  { name: 'tablet-768x1024', width: 768, height: 1024, dpr: 2 },
  { name: 'tablet-1024x768', width: 1024, height: 768, dpr: 2 },
  { name: 'tablet-1180x820', width: 1180, height: 820, dpr: 2 },
];

/** A phone's board (GameScreen.ts, SMALL): what holds none of the others. */
export const isPhone = (d: Device): boolean => d.width <= 600 || d.height < 600;
export const isUpright = (d: Device): boolean => d.height > d.width;
/** More phones for that board: a small and a large one on their side, and low ones, as a browser's bars leave them: 280 px is what Chrome leaves on many. */
export const MORE_PHONES: readonly Device[] = [
  { name: 'phone-667x375', width: 667, height: 375, dpr: 2 },
  { name: 'phone-932x430', width: 932, height: 430, dpr: 3 },
  { name: 'phone-844x340', width: 844, height: 340, dpr: 3 },
  { name: 'phone-750x319', width: 750, height: 319, dpr: 3 },
  { name: 'phone-800x280', width: 800, height: 280, dpr: 3 },
  { name: 'phone-390x664', width: 390, height: 664, dpr: 3 },
  { name: 'phone-360x640', width: 360, height: 640, dpr: 3 },
];

/** What a browser's bars leave of a phone, for the pages: what a player came for has to be in sight there too (outOfSight). */
export const LOW_PHONES: readonly Device[] = [
  { name: 'phone-844x340', width: 844, height: 340, dpr: 3 },
  { name: 'phone-667x331', width: 667, height: 331, dpr: 2 },
  { name: 'phone-390x664', width: 390, height: 664, dpr: 3 },
];

/** The desktop sizes the plan keeps as they were (the golden's and the usual laptop's). */
export const DESKTOPS: readonly Device[] = [
  { name: 'desktop-1280x800', width: 1280, height: 800, dpr: 1 },
  { name: 'desktop-1440x900', width: 1440, height: 900, dpr: 1 },
];

export const SHOTS_DIR = process.env.MOBILE_SHOTS_DIR || join(TEST_RESULTS_DIR, 'mobile');
/** MOBILE_SURVEY=1: looks only write down what they find (survey.jsonl beside the pictures). */
const SURVEY = process.env.MOBILE_SURVEY === '1';

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export interface DevicePage {
  readonly context: BrowserContext;
  readonly page: Page;
  readonly console: ConsoleCapture;
  close(): Promise<void>;
}

/**
 * A browser context as the device: its size, pixel ratio, a touch screen and a phone's browser
 * (isMobile) unless it is a desktop. Loopback only (anything else is refused, and shows up as a
 * failed request). With `pausedClock`, nothing time-based runs until the test advances the clock.
 */
export async function openDevice(browser: Browser, device: Device, opts: { pausedClock?: boolean; label?: string } = {}): Promise<DevicePage> {
  const touch = device.dpr > 1;
  const context = await browser.newContext({
    viewport: { width: device.width, height: device.height },
    deviceScaleFactor: device.dpr,
    isMobile: touch,
    hasTouch: touch,
    locale: 'en-US',
    timezoneId: 'UTC',
    serviceWorkers: 'block',
    acceptDownloads: false,
  });
  await context.route((url) => !LOOPBACK.has(url.hostname), (route) => route.abort('blockedbyclient'));
  if (opts.pausedClock) await installPausedClock(context);
  const page = await context.newPage();
  const capture = new ConsoleCapture(page, opts.label ?? device.name);
  return { context, page, console: capture, close: () => context.close().catch(() => {}) };
}

/** A rule a screen may break, and why. */
export interface Exception {
  /** Matched against what the look reports: "<rule> <selector-ish>: <detail>". */
  readonly match: RegExp;
  readonly why: string;
}

/**
 * The plan's exceptions to the sizes, with their reasons. Each is reported; none hides a control
 * that a finger needs and cannot reach another way.
 */
export const EXCEPTIONS: readonly Exception[] = [
  {
    match: /^text card-face /,
    why: 'The print on a card\'s face (its name, power, toughness, cost and counters) stays as small as the '
      + 'card is: retention §6.2 keeps card names from shrinking further but not from being small, and '
      + 'the action sheet\'s "Card details" (touch and hold, or a tap) shows the card whole with its text.',
  },
];

export interface Findings {
  readonly scrollWidth: number;
  readonly innerWidth: number;
  /** "<rule> <element>: <detail>" for every element that breaks a rule. */
  readonly problems: string[];
}

/**
 * Looks at the page as it is (in the page itself): sideways scrolling, controls under 44x44 on a
 * touch screen, inputs under 16 px, text under 11 px, controls and words under the rulebook button, faint
 * words on coloured buttons. Hidden things don't count.
 */
export async function inspect(page: Page): Promise<Findings> {
  return page.evaluate(() => {
    const problems: string[] = [];
    const coarse = matchMedia('(pointer: coarse)').matches;
    // tag#id.class, and for an element without an id the nearest one around it: "strong in #match-offline".
    const name = (node: Element) => {
      const id = node.id ? `#${node.id}` : '';
      const cls = typeof node.className === 'string' && node.className.trim() !== '' ? `.${node.className.trim().split(/\s+/).slice(0, 2).join('.')}` : '';
      const around = node.id ? null : node.parentElement?.closest('[id]');
      return `${node.tagName.toLowerCase()}${id}${cls}${around ? ` in #${around.id}` : ''}`;
    };
    const shown = (node: Element) => {
      const rect = node.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return false;
      for (let at: Element | null = node; at; at = at.parentElement) {
        const style = getComputedStyle(at);
        if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
      }
      // Off screen to the side is a scrolling problem, counted apart; below the fold is fine.
      return rect.right > 0 && rect.left < innerWidth;
    };

    // Controls, and the cards a finger presses on the board and in the hand (a tap plays or opens
    // the action sheet; touch and hold opens it on any card).
    const controls = 'button, a[href], input:not([type="hidden"]), select, textarea, [role="button"], [role="tab"], summary, .game-screen .card[data-id]';
    for (const node of document.querySelectorAll(controls)) {
      if (!shown(node)) continue;
      // A box or a round button is pressed through its label, when it has one.
      const target = node.matches('input[type="checkbox"], input[type="radio"]') ? (node.closest('label') ?? node) : node;
      const rect = target.getBoundingClientRect();
      if (coarse && (rect.width < 43.5 || rect.height < 43.5)) {
        const what = node.matches('.card') ? `card ${node.getAttribute('data-def')}` : `"${(node.textContent ?? '').trim().slice(0, 30)}"`;
        problems.push(`target ${name(node)}: ${Math.round(rect.width)}x${Math.round(rect.height)} ${what}`);
      }
    }
    // The rulebook button stands over whatever a page shows (ui/Rulebook.ts): over nothing that is pressed or read.
    const book = document.querySelector('#btn-rulebook');
    if (book && shown(book)) {
      const at = book.getBoundingClientRect();
      /** Whether a part of `node`, at `rect`, comes next under the button. */
      const under = (node: Element, rect: DOMRect) => {
        const [left, right] = [Math.max(at.left, rect.left), Math.min(at.right, rect.right)];
        const [top, bottom] = [Math.max(at.top, rect.top), Math.min(at.bottom, rect.bottom)];
        if (book.contains(node) || !shown(node) || left >= right || top >= bottom) return false;
        const layers = document.elementsFromPoint((left + right) / 2, (top + bottom) / 2);
        return layers.includes(book) && node.contains(layers[layers.indexOf(book) + 1] ?? null);
      };
      for (const node of document.querySelectorAll(controls)) {
        if (under(node, node.getBoundingClientRect())) problems.push(`under-the-rulebook ${name(node)}`);
      }
      const words = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      const line = document.createRange();
      for (let text = words.nextNode(); text; text = words.nextNode()) {
        const owner = text.parentElement;
        if (!owner || (text.textContent ?? '').trim() === '') continue;
        line.selectNodeContents(text);
        if ([...line.getClientRects()].some((rect) => under(owner, rect))) problems.push(`under-the-rulebook ${name(owner)}: "${(text.textContent ?? '').trim().slice(0, 30)}"`);
      }
    }
    // On gold, green and salmon every word is dark. A disabled button may fade, but not in the Rituals window: what
    // can't be formed now is read there too.
    const pen = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
    const light = (color: string, filter: string) => {
      pen.filter = filter;
      pen.fillStyle = color;
      pen.fillRect(0, 0, 1, 1);
      const [r, g, b] = [...pen.getImageData(0, 0, 1, 1).data].map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05;
    };
    for (const node of document.querySelectorAll('.rituals-menu button, :is(.btn-gold, .btn-green, .btn-danger, .is-player):not(:disabled)')) {
      if (!shown(node)) continue;
      const { backgroundColor, filter, opacity } = getComputedStyle(node);
      for (const words of [node, ...node.querySelectorAll('span, b')]) {
        const contrast = Number(opacity) * light(backgroundColor, filter) / light(getComputedStyle(words).color, filter);
        if (contrast < 4.5) problems.push(`contrast ${name(words)}: ${contrast.toFixed(1)} "${(words.textContent ?? '').trim().slice(0, 30)}"`);
      }
    }
    // 16 px stops iOS zooming into a text field when it takes the focus; a range or a box has no text.
    for (const node of document.querySelectorAll('input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="range"]), textarea, select')) {
      if (!shown(node)) continue;
      const size = parseFloat(getComputedStyle(node).fontSize);
      if (size < 16) problems.push(`input ${name(node)}: ${size}px`);
    }
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const seen = new Set<Element>();
    for (let text = walker.nextNode(); text; text = walker.nextNode()) {
      const owner = text.parentElement;
      if (!owner || seen.has(owner) || (text.textContent ?? '').trim() === '') continue;
      seen.add(owner);
      if (!shown(owner)) continue;
      const size = parseFloat(getComputedStyle(owner).fontSize);
      // A card's own face (its name, numbers and badges) is told apart: see EXCEPTIONS.
      const face = owner.closest('.card') !== null ? 'card-face ' : '';
      // No size at all: a word that isn't shown (the wide board's other phases are squares on a tablet).
      if (size > 0 && size < 11) problems.push(`text ${face}${name(owner)}: ${size}px "${(text.textContent ?? '').trim().slice(0, 30)}"`);
    }
    return { scrollWidth: document.documentElement.scrollWidth, innerWidth, problems };
  });
}

/**
 * What is wrong with where things lie on a phone's board, one line each: a button, a WP badge, the line between the
 * sides, the stack or an online match's own item that lies on a card, a pile or the ritual zone; two of them on one
 * another; a card or one of them that leaves the screen; and one that a finger can't reach. Of each counts what is to
 * be seen of it: the hand of a phone held upright, tucked in, cuts its cards off; sideways every card of it is whole.
 * What the player opens isn't looked at: the list behind the round button, a window, the rules. `handUp`: the hand is
 * up, over the board: its cards.
 */
export async function misplaced(page: Page, { handUp = false } = {}): Promise<string[]> {
  return page.evaluate((up) => {
    const found: string[] = [];
    type Box = { left: number; top: number; right: number; bottom: number };
    const both = (a: Box, b: Box): Box => ({ left: Math.max(a.left, b.left), top: Math.max(a.top, b.top), right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom) });
    const large = (b: Box) => b.right - b.left > 1.5 && b.bottom - b.top > 1.5;
    /** The part of `node` that nothing around it cuts off; null: it isn't to be seen. */
    const seen = (node: Element): Box | null => {
      const { left, top, right, bottom } = node.getBoundingClientRect();
      let box: Box = { left, top, right, bottom };
      for (let at: Element | null = node; at; at = at.parentElement) {
        const style = getComputedStyle(at);
        if (style.display === 'none' || style.visibility === 'hidden') return null;
        if (at !== node && at !== document.documentElement && style.display !== 'contents' && (style.overflowX !== 'visible' || style.overflowY !== 'visible')) box = both(box, at.getBoundingClientRect());
      }
      return large(box) ? box : null;
    };
    const name = (node: Element) => (node.matches('.card[data-id]') ? `${node.getAttribute('data-def')} in ${node.closest('[id]:not(.card)')?.id || node.parentElement?.className}`
      : node.id ? `#${node.id}` : `.${node.classList[0]}`);
    const all = (sel: string) => [...document.querySelectorAll(sel)].filter((node) => !node.closest('.overlay, .rules-tab, .more-list, #match-chat-panel'))
      .flatMap((node) => { const box = seen(node); return box ? [{ node, box, name: name(node) }] : []; });
    const things = all(up ? '.game-info-bar button'
      : '.game-screen button:not(.pile), .my-wp-circle, .opp-wp-circle, .wp-label-opp, .hand-count, .center-phase-text, .center-turn-label, .priority-mine, .priority-theirs, #priority-timer, .game-clock, .what-now, .stack-popup, .rotate-hint, .match-chrome button, .match-chrome-top .match-notice, .match-time-notice, .auto-pass-hint');
    const cards = all(up ? '.hand-area .card' : '.game-screen .card[data-id], .pile, .card-back, #ritual-zone');

    /** The player's game clock is a tag at the foot of their WP. */
    const tag = (a: Element, b: Element) => a.matches('.game-clock[data-clock="mine"]') && b.matches('.my-wp-circle');
    for (const a of things) {
      for (const card of cards) if (!a.node.contains(card.node) && !card.node.contains(a.node) && large(both(a.box, card.box))) found.push(`${a.name} lies on ${card.name}`);
      for (const b of things) if (a !== b && !tag(a.node, b.node) && !tag(b.node, a.node) && !b.node.contains(a.node) && !a.node.contains(b.node) && a.name < b.name && large(both(a.box, b.box))) found.push(`${a.name} and ${b.name} lie on one another`);
    }
    for (const { node, name: what } of [...things, ...cards]) {
      // Upright a card of the hand hangs out of its foot: that far it is tucked in.
      const tucked = innerHeight > innerWidth && node.closest('.hand-area');
      const { left, top, right, bottom } = node.getBoundingClientRect();
      if (left < -1 || top < -1 || right > innerWidth + 1 || (bottom > innerHeight + 1 && !tucked)) found.push(`${what} leaves the screen`);
    }
    // A finger reaches what comes up at some place of it, 12 px wide: in a row whose cards overlap, the part in view.
    // (Landscapes are all one card: of those that stand alike, whichever the finger finds will do, so they are measured as one.)
    const pressed = (node: Element) => node.matches('button, .card[data-id]');
    const alike = (node: Element) => (node.closest('.landscape-zone')
      ? [...node.parentElement!.querySelectorAll('.card[data-id]')].filter((other) => other.matches('.exhausted') === node.matches('.exhausted')) : [node]);
    for (const { node, box, name: what } of [...things, ...cards].filter((a) => pressed(a.node))) {
      const same = alike(node);
      const at = (x: number, y: number) => { const hit = document.elementFromPoint(x, y); return hit !== null && same.some((one) => one.contains(hit)); };
      const [from, to] = same.length > 1 ? [Math.min(...same.map((one) => one.getBoundingClientRect().left)), Math.max(...same.map((one) => one.getBoundingClientRect().right))] : [box.left, box.right];
      let widest = 0;
      for (const part of [.25, .5, .75]) {
        let run = 0;
        for (let x = from + 1; x < to; x += 2) {
          run = at(x, box.top + (box.bottom - box.top) * part) ? run + 2 : 0;
          widest = Math.max(widest, run);
        }
      }
      if (widest < 12) found.push(`${what} can be touched on ${widest} px only`);
    }
    return [...new Set(found)];
  }, handUp);
}

/**
 * What of `selector` isn't whole in sight as the page stands, one line each: cut off by what scrolls around it or by
 * the window, or under something that lies over it. For what a player came to a page for, before anybody scrolls.
 */
export function outOfSight(page: Page, selector: string): Promise<string[]> {
  return page.evaluate((sel) => {
    const nodes = [...document.querySelectorAll(sel)];
    if (nodes.length === 0) return [`${sel} isn't there`];
    return nodes.flatMap((node) => {
      const { left, top, right, bottom } = node.getBoundingClientRect();
      const [width, height] = [Math.round(right - left), Math.round(bottom - top)];
      let [across, down] = [0, 0];
      for (let x = left + 0.5; x < right; x += 1) if (node.contains(document.elementFromPoint(x, (top + bottom) / 2))) across += 1;
      for (let y = top + 0.5; y < bottom; y += 1) if (node.contains(document.elementFromPoint((left + right) / 2, y))) down += 1;
      if (width > 0 && height > 0 && across >= width - 1 && down >= height - 1) return [];
      return [`${node.id ? `#${node.id}` : `.${node.classList[0]}`} "${(node.textContent ?? '').trim().slice(0, 30)}": ${across}x${down} of ${width}x${height} px in sight`];
    });
  }, selector);
}

/** The ways to the rules that a finger reaches on this page: its rulebook button, or the board's own tab or button. */
export function rulesWays(page: Page): Promise<string[]> {
  return page.evaluate(() => [...document.querySelectorAll('#btn-rulebook, #btn-rules, #btn-rules-tab')].filter((node) => {
    const { x, y, width, height } = node.getBoundingClientRect();
    const top = document.elementFromPoint(x + width / 2, y + height / 2);
    return top !== null && node.contains(top);
  }).map((node) => node.id));
}

/** Problems that no exception explains. */
export function unexplained(findings: Findings, extra: readonly Exception[] = []): string[] {
  const rules = [...EXCEPTIONS, ...extra];
  return findings.problems.filter((p) => !rules.some((rule) => rule.match.test(p)));
}

/**
 * A look at a screen on a device: the checks, then the picture. Fails with every unexplained
 * problem listed. `overflowOnly`: only that nothing scrolls sideways (the admin pages, §6.1).
 */
export async function look(page: Page, screen: string, device: Device, extra: readonly Exception[] = [],
  opts: { overflowOnly?: boolean } = {}): Promise<Findings> {
  // A moment for the page to paint (in real time: a paused page clock holds requestAnimationFrame).
  await page.waitForTimeout(150);
  const findings = await inspect(page);
  const problems = opts.overflowOnly ? [] : unexplained(findings, extra);
  mkdirSync(SHOTS_DIR, { recursive: true });
  await page.screenshot({ path: join(SHOTS_DIR, `${screen}-${device.name}.png`) });
  if (SURVEY) {
    // Survey mode (MOBILE_SURVEY=1): write down what each look finds, fail nothing.
    appendFileSync(join(SHOTS_DIR, 'survey.jsonl'), `${JSON.stringify({ screen, device: device.name, ...findings, problems })}\n`);
    return findings;
  }
  expect(findings.scrollWidth, `${screen} on ${device.name}: sideways scrolling`).toBeLessThanOrEqual(findings.innerWidth);
  expect(problems, `${screen} on ${device.name}`).toEqual([]);
  return findings;
}
