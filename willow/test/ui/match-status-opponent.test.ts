// @vitest-environment happy-dom
// The opponent's connection on the match screen (src/ui/match/OpponentStatus.ts), over the real
// watchers (match/online/resilience) and a fake session: the countdown to this client's claim,
// and the word when the opponent returns.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEADLINE_MARGIN_MS } from '../../src/match/online/times';
import { attachResilience, type Resilience } from '../../src/match/online/resilience';
import { LIMITS } from '../../src/net/contract';
import * as chromeItems from '../../src/screens/match/chrome-items';
import { OPPONENT_BACK_MS, awayText, mountOpponentStatus, opponentStatus } from '../../src/ui/match/OpponentStatus';
import { T0, headOf, quietLog } from '../match/resilience/fixtures';
import { HOSTILE } from '../screens/lobby-fakes';
import { ME, OPP, StatusSession, show, visible, words } from './match-status-fakes';

const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const open: Array<() => void> = [];

/** The opponent goes away at the moment that makes the countdown begin at 1:30 exactly. */
const OFF = { on: false, at: T0 - DEADLINE_MARGIN_MS };
const ON = { on: true, at: T0 };

const AWAY = '#match-opponent-away';
const BACK = '#match-opponent-back';

function mount() {
  const session = new StatusSession();
  const resilience: Resilience = attachResilience(session, { visibility: null, clockChanges: null, logger: quietLog() });
  const shown = show(session, mountOpponentStatus({ session: session as never, resilience }), [resilience.subscribe]);
  open.push(() => {
    shown.close();
    resilience.dispose();
  });
  return { session, resilience, ...shown };
}

beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
});
afterEach(() => {
  for (const close of open.splice(0)) close();
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe('while the opponent is away', () => {
  it('counts down to the claim, under a heading', async () => {
    const { session } = mount();
    session.setPresence(ON);
    expect(visible(AWAY)).toBeNull();
    session.setPresence(OFF);
    expect(visible(AWAY)!.parentElement!.querySelector('strong')!.textContent).toBe('Opponent disconnected');
    expect(words(AWAY)).toBe('Guest-2042 left the match. You win in 90s unless they come back.');
    await wait(1_000);
    expect(words(AWAY)).toContain('You win in 89s');
    await wait(LIMITS.abandonMs - 1_500);
    expect(words(AWAY)).toContain('You win in 1s');
    await wait(500);
    expect(session.callsOf('claimAbandon')).toHaveLength(1); // the countdown is true
  });

  it('speaks of the time for the turn only while the game waits for this player', () => {
    const { session } = mount();
    session.setPresence(OFF);
    const s = session.state()!;
    for (const [asked, says] of [[ME, ' Your time for the turn still runs.'], [OPP, '']]) {
      session.tip({ ...s, currentTurn: asked, priorityPlayer: asked }, 1, headOf(s, 1, T0, asked));
      expect(words(AWAY)).toBe(`Guest-2042 left the match. You win in 90s unless they come back.${says}`);
    }
  });

  it('shows the name as text, and does without one', () => {
    const { session } = mount();
    session.opponent = { uid: 'bob2', name: HOSTILE };
    session.setPresence(OFF);
    expect(words(AWAY)).toContain(`${HOSTILE} left the match.`);
    expect(document.querySelector('img')).toBeNull();
    expect(awayText(null, 0, true)).toBe('Your opponent left the match. You win in 0s unless they come back. Your time for the turn still runs.');
  });

  it('is silent without a claim to count down to: this player is offline, or the match is over', async () => {
    const { session } = mount();
    session.setPresence(OFF);
    session.setConnected(false);
    expect(visible(AWAY)).toBeNull();
    session.setConnected(true);
    expect(visible(AWAY)).not.toBeNull();
    session.end({ claim: { w: ME, why: 'abandon', by: ME, at: T0, seq: 1 } });
    expect(visible(AWAY)).toBeNull();
    session.setPresence(ON);
    expect(visible(BACK)).toBeNull();
  });
});

describe('when the opponent returns', () => {
  it('says so for three seconds', async () => {
    const { session } = mount();
    session.setPresence(OFF);
    await wait(5_000);
    session.setPresence({ on: true, at: T0 + 5_000 });
    expect(visible(AWAY)).toBeNull();
    expect(words(BACK)).toBe('Guest-2042 is back.');
    await wait(OPPONENT_BACK_MS - 1);
    expect(visible(BACK)).not.toBeNull();
    await wait(1);
    expect(visible(BACK)).toBeNull();
  });

  it('also when the player was offline meanwhile', () => {
    const { session } = mount();
    session.setPresence(OFF);
    session.setConnected(false);
    session.setConnected(true);
    session.setPresence(ON);
    expect(words(BACK)).toBe('Guest-2042 is back.');
  });

  it('makes room at once when the opponent leaves again', async () => {
    const { session } = mount();
    session.setPresence(OFF);
    session.setPresence(ON);
    await wait(1_000);
    session.setPresence({ on: false, at: T0 + 1_000 });
    expect(visible(BACK)).toBeNull();
    expect(visible(AWAY)).not.toBeNull();
    session.setPresence({ on: true, at: T0 + 2_000 });
    await wait(2_500); // the first one's three seconds end here
    expect(visible(BACK)).not.toBeNull();
  });

  it('an opponent who was there all the time is not announced', () => {
    const { session } = mount();
    session.setPresence(ON);
    session.setPresence({ on: true, at: T0 + 1 });
    expect(visible(BACK)).toBeNull();
  });
});

it('stops its clock when the player leaves the match', async () => {
  const { session, resilience, close } = mount();
  session.setPresence(OFF);
  resilience.dispose();
  close();
  expect(vi.getTimerCount()).toBe(0);
});

it('has nothing to say before the match is played, when there are no watchers yet', () => {
  const session = new StatusSession();
  session.setPhase('picking');
  const { close } = show(session, mountOpponentStatus({ session: session as never, resilience: null }));
  open.push(close);
  session.setPresence(OFF);
  expect([visible(AWAY), visible(BACK)]).toEqual([null, null]);
});

it('is an item at the top of the match screen', () => {
  expect(Object.values(chromeItems)).toContain(opponentStatus);
  expect(opponentStatus.slot).toBe('top');
});
