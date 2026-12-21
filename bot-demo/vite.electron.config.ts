import { defineConfig } from 'vite';
import { liveProject } from './tools/live';

// Electron build: output to dist/ with relative asset paths, which the app serves under app://scape/.
export default defineConfig(({ mode }) => ({
  base: './',
  define: liveProject(mode),
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
}));
