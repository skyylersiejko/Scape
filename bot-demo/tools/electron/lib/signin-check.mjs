// C17: Play Online's window over the start screen (N20.11), in the packaged page. A guest presses
// Play Online on the start screen and gets the window: on Sign in, named Play Online, with the
// account page's fields, the start screen still and out of reach behind it, and Continue as guest
// at its foot. Esc closes it, and the start screen stays; Continue as guest leads to the lobby. It
// runs after C6, which has gone online through the same window (tools/play-online.mjs), so it ends
// in the lobby, as C6 does.
import { goTo } from './screens.mjs';
import { hash, press, text, until } from './suite.mjs';

/** What the window shows, or null while there is none. */
const windowNow = (page) => page.evaluate(() => {
  const box = document.getElementById('signin-window');
  if (!box) return null;
  return {
    view: box.querySelector('#account-screen')?.dataset.view ?? '',
    title: box.querySelector('h1')?.textContent ?? '',
    tab: box.querySelector('.account-tab[aria-pressed="true"]')?.textContent ?? '',
    fields: [...box.querySelectorAll('input')].map((input) => input.id),
    foot: document.getElementById('btn-signin-continue')?.textContent ?? '',
    behind: document.querySelector('.signin-behind')?.hasAttribute('inert') === true,
    keyboard: document.activeElement?.id ?? '',
  };
});

export async function checkSignInWindow(check, desktop, shot) {
  const { page } = desktop;
  await goTo(page, '#/');
  await until('the start screen', () => page.$('#btn-play-online'), Boolean, 15_000);

  await press(page, '#btn-play-online');
  const shown = await until('the window', () => windowNow(page), (now) => now?.view === 'sign-in', 30_000);
  check.fact('window', { route: await hash(page), ...shown });
  await shot(page, 'signin-window');
  check.expect(shown.title === 'Play Online' && shown.tab === 'Sign in' && shown.foot === 'Continue as guest',
    `The window shows "${shown.title}", the tab "${shown.tab}" and the foot "${shown.foot}".`);
  check.expect(['account-email', 'account-password'].every((id) => shown.fields.includes(id)), `The window's fields: ${shown.fields.join(', ')}.`);
  check.expect(shown.behind, 'The start screen behind the window can be reached.');

  await page.keyboard.press('Escape');
  const closed = await until('the start screen again', () => page.evaluate(() => ({
    window: document.getElementById('signin-window') !== null,
    start: document.getElementById('btn-play-online') !== null,
  })), (now) => !now.window && now.start, 10_000).then(() => true, () => false);
  check.fact('escClosesIt', closed);
  check.expect(closed, 'Esc did not close the window, or the start screen did not come back.');

  await press(page, '#btn-play-online');
  await until('the window', () => windowNow(page), (now) => now?.view === 'sign-in', 30_000);
  await press(page, '#btn-signin-continue');
  const lobby = await until('the lobby', () => text(page, '#lobby-connection'), (now) => now === 'Connected', 30_000).then(() => true, () => false);
  check.fact('continueAsGuest', { route: await hash(page), lobby });
  check.expect(lobby, 'Continue as guest did not lead to the lobby.');
}
