// @vitest-environment happy-dom
// The tab's title during a match (src/ui/tabTitle.ts): it calls a player who is in another tab,
// and only then.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as chromeItems from '../../src/screens/match/chrome-items';
import { TITLE_AFTER_MS, YOUR_TURN_TITLE, mountTabTitle, tabTitle } from '../../src/ui/tabTitle';
import { T0 } from '../match/resilience/fixtures';
import { ME, OPP, StatusSession, show } from './match-status-fakes';

const OWN = 'Scape — Bot Demo';
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const open: Array<() => void> = [];
let hidden = false;

function look(away: boolean): void {
  hidden = away;
  document.dispatchEvent(new Event('visibilitychange'));
}

function mount() {
  const session = new StatusSession();
  const shown = show(session, mountTabTitle(session));
  open.push(shown.close);
  return { session, ...shown };
}

const waitsFor = (session: StatusSession, uid: string) =>
  session.tip(session.state()!, session.seq(), { ...session.head()!, toAct: uid });

beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
  hidden = false;
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  document.title = OWN;
});
afterEach(() => {
  for (const close of open.splice(0)) close();
  delete (document as { hidden?: boolean }).hidden;
  vi.useRealTimers();
});

it('says "(Your turn) Scape" to a player in another tab, until they look', async () => {
  const { session } = mount();
  waitsFor(session, OPP);
  look(true);
  await wait(60_000);
  expect(document.title).toBe(OWN);
  waitsFor(session, ME);
  await wait(TITLE_AFTER_MS);
  expect(document.title).toBe(YOUR_TURN_TITLE);
  look(false);
  expect(document.title).toBe(OWN);
});

it('goes back when the match waits for the opponent again, or is over', async () => {
  const { session } = mount();
  look(true);
  waitsFor(session, ME);
  await wait(TITLE_AFTER_MS);
  waitsFor(session, OPP);
  expect(document.title).toBe(OWN);
  waitsFor(session, ME);
  await wait(TITLE_AFTER_MS);
  session.end({ void: { why: 'stale', by: ME, at: T0 } });
  expect(document.title).toBe(OWN);
});

it('does not blink for a window that auto-pass closes at once', async () => {
  const { session } = mount();
  look(true);
  waitsFor(session, OPP);
  const seen = new Set<string>();
  const watch = setInterval(() => seen.add(document.title), 50);
  for (let i = 0; i < 5; i++) {
    waitsFor(session, ME);
    await wait(900);
    waitsFor(session, OPP);
    await wait(900);
  }
  clearInterval(watch);
  expect([...seen]).toEqual([OWN]);
});

it('calls for the choice of the Ancient too', async () => {
  const { session } = mount();
  session.setPhase('picking');
  look(true);
  await wait(TITLE_AFTER_MS);
  expect(document.title).toBe(YOUR_TURN_TITLE);
  session.pick = 'misty_isle';
  session.emit();
  expect(document.title).toBe(OWN);
});

it('gives the title back when the player leaves the match, and leaves one it did not set alone', async () => {
  const { session, close } = mount();
  look(true);
  waitsFor(session, ME);
  await wait(TITLE_AFTER_MS);
  document.title = 'Opponent found';
  look(false);
  expect(document.title).toBe('Opponent found');
  document.title = OWN;
  look(true);
  await wait(TITLE_AFTER_MS);
  close();
  expect(document.title).toBe(OWN);
  look(false);
  look(true);
  await wait(60_000);
  expect(document.title).toBe(OWN);
});

it('is an item of the match screen that draws nothing', () => {
  expect(Object.values(chromeItems)).toContain(tabTitle);
  const item = tabTitle.mount({ session: new StatusSession() } as never);
  expect(item.el).toBeUndefined();
  item.dispose();
});
