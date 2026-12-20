// Two tabs of one browser while the player signs in or out in one of them (agent fix-tabs, for B5
// in between.e2e.test.ts). Not a test file.
//
// The sign-in belongs to the whole browser. When the player signs in or out in one tab, that tab
// loads again, and so does, at the same moment, another tab that has signed in before (src/net/
// auth.ts followSignIn). Bug E2E-4: the two new pages raced for the one online place (src/net/
// tabLock.ts), and now and then the tab the player was in came up covered by "Scape is open in
// another tab". A tab that asks for the place ("Scape is open in another tab") tries it again every
// 2 s, and may get it while the tab the player is in loads again; that tab's new page takes it back.
import type { Page } from 'playwright-core';
import { expect } from 'vitest';
import { sleep, until } from '../mp/harness.ts';

/** src/net/tabLock.ts ONLINE_LOCK (that module would bring the match code along into this process). */
const ONLINE_LOCK = 'scape-online';

/**
 * What a tab shows: its cover ('elsewhere', 'left', …), '-' for none, '?' while it loads. A page is
 * loaded once the router has put a screen into #app, an online one once it says "Connecting…" no
 * longer: the online part, which draws the cover, is still on its way until then.
 */
async function shown(page: Page): Promise<string> {
  return page.evaluate(() => {
    const cover = document.getElementById('online-cover')?.dataset.cover;
    if (cover) return cover;
    const loading = !document.getElementById('app')?.firstElementChild
      || document.getElementById('online-message')?.textContent === 'Connecting…';
    return loading ? '?' : '-';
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

/** True while no tab of the page's browser holds the online place (navigator.locks). */
export const lockFree = (page: Page): Promise<boolean> => page.evaluate(async (name) =>
  !(await navigator.locks.query()).held?.some((lock) => lock.name === name), ONLINE_LOCK).catch(() => false);

export interface PlayerChange {
  /** What each tab showed, every change, from the press on: "<s> s <here> | <away>". */
  readonly seen: string[];
  /** How often each tab loaded meanwhile. */
  readonly loads: { readonly here: number; readonly away: number };
  /** The other tab's cover before and after. 'elsewhere' then 'left': it got the place in between, and gave it back. */
  readonly other: { readonly before: string; readonly after: string };
}

/**
 * The player signs in or out in `here` (`press`), the online tab. `done` says when `here` has the new
 * player. The other tab, `away`, has stepped back ("Opened in another tab") or asks ("Scape is open
 * in another tab"); it loads again `awayLoads` times: once if it has signed in before, else never.
 * Then, and for 3 s more:
 * - `here` is the online one: it never showed a cover, "Scape is open in another tab" least of all;
 * - `away`, stepped back, showed nothing but that, also after it had loaded again; asking, it may
 *   have got the place for a moment, and ends asking or stepped back;
 * - `here` loaded exactly once, `away` `awayLoads` times.
 */
export async function changePlayer(
  here: Page, away: Page, press: () => Promise<void>, done: () => Promise<boolean>, awayLoads = 1,
): Promise<PlayerChange> {
  const before = await shown(away);
  expect([await shown(here), before], 'before the change').toEqual(['-', expect.stringMatching(/^(left|elsewhere)$/)]);
  const allowed = before === 'left' ? ['left'] : ['elsewhere', 'left', '-'];
  const ends = before === 'left' ? ['left'] : ['elsewhere', 'left'];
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
    await until('the new player in the tab the player is in, and the other tab loaded again if it does',
      async () => [await done(), await marked(away), await shown(away)] as const,
      ([ready, sameLoad, other]) => ready && (awayLoads === 0 || !sameLoad) && other !== '?', 30_000,
    ).catch((error: unknown) => {
      throw new Error(`${error instanceof Error ? error.message : String(error)}; the tabs showed: ${seen.join('; ')}`);
    });
    await sleep(3_000); // whatever follows
  } finally {
    watching = false;
    await watched;
  }

  expect([...covers.here].filter((cover) => cover !== '-' && cover !== '?'), `the tab the player is in showed: ${seen.join('; ')}`).toEqual([]);
  expect([...covers.away].filter((cover) => !allowed.includes(cover) && cover !== '?'), `the other tab showed: ${seen.join('; ')}`).toEqual([]);
  const after = await shown(away);
  expect([await shown(here), ends.includes(after)], `at the end: ${after}`).toEqual(['-', true]);
  const counted = { here: loads.here(), away: loads.away() };
  expect(counted, 'loads of each tab').toEqual({ here: 1, away: awayLoads });
  return { seen, loads: counted, other: { before, after } };
}
