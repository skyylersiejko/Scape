// Play Online as a guest, for every script and suite that drives the game from its start screen
// (N20.11): the desktop app's checks (tools/electron) and the e2e suites (test/e2e). For a browser
// that is not signed in to an account, Play Online opens a window with Sign in over the start screen
// (#/signin); Continue as guest at its foot leads to the lobby, where Play Online led before. With an
// account, and in a build without online play, Play Online goes straight to #/lobby. A guest with an
// unfinished match goes to that match from the window by itself.

/** The window's foot: Continue as guest (Continue once an account was made there). */
export const CONTINUE_AS_GUEST = '#btn-signin-continue';

/**
 * Presses Play Online, then Continue as guest where the window waits for a guest. `press(selector)`
 * presses as the caller does (a click, a tap). Resolves once the page has left the window or the
 * start screen: for the lobby, a match, or a message that online play can't be reached.
 *
 * @param {import('playwright-core').Page} page
 * @param {(selector: string) => Promise<void>} [press]
 * @param {number} [timeout] ms
 */
export async function playOnline(page, press = (selector) => page.click(selector), timeout = 30_000) {
  await press('#btn-play-online');
  // The window holds the account page once the session is open and nothing else came of it.
  const state = () => {
    if (location.hash !== '#/signin') return 'gone';
    if (document.querySelector('.message-screen #online-message')) return 'message';
    return document.querySelector('#signin-window #account-screen[data-view]') ? 'window' : '';
  };
  await page.waitForFunction(state, null, { timeout });
  if ((await page.evaluate(state)) === 'window') await press(CONTINUE_AS_GUEST);
}
