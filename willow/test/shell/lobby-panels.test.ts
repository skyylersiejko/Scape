// @vitest-environment happy-dom
// The lobby's feature panels (screens/lobby/panels.ts) on the real LobbyScreen, with the lobby
// tests' fakes: where each place's panels go, what they get, when they are told to redraw, and
// that a failing panel or an empty list changes nothing about the lobby. Isolation itself:
// item-group.test.ts. The lobby: test/screens/lobby.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ShellContext } from '../../src/main';
import { LobbyScreen, type LobbyScreenOptions } from '../../src/screens/LobbyScreen';
import { LobbyPanels, drawnFrom, type LobbyPanel, type LobbyPanelContext, type LobbyPlace, type LobbySection } from '../../src/screens/lobby/panels';
import { FakeMatchmaker, fakeContext, fakeOnline, searching, snapshotOf, user } from '../screens/lobby-fakes';
import { boom, count, probe, type ProbeHooks } from './probes';

let log: string[];
let lobby: LobbyScreen | null;

beforeEach(() => {
  log = [];
  lobby = null;
});

afterEach(() => {
  lobby?.destroy();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

function panel(id: string, place: LobbyPlace, order = 10, hooks: ProbeHooks<LobbyPanelContext> = {}): LobbyPanel {
  return { id, place, order, mount: probe(log, id, hooks) };
}

function open(options: LobbyScreenOptions = {}) {
  const fake = fakeContext();
  const mm = new FakeMatchmaker();
  const online = fakeOnline();
  lobby = new LobbyScreen(fake.ctx, mm, { subscribeOnline: online.subscribe, ...options });
  document.body.replaceChildren(lobby.getElement());
  return { ...fake, mm, online, lobby };
}

const $ = (selector: string) => document.querySelector<HTMLElement>(selector);
const idsIn = (selector: string) => [...document.querySelectorAll(`${selector} [data-item] > *`)].map((node) => node.id);

describe('panels in the lobby', () => {
  it('go to their place, in their order', () => {
    open({
      panels: [
        panel('friends', 'friends'), panel('chat', 'chat'), panel('staff', 'play', 20), panel('account', 'play', 10),
        panel('ranked', 'card'), panel('sp', 'bar'), panel('search', 'players'), panel('picture', 'profile', 20), panel('record', 'profile', 10),
      ],
    });
    expect(idsIn('.lobby-bar-end')).toEqual(['sp']);
    expect(idsIn('.lobby-tiles')).toEqual(['account', 'staff']);
    expect(idsIn('#lobby-section-profile')).toEqual(['record', 'picture']);
    expect(['players', 'chat', 'friends'].map((side) => idsIn(`#lobby-section-${side}`))).toEqual([['search'], ['chat'], ['friends']]);
    // Among the lobby's own: the card between its two, the search after the list.
    expect([...$('.lobby-cards')!.children].map((card) => card.id || card.firstElementChild!.id)).toEqual(['lobby-quick', 'ranked', 'lobby-willow']);
    expect($('#lobby-section-players')!.firstElementChild).toBe($('.lobby-players-panel'));
  });

  it('get the online context with the matchmaker', () => {
    let given: LobbyPanelContext | null = null;
    const { ctx, mm } = open({ panels: [panel('a', 'chat', 10, { mount: (c) => { given = c; } })] });
    expect(given!.mm).toBe(mm);
    for (const key of ['client', 'uid', 'name', 'presence', 'navigate', 'serverNow'] as const) {
      expect(given![key], key).toBe(ctx[key]);
    }
  });

  it('redraw when the matchmaker, the connection or the online list changes', () => {
    const seen: Array<[phase: string, connected: boolean, online: number | null]> = [];
    const { mm, presence, online } = open({
      panels: [panel('a', 'play', 10, {
        update: (ctx) => { seen.push([ctx.mm.state().phase, ctx.presence.isConnected(), ctx.online?.count ?? null]); },
      })],
    });
    expect(seen.splice(0)).toEqual([['idle', false, null]]);
    presence.setConnected(true);
    expect(seen.splice(0)).toEqual([['idle', true, null]]);
    online.emit(snapshotOf([user('me1', 'Guest-1314'), user('opp1', 'Guest-2042')]));
    expect(seen.splice(0)).toEqual([['idle', true, 2]]);
    mm.set(searching(0));
    expect(seen.splice(0)).toEqual([['searching', true, 2]]);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    online.fail(new Error('permission denied'));
    expect(seen.splice(0)).toEqual([['searching', true, null]]);
  });

  it('are disposed once when the player leaves, and hear nothing afterwards', () => {
    const { mm, presence, online } = open({ panels: [panel('a', 'play'), panel('b', 'chat')] });
    lobby!.destroy();
    lobby!.destroy();
    expect([count(log, 'dispose a'), count(log, 'dispose b')]).toEqual([1, 1]);
    expect([mm.listenerCount, presence.listenerCount()]).toEqual([0, 0]);
    log.length = 0;
    mm.set(searching(0));
    online.emit(snapshotOf([]));
    expect(log).toEqual([]);
  });

  it('that fail leave the lobby and the other panels working', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { mm, online } = open({
      panels: [
        panel('bad-mount', 'play', 10, { mount: boom }),
        panel('bad-update', 'play', 20, { update: (ctx) => { if (ctx.online) boom(); } }),
        panel('bad-dispose', 'chat', 10, { dispose: boom }),
        panel('good', 'play', 30),
      ],
    });
    online.emit(snapshotOf([user('opp1', 'Guest-2042')]));
    expect($('#lobby-players')!.textContent).toContain('Guest-2042');
    expect(idsIn('.lobby-tiles')).toEqual(['good']);
    $('#btn-lobby-play')!.click();
    expect(mm.calls).toEqual(['join']);
    lobby!.destroy();
    expect(count(log, 'dispose good')).toBe(1);
    expect(errors).toHaveBeenCalledTimes(3);
  });
});

it('a lobby with no panels has only its own parts and its own listeners', () => {
  const { mm, presence } = open({ panels: [] });
  expect([...document.querySelectorAll('[id^="lobby-section-"]')].map((section) => section.id)).toEqual(['lobby-section-play', 'lobby-section-players']);
  expect([...$('.lobby-cards')!.children].map((card) => card.id)).toEqual(['lobby-quick', 'lobby-willow']);
  expect($('.lobby-tiles')!.childElementCount).toBe(0);
  expect([mm.listenerCount, presence.listenerCount()]).toEqual([1, 1]);
});

describe('LobbyPanels.show', () => {
  const sections = (...names: LobbySection[]) => new Set(names);

  function mounted(...panels: LobbyPanel[]): LobbyPanels {
    const { ctx } = fakeContext();
    const shell: ShellContext = { ...ctx, mm: new FakeMatchmaker() };
    const all = new LobbyPanels(panels, shell);
    for (const place of ['bar', 'card', 'play', 'chat'] as const) all.mount(place);
    return all;
  }

  it('tells each panel whether it is on screen: a card with the Play tab, the bar always; before the first call all are', () => {
    const visible: Record<string, boolean> = {};
    const note = (id: string) => ({ update: (ctx: LobbyPanelContext) => { visible[id] = ctx.visible; } });
    const panels = mounted(panel('sp', 'bar', 10, note('sp')), panel('ranked', 'card', 10, note('ranked')), panel('staff', 'play', 10, note('staff')), panel('chat', 'chat', 10, note('chat')));
    expect(visible).toEqual({ sp: true, ranked: true, staff: true, chat: true });
    panels.show(sections('chat'));
    expect(visible).toEqual({ sp: true, ranked: false, staff: false, chat: true });
    panels.show(sections('play', 'players'));
    expect(visible).toEqual({ sp: true, ranked: true, staff: true, chat: false });
    panels.dispose();
  });

  it('tells them whether the lobby reads who is online: it does while its list is on screen', () => {
    let reads = false;
    const panels = mounted(panel('chat', 'chat', 10, { update: (ctx) => { reads = ctx.readsOnline; } }));
    expect(reads).toBe(true);
    panels.show(sections('play', 'chat'));
    expect(reads).toBe(false);
    panels.show(sections('play', 'chat', 'players'));
    expect(reads).toBe(true);
    panels.dispose();
  });

  it('redraws only when that changes', () => {
    const panels = mounted(panel('chat', 'chat'));
    panels.show(sections('play', 'chat'));
    log.length = 0;
    panels.show(sections('chat', 'play'));
    expect(log).toEqual([]);
    panels.dispose();
  });
});

describe('drawnFrom', () => {
  it('draws now and after every change of a source; off screen not before it is on screen again; then no more', () => {
    const listeners: Array<() => void> = [];
    const source = { subscribe: (listener: () => void) => { listeners.push(listener); return () => void listeners.splice(listeners.indexOf(listener), 1); } };
    /** Tells at once what it has, as the page's account does. */
    const eager = { subscribe: (listener: () => void) => { listener(); return source.subscribe(listener); } };
    const ctx = { visible: true };
    let draws = 0;
    const item = drawnFrom(ctx as LobbyPanelContext, document.createElement('p'), [source, eager], () => { draws += 1; });
    expect([draws, listeners.length]).toEqual([1, 2]);
    listeners[0]();
    listeners[1]();
    expect(draws).toBe(3);
    item.update!(); // nothing has changed
    expect(draws).toBe(3);
    ctx.visible = false;
    listeners[0]();
    listeners[1]();
    expect(draws).toBe(3);
    ctx.visible = true;
    item.update!();
    expect(draws).toBe(4);
    item.dispose();
    expect(listeners).toEqual([]);
    drawnFrom(ctx as LobbyPanelContext, document.createElement('p'), [source], () => { draws += 1; }); // one that says nothing yet
    expect(draws).toBe(5);
  });
});
