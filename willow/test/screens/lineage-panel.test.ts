// @vitest-environment happy-dom
// "Willow learns from you" in the real lobby screen (src/screens/lobby/LineagePanel.ts), with the real account.ts and
// lineageRows.ts on their stand-in servers: nothing for a guest, "verify first" before the address is verified, the
// switch, and Forget, which asks first.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { accountOf } from '../../src/net/account';
import { DEVICE_LINEAGE_KEY, readLineage, writeLineage } from '../../src/net/lineageRecord';
import { accountLineageOf } from '../../src/net/lineageRows';
import { browserStore } from '../../src/net/store';
import { LobbyScreen } from '../../src/screens/LobbyScreen';
import { LINEAGE_TEXT, lineagePanel } from '../../src/screens/lobby/LineagePanel';
import { FakeWorld } from '../net/account-fakes';
import { FakeMatchmaker, fakeContext, fakeOnline } from './lobby-fakes';

const EMAIL = 'fox@test.invalid';
const FOX = { 'usernames/fox': 'me1', 'profiles/me1': { n: 'Fox', k: 'fox', at: 1 } };
const INBOX = { 'em/fox@test,invalid': 'me1' };
const LESSON = { k: 'k|me:in,in,mf|them:wa|wp:4|dp:0', m: 'k:in.in', n: 1, g: 4.75, u: 0, at: 1 };

let opened: Array<() => void> = [];
const settle = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

async function lobby(user: { email?: string; verified?: boolean } = {}, data: Record<string, unknown> = {}) {
  const world = new FakeWorld({ uid: 'me1', ...user });
  world.put(data);
  const { ctx } = fakeContext();
  const mine = { ...ctx, name: 'Fox', client: world.client };
  const screen = new LobbyScreen(mine, new FakeMatchmaker(), { subscribeOnline: fakeOnline().subscribe, panels: [lineagePanel], account: accountOf(mine) });
  document.body.replaceChildren(screen.getElement());
  opened.push(() => {
    screen.destroy();
    accountLineageOf(mine).stop();
    accountOf(mine).stop();
  });
  await settle();
  return { world, row: () => (world.tree as Record<string, Record<string, unknown> | undefined>).lineage?.me1 as Record<string, unknown> | undefined };
}

const $ = (selector: string) => document.querySelector<HTMLElement>(selector);
const shown = () => {
  const box = $('#lobby-lineage');
  if (!box || box.hidden) return null;
  const visible = (id: string) => { const b = $(id); return b && !b.hidden && !b.closest('[hidden]') ? b.textContent : null; };
  return [$('#lobby-lineage-text')?.textContent, visible('#btn-lineage-toggle'), visible('#btn-lineage-forget')];
};

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  vi.spyOn(console, 'error');
});
afterEach(() => {
  for (const close of opened.splice(0)) close();
  expect(console.error).not.toHaveBeenCalled();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('Willow learns from you, in the lobby', () => {
  it('a guest sees nothing of it', async () => {
    await lobby();
    expect($('#lobby-lineage')?.hidden).toBe(true);
    expect(shown()).toBeNull();
  });

  it('an account whose address is not verified yet: verify first, and nothing to press', async () => {
    await lobby({ email: EMAIL }, FOX);
    expect(shown()).toEqual([LINEAGE_TEXT.verify, null, null]);
  });

  it('off at first; the switch turns it on here at once, and in the database', async () => {
    const { row } = await lobby({ email: EMAIL, verified: true }, { ...FOX, ...INBOX });
    expect(shown()).toEqual([LINEAGE_TEXT.off, 'Turn on', null]);
    $('#btn-lineage-toggle')!.click();
    expect(readLineage(browserStore())).toMatchObject({ of: 'me1', on: true });
    await settle();
    expect(row()).toMatchObject({ on: true, v: 1 });
    expect(shown()).toEqual([LINEAGE_TEXT.on(0), 'Turn off', null]);
    expect($('#btn-lineage-toggle')!.getAttribute('aria-pressed')).toBe('true');
  });

  it('what she has learned, and Forget after a question; Cancel keeps it', async () => {
    writeLineage(browserStore(), { of: 'me1', on: true, v: 3, e: { e000: LESSON, e001: { ...LESSON, k: 'k|two' } }, dirty: [] });
    const { row } = await lobby({ email: EMAIL, verified: true }, { ...FOX, ...INBOX, 'lineage/me1': { on: true, v: 3, at: 1, e: { e000: LESSON, e001: { ...LESSON, k: 'k|two' } } } });
    expect(shown()).toEqual(['On. Willow has learned 2 moves from you.', 'Turn off', LINEAGE_TEXT.forget]);
    $('#btn-lineage-forget')!.click();
    expect($('#lineage-forget-dialog')?.textContent).toContain(LINEAGE_TEXT.forgetTitle);
    $('#btn-lineage-forget-dialog-cancel')!.click();
    await settle();
    expect(row()?.v).toBe(3);
    $('#btn-lineage-forget')!.click();
    $('#btn-lineage-forget-dialog-confirm')!.click();
    await settle();
    expect($('#friends-notice')?.textContent).toBe(LINEAGE_TEXT.forgot);
    expect(readLineage(browserStore())).toMatchObject({ on: true, e: {} });
    expect(row()).toMatchObject({ on: true, v: 1 }); // the switch written again
    expect(shown()).toEqual([LINEAGE_TEXT.on(0), 'Turn off', null]);
  });

  it('off with lessons kept: says so, and Forget is still there', async () => {
    writeLineage(browserStore(), { of: 'me1', on: false, v: 2, e: { e000: LESSON }, dirty: [] });
    await lobby({ email: EMAIL, verified: true }, { ...FOX, ...INBOX, 'lineage/me1': { on: false, v: 2, at: 1, e: { e000: LESSON } } });
    expect(shown()).toEqual([LINEAGE_TEXT.offKept(1), 'Turn on', LINEAGE_TEXT.forget]);
    expect(localStorage.getItem(DEVICE_LINEAGE_KEY)).toContain('"on":false');
  });
});
