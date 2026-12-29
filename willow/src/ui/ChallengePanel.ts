// "Challenge a friend", the panel over the key beside the chat dock's bar (ChatDock.ts, which knows the friends and what
// they do): who is online, what each of them does, and a key to challenge them (ChallengeKey.ts). While a search runs,
// that stands above them with the way out of it. A challenge that is out stands in its friend's own row, with the time
// that is left: so no row moves away under the finger that has just pressed its key.

import '../styles/challenge.css';
import type { ShellContext } from '../main';
import type { Missing } from '../net/account';
import type { Challenges } from '../net/challenge';
import { statusText, type Friend, type FriendStatus } from '../net/friends';
import { challengeKey, ownObstacle, showChallengeKey } from './ChallengeKey';
import { nameOfFriend } from './challengeText';
import { countdown } from './countdown';
import { el, setText } from './dom';
import { showNotice } from './friend-actions';
import { gateLine } from './gate';
import { syncList } from './syncList';

export const PANEL_TEXT = {
  heading: 'Challenge a friend',
  rules: 'The match begins when your friend accepts. It changes no rating.',
  none: 'None of your friends is online now.',
  noFriends: 'You have no friends here yet.',
  add: 'Add a friend',
  offline: (n: number) => (n === 1 ? '1 more is offline.' : `${n} more are offline.`),
  searching: "You're searching for a match.",
  stop: 'Stop the search',
  playing: 'Finish your match first.',
} as const;

export interface ChallengePanelView {
  readonly friends: readonly Friend[];
  readonly statusOf: (uid: string) => FriendStatus;
  /** What the player still needs before they can have friends. */
  readonly missing: Missing | null;
  /** The friends have been read. */
  readonly read: boolean;
  /** #/friends, where friends are added, is another page than this one. */
  readonly elsewhere: boolean;
}

/** `leave` closes it on the way to #/friends. */
export function challengePanel(ctx: ShellContext, challenges: Challenges, leave: () => void): { readonly el: HTMLElement; show(view: ChallengePanelView): void } {
  const own = el('div', { class: 'challenge-own', attrs: { id: 'challenge-panel-own', role: 'status', hidden: true } });
  const gate = gateLine(ctx, 'challenge-panel');
  const rows = el('ul', { class: 'challenge-friends', attrs: { id: 'challenge-panel-friends', 'aria-labelledby': 'challenge-panel-heading' } });
  const note = el('p', { class: 'challenge-panel-note', attrs: { id: 'challenge-panel-note' } });
  const add = el('button', {
    class: 'dock-all challenge-panel-add',
    attrs: { id: 'btn-challenge-panel-add', type: 'button' },
    on: {
      click: () => {
        leave();
        ctx.navigate({ name: 'friends' });
      },
    },
  }, PANEL_TEXT.add);
  const rules = el('p', { class: 'challenge-panel-note', attrs: { id: 'challenge-panel-rules' } }, PANEL_TEXT.rules);
  const panel = el('section', { class: 'dock-list challenge-panel', attrs: { id: 'challenge-panel', 'aria-labelledby': 'challenge-panel-heading', tabindex: -1, hidden: true } },
    el('h3', { class: 'challenge-panel-heading', attrs: { id: 'challenge-panel-heading' } }, PANEL_TEXT.heading), own, gate.el, rows, note, add, rules);
  const stop = el('button', {
    attrs: { id: 'btn-challenge-panel-stop', type: 'button' },
    on: { click: () => void ctx.mm.cancel().catch(() => showNotice("Couldn't leave the queue. Try again.")) },
  }, PANEL_TEXT.stop);
  const ownText = el('p');
  own.append(ownText, stop);

  /** What the friend does; or while the player's challenge waits for them, for how long still. */
  function drawActivity(row: HTMLElement, uid: string, words: string): void {
    const state = challenges.state();
    const until = state.phase === 'waiting' && state.to.uid === uid ? state.until : null;
    const line = row.querySelector<HTMLElement>('.friends-activity')!;
    line.classList.toggle('is-asked', until !== null);
    if (until === null) line.textContent = words;
    else if (line.dataset.until !== String(until)) line.replaceChildren('Waiting ', countdown(until, ctx.serverNow, 'challenge-clock'));
    line.dataset.until = String(until);
  }

  return {
    el: panel,
    show({ friends, statusOf, missing, read, elsewhere }) {
      const why = ownObstacle(ctx);
      own.hidden = why !== 'youSearch' && why !== 'youPlay';
      stop.hidden = why !== 'youSearch';
      ownText.textContent = why === 'youPlay' ? PANEL_TEXT.playing : PANEL_TEXT.searching;
      gate.show(missing);
      const online = friends.filter(({ uid }) => !['offline', null].includes(statusOf(uid).activity));
      syncList(rows, online, ({ uid }) => uid, (friend) => el('li', { class: 'challenge-friend', attrs: { 'data-uid': friend.uid } },
        el('span', { class: 'activity-dot', attrs: { 'aria-hidden': 'true' } }),
        el('span', { class: 'friends-who' }, el('bdi', { class: 'friends-name', attrs: { 'data-name-of': friend.uid } }), el('span', { class: 'friends-activity' })),
        challengeKey(ctx, friend)), (row, friend) => {
        const status = statusOf(friend.uid);
        row.querySelector('.friends-name')!.textContent = nameOfFriend(friend);
        drawActivity(row, friend.uid, statusText(status, ctx.serverNow()));
        row.querySelector('.activity-dot')!.className = `activity-dot is-${status.activity ?? 'unknown'}`;
        showChallengeKey(row, status.activity);
      });
      const more = friends.length - online.length;
      setText(note, !read || missing !== null ? null
        : friends.length === 0 ? PANEL_TEXT.noFriends
          : online.length === 0 ? PANEL_TEXT.none
            : more > 0 ? PANEL_TEXT.offline(more) : null);
      add.hidden = !elsewhere || !read || missing !== null || friends.length > 0;
      rules.hidden = missing !== null || friends.length === 0 || !own.hidden; // no match can begin from here now
    },
  };
}
