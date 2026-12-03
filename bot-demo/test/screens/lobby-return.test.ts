// @vitest-environment happy-dom
// Return to match in the lobby (Phase 0, `integrate`): while the router's watchActiveMatch
// reports the player's unfinished match, Return to match replaces Play Online (the queue
// refuses a player with an active match). The lobby's other views stay as they were.
import { afterEach, describe, expect, it } from 'vitest';
import type { MatchmakingState } from '../../src/net/matchmaking';
import { LobbyScreen } from '../../src/screens/LobbyScreen';
import { FakeMatchmaker, MID, fakeContext, fakeOnline, searching } from './lobby-fakes';

let screen: LobbyScreen | null = null;

function setup(initial: MatchmakingState = { phase: 'idle' }) {
  const log: string[] = [];
  const fake = fakeContext(log);
  const mm = new FakeMatchmaker(initial, log);
  const watch = { listener: null as ((mid: string | null) => void) | null, unsubscribed: 0 };
  screen = new LobbyScreen(fake.ctx, mm, {
    subscribeOnline: fakeOnline().subscribe,
    watchActiveMatch: (listener) => {
      watch.listener = listener;
      return () => { watch.unsubscribed += 1; };
    },
  });
  document.body.replaceChildren(screen.getElement());
  const report = (mid: string | null) => watch.listener!(mid);
  return { ...fake, log, mm, watch, report };
}

const $ = (selector: string) => document.querySelector<HTMLElement>(selector);
const view = () => $('#lobby-matchmaking')?.dataset.phase;

afterEach(() => {
  screen?.destroy();
  screen = null;
  document.body.replaceChildren();
});

describe('Return to match', () => {
  it('replaces Play Online while active/{me} names a match, and opens it', () => {
    const { navigate, report } = setup();
    expect(view()).toBe('idle'); // nothing reported yet
    expect($('#btn-lobby-play')?.textContent).toBe('Play Online');

    report(MID);
    expect(view()).toBe('active');
    expect($('#btn-lobby-play')).toBeNull();
    expect($('#btn-lobby-return')?.textContent).toBe('Return to match');
    expect($('#btn-lobby-willow')).not.toBeNull();
    $('#btn-lobby-return')!.click();
    expect(navigate).toHaveBeenCalledWith({ name: 'match', mid: MID });

    report(null); // the match ended: the lock is gone
    expect(view()).toBe('idle');
    expect($('#btn-lobby-play')?.textContent).toBe('Play Online');
  });

  it('leaves the queue views alone', () => {
    const { mm, report } = setup(searching(Date.now()));
    report(MID);
    expect(view()).toBe('searching');
    expect($('#btn-lobby-return')).toBeNull();
    mm.set({ phase: 'error', message: 'You already have a match.' });
    expect(view()).toBe('active');
  });

  it('stops watching when the lobby goes', () => {
    const { watch, report } = setup();
    screen!.destroy();
    expect(watch.unsubscribed).toBe(1);
    report(MID); // a late report changes nothing
    expect(view()).toBe('idle');
  });
});
