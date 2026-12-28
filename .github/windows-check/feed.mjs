// A feed for updates on this machine: the files of one folder, whole or one range at a time. Every request is a line
// in its log, which it writes itself: whoever has started it may be gone long before it is.
//   node feed.mjs <folder> <log>      (http://127.0.0.1:48261)
import { appendFileSync, createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { basename, join } from 'node:path';

const [, , folder, log] = process.argv;
const say = (line) => appendFileSync(log, `${new Date().toISOString().slice(11, 23)} ${line}\n`);
process.on('uncaughtException', (error) => { say(error.stack); process.exit(1); });
createServer((request, response) => {
  const file = join(folder, basename(new URL(request.url, 'http://127.0.0.1').pathname));
  if (!existsSync(file) || !statSync(file).isFile()) {
    say(`${request.method} ${request.url} -> 404`);
    response.writeHead(404).end();
    return;
  }
  const { size } = statSync(file);
  const [, first, last] = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? '') ?? [];
  const start = Number(first ?? 0);
  const end = last ? Math.min(Number(last), size - 1) : size - 1;
  const part = first !== undefined;
  say(`${request.method} ${request.url} -> ${part ? 206 : 200} ${start}-${end}/${size}`);
  response.writeHead(part ? 206 : 200, { 'content-length': end - start + 1, 'accept-ranges': 'bytes', ...(part ? { 'content-range': `bytes ${start}-${end}/${size}` } : {}) });
  createReadStream(file, { start, end }).on('error', () => response.destroy()).pipe(response);
}).listen(48261, '127.0.0.1', () => say(`serving ${folder}`));
