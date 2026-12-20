// The checks that need no server: C1 origin, C2 SHA-256, C3 pictures and fonts, C11 storage and
// friends, C12 Willow's memory, and C4's offline screens. One visit to the app, then a second one
// on the same profile to see what it kept.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { brokenPictures, goTo, settled } from './screens.mjs';
import { silentServer } from './servers.mjs';
import { APP, pictures } from './stage.mjs';
import { hash, newSeat, playToTheEnd, press, text, until } from './suite.mjs';
import { addScreen } from './ways-back.mjs';

const WILLOW_MODEL_KEY = 'willow_ai_model_v1';
const DIST = join(APP, 'dist');

const sha256 = (value) => createHash('sha256').update(value).digest('hex');

/** C1: where the page comes from, and what that makes of it. */
export async function checkOrigin(check, desktop, dist = DIST) {
  const at = await desktop.page.evaluate(() => ({
    href: location.href,
    protocol: location.protocol,
    origin: location.origin,
    secure: isSecureContext,
    sandboxedBridge: window.electronAPI ?? null,
    node: typeof globalThis.require !== 'undefined' || typeof globalThis.process !== 'undefined',
  }));
  check.fact('origin', at.origin);
  check.fact('isSecureContext', at.secure);
  check.fact('electronAPI', at.sandboxedBridge);
  check.measure('startMs', desktop.startMs);
  check.expect(at.protocol === 'file:', `The page is ${at.href}, not a file.`);
  check.expect(at.href.split('#')[0] === pathToFileURL(join(dist, 'index.html')).href, `The page is ${at.href}, not the built index.html.`);
  check.expect(at.secure, 'The page is not a secure context, so it has no Web Crypto, locks or clipboard.');
  check.expect(!at.node, 'Node is reachable from the page.');
}

/** C2: Web Crypto's SHA-256 against the standard's test vectors and Node's own. */
export async function checkSha256(check, page) {
  const inputs = ['', 'abc', 'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq', 'Scape — Bot Demo 🌿', 'x'.repeat(100_000)];
  const digests = await page.evaluate((texts) => Promise.all(texts.map(async (value) => {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  })), inputs);
  check.fact('abc', digests[1]);
  check.expect(digests[0] === 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', 'SHA-256 of "" is wrong.');
  check.expect(digests[1] === 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad', 'SHA-256 of "abc" is wrong.');
  check.expect(inputs.every((value, i) => digests[i] === sha256(value)), 'A SHA-256 differs from Node\'s.');
}

/** C3: every picture the code can name loads, and so do the two typefaces, which ship with the game. */
export async function checkPictures(check, desktop) {
  const { named, missing, folders } = pictures(DIST);
  const wanted = named.flatMap((name) => folders[name].map((folder) => `./${folder}/${name}`));
  const widths = await desktop.page.evaluate((sources) => Promise.all(sources.map((src) => new Promise((resolve) => {
    const image = new Image();
    image.onload = () => resolve(image.naturalWidth);
    image.onerror = () => resolve(0);
    image.src = src;
  }))), wanted);
  const failed = wanted.filter((_, i) => widths[i] === 0);
  check.fact('picturesNamedInTheCode', named.length);
  check.fact('pictureFilesThatLoad', `${wanted.length - failed.length} of ${wanted.length}`);
  check.expect(missing.length === 0, `The app does not hold ${missing.join(', ')} (names are case-sensitive in the package).`);
  check.expect(failed.length === 0, `These pictures do not load: ${failed.join(', ')}.`);

  const typefaces = await desktop.page.evaluate(async () => {
    const context = document.createElement('canvas').getContext('2d');
    const width = (family) => {
      context.font = `40px ${family}`;
      return context.measureText('SCAPE Willow 0123').width;
    };
    const out = {};
    for (const family of ['Press Start 2P', 'Share Tech Mono']) {
      const loaded = await document.fonts.load(`40px "${family}"`).catch(() => []);
      if (loaded.length > 0) out[family] = 'loaded by the page';
      else out[family] = width(`"${family}", monospace`) === width('monospace') ? 'missing, the plain monospace font instead' : 'installed on this Mac';
    }
    return out;
  });
  await desktop.look();
  const outside = [...new Set(desktop.seen.requests.filter((r) => !r.ok).map((r) => new URL(r.url).host))];
  check.fact('asksTheInternetFor', outside);
  check.fact('typefacesWithoutNetwork', typefaces);
  check.expect(outside.length === 0, `The app asks the internet for something before anybody plays online: ${outside.join(', ')}.`);
  for (const [family, how] of Object.entries(typefaces)) {
    check.expect(how === 'loaded by the page', `The typeface "${family}" does not come with the app: ${how}.`);
  }
}

/**
 * C3: does the app open at once on a network that takes every connection and never answers (a hotel
 * or train login page, a firewall)? While the two typefaces came from fonts.googleapis.com, such a
 * network kept the window empty for half a minute. So a silent server of our own stands in for that
 * address, and nothing may ask it. The window stays hidden. C4: without any other network, the first
 * Play Online ends on a message, which needs a way back too.
 */
export async function checkBadNetwork({ C3, C4 }, desktops, port, beforeClosing) {
  const fonts = await silentServer(port);
  try {
    const desktop = await desktops.start('bad network', desktops.profile('bad-network'), {
      allow: [], redirect: { 'fonts.googleapis.com:443': fonts.address }, hidden: true, waitForStart: false,
    });
    const opens = await desktop.page.waitForSelector('#btn-play', { timeout: 5_000 }).then(() => true, () => false);
    const asked = fonts.connections();
    fonts.close(); // whoever waits for it goes on from here, so that C4's part runs all the same
    C3.fact('opensWhileTheFontServerIsSilent', opens);
    C3.expect(opens && asked === 0, `On a network that takes connections and does not answer, the app ${opens ? 'opens' : 'stays empty'}, `
      + `with ${asked} connection${asked === 1 ? '' : 's'} open to Google's font server.`, {
      cause: 'Something in the page comes from fonts.googleapis.com again. The typefaces are in public/fonts/, and src/style.css names them there.',
      fix: 'Take it from the app\'s own files.',
      when: 'now',
    });
    await desktop.page.waitForSelector('#btn-play', { timeout: 15_000 });

    await press(desktop.page, '#btn-play-online');
    const message = await until('a message', () => text(desktop.page, '#online-message'), (t) => t !== '' && !t.startsWith('Connecting'), 30_000);
    C4.fact('withoutNetwork', message);
    await addScreen(C4, desktop.page, 'Online: no connection');
    await beforeClosing(desktop);
    await desktop.quit();
  } finally {
    fonts.close();
  }
}

/** C11: each browser feature that online play counts on (retention §5.3, §7.3). */
export async function checkFeatures(check, desktop) {
  const got = await desktop.page.evaluate(async () => {
    const out = {};
    localStorage.setItem('scape-check', 'kept');
    out.localStorage = localStorage.getItem('scape-check') === 'kept';

    const open = () => new Promise((resolve, reject) => {
      const request = indexedDB.open('scape-check', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('kept');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const db = await open();
    await new Promise((resolve, reject) => {
      const write = db.transaction('kept', 'readwrite');
      write.objectStore('kept').put('kept', 'key');
      write.oncomplete = resolve;
      write.onerror = () => reject(write.error);
    });
    out.indexedDB = await new Promise((resolve) => {
      const read = db.transaction('kept').objectStore('kept').get('key');
      read.onsuccess = () => resolve(read.result === 'kept');
      read.onerror = () => resolve(false);
    });
    db.close();

    // The single-tab guard (retention §5.3 #6): one holder, others are told, and "Use here" takes over.
    let letGo;
    let ended;
    const held = await new Promise((resolve) => {
      ended = navigator.locks.request('scape-check', { ifAvailable: true }, (lock) => {
        resolve(lock !== null);
        return new Promise((done) => { letGo = done; });
      }).then(() => 'kept', (error) => error.name);
    });
    const refused = await navigator.locks.request('scape-check', { ifAvailable: true }, (lock) => lock === null);
    const taken = await navigator.locks.request('scape-check', { steal: true }, (lock) => lock !== null);
    letGo();
    out.locks = { held, refused, taken, lost: await ended };

    const [a, b] = [new BroadcastChannel('scape-check'), new BroadcastChannel('scape-check')];
    out.broadcastChannel = await new Promise((resolve) => {
      b.onmessage = (event) => resolve(event.data === 'hello');
      setTimeout(() => resolve(false), 2_000);
      a.postMessage('hello');
    });
    a.close();
    b.close();

    const state = async (name) => {
      try {
        return (await navigator.permissions.query({ name })).state;
      } catch (error) {
        return error.name;
      }
    };
    out.clipboard = {
      present: typeof navigator.clipboard?.writeText === 'function',
      allowed: await state('clipboard-write'),
      // wrapper.cjs refuses the write itself, so this always ends in NotAllowedError.
      write: await navigator.clipboard.writeText('scape-check').then(() => 'written', (error) => error.name),
    };
    return out;
  });
  const asked = (await desktop.look()).permissions.map((p) => p.permission);
  check.fact('localStorage', got.localStorage);
  check.fact('indexedDB', got.indexedDB);
  check.fact('locks', got.locks);
  check.fact('broadcastChannel', got.broadcastChannel);
  check.fact('clipboard', { ...got.clipboard, asked });
  check.expect(got.localStorage, 'localStorage does not keep a value.');
  check.expect(got.indexedDB, 'IndexedDB does not keep a value.');
  check.expect(got.locks.held && got.locks.refused && got.locks.taken && got.locks.lost === 'AbortError',
    `navigator.locks does not behave as the single-tab guard needs: ${JSON.stringify(got.locks)}.`);
  check.expect(got.broadcastChannel, 'A BroadcastChannel message did not arrive.');
  check.expect(got.clipboard.present && got.clipboard.allowed === 'granted' && asked.some((p) => p.startsWith('clipboard')),
    `The page could not get as far as writing the clipboard: ${JSON.stringify(got.clipboard)}.`);
  check.note('The clipboard write went as far as Electron\'s permission step, where the check refused it, so that the clipboard of whoever uses this Mac '
    + 'stayed as it was. The app itself has no permission handler, and Electron then allows it. The last step, the text on the Mac\'s clipboard, was not done.');
}

/** C11: the Save button of the Willow widget downloads the model as a file. */
export async function checkDownload(check, desktop) {
  const stored = await desktop.page.evaluate((key) => localStorage.getItem(key), WILLOW_MODEL_KEY);
  await press(desktop.page, '#btn-w-export');
  const [file] = await until('the download', async () => (await desktop.look()).downloads, (list) => list[0]?.state === 'completed', 10_000)
    .catch(async () => (await desktop.look()).downloads);
  if (!check.expect(file?.state === 'completed', `Saving Willow's model did not finish: ${JSON.stringify(file ?? null)}.`)) return;
  const saved = readFileSync(file.path, 'utf8');
  check.fact('download', {
    name: file.name.replace(/\d+/, '<time>'),
    mime: file.mime,
    sameModel: JSON.stringify(JSON.parse(saved)) === JSON.stringify(JSON.parse(stored)),
  });
  check.measure('downloadBytes', file.bytes);
  check.expect(JSON.stringify(JSON.parse(saved)) === JSON.stringify(JSON.parse(stored)), 'The saved file does not hold Willow\'s model.');
  check.note('The check saved the file straight into its own folder. In the app, Electron asks where to save with the Mac\'s own dialog; that dialog was not opened here.');
}

/**
 * Plays against Willow from the start screen until Willow has had a turn, then concedes: the model
 * learns and is stored, as after any finished game. C4 looks at each screen on the way, C3 at the
 * pictures.
 */
export async function playWillow({ C3, C4 }, desktop, shot) {
  const { page } = desktop;

  // The Ancient picker, a first board, and its way out.
  await press(page, '#btn-play');
  await settled(page, '.ancient-select-card');
  C3.expect((await brokenPictures(page)).length === 0, 'A picture on the Ancient picker did not load.');
  await shot(page, 'willow-picker');
  await addScreen(C4, page, 'Willow: choose your Ancient', { leave: false });
  await page.keyboard.press('Escape');
  C4.fact('escapeLeavesThePicker', (await hash(page)) !== '#/willow');
  await press(page, '.ancient-select-card[data-id="nest_of_swarm"]');
  await settled(page, '#btn-settings');
  const arena = await page.evaluate(() => getComputedStyle(document.querySelector('.game-area-bg')).backgroundImage);
  const ground = /\/dist\/arena\/(Scape_Ground_\w+\.png)"\)$/.exec(arena)?.[1];
  C3.measure('arena', ground ?? arena); // one of several, by lot
  C3.expect(ground !== undefined, `The board has no background picture: ${arena}.`);
  C3.expect((await brokenPictures(page)).length === 0, 'A picture on the board did not load.');
  await checkBugReport(C4, desktop);
  await openSettings(page);
  await addScreen(C4, page, 'Willow: the board', { through: 'Settings' });

  // A second game, up to the player's second turn, then Concede.
  await press(page, '#btn-play');
  await press(page, '.ancient-select-card[data-id="nest_of_swarm"]');
  await page.waitForSelector('#btn-settings');
  await playUntilWillowMoved(page);
  await shot(page, 'willow-board');
  C3.expect((await brokenPictures(page)).length === 0, 'A picture on the board did not load.');
  await openSettings(page);
  await press(page, '#btn-settings-concede');
  await press(page, '#btn-question-confirm'); // the game's own question
  await settled(page, '#win-overlay');
  C3.expect((await brokenPictures(page)).length === 0, 'The picture on the result did not load.');
  await addScreen(C4, page, 'Willow: the result');
  await page.waitForSelector('#btn-play');
}

/** C4: the links of "Report a Bug" go to the system, and the game stays where it is. The wrapper only writes the addresses down. */
async function checkBugReport(check, desktop) {
  const { page } = desktop;
  await openSettings(page);
  await press(page, '#btn-settings-bug');
  const links = await page.$$eval('#bug-report-overlay a', (all) => all.map((link) => link.href));
  for (let i = 0; i < links.length; i++) await page.locator('#bug-report-overlay a').nth(i).click();
  const { opened } = await until('both links', () => desktop.look(), (seen) => seen.opened.length >= links.length, 5_000).catch(() => desktop.look());
  check.fact('reportABug', { opened, windows: desktop.app.windows().length, stillInTheGame: (await page.$('#bug-report-overlay')) !== null });
  check.expect(links.length === 2 && JSON.stringify(opened) === JSON.stringify(links) && desktop.app.windows().length === 1,
    `"Report a Bug" has ${links.length} links, the system was asked for ${JSON.stringify(opened)}, and the app has ${desktop.app.windows().length} windows.`);
  await press(page, '#btn-bug-close');
}

/** Opens the board's settings. The turn popup covers them until it is answered, or 3 s have passed. */
export async function openSettings(page) {
  if (await page.$('#btn-turn-popup-okay')) await press(page, '#btn-turn-popup-okay').catch(() => {});
  await page.waitForSelector('#turn-popup-overlay', { state: 'detached' });
  await press(page, '#btn-settings');
  await page.waitForSelector('#settings-overlay');
}

/** The scripted player (test/e2e) plays until the player's second turn begins, so Willow has had one. */
async function playUntilWillowMoved(page) {
  const enough = new Error('enough');
  const seat = newSeat('player', () => page);
  let sawWillow = false;
  const willow = { ...newSeat('Willow', () => page), result: 'unknown' }; // the local game plays Willow itself
  await playToTheEnd([seat, willow], {
    limitMs: 120_000,
    between: async ([view]) => {
      if (view?.turn === 'bot') sawWillow = true;
      if (sawWillow && view?.turn === 'you' && !view.overlays.turnPopup) throw enough;
    },
  }).catch((error) => {
    if (error !== enough) throw error;
  });
}

/** What the start screen says about Willow, and the stored model itself. */
export async function willowMemory(page) {
  const stored = await page.evaluate((key) => localStorage.getItem(key), WILLOW_MODEL_KEY);
  const widget = await page.evaluate(() => window.__mpProbe().start?.willow ?? null);
  return { widget, hash: stored === null ? null : sha256(stored), bytes: stored?.length ?? 0 };
}

/** C12 and C11 on the second visit: the same model, the same widget, the same stored values. */
export async function checkKept({ C11, C12 }, desktop, before) {
  const after = await willowMemory(desktop.page);
  C12.fact('gamesAfterARelaunch', after.widget?.Games ?? null);
  C12.fact('sameModel', after.hash === before.hash);
  C12.measure('modelBytes', after.bytes);
  C12.measure('widget', after.widget);
  C12.expect(before.hash !== null && before.widget?.Games === '1', `Willow did not store the game: ${JSON.stringify(before.widget)}.`);
  C12.expect(after.hash === before.hash, 'Willow\'s model is not the same after a relaunch.');
  C12.expect(JSON.stringify(after.widget) === JSON.stringify(before.widget), 'The Willow panel shows something else after a relaunch.');
  const kept = await desktop.page.evaluate(() => new Promise((resolve) => {
    const request = indexedDB.open('scape-check', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('kept'); // it was gone
    request.onerror = () => resolve(false);
    request.onsuccess = () => {
      const read = request.result.transaction('kept').objectStore('kept').get('key');
      read.onsuccess = () => resolve(localStorage.getItem('scape-check') === 'kept' && read.result === 'kept');
      read.onerror = () => resolve(false);
    };
  }));
  C11.fact('keptAfterARelaunch', kept);
  C11.expect(kept, 'localStorage or IndexedDB lost a value in a relaunch.');
}

/**
 * C11: a second start of the app on the same profile ends by itself, before it has a window, and
 * brings the open one to the front. (Only recorded here: whoever uses this Mac is not interrupted.)
 */
export async function checkSecondCopy(check, desktops, first) {
  await first.app.evaluate(({ BrowserWindow }) => {
    const [window] = BrowserWindow.getAllWindows();
    globalThis.__asked = [];
    for (const name of ['show', 'focus']) window[name] = () => { globalThis.__asked.push(name); };
  });
  const second = await desktops.start('second copy', first.profile, { hidden: true }).catch(() => null);
  const asked = await first.app.evaluate(() => globalThis.__asked);
  check.fact('secondCopy', { opens: second !== null, bringsTheFirstToTheFront: asked.includes('focus') });
  check.expect(second === null, 'A second copy of the app opens beside the first one, as a new guest.');
  check.expect(asked.includes('focus'), 'Starting the app again does not bring its window to the front.');
  await second?.quit();
}

/** C4: an address that is no route opens the start screen. */
export async function checkUnknownRoute(check, page) {
  await goTo(page, '#/no-such-page');
  await page.waitForSelector('#btn-play');
  const at = await until('the start screen', () => hash(page), (h) => h === '#/', 5_000).catch(() => hash(page));
  check.fact('unknownRoute', `${at}, ${(await text(page, '#btn-play'))} shown`);
  check.expect(at === '#/', `An unknown route stays at ${at}.`);
}
