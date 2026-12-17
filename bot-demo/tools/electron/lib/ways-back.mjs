// C4: does every screen offer a way back? The packaged app has no menu, no Back button and no
// address bar, so the screen itself has to. And does a link on it lead out of the app?
import { heading, linksOut, waysBack } from './screens.mjs';
import { hash, press, sleep } from './suite.mjs';

/** The Ancient picker keeps the player, in a Willow game and online. */
const PICKER = {
  cause: 'renderAncientSelection() in src/screens/BotGameScreen.ts draws the title and the five cards and nothing else. In a browser the Back button '
    + 'helps; the app has none (electron/main.cjs removes the menu).',
  fix: 'A Back button on the picker that calls onNav(\'lobby\'), as Exit to Lobby in the game\'s settings does. The file belongs to p1-willow-driver, then p1-mobile.',
  when: 'now',
};
const LINK = {
  cause: 'electron/main.cjs has no setWindowOpenHandler and no will-navigate guard: a link replaces the game, or opens a bare window, both without a way back.',
  fix: 'Open such links in the system browser (shell.openExternal) and refuse every other navigation; planned with app://.',
  when: 'app://',
};

/**
 * Looks at the screen now open. `through` names what had to be opened first (Settings). With
 * `leave`, presses the way back and expects another route. The check fails for a screen without
 * a way back, for one that does not lead anywhere, and for a link that leaves the app.
 */
export async function addScreen(check, page, name, { through = null, leave = true } = {}) {
  const ways = await waysBack(page);
  const way = ways[0] ?? null;
  const at = await hash(page);
  const title = (await heading(page)).replace(/VICTORY|DEFEAT/, 'VICTORY or DEFEAT').replace(/^\W+/, '').replace(/\W+$/, '');
  const screen = { route: routeName(at), title, back: way ? [through, short(way.text)].filter(Boolean).join(' → ') : null };
  check.fact('screens', { ...check.facts.screens, [name]: screen });
  for (const link of await linksOut(page)) check.problem(`"${name}" has a link that leaves the app: ${link}.`, LINK);
  if (!way) {
    const isPicker = (await page.$('.ancient-select-card')) !== null;
    check.problem(`"${name}" has no way back${isPicker ? ': the player has to pick an Ancient and leave from the game\'s settings, or close the app' : ''}.`,
      isPicker ? PICKER : {});
    return;
  }
  if (!leave) return;
  await press(page, `#${way.id}`);
  const to = await leftFor(page, at);
  screen.leadsTo = to === null ? null : routeName(to);
  check.expect(to !== null, `"${name}": ${screen.back} leads nowhere.`);
}

/** The route the page goes to, once it has left `from`; null when it stays for 5 s. */
async function leftFor(page, from) {
  for (let waited = 0; waited < 5_000; waited += 50) {
    const at = await hash(page);
    if (at !== from) return at;
    await sleep(50);
  }
  return null;
}

/** The route without its ids, so that two runs compare equal. */
const routeName = (at) => at.replace(/(#\/(?:match|profile)\/).+/, '$1<id>');

/** "🏠 Exit to Lobby(game stays active)" → "Exit to Lobby". */
const short = (label) => label.replace(/\(.*\)/, '').replace(/[^\w\s'-]/g, '').trim();
