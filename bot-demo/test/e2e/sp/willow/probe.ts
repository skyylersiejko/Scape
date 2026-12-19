/**
 * What the player can see, read from the DOM only. `probePage` runs inside the
 * page (Playwright serialises it with toString()), so it must stay
 * self-contained: no imports, no helpers from outside its body.
 *
 * Selectors are the game's ids and classes as rendered on p0/base (src/main.ts,
 * and the game screen, src/screens/GameScreen.ts since Phase 1). If a refactor
 * renames one, update it here; the transcript format does not change.
 */

export interface CardView {
  /** data-id: an opaque handle used to click the card. Never written to transcripts. */
  id: string;
  /** data-def, e.g. 'landscape', 'pondus'. */
  def: string;
  /** Visible name (.card-name). */
  name: string;
  type: 'landscape' | 'being' | 'spell' | 'ancient' | 'unknown';
  exhausted: boolean;
  attacker: boolean;
  blocker: boolean;
  selected: boolean;
  onStack: boolean;
  sick: boolean;
  power: number | null;
  toughness: number | null;
  /** Damage marked on a being ("-N" in its stats row). */
  damage: number;
}

export interface HandCardView {
  id: string;
  def: string;
  name: string;
  type: CardView['type'];
  /** draggable="true": the game treats the card as playable right now. */
  interactive: boolean;
  /** Landscapes for a being ("🌿N"), Will-Power for a spell ("NWP"). */
  cost: number | null;
  power: number | null;
  toughness: number | null;
}

export interface SideView {
  wp: number | null;
  /** Hand and deck sizes from the info bar ("H:7 D:45"). */
  hand: number | null;
  deck: number | null;
  landscapes: CardView[];
  /** Beings on the battlefield, then beings still on the stack (onStack). */
  beings: CardView[];
  yard: number | null;
  /** Only shown for the player ("EXL: N"). */
  exile: number | null;
  ancient: CardView | null;
}

export interface StackEntryView {
  /** e.g. "Ignite" */
  card: string;
  /** 'bot' is the other player: Willow, or online the opponent, whose name the popup shows. */
  owner: 'you' | 'bot' | null;
  /** e.g. "ScapeBot", "your Pondus", or null without a target. */
  target: string | null;
  top: boolean;
}

export interface ButtonView {
  text: string;
  disabled: boolean;
}

export interface OverlayViews {
  turnPopup: { title: string } | null;
  win: { result: 'victory' | 'defeat' | 'unknown'; title: string; text: string } | null;
  damageChoice: { additive: number | null; multiplicative: number | null } | null;
  /** Ignite/Spike target picker (#target-overlay). */
  target: Array<{ target: string; text: string }> | null;
  /** Grow's "Choose New Ancient" (#ancient-choice-overlay). */
  ancientChoice: Array<{ def: string; name: string }> | null;
  waspPayment: { optionA: boolean; optionB: boolean } | null;
  waspDiscard: Array<{ id: string; name: string }> | null;
  ritualTarget: Array<{ target: string; text: string }> | null;
  /** Any other `.overlay` on screen: id (or class) and title. */
  other: Array<{ id: string; title: string }>;
}

export interface GameView {
  turn: 'you' | 'bot' | null;
  /** Center banner, e.g. "PLAY 1", "COMBAT · ATTACKERS". */
  phase: string;
  priority: 'you' | 'bot' | null;
  /** From "🌿 LANDSCAPES (n) · played/max". */
  landsPlayed: number | null;
  landsMax: number | null;
  you: SideView;
  bot: SideView;
  hand: HandCardView[];
  stack: StackEntryView[];
  /** Visible buttons with an id, anywhere in the game screen. */
  buttons: Record<string, ButtonView>;
  overlays: OverlayViews;
  timer: string | null;
  botThinking: boolean;
  /** The last (up to) six log lines the screen shows, without the "> " prefix. */
  log: string[];
}

export interface StartView {
  /** Text of the button that starts a game against Willow. */
  playButton: string | null;
  /** Label → value pairs of the Willow widget (Games, Win rate, ...), plus its footer lines. */
  willow: Record<string, string> | null;
}

export interface Snapshot {
  screen: 'start' | 'ancients' | 'game' | 'other';
  start: StartView | null;
  ancients: Array<{ def: string; name: string }> | null;
  game: GameView | null;
}

/** In-page probe. Self-contained on purpose (see the file comment). */
export function probePage(): Snapshot {
  const q = (sel: string, root: ParentNode = document): HTMLElement | null => root.querySelector<HTMLElement>(sel);
  const qa = (sel: string, root: ParentNode = document): HTMLElement[] => Array.from(root.querySelectorAll<HTMLElement>(sel));
  const text = (el: Element | null | undefined): string => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();
  const num = (s: string | null | undefined): number | null => {
    const m = /-?\d+/.exec(s ?? '');
    return m ? Number(m[0]) : null;
  };
  const visible = (el: HTMLElement): boolean => {
    if (!el.isConnected) return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    return el.getClientRects().length > 0;
  };
  const cardType = (el: HTMLElement): CardView['type'] => {
    for (const t of ['landscape', 'being', 'spell', 'ancient'] as const) if (el.classList.contains(`card-${t}`)) return t;
    return 'unknown';
  };
  const card = (el: HTMLElement): CardView => {
    const stats = q('.card-stats', el);
    let damage = 0;
    if (stats) {
      for (const s of qa('span', stats)) {
        const m = /^-(\d+)$/.exec(text(s));
        if (m) damage = Number(m[1]);
      }
    }
    return {
      id: el.dataset.id ?? '',
      def: el.dataset.def ?? '',
      name: text(q('.card-name', el)),
      type: cardType(el),
      exhausted: el.classList.contains('exhausted'),
      attacker: el.classList.contains('attacker'),
      blocker: el.classList.contains('blocker'),
      selected: el.classList.contains('selected'),
      onStack: el.classList.contains('on-stack'),
      sick: el.classList.contains('summoning-sick'),
      power: num(text(q('.card-power', el)) || null),
      toughness: num(text(q('.card-toughness', el)) || null),
      damage,
    };
  };

  const snap: Snapshot = { screen: 'other', start: null, ancients: null, game: null };

  const ancientCards = qa('.ancient-select-card');
  if (ancientCards.length > 0) {
    snap.screen = 'ancients';
    snap.ancients = ancientCards.map((el) => ({ def: el.dataset.id ?? '', name: text(q('.ancient-select-name', el)) }));
    return snap;
  }

  const gameRoot = q('.game-screen');
  if (gameRoot && q('.game-info-bar', gameRoot)) {
    snap.screen = 'game';
    const infoStats = qa('.game-info-bar .player-stats', gameRoot);
    const hd = (el: HTMLElement | undefined): [number | null, number | null] => {
      const m = /H:(\d+)\s+D:(\d+)/.exec(text(el));
      return m ? [Number(m[1]), Number(m[2])] : [null, null];
    };
    const [botHand, botDeck] = hd(infoStats[0]);
    const [myHand, myDeck] = hd(infoStats[1]);

    const opp = q('.opponent-area', gameRoot);
    const me = q('.player-area', gameRoot);
    const ancientOf = (area: HTMLElement | null): CardView | null => {
      const el = area ? q('.ancient-col .card', area) : null;
      return el ? card(el) : null;
    };
    const landsLabel = qa('.zone-label', gameRoot).map(text).find((t) => t.includes('LANDSCAPES (')) ?? '';
    const landsMatch = /·\s*(\d+)\/(\d+)/.exec(landsLabel);
    const exileMatch = /EXL:\s*(\d+)/.exec(text(me ? q('.player-side-col', me) : null));

    const buttons: Record<string, ButtonView> = {};
    for (const b of qa('button[id]', gameRoot)) {
      if (!visible(b)) continue;
      buttons[b.id] = { text: text(b), disabled: (b as HTMLButtonElement).disabled };
    }

    const turnLabel = q('.center-turn-label', gameRoot);
    const priorityEl = q('.game-info-bar .priority-mine, .game-info-bar .priority-bot', gameRoot);

    // "<card> (<owner>)": YOU for the player's own cards; BOT against Willow, the opponent's
    // name online (any name: the last parentheses, so a card name may hold some too).
    const stack: StackEntryView[] = qa('.stack-popup .stack-entry', gameRoot).map((el) => {
      const spans = qa('.stack-entry-info > span', el).map(text);
      const m = /^(.*) \(([^()]+)\)$/.exec(spans[1] ?? '');
      const target = spans[2] ? spans[2].replace(/^→\s*/, '') : null;
      return {
        card: m ? m[1] : (spans[1] ?? ''),
        owner: m ? (m[2] === 'YOU' ? 'you' : 'bot') : null,
        target,
        top: el.classList.contains('stack-top'),
      };
    });

    const overlayEl = (sel: string): HTMLElement | null => {
      const el = q(sel, gameRoot);
      return el && visible(el) ? el : null;
    };
    const known = new Set(['turn-popup-overlay', 'win-overlay', 'damage-choice-overlay', 'target-overlay',
      'ancient-choice-overlay', 'wasp-payment-overlay', 'wasp-discard-overlay', 'ritual-target-overlay',
      'final-blow-overlay']);
    const turnPopup = overlayEl('#turn-popup-overlay');
    const win = overlayEl('#win-overlay');
    const dmg = overlayEl('#damage-choice-overlay');
    const target = overlayEl('#target-overlay');
    const ancientChoice = overlayEl('#ancient-choice-overlay');
    const waspPay = overlayEl('#wasp-payment-overlay');
    const waspDiscard = overlayEl('#wasp-discard-overlay');
    const ritualTarget = overlayEl('#ritual-target-overlay');
    const winTitle = win ? text(q('.modal-title', win)) : '';
    const targets = (root: HTMLElement | null) => (root ? qa('.btn-target', root).map((b) => ({ target: b.dataset.target ?? '', text: text(b) })) : null);

    const overlays: OverlayViews = {
      turnPopup: turnPopup ? { title: text(q('.turn-popup-title', turnPopup)) } : null,
      win: win ? {
        result: /VICTORY/i.test(winTitle) ? 'victory' : /DEFEAT/i.test(winTitle) ? 'defeat' : 'unknown',
        title: winTitle,
        text: text(q('.modal p', win)),
      } : null,
      damageChoice: dmg ? {
        additive: num(/(\d+)\s*dmg/.exec(text(q('#btn-damage-additive', dmg)))?.[1]),
        multiplicative: num(/(\d+)\s*dmg/.exec(text(q('#btn-damage-multiplicative', dmg)))?.[1]),
      } : null,
      target: targets(target),
      ancientChoice: ancientChoice ? qa('.btn-ancient-choice', ancientChoice).map((b) => ({
        def: b.dataset.defid ?? '',
        name: (b.firstChild?.textContent ?? '').trim(),
      })) : null,
      waspPayment: waspPay ? {
        optionA: !(q('#btn-wasp-discard', waspPay) as HTMLButtonElement | null)?.disabled,
        optionB: !(q('#btn-wasp-extra', waspPay) as HTMLButtonElement | null)?.disabled,
      } : null,
      waspDiscard: waspDiscard ? qa('.wasp-discard-btn', waspDiscard).map((b) => ({
        id: b.dataset.id ?? '',
        name: text(qa('span', b)[1]).replace(/\s*\(.*\)$/, ''),
      })) : null,
      ritualTarget: targets(ritualTarget),
      other: qa('.overlay', gameRoot)
        .filter((el) => visible(el) && !known.has(el.id))
        .map((el) => ({ id: el.id || el.className, title: text(q('.modal-title', el)) })),
    };

    const timerEl = q('#priority-timer', gameRoot);
    const side = (area: HTMLElement | null, beingsSel: string, landsSel: string, yardSel: string, wpSel: string,
      hand: number | null, deck: number | null, exile: number | null): SideView => ({
      wp: num(text(q(wpSel, gameRoot))),
      hand,
      deck,
      landscapes: qa(`${landsSel} .card`, gameRoot).map(card),
      beings: qa(`${beingsSel} .card`, gameRoot).map(card),
      yard: num(text(q(yardSel, gameRoot))),
      exile,
      ancient: ancientOf(area),
    });

    snap.game = {
      turn: turnLabel?.classList.contains('turn-yours') ? 'you' : turnLabel?.classList.contains('turn-bot') ? 'bot' : null,
      phase: text(q('.center-phase-text', gameRoot)),
      priority: priorityEl?.classList.contains('priority-mine') ? 'you' : priorityEl ? 'bot' : null,
      landsPlayed: landsMatch ? Number(landsMatch[1]) : null,
      landsMax: landsMatch ? Number(landsMatch[2]) : null,
      you: side(me, ':is(#my-being-zone, #attack-zone)', '#my-landscapes', '#btn-my-yard', '.my-wp-circle .wp-value', myHand, myDeck,
        exileMatch ? Number(exileMatch[1]) : null),
      bot: side(opp, '#opp-being-zone', '#opp-landscapes', '#btn-opp-yard', '.opp-wp-circle .wp-value', botHand, botDeck, null),
      hand: qa('#hand-cards .hand-card', gameRoot).map((el) => {
        const base = card(el);
        const stats = text(q('.card-stats', el));
        const being = /🌿\s*(\d+)/.exec(stats);
        const spell = /(\d+)\s*WP/.exec(stats);
        return {
          id: base.id,
          def: base.def,
          name: base.name,
          type: base.type,
          interactive: el.getAttribute('draggable') === 'true',
          cost: being ? Number(being[1]) : spell ? Number(spell[1]) : null,
          power: base.power,
          toughness: base.toughness,
        };
      }),
      stack,
      buttons,
      overlays,
      timer: timerEl && visible(timerEl) ? text(timerEl) : null,
      botThinking: !!q('.bot-thinking', gameRoot),
      log: qa('#game-log .game-log-entry', gameRoot).map((el) => text(el).replace(/^>\s?/, '')),
    };
    return snap;
  }

  const willowWidget = q('#willow-widget');
  const playButton = q('#btn-play');
  if (playButton || willowWidget) {
    snap.screen = 'start';
    let willow: Record<string, string> | null = null;
    if (willowWidget) {
      willow = {};
      const labels = new Set(['Games', 'Win rate', 'Confidence', 'Size']);
      for (const row of qa('div', willowWidget)) {
        const spans = qa(':scope > span', row);
        if (spans.length === 2 && labels.has(text(spans[0]))) willow[text(spans[0])] = text(spans[1]);
      }
      const footer = qa('div', willowWidget).map(text).find((t) => /^\d+ patterns learned$/.test(t));
      if (footer) willow['Patterns learned'] = footer.replace(/\s*patterns learned$/, '');
      const lr = q('#lr-label', willowWidget);
      if (lr) willow['Learning Speed'] = text(lr);
    }
    snap.start = { playButton: playButton ? text(playButton) : null, willow };
  }
  return snap;
}
