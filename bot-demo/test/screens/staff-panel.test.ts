// @vitest-environment happy-dom
// The staff's way to #/admin (screens/lobby/StaffPanel.ts) in the real lobby screen, with the role
// read from the stand-in database: nobody else sees it, and it follows the role while it is open.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LobbyScreen } from '../../src/screens/LobbyScreen';
import { accountPanel } from '../../src/screens/lobby/AccountPanel';
import * as panelItems from '../../src/screens/lobby/panel-items';
import { STAFF_TEXT, staffPanel } from '../../src/screens/lobby/StaffPanel';
import { FakeWorld } from '../net/account-fakes';
import { FakeMatchmaker, fakeContext, fakeOnline, searching } from './lobby-fakes';

const opened: Array<() => void> = [];
const settle = () => vi.advanceTimersByTimeAsync(0);

async function lobby(data: Record<string, unknown> = {}) {
  const world = new FakeWorld({ uid: 'me1' });
  world.put(data);
  const { ctx, navigate } = fakeContext();
  const mm = new FakeMatchmaker();
  const screen = new LobbyScreen({ ...ctx, client: world.client }, mm, { subscribeOnline: fakeOnline().subscribe, panels: [staffPanel] });
  document.body.replaceChildren(screen.getElement());
  opened.push(() => screen.destroy());
  await settle();
  return { world, navigate, mm, screen };
}

const $ = (selector: string) => document.querySelector<HTMLElement>(selector);
/** What the panel says and its button, or null while it is hidden. */
const says = () => {
  const panel = $('#lobby-staff');
  return panel && !panel.hidden ? [$('#lobby-staff-text')?.textContent, $('#btn-lobby-staff')?.textContent] : null;
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'error');
});
afterEach(() => {
  for (const close of opened.splice(0)) close();
  expect(console.error).not.toHaveBeenCalled(); // a panel that fails is taken down with an error
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('the staff panel', () => {
  it("is one of the lobby's panels, on the Play tab after the account", () => {
    expect(Object.values(panelItems)).toContain(staffPanel);
    expect([staffPanel.place, staffPanel.order > accountPanel.order]).toEqual(['play', true]);
  });

  it('shows nothing to a player who is not staff', async () => {
    await lobby();
    expect($('#lobby-staff')).not.toBeNull();
    expect(says()).toBeNull();
  });

  it('shows a moderator and an admin the way to the staff page', async () => {
    for (const [role, words] of [['mods', STAFF_TEXT.mod], ['admins', STAFF_TEXT.admin]] as const) {
      const { navigate } = await lobby({ [`${role}/me1`]: true });
      expect(says()).toEqual([words, STAFF_TEXT.button]);
      $('#btn-lobby-staff')!.click();
      expect(navigate).toHaveBeenCalledExactlyOnceWith({ name: 'admin' });
    }
  });

  it('follows the role while the lobby is open: given, raised, taken away', async () => {
    const { world } = await lobby();
    world.put({ 'mods/me1': true });
    expect(says()?.[0]).toBe(STAFF_TEXT.mod);
    world.put({ 'admins/me1': true });
    expect(says()?.[0]).toBe(STAFF_TEXT.admin);
    world.put({ 'admins/me1': null });
    expect(says()?.[0]).toBe(STAFF_TEXT.mod);
    world.put({ 'mods/me1': null });
    expect(says()).toBeNull();
    world.put({ 'mods/me1': 'true' }); // only true counts, as in the rules
    expect(says()).toBeNull();
  });

  it('an entry that can not be read counts as none', async () => {
    const { world } = await lobby({ 'admins/me1': true });
    world.failListener('admins/me1');
    expect(says()).toBeNull();
  });

  it('says that going there ends a search', async () => {
    const { mm } = await lobby({ 'admins/me1': true });
    mm.set(searching(1));
    expect(says()?.[0]).toBe(`${STAFF_TEXT.admin} Going there ends your search.`);
    mm.set({ phase: 'idle' });
    expect(says()?.[0]).toBe(STAFF_TEXT.admin);
  });

  it('stops listening when the lobby goes', async () => {
    const { world, screen } = await lobby();
    expect([world.listenerCount('admins/me1'), world.listenerCount('mods/me1')]).toEqual([1, 1]);
    screen.destroy();
    expect([world.listenerCount('admins/me1'), world.listenerCount('mods/me1')]).toEqual([0, 0]);
  });
});
