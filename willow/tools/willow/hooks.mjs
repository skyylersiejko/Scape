// Lets Node run the game's TypeScript as it is: src/ names its imports without an extension and reads import.meta.env, as Vite has them.
import { registerHooks } from 'node:module';

registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context);
    } catch (error) {
      if (error?.code !== 'ERR_MODULE_NOT_FOUND' || !/^\.\.?\//.test(specifier)) throw error;
      return next(`${specifier}.ts`, context);
    }
  },
  load(url, context, next) {
    const loaded = next(url, context);
    if (!url.includes('/willow/src/') || !loaded.source) return loaded;
    return { ...loaded, source: String(loaded.source).replaceAll('import.meta.env', '({ BASE_URL: "./" })') };
  },
});
