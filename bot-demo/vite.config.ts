import { defineConfig, searchForWorkspaceRoot, type Plugin } from 'vite';
import { liveProject } from './tools/live';
import { versionLabel } from './tools/versionLabel';

const base = '/bot-demo/';

/**
 * Asks for the start screen's typeface with the page, and not only once the stylesheet is here: the
 * first text is drawn in it. The website only: the desktop app has the file beside its page, and
 * Chrome can't use a preload from there.
 */
const typefaceWithThePage: Plugin = {
  name: 'typeface-with-the-page',
  transformIndexHtml: () => [{
    tag: 'link',
    attrs: { rel: 'preload', as: 'font', type: 'font/woff2', href: `${base}fonts/press-start-2p/PressStart2P-Regular.woff2`, crossorigin: true },
    injectTo: 'head',
  }],
};

export default defineConfig(({ mode }) => ({
  base,
  plugins: [typefaceWithThePage, versionLabel()],
  define: liveProject(mode),
  // The Rules tab reads the website's rule book (src/rulebook.json), so that the game and the website
  // say the same words. It sits outside this folder; the dev server may serve that one file too.
  server: { fs: { allow: [searchForWorkspaceRoot(process.cwd()), '../src/rulebook.json'] } },
  build: {
    outDir: '../public/bot-demo',
    emptyOutDir: true,
  },
}));
