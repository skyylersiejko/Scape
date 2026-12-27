// The windows over the board that are drawn from the state, as markup: the stack, a yard, the new turn,
// the result, what a ritual or the damage asks for, the rituals and rules, the settings, the phase stop
// and the pause. What a press on their buttons does stands in the screen, under the buttons' ids
// (GameScreen.ts). The dialogs that put a move together are dialogs.ts.
import type { ActionType, Target } from '../../game/actions/types';
import { ANCIENTS, CARD_DEFS } from '../../game/constants';
import { getOpponentState, getPartialRitualMatches, getPlayerState, stackOutcomes, unblockedAttackers, type StackOutcome } from '../../game/engine';
import { finalBlowPlan } from '../../game/finalBlow';
import type { YardUse } from '../../game/legal';
import { finalBlowStriker } from '../../game/pending';
import { damageOf, inPlay, powerOf } from '../../game/rules';
import { esc } from '../../ui/escape';
import { logLineHtml } from '../../ui/logText';
import { ritualAttrs, ritualOfMessage } from '../../ui/ritualTips';
import { icon } from '../../ui/icons';
import { VOLUMES, type FxSettings } from '../../fx/settings';
import { wonHow } from '../../ui/won';
import type { CardInstance, GamePhase, GameState, PlayerGameState } from '../../types';
import { cardHtml, kindIcon, type CardLook } from './cards';
import { FINAL_BLOW_LINE, PHASES, hasPassed, inWords, ownedCard, phaseOf, targetOf, type Seat } from './words';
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
}

const popup = ({ id, top = '', title, tone, body, hint = '', foot, look = '' }: Parts): string => `
  <div class="overlay" id="${id}">
    <div class="dialog ${look}">
      ${top}
      <div class="dialog-title is-${tone}">${title}</div>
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
  <div class="turn-popup-overlay" id="turn-popup-overlay">
    <div class="turn-popup">
      <div class="turn-popup-title ${mine ? 'yours' : 'bots'}">${mine ? `${icon('attack')} YOUR TURN` : `${icon(seat.online ? 'player' : 'willow')} ${esc(seat.opponent)}'s turn`}</div>
      <div class="turn-popup-hint">SPACE or click Okay to continue</div>
      <div class="turn-popup-buttons">
        ${button('btn-turn-popup-okay', 'btn-green', 'Okay')}
        ${mine && !seat.online ? button('btn-turn-popup-yield', 'btn-gold', `${icon('stop')} Stop at Play 1`) : ''}
      </div>
    </div>
  </div>`;

/** The cards on the stack, the newest first, each with its picture, its number, whose it is and what it is aimed at. */
function stackEntries(gs: GameState, seat: Seat): string {
  const them = esc(seat.opponent);
  return [...gs.stack].reverse().map((entry, i) => {
    const def = CARD_DEFS[entry.cardDefId];
    const picture = def?.imageUrl
      ? `<img src="${def.imageUrl}" alt="${def.name}" class="stack-card-img" onerror="this.style.display='none'" />`
      : `<div class="stack-card-img-placeholder">${kindIcon(entry.cardDefId, 32)}</div>`;
    return `
        <div class="stack-entry ${i === 0 ? 'stack-top' : ''}">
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

/** The cards on the stack over a phone's board, with whose move it is, and a Pass of its own while the player has priority. */
export function stackPopup(gs: GameState, seat: Seat): string {
  if (gs.stack.length === 0) return '';
  const them = esc(seat.opponent);
  const mine = gs.priorityPlayer === seat.uid;

  // In a final blow the striker holds priority over its blows: more may be added from the board, and
  // nothing answers until it passes.
  const strikes = mine && finalBlowStriker(gs) === seat.uid;
  const answer = hasPassed(gs, getOpponentState(gs, seat.uid).uid) ? `${them} passed. If you pass too, the stack resolves.` : `Answer, or pass to ${them}.`;
  const priority = strikes ? `<div class="priority-banner-player" id="final-blow-stack-line">${FINAL_BLOW_LINE}</div>`
    : mine ? `<div class="priority-banner-player">${icon('bolt')} ${answer}</div>`
    : `<div class="priority-banner-bot">${icon('bolt')} ${them} has priority</div>`;

  return `
      <div class="stack-popup">
        <div class="stack-title">${icon('stack')} STACK</div>
        ${priority}
        <div class="stack-list">${stackEntries(gs, seat)}</div>
        ${mine ? button('btn-pass-in-stack', 'btn-gold w-full mt-8', `${icon('bolt')} Pass Priority`) : ''}
      </div>`;
}

/**
 * The wide board's stack, in a column of its own at the right, so that it lies on no card: its cards pile up
 * from Pass Priority at its foot, the newest on top, and the button stays in its place however many there
 * are. Pass Priority is there whenever the game waits for it (`pass`), also with nothing on the stack. The
 * line in the middle of the board says what to do. While a card of the other player's is put onto the stack,
 * the player has priority before the game waits for them: then the stack's own Pass, as on a phone.
 *
 * While the player aims a Cancel at it (`cancelling`), its pile opens out and each card is a button: a click casts the
 * Cancel at it. Under the pile, the Cancel's other use when the rules allow it now: it leaves the game for a new
 * Ancient, at its price (the line in the middle says how to leave it all).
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
        ${exile ? `<button id="btn-exile-for-ancient" class="btn-green" title="${esc(exile.price)}">${label}</button>` : ''}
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

/** Pass Priority on a big board, at the right of the hand: the action bar's, or the stack's own while the bar has none. */
export function passButton(gs: GameState, seat: Seat, pass: string): string {
  const early = !pass && gs.stack.length > 0 && gs.priorityPlayer === seat.uid;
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
        <div class="stack-entry${i === 0 ? ' stack-top' : ''}" style="--d:${d};--r:${+r.toFixed(2)}deg;--x:${+x.toFixed(2)};z-index:${n - i}">
          ${cardHtml({ id: entry.cardInstanceId, defId: entry.cardDefId, exhausted: false, counters: 0 })}
          <span class="stack-no" aria-hidden="true">${n - i}</span>
          <div class="stack-entry-info"><span class="stack-badge">${n - i}</span> <span>${CARD_DEFS[entry.cardDefId]?.name ?? '?'} (${entry.playerId === seat.uid ? 'YOU' : them})</span>${at && ` ${at}`}</div>
          ${pick}
        </div>`;
  }).join('');
}

/** The cards in the player's ritual zone, beside a small board: which they are, and what they can form. */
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
    id: 'graveyard-overlay', look: 'dialog-yard', tone: 'green',
    title: `${icon('yard')} ${whose === 'opp' ? `${esc(seat.opponent)}'s graveyard` : 'Your graveyard'} (${yard.length} cards)`,
    body: yard.length === 0 ? text('Empty graveyard') : `${casts ? `<p class="dialog-text">${
      casts.size > 0 ? 'The lit cards can be used now. Press one.' : 'No card here can be used now. Press one to see why.'}</p>` : ''}
      <div class="graveyard-grid">${[...yard].reverse().map(c => cardHtml({ ...c, exhausted: false }, look(c))).join('')}</div>`,
    ...(casts && yard.length > 0 ? { hint: '<p id="yard-why" class="dialog-hint" role="status"></p>' } : {}),
    foot: button('btn-close-yard', 'btn-green', 'Close'),
  });
}

// ── What happened, until the player has read it (the owner, 24 Dec 2026) ─────
//
// The stack resolves in one move, and the board shows only where it ends; the other player's Ancient is one
// line of the log. These two say it, and stay until the player presses OK (GameScreen: `toRead`). Against
// Willow the game waits for the OK.

/** `words` with its first letter a capital. */
const capital = (words: string): string => words.charAt(0).toUpperCase() + words.slice(1);

/** Where a zero stopped the resolution: "… hit 0 WP: the stack is emptied (2 cards to the yard)." in the move's log. */
const EMPTIED = /the stack is emptied \((\d+) cards?/;

/**
 * What each card of the stack did, by the engine's own rule (stackOutcomes), the top one first, numbered as the pile
 * numbers them. `emptied`: how many cards a zero took off the stack unresolved: the deepest of those still there then.
 */
export function stackLines(before: GameState, seat: Seat, emptied = 0): string[] {
  const n = before.stack.length;
  const place = new Map(before.stack.map((e, i) => [e.id, i + 1]));
  const outcomes = stackOutcomes(before.stack);
  // The cards still on the stack when the zero came, which left it unresolved: those under the card that brought it
  // (at `cut`, one that resolved) that no Cancel from there up had taken. The highest such place that leaves `emptied` cards.
  let unresolved = new Set<string>();
  for (let cut = n - 1; cut >= 0 && emptied > 0; cut--) {
    if (outcomes[n - 1 - cut].k === 'taken') continue;
    const above = new Set(before.stack.slice(cut).map(e => e.id));
    const left = outcomes.filter(o => place.get(o.entry.id)! - 1 < cut && !(o.k === 'taken' && above.has(o.by.id)));
    if (left.length === emptied) {
      unresolved = new Set(left.map(o => o.entry.id));
      break;
    }
  }
  const owned = (e: { playerId: string; cardDefId: string }) => ownedCard(seat, e.playerId, e.cardDefId);
  const line = (o: StackOutcome): string => {
    const who = capital(owned(o.entry));
    // A card cast from the yard (STUDY) leaves the game instead (engine: outOfLimbo).
    if (unresolved.has(o.entry.id)) return `${who} ${o.entry.studied ? 'was exiled' : 'went to the yard'} without resolving.`;
    switch (o.k) {
      case 'taken': return `${who} did nothing: ${owned(o.by)} took it.`;
      case 'takes': return `${who} took ${owned(o.what)}.`;
      case 'idle': return `${who} did nothing: what it was aimed at was gone.`;
      case 'resolves': return `${who} resolved${o.entry.target ? ` → ${targetOf(before, seat, o.entry.target, o.entry.playerId)}` : ''}.`;
    }
  };
  return outcomes.map(o => `${place.get(o.entry.id)} · ${line(o)}`);
}

/** The stack has resolved: what each card did, then what came after it (`said`: the move's ritual messages; `log`: its log lines). */
export function stackResultPopup(before: GameState, after: GameState, seat: Seat, said: readonly string[], log: readonly string[]): string {
  const cut = log.find(line => EMPTIED.test(line));
  const emptied = cut ? Number(EMPTIED.exec(cut)![1]) : 0;
  const rows = stackLines(before, seat, emptied).map(words => `<li>${esc(words)}</li>`).join('');
  const then = [...(cut ? [cut] : []), ...said].map((message) => {
    const ritual = ritualOfMessage(message);
    return `<li${ritual ? `${ritualAttrs(ritual)} tabindex="0"` : ''}>${logLineHtml(inWords(after, seat, message))}</li>`;
  }).join('');
  return popup({
    id: 'stack-result-overlay', look: 'is-told', tone: 'gold', title: `${icon('stack')} THE STACK RESOLVED`,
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
  const aimed = target === undefined ? '' : ` → ${esc(targetOf(before, seat, target, by))}`;
  return popup({
    id: 'their-ancient-overlay', look: 'is-told', tone: 'cyan', title: `${icon('ancient')} ${esc(seat.opponent)} used an Ancient`,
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
    body: text(won ? `You defeated ${seat.online ? them : 'the bot'}!` : `${seat.online ? them : 'The bot'} won this time!`)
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

/** The new Ancient of a Grow or of an exiled Cancel. */
export const newAncientPopup = ({ ancient }: PlayerGameState): string => popup({
  id: 'ancient-choice-overlay', tone: 'gold', title: `${icon('ancient')} Choose a New Ancient`,
  body: text(ancient
    ? `It takes the place of ${CARD_DEFS[ancient.defId]?.name}, which goes back to the pile outside the game.`
    : 'Yours has left the game. Any of the five can be the new one.')
    + `<div class="dialog-choices">${ANCIENTS.map(defId =>
      `<button class="btn-ancient-choice" data-defid="${defId}">${CARD_DEFS[defId].name}${small(CARD_DEFS[defId].description)}</button>`).join('')}</div>`,
});

/** What a ritual from the zone is aimed at. `aims`: everything that can be dealt damage. */
export function ritualTargetPopup(gs: GameState, seat: Seat, aims: ReadonlyArray<{ readonly target: Target; readonly label: string }>): string {
  const { ritualName, igniteBoost = 1 } = gs.pendingRitualTarget!;
  const takes = ritualName === 'Flock Control';
  const choices = takes
    ? inPlay(getOpponentState(gs, seat.uid)).map(c => ({ target: c.id, def: CARD_DEFS[c.defId] })).filter(({ def }) => def?.type === 'being')
      .map(({ target, def }) => ({ target, label: `${def.name} (${def.power}/${def.toughness})` }))
    : aims;
  const buttons = choices.map(({ target, label }) =>
    `<button class="btn-flat btn-target ${target === 'opponent' ? 'is-player' : ''}" data-target="${target}">${target === 'opponent' ? `${icon('target')} ` : ''}${esc(label)}</button>`).join('');
  return popup({
    id: 'ritual-target-overlay', look: 'is-message', tone: takes ? 'cyan' : 'red', title: `${icon(takes ? 'flyer' : 'flame')} ${esc(ritualName)}`,
    body: text(takes ? 'Choose an opponent being to gain control of. You also draw a card.'
      : `Ritual Ignite deals ${damageOf('ignite') + igniteBoost} damage and costs ${CARD_DEFS.ignite.cost} WP. Choose a target.`)
      + `<div>${buttons || text('No opponent beings')}</div>`,
    foot: button('btn-cancel-ritual-target', 'btn-danger', 'Cancel'),
  });
}

/** How the damage of two or more attackers counts that nobody blocks. */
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
      ${text("Timer will auto-select additive if you don't choose.")}`,
  });
}

/**
 * The striker's window, while its stack is empty. The first button plays finalBlowPlan (the cheapest
 * lethal blow: harvests, then casts at the opponent); the second passes, which declines.
 */
export function finalBlowPopup(gs: GameState, seat: Seat): string {
  const plan = finalBlowPlan(gs, seat.uid);
  const blows = plan?.castDefIds.map(defId => CARD_DEFS[defId]?.name ?? defId).join(' + ');
  return popup({
    id: 'final-blow-overlay', look: 'is-message glows-red', tone: 'red', title: `${icon('bolt')} FINAL BLOW`,
    body: `${text(FINAL_BLOW_LINE)}
      ${plan ? button('final-blow-strike', 'btn-danger w-full', esc(`Final blow: harvest ${plan.harvest.length}, cast ${blows}`)) : ''}`,
    foot: button('final-blow-decline', 'btn-green', 'Accept defeat'),
  });
}

// ── What the player opens ────────────────────────────────────────────────────

/** The rituals of the Rituals window, each with the dialog of its name (dialogs.ts). */
export const RITUALS = [
  { t: 'cultivate', id: 'btn-ritual-cultivate', name: 'CULTIVATE', desc: 'Sacrifice beings (equal total power) → summon a being from yard (exhausted)' },
  { t: 'study', id: 'btn-ritual-study', name: 'STUDY', desc: 'Sacrifice beings (their power) and landscapes (1 each) worth exactly its cost → cast a spell from your yard. You take twice its cost as damage. A being that blocks deals no damage once it is given up' },
  { t: 'evolve', id: 'btn-ritual-evolve', name: 'EVOLVE', desc: 'Spend WP ≤ landscape count → transform a landscape into a WP/WP-2 being' },
  { t: 'nourish', id: 'btn-ritual-nourish', name: 'NOURISH', desc: 'Sacrifice a being → return a landscape from yard to hand' },
  { t: 'sacAncientAndLandscapes', id: 'btn-ritual-sac-ancient', name: 'SAC ANCIENT + 2 LANDS', desc: 'Sacrifice ancient + 2 landscapes → draw 3 cards, discard 1' },
] as const;

/** What else the Rituals window tells, in groups of a title and rows of a name, what it does and the ritual it is (its tooltip). */
const RULES: ReadonlyArray<readonly [title: string, rows: ReadonlyArray<readonly [name: string, what: string, ritual?: string]>]> = [
  ['On the stack: one after the other, by either player', [
    ['Cancel, Cancel, Spike', 'the Spike deals 2 more, and both Cancels are free', 'Double Cancel Spike'],
    ['Ignite, Ignite, Grow', 'a landscape of the other player is destroyed', 'Flame Wave'],
    ['Flyer, Cancel, Ignite', 'a 3/1 flyer', 'Storm Flyer'],
    ['Shroon, Spike, Grow', 'a Merfolk', 'Power Summon'],
    ['Grow, Cancel', 'each player draws a card', 'Knowledge Draw'],
    ['Grow, Grow', 'one from each player: neither chooses a new Ancient', 'Ancient Stasis'],
    ['Five cards or more', 'whoever played the last one draws a card (Stack War)', 'Stack War'],
  ]],
  ['In the ritual zone: on your turn, in this order', [
    ['2 landscapes, Ignite, Merfolk', 'an Ignite that deals 3', 'Ignite Surge'],
    ['2 landscapes, 2 Insects, Ignite', 'the same', 'Primal Ignite'],
    ['2 flyers', 'you take a being of the other player and draw a card', 'Flock Control'],
    ['Cancel', "with 5 cards in your yard: the other player's yard is exiled", 'Void Cancel'],
    ['A spell in it', 'costs its WP there too'],
  ]],
  ['Whenever you like', [
    ['2 landscapes or 2 beings of one name', 'in the ritual zone: a card for both', 'Two for a Card'],
    ['3 cards of your hand', 'a new one for them', 'Discard 3, draw 1'],
    ['A landscape', '1 WP for it'],
  ]],
  ['Whenever you have priority', [
    ['Your Ancient', 'its ability, and it leaves the game'],
    ['A Cancel of your hand', 'exiled for its cost: a new Ancient'],
    ['Last Breath', 'with 10 cards in your yard: the yard is exiled, your WP become 1, and nothing deals damage for the rest of the turn', 'Last Breath'],
  ]],
  ['Prices and damage', [
    ['Grow', 'costs 3 more for each one you have cast this turn'],
    ['Ignite', 'deals 1 more for each other Ignite on the stack'],
    ['Spike or Ignite', 'at one of 3 beings of one name, on your turn: hits all of them but that one'],
  ]],
  ['Three turns of yours in a row', [
    ['without a landscape played', 'one comes from your deck, exhausted'],
    ['without a card cast', 'you draw one card more'],
  ]],
  ['The game is won', [
    ['at 0 WP of the other player', 'who may have a last strike first (Final Blow). With both at 0 the last card on the stack decides', 'Final Blow'],
    ['with 10 landscapes', 'or the 5th Field of Imagination'],
    ['with one of each', 'when your turn begins: a landscape and all six beings in play, all four spells in your yard'],
    ['with an empty deck', 'when your turn ends'],
    ['without a landscape', 'on the other side when a turn ends, yours or theirs, once they have had one. With none on either side the player whose turn it is wins'],
  ]],
];

/** The rituals of the menu, each offered when the rules allow a choice in its dialog (`can`), and all that has no button of its own. */
export const ritualsPopup = (can: (t: ActionType) => boolean): string => popup({
  id: 'ritual-modal-overlay', look: 'dialog-rituals', tone: 'gold', title: `${icon('ritual')} RITUALS`,
  body: `<div class="rituals">
      <div class="rituals-menu">
        ${text('Study works whenever you have priority, the others in your own play phase:')}
        ${RITUALS.map(({ t, id, name, desc }) => `<button id="${id}" class="btn-gold"${ritualAttrs(name)} ${can(t) ? '' : 'disabled'}>${name}${small(desc)}</button>`).join('')}
      </div>
      ${RULES.map(([title, rows]) => `
      <section class="rules-group">
        <h3>${title}</h3>
        <dl>${rows.map(([name, what, ritual]) => `<div${ritual ? `${ritualAttrs(ritual)} tabindex="0"` : ''}><dt>${name}</dt> <dd>${what}</dd></div>`).join('')}</dl>
      </section>`).join('')}
    </div>`,
  foot: button('btn-close-ritual-modal', 'btn-flat btn-green', 'Close'),
});

/**
 * A game against Willow can stand still, and ends when the player leaves. A match online goes on without them. `tips`:
 * the ritual tooltips are on (ui/ritualTips.ts), switched here. A placement game against Willow (`placement`) that is
 * left doesn't count.
 */
export const settingsPopup = (online: boolean, paused: boolean, tips = true, placement = false, fx: FxSettings = { sound: true, volume: 2, motion: true }): string => popup({
  id: 'settings-overlay', look: 'is-message', tone: 'cyan', title: `${icon('gear')} SETTINGS`,
  body: `<div class="dialog-choices">
      ${online ? '' : button('btn-settings-pause', paused ? 'btn-green' : 'btn-gold', paused ? `${icon('play')} Resume Game` : `${icon('pause')} Pause Game`)}
      ${button('btn-settings-lobby', 'btn-green', online ? `${icon('home')} Exit to Lobby${small('(game stays active)')}` : `${icon('home')} Leave this game${small(placement ? "(it won't count)" : '(it ends)')}`)}
      ${button('btn-settings-concede', 'btn-danger', `${icon('flag')} Concede`)}
      ${button('btn-settings-bug', 'btn-gold', `${icon('bug')} Report a Bug`)}
      <button id="btn-settings-ritual-tips" class="btn-flat" aria-pressed="${tips}">${icon('ritual')} Ritual tooltips: ${tips ? 'On' : 'Off'}${small(tips ? '(hover a ritual to read its rule)' : '(off on this device)')}</button>
      <button id="btn-settings-sound" class="btn-flat" data-fx-setting aria-pressed="${fx.sound}">${icon('bell')} Sound: ${fx.sound ? 'On' : 'Off'}</button>
      <button id="btn-settings-volume" class="btn-flat" data-fx-setting ${fx.sound ? '' : 'disabled'}>${icon('bell')} Volume: ${fx.volume} of ${VOLUMES.length}${small('(press for the next step)')}</button>
      <button id="btn-settings-motion" class="btn-flat" data-fx-setting aria-pressed="${fx.motion}">${icon('bolt')} Animations: ${fx.motion ? 'On' : 'Off'}</button>
    </div>`,
  foot: button('btn-settings-close', 'btn-green', `${icon('close')} Close`),
});

export const pausePopup = (): string => popup({
  id: 'pause-overlay', look: 'is-message glows-cyan', top: `<div class="dialog-sign">${icon('pause', { size: 48 })}</div>`, tone: 'cyan', title: 'GAME PAUSED',
  body: `${text('Resume the game or open settings.')}
    <div class="dialog-choices">
      ${button('btn-pause-resume', 'btn-green', `${icon('play')} Resume Game`)}
      ${button('btn-pause-settings', 'btn-gold', `${icon('gear')} Open Settings`)}
    </div>`,
});

/** Where the game stops in the player's turn. `stop`: the phase chosen so far. */
export const stopPopup = (stop: GamePhase | null): string => popup({
  id: 'breakpoint-picker-overlay', look: 'is-message', tone: 'gold', title: `${icon('stop')} SET PHASE BREAKPOINT`,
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
