// Moderation without a screen (SOCIAL.md §4.8-§4.11, §6.2 and §6.3): what a player reports, and what
// staff do where they meet it, beside a message or on a profile (ui/ReportDialog.ts). What only the
// staff page has is in staff.ts.
//
// Every staff act is one update with its mod/log entry, made by a builder of social-contract.ts,
// and goes out only while there is a connection: the SDK would keep a write made offline and send
// it later, when nobody expects it any more. A report is a limited act (rate.ts), and its quote is
// the stored message, read again just before it goes out.

import type { Uid } from '../game/actions/types';
import type { OnlineContext } from '../main';
import type { Missing } from './account';
import { isPermissionDenied } from './answers';
import { configOf } from './config';
import { isUsername, profilePath, type MatchId } from './contract';
import type { FirebaseClient } from './firebase';
import { messageAt } from './messages';
import { limitedAct, timeText } from './rate';
import { field, textAt } from './rows';
import {
  MODLOG_ROOT,
  MUTE_MS,
  NOTE_MAX_LEN,
  REPORTS_ROOT,
  RINGS,
  SANCTION_FOREVER,
  adminPath,
  deleteUpdate,
  dmMessagesPath,
  lobbyHeadPath,
  lobbyMessagesPath,
  mchatMessagePath,
  modPath,
  muteUpdate,
  reportUpdate,
  ringHolds,
  unmuteUpdate,
  type LobbyHead,
  type ReportInput,
  type ReportKind,
  type ReportWhy,
  type Rings,
} from './social-contract';
import { answered } from './waiting';

/** What the acts need of the page. */
export type ModContext = Pick<OnlineContext, 'client' | 'uid' | 'presence' | 'serverNow'>;

/** How an act ended, in the words of the one who made it. */
export type ModResult = { readonly ok: true; readonly text: string } | { readonly ok: false; readonly text: string };

/** Every sentence of this file that somebody can see. */
export const MOD_TEXT = {
  offline: 'No connection. Try again when it is back.',
  failed: "That didn't work. Try again.",
  self: "You can't do that to yourself.",
  reason: 'Write a reason. The player reads it.',
  reasonLong: `A reason has at most ${NOTE_MAX_LEN} characters.`,
  noteLong: (max: number) => `A note has at most ${max} characters.`,
  staffMute: 'Only an admin can mute a moderator, and nobody can mute an admin.',
  adminMute: 'Nobody can mute an admin.',
  muteRefused: 'That was refused. This player may be staff, or your staff role has been taken away.',
  muted: (name: string, end: string) => `${name} is muted ${end}.`,
  lifted: (name: string) => `${name} is no longer muted.`,
  deleted: 'The message is deleted.',
  deleteGone: 'This message is no longer there: it was deleted, or newer messages have taken its place.',
  deleteRefused: 'That was refused. Your staff role may have been taken away.',
  reported: 'Thank you. Your report has been sent to the moderators.',
  tooLate: 'Too late to report this message',
  noName: 'This player has no username to report.',
} as const;

const PERMANENT = 'permanently';

/** "until 14:30", "until 18 Dec, 14:30" or "permanently", in the reader's own zone. */
export function endText(end: number, now: number): string {
  return end >= SANCTION_FOREVER ? PERMANENT : `until ${timeText(end, now)}`;
}

// ── The role ──────────────────────────────────────────────────────────────────

export type StaffRole = 'mod' | 'admin';

/**
 * The signed-in player's staff role: admins/{uid} or mods/{uid} is true (set from the console
 * only). Null for everyone else, and when neither can be read. Never rejects.
 */
export async function readStaffRole({ client, uid }: Pick<OnlineContext, 'client' | 'uid'>): Promise<StaffRole | null> {
  const { get, ref } = client.sdk.database;
  const listed = async (path: string): Promise<boolean> => (await get(ref(client.db, path))).val() === true;
  const [admin, mod] = await Promise.allSettled([listed(adminPath(uid)), listed(modPath(uid))]);
  if (admin.status === 'fulfilled' && admin.value) return 'admin';
  return mod.status === 'fulfilled' && mod.value ? 'mod' : null;
}

export interface RoleWatch {
  /** The player's staff role; undefined until both entries have answered, null for none. */
  readonly role: StaffRole | null | undefined;
  stop(): void;
}

/**
 * Follows the player's own admins/{me} and mods/{me}: `listener` hears every change of the role,
 * the first answer included. An entry that can't be read counts as false.
 */
export function watchRole(ctx: Pick<OnlineContext, 'client' | 'uid'>, listener: (role: StaffRole | null) => void): RoleWatch {
  const { onValue, ref } = ctx.client.sdk.database;
  let admin: boolean | undefined;
  let mod: boolean | undefined;
  let role: StaffRole | null | undefined;
  let stopped = false;
  const settle = () => {
    if (stopped || admin === undefined || mod === undefined) return;
    const now: StaffRole | null = admin ? 'admin' : mod ? 'mod' : null;
    if (now === role) return;
    role = now;
    listener(now);
  };
  const offs = [
    onValue(ref(ctx.client.db, adminPath(ctx.uid)), (snap) => { admin = snap.val() === true; settle(); }, () => { admin = false; settle(); }),
    onValue(ref(ctx.client.db, modPath(ctx.uid)), (snap) => { mod = snap.val() === true; settle(); }, () => { mod = false; settle(); }),
  ];
  return {
    get role() { return role; },
    stop() {
      if (stopped) return;
      stopped = true;
      for (const off of offs) off();
    },
  };
}

// ── Staff acts ────────────────────────────────────────────────────────────────

/** How the sending of an act ended. */
export type Sent = 'done' | 'offline' | 'refused' | 'failed';

/**
 * Sends an act as one update, only while connected. `build` makes the update; each call of `log`
 * gives it the id of a new entry in mod/log. Never rejects.
 */
export async function send(ctx: ModContext, build: (log: () => string) => Record<string, unknown>): Promise<Sent> {
  if (!ctx.presence.isConnected()) return 'offline';
  const { push, ref, update } = ctx.client.sdk.database;
  try {
    // The builders throw on what the rules would refuse anyway.
    await update(ref(ctx.client.db), build(() => push(ref(ctx.client.db, MODLOG_ROOT)).key!));
    return 'done';
  } catch (error) {
    if (isPermissionDenied(error)) return 'refused';
    console.warn('[scape] a staff act failed:', error);
    return 'failed';
  }
}

/** Sends an act and says how it ended. `refused`: the sentence for a refusal, or what finds out which one it is. */
export async function write(ctx: ModContext, build: (log: () => string) => Record<string, unknown>, done: string, refused: string | (() => Promise<string>)): Promise<ModResult> {
  const sent = await send(ctx, build);
  if (sent === 'done') return { ok: true, text: done };
  if (sent !== 'refused') return { ok: false, text: MOD_TEXT[sent] };
  return { ok: false, text: typeof refused === 'string' ? refused : await refused() };
}

/** A note as it will be stored, or the sentence that says what is wrong with it. */
export function noteOf(note: string, max: number): { readonly ok: true; readonly note: string } | { readonly ok: false; readonly text: string } {
  const words = note.trim();
  return words.length > max ? { ok: false, text: MOD_TEXT.noteLong(max) } : { ok: true, note: words };
}

/** The reason of a sanction against `uid` as it will be stored, or why there can be none. Who lifts one may leave it out. */
export function reasonFor(ctx: Pick<ModContext, 'uid'>, uid: Uid, why: string, act: 'sanction' | 'lift'): { readonly ok: true; readonly why: string } | { readonly ok: false; readonly text: string } {
  const reason = why.trim();
  if (uid === ctx.uid) return { ok: false, text: MOD_TEXT.self };
  if (reason === '' && act === 'sanction') return { ok: false, text: MOD_TEXT.reason };
  return reason.length > NOTE_MAX_LEN ? { ok: false, text: MOD_TEXT.reasonLong } : { ok: true, why: reason };
}

export type MuteLength = 'h1' | 'h24' | 'd7' | 'ever';
/** The four lengths of a mute, in the order staff choose from. */
export const MUTE_LENGTHS: readonly MuteLength[] = ['h1', 'h24', 'd7', 'ever'];
export const MUTE_WORDS: Readonly<Record<MuteLength, string>> = { h1: '1 hour', h24: '24 hours', d7: '7 days', ever: 'For good' };

/** When a mute of this length that starts at `now` ends. */
export function muteEnd(length: MuteLength, now: number): number {
  return length === 'ever' ? SANCTION_FOREVER : now + MUTE_MS[length];
}

/**
 * Mutes `uid` for one of the four lengths, with a reason the player reads, and its log entry in
 * the same update. A running mute is replaced: that is how a mute is changed. Staff only; never
 * oneself, never an admin, a mod only by an admin (the rules say no to the rest). Never rejects.
 */
export async function mute(ctx: ModContext, player: { readonly uid: Uid; readonly name: string }, length: MuteLength, why: string): Promise<ModResult> {
  const reason = reasonFor(ctx, player.uid, why, 'sanction');
  if (!reason.ok) return reason;
  const mu = muteEnd(length, ctx.serverNow());
  const ts = ctx.client.sdk.database.serverTimestamp();
  return write(ctx, (log) => muteUpdate({ by: ctx.uid, uid: player.uid, mu, why: reason.why, log: log() }, ts),
    MOD_TEXT.muted(player.name, endText(mu, ctx.serverNow())), MOD_TEXT.muteRefused);
}

/** Ends `uid`'s mute now, with an optional reason and its log entry. Staff only. Never rejects. */
export async function unmute(ctx: ModContext, player: { readonly uid: Uid; readonly name: string }, why = ''): Promise<ModResult> {
  const reason = reasonFor(ctx, player.uid, why, 'lift');
  if (!reason.ok) return reason;
  const ts = ctx.client.sdk.database.serverTimestamp();
  return write(ctx, (log) => unmuteUpdate({ by: ctx.uid, uid: player.uid, why: reason.why, log: log() }, ts), MOD_TEXT.lifted(player.name), MOD_TEXT.muteRefused);
}

/**
 * Why this staff member can't mute `uid`, as far as can be known here, or null. Nobody can look up
 * another player's role, except admins in mods (SOCIAL.md §6.7). So it goes by the staff badge of a
 * lobby message (`badge`): a mod mutes no staff; for an admin, a badge without an entry in mods is
 * an admin's. Without a badge the rules decide. Never rejects.
 */
export async function cantMute(ctx: Pick<ModContext, 'client' | 'uid'>, role: StaffRole, uid: Uid, badge: boolean): Promise<string | null> {
  if (uid === ctx.uid) return MOD_TEXT.self;
  if (!badge) return null;
  if (role === 'mod') return MOD_TEXT.staffMute;
  const { get, ref } = ctx.client.sdk.database;
  try {
    return (await answered(get(ref(ctx.client.db, modPath(uid))))).val() === true ? null : MOD_TEXT.adminMute;
  } catch {
    return null; // the rules know better
  }
}

/** A lobby message as stored, as a deletion needs it. */
export interface StoredLobbyMessage {
  readonly s: number;
  readonly by: Uid;
  readonly t: string;
  /** The staff badge. */
  readonly st?: boolean;
}

/** Lobby message s as stored now; null when it is gone; undefined when it can't be read. Never rejects. */
export async function readLobbyMessage(client: FirebaseClient, s: number): Promise<StoredLobbyMessage | null | undefined> {
  try {
    return await answered(messageAt<StoredLobbyMessage>(client, lobbyMessagesPath(), s));
  } catch (error) {
    console.warn('[scape] a lobby message could not be read:', error);
    return undefined;
  }
}

/**
 * Deletes lobby message `msg` (as stored: s, by, t) with its log entry, which keeps the author and
 * the text. Staff only. A message that newer ones have pushed out of the ring is not tried.
 * Never rejects.
 */
export async function deleteMessage(ctx: ModContext, msg: Pick<StoredLobbyMessage, 's' | 'by' | 't'>, rings: Rings = RINGS): Promise<ModResult> {
  if (!ctx.presence.isConnected()) return { ok: false, text: MOD_TEXT.offline };
  const { get, ref } = ctx.client.sdk.database;
  try {
    const head = (await answered(get(ref(ctx.client.db, lobbyHeadPath())))).val() as LobbyHead | null;
    if (head && !ringHolds(msg.s, head.s, rings.lobby)) return { ok: false, text: MOD_TEXT.deleteGone };
  } catch {
    // The update can still go: the rules compare it with the message itself.
  }
  const ts = ctx.client.sdk.database.serverTimestamp();
  return write(ctx, () => deleteUpdate({ by: ctx.uid, msg: { s: msg.s, by: msg.by, t: msg.t } }, ts, rings), MOD_TEXT.deleted,
    async () => ((await readLobbyMessage(ctx.client, msg.s)) === null ? MOD_TEXT.deleteGone : MOD_TEXT.deleteRefused));
}

// ── Reports ───────────────────────────────────────────────────────────────────

/**
 * What a player reports. `by` is always the reported player. A message (lobby, private, in a
 * match), a player after a match, or a name wherever it is shown (a profile, a list of players).
 */
export type ReportTarget =
  | { readonly k: 'lobby' | 'dm'; readonly s: number; readonly by: Uid; readonly name: string; readonly text: string }
  | { readonly k: 'mchat'; readonly mid: MatchId; readonly s: number; readonly by: Uid; readonly name: string; readonly text: string }
  | { readonly k: 'player'; readonly mid: MatchId; readonly by: Uid; readonly name: string | null }
  | { readonly k: 'name'; readonly by: Uid; readonly name: string };

/** A message that a report quotes. */
type QuotedTarget = Extract<ReportTarget, { readonly k: 'lobby' | 'dm' | 'mchat' }>;

/** The kind of report that a target and a reason make: "Offensive name" reports the name. */
export function reportKind(target: ReportTarget, why: ReportWhy): ReportKind {
  return why === 'name' ? 'name' : target.k;
}

/** The kinds that a guest may file: what happened in its own match (SOCIAL.md §4.9). */
const IN_A_MATCH: readonly ReportKind[] = ['mchat', 'player'];

/**
 * What watchMissing(ctx, 'report', …) says, for a report of this kind. That gate asks for a full
 * account, as reports of the lobby, of private messages and of names need; a guest may report a
 * message or a player of its own match, so for those only "loading" and "closed" count.
 */
export function reportMissing(kind: ReportKind, missing: Missing | null): Missing | null {
  if (!missing || !IN_A_MATCH.includes(kind)) return missing;
  return missing.what === 'loading' || missing.what === 'closed' ? missing : null;
}

/** The reasons offered for a target, in the order shown. `canName`: the reporter may report a name, and the target has one. */
export function reasonsFor(target: ReportTarget, canName: boolean): ReportWhy[] {
  const named: ReportWhy[] = canName && isUsername(target.name) ? ['name'] : [];
  if (target.k === 'name') return named;
  return target.k === 'player' ? ['cheat', 'abuse', 'spam', ...named, 'other'] : ['spam', 'abuse', ...named, 'other'];
}

export const REASON_WORDS: Readonly<Record<ReportWhy, string>> = {
  spam: 'Spam',
  abuse: 'Abuse or harassment',
  cheat: 'Cheating',
  name: 'Offensive name',
  other: 'Something else',
};

export interface ReportOptions {
  /** The ring sizes that the rules were built with. */
  readonly rings?: Rings;
  /** What stands in the way right now, asked before every try: reportMissing()'s text, or null. */
  readonly gate?: () => string | null;
}

/** The stored message a report quotes: its text; null when it is gone; undefined when it can't be read. */
async function storedText(ctx: ModContext, target: QuotedTarget, rings: Rings): Promise<string | null | undefined> {
  const { client } = ctx;
  const { get, ref } = client.sdk.database;
  try {
    const found: unknown = await answered(target.k === 'mchat'
      ? get(ref(client.db, mchatMessagePath(target.mid, target.s, rings))).then((snap): unknown => snap.val())
      : messageAt(client, target.k === 'lobby' ? lobbyMessagesPath() : dmMessagesPath(ctx.uid, target.by), target.s));
    return field(found, 's') === target.s && field(found, 'by') === target.by ? textAt(found, 't') : null;
  } catch (error) {
    console.warn('[scape] the reported message could not be read:', error);
    return undefined;
  }
}

/** The username the rules compare a name report with: profiles/{uid}/n. Null when there is none; undefined when it can't be read. */
async function storedName(client: FirebaseClient, uid: Uid): Promise<string | null | undefined> {
  const { get, ref } = client.sdk.database;
  try {
    const n: unknown = (await answered(get(ref(client.db, `${profilePath(uid)}/n`)))).val();
    return typeof n === 'string' ? n : null;
  } catch {
    return undefined;
  }
}

/**
 * Files a report: the target, why, and the reporter's own note (at most NOTE_MAX_LEN, may be
 * empty). The quote is the stored message, read just before; a message that is gone by then
 * can't be reported ("Too late to report this message"). One `rep` act of rate.ts, with its waits
 * and retries. Never rejects.
 */
export async function fileReport(ctx: ModContext, target: ReportTarget, why: ReportWhy, note: string, options: ReportOptions = {}): Promise<ModResult> {
  const { rings = RINGS, gate } = options;
  if (target.by === ctx.uid) return { ok: false, text: MOD_TEXT.self };
  const written = noteOf(note, NOTE_MAX_LEN);
  if (!written.ok) return written;
  const blocked = gate?.();
  if (blocked) return { ok: false, text: blocked };
  if (!ctx.presence.isConnected()) return { ok: false, text: MOD_TEXT.offline };

  let evidence: { k: 'lobby' | 'dm'; s: number; q: string } | { k: 'mchat'; mid: MatchId; s: number; q: string } | { k: 'name'; q: string } | { k: 'player'; mid: MatchId };
  if (why === 'name' || target.k === 'name') {
    const stored = await storedName(ctx.client, target.by);
    const n = stored === undefined && isUsername(target.name) ? target.name : stored; // unreadable now: the name as shown
    if (!n) return { ok: false, text: MOD_TEXT.noName };
    evidence = { k: 'name', q: n };
  } else if (target.k === 'player') {
    evidence = { k: 'player', mid: target.mid };
  } else {
    const t = await storedText(ctx, target, rings);
    if (t === null) return { ok: false, text: MOD_TEXT.tooLate };
    const q = t ?? target.text; // unreadable now: the text as the chat had it, which the rules compare
    evidence = target.k === 'mchat' ? { k: 'mchat', mid: target.mid, s: target.s, q } : { k: target.k, s: target.s, q };
  }

  const { push, ref } = ctx.client.sdk.database;
  const id = push(ref(ctx.client.db, REPORTS_ROOT)).key;
  if (id === null) return { ok: false, text: MOD_TEXT.failed };
  await configOf(ctx.client).first(); // the limits of `rep`: until they are there, reports count as closed
  const result = await limitedAct(ctx, {
    kind: 'rep',
    gate,
    build: ({ rates, day }, ts) => reportUpdate({ by: ctx.uid, rates, day, id, tgt: target.by, why, ...(written.note === '' ? {} : { note: written.note }), ...evidence } as ReportInput, ts, rings),
  });
  if (result.ok) return { ok: true, text: MOD_TEXT.reported };
  if (result.why === 'refused' && evidence.k !== 'player' && evidence.k !== 'name' && (await storedText(ctx, target as QuotedTarget, rings)) === null) {
    return { ok: false, text: MOD_TEXT.tooLate };
  }
  return { ok: false, text: result.text };
}
