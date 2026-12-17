// The opponent: the same build in a headless Chrome page, served from this Mac. Running the same
// files over http also tells whether something that fails in the app fails because of file://.
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';
import { CannotRun } from './stage.mjs';
import { launchChrome, newE2EContext, PROBE_SCRIPT } from './suite.mjs';

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png',
};

/** Serves `dir` on 127.0.0.1:`port`. Resolves to { url, close }. */
export async function serve(dir, port) {
  const server = createServer((request, response) => {
    const path = decodeURIComponent(new URL(request.url ?? '/', 'http://localhost').pathname);
    if (path === '/favicon.ico') {
      response.writeHead(204).end();
      return;
    }
    const file = normalize(join(dir, path.endsWith('/') ? `${path}index.html` : path));
    if (!file.startsWith(dir + sep) || !existsSync(file) || !statSync(file).isFile()) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' });
    createReadStream(file).pipe(response);
  });
  await new Promise((resolve, reject) => {
    server.once('error', (error) => reject(new CannotRun(`port ${port}: ${error.message}`)));
    server.listen(port, '127.0.0.1', resolve);
  });
  return {
    url: `http://127.0.0.1:${port}/`,
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

/** One headless Chrome with one player in it. Resolves to { page, console, version, close }. */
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
