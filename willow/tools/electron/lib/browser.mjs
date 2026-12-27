// C10's second player: the same build in one headless Chrome page.
import { CannotRun } from './stage.mjs';
import { PROBE_SCRIPT, launchChrome, newE2EContext } from './suite.mjs';

/** Resolves to { page, console, version, close }. */
export async function openOpponent() {
  let browser;
  try {
    browser = await launchChrome();
  } catch (error) {
    throw new CannotRun(`Chrome did not start: ${error.message.split('\n')[0]}`);
  }
  const context = await newE2EContext(browser, { determinism: false, clock: false });
  await context.context.addInitScript(PROBE_SCRIPT);
  const { page, console } = await context.newPage('browser');
  return { page, console, version: browser.version(), close: () => browser.close() };
}
