// npm run kit: makes the print-and-play kit that scapecg.com offers, src/res/Scape_Kit.zip at the root of the
// repository. Vite serves the rule book's page (page/rulebook.html, which reads the website's own files), Chrome prints
// it to the PDF, and the zip takes the PDF, the deck list and the pictures:
//   Scape_Kit/Scape_Rule_Book.pdf, Scape_Kit/decklist.txt, Scape_Kit/cards/<card>.png, the backs and the logo.
// Nothing is written if the page misses a word of what it must show, a picture or a typeface, or shows an error; nor if
// the PDF holds a local path or address. The zip's comment carries the fingerprint of what it was made from
// (lib/fingerprint.mjs), which test/tools/kit.test.ts checks: after a change to the rule book or the cards, run this again.
import { readFileSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createServer } from 'vite';
import { commentOf, fingerprint } from './lib/fingerprint.mjs';
import { writeZip } from './lib/zip.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '../../..');
const KIT = join(REPO, 'src/res/Scape_Kit.zip');
const FOLDER = 'Scape_Kit/';

/** Words with their spaces made one, to compare what a page shows with what it should. */
const squash = (text) => text.replace(/\s+/g, ' ').trim();

/** The page printed, with what it reported (window.kit): its deck list, its pictures, the words it must show. */
async function print() {
  // The repository is the root, so that the page reaches the website's files; nothing else of Vite's is wanted.
  const server = await createServer({
    configFile: false,
    root: REPO,
    publicDir: false,
    envDir: HERE,
    appType: 'mpa',
    logLevel: 'warn',
    clearScreen: false,
    css: { postcss: {} },
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { host: '127.0.0.1', port: 5296, strictPort: false, hmr: false, watch: null, fs: { allow: [REPO] } },
  });
  await server.listen();
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const page = await browser.newPage();
    const problems = [];
    page.on('pageerror', (error) => problems.push(`page error: ${error.message}`));
    page.on('console', (message) => message.type() === 'error' && problems.push(`console: ${message.text()}`));
    page.on('requestfailed', (request) => problems.push(`not loaded: ${new URL(request.url()).pathname}`));
    page.on('response', (response) => response.status() >= 400 && problems.push(`${response.status()}: ${new URL(response.url()).pathname}`));
    await page.goto(new URL('bot-demo/tools/kit/page/rulebook.html', server.resolvedUrls.local[0]).href);
    await page.waitForFunction(() => window.kit !== undefined, null, { timeout: 60_000 });
    const kit = await page.evaluate(() => window.kit);
    const shown = squash(await page.evaluate(() => document.body.innerText));
    problems.push(...kit.problems, ...kit.expected.filter((words) => !shown.includes(squash(words))).map((words) => `not on the page: ${words}`));
    if (problems.length > 0) throw new Error(`The rule book's page is not right; nothing written:\n  ${problems.join('\n  ')}`);
    const pdf = await page.pdf({ printBackground: true, preferCSSPageSize: true });
    return { kit, pdf };
  } finally {
    await browser.close();
    await server.close();
  }
}

const { kit, pdf } = await print();

// The PDF's words of its own (its title, its maker, its links) must not tell where it was made.
const raw = pdf.toString('latin1');
const user = userInfo().username;
const local = [REPO, '/Users/', '/home/', '127.0.0.1', 'localhost', 'file:', ...(user.length >= 3 ? [user] : [])].filter((s) => raw.includes(s));
if (local.length > 0) throw new Error(`The PDF holds ${local.join(', ')}; nothing written.`);

const pictures = kit.pictures.map(([, file]) => file);
const entries = [
  [FOLDER, null],
  [`${FOLDER}Scape_Rule_Book.pdf`, pdf],
  [`${FOLDER}decklist.txt`, Buffer.from(kit.deckList, 'utf8')],
  [`${FOLDER}cards/`, null],
  ...kit.pictures.map(([name, file]) => [`${FOLDER}${name}`, readFileSync(join(REPO, file))]),
];
const zip = writeZip(entries, { comment: commentOf(fingerprint(REPO, pictures)) });
writeFileSync(KIT, zip);

const pages = (raw.match(/\/Type\s*\/Page\b(?!s)/g) ?? []).length;
console.log(`Scape_Kit.zip: ${entries.length} entries, ${(zip.length / 1024).toFixed(0)} KB; the rule book ${pages} pages, ${(pdf.length / 1024).toFixed(0)} KB.`);
