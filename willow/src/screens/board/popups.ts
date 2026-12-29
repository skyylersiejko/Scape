// The windows over the board that are drawn from the state, as markup: the stack, a yard, the new turn,
// the result, what a ritual or the damage asks for, the rituals and rules, the settings, the phase stop
// and the pause. What a press on their buttons does stands in the screen, under the buttons' ids
// (GameScreen.ts). The dialogs that put a move together are dialogs.ts.
import type { ActionType, Target } from '../../game/actions/types';
import { ANCIENTS, CARD_DEFS } from '../../game/constants';
import { getOpponentState, getPartialRitualMatches, getPlayerState, foreseenPlays, strayed, unblockedAttackers } from '../../game/engine';
import { finalBlowPlan } from '../../game/finalBlow';
import type { YardUse } from '../../game/legal';
import { finalBlowStriker, owedChoice } from '../../game/pending';
import { damageOf, inPlay, isBeing, powerOf } from '../../game/rules';
import { esc } from '../../ui/escape';
import { logLineHtml } from '../../ui/logText';
import { ritualAttrs, ritualOfMessage } from '../../ui/ritualTips';
import { icon } from '../../ui/icons';
import { VOLUMES, type FxSettings } from '../../fx/settings';
import { wonHow } from '../../ui/won';
import type { CardInstance, GamePhase, GameState, StackPlay } from '../../types';
import { cardHtml, kindIcon, type CardLook } from './cards';
import { windowTimePlace } from './clocks';
import { PHASES, aimedAt, asTarget, capital, inWords, finalBlowLine, logHtml, ownedCard, phaseOf, stackLineShort, targetOf, type Seat } from './words';
import type { Table } from './view';
import '../../styles/dialogs.css';

interface Parts {
  readonly id: string;
  /** Over the title: a sign or a picture. */
  readonly top?: string;
  readonly title: string;
  readonly tone: 'green' | 'red' | 'gold' | 'cyan' | 'dim';
  /** Scrolls when the screen is low; the buttons under it stay in sight. */
  readonly body: string;
  /** Between the two, always in sight: a line that the screen writes into. */
  readonly hint?: string;
  readonly foot?: string;
  /** More classes of the window: its width, its frame. */
  readonly look?: string;
  /** The player opened it. Any other window comes by itself, and its words are read out (`data-aloud`, GameScreen: readAloud). */
  readonly asked?: boolean;
  /** It stands at the top of the board and leaves it free (dialogs.css): the game goes on under it. */
  readonly aside?: boolean;
}

const popup = ({ id, top = '', title, tone, body, hint = '', foot, look = '', asked = false, aside = false }: Parts): string => `
  <div class="overlay${aside ? ' is-aside' : ''}" id="${id}"${asked ? '' : ' data-aloud'}>
    <div class="dialog ${look}" role="dialog"${aside ? '' : ' aria-modal="true"'} aria-labelledby="${id}-title" tabindex="-1">
      ${top}
      <div class="dialog-title is-${tone}" id="${id}-title">${title}</div>
      <div class="dialog-body">${body}</div>
      ${hint}
      ${foot ? `<div class="dialog-foot">${foot}</div>` : ''}
    </div>
  </div>`;

const text = (words: string): string => `<p class="dialog-text">${words}</p>`;
/** Under a button's name: what it does. */
const small = (words: string): string => `<span class="dialog-small">${words}</span>`;
const button = (id: string, look: string, label: string): string => `<button id="${id}" class="${look}">${label}</button>`;

// ── What goes on ─────────────────────────────────────────────────────────────

/** "YOUR TURN", for a moment. Only a local game can stop at a phase. */
export const turnPopup = (mine: boolean, seat: Seat): string => `
  <div class="turn-popup-overlay" id="turn-popup-overlay" data-aloud>
    <div class="turn-popup">
      <div class="turn-popup-title ${mine ? 'yours' : 'theirs'}">${mine ? `${icon('attack')} YOUR TURN` : `${icon(seat.online ? 'player' : 'willow')} ${esc(seat.opponent)}'s turn`}</div>
      <div class="turn-popup-hint">SPACE or click Okay to continue</div>
      <div class="turn-popup-buttons">
        ${button('btn-turn-popup-okay', 'btn-green', 'Okay')}
        ${mine && !seat.online ? button('btn-turn-popup-yield', 'btn-gold', `${icon('stop')} Stop at Play 1`) : ''}
      </div>
    </div>
  </div>`;

/** The way back of a spell that waits for the other player's pass, in the place of Pass Priority: a phone has that at its foot. */
export const keepButton = (look = ''): string => button('btn-keep', look, "Don't cast it");

/** The cards on the stack, the newest first, each with its picture, its number, whose it is and what it is aimed at. */
function stackEntries(gs: GameState, seat: Seat): string {
  const them = esc(seat.opponent);
  return [...gs.stack].reverse().map((entry, i) => {
    const def = CARD_DEFS[entry.cardDefId];
    const picture = def?.imageUrl
      ? `<img src="${def.imageUrl}" alt="${def.name}" class="stack-card-img" onerror="this.style.display='none'" />`
      : `<div class="stack-card-img-placeholder">${kindIcon(entry.cardDefId, 32)}</div>`;
    return `
        <div class="stack-entry ${i === 0 ? 'stack-top' : ''}" data-id="${entry.cardInstanceId}" data-cancel-at="${entry.id}">
          <div class="stack-entry-row">
            <div class="stack-card-preview">${picture}</div>
            <div class="stack-entry-info">
              <span class="stack-badge">${gs.stack.length - i}</span>
              <span>${def?.name ?? '?'} (${entry.playerId === seat.uid ? 'YOU' : them})</span>
              ${entry.target ? `<span class="stack-target">→ ${esc(targetOf(gs, seat, entry.target, entry.playerId))}</span>` : ''}
            </div>
          </div>
        </div>`;
  }).join('');
}

/**
 * The cards on the stack over a phone's board, with whose move it is, and a Pass of its own while the player has priority:
 * nobody passes before a choice that is owed. `lastUse`: words.ts, stackLine. `keepElsewhere`: the button that keeps an
 * early card stands at the board's foot.
 */
export function stackPopup(gs: GameState, seat: Seat, early: string | null = null, lastUse: string | null = null, keepElsewhere = false): string {
  if (gs.stack.length === 0) return '';
  const owed = owedChoice(gs);
  const mine = (owed?.uid ?? gs.priorityPlayer) === seat.uid;

  // In a final blow the striker holds priority over their blows: more may be added from the board, and
  // nothing answers until they pass.
  const strikes = mine && finalBlowStriker(gs) === seat.uid;
  const priority = strikes ? `<div class="priority-banner-player" id="final-blow-stack-line">${esc(finalBlowLine(gs, seat))}</div>`
    : `<div class="priority-banner-${mine ? 'player' : 'theirs'}">${icon('bolt')} ${esc(stackLineShort(gs, seat, early, lastUse))}</div>`;

  return `
      <div class="stack-popup" data-drop="table">
        <div class="stack-title">${icon('stack')} STACK</div>
        ${priority}
        <div class="stack-list">${stackEntries(gs, seat)}</div>
        ${mine && !owed ? button('btn-pass-in-stack', 'btn-gold w-full mt-8', `${icon('bolt')} Pass Priority`) : early !== null && !keepElsewhere ? keepButton('w-full mt-8') : ''}
      </div>`;
}

/**
 * The wide board's stack, in a column of its own at the right, so that it lies on no card: its cards pile up
 * from Pass Priority at its foot, the newest on top, and the button stays in its place however many there
 * are. Pass Priority is there whenever the game waits for it (`pass`), also with nothing on the stack. The
 * line in the middle of the board says what to do. While a card of the other player's is put onto the stack,
 * the player has priority before the game waits for them: then the stack's own Pass, as on a phone.
 *
 * While the player aims a Cancel at it (`cancelling`), its pile opens out: the Cancel is let go on the card that it
 * takes, or a click on that card's button casts it. Under the pile, the Cancel's other use when the rules allow it now:
 * it leaves the game for a new Ancient, at its price (the line in the middle says how to leave it all).
 */
export function stackColumn(gs: GameState, seat: Seat, cancelling: Table['cancelling'] = null): string {
  const top = gs.stack.at(-1);
  if (!top) return '';
  if (cancelling) {
    const { exile } = cancelling;
    const label = exile && `${icon('ancient')} Exile it for a new Ancient: ${exile.cost} WP${exile.all ? ', all you have' : ''}`;
    return `
      <div class="stack-popup stack-col is-choosing" style="--deep:${gs.stack.length - 1}">
        <div class="stack-title">${icon('cancel')} Cancel which one?</div>
        <div class="stack-list stack-pile">${stackPile(gs, seat, true)}</div>
        ${exile ? `<button id="btn-exile-for-ancient" title="${esc(exile.price)}">${label}</button>` : ''}
      </div>`;
  }
  const by = top.playerId === seat.uid ? 'you' : esc(seat.opponent);
  const at = top.target ? ` → ${esc(targetOf(gs, seat, top.target, top.playerId))}` : '';
  return `
      <div class="stack-popup stack-col">
        <div class="stack-title">${icon('stack')} STACK · ${gs.stack.length}</div>
        <div class="stack-list stack-pile" style="--deep:${Math.min(gs.stack.length - 1, PILE_DEPTH)}">${stackPile(gs, seat)}</div>
        <div class="stack-top-line" aria-hidden="true">Top: <b>${CARD_DEFS[top.cardDefId]?.name ?? '?'}</b>, by ${by}${at}</div>
      </div>`;
}

/** Pass Priority on a big board, at the right of the hand: the action bar's, or the stack's own while the bar has none. Nobody passes before a choice that is owed. */
export function passButton(gs: GameState, seat: Seat, pass: string, waits = false): string {
  if (waits) return keepButton();
  const early = !pass && gs.stack.length > 0 && gs.priorityPlayer === seat.uid && !owedChoice(gs);
  return pass || (early ? button('btn-pass-in-stack', 'btn-gold', `${icon('bolt')} Pass Priority`) : '');
}

/**
 * How deep the pile shows its cards under the top one: six cards, each in a place of its own, enough for a STACK WAR;
 * any deeper (rare) lie under the deepest in view. The board's styles keep the pile as high as one of four.
 */
const PILE_DEPTH = 5;
/** Each depth's slant, in degrees, and the side it leans to: the top one straight. */
const TILT = [0, -7, 6, -5, 4, -6] as const;
const LEAN = [0, -1, 1, -1, 1, -1] as const;
/**
 * How askew the cards lie while the player chooses one: less than in the pile, so that each card's button stays on top
 * in the middle of the part of it in view, but enough that two cards of one name never look like one (the owner, 24 Dec 2026).
 */
const CHOOSING_SLANT = 0.6;

/**
 * The cards on the stack beside a big board, as a pile: the top one in front and straight, each one under it a little
 * higher, to one side and askew. Each has its number on its corner, and its number, whose it is and what it is aimed at
 * in words, which the pointer on it shows beside the pile, bringing it to the front. To be chosen (`choosing`), every
 * card has a place of its own and lies a little less askew (CHOOSING_SLANT; past the sixth the slants come round
 * again), and the part of it in view is a button that names it.
 */
function stackPile(gs: GameState, seat: Seat, choosing = false): string {
  const them = esc(seat.opponent);
  const n = gs.stack.length;
  return [...gs.stack].reverse().map((entry, i) => {
    const d = choosing ? i : Math.min(i, PILE_DEPTH);
    const slant = choosing ? (d === 0 ? 0 : ((d - 1) % PILE_DEPTH) + 1) : d;
    const r = choosing ? TILT[slant] * CHOOSING_SLANT : TILT[slant];
    const x = choosing ? LEAN[slant] * CHOOSING_SLANT : LEAN[slant];
    const aim = entry.target ? targetOf(gs, seat, entry.target, entry.playerId) : '';
    const at = aim ? `<span class="stack-target">→ ${esc(aim)}</span>` : '';
    const pick = choosing
      ? `<button type="button" class="stack-pick" data-cancel-at="${entry.id}" aria-label="${esc(`Cancel ${n - i} · ${ownedCard(seat, entry.playerId, entry.cardDefId)}${aim && ` → ${aim}`}`)}"></button>`
      : '';
    return `
        <div class="stack-entry${i === 0 ? ' stack-top' : ''}" data-cancel-at="${entry.id}" style="--d:${d};--r:${+r.toFixed(2)}deg;--x:${+x.toFixed(2)};z-index:${n - i}">
          ${cardHtml({ id: entry.cardInstanceId, defId: entry.cardDefId, exhausted: false, counters: 0 })}
          <span class="stack-no" aria-hidden="true">${n - i}</span>
          <div class="stack-entry-info"><span class="stack-badge">${n - i}</span> <span>${CARD_DEFS[entry.cardDefId]?.name ?? '?'} (${entry.playerId === seat.uid ? 'YOU' : them})</span>${at && ` ${at}`}</div>
          ${pick}
        </div>`;
  }).join('');
}

/** The cards in the player's ritual zone, over the small board's buttons: which they are, and what they can form. */
export function ritualPopup(gs: GameState, seat: Seat): string {
  const { ritualZone } = getPlayerState(gs, seat.uid);
  if (ritualZone.length === 0) return '';
  const forms = getPartialRitualMatches(gs, seat.uid);
  return `
      <div class="ritual-zone-popup ${forms.length > 0 ? 'ritual-zone-popup-forming' : ''}">
        <div class="ritual-popup-title">${icon('ritual')} RITUAL (${ritualZone.length})</div>
        <div class="ritual-popup-list">${ritualZone.map((c, i) => `
          <div class="ritual-popup-entry">
            <span class="ritual-pos">${i + 1}</span>
            <span>${kindIcon(c.defId)} ${CARD_DEFS[c.defId]?.name ?? '?'}</span>
          </div>`).join('')}</div>
        ${forms.length > 0 ? `<div class="ritual-popup-forms">${forms.map(name => `${icon('ritual')} ${name}`).join('<br>')}</div>` : ''}
        <div class="ritual-popup-how">Right-click or touch and hold a card, then Return</div>
      </div>`;
}

const TO_DO: Readonly<Record<YardUse, (c: CardInstance) => { badge: string; words: string }>> = {
  study: c => ({ badge: `Cast ${CARD_DEFS[c.defId]?.cost ?? 0}`, words: `Cast it: give up cards worth ${CARD_DEFS[c.defId]?.cost ?? 0}` }),
  cultivate: c => ({ badge: 'Summon', words: `Summon it: give up beings with ${powerOf(c)} power` }),
  nourish: () => ({ badge: 'To hand', words: 'Take it back into your hand: give up a being' }),
};

/**
 * A yard's cards, the top of the pile first: the one that lies face up on the board. `casts`, in the player's own yard:
 * what they can use now (legal.ts, yardCasts). Those are lit and say what they do, the others are dim; a press on
 * either is the screen's (GameScreen.fromYard).
 */
export function yardPopup(gs: GameState, seat: Seat, whose: 'mine' | 'opp', casts?: ReadonlyMap<string, YardUse>): string {
  const { yard } = whose === 'opp' ? getOpponentState(gs, seat.uid) : getPlayerState(gs, seat.uid);
  const look = (c: CardInstance): CardLook => {
    if (!casts) return {};
    const use = casts.get(c.id);
    const name = CARD_DEFS[c.defId]?.name ?? 'A card';
    if (!use) return { press: { label: `${name}. Not now: press to see why` } };
    const { badge, words } = TO_DO[use](c);
    return { canPlay: true, interactive: true, press: { label: `${name}. ${words}`, badge } };
  };
  return popup({
    id: 'graveyard-overlay', asked: true, look: 'dialog-yard', tone: 'green',
    title: `${icon('yard')} ${whose === 'opp' ? `${esc(seat.opponent)}'s graveyard` : 'Your graveyard'} (${yard.length} card${yard.length === 1 ? '' : 's'})`,
    body: yard.length === 0 ? text('Empty graveyard') : `${casts ? `<p class="dialog-text">${
      casts.size > 0 ? 'The lit cards can be used now. Press one.' : 'No card here can be used now. Press one to see why.'}</p>` : ''}
      <div class="graveyard-grid">${[...yard].reverse().map(c => cardHtml({ ...c, exhausted: false }, look(c))).join('')}</div>`,
    ...(casts && yard.length > 0 ? { hint: '<p id="yard-why" class="dialog-hint" role="status"></p>' } : {}),
    foot: button('btn-close-yard', 'btn-green', 'Close'),
  });
}

/** The end of the log, the newest line last and in view: a phone's board has room for the last few only. */
export const logPopup = (gs: GameState, seat: Seat): string => popup({
  id: 'log-overlay', asked: true, look: 'dialog-log', tone: 'green', title: `${icon('book')} The log`,
  body: `<div>${logHtml(gs, seat, 30)}</div>`,
  foot: button('btn-close-log', 'btn-green', 'Close'),
});

// ── What happened, until the player has read it (the owner, 24 Dec 2026) ─────
//
// The stack resolves card by card, and the board shows only what is left; the other player's Ancient is one
// line of the log. These two say it, and stay until the player presses OK (GameScreen: `toRead`). Against
// Willow the game waits for the OK.

/** Where a zero emptied the stack: "… hit 0 WP: the stack is emptied (2 cards to the yard)." in the move's log, with the number of cards that left it so. */
const EMPTIED = /the stack is emptied \((\d+) cards?/;

/**
 * What each card did that was on the stack since it was last empty, the last one first, numbered in the order they were
 * cast. `before`: the state in which the move was made that left the stack empty. `emptied`: how many of its cards, from
 * the lowest up, left it with that move without resolving, because a player fell to 0. `studied`: the card that this very
 * move had cast from the yard (STUDY), whose price brought that zero.
 */
export function stackLines(before: GameState, seat: Seat, emptied = 0, studied: readonly StackPlay[] = []): string[] {
  const plays = [...foreseenPlays(before), ...studied];
  /** The cards that left without resolving, and whether each was cast from the yard: such a card leaves the game instead (engine: outOfLimbo). */
  const unresolved = new Map([...before.stack.slice(0, emptied).map((e) => [e.id, e.studied === true] as const), ...studied.map((e) => [e.id, true] as const)]);
  const top = before.stack.at(-1);
  const owned = (e: StackPlay): string => ownedCard(seat, e.playerId, e.defId);
  const line = (e: StackPlay): string => {
    const who = capital(owned(e));
    if (unresolved.has(e.id)) return `${who} ${unresolved.get(e.id) ? 'was exiled' : 'went to the yard'} without resolving.`;
    const by = plays.find(({ id }) => id === e.takenBy);
    if (by) return `${who} was countered by ${owned(by)}.`;
    if (e.defId === 'cancel') {
      const what = plays.find(({ takenBy }) => takenBy === e.id);
      return what ? `${who} countered ${owned(what)}.` : `${who} did nothing: what it was aimed at was gone.`;
    }
    if (e.target === undefined) return `${who} resolved.`;
    const aimed = aimedAt(before, seat, e.target, e.playerId);
    switch (e.id === top?.id ? strayed(before, top) : e.did) {
      case 'spared': return `${who} spared ${aimed} and hit all the others with that name.`;
      case 'gone': return `${who} did nothing: what it was aimed at was gone.`;
      case 'prevented': return `${who} did nothing: nothing deals damage this turn.`;
      default: return `${who} resolved → ${aimed}.`;
    }
  };
  return plays.map((e, i) => `${i + 1} · ${line(e)}`).reverse();
}

/** The stack is empty: what each card did, then what came after it (`said`: the move's ritual messages; `log`: its log lines). */
export function stackResultPopup(before: GameState, after: GameState, seat: Seat, said: readonly string[], log: readonly string[]): string {
  const cut = log.find(line => EMPTIED.test(line));
  const emptied = Number(cut === undefined ? 0 : EMPTIED.exec(cut)![1]);
  // The history of the stack stays after a zero, and a pass adds nothing to it.
  const studied = after.stackHistoryPlays.slice(before.stackHistoryPlays.length);
  const rows = stackLines(before, seat, emptied, studied).map(words => `<li>${esc(words)}</li>`).join('');
  // Where no card resolved, what the move said came first, and its price or its damage emptied the stack.
  const wasEmptied = emptied >= before.stack.length;
  const then = (cut === undefined ? said : wasEmptied ? [...said, cut] : [cut, ...said]).map((message) => {
    const ritual = ritualOfMessage(message);
    return `<li${ritual ? `${ritualAttrs(ritual)} tabindex="0"` : ''}>${logLineHtml(inWords(after, seat, message))}</li>`;
  }).join('');
  return popup({
    id: 'stack-result-overlay', aside: seat.online, look: 'is-told', tone: 'gold', title: `${icon('stack')} THE STACK ${wasEmptied ? 'WAS EMPTIED' : 'RESOLVED'}`,
    body: `<ol class="told-list">${rows}</ol>${then && `<p class="told-then">Then:</p><ul class="told-list told-then-list">${then}</ul>`}`,
    foot: button('btn-told-ok', 'btn-green', 'OK'),
  });
}

/**
 * The other player (`by`) has used their Ancient (`defId`): which one, what it was aimed at (`target`, Smoldering Volcano),
 * and what it does in the rule book's words. `before`: the state the move was made in.
 */
export function theirAncientPopup(before: GameState, seat: Seat, by: string, defId: string, target?: string): string {
  const def = CARD_DEFS[defId];
  const aimed = target === undefined ? '' : ` → ${esc(aimedAt(before, seat, target, by))}`;
  return popup({
    id: 'their-ancient-overlay', aside: seat.online, look: 'is-told', tone: 'cyan', title: `${icon('ancient')} ${esc(seat.opponent)} used an Ancient`,
    body: `${text(`<b>${esc(def?.name ?? 'An Ancient')}</b>${aimed}`)}${def?.description ? text(esc(def.description)) : ''}`,
    foot: button('btn-told-ok', 'btn-green', 'OK'),
  });
}

// ── The result ───────────────────────────────────────────────────────────────

/**
 * How the game was won stands here against Willow. Online the match's own box over this one says it (ui/match/ResultStatus.ts).
 * A placement game against Willow (`placement`) goes back to the lobby, where it is counted.
 */
export function resultPopup(gs: GameState, seat: Seat, placement = false): string {
  const won = gs.winner === seat.uid;
  const how = seat.online ? '' : wonHow(gs.endReason, won, seat.opponent);
  const them = esc(seat.opponent);
  return popup({
    id: 'win-overlay', look: 'is-message', tone: won ? 'gold' : 'red',
    top: `<img src="${import.meta.env.BASE_URL}arena/${won ? 'Winner' : 'Defeat'}.png" alt="${won ? 'Victory' : 'Defeat'}" class="win-overlay-image" />`,
    title: won ? `${icon('trophy')} VICTORY!` : `${icon('skull')} DEFEAT!`,
    body: text(won ? `You defeated ${them}!` : `${them} won this time!`)
      + (how && `<p id="win-how">${esc(how[0].toUpperCase() + how.slice(1))}.</p>`),
    foot: button('btn-back-lobby', 'btn-green', seat.online || placement ? 'Return to Lobby' : 'Back to the start page'),
  });
}

/**
 * Online the match ended with no result (a void or dispute, CONTRACT.md §6.6, or a game called off before
 * both Ancients were chosen). Nothing is accepted afterwards; the only way on is back to the lobby. One
 * that comes after the ending move takes the place of the result.
 */
export const noContestPopup = (why: string): string => popup({
  id: 'no-contest-overlay', look: 'is-message', tone: 'dim', title: 'NO CONTEST',
  body: text(esc(why)), foot: button('btn-back-lobby', 'btn-green', 'Return to Lobby'),
});

// ── What the state asks of the player ────────────────────────────────────────

/**
 * The new Ancient of a Grow or of an exiled Cancel. The game waits for it. While cards wait on the stack it says which one
 * comes next: that can decide which Ancient is wanted.
 */
export function newAncientPopup(gs: GameState, seat: Seat): string {
  const { ancient } = getPlayerState(gs, seat.uid);
  const next = gs.stack.at(-1);
  return popup({
    id: 'ancient-choice-overlay', tone: 'gold', title: `${icon('ancient')} Choose a New Ancient`,
    body: text(ancient
      ? `It takes the place of ${CARD_DEFS[ancient.defId]?.name}, which goes back to the pile outside the game.`
      : 'Yours has left the game. Any of the five can be the new one.')
      + (next ? text(`${icon('stack')} Next on the stack: <b>${esc(ownedCard(seat, next.playerId, next.cardDefId))}</b>${next.target ? ` → ${esc(targetOf(gs, seat, next.target, next.playerId))}` : ''}`) : '')
      + `<div class="dialog-choices">${ANCIENTS.map(defId =>
        `<button class="btn-ancient-choice" data-defid="${defId}">${CARD_DEFS[defId].name}${small(CARD_DEFS[defId].description)}</button>`).join('')}</div>`,
    hint: windowTimePlace(),
  });
}

/** What a ritual from the zone is aimed at. `aims`: everything that can be dealt damage. */
export function ritualTargetPopup(gs: GameState, seat: Seat, aims: ReadonlyArray<{ readonly target: Target; readonly label: string }>): string {
  const { ritualName, igniteBoost = 1 } = gs.pendingRitualTarget!;
  const them = esc(seat.opponent);
  const takes = ritualName === 'Flock Control';
  const theirs = getOpponentState(gs, seat.uid);
  const choices = takes ? inPlay(theirs).filter(isBeing).map(c => ({ target: c.id, label: asTarget(theirs, c) })) : aims;
  const buttons = choices.map(({ target, label }) =>
    `<button class="btn-flat btn-target ${target === 'opponent' ? 'is-player' : ''}" data-target="${target}">${target === 'opponent' ? `${icon('target')} ` : ''}${esc(label)}</button>`).join('');
  return popup({
    id: 'ritual-target-overlay', look: 'is-message', tone: takes ? 'cyan' : 'red', title: `${icon(takes ? 'flyer' : 'flame')} ${esc(ritualName)}`,
    body: text(takes ? `Choose which being of ${them}'s you take. You also draw a card.`
      : `The Ignite deals ${damageOf('ignite') + igniteBoost} damage and costs ${CARD_DEFS.ignite.cost} WP. Choose ${choices.length === 1 ? 'its target' : `one of ${choices.length} targets`}.`)
      + text("The ritual's cards are already in your yard.")
      + `<div>${buttons || text(`${them} has no being in play.`)}</div>`,
    foot: button('btn-cancel-ritual-target', 'btn-danger', 'No target: the cards stay in your yard'),
  });
}

/** How the damage counts that nobody blocks: the powers of its attackers added up, or multiplied. (One attacker alone deals the same either way.) */
export function damageChoicePopup(gs: GameState): string {
  const powers = unblockedAttackers(gs).map(powerOf);
  const choice = (id: string, look: string, name: string, sign: string, damage: number): string =>
    `<button id="${id}" class="${look}">${name}<b>${damage} dmg</b>${small(`${powers.join(` ${sign} `)} = ${damage}`)}</button>`;
  return popup({
    id: 'damage-choice-overlay', look: 'is-message', tone: 'red', title: `${icon('attack')} UNBLOCKED DAMAGE`,
    body: `${text(`${powers.length} unblocked attacker(s). Choose how their damage is calculated:`)}
      ${text(`Powers: [${powers.join(', ')}]`)}
      <div class="damage-choice">
        ${choice('btn-damage-additive', 'btn-green', `${icon('plus')} ADDITIVE`, '+', powers.reduce((a, b) => a + b, 0))}
        ${choice('btn-damage-multiplicative', 'btn-danger', `${icon('times')} MULTIPLICATIVE`, '×', powers.reduce((a, b) => a * b, 1))}
      </div>
      ${text("Both players may still answer before it is dealt. If your time runs out, it is added up.")}`,
  });
}

/**
 * The striker's window, when a pass would lose: with nothing on the stack, what happened, what a blow has to do, and what
 * happens without one; and once the other player has answered, that theirs is the last card now. The first button plays
 * finalBlowPlan (the cheapest lethal blow: harvests, then casts at the opponent); the second, the red one, passes, which
 * declines and loses. Both stand at the foot, in sight however low the screen is.
 */
export function finalBlowPopup(gs: GameState, seat: Seat): string {
  const plan = finalBlowPlan(gs, seat.uid);
  const them = esc(seat.opponent);
  const answer = gs.stack.at(-1);
  const blows = plan?.castDefIds.map(defId => CARD_DEFS[defId]?.name ?? defId).join(' + ');
  const harvest = plan?.harvest.length ?? 0;
  const paid = harvest === 0 ? '' : `Give up ${harvest} landscape${harvest === 1 ? '' : 's'}, `;
  const words = answer
    ? text(`<b>${them} answered with ${esc(CARD_DEFS[answer.cardDefId]?.name ?? 'a card')}.</b> That is the last card on the stack now, so ${them} wins, unless you strike again.`)
      + (plan ? '' : text('You have no Ignite or Spike left that you can pay for.'))
    : text(`<b>${gs.finalBlow?.both ? `You and ${them} are both at 0 WP.` : 'You are at 0 WP.'}</b> You have one last strike before the game ends.`)
      + text(gs.finalBlow?.both ? 'Put an Ignite or a Spike on the stack. Whoever puts the last card there wins.'
        : `Bring ${them} below 1 WP too (they have ${getOpponentState(gs, seat.uid).willPower}), and whoever put the last card on the stack wins.`)
      + text(`${them} may answer your strike with an Ignite or a Spike, and then you may strike again. If you don't strike, ${them} wins.`);
  return popup({
    id: 'final-blow-overlay', look: 'is-message is-choice glows-red', tone: 'red', title: `${icon('bolt')} FINAL BLOW`,
    body: words,
    foot: (plan ? button('final-blow-strike', 'btn-green', esc(`${paid}${paid ? 'cast' : 'Cast'} ${blows}`)) : '')
      + button('final-blow-decline', 'btn-danger', `Don't strike${answer ? ' again' : ''}: ${them} wins`),
  });
}

/** The other player has fallen to 0 and may strike before the game ends: what that means, once, with OK. */
export function theirFinalBlowPopup(gs: GameState, seat: Seat): string {
  const them = esc(seat.opponent);
  const both = gs.finalBlow?.both;
  return popup({
    aside: seat.online,
    id: 'their-final-blow-overlay', look: 'is-told glows-red', tone: 'red', title: `${icon('bolt')} FINAL BLOW`,
    body: `${text(`<b>${both ? `You and ${them} are both at 0 WP.` : `${them} is at 0 WP.`}</b> Before the game ends, ${them} may strike once more with an Ignite or a Spike.`)}
      ${text(both ? 'Whoever puts the last card on the stack wins.' : `If the strike leaves you at 1 WP or more, you win. If it brings you below 1, whoever put the last card on the stack wins.`)}
      ${text(`You may answer the strike with your own Ignite or Spike, and then ${them} may strike again. If ${them} doesn't strike, you win.`)}`,
    foot: button('btn-told-ok', 'btn-green', 'OK'),
  });
}

// ── What the player opens ────────────────────────────────────────────────────

/** The rituals of the Rituals window, each with the dialog of its name (dialogs.ts). */
export const RITUALS = [
  { t: 'cultivate', id: 'btn-ritual-cultivate', name: 'CULTIVATE', desc: 'Give up beings with exactly the power of a being in your yard. That being comes into play, exhausted' },
  { t: 'study', id: 'btn-ritual-study', name: 'STUDY', desc: 'Cast a spell from your yard. Give up beings (their power) and landscapes (1 each) worth exactly its cost, and take twice its cost as damage. A blocking being you give up deals no damage' },
  { t: 'evolve', id: 'btn-ritual-evolve', name: 'EVOLVE', desc: 'Pay WP, at most one for each landscape you control. One landscape becomes a being with that much power and 2 less toughness' },
  { t: 'nourish', id: 'btn-ritual-nourish', name: 'NOURISH', desc: 'Give up a being to take a landscape from your yard back into your hand' },
  { t: 'sacAncientAndLandscapes', id: 'btn-ritual-sac-ancient', name: 'SAC ANCIENT + 2 LANDS', desc: 'Give up your Ancient and two landscapes. Draw three cards, then discard one' },
] as const;

/**
 * What else the Rituals window tells, in groups of a title and rows: a name, what it does and, for a ritual, its cards.
 * A ritual goes by the name that the game's messages give it.
 */
const RULES: ReadonlyArray<readonly [title: string, rows: ReadonlyArray<readonly [name: string, what: string, cards?: string]>]> = [
  ['On the stack: by either player, one right after the other', [
    ['When', 'after the last card of the stack has resolved. A countered card breaks the ritual, unless a Cancel of the same ritual countered it. A stack makes one of the first six at most: the first that fits. Stack War comes besides'],
    ['Double Cancel Spike', 'the Spike deals 2 more, and whoever cast the Cancels gets the WP for them back', 'Cancel, Cancel, Spike'],
    ['Power Summon', 'whoever cast the Grow gets a 2/2 Merfolk', 'Shroon, Spike, Grow'],
    ['Flame Wave', 'the opponent of whoever cast the Grow loses a landscape', 'Ignite, Ignite, Grow'],
    ['Storm Flyer', 'whoever cast the Ignite gets a 3/1 flyer', 'Flyer, Cancel, Ignite'],
    ['Ancient Stasis', 'neither of the two brings one', 'Grow, Grow, one from each player, before either has brought its new Ancient'],
    ['Knowledge Draw', 'each player draws a card', 'Grow, Cancel'],
    ['Stack War', 'whoever casts the last card before the stack is empty draws a card', 'five cards or more at once'],
  ]],
  ['In your ritual zone: on your turn, in this order', [
    ['Ignite Surge', 'the Ignite deals 3 to any target', '2 landscapes, Ignite, Merfolk'],
    ['Primal Ignite', 'the Ignite deals 3 to any target', '2 landscapes, 2 Insects, Ignite'],
    ['Flock Control', "you take one of your opponent's beings and draw a card", '2 flyers'],
    ['Void Cancel', "your opponent's yard is exiled", 'Cancel, with 5 cards in your yard'],
    ['A spell in it', 'costs its WP there too'],
  ]],
  ['Three of a Name: on your turn', [
    ['You need', 'no being of your own. Your OPPONENT must have 3 or more beings with the same name in play'],
    ['You do', 'cast an Ignite or a Spike at one of those beings'],
    ['Then', "the one you aimed at takes no damage, and all your opponent's others with that name take the full damage. Your own beings are never hit"],
    ['Always', "with 3 or more there when the spell resolves, you can't hit just one"],
  ]],
  ["Whenever you have priority, on either player's turn", [
    ['Two for a Card', 'give both up to draw a card', '2 landscapes, or 2 beings with the same name, yours, in your ritual zone'],
    ['3 cards of your hand', 'discard them to draw a new one'],
    ['A landscape', 'give it up for 1 WP'],
    ['Your Ancient', 'use its ability, and it leaves the game'],
    ['A Cancel of your hand', 'exile it for its cost to choose a new Ancient'],
    ['Last Breath', 'the yard is exiled, your WP become 1, and nothing deals damage for the rest of the turn', '10 cards in your yard'],
  ]],
  ['Prices and damage', [
    ['Grow', 'costs 3 more for each one you have cast this turn. Its landscape and then your new Ancient come as soon as it resolves'],
    ['Ignite', 'deals 1 more for each other Ignite cast on the same stack that no Cancel takes'],
  ]],
  ['Three turns of yours in a row', [
    ['without a landscape played', 'one comes from your deck, exhausted'],
    ['without a card cast', 'you draw one card more'],
  ]],
  ['You win', [
    ['when your opponent falls below 1 WP', 'they may have one last strike first (Final Blow)'],
    ['with 10 landscapes', 'or the 5th Field of Imagination'],
    ['with one of each', 'when your turn begins: a landscape and all six beings in play, all four spells in your yard'],
    ['with an empty deck', 'when your turn ends'],
    ['when your opponent has no landscape', 'as any turn ends, once they have had one. With none on either side, the player whose turn it is wins'],
  ]],
];

/** The rituals of the menu, each offered when the rules allow a choice in its dialog (`can`), and all that has no button of its own. */
export const ritualsPopup = (can: (t: ActionType) => boolean): string => popup({
  id: 'ritual-modal-overlay', asked: true, look: 'dialog-rituals', tone: 'gold', title: `${icon('ritual')} RITUALS`,
  body: `<div class="rituals">
      <div class="rituals-menu">
        ${text('Study works whenever you have priority, the others in your own play phase:')}
        ${RITUALS.map(({ t, id, name, desc }) => `<button id="${id}" class="btn-gold"${ritualAttrs(name)} ${can(t) ? '' : 'disabled'}>${name}${small(desc)}</button>`).join('')}
      </div>
      ${RULES.map(([title, rows]) => `
      <section class="rules-group">
        <h3>${title}</h3>
        <dl>${rows.map(([name, what, cards]) => `<div${cards ? ' class="is-ritual"' : ''}><dt>${name}</dt> <dd>${cards ? `<span class="rules-cards">${cards}</span>: ` : ''}${what}</dd></div>`).join('')}</dl>
      </section>`).join('')}
    </div>`,
  foot: button('btn-close-ritual-modal', 'btn-flat btn-green', 'Close'),
});

/**
 * A game against Willow can stand still, and ends when the player leaves. A match online goes on without them. `tips`:
 * the ritual tooltips are on (ui/ritualTips.ts), switched here. A placement game against Willow (`placement`) that is
 * left doesn't count.
 */
export const settingsPopup = (online: boolean, paused: boolean, tips = true, placement = false, autoPass = true, fx: FxSettings = { sound: true, volume: 2, motion: true }): string => popup({
  id: 'settings-overlay', asked: true, look: 'is-message', tone: 'cyan', title: `${icon('gear')} SETTINGS`,
  body: `<div class="dialog-choices">
      ${online ? '' : button('btn-settings-pause', paused ? 'btn-green' : 'btn-gold', paused ? `${icon('play')} Resume Game` : `${icon('pause')} Pause Game`)}
      ${button('btn-settings-lobby', 'btn-green', online ? `${icon('home')} Exit to Lobby${small('(game stays active)')}` : `${icon('home')} Leave this game${small(placement ? "(it won't count)" : '(it ends)')}`)}
      ${button('btn-settings-concede', 'btn-danger', `${icon('flag')} Concede`)}
      ${button('btn-settings-bug', 'btn-gold', `${icon('bug')} Report a Bug`)}
      <button id="btn-settings-ritual-tips" class="btn-flat" aria-pressed="${tips}">${icon('ritual')} Ritual tooltips: ${tips ? 'On' : 'Off'}${small(tips ? '(hover a ritual to read its rule)' : '(off on this device)')}</button>
      ${online ? '' : `<button id="btn-settings-autopass" class="btn-flat" aria-pressed="${autoPass}">${icon('bolt')} Auto-pass: ${autoPass ? 'On' : 'Off'}${small(autoPass ? '(stops where it matters)' : '(stops at every step)')}</button>`}
      <button id="btn-settings-sound" class="btn-flat" data-fx-setting aria-pressed="${fx.sound}">${icon('bell')} Sound: ${fx.sound ? 'On' : 'Off'}</button>
      <button id="btn-settings-volume" class="btn-flat" data-fx-setting ${fx.sound ? '' : 'disabled'}>${icon('bell')} Volume: ${fx.volume} of ${VOLUMES.length}${small('(press for the next step)')}</button>
      <button id="btn-settings-motion" class="btn-flat" data-fx-setting aria-pressed="${fx.motion}">${icon('bolt')} Animations: ${fx.motion ? 'On' : 'Off'}</button>
    </div>`,
  foot: button('btn-settings-close', 'btn-green', `${icon('close')} Close`),
});

/** Against Willow, before the game passes for the player for the first time: what it does, and where the switch is. Online the words beside the switch say it (ui/match/AutoPassChip.ts). */
export const autoPassPopup = (): string => popup({
  id: 'auto-pass-overlay', look: 'is-told', tone: 'gold', title: `${icon('bolt')} AUTO-PASS`,
  body: text('The game passes for you when you have no response, and in steps where players rarely act, such as the draw step.')
    + text('To stop at every step, turn Auto-pass off in the settings.'),
  foot: button('btn-told-ok', 'btn-green', 'OK'),
});

export const pausePopup = (): string => popup({
  id: 'pause-overlay', asked: true, look: 'is-message glows-cyan', top: `<div class="dialog-sign">${icon('pause', { size: 48 })}</div>`, tone: 'cyan', title: 'GAME PAUSED',
  body: `${text('Resume the game or open settings.')}
    <div class="dialog-choices">
      ${button('btn-pause-resume', 'btn-green', `${icon('play')} Resume Game`)}
      ${button('btn-pause-settings', 'btn-gold', `${icon('gear')} Open Settings`)}
    </div>`,
});

/** Where the game stops in the player's turn. `stop`: the phase chosen so far. */
export const stopPopup = (stop: GamePhase | null): string => popup({
  id: 'breakpoint-picker-overlay', asked: true, look: 'is-message', tone: 'gold', title: `${icon('stop')} SET PHASE BREAKPOINT`,
  body: `${text('Choose a phase. When you reach it on your turn, the game will pause and notify you.')}
    <div class="dialog-choices">
      ${PHASES.map(({ id, name, what }) =>
        `<button class="bp-phase-btn ${stop === id ? 'btn-danger' : 'btn-gold'}" data-phase="${id}">${name}${stop === id ? ` ${icon('check')} ACTIVE` : ''}${small(what)}</button>`).join('')}
      ${stop ? button('btn-bp-clear', 'btn-danger', `${icon('close')} Clear Breakpoint`) : ''}
    </div>`,
  foot: button('btn-bp-close', 'btn-green', 'Close'),
});

/** The player's turn has come to the phase stop. */
export const stoppedPopup = (at: GamePhase): string => popup({
  id: 'breakpoint-hit-overlay', look: 'is-message glows-gold', top: `<div class="dialog-sign">${icon('stop', { size: 48 })}</div>`, tone: 'gold', title: 'PHASE BREAKPOINT',
  body: `<p class="dialog-phase">${phaseOf(at).name.toUpperCase()}</p>${text('The game has paused at your breakpoint. Take your time.')}`,
  foot: button('btn-bp-hit-continue', 'btn-green', `${icon('play')} Continue`) + button('btn-bp-hit-clear', 'btn-gold', `${icon('close')} Clear & Continue`),
});
