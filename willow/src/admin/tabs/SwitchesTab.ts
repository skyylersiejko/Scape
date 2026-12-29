// The staff screen's Switches tab (#/admin, admins only): ranked, posting in the lobby chat, who
// may read it, private messages, and challenges to friends (config/flags, CONTRACT §4.14). Each flip asks first, then
// writes the switch and its log entry in one update (configFlagUpdate(), through net/staff.ts).
//
// chatRead is the emergency lever for the month's download quota: the rules stop every running
// read of the lobby chat as soon as it changes (SOCIAL.md §6.3, B4). The tab says so beside it.

import '../../styles/admin.css';
import { configOf } from '../../net/config';
import { CHAT_READ_MODES, type ChatReadMode, type ConfigFlag, type ConfigFlags } from '../../net/contract';
import { flipSwitch } from '../../net/staff';
import type { MountedItem } from '../../screens/match/chrome';
import { el } from '../../ui/dom';
import { askFirst } from '../../ui/friend-actions';
import { forAdmins, runAct } from '../acts';
import type { AdminTab, AdminTabContext } from '../registry';
import { TAB_TEXT } from './ReportsTab';

/** Each switch's name, as the tab and the log show it. */
export const SWITCH_WORDS: Readonly<Record<ConfigFlag, string>> = {
  ranked: 'Ranked matches',
  chat: 'Lobby chat: posting',
  chatRead: 'Lobby chat: who may read it',
  dm: 'Private messages',
  challenge: 'Challenges to friends',
};

/** A switch's value in words. */
export function valueWords(value: unknown): string {
  if (value === true) return 'On';
  if (value === false) return 'Off';
  return ({ all: 'Everybody', accounts: 'Accounts only', none: 'Nobody' } as Record<string, string>)[String(value)] ?? String(value);
}

interface SwitchRow<F extends ConfigFlag = ConfigFlag> {
  readonly flag: F;
  readonly values: readonly ConfigFlags[F][];
  /** What each value does, for the question before a flip. */
  readonly effect: (value: ConfigFlags[F]) => string;
  /** Beside the switch, always. */
  readonly note?: string;
}

export const SWITCHES_TEXT = {
  title: 'Switches',
  intro: 'For emergencies. A switch works at once for every player, and its log entry says who set it.',
  now: 'Now: ',
  quota: "When the month's download quota runs out, set this to Nobody: the lobby chat's download stops at once, also for players who have it open. Accounts only stops it for guests.",
  confirm: 'Set it',
  question: (flag: ConfigFlag, value: unknown) => `${SWITCH_WORDS[flag]}: ${valueWords(value)}?`,
} as const;

const SWITCHES: readonly SwitchRow[] = [
  { flag: 'ranked', values: [true, false], effect: (on) => (on ? 'Players can join the ranked queue again.' : 'Nobody can join the ranked queue or be paired. Matches under way go on.') },
  { flag: 'chat', values: [true, false], effect: (on) => (on ? 'Players with an account can post in the lobby chat again.' : 'Nobody can post in the lobby chat. Who may read it is the next switch.') },
  {
    flag: 'chatRead',
    values: CHAT_READ_MODES,
    effect: (mode) => ({
      all: 'Everybody can read the lobby chat, guests too.',
      accounts: 'Only players with an account can read the lobby chat. It stops at once for guests who have it open.',
      none: 'Nobody can read the lobby chat. Its download stops at once, also for players who have it open.',
    } satisfies Record<ChatReadMode, string>)[mode as ChatReadMode],
    note: SWITCHES_TEXT.quota,
  },
  { flag: 'dm', values: [true, false], effect: (on) => (on ? 'Friends can write to each other again.' : 'Nobody can send private messages.') },
  { flag: 'challenge', values: [true, false], effect: (on) => (on ? 'Friends can challenge each other again.' : 'Nobody can challenge a friend or accept a challenge. Matches under way go on.') },
] as SwitchRow[];

function mountSwitchesTab(ctx: AdminTabContext): MountedItem {
  const config = configOf(ctx.client);
  const status = el('p', { class: 'mod-tab-status', attrs: { id: 'mod-switches-status', role: 'status' } }, TAB_TEXT.loading);
  const list = el('div', { class: 'mod-switches', attrs: { id: 'mod-switches-list' } });
  const root = el('section', { class: 'mod-tab', attrs: { id: 'mod-switches', 'aria-labelledby': 'mod-switches-title' } },
    el('div', { class: 'mod-tab-head' }, el('h2', { attrs: { id: 'mod-switches-title' } }, SWITCHES_TEXT.title)),
    el('p', { class: 'mod-intro' }, SWITCHES_TEXT.intro), status, list);
  /** A flip is under way: the list stays as it is until its answer. */
  let busy = false;
  let disposed = false;

  const flip = async (row: SwitchRow, value: unknown): Promise<void> => {
    const yes = await askFirst({ id: 'mod-switch-question', title: SWITCHES_TEXT.question(row.flag, value), text: row.effect(value as never), confirm: SWITCHES_TEXT.confirm });
    if (!yes || busy || disposed) return;
    busy = true;
    await runAct(list, status, () => flipSwitch(ctx, row.flag, value as never));
    busy = false;
    render();
  };

  const drawSwitch = (row: SwitchRow): HTMLElement => {
    const now = config.value.flags[row.flag];
    const id = `mod-switch-${row.flag}`;
    return el('div', { class: 'mod-switch', attrs: { id, 'data-flag': row.flag } },
      el('h3', { attrs: { id: `${id}-title` } }, SWITCH_WORDS[row.flag]),
      el('p', { class: 'mod-switch-now' }, SWITCHES_TEXT.now, el('strong', null, valueWords(now))),
      el('div', { class: 'mod-switch-buttons', attrs: { role: 'group', 'aria-labelledby': `${id}-title` } },
        row.values.map((value) => el('button', {
          attrs: { id: `btn-${id}-${String(value)}`, type: 'button', 'aria-pressed': String(value === now) },
          on: { click: () => { if (value !== now) void flip(row, value); } },
        }, valueWords(value)))),
      row.note && el('p', { class: 'mod-switch-note' }, row.note));
  };

  /** Draws the switches as they are; the button that had the focus keeps it. */
  function render(): void {
    if (disposed || busy || !config.settled) return;
    const focused = list.contains(document.activeElement) ? document.activeElement?.id : undefined;
    if (status.textContent === TAB_TEXT.loading) status.textContent = '';
    list.replaceChildren(...SWITCHES.map(drawSwitch));
    if (focused) document.getElementById(focused)?.focus();
  }

  const off = config.subscribe(render);
  return {
    el: root,
    dispose() {
      disposed = true;
      off();
    },
  };
}

export const switchesTab: AdminTab = {
  id: 'mod-switches',
  label: 'Switches',
  order: 90,
  minRole: 'admin',
  mount: (ctx) => forAdmins(ctx, () => mountSwitchesTab(ctx)),
};
