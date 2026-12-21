import { defineConfig, type Plugin } from 'vite';
import { liveProject } from './tools/live';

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
  plugins: [typefaceWithThePage],
  define: liveProject(mode),
  build: {
    outDir: '../public/bot-demo',
    emptyOutDir: true,
  },
}));
