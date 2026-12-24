import { defineConfig } from 'vite';
import { liveProject } from './tools/live';
import { versionLabel } from './tools/versionLabel';

// Electron build: output to dist/ with relative asset paths, which the app serves under app://scape/.
export default defineConfig(({ mode }) => ({
  base: './',
  plugins: [versionLabel()],
  define: liveProject(mode),
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
}));
