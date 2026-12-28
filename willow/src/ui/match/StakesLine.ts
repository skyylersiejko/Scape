// The stakes line on the match screen (CONTRACT.md §6.12): in a ranked match, what
// this player wins or loses, from the meta (the stakes frozen at pairing), in the lobby's words
// (stakesOf()) and with the cap at the rating floor (termsOf()). It goes once the match has a
// result: the result's own line (ResultStatus) says what changed. A casual match shows nothing.
//
// A desktop (a mouse) shows the line beside the chat button all match long. On a touch screen the
// line would lie on the board the whole match (e2e bug E2E-1), and in a window as small as a phone on
// auto-pass's switch: there it shows while the Ancients are picked and for the first seconds of play,
// then folds into a chip ("±16", "+13" over "−19", "±0" for a placement game). A tablet's board keeps
// a strip free for it and the chat button at the left (style.css: 64 px), a phone's has a place for
// each (phone.css). While the Ancients are picked, a phone has them and their words where the line would
// be: there the chip shows from the start (mobile.css). A tap on the chip shows the line again for a few
// seconds. The chip keeps its place while the line shows over it, so the chat button never moves.
import type { Uid } from '../../game/actions/types';
import type { OnlineMatchSession } from '../../match/online/session';
import { configOf, type ConfigWatch } from '../../net/config';
import { isRankedMeta, type MatchMeta } from '../../net/contract';
import { stakesOf, termsOf, type RankedTerms } from '../../net/elo';
import type { MatchChromeContext, MatchChromeItem, MountedItem } from '../../screens/match/chrome';
import { el } from '../dom';

export const stakesLine: MatchChromeItem = {
  id: 'match-stakes',
  slot: 'side',
  order: 10,
  mount: (ctx) => mountStakesLine(ctx),
};

/** On a touch screen, how long the whole line shows from the start of play, and after each tap on the chip. */
export const STAKES_SHOWN_MS = 6_000;

/** At least 11 px of text; it never takes a click from the board. */
const LINE_STYLE = 'max-width:min(280px,60vw);padding:4px 10px;font-size:12px;line-height:1.4;color:var(--gold);'
  + 'background:var(--bg2);border:1px solid var(--border-bright);overflow-wrap:anywhere;pointer-events:none';
/** On a touch screen the line lies over the chip's place, as wide as its words (up to its max-width). */
const LINE_OVER_CHIP = 'position:absolute;top:0;left:0;width:max-content';
/**
 * A fingertip's size, and no wider than the strip left of the opponent's row (64 px from the
 * screen's edge, the slot 12 px in): 52 px.
 */
const CHIP_STYLE = 'min-width:44px;min-height:44px;max-width:52px;padding:2px 4px;font-size:12px;line-height:1.25;'
  + 'letter-spacing:0;text-transform:none;white-space:nowrap;color:var(--gold);background:var(--bg2);'
  + 'border:1px solid var(--border-bright);box-shadow:none;transform:none;pointer-events:auto';

/** This player's stakes in a ranked match; null for a casual match or a meta not read yet. */
function stakesTerms(meta: MatchMeta | null, viewer: Uid, floor: number | undefined): RankedTerms | null {
  return isRankedMeta(meta) ? termsOf(meta, viewer, floor) : null;
}

/**
 * What the line says to `viewer`: "Ranked · win +13 / lose −19", "Ranked · win +19 / lose 0"
 * just above the floor, "Ranked · Placement game: no rating change"; null for a casual match
 * or a meta not read yet.
 */
export function stakesLineText(meta: MatchMeta | null, viewer: Uid, floor: number | undefined): string | null {
  const terms = stakesTerms(meta, viewer, floor);
  return terms ? `Ranked · ${stakesOf(terms)}` : null;
}

/**
 * What the chip says, line by line: "±16" when a win and a loss move the rating as much, else the
 * win over the loss ("+13", "−19"; "0" just above the floor), and "±0" for a placement game, which
 * moves no rating ("Placement" has no room there). Null where the line says nothing.
 */
export function stakesChipText(meta: MatchMeta | null, viewer: Uid, floor: number | undefined): string[] | null {
  const terms = stakesTerms(meta, viewer, floor);
  if (!terms) return null;
  if (terms.placement) return ['±0'];
  if (terms.win === terms.lose) return [`±${terms.win}`];
  return [`+${terms.win}`, terms.lose === 0 ? '0' : `−${terms.lose}`];
}

/** Whether the screen is a touch screen, or as small as a phone, and a way to hear when that changes. */
export interface TouchScreen {
  matches(): boolean;
  /** A phone, which has no room for the line while the Ancients are picked. */
  small(): boolean;
  onChange(listener: () => void): () => void;
}

/** The last two are where the board is a phone's (GameScreen.ts, SMALL). */
const TOUCH = ['(pointer: coarse)', '(max-width: 600px)', '(max-height: 599px)'];
/** Where the Ancients to choose from fill the screen (mobile.css). */
const SMALL = ['(max-width: 720px)', '(max-height: 500px)'];

export function touchScreen(): TouchScreen {
  const queries = typeof matchMedia === 'function' ? [...TOUCH, ...SMALL].map((query) => matchMedia(query)) : [];
  return {
    matches: () => queries.slice(0, TOUCH.length).some((query) => query.matches),
    small: () => queries.slice(TOUCH.length).some((query) => query.matches),
    onChange(listener) {
      for (const query of queries) query.addEventListener('change', listener);
      return () => {
        for (const query of queries) query.removeEventListener('change', listener);
      };
    },
  };
}

/** The line for one match; `config` gives the rating floor (the page's /config by default), `touch` the kind of screen. */
export function mountStakesLine(
  ctx: { readonly client: MatchChromeContext['client']; readonly session: Pick<OnlineMatchSession, 'meta' | 'phase' | 'viewerUid'> },
  config: Pick<ConfigWatch, 'value' | 'subscribe'> = configOf(ctx.client),
  touch: TouchScreen = touchScreen(),
): MountedItem {
  const line = el('div', { attrs: { id: 'match-stakes', role: 'note', style: LINE_STYLE } });
  const chip = el('button', {
    attrs: { id: 'btn-match-stakes', type: 'button', style: CHIP_STYLE, 'aria-controls': 'match-stakes', 'aria-expanded': 'false', hidden: true },
    on: { click: () => showFor(STAKES_SHOWN_MS) },
  });
  const box = el('div', { class: 'match-stakes', attrs: { style: 'position:relative;pointer-events:none', hidden: true } }, chip, line);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let played = false;
  /** The whole line is shown (a touch screen folds it into the chip when not). */
  let open = true;
  let chipWords = '';

  /** The whole line, for `ms`; then the chip again (on a touch screen). */
  function showFor(ms: number): void {
    open = true;
    clearTimeout(timer);
    timer = setTimeout(() => {
      open = false;
      draw();
    }, ms);
    draw();
  }

  function draw(): void {
    const { session } = ctx;
    if (session.phase === 'playing' && !played) {
      played = true;
      showFor(STAKES_SHOWN_MS); // the first seconds of play; it draws
      return;
    }
    const floor = config.value.elo?.floor;
    const text = session.phase === 'ended' ? null : stakesLineText(session.meta(), session.viewerUid, floor);
    const words = text === null ? null : stakesChipText(session.meta(), session.viewerUid, floor);
    const onTouch = touch.matches();
    // A phone opens the line only for the start of play, or for a tap.
    const folded = onTouch && (!open || (timer === undefined && touch.small()));
    // Without stakes the line is hidden and empty, as it always was (the e2e suites read it so).
    box.hidden = text === null;
    line.hidden = text === null || folded;
    chip.hidden = text === null || !onTouch;
    if (line.textContent !== (text ?? '')) line.textContent = text ?? '';
    if (text === null || words === null) return;
    line.setAttribute('style', onTouch ? `${LINE_STYLE};${LINE_OVER_CHIP}` : LINE_STYLE);
    chip.style.visibility = folded ? 'visible' : 'hidden';
    chip.setAttribute('aria-expanded', String(!folded));
    chip.setAttribute('aria-label', text);
    if (words.join('\n') !== chipWords) {
      chipWords = words.join('\n');
      chip.replaceChildren(...words.map((part) => el('span', { attrs: { style: 'display:block' } }, part)));
    }
  }

  const offConfig = config.subscribe(draw);
  const offTouch = touch.onChange(draw);
  draw();
  return {
    el: box,
    update: draw,
    dispose() {
      clearTimeout(timer);
      offConfig();
      offTouch();
    },
  };
}
