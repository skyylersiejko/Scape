// The live project, and the one kind of build that goes online with it: `vite build --mode live`, with the
// project's settings from bot-demo/.env.live.local, a file that git ignores (release.sh). They are public in
// every copy of the game anyway, but a scanner flags such keys in a public repository. Every other build has
// no real project in it at all (src/net/firebase.ts, LIVE_PROJECT_ID).
import { loadEnv } from 'vite';
import { liveSettings } from '../src/net/firebase';

export const LIVE_PROJECT = 'scape-fc6ca';

/**
 * Vite's `define` for a build in `mode`: the live project for a live build, none for any other. A live build
 * whose settings the game would refuse is refused itself, before anything is built.
 */
export function liveProject(mode: string, envDir = process.cwd()): Record<string, string> {
  if (mode !== 'live') return { __SCAPE_LIVE_PROJECT__: JSON.stringify('') };
  const env = loadEnv(mode, envDir, 'VITE_FB_');
  const checked = env.VITE_FB_MODE?.trim() === 'live' ? liveSettings(env, LIVE_PROJECT) : { ok: false, reason: 'VITE_FB_MODE is not "live"' };
  if (!checked.ok) {
    throw new Error(`A live build needs the live project's settings in bot-demo/.env.live.local: ${checked.reason}.`);
  }
  return { __SCAPE_LIVE_PROJECT__: JSON.stringify(LIVE_PROJECT) };
}
