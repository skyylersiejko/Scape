// What a player can do on a screen of the app: the buttons that lead back, and the steps the
// checks share. Everything goes through the page, as a player would.
import { playOnline } from '../../play-online.mjs';
import { AUTH_USER_KEY, GUEST_NAME_RE, UID_RE, USERNAME_RE, hash, press, text, until } from './suite.mjs';

/**
 * The visible buttons and links on the page whose words lead away from the screen. The packaged
 * app has no Back button, no menu and no address bar, so a screen without one keeps the player.
 */
export function waysBack(page) {
  return page.evaluate(() => {
    const shown = (el) => {
      const box = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return box.width > 0 && box.height > 0 && style.visibility !== 'hidden' && !el.disabled;
    };
    return [...document.querySelectorAll('button, a[href], [role="button"]')]
      .filter(shown)
      .map((el) => ({ id: el.id, text: (el.getAttribute('aria-label') ?? el.textContent ?? '').replace(/\s+/g, ' ').trim() }))
      .filter(({ text }) => /\b(back|lobby|leave|exit|quit|home|menu)\b/i.test(text));
  });
}

/**
 * The visible links on the page that lead out of the game in its own window, to the web or to a file,
 * where the app refuses to go. Links to a route (#/…) and downloads stay, and what opens in a window
 * of its own goes to the browser or the mail program (electron/main.cjs, checkBugReport).
 */
export function linksOut(page) {
  return page.evaluate(() => [...document.querySelectorAll('a[href]')]
    .filter((link) => link.getBoundingClientRect().width > 0 && !link.hasAttribute('download'))
    .filter((link) => !(link.target === '_blank' && /^(https|mailto):/.test(link.href)) && link.href.split('#')[0] !== location.href.split('#')[0])
    .map((link) => `${link.textContent.trim().slice(0, 40)} → ${link.getAttribute('href')}`));
}

/** The first heading or title on the page, to name a screen. */
export const heading = (page) => page.evaluate(() =>
  (document.querySelector('#app h1, #app .dialog-title, #app .lobby-title')?.textContent ?? '').replace(/\s+/g, ' ').trim());

/** The signed-in player's uid, from where the Auth SDK keeps it; '' when there is none. */
export const storedUid = (page) => page.evaluate((key) => {
  const raw = localStorage.getItem(key);
  return raw ? (JSON.parse(raw).uid ?? '') : '';
}, AUTH_USER_KEY);

/**
 * Presses Play Online on the start screen (and Continue as guest in its window: tools/play-online.mjs)
 * and waits for what follows: the connected lobby, or the player's unfinished match. Resolves to { uid, name, mid, ms, at }: name is null in a match, `ms`
 * is how long it took, `at` when it was done (performance.now()).
 */
export async function goOnline(page, who) {
  const from = performance.now();
  await playOnline(page, (selector) => press(page, selector));
  const where = await until(`${who} online`, async () => {
    const at = await hash(page);
    if (at.startsWith('#/match/')) return at;
    if ((await text(page, '#lobby-connection')) === 'Connected') return at;
    const message = await text(page, '#online-message');
    return message.startsWith("Couldn't") ? `failed: ${message}` : '';
  }, (at) => at !== '', 30_000);
  if (where.startsWith('failed')) throw new Error(`${who}: ${where.slice('failed: '.length)}`);
  const uid = await storedUid(page);
  if (!UID_RE.test(uid)) throw new Error(`${who}: no signed-in player (uid ${JSON.stringify(uid)})`);
  const mid = where.startsWith('#/match/') ? where.slice('#/match/'.length) : null;
  const name = mid === null ? await lobbyName(page) : null;
  if (name !== null && !GUEST_NAME_RE.test(name) && !USERNAME_RE.test(name)) throw new Error(`${who}: unexpected name ${JSON.stringify(name)}`);
  const at = performance.now();
  return { uid, name, mid, ms: Math.round(at - from), at };
}

/** The name the lobby gives the player: Guest-1234, or an account's username. */
export const lobbyName = async (page) => (await text(page, '#lobby-you')).replace(/^You are /, '');

/** Changes the route as a link would. */
export const goTo = (page, route) => page.evaluate((to) => { location.hash = to; }, route);

/** Waits until the online screen of the route just opened is there: its code fetched, the session open, no "Connecting…". */
export async function opened(page) {
  await until('the screen', () => page.evaluate(() => {
    const message = document.querySelector('#online-message, #match-message')?.textContent ?? '';
    return document.querySelector('#app')?.childElementCount > 0 && !document.querySelector('#lobby-connection') && !message.startsWith('Connecting');
  }), Boolean, 20_000);
}

/** Waits until `selector` shows and every picture on the page has finished, loaded or not. */
export async function settled(page, selector) {
  await page.waitForSelector(selector);
  await page.waitForFunction(() => [...document.images].every((image) => image.complete));
}

/** The pictures now on the page that did not load, by file name. */
export const brokenPictures = (page) => page.evaluate(() => [...document.images]
  .filter((image) => !image.complete || image.naturalWidth === 0)
  .map((image) => image.getAttribute('src') ?? ''));

/** An expression over the app's own Firebase app, database and auth, through the built SDK files. */
export function withSdk(page, chunks, expression) {
  return page.evaluate(`(async () => {
    const [A, U, D] = await Promise.all([import(${JSON.stringify(chunks.app)}), import(${JSON.stringify(chunks.auth)}), import(${JSON.stringify(chunks.database)})]);
    const app = A.getApp(); // the game's own, not the one of C7
    const auth = U.getAuth(app);
    const db = D.getDatabase(app);
    return (${expression});
  })()`);
}
