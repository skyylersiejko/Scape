// Two tabs of one browser while the player signs in or out in one of them (agent fix-tabs, for B5
// in between.e2e.test.ts). Not a test file.
//
// The sign-in belongs to the whole browser. When the player signs in or out in one tab, a tab that
// another one took over from ("Opened in another tab") loads again for the new player at the same
// moment (src/net/auth.ts followSignIn). Bug E2E-4: the two new pages raced for the one online place
// (src/net/tabLock.ts), and now and then the tab the player was in came up covered by "Scape is open
// in another tab".
import type { Page } from 'playwright-core';
import { expect } from 'vitest';
import { sleep, until } from '../mp/harness.ts';

/**
 * What a tab shows: its cover ('elsewhere', 'left', …), '-' for none, '?' while it loads. A page is
 * loaded once the router has put a screen into #app; an online route has drawn its cover by then.
 */
async function shown(page: Page): Promise<string> {
  return page.evaluate(() => {
    if (!document.getElementById('app')?.firstElementChild) return '?';
    return document.getElementById('online-cover')?.dataset.cover || '-';
  }).catch(() => '?');
}

/** How often `page` loads from now on; a load that the next one cuts off counts as well. */
function loadsOf(page: Page): () => number {
  let loads = 0;
  page.on('request', (request) => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) loads += 1;
  });
  return () => loads;
}

/** Marks this load of the page; a new load has no mark. */
const mark = (page: Page) => page.evaluate(() => { (window as unknown as { tabsMark?: boolean }).tabsMark = true; });
const marked = (page: Page) => page.evaluate(() => (window as unknown as { tabsMark?: boolean }).tabsMark === true).catch(() => true);

export interface PlayerChange {
  /** What each tab showed, every change, from the press on: "<s> s <here> | <away>". */
  readonly seen: string[];
  /** How often each tab loaded meanwhile. */
  readonly loads: { readonly here: number; readonly away: number };
}

/**
 * The player signs in or out in `here` (`press`), the online tab, while `away` has stepped back.
 * `done` says when `here` has the new player. Then, and for 3 s more:
 * - `here` is the online one: it never showed a cover, "Scape is open in another tab" least of all;
 * - `away` showed nothing but "Opened in another tab", also after it had loaded again;
 * - each loaded exactly once.
 */
export async function changePlayer(here: Page, away: Page, press: () => Promise<void>, done: () => Promise<boolean>): Promise<PlayerChange> {
  expect([await shown(here), await shown(away)], 'before the change').toEqual(['-', 'left']);
  await mark(away);
  const loads = { here: loadsOf(here), away: loadsOf(away) };
  const seen: string[] = [];
  const covers = { here: new Set<string>(), away: new Set<string>() };
  const started = Date.now();
  let watching = true;
  const watched = (async () => {
    let last = '';
    while (watching) {
      const now = { here: await shown(here), away: await shown(away) };
      covers.here.add(now.here);
      covers.away.add(now.away);
      const line = `${now.here} | ${now.away}`;
      if (line !== last) seen.push(`${((Date.now() - started) / 1000).toFixed(1)} s ${line}`);
      last = line;
      await sleep(50);
    }
  })();

  try {
    await press();
    await until('the new player in the tab the player is in, and the other tab loaded again',
      async () => [await done(), await marked(away), await shown(away)] as const,
      ([ready, sameLoad, other]) => ready && !sameLoad && other !== '?', 30_000);
    await sleep(3_000); // whatever follows
  } finally {
    watching = false;
    await watched;
  }

  expect([...covers.here].filter((cover) => cover !== '-' && cover !== '?'), `the tab the player is in showed: ${seen.join('; ')}`).toEqual([]);
  expect([...covers.away].filter((cover) => cover !== 'left' && cover !== '?'), `the other tab showed: ${seen.join('; ')}`).toEqual([]);
  expect([await shown(here), await shown(away)], 'at the end').toEqual(['-', 'left']);
  const counted = { here: loads.here(), away: loads.away() };
  expect(counted, 'loads of each tab').toEqual({ here: 1, away: 1 });
  return { seen, loads: counted };
}
