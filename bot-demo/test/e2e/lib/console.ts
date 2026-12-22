import type { ConsoleMessage, Page, Request, Response } from 'playwright-core';

export type ConsoleEntryKind = 'console' | 'pageerror' | 'requestfailed' | 'http';

export interface ConsoleEntry {
  kind: ConsoleEntryKind;
  /** Console message type for kind 'console': log, debug, info, warning, error, ... */
  type?: string;
  text: string;
  url?: string;
  /** Label of the page the entry came from ('page', 'alice', 'bob', ...). */
  page: string;
}

/** An entry that is known and accepted. Every rule says why. */
export interface AllowRule {
  id: string;
  why: string;
  kind?: ConsoleEntryKind;
  type?: string;
  text: RegExp;
  url?: RegExp;
}

/**
 * Known console output of the unmodified single-player game on p0/base.
 * Only these may appear without failing `assertNoUnexpectedConsole`. Anything
 * else (console.error, console.warn, an uncaught error, a failed request, an
 * HTTP status >= 400) fails the test. Keep this list short and explain each entry.
 */
export const KNOWN_PREEXISTING: AllowRule[] = [];

/** Console types that never count as problems (the Vite client logs at debug level). */
const QUIET_TYPES = new Set(['log', 'debug', 'info', 'dir', 'dirxml', 'table', 'trace', 'clear',
  'startGroup', 'startGroupCollapsed', 'endGroup', 'count', 'timeEnd', 'profile', 'profileEnd']);

/**
 * A file of the app's own that nobody waits for any more: the page was loaded again while a part of
 * the app, a card's picture or an icon was still on its way, or the picture's row was drawn again. The browser
 * breaks the request off, and asks again where the file is needed. One that is missing answers 404,
 * which counts. The dev server serves the app's files outside bot-demo (the website's rulebook) under /@fs/.
 */
const OWN_FILE = /\/cards\/\w+\.png$|\/icons\/[\w-]+\.svg$|\/bot-demo\/(?:src|assets|node_modules|@fs)\//;
const isCutOff = (e: ConsoleEntry): boolean =>
  e.kind === 'requestfailed' && e.text === 'net::ERR_ABORTED' && OWN_FILE.test(e.url ?? '');

/** True for entries that fail a test unless an allow rule matches them. */
export function isProblem(e: ConsoleEntry): boolean {
  if (isCutOff(e)) return false;
  if (e.kind !== 'console') return true;
  return !QUIET_TYPES.has(e.type ?? '');
}

export function ruleMatches(rule: AllowRule, e: ConsoleEntry): boolean {
  if (rule.kind && rule.kind !== e.kind) return false;
  if (rule.type && rule.type !== e.type) return false;
  if (rule.url && !rule.url.test(e.url ?? '')) return false;
  return rule.text.test(e.text);
}

export function formatEntry(e: ConsoleEntry): string {
  const what = e.kind === 'console' ? `console.${e.type}` : e.kind;
  const where = e.url ? ` (${e.url})` : '';
  return `[${e.page}] ${what}: ${e.text}${where}`;
}

/**
 * Collects everything a page reports: console messages, uncaught errors, failed
 * requests and HTTP errors. Attach it before the first navigation.
 */
export class ConsoleCapture {
  readonly entries: ConsoleEntry[] = [];
  private readonly label: string;

  constructor(page: Page, label = 'page') {
    this.label = label;
    page.on('console', (m: ConsoleMessage) => {
      const loc = m.location();
      this.entries.push({ kind: 'console', type: m.type(), text: m.text(), url: loc.url || undefined, page: this.label });
    });
    page.on('pageerror', (err: Error) => {
      this.entries.push({ kind: 'pageerror', text: String(err.stack || err), page: this.label });
    });
    page.on('requestfailed', (r: Request) => {
      this.entries.push({ kind: 'requestfailed', text: r.failure()?.errorText ?? 'failed', url: r.url(), page: this.label });
    });
    page.on('response', (r: Response) => {
      if (r.status() >= 400) {
        this.entries.push({ kind: 'http', text: `HTTP ${r.status()} ${r.statusText()}`, url: r.url(), page: this.label });
      }
    });
  }

  /** Entries that would fail a test before allow rules are applied. */
  problems(): ConsoleEntry[] {
    return this.entries.filter(isProblem);
  }

  /** Problems no allow rule explains. */
  unexpected(rules: AllowRule[] = KNOWN_PREEXISTING): ConsoleEntry[] {
    return this.problems().filter((e) => !rules.some((r) => ruleMatches(r, e)));
  }

  /** Problems that an allow rule explains, with the rule's id. */
  allowed(rules: AllowRule[] = KNOWN_PREEXISTING): Array<{ entry: ConsoleEntry; rule: string }> {
    const out: Array<{ entry: ConsoleEntry; rule: string }> = [];
    for (const entry of this.problems()) {
      const rule = rules.find((r) => ruleMatches(r, entry));
      if (rule) out.push({ entry, rule: rule.id });
    }
    return out;
  }
}

/** Throws with a readable list when any capture holds an unexplained problem. */
export function assertNoUnexpectedConsole(captures: ConsoleCapture | ConsoleCapture[], rules: AllowRule[] = KNOWN_PREEXISTING): void {
  const list = Array.isArray(captures) ? captures : [captures];
  const bad = list.flatMap((c) => c.unexpected(rules));
  if (bad.length > 0) {
    throw new Error(`Unexpected console output (${bad.length}):\n${bad.map((e) => `  ${formatEntry(e)}`).join('\n')}`);
  }
}
