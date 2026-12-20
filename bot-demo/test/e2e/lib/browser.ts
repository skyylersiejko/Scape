import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { advance, DEFAULT_CLOCK_START, installPausedClock } from './clock.ts';
import { ConsoleCapture } from './console.ts';
import { installDeterminism, resolveDeterminism, type DeterminismOptions, type ResolvedDeterminism } from './determinism.ts';

export interface LaunchOptions {
  /** Default true. `E2E_HEADED=1` (see env.ts) is the usual way to turn it off. */
  headless?: boolean;
  slowMo?: number;
}

/**
 * Launch the installed Google Chrome through playwright-core (no browser
 * downloads). Close it in a `finally`.
 */
export async function launchChrome(opts: LaunchOptions = {}): Promise<Browser> {
  return chromium.launch({ channel: 'chrome', headless: opts.headless ?? true, slowMo: opts.slowMo });
}

export interface NetworkOptions {
  /** Hostnames served normally. Default: 127.0.0.1, localhost, [::1]. */
  allowHosts?: string[];
  /**
   * Answer fonts.googleapis.com with an empty stylesheet. The game ships its two
   * fonts in public/fonts since p1-mobile and asks Google for nothing; the stub
   * stays so that a stray request there is answered at once. Default true.
   */
  stubGoogleFonts?: boolean;
  /**
   * Abort requests to every other host. Default true: a new external dependency
   * then shows up as a 'requestfailed' console entry and fails the run.
   */
  blockOtherHosts?: boolean;
}

export interface E2EContextOptions {
  /** Seeded Math.random / crypto. `false` leaves them alone. Default: DEFAULT_SEED, all three APIs. */
  determinism?: DeterminismOptions | false;
  /** Paused fake clock starting at `start`. `false` keeps real time. Default: DEFAULT_CLOCK_START. */
  clock?: { start?: number } | false;
  /** Hermetic network. `false` lets every request through. */
  network?: NetworkOptions | false;
  viewport?: { width: number; height: number };
}

export interface E2EPage {
  page: Page;
  console: ConsoleCapture;
}

export interface E2EContext {
  context: BrowserContext;
  /** The randomness actually injected, or null. */
  determinism: ResolvedDeterminism | null;
  /** Clock start (ms since epoch), or null when the context runs on real time. */
  clockStart: number | null;
  /** Advance this context's paused clock by `ms`, firing due timers in order. */
  advance(ms: number): Promise<void>;
  /** Open a page with a ConsoleCapture already attached. `label` tags its entries. */
  newPage(label?: string): Promise<E2EPage>;
  close(): Promise<void>;
}

const LOOPBACK = ['127.0.0.1', 'localhost', '[::1]', '::1'];

/**
 * A fresh, isolated browser context (empty localStorage, so Willow starts from
 * its default model) with the deterministic environment installed before any
 * page loads: seeded randomness, a paused fake clock, a fixed viewport, locale
 * and timezone, and a hermetic network. Two contexts on one browser behave like
 * two separate players.
 */
export async function newE2EContext(browser: Browser, opts: E2EContextOptions = {}): Promise<E2EContext> {
  const context = await browser.newContext({
    viewport: opts.viewport ?? { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    locale: 'en-US',
    timezoneId: 'UTC',
    serviceWorkers: 'block',
    acceptDownloads: false,
  });
  try {
    let determinism: ResolvedDeterminism | null = null;
    if (opts.determinism !== false) {
      determinism = resolveDeterminism(opts.determinism ?? {});
      await context.addInitScript(installDeterminism, determinism);
    }

    let clockStart: number | null = null;
    if (opts.clock !== false) {
      clockStart = opts.clock?.start ?? DEFAULT_CLOCK_START;
      await installPausedClock(context, clockStart);
    }

    if (opts.network !== false) {
      const net = opts.network ?? {};
      const allow = new Set(net.allowHosts ?? LOOPBACK);
      const stubFonts = net.stubGoogleFonts ?? true;
      const block = net.blockOtherHosts ?? true;
      await context.route((url) => !allow.has(url.hostname), async (route) => {
        const host = new URL(route.request().url()).hostname;
        if (stubFonts && host === 'fonts.googleapis.com') {
          await route.fulfill({ status: 200, contentType: 'text/css; charset=utf-8', body: '' });
        } else if (block) {
          await route.abort('blockedbyclient');
        } else {
          await route.continue();
        }
      });
    }

    return {
      context,
      determinism,
      clockStart,
      async advance(ms: number) {
        if (clockStart === null) throw new Error('advance() needs the fake clock (clock: false was passed)');
        await advance(context, ms);
      },
      async newPage(label = 'page') {
        const page = await context.newPage();
        return { page, console: new ConsoleCapture(page, label) };
      },
      async close() {
        await context.close().catch(() => {});
      },
    };
  } catch (e) {
    await context.close().catch(() => {});
    throw e;
  }
}
