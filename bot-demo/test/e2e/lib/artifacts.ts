import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from 'playwright-core';
import { TEST_RESULTS_DIR } from './paths.ts';
import { formatEntry, type ConsoleCapture } from './console.ts';

/** `test-results/<name>/`, created on demand. Names are reduced to [A-Za-z0-9._-]. */
export function resultsDir(name: string): string {
  const dir = join(TEST_RESULTS_DIR, name.replace(/[^A-Za-z0-9._-]+/g, '-'));
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Save what is needed to debug a failure: a full-page screenshot, the DOM, the
 * console capture and any extra JSON. Never throws (a closed page just yields
 * fewer files). Returns the folder.
 */
export async function saveFailureArtifacts(
  page: Page | null,
  name: string,
  extra: { console?: ConsoleCapture | ConsoleCapture[]; json?: Record<string, unknown>; error?: unknown } = {},
): Promise<string> {
  const dir = resultsDir(name);
  if (page && !page.isClosed()) {
    await page.screenshot({ path: join(dir, 'screenshot.png'), fullPage: true, timeout: 10_000 }).catch(() => {});
    const html = await page.content().catch(() => null);
    if (html) writeFileSync(join(dir, 'page.html'), html);
  }
  const captures = extra.console ? (Array.isArray(extra.console) ? extra.console : [extra.console]) : [];
  if (captures.length > 0) {
    const lines = captures.flatMap((c) => c.entries.map(formatEntry));
    writeFileSync(join(dir, 'console.txt'), lines.join('\n') + '\n');
  }
  if (extra.json) {
    for (const [key, value] of Object.entries(extra.json)) {
      writeFileSync(join(dir, `${key.replace(/[^A-Za-z0-9._-]+/g, '-')}.json`), JSON.stringify(value, null, 2) + '\n');
    }
  }
  if (extra.error !== undefined) {
    const err = extra.error as Error;
    writeFileSync(join(dir, 'error.txt'), `${err?.stack ?? String(extra.error)}\n`);
  }
  return dir;
}
