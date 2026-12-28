// The two-browser suites' helpers (test/e2e), for a plain Node script: the scripted player, the
// probe that reads a game from the screen, the console capture, the emulator namespace and the
// rules loader. So this check plays a match exactly as `npm run test:e2e:mp` does.
//
// Node runs those TypeScript files as they are, but src/ is written for Vite: it names its imports
// without an extension and reads import.meta.env. Two hooks fill in for both.
import { registerHooks } from 'node:module';

registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context);
    } catch (error) {
      if (error?.code !== 'ERR_MODULE_NOT_FOUND' || !/^\.\.?\//.test(specifier)) throw error;
      return next(`${specifier}.ts`, context);
    }
  },
  load(url, context, next) {
    const loaded = next(url, context);
    if (!url.includes('/willow/src/') || !loaded.source) return loaded;
    return { ...loaded, source: String(loaded.source).replaceAll('import.meta.env', '({ BASE_URL: "./" })') };
  },
});

const e2e = '../../../test/e2e';
export const { clickVisible } = await import(`${e2e}/lib/input.ts`);
export const { ConsoleCapture, formatEntry, isProblem, ruleMatches } = await import(`${e2e}/lib/console.ts`);
export const { launchChrome, newE2EContext } = await import(`${e2e}/lib/browser.ts`);
export const { PROBE_SCRIPT, newSeat, playToTheEnd, snapshot } = await import(`${e2e}/mp/duel.ts`);
const harness = await import(`${e2e}/mp/harness.ts`);
export const { AUTH_USER_KEY, Namespace, awayShown, hash, lobbyPhase, matchRoute, matchView, sleep, text, until, winTitle } = harness;
export const { eventsOf, rebuild } = await import(`${e2e}/mp/replay.ts`);
export const { LIMITS, GUEST_NAME_RE, UID_RE, USERNAME_RE, matchOutcome } = await import('../../../src/net/contract.ts');
export const { resolveOnlineConfig } = await import('../../../src/net/firebase.ts');

/** The OK of a window that a game opens by itself, over whatever is open: Willow's Ancient, what a stack did, a Final Blow. */
const TOLD = '#btn-told-ok';

/** Presses a button as a player does, who first answers such a window. One may open at any moment, also over the settings. */
export async function press(page, selector) {
  for (let tries = 1; ; tries += 1) {
    for (let n = 0; n < 5 && selector !== TOLD && await page.$(TOLD); n += 1) await harness.press(page, TOLD).catch(() => {});
    try {
      return await harness.press(page, selector);
    } catch (error) {
      if (selector === TOLD || tries >= 3 || !(await page.$(TOLD))) throw error;
    }
  }
}
