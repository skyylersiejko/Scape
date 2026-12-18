import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

/**
 * The byte probe (test/tools/budget.probe.ts): real Chrome on the app in emulator mode, with the
 * production rules, limits and /config. Like the browser suites (test/e2e/lib/vitest.e2e.config.ts)
 * it gets one game server from the E2E_* environment; plain `npm test` never runs it, because
 * its file does not end in .test.ts. From bot-demo/:
 *   VITE_FB_PROJECT_ID=demo-scape-budget VITE_FB_LIMITS= E2E_VITE_MODE=emulator E2E_PORT=5740 \
 *     nice -n 19 npx vitest run --config tools/budget/vitest.probe.config.ts
 * It writes test-results/budget/bytes.json; node tools/budget/budget.mjs turns that into the
 * month's budget (docs/multiplayer/OPERATIONS.md).
 */
export default defineConfig({
  root: fileURLToPath(new URL('../../', import.meta.url)),
  cacheDir: '.vitest-cache',
  test: {
    name: 'budget',
    include: ['test/tools/**/*.probe.ts'],
    environment: 'node',
    globalSetup: ['test/e2e/lib/globalSetup.ts'],
    fileParallelism: false,
    testTimeout: 30 * 60_000,
    hookTimeout: 10 * 60_000,
    teardownTimeout: 60_000,
  },
});
