// The lines main.ts needs for the page's place on the servers (src/net/budget.ts): one guard per
// page for the connection, the tabs and the version, instead of retainOnline(). main.ts belongs to
// the integrator, so until they are in, this suite serves the app with them (patchMainPlugin), and
// main-patch.unit.test.ts checks that each still fits today's main.ts exactly. Not a test file.
//
// Once main.ts has them, the plugin leaves it alone and the suite runs on the app as it is.
import type { Plugin } from 'vite';

/** [what main.ts has, what it gets instead, how often it has it]. */
export const MAIN_PATCH: ReadonlyArray<readonly [string, string, number]> = [
  [
    '// element into #app. Online routes hold the database connection (retainOnline) while\n',
    '// element into #app. Online routes hold the database connection (net/budget.ts) while\n',
    1,
  ],
  // 1. Import the page's guard; the routes no longer take the connection themselves.
  [
    "  onlineAvailable,\n  retainOnline,\n  ONLINE_UNAVAILABLE_MESSAGE,\n",
    '  onlineAvailable,\n  ONLINE_UNAVAILABLE_MESSAGE,\n',
    1,
  ],
  [
    "import { ensureGuest } from './net/auth';\n",
    "import { ensureGuest } from './net/auth';\nimport { createOnlinePage } from './net/budget';\n",
    1,
  ],
  // 2. One per page. It does nothing until the first online route opens.
  [
    'let generation = 0;\n',
    'let generation = 0;\n/** The page\'s place on the servers: another tab, an old version, nobody here, no connection (net/budget.ts). */\nconst online = createOnlinePage({ navigate: navigateTo });\n',
    1,
  ],
  // 3. The lobby, the match and the on-demand routes hold the connection through it,
  [
    '  const release = retainOnline();\n',
    '  const release = online.hold();\n',
    2,
  ],
  // 4. and wait until this tab may use it: nothing touches the database before.
  [
    '  openOnlineSession().then(\n',
    '  online.admitted().then(openOnlineSession).then(\n',
    2,
  ],
  // 5. Once signed in: a tab that took over from another one opens its match before it goes on.
  [
    "        if (!event.persisted) endOnlineSession(session);\n      });\n      return session;\n",
    "        if (!event.persisted) endOnlineSession(session);\n      });\n"
      + '      await online.opened({ client, uid: me.uid, cancelSearch: () => void mm.cancel(), leave: () => endOnlineSession(session) });\n'
      + '      return session;\n',
    1,
  ],
];

/** True once main.ts has the lines. */
export const isPatched = (code: string): boolean => code.includes('createOnlinePage(');

/** main.ts with the lines. Throws when one of them doesn't fit any more: main.ts has changed. */
export function patchMain(code: string): string {
  if (isPatched(code)) return code;
  let out = code;
  for (const [before, after, times] of MAIN_PATCH) {
    const found = out.split(before).length - 1;
    if (found !== times) {
      throw new Error(`main.ts has ${JSON.stringify(before.trim().split('\n')[0])} ${found} times, not ${times}: the patch needs updating`);
    }
    out = out.split(before).join(after);
  }
  return out;
}

/** Serves src/main.ts with the lines. */
export function patchMainPlugin(): Plugin {
  return {
    name: 'reconnect-main-patch',
    enforce: 'pre',
    transform(code, id) {
      return id.split('?')[0].endsWith('/src/main.ts') ? patchMain(code) : null;
    },
  };
}
