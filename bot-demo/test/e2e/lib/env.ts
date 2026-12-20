/**
 * Environment knobs for the server and browser of the end-to-end harness. Every
 * script reads them through here; the golden CLI (sp/golden.ts) also reads
 * E2E_SEED and GOLDEN_FILE. test/e2e/README.md has the whole table.
 *
 *   E2E_PORT        port of the server the harness starts (default 5220, strict)
 *   E2E_HOST        interface it binds (default 127.0.0.1)
 *   E2E_SERVER      'dev' = Vite dev server (default), 'dist' = vite build into
 *                   .e2e-dist/<E2E_DIST_NAME> and serve that build statically
 *   E2E_DIST_NAME   folder under .e2e-dist/ for 'dist' (default 'e2e')
 *   E2E_VITE_MODE   Vite --mode for the server (default: Vite's own default)
 *   E2E_BASE_URL    use an already running server (e.g. http://127.0.0.1:5220/bot-demo/)
 *                   instead of starting one; E2E_PORT/E2E_SERVER are then ignored
 *   E2E_HEADED=1    show the browser window (debugging only)
 */

/** First port of the harness agent's range (5220-5229). */
export const DEFAULT_E2E_PORT = 5220;

export type ServerMode = 'dev' | 'dist';

export interface E2EEnv {
  port: number;
  host: string;
  server: ServerMode;
  distName: string;
  viteMode: string | undefined;
  baseURL: string | undefined;
  headed: boolean;
}

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw === '') return DEFAULT_E2E_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`E2E_PORT must be a port number, got ${JSON.stringify(raw)}`);
  }
  return port;
}

export function readE2EEnv(env: NodeJS.ProcessEnv = process.env): E2EEnv {
  const server = env.E2E_SERVER ?? 'dev';
  if (server !== 'dev' && server !== 'dist') {
    throw new Error(`E2E_SERVER must be 'dev' or 'dist', got ${JSON.stringify(server)}`);
  }
  const distName = env.E2E_DIST_NAME || 'e2e';
  if (!/^[A-Za-z0-9._-]+$/.test(distName)) {
    throw new Error(`E2E_DIST_NAME must be a plain folder name, got ${JSON.stringify(distName)}`);
  }
  return {
    port: parsePort(env.E2E_PORT),
    host: env.E2E_HOST || '127.0.0.1',
    server,
    distName,
    viteMode: env.E2E_VITE_MODE || undefined,
    baseURL: env.E2E_BASE_URL || undefined,
    headed: env.E2E_HEADED === '1',
  };
}
