// The mobile browser suite's devices and its look at a screen (scenario E12). Not a test file.
//
// Six emulated devices (isMobile, hasTouch, DPR 2 or 3), each a browser context of its own. A look
// at a screen checks, as the plan asks: nothing scrolls sideways (scrollWidth <= innerWidth), every
// control is 44x44 at least on a touch screen, every input's text is 16 px at least, no text is
// under 11 px, and saves a picture as test-results/mobile/<screen>-<device>.png. What may break a
// rule is in an allow-list, each entry with its reason; the report lists them.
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
 * touch screen, inputs under 16 px, text under 11 px. Hidden things and things covered by the
 * rotate hint don't count.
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
    // While the rotate hint covers the board, only the hint counts.
    const hint = document.querySelector('.rotate-hint');
    const hintUp = hint !== null && shown(hint);
    const scope = (node: Element) => !hintUp || hint!.contains(node);

    // Controls, and the cards a finger presses on the board and in the hand (a tap plays or opens
    // the action sheet; touch and hold opens it on any card).
    const controls = 'button, a[href], input:not([type="hidden"]), select, textarea, [role="button"], [role="tab"], summary, .game-screen .card[data-id]';
    for (const node of document.querySelectorAll(controls)) {
      if (!shown(node) || !scope(node)) continue;
      // A box or a round button is pressed through its label, when it has one.
      const target = node.matches('input[type="checkbox"], input[type="radio"]') ? (node.closest('label') ?? node) : node;
      const rect = target.getBoundingClientRect();
      if (coarse && (rect.width < 43.5 || rect.height < 43.5)) {
        const what = node.matches('.card') ? `card ${node.getAttribute('data-def')}` : `"${(node.textContent ?? '').trim().slice(0, 30)}"`;
        problems.push(`target ${name(node)}: ${Math.round(rect.width)}x${Math.round(rect.height)} ${what}`);
      }
    }
    // 16 px stops iOS zooming into a text field when it takes the focus; a range or a box has no text.
    for (const node of document.querySelectorAll('input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="range"]), textarea, select')) {
      if (!shown(node) || !scope(node)) continue;
      const size = parseFloat(getComputedStyle(node).fontSize);
      if (size < 16) problems.push(`input ${name(node)}: ${size}px`);
    }
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const seen = new Set<Element>();
    for (let text = walker.nextNode(); text; text = walker.nextNode()) {
      const owner = text.parentElement;
      if (!owner || seen.has(owner) || (text.textContent ?? '').trim() === '') continue;
      seen.add(owner);
      if (!shown(owner) || !scope(owner)) continue;
      const size = parseFloat(getComputedStyle(owner).fontSize);
      // A card's own face (its name, numbers and badges) is told apart: see EXCEPTIONS.
      const face = owner.closest('.card') !== null ? 'card-face ' : '';
      // No size at all: a word that isn't shown (the wide board's other phases are squares on a tablet).
      if (size > 0 && size < 11) problems.push(`text ${face}${name(owner)}: ${size}px "${(text.textContent ?? '').trim().slice(0, 30)}"`);
    }
    return { scrollWidth: document.documentElement.scrollWidth, innerWidth, problems };
  });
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
