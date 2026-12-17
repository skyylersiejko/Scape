// Looks for anything in the staged app's files that could lead to a real Firebase project.
// Pure, so test/electron tests it in plain `npm test`. check-packaged.mjs runs it before it
// starts the app, and refuses to start when it finds something.

const API_KEY = /AIza[0-9A-Za-z_-]{30,}/g;
const APP_ID = /\b1:\d{6,}:(?:web|ios|android):[0-9a-f]{8,}\b/g;
// A literal "<project>.<host>". The SDK's own code builds such names from a variable
// (`${projectId}-default-rtdb.firebaseio.com`) or names the host alone; neither matches.
const HOSTS = /(?<![\w${}.-])([a-z0-9][a-z0-9-]*)\.(?:firebaseapp\.com|web\.app|appspot\.com|firebasestorage\.app|firebaseio\.com|[a-z0-9-]+\.firebasedatabase\.app)/g;

/**
 * Everything in `text` that belongs to a real project, as { kind, value }. `projects` are the real
 * project ids (from .firebaserc). Keys are returned cut short, so a report never repeats one.
 */
export function realFirebase(text, projects = []) {
  const found = [];
  for (const [key] of text.matchAll(API_KEY)) found.push({ kind: 'API key', value: `${key.slice(0, 6)}…` });
  for (const [id] of text.matchAll(APP_ID)) found.push({ kind: 'app id', value: `${id.slice(0, 6)}…` });
  for (const id of projects) if (text.includes(id)) found.push({ kind: 'project id', value: id });
  for (const [host, label] of text.matchAll(HOSTS)) {
    if (!label.startsWith('demo-')) found.push({ kind: 'project host', value: host });
  }
  return found;
}

/** The project ids a .firebaserc names. */
export function projectsOf(firebaserc) {
  const { projects = {}, targets = {} } = JSON.parse(firebaserc);
  return [...new Set([...Object.values(projects), ...Object.keys(targets)])];
}

/**
 * The VITE_FB_* settings Vite wrote into the built code: name → every different value. The app
 * reads its online configuration from them (src/net/firebase.ts, resolveOnlineConfig).
 */
export function builtSettings(code) {
  const out = {};
  for (const [, name, value] of code.matchAll(/\b(VITE_FB_[A-Z_]+):\s*"([^"]*)"/g)) {
    out[name] ??= [];
    if (!out[name].includes(value)) out[name].push(value);
  }
  return out;
}

/** The settings as one env, or null when a copy of them disagrees or they are not for the emulators. */
export function emulatorSettings(settings) {
  const entries = Object.entries(settings);
  if (entries.some(([, values]) => values.length !== 1)) return null;
  const env = Object.fromEntries(entries.map(([name, [value]]) => [name, value]));
  return env.VITE_FB_MODE === 'emulator' && /^demo-/.test(env.VITE_FB_PROJECT_ID ?? '') ? env : null;
}
