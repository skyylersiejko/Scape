// @vitest-environment happy-dom
// The lobby's feature panels (screens/lobby/panels.ts) on the real LobbyScreen, with the lobby
// tests' fakes: where each tab's panels go, what they get, when they are told to redraw, and
// that a failing panel or an empty list changes nothing about the lobby. Isolation itself:
// item-group.test.ts. The lobby: test/screens/lobby.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ShellContext } from '../../src/main';
import { LobbyScreen, type LobbyScreenOptions } from '../../src/screens/LobbyScreen';
import { LobbyPanels, type LobbyPanel, type LobbyPanelContext, type LobbyTab } from '../../src/screens/lobby/panels';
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

function panel(id: string, tab: LobbyTab, order = 10, hooks: ProbeHooks<LobbyPanelContext> = {}): LobbyPanel {
  return { id, tab, order, mount: probe(log, id, hooks) };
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
  it('go under Play Online or into a column beside it, by tab and order', () => {
    open({
      panels: [
        panel('friends', 'friends'), panel('chat', 'chat'), panel('sp', 'play', 20), panel('ranked', 'play', 10),
        panel('search', 'players'),
      ],
    });
    expect(idsIn('.lobby-main')).toEqual(['ranked', 'sp']);
    expect(idsIn('.lobby-sidebar')).toEqual(['search', 'chat', 'friends']);
    // After what the lobby itself shows there.
    expect($('.lobby-main')!.firstElementChild).toBe($('.lobby-play-panel'));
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
    expect(idsIn('.lobby-main')).toEqual(['good']);
    $('#btn-lobby-play')!.click();
    expect(mm.calls).toEqual(['join']);
    lobby!.destroy();
    expect(count(log, 'dispose good')).toBe(1);
    expect(errors).toHaveBeenCalledTimes(3);
  });
});

it('a lobby with no panels is the same page with the same listeners as before panels existed', () => {
  const { mm, presence } = open({ panels: [] });
  expect([...$('.lobby-flex-body')!.children].map((child) => child.className)).toEqual([
    'lobby-main', 'lobby-panel lobby-players-panel',
  ]);
  expect($('.lobby-main')!.childElementCount).toBe(1);
  expect([mm.listenerCount, presence.listenerCount()]).toEqual([1, 1]); // the lobby's own
});

// For the mobile lobby, which shows one tab at a time.
describe('LobbyPanels.show', () => {
  function mounted(...panels: LobbyPanel[]): LobbyPanels {
    const { ctx } = fakeContext();
    const shell: ShellContext = { ...ctx, mm: new FakeMatchmaker() };
    const all = new LobbyPanels(panels, shell);
    all.mount('play', 'players', 'chat', 'friends');
    return all;
  }

  it('tells each panel whether its tab is on screen; null means all of them', () => {
    const visible: Record<string, boolean> = {};
    const note = (id: string) => ({ update: (ctx: LobbyPanelContext) => { visible[id] = ctx.visible; } });
    const panels = mounted(panel('ranked', 'play', 10, note('ranked')), panel('chat', 'chat', 10, note('chat')));
    expect(visible).toEqual({ ranked: true, chat: true });
    panels.show('chat');
    expect(visible).toEqual({ ranked: false, chat: true });
    panels.show('play');
    expect(visible).toEqual({ ranked: true, chat: false });
    panels.show(null);
    expect(visible).toEqual({ ranked: true, chat: true });
    panels.dispose();
  });

  it('redraws only when the tab changes', () => {
    const panels = mounted(panel('chat', 'chat'));
    panels.show('chat');
    log.length = 0;
    panels.show('chat');
    expect(log).toEqual([]);
    panels.dispose();
  });
});
