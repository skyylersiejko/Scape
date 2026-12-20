import { join } from 'node:path';
import { build, createServer, preview } from 'vite';
import { BOT_DEMO_DIR, E2E_DIST_DIR, VITE_CONFIG_FILE } from './paths.ts';
import { readE2EEnv, type E2EEnv, type ServerMode } from './env.ts';

/** A running game server (or an external one the harness was pointed at). */
export interface E2EServer {
  /** Game URL including the Vite base path, e.g. `http://127.0.0.1:5220/bot-demo/`. */
  url: string;
  /** `http://host:port` */
  origin: string;
  kind: ServerMode | 'external';
  /** Stops the server. A no-op for external servers. Safe to call twice. */
  close(): Promise<void>;
}

export interface StartServerOptions {
  /** 'dev' (Vite dev server, default) or 'dist' (build into .e2e-dist/<distName>, then serve it). */
  mode?: ServerMode;
  port?: number;
  host?: string;
  /** Folder under .e2e-dist/ for 'dist' mode. */
  distName?: string;
  /** Vite --mode (e.g. 'emulator' once the fb agent's .env.emulator exists). */
  viteMode?: string;
  /** How long to wait for the first successful page load. */
  readyTimeoutMs?: number;
}

const READY_MARKER = 'id="app"';

/**
 * Poll `url` until it answers 200 with the game's index.html.
 * Uses the Node fetch, so it also works for servers the harness did not start.
 */
export async function waitForHttpOk(url: string, timeoutMs = 30_000, mustContain = READY_MARKER): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = 'no response';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { redirect: 'follow' });
      const body = await res.text();
      if (res.ok && body.includes(mustContain)) return;
      last = `HTTP ${res.status}${res.ok ? `, body without ${JSON.stringify(mustContain)}` : ''}`;
    } catch (e) {
      last = String((e as Error).cause ?? e);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Server at ${url} not ready after ${timeoutMs} ms (${last})`);
}

function portHint(e: unknown, port: number): Error {
  const msg = String((e as Error)?.message ?? e);
  if (/already in use|EADDRINUSE/i.test(msg)) {
    return new Error(`Port ${port} is already in use. Stop whatever holds it or set E2E_PORT to another port in your agent's range. (${msg})`);
  }
  return e instanceof Error ? e : new Error(msg);
}

function joinBase(origin: string, base: string): string {
  return origin + (base.startsWith('/') ? base : `/${base}`);
}

/**
 * Start the game on `host:port` and resolve once it serves index.html.
 *
 * 'dev' runs Vite's dev server in this process (no HMR, no file watcher, so a file
 * saved mid-run cannot reload the page). 'dist' runs `vite build` into
 * `.e2e-dist/<distName>` (never into dist/, public/bot-demo or build/) and serves
 * that folder with `vite preview`. Both use the project's vite.config.ts, so the
 * `/bot-demo/` base path is the real one.
 */
export async function startServer(opts: StartServerOptions = {}): Promise<E2EServer> {
  const mode = opts.mode ?? 'dev';
  const port = opts.port ?? 5220;
  const host = opts.host ?? '127.0.0.1';
  const origin = `http://${host}:${port}`;
  const readyTimeoutMs = opts.readyTimeoutMs ?? 60_000;
  let closed = false;

  if (mode === 'dev') {
    const server = await createServer({
      root: BOT_DEMO_DIR,
      configFile: VITE_CONFIG_FILE,
      mode: opts.viteMode,
      logLevel: 'warn',
      clearScreen: false,
      server: { host, port, strictPort: true, hmr: false, watch: null },
    });
    try {
      await server.listen();
    } catch (e) {
      await server.close();
      throw portHint(e, port);
    }
    const url = joinBase(origin, server.config.base);
    const close = async () => {
      if (closed) return;
      closed = true;
      await server.close();
    };
    try {
      await waitForHttpOk(url, readyTimeoutMs);
    } catch (e) {
      await close();
      throw e;
    }
    return { url, origin, kind: 'dev', close };
  }

  const outDir = join(E2E_DIST_DIR, opts.distName ?? 'e2e');
  await build({
    root: BOT_DEMO_DIR,
    configFile: VITE_CONFIG_FILE,
    mode: opts.viteMode,
    logLevel: 'error',
    clearScreen: false,
    build: { outDir, emptyOutDir: true },
  });
  let server;
  try {
    server = await preview({
      root: BOT_DEMO_DIR,
      configFile: VITE_CONFIG_FILE,
      mode: opts.viteMode,
      logLevel: 'warn',
      clearScreen: false,
      build: { outDir },
      preview: { host, port, strictPort: true, open: false },
    });
  } catch (e) {
    throw portHint(e, port);
  }
  const previewServer = server;
  const url = joinBase(origin, previewServer.config.base);
  const close = async () => {
    if (closed) return;
    closed = true;
    await previewServer.close();
  };
  try {
    await waitForHttpOk(url, readyTimeoutMs);
  } catch (e) {
    await close();
    throw e;
  }
  return { url, origin, kind: 'dist', close };
}

/**
 * The server the environment asks for: `E2E_BASE_URL` (used as is, never stopped)
 * or a new one from `E2E_SERVER` / `E2E_PORT` / `E2E_HOST` / `E2E_DIST_NAME` / `E2E_VITE_MODE`.
 */
export async function startServerFromEnv(env: E2EEnv = readE2EEnv()): Promise<E2EServer> {
  if (env.baseURL) {
    const url = env.baseURL.endsWith('/') ? env.baseURL : `${env.baseURL}/`;
    await waitForHttpOk(url);
    return { url, origin: new URL(url).origin, kind: 'external', close: async () => {} };
  }
  return startServer({
    mode: env.server,
    port: env.port,
    host: env.host,
    distName: env.distName,
    viteMode: env.viteMode,
  });
}
