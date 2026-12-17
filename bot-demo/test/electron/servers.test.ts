import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, connect } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { plainServer, serveFiles, silentServer } from '../../tools/electron/lib/servers.mjs';

/** The packaged-app check's own servers (tools/electron/lib/servers.mjs). They must stay on this Mac and say what they were sent. */

/** A port nobody uses right now. */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => { server.close(resolve); });
  return port;
}

let dir = '';
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'scape-servers-'));
  mkdirSync(join(dir, 'dist', 'assets'), { recursive: true });
  writeFileSync(join(dir, 'secret.txt'), 'outside');
  writeFileSync(join(dir, 'dist', 'index.html'), '<p>Scape</p>');
  writeFileSync(join(dir, 'dist', 'assets', 'index.js'), 'export {}');
});
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

describe('serveFiles', () => {
  it('serves the built app, and nothing outside it', async () => {
    const site = await serveFiles(join(dir, 'dist'), await freePort());
    try {
      const page = await fetch(site.url);
      expect([page.status, page.headers.get('content-type'), await page.text()]).toEqual([200, 'text/html; charset=utf-8', '<p>Scape</p>']);
      expect((await fetch(`${site.url}assets/index.js`)).headers.get('content-type')).toBe('text/javascript; charset=utf-8');
      for (const path of ['..%2fsecret.txt', '%2e%2e/secret.txt', 'assets', 'missing.js']) expect((await fetch(`${site.url}${path}`)).status, path).toBe(404);
    } finally {
      await site.close();
    }
    await expect(fetch(site.url)).rejects.toThrow();
  });

  it('stops the run when the port is taken', async () => {
    const port = await freePort();
    const first = await silentServer(port);
    try {
      await expect(serveFiles(dir, port)).rejects.toMatchObject({ stopsTheRun: true, message: expect.stringContaining(String(port)) });
    } finally {
      first.close();
    }
  });
});

it('silentServer takes a connection, says nothing, and hangs up when told', async () => {
  const port = await freePort();
  const server = await silentServer(port);
  let said = '';
  const socket = connect(port, '127.0.0.1');
  const closed = new Promise((resolve) => { socket.on('close', resolve); });
  socket.on('data', (data) => { said += data; });
  socket.on('error', () => {});
  await new Promise((resolve) => { socket.on('connect', resolve); });
  socket.write('hello');
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  expect(server.connections()).toBe(1);
  expect(said).toBe('');
  server.close();
  await closed;
  await vi.waitFor(() => expect(server.connections()).toBe(0));
});

it('plainServer answers without allowing any origin, and keeps what it was told', async () => {
  const server = await plainServer(await freePort());
  try {
    const answer = await fetch(`http://${server.address}/`, { method: 'POST', headers: { origin: 'file://', referer: 'http://x.test/' }, body: '{}' });
    expect(answer.headers.has('access-control-allow-origin')).toBe(false);
    expect(await answer.json()).toEqual({ answer: 42 });
    expect(server.seen).toEqual({ post: { origin: 'file://', referer: 'http://x.test/' } });

    // A WebSocket opens and closes cleanly, so the page prints no error for it.
    const ended = await new Promise<CloseEvent>((resolve) => { new WebSocket(`ws://${server.address}/`).addEventListener('close', resolve); });
    expect(ended.wasClean).toBe(true);
    expect(Object.keys(server.seen)).toContain('webSocket');
  } finally {
    await server.close();
  }
});
