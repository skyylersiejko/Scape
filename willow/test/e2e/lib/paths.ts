import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

/** Absolute path of `willow/` (this file is `willow/test/e2e/lib/paths.ts`). */
export const GAME_DIR = fileURLToPath(new URL('../../../', import.meta.url)).replace(/\/$/, '');

/** Screenshots, HTML dumps and other failure artefacts. Git-ignored locally. */
export const TEST_RESULTS_DIR = join(GAME_DIR, 'test-results');

/** Throwaway builds for the static-server mode. Git-ignored locally. */
export const E2E_DIST_DIR = join(GAME_DIR, '.e2e-dist');

/** The Vite config the game is served with. */
export const VITE_CONFIG_FILE = join(GAME_DIR, 'vite.config.ts');
