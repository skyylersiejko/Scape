// The staff screen's Switches tab (#/admin, admins only): ranked, posting in the lobby chat, who
// may read it, and private messages (config/flags, CONTRACT §4.14). Each flip asks first, then
// writes the switch and its log entry in one update (configFlagUpdate(), through net/staff.ts).
//
// chatRead is the emergency lever for the month's download quota: the rules stop every running
// read of the lobby chat as soon as it changes (SOCIAL.md §6.3, B4). The tab says so beside it.
//
// The admin role can be taken away while the tab is open: it follows admins/{me} and mods/{me}
// and closes, with a sentence, when the player is no longer an admin.

import '../../styles/admin.css';
import { configOf } from '../../net/config';
import { CHAT_READ_MODES, type ChatReadMode, type ConfigFlag, type ConfigFlags } from '../../net/contract';
import { watchRole, type RoleWatch } from '../../net/mod';
import { flipSwitch } from '../../net/staff';
import type { MountedItem } from '../../screens/match/chrome';
import { el } from '../../ui/dom';
import { askFirst } from '../../ui/friend-actions';
import type { AdminTab, AdminTabContext } from '../registry';
import { TAB_TEXT } from './ReportsTab';

/** Each switch's name, as the tab and the log show it. */
export const SWITCH_WORDS: Readonly<Record<ConfigFlag, string>> = {
  ranked: 'Ranked matches',
  chat: 'Lobby chat: posting',
  chatRead: 'Lobby chat: who may read it',
  dm: 'Private messages',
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
] as SwitchRow[];

function mountSwitchesTab(ctx: AdminTabContext): MountedItem {
  const config = configOf(ctx.client);
  const status = el('p', { class: 'mod-tab-status', attrs: { id: 'mod-switches-status', role: 'status' } });
  const intro = el('p', { class: 'mod-intro' }, SWITCHES_TEXT.intro);
  const list = el('div', { class: 'mod-switches', attrs: { id: 'mod-switches-list' } });
  const root = el('section', { class: 'mod-tab', attrs: { id: 'mod-switches', 'aria-labelledby': 'mod-switches-title' } },
    el('div', { class: 'mod-tab-head' }, el('h2', { attrs: { id: 'mod-switches-title' } }, SWITCHES_TEXT.title)),
    intro, status, list);
  let busy = false;
  let disposed = false;
  /** Null until watchRole() has returned: it may answer before that. */
  let watch: RoleWatch | null = null;

  const flip = async (row: SwitchRow, value: unknown): Promise<void> => {
    if (busy) return;
    const yes = await askFirst({ id: 'mod-switch-question', title: SWITCHES_TEXT.question(row.flag, value), text: row.effect(value as never), confirm: SWITCHES_TEXT.confirm });
    if (!yes || disposed || watch?.role !== 'admin') return;
    busy = true;
    status.textContent = TAB_TEXT.loading;
    render();
    const result = await flipSwitch(ctx, row.flag, value as never);
    busy = false;
    if (disposed) return;
    status.textContent = result.text;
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
          attrs: { id: `btn-${id}-${String(value)}`, type: 'button', 'aria-pressed': String(value === now), disabled: busy },
          on: { click: () => { if (value !== now) void flip(row, value); } },
        }, valueWords(value)))),
      row.note && el('p', { class: 'mod-switch-note' }, row.note));
  };

  /** Draws the switches as they are; the button that had the focus keeps it. */
  function render(): void {
    if (disposed) return;
    const focused = root.contains(document.activeElement) ? document.activeElement?.id : undefined;
    const role = watch?.role;
    if (role === undefined || !config.settled) {
      status.textContent = TAB_TEXT.loading;
      list.replaceChildren();
      return;
    }
    intro.hidden = role !== 'admin';
    if (role !== 'admin') {
      status.textContent = TAB_TEXT.goneAdmin;
      list.replaceChildren();
      return;
    }
    if (status.textContent === TAB_TEXT.loading && !busy) status.textContent = '';
    list.replaceChildren(...SWITCHES.map(drawSwitch));
    if (focused) document.getElementById(focused)?.focus();
  }

  watch = watchRole(ctx, () => render());
  const offConfig = config.subscribe(() => render());
  return {
    el: root,
    dispose() {
      disposed = true;
      watch?.stop();
      offConfig();
    },
  };
}

export const switchesTab: AdminTab = {
  id: 'mod-switches',
  label: 'Switches',
  order: 90,
  minRole: 'admin',
  mount: mountSwitchesTab,
};
