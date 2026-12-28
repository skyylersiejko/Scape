// @vitest-environment happy-dom
// The maker of card backs in the real lobby (screens/lobby/SkinsPanel.ts), on the fake database of
// chat-fakes.ts with the real account, record and shop. How a card back looks: test/ui/skin.test.ts;
// what the rules accept: test/rules/skins.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { accountOf } from '../../src/net/account';
import { SETTLE_MS } from '../../src/net/achievementRows';
import { achievementsOfPage } from '../../src/net/achievements';
import { configOf } from '../../src/net/config';
import { ACHIEVEMENT_IDS, SKIN_LOCKS } from '../../src/net/contract';
import { NO_SKIN, keepSkin, keptSkin } from '../../src/net/skins';
import { ANSWER_MS } from '../../src/net/waiting';
import { LobbyScreen } from '../../src/screens/LobbyScreen';
import * as panelItems from '../../src/screens/lobby/panel-items';
import { skinsPanel } from '../../src/screens/lobby/SkinsPanel';
import { howToUnlock } from '../../src/ui/achievements';
import { SKIN_COLORS, SKIN_EMBLEMS, SKIN_PATTERNS, partName } from '../../src/ui/skin';
import { productionConfig } from '../../tools/config/lib/config.mjs';
import { FakePage, FakeServer, guest, poster, settle } from '../net/chat-fakes';
import { FakeMatchmaker, fakeOnline } from './lobby-fakes';

const NOON = Date.UTC(2026, 11, 19, 12);
const $ = (selector: string) => document.querySelector<HTMLElement>(selector);
let server: FakeServer;
let close: () => void = () => {};

/** The lobby of `page`'s player with the maker open. */
async function maker(page: FakePage): Promise<FakePage> {
  const screen = new LobbyScreen(page.ctx, new FakeMatchmaker(), { subscribeOnline: fakeOnline().subscribe, panels: [skinsPanel], account: accountOf(page.ctx) });
  document.body.replaceChildren(screen.getElement());
  close = () => {
    screen.destroy();
    accountOf(page.ctx).stop();
    close = () => {};
  };
  await settle();
  $('#lobby-tab-skins')!.click();
  return page;
}
const choice = (name: string) => $(`.skins-choice[title="${name}"]`)!;
const press = (...names: string[]) => { for (const name of names) choice(name).click(); };
/** The card back that is being made; '' is the game's own. */
const made = () => $('.skins-picture .skin')!.dataset.skin;
const inHand = () => [...new Set([...document.querySelectorAll<HTMLElement>('.skins-hand .skin')].map((card) => card.dataset.skin))].join();
const note = () => $('#skins-note')!.textContent;
const names = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)].map((button) => button.title || button.textContent);
const pressed = () => names('.skins [aria-pressed="true"]');
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers({ now: NOON });
  localStorage.clear();
  keepSkin(NO_SKIN);
  vi.spyOn(console, 'error');
  vi.spyOn(console, 'warn');
  server = new FakeServer();
  server.put({ config: productionConfig() });
});
afterEach(async () => {
  await wait(SETTLE_MS * 2);
  close();
  document.body.replaceChildren();
  expect(console.error).not.toHaveBeenCalled(); // a panel that fails is taken down with an error
  expect(console.warn).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('the parts', () => {
  it('it is among the lobby\'s panels, and starts with the player\'s own card back', async () => {
    expect(Object.values(panelItems)).toContain(skinsPanel);
    const page = poster(server, 'me1', 'Fox');
    server.put({ 'profiles/me1/s': '31df3' }); // earned on another device, say
    await maker(page);
    expect([made(), inHand(), $('.skins-picture')!.getAttribute('aria-label'), $('.skins-hand-note')!.textContent]).toEqual(['31df3', '31df3', 'Dots and Bug', 'How your opponent sees your hand']);
    expect(pressed()).toEqual(['Dots', 'Ground', 'Night', 'Bug']);
  });

  it('each goes to its place in the code; from the game\'s own back on, the maker begins with a plain one', async () => {
    await maker(guest(server, 'me1'));
    expect([made(), inHand(), $('.skins-hand-note')!.textContent, pressed()]).toEqual(['', '', 'How your opponent sees your hand', ['Ground']]);
    press('Stripes');
    expect(made()).toBe('101f2');
    press('Blue');
    expect(made()).toBe('141f2');
    $('#btn-skin-pattern')!.click();
    expect(pressed()).toEqual(['Stripes', 'Pattern', 'Night', 'Tree']);
    press('Teal');
    $('#btn-skin-frame')!.click();
    press('Lime', 'Star');
    expect([made(), pressed()]).toEqual(['14696', ['Stripes', 'Frame', 'Lime', 'Star']]);
    $('#btn-skin-ground')!.click();
    press('None', 'Plain', 'Ice');
    expect([made(), inHand(), pressed()]).toEqual(['05690', '05690', ['Plain', 'Ground', 'Ice', 'None']]);
  });

  it('one that has to be earned says so, what to do for it, and changes nothing', async () => {
    const scrolls = vi.spyOn(Element.prototype, 'scrollIntoView'); // in a low window the words may be out of view
    await maker(guest(server, 'me1'));
    const locked = SKIN_LOCKS.map(({ part, code }) => partName(part, code).split(': ')[1]);
    expect(names('.is-locked').sort()).toEqual([...locked, 'Night hive', 'First light'].sort());
    for (const lock of SKIN_LOCKS.filter((lock) => 'rows' in lock)) {
      const name = partName(lock.part, lock.code).split(': ')[1];
      press(name);
      expect([choice(name).getAttribute('aria-label'), note(), made()]).toEqual([`${name}, locked`, howToUnlock([lock]), '']);
    }
    press('Night hive');
    expect([note(), made()]).toEqual(['Complete a ritual and beat Willow to unlock this.', '']);
    expect(scrolls.mock.contexts).toEqual(Array.from({ length: 18 }, () => $('#skins-note')));
    press('Checks'); // an open one takes the words away again, and nothing moves
    expect([note(), choice('Checks').getAttribute('aria-label'), scrolls.mock.calls.length]).toEqual(['', 'Checks', 18]);
  });

  it('opens at once when the player unlocks it', async () => {
    await maker(guest(server, 'me1'));
    achievementsOfPage().unlock('ritual');
    expect([names('.is-locked'), choice('Dots').getAttribute('aria-label')]).toEqual([expect.not.arrayContaining(['Dots']), 'Dots']);
    press('Night hive');
    expect(note()).toBe('Beat Willow to unlock this.');
    achievementsOfPage().beatWillow();
    press('Night hive');
    expect([made(), note()]).toEqual(['31df3', '']);
  });

  it('is open with all the rows that it asks for, not with some of them', async () => {
    const page = poster(server, 'me1', 'Fox');
    server.put({ 'ach/me1': Object.fromEntries(ACHIEVEMENT_IDS.filter((id) => id !== 'misty_isle').map((id) => [id, 5])), 'shop/me1': { bone: 200, ink: 200 } });
    await maker(page);
    for (const id of ACHIEVEMENT_IDS) if (id !== 'misty_isle') achievementsOfPage().unlock(id);
    expect(names('.is-locked')).toEqual(['Eye']);
    achievementsOfPage().unlock('misty_isle');
    expect(names('.is-locked')).toEqual([]);
  });

  it('one that is ready is taken as a whole; the original among them', async () => {
    await maker(guest(server, 'me1'));
    press('Ember');
    expect([made(), pressed()]).toEqual(['2cbe6', ['Checks', 'Ground', 'Crimson', 'Star']]);
    press('Original');
    expect([made(), $('.skins-picture')!.getAttribute('aria-label')]).toEqual(['', 'Original']);
  });
});

describe('Surprise me', () => {
  const surprises = () => Array.from({ length: 300 }, () => {
    $('#btn-skin-surprise')!.click();
    return made()!;
  });
  const codes = (list: ReadonlyArray<readonly [string, ...unknown[]]>, part: string) => list.map(([code]) => code).filter((code) => !SKIN_LOCKS.some((lock) => lock.part === part && lock.code === code));

  it('takes from all that is open and only from that, with an emblem, and a pattern that can be seen', async () => {
    await maker(guest(server, 'me1'));
    const all = surprises();
    expect([...new Set(all.map((skin) => skin[0]))].sort()).toEqual(codes(SKIN_PATTERNS, 'pattern'));
    for (const place of [1, 2, 3]) expect([...new Set(all.map((skin) => skin[place]))].sort()).toEqual(codes(SKIN_COLORS, 'color'));
    expect([...new Set(all.map((skin) => skin[4]))].sort()).toEqual(codes(SKIN_EMBLEMS, 'emblem').filter((code) => code !== '0'));
    expect(all.filter((skin) => skin[1] === skin[2])).toEqual([]);
  });

  it('with everything unlocked and bought: from everything', async () => {
    const page = poster(server, 'me1', 'Fox');
    server.put({ 'shop/me1': { bone: 200, ink: 200 } });
    await maker(page);
    for (const id of ACHIEVEMENT_IDS) achievementsOfPage().unlock(id);
    const all = surprises();
    expect([new Set(all.map((skin) => skin[0])).size, new Set(all.map((skin) => skin[1])).size, new Set(all.map((skin) => skin[4])).size]).toEqual([10, 18, 14]);
  });
});

describe('Use this card back', () => {
  it('an account: nothing counts before it, then it is in the profile; the original takes it away', async () => {
    const page = await maker(poster(server, 'me1', 'Fox'));
    press('Ember');
    await settle();
    expect(page.log.filter((entry) => entry.startsWith('set'))).toEqual([]);
    $('#btn-skin-use')!.click();
    await settle();
    expect([server.value('profiles/me1/s'), keptSkin(), note()]).toEqual(['2cbe6', { of: 'me1', skin: '2cbe6' }, 'This is your card back now.']);
    press('Original');
    expect(note()).toBe('');
    $('#btn-skin-use')!.click();
    await settle();
    expect([server.value('profiles/me1/s'), note()]).toEqual([null, 'This is your card back now.']);
  });

  it('one that is not kept yet says so on the page: no update restarts the app over it (ui/UpdateBar.ts)', async () => {
    const isUnfinished = () => $('#lobby-skins')!.hasAttribute('data-unfinished');
    await maker(poster(server, 'me1', 'Fox'));
    expect(isUnfinished()).toBe(false);
    press('Ember');
    expect(isUnfinished()).toBe(true);
    press('Original'); // as it is kept
    expect(isUnfinished()).toBe(false);
    press('Ember');
    server.rule = () => false;
    $('#btn-skin-use')!.click();
    await settle();
    expect(isUnfinished()).toBe(true);
    server.rule = () => true;
    $('#btn-skin-use')!.click();
    await settle();
    expect([isUnfinished(), server.value('profiles/me1/s')]).toEqual([false, '2cbe6']);
  });

  it('refused: the player is told, and can try again with what they made', async () => {
    await maker(poster(server, 'me1', 'Fox'));
    press('Ember');
    server.rule = () => false;
    $('#btn-skin-use')!.click();
    await settle();
    expect([note(), made(), server.value('profiles/me1/s')]).toEqual(['Something went wrong. Try again. (PERMISSION_DENIED)', '2cbe6', null]);
    server.rule = () => true;
    $('#btn-skin-use')!.click();
    await settle();
    expect([note(), server.value('profiles/me1/s')]).toEqual(['This is your card back now.', '2cbe6']);
  });

  it('without an answer: no connection', async () => {
    const page = await maker(poster(server, 'me1', 'Fox'));
    page.setConnected(false);
    press('Ember');
    $('#btn-skin-use')!.click();
    await wait(ANSWER_MS);
    expect([note(), made()]).toEqual(['No connection. Check your internet and try again.', '2cbe6']);
  });

  it('what is pressed while the answer is out is not lost', async () => {
    await maker(poster(server, 'me1', 'Fox'));
    press('Ember');
    $('#btn-skin-use')!.click();
    press('Bricks');
    await settle();
    achievementsOfPage().unlock('ritual'); // drawn again
    expect([server.value('profiles/me1/s'), made()]).toEqual(['2cbe6', '5cbe6']);
  });

  it('a change on another device shows, unless something is being made here', async () => {
    const page = poster(server, 'me1', 'Fox');
    server.put({ 'profiles/me1/s': '13469' });
    await maker(page);
    server.put({ 'profiles/me1/s': '2cbe6' });
    await settle();
    expect(made()).toBe('2cbe6');
    press('Bricks');
    server.put({ 'profiles/me1/s': '13469', 'wallet/me1': { sp: 10, fw: 1, m: '-Nmatch0000000000001' } });
    await settle();
    expect(made()).toBe('5cbe6');
    press('Ember');
    $('#btn-skin-use')!.click();
    await settle();
    server.put({ 'profiles/me1/s': '13469' }); // saved, so nothing is being made any more
    await settle();
    expect(made()).toBe('13469');
  });

  it('a guest\'s stays on this device; the opponent sees it when all its parts are free', async () => {
    const page = await maker(guest(server, 'me1'));
    press('Ember');
    expect([inHand(), $('.skins-hand-note')!.textContent]).toEqual(['2cbe6', 'How your opponent sees your hand']);
    $('#btn-skin-use')!.click();
    await settle();
    expect([keptSkin(), note(), accountOf(page.ctx).state.shownSkin]).toEqual([{ of: null, skin: '2cbe6' }, 'This is your card back now.', '2cbe6']);
    achievementsOfPage().unlock('ritual');
    press('Dots');
    expect([made(), inHand(), $('.skins-hand-note')!.textContent]).toEqual(['3cbe6', '', 'Opponents see the original until you have an account.']);
    $('#btn-skin-use')!.click();
    await settle();
    expect(accountOf(page.ctx).state.shownSkin).toBeNull();
    expect(page.log.filter((entry) => /^(set|update)/.test(entry))).toEqual([]);
  });

  it('an account without a username is told that this is what is missing', async () => {
    await maker(new FakePage(server, 'me1', { email: 'me1@test.invalid', verified: true }));
    achievementsOfPage().unlock('ritual');
    press('Dots');
    expect([inHand(), $('.skins-hand-note')!.textContent]).toEqual(['', 'Opponents see the original until you have a username.']);
  });
});

describe('the two colors that SP buy', () => {
  const rich = async (sp = 340) => {
    const page = poster(server, 'me1', 'Fox');
    server.put({ 'wallet/me1': { sp, fw: 1, m: '-Nmatch0000000000001' } });
    await maker(page);
    press('Checks');
    return page;
  };
  const PRICE = 'This color costs 200 SP. You have 340. Click it again to buy it.';

  it('a press says the price, a second one buys it and takes it', async () => {
    await rich();
    press('Bone');
    expect([note(), made(), choice('Bone').getAttribute('aria-label')]).toEqual([PRICE, '201f2', 'Bone, locked']);
    await wait(700);
    expect(server.value('shop/me1')).toBeNull();
    press('Bone');
    expect(note()).toBe(''); // it was heard
    await settle();
    expect([server.value('shop/me1'), made(), note(), choice('Bone').getAttribute('aria-label')]).toEqual([{ bone: 200 }, '2g1f2', 'Bone is yours.', 'Bone']);
    $('#btn-skin-frame')!.click();
    press('Bone'); // from now on like any other
    expect([made(), note()]).toEqual(['2g1g2', '']);
    server.put({ 'shop/me1/ink': 200 }); // bought on another device
    await settle();
    expect(choice('Ink').getAttribute('aria-label')).toBe('Ink');
  });

  it('a double click, or a key held down, buys nothing', async () => {
    await rich();
    for (let i = 0; i < 30; i++) {
      press('Bone');
      await wait(i === 10 ? 600 : 40);
    }
    expect([server.value('shop/me1'), note()]).toEqual([null, PRICE]);
  });

  it('only a second press on the same one: anything else in between, and the price is said again', async () => {
    await rich(440);
    for (const between of [() => press('Night'), () => press('Waves'), () => press('Ink'), () => $('#btn-skin-surprise')!.click(), () => $('#btn-skin-use')!.click()]) {
      press('Bone');
      await wait(700);
      between();
      await wait(700);
      press('Bone');
      await wait(700);
      expect(server.value('shop/me1')).toBeNull();
      press('Night');
    }
  });

  it('too few SP: how many there are, and no second press', async () => {
    await rich(199);
    for (let i = 0; i < 2; i++) {
      press('Ink');
      expect(note()).toBe('This color costs 200 SP. You have 199.');
      await wait(700);
    }
    server.put({ 'wallet/me1': { sp: 200, fw: 2, m: '-Nmatch0000000000002' } }); // exactly enough
    await settle();
    press('Ink');
    await wait(700);
    press('Ink');
    await settle();
    expect(server.value('shop/me1')).toEqual({ ink: 200 });
  });

  it('refused: it is locked again, the player is told, and the price has to be asked again', async () => {
    await rich();
    press('Bone');
    await wait(700);
    server.rule = () => false;
    press('Bone');
    await settle();
    expect([note(), made(), choice('Bone').classList.contains('is-locked')]).toEqual(['Something went wrong. Try again. (PERMISSION_DENIED)', '201f2', true]);
    press('Bone');
    expect(note()).toBe(PRICE);
  });

  it('before the wallet is known: the price, and no second press', async () => {
    const page = poster(server, 'me1', 'Fox');
    configOf(page.client);
    await settle();
    page.setConnected(false);
    await maker(page);
    for (let i = 0; i < 2; i++) {
      press('Ink');
      expect(note()).toBe('This color costs 200 SP.');
      await wait(700);
    }
  });

  it('a guest hears where SP come from; without a price there is nothing to buy', async () => {
    await maker(guest(server, 'me1'));
    for (let i = 0; i < 2; i++) {
      press('Bone');
      expect(note()).toBe('This color costs 200 SP, which you earn in ranked games.');
      await wait(700);
    }
    server.put({ 'config/shop': null });
    await settle();
    press('Bone');
    expect(note()).toBe("This color can't be bought right now.");
  });
});

describe('what it costs the page', () => {
  it('nothing is drawn while another tab is open, and nothing is heard once the lobby is closed', async () => {
    await maker(guest(server, 'me1'));
    $('#lobby-tab-play')!.click();
    const picture = $('.skins-picture .skin')!;
    achievementsOfPage().unlock('ritual');
    expect([$('.skins-picture .skin') === picture, choice('Dots').classList.contains('is-locked')]).toEqual([true, true]);
    $('#lobby-tab-skins')!.click();
    expect([$('.skins-picture .skin') === picture, choice('Dots').classList.contains('is-locked')]).toEqual([false, false]);
    const willow = choice('Bug');
    close();
    achievementsOfPage().beatWillow();
    expect(willow.classList.contains('is-locked')).toBe(true);
  });
});
