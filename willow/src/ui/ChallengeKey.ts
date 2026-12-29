// The key that challenges one friend to a match, wherever friends are listed: the chat dock (its list, and the panel
// over "Challenge", ChallengePanel.ts), the lobby's Friends and Online, and #/friends.
//
// It is there only while the friend is within reach: what they do otherwise stands in the same row, "In a match". When
// it is the player who can't, because they search, play or have asked somebody already, or when they asked this friend a
// moment ago, the key stays, dimmed, and a press says what to do about it. While the player's own challenge waits for
// this very friend, the key takes it back; and when this friend has challenged them, it accepts, as the popup does
// (ChallengePopup.ts).

import '../styles/challenge.css';
import type { OnlineContext, ShellContext } from '../main';
import { activeMatchOf } from '../net/activeMatch';
import { isUnderWay, obstacleOf, type ChallengePlayer, type Challenges, type Obstacle, type ObstacleFacts } from '../net/challenge';
import { configOf } from '../net/config';
import { friendsOf, type Activity } from '../net/friends';
import { isSearching } from '../net/matchmaking';
import { DIDNT_WORK, nameOfFriend, obstacleText } from './challengeText';
import { el } from './dom';
import { showNotice } from './friend-actions';
import { iconEl, type IconName } from './icons';

/** What a key says, its picture, and what a screen reader hears. */
const LOOKS = {
  challenge: { words: 'Challenge', icon: 'attack', aloud: (name: string) => `Challenge ${name} to a Game` },
  back: { words: 'Take back', icon: 'return', aloud: (name: string) => `Take your challenge to ${name} back` },
  accept: { words: 'Accept', icon: 'check', aloud: (name: string) => `Accept the challenge from ${name}` },
} as const satisfies Record<string, { readonly words: string; readonly icon: IconName; readonly aloud: (name: string) => string }>;

/**
 * A key that has just changed what it does takes no press for so long: a double click would challenge and take back.
 * "Challenge" that has become "Accept" takes one: the friend was faster, and both words mean a match with them.
 */
export const SETTLE_MS = 500;

/** What a key needs of the page. Without `challenges` (a test, a match) there are no keys. */
export type ChallengeContext = OnlineContext & Pick<ShellContext, 'challenges' | 'mm'>;

/** What stands in the way on the player's own side, whoever the friend is. */
export type OwnObstacle = Extract<Obstacle, 'youPlay' | 'youSearch' | 'youWait'>;

const NOBODY_WAITS = { state: { phase: 'idle' }, playing: false, searching: false } as const satisfies Partial<ObstacleFacts>;
const IN_REACH = { open: true, friend: true, activity: 'online', readyAt: 0, now: 0 } as const satisfies Partial<ObstacleFacts>;

const ownFacts = (ctx: ChallengeContext, challenges: Challenges) => {
  const search = ctx.mm.state();
  const state = challenges.state();
  // Once both have accepted there is a match: the one of this challenge.
  const playing = search.phase === 'paired' || (activeMatchOf(ctx).mid !== null && !isUnderWay(state));
  return { state, playing, searching: isSearching(search) };
};

export function ownObstacle(ctx: ChallengeContext): OwnObstacle | null {
  // Asked about a friend whom nothing stands in the way of, so only the player's own side can answer.
  return ctx.challenges ? obstacleOf({ ...IN_REACH, ...ownFacts(ctx, ctx.challenges) }) as OwnObstacle | null : null;
}

/** Calls `draw` whenever the keys may look different and no friend has done anything: a challenge, a search, a match, the switch in /config. */
export function watchOwnSide(ctx: ChallengeContext, draw: () => void): () => void {
  const { challenges } = ctx;
  if (!challenges) return () => {};
  const offs = [challenges.subscribe(draw), ctx.mm.subscribe(draw), activeMatchOf(ctx).subscribe(draw), configOf(ctx.client).subscribe(draw)];
  return () => { for (const off of offs) off(); };
}

/** The word, or where a row has little room the crossed swords alone. */
export type KeyLook = 'word' | 'swords';

/** What the friend is doing, for a key that is on the page. */
const shows = new WeakMap<Element, (activity: Activity | null) => void>();

/** The key for `friend`, or null where nobody can be challenged. Hidden until showChallengeKey() says what the friend does. */
export function challengeKey(ctx: ChallengeContext, friend: ChallengePlayer, look: KeyLook = 'word'): HTMLButtonElement | null {
  const { challenges } = ctx;
  if (!challenges) return null;
  const friends = friendsOf(ctx);
  let activity: Activity | null = null;
  let settledAt = 0;
  let later: ReturnType<typeof setTimeout> | undefined;
  const name = () => nameOfFriend({ name: friends.nameOf(friend.uid) ?? friend.name });
  const facts = (): ObstacleFacts => ({
    ...ownFacts(ctx, challenges), open: challenges.isOpen(), friend: friends.relation(friend.uid) === 'friend', activity,
    readyAt: challenges.readyAt(friend.uid), now: ctx.serverNow(),
  });
  /** The player's own challenge to this friend: on its way, or waiting for an answer. */
  const mine = () => {
    const state = challenges.state();
    return (state.phase === 'sending' || state.phase === 'waiting') && state.to.uid === friend.uid ? state.phase : null;
  };
  const asksMe = () => challenges.incoming().some(({ from }) => from.uid === friend.uid);

  const key = el('button', {
    class: ['challenge-key', look === 'swords' && 'is-swords'],
    attrs: { type: 'button', hidden: true },
    on: { click: () => press() },
  });

  function act(): Promise<void> | null {
    const out = mine();
    if (out) return out === 'waiting' ? challenges!.takeBack() : null;
    if (asksMe()) return challenges!.accept(friend.uid);
    const now = facts();
    const why = obstacleOf(now);
    if (!why) return challenges!.challenge({ uid: friend.uid, name: friends.nameOf(friend.uid) ?? friend.name });
    showNotice(obstacleText(why, name(), now));
    return null;
  }

  function press(): void {
    if (Date.now() < settledAt) return;
    act()?.catch(() => showNotice(DIDNT_WORK));
  }

  function draw(): void {
    const out = mine();
    const asked = out === null && asksMe();
    const now = facts();
    const theirs = obstacleOf({ ...now, ...NOBODY_WAITS });
    const soon = theirs === 'tooSoon';
    clearTimeout(later);
    // Nothing else tells when that is over.
    if (soon) later = setTimeout(() => { if (key.isConnected) draw(); }, now.readyAt - now.now + 50);
    key.hidden = out === null && !asked && theirs !== null && !soon;
    const couldAsk = key.dataset.says === LOOKS.challenge.words && key.getAttribute('aria-disabled') === 'false';
    const idle = out === 'sending' || (out === null && !asked && (soon || ownObstacle(ctx) !== null));
    key.setAttribute('aria-disabled', String(idle));
    for (const [look, on] of [['is-idle', idle], ['is-out', out !== null], ['is-asked', asked]] as const) key.classList.toggle(look, on);
    const { words, icon, aloud } = LOOKS[out === 'waiting' ? 'back' : asked ? 'accept' : 'challenge'];
    key.setAttribute('aria-label', aloud(name()));
    key.title = aloud(name());
    if (key.dataset.says === words) return; // the same picture and word: nothing to draw
    if (key.dataset.says !== undefined && !(asked && couldAsk)) settledAt = Date.now() + SETTLE_MS;
    key.dataset.says = words;
    key.replaceChildren(iconEl(icon), ...(look === 'swords' ? [] : [el('span', null, words)]));
  }

  shows.set(key, (now) => {
    activity = now;
    draw();
  });
  return key;
}

/** What the friend is doing now, for the key or the row that has it. Draws the player's own side too. Nothing where there is no key. */
export function showChallengeKey(place: Element, activity: Activity | null): void {
  const key = place.matches('.challenge-key') ? place : place.querySelector('.challenge-key');
  if (key) shows.get(key)?.(activity);
}

/** "Take it back", wherever the player's own challenge is shown: one press, and the servers may need a moment. */
export function takeBackButton(challenges: Challenges, id: string, look = ''): HTMLButtonElement {
  const button = el('button', {
    class: look,
    attrs: { id, type: 'button' },
    on: {
      click: () => {
        button.disabled = true;
        challenges.takeBack().catch(() => {
          button.disabled = false;
          showNotice(DIDNT_WORK);
        });
      },
    },
  }, 'Take it back');
  return button;
}
