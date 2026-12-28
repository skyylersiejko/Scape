// An online match on the screen, with everything that belongs to it. parts/online.ts fetches it when a
// match opens, and ahead of that while the player searches for one.

import type { AppScreen, OnlineContext } from '../main';
import type { Account } from '../net/account';
import type { MatchId } from '../net/contract';
import * as chromeItems from '../screens/match/chrome-items';
import { OnlineMatchScreen } from '../screens/OnlineMatchScreen';
import type { SideTab } from '../ui/RulesTab';

/** `chats` makes the match's Chats tab (the page's chat dock, ui/ChatDock.ts). */
export function createMatchScreen(ctx: OnlineContext, mid: MatchId, account: Account, chats: (() => SideTab) | null = null): AppScreen {
  return new OnlineMatchScreen(ctx, mid, Object.values(chromeItems), account, chats);
}
