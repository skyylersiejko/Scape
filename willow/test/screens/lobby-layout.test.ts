// What of the lobby is on screen (screens/lobby/layout.ts): by the window's shape, the tab and the
// switch. Pure; the lobby that applies it is in lobby-tabs.test.ts.
import { describe, expect, it } from 'vitest';
import { onScreen, type LobbyLayout, type LobbyTabOrPeople } from '../../src/screens/lobby/layout';
import { LOBBY_SIDES, type LobbySide } from '../../src/screens/lobby/panels';

const ALL = new Set<LobbySide>(LOBBY_SIDES);
const at = (layout: LobbyLayout, low: boolean, tab: LobbyTabOrPeople = 'play', side: LobbySide = 'chat', sides: ReadonlySet<LobbySide> = ALL) => {
  const seen = onScreen({ layout, low, tab, side }, sides);
  return { tab: seen.tab, switch: seen.shared.join(' '), side: seen.side, sections: [...seen.sections].sort().join(' ') };
};

describe('what is on screen', () => {
  it('wide: the tab with the chat under it, who is online and the past games beside it, all at once', () => {
    expect(at('wide', false)).toEqual({ tab: 'play', switch: '', side: null, sections: 'chat past play players' });
    expect(at('wide', false, 'skins').sections).toBe('chat past players skins');
  });

  it('wide and low: the chat and the past games take turns', () => {
    expect(at('wide', true)).toEqual({ tab: 'play', switch: 'chat past', side: 'chat', sections: 'chat play players' });
    expect(at('wide', true, 'play', 'past').sections).toBe('past play players');
  });

  it('medium: the chat stays under the tab, the past games and who is online take turns', () => {
    expect(at('medium', false)).toEqual({ tab: 'play', switch: 'past players', side: 'past', sections: 'chat past play' });
    expect(at('medium', false, 'play', 'players').sections).toBe('chat play players');
  });

  it('medium and low: all three take turns', () => {
    expect(at('medium', true)).toEqual({ tab: 'play', switch: 'chat past players', side: 'chat', sections: 'chat play' });
  });

  it('narrow: the tab alone, or on People one of three; the past games are in Profile', () => {
    expect(at('narrow', false)).toEqual({ tab: 'play', switch: 'chat friends players', side: 'chat', sections: 'play' });
    expect(at('narrow', false, 'people', 'friends')).toEqual({ tab: 'people', switch: 'chat friends players', side: 'friends', sections: 'friends' });
    expect(at('narrow', true, 'people').sections).toBe('chat');
    expect(at('narrow', false, 'profile').sections).toBe('past profile');
  });

  it('friends are in the chat dock, except in a narrow window', () => {
    for (const layout of ['wide', 'medium'] as const) {
      for (const low of [false, true]) expect(at(layout, low, 'play', 'friends').sections).not.toContain('friends');
    }
  });

  it('People is a tab of narrow windows only: anywhere else it is Play', () => {
    expect(at('wide', false, 'people').tab).toBe('play');
    expect(at('medium', false, 'people', 'players')).toEqual({ tab: 'play', switch: 'past players', side: 'players', sections: 'chat play players' });
    expect(at('narrow', false, 'people', 'chat', new Set())).toEqual({ tab: 'play', switch: '', side: null, sections: 'play' });
    expect(at('narrow', false, 'people', 'chat', new Set(['past']))).toEqual({ tab: 'play', switch: '', side: null, sections: 'play' });
  });

  it('a part that this lobby does not have is never there, and nothing waits for it', () => {
    const only = (...sides: LobbySide[]) => new Set(sides);
    expect(at('wide', true, 'play', 'chat', only('players', 'friends'))).toEqual({ tab: 'play', switch: '', side: null, sections: 'play players' });
    expect(at('medium', false, 'play', 'past', only('players'))).toEqual({ tab: 'play', switch: 'players', side: 'players', sections: 'play players' });
    expect(at('narrow', false, 'people', 'chat', only('players')).sections).toBe('players');
    expect(at('narrow', false, 'profile', 'chat', only('players')).sections).toBe('profile');
  });
});
