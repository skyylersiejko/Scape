import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

/**
 * Browser end-to-end suites: test/e2e/**\/*.e2e.test.ts (sp now, mp later).
 * Run with `npm run test:e2e` (all) or `npm run test:e2e:sp`; the default
 * `vitest run` never picks these up (see ../../../vitest.config.ts).
 *
 * One game server for the whole run, started by globalSetup.ts from the E2E_*
 * environment (lib/env.ts) and handed to tests as `inject('e2eBaseURL')`.
 * Files run one at a time: each drives a real Chrome, and the machine is shared
 * with training jobs.
 */
export default defineConfig({
  root: fileURLToPath(new URL('../../../', import.meta.url)),
  cacheDir: '.vitest-cache',
  test: {
    name: 'e2e',
    include: ['test/e2e/**/*.e2e.test.ts'],
    environment: 'node',
    globalSetup: ['test/e2e/lib/globalSetup.ts'],
    fileParallelism: false,
    testTimeout: 10 * 60_000,
    hookTimeout: 10 * 60_000,
    teardownTimeout: 60_000,
  },
});
