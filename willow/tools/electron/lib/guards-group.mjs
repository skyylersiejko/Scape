// The visit that tries to take the window away from the game: C14 other addresses, C15 a dropped
// file, and C1 what the game's own address serves. Every attempt is made on purpose.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { watchConsole } from './console-check.mjs';
import { HOME } from './page-checks.mjs';
import { APP } from './stage.mjs';
import { sleep } from './suite.mjs';

/** Long enough for a navigation that was let through to have replaced the page. */
const SETTLE_MS = 1_500;
/** Where the attempts lead on the web. The wrapper lets nothing reach it. */
const OUT = 'https://example.org/scape-check';

const ON_PURPOSE = [
  { id: 'to-a-file', why: 'C14 sends the window to a file on purpose, and Chromium refuses it', kind: 'console', type: 'error', text: /^Not allowed to load local resource: file:/ },
];

export async function guardsGroup({ checks: { C1, C5, C14, C15 }, desktops }) {
  const desktop = await C14.part('Starting the app', () => desktops.start('guards', desktops.profile('guards')));
  if (!desktop) return;
  await C1.part('What the address serves', () => checkServed(C1, desktop));
  await C14.part('Ways out', () => checkWaysOut(C14, desktop));
  await C15.part('A dropped file', () => checkDrop(C15, desktop));
  await C5.part('Console', () => watchConsole(C5, desktop, ON_PURPOSE));
  await C14.part('Closing the app', () => desktop.quit());
}

/** C1: app://scape answers with the game's files and nothing else: no file beside them, no folder, no other host. */
async function checkServed(check, desktop) {
  const wanted = {
    'app://scape/index.html': 200,
    'app://scape/..%2Fpackage.json': 404, // the app's package.json, next to dist/
    'app://scape/cards/': 404,
    'app://other/index.html': 404,
  };
  const urls = Object.keys(wanted);
  const answers = await desktop.app.evaluate(({ net }, list) => Promise.all(list.map((url) => net.fetch(url).then((r) => r.status, (e) => e.message))), urls);
  const served = Object.fromEntries(urls.map((url, i) => [url, answers[i]]));
  check.fact('served', served);
  for (const url of urls) check.expect(served[url] === wanted[url], `${url} answers ${served[url]}, not ${wanted[url]}.`);
}

/** Whether the window shows the game's own page. */
const atHome = (page) => page.url().split('#')[0] === HOME;

/**
 * C14: a script, a link and a form can't take the window to the web, nor a script to a file (the
 * game's old address); nothing is handed to the system instead. The game's own reload still works.
 */
async function checkWaysOut(check, desktop) {
  const { page } = desktop;
  const toTheWeb = (to) => { location.href = to; };
  const attempts = [
    ['a script', `${OUT}/script`, toTheWeb],
    ['a script, to a file', pathToFileURL(join(APP, 'dist', 'index.html')).href, toTheWeb],
    ['a link', `${OUT}/link`, (to) => { Object.assign(document.body.appendChild(document.createElement('a')), { href: to }).click(); }],
    ['a form', `${OUT}/form`, (to) => { Object.assign(document.body.appendChild(document.createElement('form')), { method: 'post', action: to }).submit(); }],
  ];
  const opened = (await desktop.look()).opened.length;
  const stays = {};
  for (const [way, to, attempt] of attempts) {
    await page.evaluate(attempt, to).catch(() => {}); // a page that goes away takes the evaluation with it
    await sleep(SETTLE_MS);
    stays[way] = atHome(page);
    if (!stays[way]) {
      check.problem(`${way} took the window to ${page.url()}.`);
      await page.goto(HOME);
      await page.waitForSelector('#btn-play');
    }
  }
  const seen = await desktop.look();
  check.fact('stays', stays);
  check.fact('handedToTheSystem', seen.opened.slice(opened));
  check.fact('windows', desktop.app.windows().length);
  check.fact('askedTheNetwork', seen.requests.filter((r) => r.url.startsWith(OUT)).map((r) => r.url));
  check.expect(seen.opened.length === opened, `The app handed ${seen.opened.slice(opened).join(', ')} to the system.`);
  check.expect(desktop.app.windows().length === 1, `The app has ${desktop.app.windows().length} windows.`);

  const [reloaded] = await Promise.all([
    page.waitForEvent('load', { timeout: 10_000 }).then(() => true, () => false),
    page.evaluate(() => location.reload()).catch(() => {}),
  ]);
  const back = reloaded && await page.waitForSelector('#btn-play').then(() => true, () => false);
  check.fact('reloadStays', back && atHome(page));
  check.expect(back && atHome(page), `The game's own reload ${reloaded ? `ends at ${page.url()}` : 'was refused'}.`);
}

/** C15: a file dropped on the window, as from the Finder, reaches the page and is not opened. */
async function checkDrop(check, desktop) {
  const { page } = desktop;
  const file = join(desktop.profile, 'dropped.html');
  writeFileSync(file, '<!doctype html><title>Dropped</title><p>A file dropped on the app.</p>\n');
  await page.evaluate(() => {
    window.__dragged = [];
    addEventListener('dragover', (event) => { window.__dragged.push(...event.dataTransfer.types); }, true);
  });
  const opened = (await desktop.look()).opened.length;
  const { x, y } = await page.evaluate(() => ({ x: Math.round(innerWidth / 2), y: Math.round(innerHeight / 2) }));
  const cdp = await page.context().newCDPSession(page);
  try {
    const data = { items: [], files: [file], dragOperationsMask: 1 }; // copy, as from the Finder
    for (const type of ['dragEnter', 'dragOver', 'drop']) await cdp.send('Input.dispatchDragEvent', { type, x, y, data });
  } finally {
    await cdp.detach().catch(() => {});
  }
  await sleep(SETTLE_MS);
  const dragged = await page.evaluate(() => window.__dragged).catch(() => null);
  const seen = await desktop.look();
  const drop = {
    reachedThePage: dragged?.includes('Files') ?? false,
    stays: atHome(page),
    windows: desktop.app.windows().length,
    handedToTheSystem: seen.opened.slice(opened),
  };
  check.fact('drop', drop);
  check.expect(drop.reachedThePage, 'The dropped file never reached the page, so this check can\'t tell what the app does with one.');
  check.expect(drop.stays && drop.windows === 1 && drop.handedToTheSystem.length === 0, `A dropped file was opened: ${JSON.stringify(drop)}.`);
}
