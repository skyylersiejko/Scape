// @vitest-environment happy-dom
// "Report name" on a profile (ui/ProfileCard.ts, with the report dialog of ui/ReportDialog.ts),
// on the fake database of chat-fakes.ts with the real account.ts and config.ts: on another player's
// profile with a username, for a viewer who may report a name, and nowhere else.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ShellContext } from '../../src/main';
import { accountOf } from '../../src/net/account';
import { ProfileScreen } from '../../src/screens/ProfileScreen';
import { PROFILE_TEXT } from '../../src/ui/ProfileCard';
import { productionConfig } from '../../tools/config/lib/config.mjs';
import { FakePage, FakeServer, guest, poster, settle } from '../net/chat-fakes';
import { FakeMatchmaker } from './lobby-fakes';

const NOON = Date.UTC(2026, 11, 18, 12, 0);
const DAY = 86_400_000;

let server: FakeServer;
const screens: Array<{ screen: ProfileScreen; page: FakePage }> = [];

/** The profile of `uid` as `page`'s player sees it, once everything has arrived. */
async function open(page: FakePage, uid: string): Promise<void> {
  const ctx: ShellContext = { ...page.ctx, mm: new FakeMatchmaker() };
  const screen = new ProfileScreen(ctx, uid);
  screens.push({ screen, page });
  document.body.replaceChildren(screen.getElement());
  await settle();
}
const button = () => document.querySelector<HTMLButtonElement>('#pf-actions #btn-pf-report-name');
/** The button's words while the viewer can see it, else null. */
const shown = () => {
  const found = button();
  return found && !found.hidden ? found.textContent : null;
};

beforeEach(() => {
  vi.useFakeTimers({ now: NOON });
  localStorage.clear();
  vi.spyOn(console, 'error');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  server = new FakeServer();
  server.put({ config: productionConfig(), 'profiles/bob1': { n: 'Bob', k: 'bob', at: NOON - 40 * DAY } });
});
afterEach(() => {
  for (const { screen, page } of screens.splice(0)) {
    screen.destroy();
    accountOf(page.ctx).stop();
  }
  document.body.replaceChildren();
  expect(console.error).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('"Report name" on a profile', () => {
  it("is beside the friends' button on another player's profile with a username, and reports that name", async () => {
    await open(poster(server, 'me1', 'Ann'), 'bob1');
    expect(shown()).toBe(PROFILE_TEXT.reportName);
    const [friend, report] = document.querySelectorAll('#pf-actions > button');
    expect([friend.classList.contains('friends-player-button'), report.id]).toEqual([true, 'btn-pf-report-name']);
    button()!.click();
    await settle();
    const dialog = document.querySelector<HTMLElement>('#mod-report-dialog')!;
    expect(dialog.textContent).toContain('Report Bob');
    // A name report offers only its own reason, chosen already.
    expect([...dialog.querySelectorAll('#mod-report-why .mod-choice')].map((choice) => choice.textContent)).toEqual(['Offensive name']);
    expect(dialog.querySelector<HTMLInputElement>('input[name="mod-report-why"][value="name"]')?.checked).toBe(true);
    dialog.querySelector<HTMLButtonElement>('#btn-mod-report-dialog-cancel')!.click();
    await settle();
  });

  it("isn't there for a guest viewer, on the own profile, or for a player without a username", async () => {
    await open(guest(server, 'me1'), 'bob1');
    expect(button()).toBeNull();
    await open(poster(server, 'me2', 'Ann'), 'cat1'); // cat1 has no profile
    expect(button()).toBeNull();
    await open(poster(server, 'me3', 'Dee'), 'me3');
    expect(button()).toBeNull();
  });

  it('hides while reports are closed, and comes back when they open', async () => {
    await open(poster(server, 'me1', 'Ann'), 'bob1');
    expect(shown()).toBe(PROFILE_TEXT.reportName);
    server.put({ 'config/limits/repDay': null });
    await settle();
    expect([button() !== null, shown()]).toEqual([true, null]);
    server.put({ 'config/limits/repDay': productionConfig().limits.repDay });
    await settle();
    expect(shown()).toBe(PROFILE_TEXT.reportName);
  });
});
