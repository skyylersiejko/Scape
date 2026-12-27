// The tab's title calls a player who is in another tab: "(Your turn) Scape" while the match waits
// for them. The page's own title is back as soon as they look, or when they need not.
import type { OnlineMatchSession } from '../match/online/session';
import type { MatchChromeItem, MountedItem } from '../screens/match/chrome';

export const YOUR_TURN_TITLE = '(Your turn) Scape';
/** The title waits this long: a window that auto-pass closes by itself is over before that. */
export const TITLE_AFTER_MS = 1_500;

/** Draws nothing; it is an item so that it lives exactly as long as the match is on screen. */
export const tabTitle: MatchChromeItem = { id: 'tab-title', slot: 'top', order: 90, mount: (ctx) => mountTabTitle(ctx.session) };

export function mountTabTitle(session: Pick<OnlineMatchSession, 'phase' | 'head' | 'picks' | 'viewerUid'>): MountedItem {
  const own = document.title;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const waitsForMe = (): boolean =>
    session.phase === 'picking' ? session.picks().mine === null
      : session.phase === 'playing' && session.head()?.toAct === session.viewerUid;

  function update(): void {
    if (document.hidden && waitsForMe()) {
      timer ??= setTimeout(() => {
        document.title = YOUR_TURN_TITLE;
      }, TITLE_AFTER_MS);
    } else {
      restore();
    }
  }

  function restore(): void {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    if (document.title === YOUR_TURN_TITLE) document.title = own;
  }

  document.addEventListener('visibilitychange', update);
  return {
    update,
    dispose() {
      document.removeEventListener('visibilitychange', update);
      restore();
    },
  };
}
