// @vitest-environment happy-dom
// The account's box and the player's name and picture in the real lobby screen, with the real
// account.ts on its stand-in servers.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ACCOUNT_MARK_KEY, accountOf } from '../../src/net/account';
import { LobbyScreen } from '../../src/screens/LobbyScreen';
import * as panelItems from '../../src/screens/lobby/panel-items';
import { accountPanel } from '../../src/screens/lobby/AccountPanel';
import { pictureOf } from '../../src/ui/portrait';
import { FakeWorld } from '../net/account-fakes';
import { FakeMatchmaker, fakeContext, fakeOnline, searching } from './lobby-fakes';

const EMAIL = 'fox@test.invalid';
const FOX = { 'usernames/fox': 'me1', 'profiles/me1': { n: 'Fox', k: 'fox', at: 1 } };
const OPEN = 'Going there ends your search.';

let opened: Array<() => void> = [];
const settle = () => vi.advanceTimersByTimeAsync(0);

async function lobby(user: { email?: string; verified?: boolean } = {}, data: Record<string, unknown> = {}, name = 'Guest-1314') {
  const world = new FakeWorld({ uid: 'me1', ...user });
  world.put(data);
  const { ctx, navigate, presence } = fakeContext();
  const mine = { ...ctx, name, client: world.client };
  const mm = new FakeMatchmaker();
  const screen = new LobbyScreen(mine, mm, { subscribeOnline: fakeOnline().subscribe, panels: [accountPanel], account: accountOf(mine) });
  document.body.replaceChildren(screen.getElement());
  opened.push(() => {
    screen.destroy();
    accountOf(mine).stop();
  });
  return { world, navigate, presence, mm, screen };
}

const $ = (selector: string) => document.querySelector<HTMLElement>(selector);
const says = () => [$('#lobby-account-text')?.textContent, $('#btn-lobby-account')?.textContent];
const you = () => $('#lobby-you')?.textContent;
const face = () => $('#btn-lobby-me .picture')?.dataset.picture;

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  vi.spyOn(console, 'error');
});
afterEach(() => {
  for (const close of opened.splice(0)) close();
  expect(console.error).not.toHaveBeenCalled(); // an item that fails is taken down with an error
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('what it says', () => {
  it('to a guest', async () => {
    const { navigate } = await lobby();
    await settle();
    expect(says()).toEqual(["You're a guest. Make an account to have a name of your own, and to play ranked, chat and add friends.", 'Create account or sign in']);
    $('#btn-lobby-account')!.click();
    expect(navigate).toHaveBeenCalledExactlyOnceWith({ name: 'account' });
  });

  it('to somebody whose sign-in was lost', async () => {
    localStorage.setItem(ACCOUNT_MARK_KEY, '1');
    await lobby();
    await settle();
    expect(says()).toEqual(['You were signed out. Sign in again to play with your account.', 'Sign in']);
  });

  it('about the next step of an account, as it gets there', async () => {
    const { world } = await lobby({ email: EMAIL });
    await settle();
    expect(says()).toEqual(['Your account has no username yet. Choose one to play ranked, chat and add friends.', 'Choose a username']);
    world.put(FOX);
    expect(says()).toEqual(['Open the link in our email to play ranked, chat and add friends.', 'Verify your email']);
    world.records.get(EMAIL)!.verified = true;
    await world.user!.getIdToken(true);
    await settle();
    expect($('#lobby-account')!.hidden).toBe(true); // complete: its page opens from the profile
  });

  it('about an inbox that another account holds', async () => {
    const { world } = await lobby({ email: EMAIL, verified: true }, FOX);
    world.rule = () => false;
    world.mayRead = (path) => !path.startsWith('em/');
    await settle();
    await settle();
    expect(says()).toEqual(["Your email address can't be used for ranked, the chat and friends.", 'See why']);
  });

  it('nothing before the server has answered, nor while the inbox is being claimed', async () => {
    const { world } = await lobby({ email: EMAIL }, FOX);
    expect($('#lobby-account')!.hidden).toBe(true);
    await settle();
    expect($('#lobby-account')!.hidden).toBe(false);
    world.records.get(EMAIL)!.verified = true;
    world.holdWrite = new Promise(() => {}); // the claim: no answer yet
    await world.user!.getIdToken(true);
    await settle();
    expect([accountOf({ client: world.client, uid: 'me1' }).state.step, $('#lobby-account')!.hidden]).toEqual(['inbox', true]);
  });

  it('that opening the account ends a search, while there is one', async () => {
    const { mm } = await lobby();
    await settle();
    expect(says()[0]).not.toContain(OPEN);
    mm.set({ phase: 'joining' });
    expect(says()[0]).toContain(OPEN);
    mm.set(searching(1));
    expect(says()[0]).toContain(OPEN);
    mm.set({ phase: 'idle' });
    expect(says()[0]).not.toContain(OPEN);
  });
});

describe('the name and the picture in the bar', () => {
  it('follow the profile, with no reload', async () => {
    const { world } = await lobby({ email: EMAIL });
    expect(you()).toBe('You are Guest-1314');
    await settle();
    expect(you()).toBe('You are Guest-1314');
    expect(face()).toBe(pictureOf('me1', null));
    world.put(FOX);
    expect(you()).toBe('You are Fox');
    world.put({ 'profiles/me1/i': 'b2' });
    expect([you(), face()]).toEqual(['You are Fox', 'b2']);
  });

  it('are right at once when the lobby opens again on a page that signed in as a guest', async () => {
    const { world } = await lobby({ email: EMAIL }, { ...FOX, 'profiles/me1/i': 'b2' });
    await settle();
    opened.pop(); // the same page: its account stays
    const { ctx } = fakeContext();
    const mine = { ...ctx, client: world.client };
    const again = new LobbyScreen(mine, new FakeMatchmaker(), { subscribeOnline: fakeOnline().subscribe, account: accountOf(mine) });
    document.body.replaceChildren(again.getElement());
    expect([you(), face()]).toEqual(['You are Fox', 'b2']);
    again.destroy();
  });
});

it('is in the lobby\'s list, and stops with the lobby', async () => {
  expect(Object.values(panelItems)).toContain(accountPanel);
  const { world, screen } = await lobby({ email: EMAIL });
  await settle();
  const button = $('#btn-lobby-account')!;
  screen.destroy();
  world.put(FOX);
  await settle();
  expect(button.textContent).toBe('Choose a username'); // nobody draws it any more
});
