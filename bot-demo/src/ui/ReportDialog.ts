// Reports, and the staff's tools where players are. "Report" at another player's message in the
// lobby, in a match and in a private message, and at the opponent after a match; for staff,
// "Delete" and "Mute" at each lobby message. Also the dialogs that the staff tabs open: a mute and
// its change, lifting a mute, deleting a lobby message. What is written, and why it may be refused,
// is net/mod.ts.
//
// Everything here shows other players' words. Names and quotes go in as text, through
// displayText(), and names inside <bdi>. A dialog lies over everything, the match's chrome too, and
// keeps every key to itself: on the board, Space passes priority.

import '../styles/report.css';
import type { StaffRole } from '../admin/registry';
import type { Uid } from '../game/actions/types';
import type { OnlineContext } from '../main';
import { watchMissing, type Missing } from '../net/account';
import {
  MUTE_LENGTHS,
  MUTE_WORDS,
  REASON_WORDS,
  cantMute,
  deleteMessage,
  fileReport,
  mute,
  readLobbyMessage,
  reasonsFor,
  reportKind,
  reportMissing,
  unmute,
  watchRole,
  type ModContext,
  type ModResult,
  type MuteLength,
  type ReportTarget,
} from '../net/mod';
import type { FirebaseClient } from '../net/firebase';
import { NOTE_MAX_LEN, parseEmote, type ReportWhy, type Rings } from '../net/social-contract';
import type { MatchChromeItem, MountedItem } from '../screens/match/chrome';
import type { DmActions } from './DmThread';
import { append, el, type Child } from './dom';
import { showNotice } from './friend-actions';
import type { ChatHandle, ChatMessage, MessageAction, MessageActions } from './message-actions';
import { displayText, sendableText } from './sanitize';

/** Over everything: the match's chrome (1100) and its banners (10000) too. */
export const DIALOG_LAYER = 11_000;

const LOADING: Missing = { what: 'loading', text: 'One moment…', route: null };

/** Every sentence of the dialogs and buttons, besides MOD_TEXT. */
export const DIALOG_TEXT = {
  wait: 'One moment…',
  reportWhy: 'What is wrong?',
  reportNote: `A note for the moderators (optional, at most ${NOTE_MAX_LEN} characters)`,
  reportPlayer: 'What happened in your match?',
  reportName: 'A username that should not be one. The moderators see it as it is stored.',
  reportPrivate: "The moderators read your report. The player isn't told who sent it.",
  send: 'Send report',
  muteFor: 'For how long?',
  muteWhy: `Reason, which the player reads (at most ${NOTE_MAX_LEN} characters)`,
  muteNote: 'The player sees the reason and when the mute ends, not who muted them.',
  liftWhy: `Why it is lifted (optional, at most ${NOTE_MAX_LEN} characters)`,
  deleteNote: 'It goes for everybody. The moderation log keeps its text and its author.',
  cancel: 'Cancel',
  close: 'Close',
} as const;

// ── One dialog ────────────────────────────────────────────────────────────────

interface Dialog {
  readonly box: HTMLElement;
  /** A line for how an act went, or what stands in the way. */
  readonly status: HTMLElement;
  /** Replaces what the dialog shows under its title. */
  fill(...children: Child[]): void;
  close(): void;
}

/** Keys that the game would hear on `document`. */
const KEY_EVENTS = ['keydown', 'keyup'] as const;
/** The open dialogs by id, each with the way to close it: one of a kind at a time. */
const opened = new Map<string, () => void>();

/**
 * A dialog over everything. Escape, Cancel or a press beside it closes it, and `onClose` hears of
 * it. While it is open no key reaches anything behind it; Tab goes round its own controls. Focus
 * goes back where it was.
 */
function openDialog(id: string, title: Child, onClose: () => void): Dialog {
  opened.get(id)?.(); // one of a kind at a time
  const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const body = el('div', { class: 'mod-dialog-body' });
  const status = el('p', { class: 'mod-dialog-status', attrs: { id: `${id}-status`, role: 'status' } });
  const box = el('div', { class: 'mod-dialog', attrs: { id, role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': `${id}-title` } },
    el('h2', { class: 'mod-dialog-title', attrs: { id: `${id}-title` } }, title), body, status);
  const layer = el('div', {
    class: 'mod-dialog-layer',
    attrs: { style: `z-index:${DIALOG_LAYER}` },
    on: { click: (event) => { if (event.target === layer) close(); } },
  }, box);
  let open = true;

  /** What Tab goes through: every control that can be used, a group of radios once (its chosen one). */
  const stops = (): HTMLElement[] => {
    const all = [...box.querySelectorAll<HTMLElement>('button, input, a[href]')]
      .filter((node) => !node.closest('[hidden]') && !(node as HTMLButtonElement | HTMLInputElement).disabled);
    return all.filter((node) => {
      if (!(node instanceof HTMLInputElement) || node.type !== 'radio') return true;
      const group = all.filter((other): other is HTMLInputElement => other instanceof HTMLInputElement && other.type === 'radio' && other.name === node.name);
      return (group.find((radio) => radio.checked) ?? group[0]) === node;
    });
  };
  const keys = (event: KeyboardEvent) => {
    event.stopPropagation(); // the default actions stay: typing, choosing a radio with the arrows
    if (event.type !== 'keydown') return;
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
    } else if (event.key === 'Tab') {
      const list = stops();
      if (list.length === 0) return;
      event.preventDefault();
      const at = list.indexOf(document.activeElement as HTMLElement);
      list[event.shiftKey ? (at <= 0 ? list.length - 1 : at - 1) : (at + 1) % list.length].focus();
    }
  };
  function close(): void {
    if (!open) return;
    open = false;
    if (opened.get(id) === close) opened.delete(id);
    for (const type of KEY_EVENTS) window.removeEventListener(type, keys, true);
    layer.remove();
    if (before?.isConnected) before.focus();
    onClose();
  }
  for (const type of KEY_EVENTS) window.addEventListener(type, keys, true);
  document.body.append(layer);
  opened.set(id, close);
  return {
    box,
    status,
    fill(...children) {
      body.replaceChildren();
      append(body, children);
    },
    close,
  };
}

/** Closes every dialog of this file that is open: the staff tab that opened it went, or the role did. */
export function closeDialogs(): void {
  for (const close of [...opened.values()]) close();
}

/** A row of buttons: Cancel, then the one that goes ahead. */
function buttons(dialog: Dialog, id: string, go: HTMLButtonElement | null): HTMLElement {
  const cancel = el('button', { attrs: { id: `btn-${id}-cancel`, type: 'button' }, on: { click: () => dialog.close() } }, go ? DIALOG_TEXT.cancel : DIALOG_TEXT.close);
  return el('div', { class: 'mod-dialog-buttons' }, cancel, go);
}

/** A group of radios, one per choice, with `chosen` checked. */
function radios<T extends string>(name: string, legend: string, choices: ReadonlyArray<readonly [value: T, label: string]>, chosen: T | null, pick: (value: T) => void): HTMLElement {
  return el('fieldset', { class: 'mod-choices', attrs: { id: name } },
    el('legend', null, legend),
    choices.map(([value, label]) => el('label', { class: 'mod-choice' },
      el('input', { attrs: { type: 'radio', name, value, checked: value === chosen }, on: { change: () => pick(value) } }),
      el('span', null, label))));
}

/** A text field with its label. */
function field(id: string, label: string, required: boolean): { readonly row: HTMLElement; readonly input: HTMLInputElement } {
  // aria-required, not required: an empty reason is answered in the dialog's own words.
  const input = el('input', { class: 'mod-input', attrs: { id, type: 'text', maxlength: NOTE_MAX_LEN, autocomplete: 'off', spellcheck: 'true', 'aria-required': required ? 'true' : null } });
  return { input, row: el('div', { class: 'mod-field' }, el('label', { class: 'mod-label', attrs: { for: id } }, label), input) };
}

/** A name to show: other players' words, made safe to show, in <bdi>. */
const nameNode = (name: string | null, fallback: string): HTMLElement => el('bdi', null, displayText(name ?? fallback));
/** A stored text as it may be shown, as a quote. */
const quote = (text: string): HTMLElement => el('blockquote', { class: 'mod-quote', attrs: { dir: 'auto' } }, displayText(text));

// ── Reporting ─────────────────────────────────────────────────────────────────

export interface ReportDialogOptions {
  /** The ring sizes that the rules were built with. */
  readonly rings?: Rings;
}

/**
 * The report form for `target`: why (the reasons that fit), a note, Send. What stands in the way
 * (watchMissing's 'report', as reportMissing() reads it for the kind) is said in place of the
 * form. Resolves with how it ended; null when the player went back.
 */
export function openReportDialog(ctx: OnlineContext, target: ReportTarget, options: ReportDialogOptions = {}): Promise<ModResult | null> {
  return new Promise((resolve) => {
    let missing: Missing | null = LOADING;
    let why: ReportWhy | null = null;
    let sending = false;
    let finished = false;
    let off: (() => void) | null = null;
    const id = 'mod-report-dialog';
    const dialog = openDialog(id, ['Report ', nameNode(target.name, 'your opponent')], () => {
      off?.();
      if (!finished) resolve(null);
    });
    const note = field('mod-report-note', DIALOG_TEXT.reportNote, false);
    const send: HTMLButtonElement = el('button', { class: 'btn-danger', attrs: { id: `btn-${id}-send`, type: 'submit' } }, DIALOG_TEXT.send);
    const gate = el('div', { class: 'mod-gate' });
    const reasons = el('div');
    const form = el('form', { class: 'mod-form', on: { submit: (event) => { event.preventDefault(); void go(); } } },
      target.k === 'player' || target.k === 'name' ? el('p', { class: 'mod-dim' }, target.k === 'player' ? DIALOG_TEXT.reportPlayer : DIALOG_TEXT.reportName) : quote(target.text),
      reasons, note.row, el('p', { class: 'mod-dim' }, DIALOG_TEXT.reportPrivate), buttons(dialog, id, send));
    dialog.fill(gate, form);

    function canName(): boolean {
      return reportMissing('name', missing) === null;
    }
    function render(): void {
      const blocked = reportMissing(target.k, missing);
      gate.replaceChildren();
      if (blocked) {
        append(gate, [blocked.route
          ? el('button', { attrs: { id: `btn-${id}-gate`, type: 'button' }, on: { click: () => { dialog.close(); ctx.navigate(blocked.route!); } } }, blocked.text)
          : el('p', null, blocked.text)]);
      }
      gate.hidden = blocked === null;
      form.hidden = blocked !== null && blocked.what !== 'loading';
      const offered = reasonsFor(target, canName());
      if (why !== null && !offered.includes(why)) why = null;
      if (why === null && offered.length === 1) why = offered[0]; // a name: "Offensive name" is all there is
      reasons.replaceChildren(radios('mod-report-why', DIALOG_TEXT.reportWhy, offered.map((value) => [value, REASON_WORDS[value]] as const), why, (value) => {
        why = value;
        update();
      }));
      update();
    }
    function update(): void {
      send.disabled = sending || why === null || reportMissing(target.k, missing) !== null;
      for (const control of form.querySelectorAll<HTMLInputElement>('input')) control.disabled = sending;
    }
    async function go(): Promise<void> {
      if (send.disabled || why === null) return;
      const chosen = why;
      sending = true;
      update();
      dialog.status.textContent = DIALOG_TEXT.wait;
      const result = await fileReport(ctx, target, chosen, sendableText(note.input.value), {
        rings: options.rings,
        gate: () => reportMissing(reportKind(target, chosen), missing)?.text ?? null,
      });
      sending = false;
      if (result.ok) {
        finished = true;
        dialog.close();
        showNotice(result.text);
        resolve(result);
        return;
      }
      dialog.status.textContent = result.text;
      update();
      send.focus();
    }

    render();
    note.input.focus();
    off = watchMissing(ctx, 'report', (now) => {
      missing = now;
      render();
    });
  });
}

// ── Staff: mute, lift, delete ─────────────────────────────────────────────────

/** A player as the staff dialogs name it. */
export interface Player {
  readonly uid: Uid;
  /** As stored: a username or a guest name. */
  readonly name: string;
}

export interface MuteDialogOptions {
  /** The staff member's role. */
  readonly role: StaffRole;
  /** Whether the player wears the staff badge where this comes from; a function reads it as the dialog opens. */
  readonly badge?: boolean | (() => Promise<boolean>);
  /** A running mute is changed: a new one replaces it. */
  readonly change?: boolean;
}

/**
 * Mutes `player` for 1 hour, 24 hours, 7 days or for good, with a reason the player reads. Says
 * so instead when this staff member can't mute this player, as far as can be known (cantMute()).
 * Resolves with how it ended; null when nothing was written.
 */
export function openMuteDialog(ctx: ModContext, player: Player, options: MuteDialogOptions): Promise<ModResult | null> {
  return new Promise((resolve) => {
    const id = 'mod-mute-dialog';
    let length: MuteLength = 'h1';
    let busy = false;
    let finished = false;
    const dialog = openDialog(id, [options.change ? 'Change the mute of ' : 'Mute ', nameNode(player.name, 'this player')], () => {
      if (!finished) resolve(null);
    });
    dialog.fill(el('p', { class: 'mod-dim' }, DIALOG_TEXT.wait));

    const why = field('mod-mute-why', DIALOG_TEXT.muteWhy, true);
    const go: HTMLButtonElement = el('button', { class: 'btn-danger', attrs: { id: `btn-${id}-go`, type: 'submit' } }, options.change ? 'Save' : 'Mute');
    const form = el('form', { class: 'mod-form', on: { submit: (event) => { event.preventDefault(); void act(); } } },
      radios('mod-mute-length', DIALOG_TEXT.muteFor, MUTE_LENGTHS.map((value) => [value, MUTE_WORDS[value]] as const), length, (value) => { length = value; }),
      why.row, el('p', { class: 'mod-dim' }, DIALOG_TEXT.muteNote), buttons(dialog, id, go));

    async function act(): Promise<void> {
      if (busy) return;
      busy = true;
      for (const control of form.querySelectorAll<HTMLInputElement | HTMLButtonElement>('input, button')) control.disabled = true;
      dialog.status.textContent = DIALOG_TEXT.wait;
      const result = await mute(ctx, player, length, sendableText(why.input.value));
      busy = false;
      if (result.ok) {
        finished = true;
        dialog.close();
        showNotice(result.text);
        resolve(result);
        return;
      }
      for (const control of form.querySelectorAll<HTMLInputElement | HTMLButtonElement>('input, button')) control.disabled = false;
      dialog.status.textContent = result.text;
      why.input.focus();
    }

    void (async () => {
      const badge = typeof options.badge === 'function' ? await options.badge().catch(() => false) : options.badge === true;
      const bar = await cantMute(ctx, options.role, player.uid, badge);
      if (!dialog.box.isConnected) return;
      if (bar) {
        dialog.fill(el('p', { attrs: { id: `${id}-bar` } }, bar), buttons(dialog, id, null));
        dialog.box.querySelector('button')?.focus();
        return;
      }
      dialog.fill(form);
      why.input.focus();
    })();
  });
}

/** Ends `player`'s mute now, with an optional reason. Resolves with how it ended; null when nothing was written. */
export function openLiftDialog(ctx: ModContext, player: Player): Promise<ModResult | null> {
  return new Promise((resolve) => {
    const id = 'mod-lift-dialog';
    let finished = false;
    const dialog = openDialog(id, ['Lift the mute of ', nameNode(player.name, 'this player'), '?'], () => {
      if (!finished) resolve(null);
    });
    const why = field('mod-lift-why', DIALOG_TEXT.liftWhy, false);
    const go: HTMLButtonElement = el('button', { class: 'btn-green', attrs: { id: `btn-${id}-go`, type: 'submit' } }, 'Lift the mute');
    const form = el('form', { class: 'mod-form', on: { submit: (event) => {
      event.preventDefault();
      if (go.disabled) return;
      go.disabled = why.input.disabled = true;
      dialog.status.textContent = DIALOG_TEXT.wait;
      void unmute(ctx, player, sendableText(why.input.value)).then((result) => {
        if (result.ok) {
          finished = true;
          dialog.close();
          showNotice(result.text);
          resolve(result);
          return;
        }
        go.disabled = why.input.disabled = false;
        dialog.status.textContent = result.text;
      });
    } } }, why.row, buttons(dialog, id, go));
    dialog.fill(form);
    why.input.focus();
  });
}

/** A lobby message as the delete dialog needs it: stored text, number, author. */
export interface LobbyMessageRef {
  readonly s: number;
  readonly by: Uid;
  readonly name: string;
  readonly text: string;
}

/**
 * Asks, then deletes lobby message `message` with its log entry; on success the chat on this
 * screen drops it too (`chat.removed`). Resolves with how it ended; null when nothing was written.
 */
export function openDeleteDialog(ctx: ModContext, message: LobbyMessageRef, options: { readonly chat?: ChatHandle; readonly rings?: Rings } = {}): Promise<ModResult | null> {
  return new Promise((resolve) => {
    const id = 'mod-delete-dialog';
    let finished = false;
    const dialog = openDialog(id, ['Delete the message of ', nameNode(message.name, 'this player'), '?'], () => {
      if (!finished) resolve(null);
    });
    const go: HTMLButtonElement = el('button', { class: 'btn-danger', attrs: { id: `btn-${id}-go`, type: 'button' }, on: { click: () => {
      go.disabled = true;
      dialog.status.textContent = DIALOG_TEXT.wait;
      void deleteMessage(ctx, { s: message.s, by: message.by, t: message.text }, options.rings).then((result) => {
        if (result.ok) {
          finished = true;
          options.chat?.removed(message.s);
          dialog.close();
          showNotice(result.text);
          resolve(result);
          return;
        }
        go.disabled = false;
        dialog.status.textContent = result.text;
      });
    } } }, 'Delete');
    dialog.fill(quote(message.text), el('p', { class: 'mod-dim' }, DIALOG_TEXT.deleteNote), buttons(dialog, id, go));
    dialog.box.querySelector<HTMLElement>(`#btn-${id}-cancel`)?.focus();
  });
}

// ── At a message, and after a match ───────────────────────────────────────────

/** "Report" at another player's message in the lobby and in a match, for whoever may report it. Not at emotes. */
export const reportAction: MessageActions = {
  id: 'mod-report',
  open(ctx, chat) {
    let missing: Missing | null = LOADING;
    const off = watchMissing(ctx, 'report', (now) => {
      missing = now;
      chat.changed();
    });
    return {
      actionsFor(message): readonly MessageAction[] {
        if (message.by === ctx.uid || parseEmote(message.text) !== null) return [];
        const target: ReportTarget = message.chat === 'lobby'
          ? { k: 'lobby', s: message.s, by: message.by, name: message.name, text: message.text }
          : { k: 'mchat', mid: message.mid, s: message.s, by: message.by, name: message.name, text: message.text };
        if (reportMissing(target.k, missing) !== null) return [];
        return [{ id: 'mod-report', label: 'Report', run: () => void openReportDialog(ctx, target) }];
      },
      dispose: off,
    };
  },
};

/** The staff badge of a lobby message, where the chat passes it on as `staff`; undefined where it doesn't. */
function badgeOf(message: ChatMessage): boolean | undefined {
  const { staff } = message as { readonly staff?: unknown };
  return typeof staff === 'boolean' ? staff : undefined;
}

/** Whether lobby message s, as stored, wears the staff badge. */
async function storedBadge(client: FirebaseClient, s: number): Promise<boolean> {
  return (await readLobbyMessage(client, s))?.st === true;
}

/**
 * "Delete" and "Mute" at each lobby message, for staff: they follow the player's role while the
 * chat is on screen. Mute is not offered at the player's own messages, nor to a mod at a message
 * with the staff badge.
 */
export const staffActions: MessageActions = {
  id: 'mod-staff',
  open(ctx, chat) {
    const role = watchRole(ctx, () => chat.changed());
    return {
      actionsFor(message): readonly MessageAction[] {
        const staffRole = role.role;
        if (message.chat !== 'lobby' || !staffRole) return [];
        const badge = badgeOf(message);
        const actions: MessageAction[] = [{ id: 'mod-delete', label: 'Delete', run: () => void openDeleteDialog(ctx, message, { chat }) }];
        if (message.by !== ctx.uid && !(badge === true && staffRole === 'mod')) {
          const player = { uid: message.by, name: message.name };
          actions.push({ id: 'mod-mute', label: 'Mute', run: () => void openMuteDialog(ctx, player, { role: staffRole, badge: badge ?? (() => storedBadge(ctx.client, message.s)) }) });
        }
        return actions;
      },
      dispose: () => role.stop(),
    };
  },
};

/** "Report" at the other player's private message. */
export const dmReportAction: DmActions = {
  id: 'mod-report',
  open(ctx) {
    let missing: Missing | null = LOADING;
    const off = watchMissing(ctx, 'report', (now) => { missing = now; });
    return {
      actionsFor(message): readonly MessageAction[] {
        if (message.by === ctx.uid || reportMissing('dm', missing) !== null) return [];
        const target: ReportTarget = { k: 'dm', s: message.s, by: message.by, name: message.name, text: message.text };
        return [{ id: 'mod-report', label: 'Report', run: () => void openReportDialog(ctx, target) }];
      },
      dispose: off,
    };
  },
};

/** "Report <opponent>" over the result, once the match is over: a `player` report, guests too. */
export const reportOpponent: MatchChromeItem = {
  id: 'mod-report-opponent',
  slot: 'result',
  order: 95,
  mount(ctx): MountedItem {
    let missing: Missing | null = LOADING;
    let shownName: string | null = null;
    const button = el('button', {
      class: 'mod-report-opponent',
      attrs: { id: 'btn-report-opponent', type: 'button', hidden: true },
      on: { click: () => {
        const { opponent, mid } = ctx.session;
        void openReportDialog(ctx, { k: 'player', mid, by: opponent.uid, name: opponent.name });
      } },
    });
    const update = () => {
      const { phase, opponent } = ctx.session;
      const show = phase === 'ended' && opponent.uid !== '' && opponent.uid !== ctx.viewerUid && reportMissing('player', missing) === null;
      button.hidden = !show;
      const name = displayText(opponent.name ?? 'your opponent');
      if (show && name !== shownName) {
        shownName = name;
        button.replaceChildren('Report ', el('bdi', null, name));
      }
    };
    const off = watchMissing(ctx, 'report', (now) => {
      missing = now;
      update();
    });
    return { el: button, update, dispose: off };
  },
};
