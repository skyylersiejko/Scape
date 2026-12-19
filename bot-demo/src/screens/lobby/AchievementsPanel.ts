// Achievements in the lobby: their tab, and on the Play tab a small box with the one that the player
// has come closest to. Both show this browser's record (net/achievements.ts), into which an account's
// rows go, and how far the player is (net/achievementRows.ts). They write nothing.

import '../../styles/achievements.css';
import { accountOf } from '../../net/account';
import { accountAchievementsOf } from '../../net/achievementRows';
import { achievementsOfPage } from '../../net/achievements';
import { configOf } from '../../net/config';
import { ACHIEVEMENTS, isUnlocked, nextOf, progressOf, unlockedAt, type Achievement, type Standing } from '../../ui/achievements';
import { el } from '../../ui/dom';
import { emblem } from '../../ui/emblem';
import { PROFILE_TEXT, dateText } from '../../ui/ProfileCard';
import type { MountedItem } from '../match/chrome';
import type { LobbyPanel, LobbyPanelContext } from './panels';

const SHOWS = { all: 'All', unlocked: 'Unlocked', locked: 'Locked' } as const;
type Show = keyof typeof SHOWS;

/** Every sentence of the tab and the box. */
export const ACHIEVEMENTS_TEXT = {
  sum: (have: number, of: number) => `${have} of ${of} unlocked`,
  online: 'Online and ranked',
  guest: 'Ranked games need an account. What you unlock without one stays on this device.',
  any: 'In any game, also against Willow',
  reported: "Reported by your own game: the server can't check these.",
  unlocked: (date: string) => `Unlocked ${date}`,
  locked: 'Locked',
  progress: (have: number, of: number) => `${have} of ${of}`,
  none: { all: '', unlocked: 'Nothing unlocked yet.', locked: 'Nothing left to unlock.' },
  next: 'Your next achievement',
} as const;

/** A bar, filled to `share`. Only decoration: the numbers stand beside it. */
function meter(share: number): HTMLElement {
  return el('span', { class: 'meter', attrs: { 'aria-hidden': 'true' } }, el('i', { attrs: { style: `width:${Math.round(share * 1_000) / 10}%` } }));
}

/**
 * Draws with `draw` now, and again after a change of the record, the counts or /config; off screen,
 * once it is on screen again. A guest's new account is heard of through its counts.
 */
function following(ctx: LobbyPanelContext, el: HTMLElement, draw: (standing: Standing, hasAccount: boolean) => void): MountedItem {
  const record = achievementsOfPage();
  const rows = accountAchievementsOf(ctx);
  const config = configOf(ctx.client);
  let changed = true;
  const update = () => {
    if (!changed || !ctx.visible) return;
    changed = false;
    draw({ record: record.record, counts: rows.counts, elo: config.value.elo }, accountOf(ctx).state.step !== 'guest');
  };
  const onChange = () => {
    changed = true;
    update();
  };
  const offs = [record.subscribe(onChange), rows.subscribe(onChange), config.subscribe(onChange)];
  update();
  return { el, update, dispose: () => { for (const off of offs) off(); } };
}

function badge(achievement: Achievement, standing: Standing): HTMLElement {
  const at = unlockedAt(achievement, standing.record.got);
  const progress = at === null ? progressOf(achievement, standing) : null;
  return el('li', { class: ['ach-badge', at === null && 'is-locked'], attrs: { 'data-achievement': achievement.rows.length === 1 ? achievement.rows[0] : 'roads' } },
    emblem(achievement.emblem, 4, at === null),
    el('div', { class: 'ach-text' },
      el('h4', { class: 'ach-name' }, achievement.name),
      el('p', null, achievement.how),
      progress && meter(progress.share),
      at !== null ? el('p', { class: 'ach-state' }, ACHIEVEMENTS_TEXT.unlocked(dateText(at)))
        : progress ? el('p', { class: 'ach-state' }, ACHIEVEMENTS_TEXT.progress(progress.have, progress.of))
          : el('p', { class: 'lobby-unseen' }, ACHIEVEMENTS_TEXT.locked)));
}

export const achievementsPanel: LobbyPanel = {
  id: 'achievements',
  place: 'achievements',
  order: 10,
  mount(ctx: LobbyPanelContext) {
    let show: Show = 'all';
    const sum = el('h2', { attrs: { id: 'ach-sum' } });
    const bar = el('span', { class: 'ach-bar' });
    const chips = (Object.keys(SHOWS) as Show[]).map((id) => el('button', {
      class: 'ach-chip',
      attrs: { id: `btn-ach-${id}`, type: 'button' },
      on: {
        click: () => {
          show = id;
          filter();
        },
      },
    }, SHOWS[id]));
    const toAccount = el('button', {
      class: 'btn-flat btn-green',
      attrs: { id: 'btn-ach-account', type: 'button' },
      on: { click: () => ctx.navigate({ name: 'account' }) },
    });
    const guest = el('div', { class: 'ach-guest' }, el('p', null, ACHIEVEMENTS_TEXT.guest), toAccount);
    const lists = { online: el('ul', { class: 'ach-list' }), any: el('ul', { class: 'ach-list' }) };
    const section = (id: keyof typeof lists, ...before: HTMLElement[]) =>
      el('section', { class: 'ach-part', attrs: { 'aria-labelledby': `ach-${id}` } }, el('h3', { attrs: { id: `ach-${id}` } }, ACHIEVEMENTS_TEXT[id]), before, lists[id]);
    const parts = { online: section('online', guest), any: section('any', el('p', null, ACHIEVEMENTS_TEXT.reported)) };
    const none = el('p', { attrs: { id: 'ach-none' } });

    const filter = () => {
      for (const chip of chips) chip.setAttribute('aria-pressed', String(chip.id === `btn-ach-${show}`));
      let shown = 0;
      for (const id of ['online', 'any'] as const) {
        const badges = [...lists[id].children] as HTMLElement[];
        for (const item of badges) item.hidden = show !== 'all' && item.classList.contains('is-locked') !== (show === 'locked');
        const some = badges.filter((item) => !item.hidden).length;
        parts[id].hidden = some === 0;
        shown += some;
      }
      none.textContent = shown === 0 ? ACHIEVEMENTS_TEXT.none[show] : '';
    };

    const panel = el('div', { class: 'ach', attrs: { id: 'lobby-achievements' } },
      el('header', { class: 'ach-head' }, sum, bar, el('div', { class: 'ach-chips', attrs: { role: 'group', 'aria-label': 'Show' } }, chips)),
      parts.online, parts.any, none);
    return following(ctx, panel, (standing, hasAccount) => {
      const have = ACHIEVEMENTS.filter((achievement) => isUnlocked(achievement, standing.record.got)).length;
      sum.textContent = ACHIEVEMENTS_TEXT.sum(have, ACHIEVEMENTS.length);
      bar.replaceChildren(meter(have / ACHIEVEMENTS.length));
      guest.hidden = hasAccount;
      toAccount.textContent = accountOf(ctx).state.signedOut ? PROFILE_TEXT.signedOutButton : PROFILE_TEXT.guestButton;
      const isAny = ({ where }: Achievement) => where === 'any';
      lists.online.replaceChildren(...ACHIEVEMENTS.filter((achievement) => !isAny(achievement)).map((achievement) => badge(achievement, standing)));
      lists.any.replaceChildren(...ACHIEVEMENTS.filter(isAny).map((achievement) => badge(achievement, standing)));
      filter();
    });
  },
};

/** "Five roads: 3 of 5", on the Play tab: the way to the tab. */
export const nextAchievementTile: LobbyPanel = {
  id: 'next-achievement',
  place: 'play',
  order: 30,
  mount(ctx: LobbyPanelContext) {
    const tile = el('button', {
      class: 'lobby-tile is-button',
      attrs: { id: 'btn-next-achievement', type: 'button' },
      on: { click: () => ctx.openTab('achievements') },
    });
    return following(ctx, tile, (standing, hasAccount) => {
      const next = nextOf(standing, hasAccount);
      tile.hidden = next === null;
      if (next === null) return;
      const progress = progressOf(next, standing);
      tile.replaceChildren(
        emblem(next.emblem, 3),
        el('span', { class: 'lobby-tile-text' },
          el('span', { class: 'lobby-tile-title' }, progress ? `${next.name}: ${ACHIEVEMENTS_TEXT.progress(progress.have, progress.of)}` : next.name),
          el('span', { class: 'lobby-tile-note' }, progress ? ACHIEVEMENTS_TEXT.next : `${ACHIEVEMENTS_TEXT.next}: ${next.how}`),
          progress && meter(progress.share)));
    });
  },
};
