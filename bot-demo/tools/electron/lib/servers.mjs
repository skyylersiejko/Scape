// This script's own servers, all on 127.0.0.1: the built app over http for the browser (C10), a
// server that never answers (C3), and one that writes down what it is sent (C6).
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { extname, join, normalize, sep } from 'node:path';
import { CannotRun } from './stage.mjs';

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png',
};

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', (error) => reject(new CannotRun(`port ${port} cannot be used: ${error.message}`)));
    server.listen(port, '127.0.0.1', resolve);
  });
}

function closeHttp(server) {
  return new Promise((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
}

/** Serves the files of `dir`. Resolves to { url, close }. */
export async function serveFiles(dir, port) {
  const server = createHttpServer((request, response) => {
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
  await listen(server, port);
  return { url: `http://127.0.0.1:${port}/`, close: () => closeHttp(server) };
}

/** Takes connections and never says a word. Resolves to { address, connections, close }. */
export async function silentServer(port) {
  const sockets = new Set();
  const server = createTcpServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
  });
  await listen(server, port);
  return {
    address: `127.0.0.1:${port}`,
    connections: () => sockets.size,
    close: () => {
      for (const socket of sockets) socket.destroy();
      if (server.listening) server.close();
    },
  };
}

/**
 * Answers every request with {"answer": 42} and no word about CORS (no Access-Control-Allow-Origin),
 * and takes WebSockets. `seen` keeps what each kind of request said about where it came from:
 * { post: { origin, referer }, webSocket: { … }, options: { … } }. Resolves to { address, seen, close }.
 */
export async function plainServer(port) {
  const seen = {};
  const note = (kind, { headers }) => {
    seen[kind] = { origin: headers.origin ?? null, referer: headers.referer ?? null };
  };
  const server = createHttpServer((request, response) => {
    note(request.method.toLowerCase(), request);
    response.writeHead(200, { 'content-type': 'application/json' }).end('{"answer":42}');
  });
  server.on('upgrade', (request, socket) => {
    note('webSocket', request);
    // RFC 6455: accept the connection, then close it at once (an empty close frame).
    const accept = createHash('sha1').update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.on('error', () => {});
    socket.resume(); // read the other side's close frame, or the connection never ends
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.end(Buffer.from([0x88, 0x00]));
  });
  await listen(server, port);
  return { address: `127.0.0.1:${port}`, seen, close: () => closeHttp(server) };
}
