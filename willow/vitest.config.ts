import { defineConfig } from 'vitest/config';
import { LIVE_PROJECT } from './tools/live';

// Phase 0 test runner for unit, contract and rules tests (all under test/).
// Rules tests need the Firebase emulators and skip themselves when
// FIREBASE_DATABASE_EMULATOR_HOST is not set.
//
// Browser end-to-end suites (test/e2e/**/*.e2e.test.ts, Chrome via
// playwright-core) never run here: they have their own config,
// test/e2e/lib/vitest.e2e.config.ts (`npm run test:e2e`). The e2e harness's
// pure helpers have plain node unit tests named *.unit.test.ts under test/e2e;
// those run here, as the second project.
// Owner of this file during Phase 0: the `harness` agent.
export default defineConfig({
  cacheDir: '.vitest-cache',
  // The unit tests check the live settings too (test/net/firebase.test.ts); none of them goes online.
  define: { __SCAPE_LIVE_PROJECT__: JSON.stringify(LIVE_PROJECT) },
  test: {
    environment: 'node',
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: ['test/**/*.test.ts'],
          exclude: ['test/e2e/**', 'node_modules/**'],
        },
      },
      {
        extends: true,
        test: {
          name: 'e2e-helpers',
          include: ['test/e2e/**/*.unit.test.ts'],
        },
      },
    ],
  },
});
