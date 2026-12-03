import { defineConfig } from 'vitest/config';

// Phase 0 test runner for unit, contract and rules tests (all under test/).
// Browser end-to-end tests live in test/e2e and run through playwright-core,
// not through vitest. Rules tests need the Firebase emulators and skip
// themselves when FIREBASE_DATABASE_EMULATOR_HOST is not set.
// Owner of this file during Phase 0: the `harness` agent.
export default defineConfig({
  cacheDir: '.vitest-cache',
  test: {
    include: ['test/**/*.test.ts'],
    exclude: ['test/e2e/**', 'node_modules/**'],
    environment: 'node',
  },
});
