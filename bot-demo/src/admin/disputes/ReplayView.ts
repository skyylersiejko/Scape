// One disputed match in the admins' Disputes tab (DisputesTab.ts): the replay's verdict on top,
// each dispute against it, the decision (a review for a casual dispute; for a ranked no contest a
// ruling, with the rating change in the same update), the list of moves, and both hands, boards,
// rituals and the stack after any move. The verdict comes from the replay of the whole match
// (match/replay/ReplayModel.ts), never from what the disputer wrote.
//
// Both hands are shown here, and only here: admins read whole matches to judge them.
//
// Every name and every text a client sent (a dispute's detail, its user agent) is a player's
// words: text only, names inside <bdi>.

import '../../styles/admin-disputes.css';
import type { GameState, CardInstance, PlayerGameState } from '../../types';
import type { GameAction, Uid } from '../../game/actions/types';
import type { GameEvent } from '../../game/events';
import { CARD_DEFS } from '../../game/constants';
import { toActOf } from '../../match/online/moves';
import {
  buildReplayModel,
  type DisputeCheck,
  type MoveRow,
  type ReplayModel,
  type Support,
} from '../../match/replay/ReplayModel';
import {
  DISPUTE_REVIEWS,
  RULING_NOTE_MAX_LEN,
  isRankedMeta,
  type DisputeVerdict,
  type DisputeWhy,
  type MatchId,
  type MatchResult,
  type RankedMeta,
} from '../../net/contract';
import {
  DISPUTES_TEXT,
  applyRuling,
  readCase,
  reviewDispute,
  ruleMatch,
  type CaseRead,
  type DisputeRow,
} from '../../net/disputes';
import { onlineLimits } from '../../net/limits';
import { nameOf } from '../../net/mod';
import { timeText } from '../../net/rate';
import { append, el, type Child } from '../../ui/dom';
import { askFirst, showNotice } from '../../ui/friend-actions';
import { displayText, sendableText } from '../../ui/sanitize';
import type { AdminTabContext } from '../registry';

/** Every sentence of the view. */
export const REPLAY_TEXT = {
  back: 'Back to the list',
  reading: 'Reading the match and replaying it…',
  unreadable: "The match couldn't be read. Your admin role may have been taken away, or the connection is gone.",
  retry: 'Try again',
  gone: 'This match is gone: only its dispute records are left.',
  verdict: 'The replay',
  disputes: 'The disputes',
  noDisputes: 'Nobody disputed this match.',
  decide: 'Decision',
  moves: 'Moves',
  noMoves: 'No moves were played.',
  state: 'The game',
  start: 'Start',
  previous: 'Previous',
  next: 'Next',
  lastGood: 'Last good move',
  failing: 'Show what the failing move leads to',
  afterMove: (seq: number) => (seq === 0 ? 'The start state, both Ancients picked' : `After move ${seq}`),
  computedAfter: (seq: number) => `What move ${seq} leads to, as the game computes it: not the state its writer signed`,
  casualOnly: 'A casual dispute gets a review: the replay\'s verdict on it, which the player never sees. Nothing else changes.',
  rankedIntro: 'A ranked no contest waits for your ruling: the no contest stands, or one player wins. A winner changes both ratings, in the same update. Both players\' open counts go down by one, and they may be paired again.',
  rule: 'Save the ruling',
  review: 'Save the review',
  apply: 'Apply the rating change',
  note: `Note for the log (optional, at most ${RULING_NOTE_MAX_LEN} characters)`,
  sending: 'One moment…',
  notRulable: 'Nothing waits for a ruling here: no dispute, and no void a ruling can decide.',
  noOpenRecord: 'Every dispute of this match has been reviewed.',
} as const;

/** What each reason of a dispute or finding means. */
export const WHY_WORDS: Readonly<Record<DisputeWhy, string>> = {
  parse: 'an entry that does not read as a move',
  illegal: 'a move the rules do not allow',
  digest: 'a move signed with another state than the game gives',
  toAct: 'a move by the player who was not to act',
  claim: 'a claim of the result that the moves do not give',
  reveal: 'a revealed secret that does not match its commit',
  start: 'a start marker that is not the start state',
};

/** How each review reads. */
export const REVIEW_WORDS: Readonly<Record<DisputeVerdict, string>> = {
  upheld: 'Upheld: the replay supports it',
  rejected: 'Rejected: the replay does not support it',
  engine: "The game's own error: neither player is at fault",
  unclear: 'Unclear',
};

const SUPPORT_WORDS: Readonly<Record<Support, (disputer: string) => string>> = {
  disputer: (d) => `The replay supports ${d}: the opponent wrote what failed.`,
  opponent: (d) => `The replay does not support ${d}: it finds nothing wrong with the opponent's moves.`,
  unclear: () => "The replay can't tell whose account is true.",
};

/** What an action does, in words; the cards it names follow. */
const ACTION_WORDS: Readonly<Record<GameAction['t'], string>> = {
  selectAncient: 'picks an Ancient',
  reselectAncient: 'picks a new Ancient',
  advancePhase: 'goes to the next phase',
  endTurn: 'ends the turn',
  passPriority: 'passes',
  playCard: 'plays',
  declareAttackers: 'attacks with',
  declareBlockers: 'blocks',
  finishBlocks: 'is done blocking',
  chooseDamageMode: 'chooses the damage',
  useAncient: 'uses its Ancient',
  recycle: 'has the opponent recycle',
  exileCancel: 'exiles for a new Ancient',
  sacrificeLandscape: 'sacrifices',
  ritualAdd: 'adds to its ritual',
  ritualRemove: 'takes from its ritual',
  ritualDraw: 'draws for the two cards of its ritual',
  resolveRitualTarget: 'aims its ritual at',
  cancelRitualTarget: 'drops its ritual target',
  cultivate: 'cultivates',
  study: 'studies',
  evolve: 'evolves',
  nourish: 'nourishes',
  lastBreath: 'takes its last breath',
  sacAncientAndLandscapes: 'sacrifices its Ancient and two landscapes',
  discard: 'discards',
  discardThree: 'discards for a new card',
  concede: 'concedes',
  claimTimeout: 'claims the opponent ran out of time',
  claimAbandon: 'claims the opponent left',
};

type Names = (uid: string) => string;

/**
 * `text` with the players' names in place of their ids. The game's log lines and popups and the
 * replay's own words name players by id ("--- Turn 2: <uid> ---", "playCard by <uid>: …"); the
 * view names them, as GameScreen's logLine() does for the match log. Longest id first, so that an
 * id that begins another never cuts it short. Any other text, another writer's id included, stays.
 */
export function namedText(text: string, ids: readonly string[], names: Names): string {
  const found = [...new Set(ids)].filter((id) => id !== '').sort((x, y) => y.length - x.length)
    .map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return found.length === 0 ? text : text.replace(new RegExp(found.join('|'), 'g'), (id) => names(id));
}

/** A card's name; the id stays beside it, to follow it through the moves. */
function cardName(state: GameState | null, id: string): string {
  if (state) {
    for (const p of [state.p1State, state.p2State]) {
      const zones: Array<readonly CardInstance[]> = [p.hand, p.battlefield, p.ritualZone, p.yard, p.exile, p.limbo, p.deck, p.ancient ? [p.ancient] : []];
      for (const zone of zones) {
        const card = zone.find((c) => c.id === id);
        if (card) return `${CARD_DEFS[card.defId]?.name ?? card.defId} (${id})`;
      }
    }
  }
  return id;
}

/** A move in words, with the names of its cards in the state before it. */
export function actionText(action: GameAction | null, before: GameState | null, names: Names): string {
  if (!action) return 'an entry that does not read as a move';
  const a = action as Record<string, unknown>;
  const ids: string[] = [];
  for (const key of ['cardId', 'yardBeingId', 'beingId', 'landscapeId', 'yardLandscapeId', 'yardSpellId']) if (typeof a[key] === 'string') ids.push(a[key] as string);
  for (const key of ['cardIds', 'sacrificeIds', 'landscapeIds']) if (Array.isArray(a[key])) ids.push(...(a[key] as string[]));
  const parts: string[] = [ACTION_WORDS[action.t] ?? action.t];
  if (action.t === 'selectAncient' || action.t === 'reselectAncient') parts.push(CARD_DEFS[action.defId]?.name ?? action.defId);
  if (action.t === 'declareBlockers') parts.push(action.pairs.map(([blocker, attacker]) => `${cardName(before, attacker)} with ${cardName(before, blocker)}`).join(', ') || 'nothing');
  if (action.t === 'declareAttackers' && !action.on) parts[0] = 'stops attacking with';
  if (action.t === 'chooseDamageMode') parts.push(action.mode);
  if (action.t === 'evolve') parts.push(`for ${action.wp} WP`);
  if (ids.length > 0) parts.push(ids.map((id) => cardName(before, id)).join(', '));
  const target = typeof a.target === 'string' ? a.target : null;
  if (target) parts.push(`at ${target === 'opponent' ? 'the opponent' : before && (target === before.player1 || target === before.player2) ? names(target) : cardName(before, target)}`);
  return parts.join(' ');
}

/** "+1.2 s", "+3 min", for the time between two moves. */
export function gapText(ms: number | null): string {
  if (ms === null) return '';
  if (Math.abs(ms) < 60_000) return `${ms < 0 ? '−' : '+'}${(Math.abs(ms) / 1000).toFixed(1)} s`;
  return `${ms < 0 ? '−' : '+'}${Math.round(Math.abs(ms) / 60_000)} min`;
}

/** How long something has waited: "5 min", "3 h 20 min", "4 days". */
export function waitText(ms: number): string {
  const min = Math.max(0, Math.floor(ms / 60_000));
  if (min < 1) return 'under a minute';
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 48) return min % 60 === 0 ? `${h} h` : `${h} h ${min % 60} min`;
  return `${Math.floor(h / 24)} days`;
}

/** The verdict in plain words: a headline, and the replay's own words when there are any. */
export function verdictText(model: ReplayModel, names: Names): { readonly headline: string; readonly detail: string | null } {
  const v = model.verdict;
  const named = (text: string) => namedText(text, model.meta ? [model.meta.a, model.meta.b] : [], names);
  if (v.kind === 'refused') return { headline: named(v.reason), detail: null };
  if (v.kind === 'incomplete') return { headline: `The replay can't decide. ${named(v.reason)}`, detail: null };
  if (v.kind === 'clean') {
    const end = v.claim === 'checked' ? ', the claim of the result included' : '';
    return { headline: `Every check passes, through move ${v.seq}${end}: the replay finds nothing wrong.`, detail: null };
  }
  const f = v.fault;
  const who = f.by === null ? 'It names nobody of this match as its writer.' : `${names(f.by)} wrote it.`;
  const headline = {
    entry: `The replay fails at move ${f.seq}: ${WHY_WORDS[f.why]}. ${who}`,
    head: `The replay fails after move ${f.seq}: the match's head names the wrong player to act. ${who}`,
    claim: `The claim of the result is wrong: ${WHY_WORDS.claim}. ${f.by === null ? 'It names nobody of this match.' : `${names(f.by)} made it.`}`,
    reveal: `The handshake fails: ${f.by === null ? 'a' : `${names(f.by)}'s`} revealed secret does not match its commit.`,
    start: `The start marker is not the start state. ${who}`,
  }[f.what];
  return { headline, detail: named(f.detail) };
}

/** The review a dispute gets by default: what the replay says about it. */
export function suggestedReview(model: ReplayModel, record: Pick<DisputeRow, 'uid' | 'seq' | 'x'>): DisputeVerdict {
  const supports = model.supports(record.uid);
  if (supports === 'disputer') return 'upheld';
  if (supports === 'opponent') {
    // The disputer's game computed another state than the replay at a move that passes: the game's error.
    const ours = model.digestAt(record.seq);
    return record.x?.hx && ours && record.x.hx !== ours ? 'engine' : 'rejected';
  }
  return 'unclear';
}

/** The rating change if `w` wins, in words. */
export function stakesText(meta: RankedMeta, w: Uid, names: Names): string {
  if (meta.pl) return 'A placement game: neither rating moves.';
  const loser = w === meta.a ? meta.b : meta.a;
  const gain = w === meta.a ? meta.sa : meta.sb;
  return `${names(w)} +${gain}, ${names(loser)} −${gain}.`;
}

// ── The game at one move ──────────────────────────────────────────────────────

function cardsNode(label: string, cards: readonly CardInstance[], p: PlayerGameState | null, id: string): HTMLElement {
  const flags = (c: CardInstance): string => [
    c.exhausted && 'exhausted',
    c.counters > 0 && `${c.counters} counter${c.counters === 1 ? '' : 's'}`,
    p?.attackers.includes(c.id) && 'attacking',
    p && p.blockers[c.id] !== undefined && `blocking ${p.blockers[c.id]}`,
  ].filter(Boolean).join(', ');
  return el('div', { class: 'dz-zone', attrs: { 'data-zone': id } },
    el('h5', null, `${label} (${cards.length})`),
    cards.length === 0 ? el('p', { class: 'mod-dim' }, 'empty') : el('ul', { class: 'dz-cards' }, cards.map((c) => {
      const extra = flags(c);
      return el('li', { attrs: { 'data-card': c.id } },
        CARD_DEFS[c.defId]?.name ?? c.defId, ' ', el('span', { class: 'dz-id' }, c.id),
        extra && el('span', { class: 'dz-flags' }, ` ${extra}`));
    })));
}

function playerNode(state: GameState, uid: Uid, seat: 'a' | 'b', names: Names): HTMLElement {
  const p = state.player1 === uid ? state.p1State : state.p2State;
  return el('section', { class: 'dz-player', attrs: { id: `dz-state-${seat}`, 'aria-label': names(uid) } },
    el('h4', null, el('bdi', null, names(uid)), ` — ${p.willPower} WP`),
    cardsNode('Hand', p.hand, p, 'hand'),
    cardsNode('Battlefield', p.battlefield, p, 'battlefield'),
    cardsNode('Ritual zone', p.ritualZone, p, 'ritual'),
    cardsNode('Ancient', p.ancient ? [p.ancient] : [], p, 'ancient'),
    cardsNode('Yard', p.yard, p, 'yard'),
    p.limbo.length > 0 && cardsNode('Limbo', p.limbo, p, 'limbo'),
    p.exile.length > 0 && cardsNode('Exile', p.exile, p, 'exile'),
    el('p', { class: 'mod-dim' }, `Deck: ${p.deck.length} cards`));
}

function eventLines(events: readonly GameEvent[], ids: readonly Uid[], names: Names): string[] {
  const lines: string[] = [];
  for (const e of events) {
    if (e.k === 'log') lines.push(...e.lines.map((line) => namedText(line, ids, names)));
    if (e.k === 'popup') lines.push(namedText(e.message, ids, names));
    if (e.k === 'timeout') lines.push(`${names(e.uid)} ran out of time (${e.kind}).`);
    if (e.k === 'gameOver') lines.push(e.winner === null ? `The game ends without a winner (${e.why}).` : `The game ends: ${names(e.winner)} wins (${e.why}).`);
  }
  return lines;
}

/** Both players, the stack, and what is happening, in one state. */
export function stateView(state: GameState, a: Uid, b: Uid, names: Names, events: readonly GameEvent[] = []): HTMLElement {
  const toAct = toActOf(state);
  const phase = `${state.phase}${state.combatStep !== 'none' ? ` (${state.combatStep})` : ''}`;
  const lines = eventLines(events, [a, b], names);
  return el('div', { class: 'dz-game' },
    el('p', { class: 'dz-facts', attrs: { id: 'dz-facts' } },
      `Turn ${state.turnNumber}, `, el('bdi', null, names(state.currentTurn)), `'s, phase ${phase}. To act: `,
      toAct === '' ? 'nobody' : el('bdi', null, names(toAct)),
      state.deadline ? ` (waiting: ${state.deadline.kind})` : '',
      state.winner ? ['. Winner: ', el('bdi', null, names(state.winner)), ` (${state.endReason ?? 'game'})`] : '',
      '.'),
    el('div', { class: 'dz-players' }, playerNode(state, a, 'a', names), playerNode(state, b, 'b', names)),
    el('section', { class: 'dz-stack', attrs: { id: 'dz-stack', 'aria-label': 'The stack' } },
      el('h4', null, `The stack (${state.stack.length})`),
      state.stack.length === 0 ? el('p', { class: 'mod-dim' }, 'empty') : el('ol', { class: 'dz-cards' }, state.stack.map((s) =>
        el('li', null, CARD_DEFS[s.cardDefId]?.name ?? s.cardDefId, ' ', el('span', { class: 'dz-id' }, s.cardInstanceId), ' by ', el('bdi', null, names(s.playerId)),
          s.target ? ` at ${s.target === 'opponent' ? 'the opponent' : s.target === a || s.target === b ? names(s.target) : cardName(state, s.target)}` : '')))),
    el('section', { class: 'dz-events', attrs: { id: 'dz-events', 'aria-label': 'What the move did' } },
      el('h4', null, 'What the move did'),
      lines.length === 0 ? el('p', { class: 'mod-dim' }, 'Nothing to show.') : el('ul', null, lines.map((line) => el('li', null, line)))));
}

// ── The view ──────────────────────────────────────────────────────────────────

export interface ReplayViewOptions {
  readonly ctx: AdminTabContext;
  readonly mid: MatchId;
  /** The disputers the list knows of: their records are read even when the match is gone. */
  readonly disputers?: readonly Uid[];
  readonly back: () => void;
}

/** One match, read and replayed when it opens and after every decision. */
export class ReplayView {
  readonly root = el('section', { class: 'dz-case', attrs: { id: 'dz-case', 'aria-labelledby': 'dz-case-title' } });
  private disposed = false;
  /** Bumped by every read: answers for an older one are dropped. */
  private reads = 0;
  private model: ReplayModel | null = null;
  private read: CaseRead | null = null;
  private names: Names = (uid) => uid;
  private shown = 0;
  private showComputed = false;

  constructor(private readonly opts: ReplayViewOptions) {
    void this.load();
  }

  dispose(): void {
    this.disposed = true;
    this.reads += 1;
    document.getElementById('dz-confirm')?.closest('.friends-dialog-layer')?.remove();
  }

  private head(status: string): HTMLElement[] {
    return [
      el('button', { class: 'dz-back', attrs: { id: 'btn-dz-back', type: 'button' }, on: { click: () => this.opts.back() } }, REPLAY_TEXT.back),
      el('div', { class: 'mod-tab-head' }, el('h2', { attrs: { id: 'dz-case-title' } }, 'Match ', el('span', { class: 'dz-mid' }, this.opts.mid))),
      el('p', { class: 'mod-tab-status', attrs: { id: 'dz-case-status', role: 'status' } }, status),
    ];
  }

  /** Reads the match and replays it; keeps the move on screen when it reads again after a decision. */
  async load(said = ''): Promise<void> {
    const mine = ++this.reads;
    const current = () => !this.disposed && this.reads === mine;
    if (!this.model) this.root.replaceChildren(...this.head(REPLAY_TEXT.reading));
    let read: CaseRead;
    let model: ReplayModel;
    try {
      read = await readCase(this.opts.ctx, this.opts.mid, this.opts.disputers ?? []);
      model = await buildReplayModel({ mid: this.opts.mid, match: read.match, limits: onlineLimits() });
      const uids = read.meta ? [read.meta.a, read.meta.b] : read.records.map((r) => r.uid);
      const found = new Map(await Promise.all(uids.map(async (uid) => [uid, await nameOf(this.opts.ctx.client, uid)] as const)));
      this.names = (uid) => (found.get(uid) ? displayText(found.get(uid)!) : uid);
    } catch (error) {
      if (!current()) return;
      console.warn('[scape] a disputed match could not be read:', error);
      this.root.replaceChildren(...this.head(REPLAY_TEXT.unreadable),
        el('button', { attrs: { id: 'btn-dz-case-retry', type: 'button' }, on: { click: () => void this.load() } }, REPLAY_TEXT.retry));
      return;
    }
    if (!current()) return;
    // The first time, the last good move: for a failing match, the game just before what failed.
    this.shown = this.model === null ? Math.max(0, model.lastGood) : Math.min(this.shown, Math.max(0, model.lastGood));
    this.read = read;
    this.model = model;
    this.draw(said);
  }

  private draw(said: string): void {
    const read = this.read!;
    this.root.replaceChildren(
      ...this.head(read.match === null ? REPLAY_TEXT.gone : ''),
      this.matchLine(),
      this.verdictPart(),
      this.disputesPart(),
      this.decidePart(said),
      this.movesPart(),
      this.statePart(),
    );
  }

  private matchLine(): HTMLElement {
    const { meta } = this.read!;
    if (!meta) return el('p', { class: 'mod-dim' }, '');
    const now = this.opts.ctx.serverNow();
    return el('p', { class: 'dz-line', attrs: { id: 'dz-match-line' } },
      meta.mode === 'ranked' ? 'Ranked' : 'Casual', ', ', el('bdi', null, this.names(meta.a)), ' (a) against ', el('bdi', null, this.names(meta.b)),
      ` (b), started ${timeText(meta.at, now)}, protocol version ${String(meta.v)}.`);
  }

  private verdictPart(): HTMLElement {
    const model = this.model!;
    const { headline, detail } = verdictText(model, this.names);
    return el('section', { class: ['dz-verdict', `is-${model.verdict.kind}`], attrs: { id: 'dz-verdict', 'data-verdict': model.verdict.kind, 'aria-labelledby': 'dz-verdict-title' } },
      el('h3', { attrs: { id: 'dz-verdict-title' } }, REPLAY_TEXT.verdict),
      el('p', { class: 'dz-headline', attrs: { id: 'dz-verdict-text' } }, headline),
      detail && el('p', { class: 'mod-dim dz-detail' }, `The replay's own words: ${detail}`));
  }

  private disputesPart(): HTMLElement {
    const model = this.model!;
    const read = this.read!;
    const now = this.opts.ctx.serverNow();
    const checks = new Map<Uid, DisputeCheck>(model.disputes.map((d) => [d.uid, d]));
    const uids = [...new Set([...read.records.map((r) => r.uid), ...checks.keys()])];
    return el('section', { class: 'dz-part', attrs: { id: 'dz-claims', 'aria-labelledby': 'dz-claims-title' } },
      el('h3', { attrs: { id: 'dz-claims-title' } }, REPLAY_TEXT.disputes),
      uids.length === 0 ? el('p', { class: 'mod-dim' }, REPLAY_TEXT.noDisputes) : el('ul', { class: 'mod-list' }, uids.map((uid) => {
        const record = read.records.find((r) => r.uid === uid) ?? null;
        const check = checks.get(uid) ?? null;
        const seq = record?.seq ?? check?.seq ?? null;
        const why = (record?.why ?? check?.why ?? null) as DisputeWhy | null;
        const at = record?.at ?? check?.at ?? null;
        const supports = model.supports(uid);
        const fault = model.verdict.kind === 'fault' ? model.verdict.fault : null;
        const agrees = fault !== null && fault.seq === seq && fault.why === why;
        return el('li', { class: ['mod-row', record?.rv ? 'is-closed' : 'is-open'], attrs: { 'data-uid': uid, 'data-supports': supports } },
          el('p', { class: 'mod-row-head' }, el('bdi', { class: 'mod-name' }, this.names(uid)), ' disputed ',
            seq === null ? 'the match' : `move ${seq}`, why ? `: ${WHY_WORDS[why] ?? why}` : '',
            at === null ? '' : [', ', el('time', { class: 'mod-time' }, timeText(at, now)), ` (waiting ${waitText(now - at)})`]),
          el('p', { class: 'dz-support' }, SUPPORT_WORDS[supports](this.names(uid)),
            fault && seq !== null ? (agrees ? ' It finds the same move and reason.' : ` It finds move ${fault.seq} instead (${fault.why}).`) : ''),
          record?.x ? this.diagnostics(record) : el('p', { class: 'mod-dim' }, 'Its game sent no diagnostics.'),
          record?.rv && el('p', { class: 'mod-closed' }, `Reviewed: ${REVIEW_WORDS[record.rv.r]}, ${timeText(record.rv.at, now)}`, record.rv.note ? ` — ${displayText(record.rv.note)}` : ''));
      })));
  }

  private diagnostics(record: DisputeRow): HTMLElement {
    const model = this.model!;
    const x = record.x!;
    const compare = (label: string, theirs: string | undefined, ours: string | null) => theirs === undefined ? null
      : el('li', null, `${label}: ${theirs}`, ours === null ? '' : theirs === ours ? ' (the replay: the same)' : ` (the replay: ${ours})`);
    const after = model.digestAt(record.seq) ?? (model.computed?.seq === record.seq ? model.computed.digest : null);
    return el('details', { class: 'dz-diag' },
      el('summary', null, 'What its game saw'),
      el('ul', null,
        el('li', null, `Protocol version ${x.v}`),
        compare(`Its digest after move ${record.seq - 1}`, x.hp, model.digestAt(record.seq - 1)),
        compare(`Its digest after move ${record.seq}`, x.hx, after),
        x.d !== undefined && el('li', null, 'What it found: ', el('q', { attrs: { dir: 'auto' } }, displayText(x.d))),
        x.ua !== undefined && el('li', null, 'Browser: ', displayText(x.ua)),
        x.cv !== undefined && el('li', null, 'Build: ', displayText(x.cv))));
  }

  // ── Deciding ──

  private decidePart(said: string): HTMLElement {
    const read = this.read!;
    const result: MatchResult = (read.match as { result?: MatchResult } | null)?.result ?? {};
    const out = el('p', { class: 'mod-row-status', attrs: { id: 'dz-decide-result', role: 'status' } }, said);
    const part = el('section', { class: 'dz-part dz-decide', attrs: { id: 'dz-decide', 'aria-labelledby': 'dz-decide-title' } },
      el('h3', { attrs: { id: 'dz-decide-title' } }, REPLAY_TEXT.decide));
    const meta = read.meta;
    append(part, meta && isRankedMeta(meta) ? this.rankedDecision(meta, result, out) : this.casualDecision(out));
    part.append(out);
    return part;
  }

  /** Runs `act` with the part's controls off, then reads the match again and shows its answer. */
  private async act(out: HTMLElement, run: () => Promise<{ ok: boolean; text: string }>): Promise<void> {
    const part = out.closest('section') ?? this.root;
    const controls = [...part.querySelectorAll<HTMLInputElement | HTMLButtonElement>('input, button')];
    for (const c of controls) c.disabled = true;
    out.textContent = REPLAY_TEXT.sending;
    const answer = await run();
    if (this.disposed) return;
    if (answer.ok) showNotice(answer.text);
    for (const c of controls) c.disabled = false;
    out.textContent = answer.text;
    if (answer.ok) await this.load(answer.text);
  }

  private reviewChoices(record: DisputeRow, name: string): HTMLElement {
    const suggested = suggestedReview(this.model!, record);
    return el('fieldset', { class: 'mod-choices', attrs: { 'data-uid': record.uid } },
      el('legend', null, 'The dispute of ', el('bdi', null, this.names(record.uid))),
      DISPUTE_REVIEWS.map((r) => el('label', { class: 'mod-choice' },
        el('input', { attrs: { type: 'radio', name, value: r, checked: r === suggested } }),
        el('span', null, REVIEW_WORDS[r], r === suggested ? ' (what the replay says)' : ''))));
  }

  private casualDecision(out: HTMLElement): Child[] {
    const open = this.read!.records.filter((r) => !r.rv);
    if (open.length === 0) return [el('p', { class: 'mod-dim' }, this.read!.records.length === 0 ? REPLAY_TEXT.noDisputes : REPLAY_TEXT.noOpenRecord)];
    return [
      el('p', { class: 'mod-intro' }, REPLAY_TEXT.casualOnly),
      ...open.map((record) => {
        const name = `dz-review-${record.uid}`;
        const note = el('input', { class: 'mod-input', attrs: { id: `dz-note-${record.uid}`, type: 'text', maxlength: RULING_NOTE_MAX_LEN, autocomplete: 'off' } });
        const form = el('div', { class: 'mod-form dz-form' },
          this.reviewChoices(record, name),
          el('div', { class: 'mod-field' }, el('label', { class: 'mod-label', attrs: { for: `dz-note-${record.uid}` } }, REPLAY_TEXT.note), note),
          el('button', {
            class: 'btn-green',
            attrs: { id: `btn-dz-review-${record.uid}`, type: 'button' },
            on: { click: () => {
              const r = (form.querySelector<HTMLInputElement>(`input[name="${name}"]:checked`)?.value ?? 'unclear') as DisputeVerdict;
              void this.act(out, () => reviewDispute(this.opts.ctx, record, r, sendableText(note.value)));
            } },
          }, REPLAY_TEXT.review));
        return form;
      }),
    ];
  }

  private rankedDecision(meta: RankedMeta, result: MatchResult, out: HTMLElement): Child[] {
    const read = this.read!;
    const model = this.model!;
    const now = this.opts.ctx.serverNow();
    const counts = el('ul', { class: 'dz-counts', attrs: { id: 'dz-counts' } }, [meta.a, meta.b].map((uid) => {
      const dz = read.dz[uid];
      const pz = read.pz[uid];
      return el('li', { attrs: { 'data-uid': uid } }, el('bdi', null, this.names(uid)), ': ',
        dz && dz.n > 0 ? `${dz.n} ranked ${dz.n === 1 ? 'game waits' : 'games wait'} for a ruling` : 'no ranked game waits for a ruling',
        pz ? (pz === this.opts.mid ? '; kept apart from the opponent until this ruling' : `; kept apart from the opponent until the ruling of ${pz}`) : '');
    }));
    if (result.ruling) {
      const r = result.ruling;
      const applied = result.applied;
      const ruled = r.w === '' ? 'the no contest stands' : `${this.names(r.w)} wins`;
      return [
        el('p', { class: 'mod-closed', attrs: { id: 'dz-ruled' } }, `Ruled ${timeText(r.at, now)}: ${ruled}.`, r.note ? ` Note: ${displayText(r.note)}` : ''),
        r.w !== '' && (applied
          ? el('p', { attrs: { id: 'dz-applied' } }, `The ratings changed: ${this.names(meta.a)} ${applied.da >= 0 ? '+' : '−'}${Math.abs(applied.da)}, ${this.names(meta.b)} ${applied.db >= 0 ? '+' : '−'}${Math.abs(applied.db)}.`)
          : el('div', { class: 'mod-form' },
            el('p', { class: 'dz-warn', attrs: { id: 'dz-applied' } }, "The ratings have not changed yet. No player's game will change them now."),
            el('button', {
              class: 'btn-green',
              attrs: { id: 'btn-dz-apply', type: 'button' },
              on: { click: () => void this.act(out, () => applyRuling(this.opts.ctx, this.opts.mid)) },
            }, REPLAY_TEXT.apply))),
        counts,
      ];
    }
    const disputed = result.dispute && Object.keys(result.dispute).length > 0;
    const voided = result.void && (result.void.why === 'maxseq' || result.void.why === 'stale') && model.head !== null;
    if (!disputed && !voided) return [el('p', { class: 'mod-dim' }, REPLAY_TEXT.notRulable), counts];
    // The admin's own match (CONTRACT §4.13): the rules give it no ruling once it disputed the
    // match itself, and never a winner. Another admin rules on it as on any match.
    const me = this.opts.ctx.uid;
    const own = meta.a === me || meta.b === me;
    if (own && result.dispute?.[me] !== undefined) return [el('p', { class: 'dz-warn', attrs: { id: 'dz-own' } }, DISPUTES_TEXT.ownDisputed), counts];
    const fault = model.verdict.kind === 'fault' ? model.verdict.fault : null;
    const suggestion = fault?.by
      ? `The replay names ${this.names(fault.by)} as the writer of what failed: ruling ${this.names(fault.by === meta.a ? meta.b : meta.a)} the winner fits it.`
      : model.verdict.kind === 'clean' ? 'The replay finds nothing wrong: the no contest standing, or the claim\'s winner winning, fits it.' : 'The replay can\'t decide this match: judge from what it shows.';
    const choice = (w: Uid | '', label: Child, extra: string) => el('label', { class: 'mod-choice' },
      el('input', { attrs: { type: 'radio', name: 'dz-winner', value: w, checked: w === '' } }),
      el('span', null, label, el('span', { class: 'mod-dim' }, ` ${extra}`)));
    const open = read.records.filter((r) => !r.rv);
    const note = el('input', { class: 'mod-input', attrs: { id: 'dz-note', type: 'text', maxlength: RULING_NOTE_MAX_LEN, autocomplete: 'off' } });
    const form = el('div', { class: 'mod-form dz-form' },
      el('p', { class: 'mod-intro' }, REPLAY_TEXT.rankedIntro),
      el('p', { class: 'dz-suggest', attrs: { id: 'dz-suggest' } }, suggestion),
      own && el('p', { class: 'dz-warn', attrs: { id: 'dz-own' } }, DISPUTES_TEXT.own),
      el('fieldset', { class: 'mod-choices' },
        el('legend', null, 'The ruling'),
        choice('', 'The no contest stands', 'Nobody\'s rating moves.'),
        !own && choice(meta.a, [el('bdi', null, this.names(meta.a)), ' wins'], stakesText(meta, meta.a, this.names)),
        !own && choice(meta.b, [el('bdi', null, this.names(meta.b)), ' wins'], stakesText(meta, meta.b, this.names))),
      open.map((record) => this.reviewChoices(record, `dz-review-${record.uid}`)),
      el('div', { class: 'mod-field' }, el('label', { class: 'mod-label', attrs: { for: 'dz-note' } }, REPLAY_TEXT.note), note),
      el('button', {
        class: 'btn-green',
        attrs: { id: 'btn-dz-rule', type: 'button' },
        on: { click: () => void this.rule(form, meta, note, out) },
      }, REPLAY_TEXT.rule));
    return [form, counts];
  }

  private async rule(form: HTMLElement, meta: RankedMeta, note: HTMLInputElement, out: HTMLElement): Promise<void> {
    const w = (form.querySelector<HTMLInputElement>('input[name="dz-winner"]:checked')?.value ?? '') as Uid | '';
    const reviews: Record<Uid, DisputeVerdict> = {};
    for (const record of this.read!.records.filter((r) => !r.rv)) {
      const r = form.querySelector<HTMLInputElement>(`input[name="dz-review-${record.uid}"]:checked`)?.value;
      if (r) reviews[record.uid] = r as DisputeVerdict;
    }
    const what = w === '' ? 'The no contest stands. Nobody\'s rating moves.' : `${this.names(w)} wins. ${stakesText(meta, w, this.names)}`;
    const sure = await askFirst({ id: 'dz-confirm', title: 'Save this ruling?', text: `${what} A ruling can't be changed afterwards.`, confirm: 'Save the ruling' });
    if (!sure || this.disposed) return;
    const names: Record<Uid, string> = { [meta.a]: this.names(meta.a), [meta.b]: this.names(meta.b) };
    await this.act(out, () => ruleMatch(this.opts.ctx, { mid: this.opts.mid, w, note: sendableText(note.value), reviews, names }));
  }

  // ── The moves and the game ──

  private movesPart(): HTMLElement {
    const model = this.model!;
    const now = this.opts.ctx.serverNow();
    if (model.moves.length === 0) {
      return el('section', { class: 'dz-part', attrs: { id: 'dz-moves', 'aria-labelledby': 'dz-moves-title' } },
        el('h3', { attrs: { id: 'dz-moves-title' } }, REPLAY_TEXT.moves), el('p', { class: 'mod-dim' }, REPLAY_TEXT.noMoves));
    }
    const mark = (row: MoveRow) => (row.status === 'ok' ? 'passes' : row.status === 'fail' ? 'FAILS' : 'not replayed');
    return el('section', { class: 'dz-part', attrs: { id: 'dz-moves', 'aria-labelledby': 'dz-moves-title' } },
      el('h3', { attrs: { id: 'dz-moves-title' } }, `${REPLAY_TEXT.moves} (${model.moves.length})`),
      el('div', { class: 'dz-scroll' }, el('table', { class: 'dz-table', attrs: { id: 'dz-move-table' } },
        el('thead', null, el('tr', null, ['#', 'By', 'Move', 'When', 'Gap', 'Signed digest', 'The replay', ''].map((h) => el('th', { attrs: { scope: 'col' } }, h)))),
        el('tbody', null, model.moves.map((row) => el('tr', { class: [`is-${row.status}`, row.seq === this.shown && 'is-shown'], attrs: { 'data-seq': row.seq } },
          el('td', { class: 'dz-num' }, row.seq),
          el('td', null, row.by === null ? '?' : el('bdi', null, this.names(row.by))),
          el('td', null, actionText(row.action, model.stateAt(row.seq - 1), this.names)),
          el('td', { class: 'dz-when' }, row.at === null ? '?' : timeText(row.at, now)),
          el('td', { class: 'dz-num' }, gapText(row.dt)),
          el('td', { class: 'dz-digest' }, row.h ?? '?'),
          el('td', { class: ['dz-check', `is-${row.status}`] }, mark(row), row.status === 'fail' && row.ours ? ` (the game: ${row.ours})` : ''),
          el('td', null, row.status === 'ok' || row.status === 'fail'
            ? el('button', { attrs: { type: 'button', 'data-seq': row.seq, 'aria-label': `Show the game after move ${row.seq}` }, on: { click: () => this.show(row.status === 'fail' ? row.seq - 1 : row.seq, row.status === 'fail') } }, 'Show')
            : null)))))));
  }

  private show(seq: number, computed = false): void {
    this.shown = Math.max(0, Math.min(seq, this.model!.lastGood));
    this.showComputed = computed && this.model!.computed !== null;
    this.root.querySelector('#dz-state')?.replaceWith(this.statePart());
    for (const tr of this.root.querySelectorAll<HTMLElement>('#dz-move-table tbody tr')) tr.classList.toggle('is-shown', Number(tr.dataset.seq) === this.shown);
    this.root.querySelector<HTMLElement>('#dz-state')?.scrollIntoView?.({ block: 'nearest' });
  }

  private statePart(): HTMLElement {
    const model = this.model!;
    const meta = this.read!.meta;
    const part = el('section', { class: 'dz-part dz-state', attrs: { id: 'dz-state', 'aria-labelledby': 'dz-state-title' } });
    if (model.lastGood < 0 || !meta) {
      part.append(el('h3', { attrs: { id: 'dz-state-title' } }, REPLAY_TEXT.state), el('p', { class: 'mod-dim' }, 'There is no game to show: the replay has no start state.'));
      return part;
    }
    const computed = this.showComputed && model.computed ? model.computed : null;
    const seq = computed ? computed.seq : this.shown;
    const state = computed ? computed.state : model.stateAt(seq)!;
    const events = computed ? [] : model.moves.find((m) => m.seq === seq)?.events ?? [];
    const step = (label: string, id: string, to: number, disabled: boolean) => el('button', {
      attrs: { id, type: 'button', disabled },
      on: { click: () => this.show(to) },
    }, label);
    const input = el('input', {
      class: 'mod-input dz-seq',
      attrs: { id: 'dz-seq', type: 'number', min: 0, max: model.lastGood, value: this.shown, 'aria-label': 'Move' },
      on: { change: () => { const n = Number(input.value); if (Number.isInteger(n)) this.show(n); } },
    });
    part.append(
      el('h3', { attrs: { id: 'dz-state-title' } }, computed ? REPLAY_TEXT.computedAfter(seq) : `${REPLAY_TEXT.state}: ${REPLAY_TEXT.afterMove(seq)}`),
      el('div', { class: 'dz-stepper' },
        step(REPLAY_TEXT.start, 'btn-dz-first', 0, !computed && this.shown === 0),
        step(REPLAY_TEXT.previous, 'btn-dz-prev', Math.max(0, this.shown - 1), !computed && this.shown === 0),
        input,
        step(REPLAY_TEXT.next, 'btn-dz-next', Math.min(model.lastGood, this.shown + 1), !computed && this.shown >= model.lastGood),
        step(REPLAY_TEXT.lastGood, 'btn-dz-last', model.lastGood, !computed && this.shown === model.lastGood),
        model.computed && el('button', {
          attrs: { id: 'btn-dz-failing', type: 'button', 'aria-pressed': String(computed !== null) },
          on: { click: () => this.show(model.computed!.seq - 1, computed === null) },
        }, REPLAY_TEXT.failing)),
      stateView(state, meta.a, meta.b, this.names, events));
    return part;
  }
}
