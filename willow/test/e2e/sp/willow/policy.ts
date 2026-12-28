import type { CardView, GameView, HandCardView } from './probe.ts';

/**
 * A scripted, deterministic human for Play vs Willow. It decides only from what
 * the screen shows (a GameView), so with seeded randomness and the paused clock
 * every run makes the same moves.
 *
 * Plan of a turn, chosen to reach every screen the seam refactor touches:
 *  - play 1: use the Ancient once (Nest of Swarm), play landscapes up to the
 *    limit, cast Spike/Ignite at a Willow being they kill (or at Willow when
 *    lethal) and Grow while healthy; then Next Phase;
 *  - combat: enter combat and the attackers step, attack with every eligible
 *    being (the "Attack with All" button for two or more), pick the larger of
 *    additive and multiplicative damage, and in the last answers before it cast
 *    Ignite at a being of the fight that it kills, else pass;
 *  - play 2: summon beings, most expensive first (Wasp through its payment
 *    modal), so they stay untapped to block; sacrifice a landscape when low on
 *    Will-Power; then End Turn;
 *  - Willow's turn: answer a Willow spell with Cancel while healthy, otherwise
 *    pass; block with a being that survives the attacker, else with one that
 *    dies but kills an attacker at least as strong (an even trade), and
 *    chump-block only when the attack would be lethal; the same Ignite before
 *    the damage; pass in every other step that stops for it.
 *
 * Changing any decision changes the recorded games: bump POLICY_VERSION and
 * re-record the golden transcript.
 */
export const POLICY_VERSION = 'willow-human/3';

export interface Action {
  /** Identity for the driver's "already tried in this exact screen state" guard. */
  key: string;
  /** What the player did, in words; goes into the transcript (no card ids). */
  label: string;
  selector: string;
  how: 'click' | 'rightclick';
  /** Clicked at once after `selector`, in what that opened: an item of the card's box, which a right click opens (on an Ancient a click). */
  then?: string;
  /** Applied to the turn memory after the action is performed. */
  remember?: (mem: TurnMemory) => void;
}

export interface TurnMemory {
  /** Target to choose when the Ignite/Spike target picker opens. */
  pendingTarget: { target: string; label: string } | null;
  /** A blocker was selected and still needs its attacker clicked. */
  pendingBlock: { blocker: string; attacker: string; label: string } | null;
  /** Blocks assigned this turn: blocker id → attacker id. */
  blocks: Record<string, string>;
  /** Spells cast this turn, by card def. */
  cast: Record<string, number>;
  usedAncient: boolean;
  sacrificed: number;
}

export function newTurnMemory(): TurnMemory {
  return { pendingTarget: null, pendingBlock: null, blocks: {}, cast: {}, usedAncient: false, sacrificed: 0 };
}

export interface PolicyOptions {
  /** Ancient picked when Grow asks for a new one. */
  regrowAncient: string;
}

export const DEFAULT_POLICY_OPTIONS: PolicyOptions = { regrowAncient: 'nest_of_swarm' };

/** Beings with flying (only flyers can block them). */
const FLYERS = new Set(['wasp', 'flyer_token']);
/** Ancients the policy uses: their ability needs no target or modal. */
const SIMPLE_ANCIENTS = new Set(['nest_of_swarm']);

const WP_FOR_CANCEL = 8;
const WP_FOR_SPIKE = 10;
const WP_FOR_IGNITE = 5;
const WP_FOR_GROW = 14;
const WP_FOR_SACRIFICE = 5;

function click(selector: string, label: string, key = `click ${selector}`, remember?: Action['remember']): Action {
  return { key, label, selector, how: 'click', remember };
}

function button(v: GameView, id: string, label: string): Action[] {
  const b = v.buttons[id];
  return b && !b.disabled ? [click(`#${id}`, label)] : [];
}

const health = (c: CardView): number => (c.toughness ?? 0) - c.damage;
const power = (c: CardView | HandCardView): number => c.power ?? 0;
const byPowerDesc = <T extends CardView>(a: T, b: T): number => power(b) - power(a);

function handCard(c: HandCardView, label: string, remember?: Action['remember']): Action {
  return click(`#hand-cards .hand-card[data-id="${c.id}"]`, label, `hand ${c.id}`, remember);
}

function myBeing(c: CardView, label: string, remember?: Action['remember']): Action {
  return click(`#my-being-zone .card[data-id="${c.id}"]`, label, `mine ${c.id}`, remember);
}

function oppBeing(c: CardView, label: string, remember?: Action['remember']): Action {
  return click(`#opp-being-zone .card[data-id="${c.id}"]`, label, `theirs ${c.id}`, remember);
}

/** The strongest Willow being a spell of `damage` kills, of those that `among` takes; ties keep screen order. */
function killable(v: GameView, damage: number, among: (b: CardView) => boolean = () => true): CardView | undefined {
  return v.them.beings.filter((b) => !b.onStack && health(b) <= damage && among(b)).sort(byPowerDesc)[0];
}

/** The spells to cast now; with `fighting` the last answers before the damage: only an Ignite, and only at a being of the fight or at Willow. */
function spellActions(v: GameView, mem: TurnMemory, fighting = false): Action[] {
  const wp = v.you.wp ?? 0;
  const willowWp = v.them.wp ?? 99;
  const out: Action[] = [];
  const once = (def: string) => (mem.cast[def] ?? 0) === 0;
  const castOnce = (def: string, extra?: (m: TurnMemory) => void) => (m: TurnMemory) => {
    m.cast[def] = (m.cast[def] ?? 0) + 1;
    extra?.(m);
  };
  for (const c of v.hand) {
    if (c.type !== 'spell' || !once(c.def) || (fighting && c.def !== 'ignite')) continue;
    const cost = c.cost ?? 0;
    if (c.def === 'spike' || c.def === 'ignite') {
      const damage = c.def === 'spike' ? 4 : 2;
      if (wp < (c.def === 'spike' ? WP_FOR_SPIKE : WP_FOR_IGNITE) || wp <= cost) continue;
      const victim = killable(v, damage, (b) => !fighting || b.attacker || b.blocker);
      const target = victim
        ? { target: victim.id, label: `Willow's ${victim.name}` }
        : willowWp <= damage ? { target: 'opponent', label: 'Willow' } : null;
      if (!target) continue;
      out.push(handCard(c, `cast ${c.name} at ${target.label}${fighting ? ' before the damage' : ''}`, castOnce(c.def, (m) => { m.pendingTarget = target; })));
    } else if (c.def === 'grow') {
      if (wp < WP_FOR_GROW) continue;
      out.push(handCard(c, `cast ${c.name}`, castOnce(c.def)));
    }
  }
  return out;
}

function landscapeAction(v: GameView): Action[] {
  if ((v.landsPlayed ?? 0) >= (v.landsMax ?? 0)) return [];
  const land = v.hand.find((c) => c.type === 'landscape');
  return land ? [handCard(land, 'play Landscape')] : [];
}

function beingActions(v: GameView): Action[] {
  const untapped = v.you.landscapes.filter((c) => !c.exhausted).length;
  const affordable = v.hand
    .filter((c) => c.type === 'being' && c.cost !== null)
    .filter((c) => (c.def === 'wasp' ? untapped >= 3 || (untapped >= 2 && v.hand.length >= 2) : (c.cost ?? 99) <= untapped))
    .sort((a, b) => (b.cost ?? 0) - (a.cost ?? 0));
  return affordable.slice(0, 1).map((c) => handCard(c, `summon ${c.name}`));
}

function ancientActions(v: GameView, mem: TurnMemory): Action[] {
  const a = v.you.ancient;
  if (!a || a.exhausted || mem.usedAncient || !SIMPLE_ANCIENTS.has(a.def)) return [];
  return [{
    key: `ancient ${a.id}`,
    label: `use Ancient ${a.name}`,
    selector: `.player-area .ancient-col .card[data-id="${a.id}"]`,
    how: 'click',
    then: '#card-sheet .card-sheet-item[data-item="use-ancient"]',
    remember: (m) => { m.usedAncient = true; },
  }];
}

function sacrificeActions(v: GameView, mem: TurnMemory): Action[] {
  const wp = v.you.wp ?? 0;
  if (wp > WP_FOR_SACRIFICE || mem.sacrificed > 0 || v.you.landscapes.length < 3) return [];
  const land = v.you.landscapes.find((c) => c.exhausted) ?? v.you.landscapes[0];
  return [{
    key: `sacrifice ${land.id}`,
    label: 'sacrifice a Landscape for 1 Will-Power',
    selector: `#my-landscapes .card[data-id="${land.id}"]`,
    how: 'rightclick',
    then: '#card-sheet .card-sheet-item[data-item="sacrifice-landscape"]',
    remember: (m) => { m.sacrificed++; },
  }];
}

function attackActions(v: GameView): Action[] {
  const eligible = v.you.beings.filter((b) => !b.onStack && !b.attacker && !b.exhausted);
  const out: Action[] = [];
  if (eligible.length >= 2) out.push(...button(v, 'btn-attack-all', `attack with all (${eligible.length})`));
  else if (eligible.length === 1) out.push(myBeing(eligible[0], `attack with ${eligible[0].name}`));
  out.push(...button(v, 'btn-done-attackers', 'done declaring attackers'));
  return out;
}

/** Next block to assign during Willow's attack, or null when done. */
function planBlock(v: GameView, mem: TurnMemory): { blocker: CardView; attacker: CardView } | null {
  const taken = new Set(Object.keys(mem.blocks));
  const blocked = new Set(Object.values(mem.blocks));
  const free = v.you.beings.filter((b) => !b.onStack && !b.exhausted && !b.blocker && !taken.has(b.id));
  const open = v.them.beings.filter((a) => a.attacker && !blocked.has(a.id)).sort(byPowerDesc);
  const powers = open.map(power).filter((p) => p > 0);
  const threat = Math.max(powers.reduce((s, p) => s + p, 0), powers.length ? powers.reduce((s, p) => s * p, 1) : 0);
  const lethal = threat >= (v.you.wp ?? 0);
  for (const attacker of open) {
    const legal = free.filter((b) => !FLYERS.has(attacker.def) || FLYERS.has(b.def));
    const kills = (b: CardView) => power(b) >= health(attacker);
    // 1) a blocker that survives (one that also kills first, then the strongest);
    const survivors = legal.filter((b) => health(b) > power(attacker));
    const safe = [...survivors].sort((a, b) => Number(kills(b)) - Number(kills(a)) || power(b) - power(a))[0];
    if (safe) return { blocker: safe, attacker };
    // 2) an even-or-better trade: it dies but kills an attacker at least as strong;
    const trade = legal.filter((b) => kills(b) && power(b) <= power(attacker)).sort((a, b) => power(a) - power(b))[0];
    if (trade) return { blocker: trade, attacker };
    // 3) a chump block when the attack would otherwise be lethal.
    if (lethal && legal.length > 0) {
      const chump = [...legal].sort((a, b) => power(a) - power(b))[0];
      return { blocker: chump, attacker };
    }
  }
  return null;
}

function blockActions(v: GameView, mem: TurnMemory): Action[] {
  const done = button(v, 'btn-done-blocks', 'done blocking');
  const pending = mem.pendingBlock;
  if (pending) {
    const blocker = v.you.beings.find((b) => b.id === pending.blocker && b.selected);
    const attacker = v.them.beings.find((a) => a.id === pending.attacker);
    if (blocker && attacker) {
      return [oppBeing(attacker, pending.label, (m) => {
        m.blocks[pending.blocker] = pending.attacker;
        m.pendingBlock = null;
      }), ...done];
    }
  }
  const plan = planBlock(v, mem);
  if (plan) {
    const label = `block Willow's ${plan.attacker.name} with ${plan.blocker.name}`;
    return [myBeing(plan.blocker, `select ${plan.blocker.name} to block`, (m) => {
      m.pendingBlock = { blocker: plan.blocker.id, attacker: plan.attacker.id, label };
    }), ...done];
  }
  return done;
}

/**
 * A stack window the game is actually waiting on: the action bar's Pass Priority
 * button is up (on Willow's turn it only appears while the stack loop waits for
 * the player). The stack popup's own pass button shows earlier, during Willow's
 * 400 ms pause after playing a card; answering there races Willow's loop, which
 * a person reading the screen would not do.
 */
function stackActions(v: GameView): Action[] {
  if (!v.buttons['btn-pass-priority']) return [];
  const top = v.stack.find((e) => e.top) ?? v.stack[v.stack.length - 1];
  const out: Action[] = [];
  const wp = v.you.wp ?? 0;
  const cancel = v.hand.find((c) => c.def === 'cancel');
  if (top && top.owner === 'them' && cancel && wp >= WP_FOR_CANCEL && /^(Ignite|Spike|Grow|Cancel)$/.test(top.card)) {
    out.push(handCard(cancel, `cast Cancel on Willow's ${top.card}`));
  }
  const what = top ? `${top.owner === 'you' ? 'my' : "Willow's"} ${top.card}` : 'the stack';
  if (v.buttons['btn-pass-in-stack']) out.push(...button(v, 'btn-pass-in-stack', `pass priority on ${what}`));
  else out.push(...button(v, 'btn-pass-priority', `pass priority on ${what}`));
  return out;
}

/** When a pass without a card on the stack comes, by the board's step. */
const WHEN: Readonly<Record<string, string>> = {
  DRAW: 'in the draw step',
  'PLAY 1': 'in play 1',
  'COMBAT · PRE': "before Willow's attackers",
  'COMBAT · ATTACKED': 'after the attack is declared',
  'COMBAT · PRE-DAMAGE': 'before damage',
  'COMBAT · AFTER': 'after damage',
  'PLAY 2': 'in play 2',
  END: "at the end of Willow's turn",
};
/** The steps of their own turn in which a player only answers: auto-pass goes on by itself there, but for what waiting would lose. */
const OWN_WINDOWS: ReadonlySet<string> = new Set(['DRAW', 'COMBAT · ATTACKED', 'COMBAT · PRE-DAMAGE', 'COMBAT · AFTER']);

/**
 * Candidate actions for the current screen, best first. The driver performs the
 * first one not already tried in this exact state; an empty list means "wait".
 */
export function decide(v: GameView, mem: TurnMemory, opts: PolicyOptions = DEFAULT_POLICY_OPTIONS): Action[] {
  const o = v.overlays;
  if (o.win) return [];
  // Over everything until it is read: what the stack did, or the other player's Ancient.
  if (o.told) return [click('#btn-told-ok', `read "${o.told.title}"`)];
  if (o.turnPopup) return [click('#btn-turn-popup-okay', 'dismiss the turn popup')];
  if (o.ancientChoice && o.ancientChoice.length > 0) {
    const pick = o.ancientChoice.find((a) => a.def === opts.regrowAncient) ?? o.ancientChoice[0];
    return [click(`#ancient-choice-overlay .btn-ancient-choice[data-defid="${pick.def}"]`, `choose new Ancient ${pick.name}`)];
  }
  if (o.target && o.target.length > 0) {
    const want = mem.pendingTarget;
    const offered = (target: string) => o.target!.some((t) => t.target === target);
    // With two of Willow's cards on the stack a Cancel asks which one: the top one, the one it was cast for.
    const pick = want && offered(want.target) ? want
      : offered('opponent') ? { target: 'opponent', label: 'Willow' }
        : { target: o.target[0].target, label: o.target[0].text };
    return [click(`#target-overlay .btn-target[data-target="${pick.target}"]`, `target ${pick.label}`,
      `target ${pick.target}`, (m) => { m.pendingTarget = null; })];
  }
  // On the wide board a Cancel with two or more cards to take opens out the stack: the top one, the one it was cast for.
  if (o.stackPicks && o.stackPicks.length > 0) {
    return [click(`.stack-col.is-choosing .stack-pick[data-cancel-at="${o.stackPicks[0]}"]`, 'cancel the top card of the stack')];
  }
  if (o.waspPayment) {
    if (o.waspPayment.optionB) return [click('#btn-wasp-extra', 'pay for Wasp with 3 landscapes')];
    if (o.waspPayment.optionA) return [click('#btn-wasp-discard', 'pay for Wasp with 2 landscapes and a discard')];
    return [click('#btn-wasp-cancel', 'cancel the Wasp')];
  }
  if (o.waspDiscard && o.waspDiscard.length > 0) {
    const pick = o.waspDiscard.find((c) => c.name === 'Landscape') ?? o.waspDiscard[o.waspDiscard.length - 1];
    return [click(`#wasp-discard-overlay .wasp-discard-btn[data-id="${pick.id}"]`, `discard ${pick.name} for the Wasp`)];
  }
  if (o.damageChoice) {
    const add = o.damageChoice.additive ?? 0;
    const mul = o.damageChoice.multiplicative ?? 0;
    return mul > add
      ? [click('#btn-damage-multiplicative', `multiplicative damage (${mul})`)]
      : [click('#btn-damage-additive', `additive damage (${add})`)];
  }
  if (o.ritualTarget && o.ritualTarget.length > 0) {
    return [click('#ritual-target-overlay .btn-target[data-target="opponent"]', 'ritual target Willow')];
  }
  if (o.other.length > 0) return [];

  if (v.buttons['btn-done-blocks']) return blockActions(v, mem);
  const mine = v.priority === 'you';
  if (v.stack.length > 0) return mine ? stackActions(v) : [];
  const fighting = v.phase === 'COMBAT · PRE-DAMAGE';
  if (mine && v.buttons['btn-pass-priority'] && (v.turn === 'them' || OWN_WINDOWS.has(v.phase))) {
    return [...(fighting ? spellActions(v, mem, true) : []), ...button(v, 'btn-pass-priority', `pass priority ${WHEN[v.phase] ?? `in ${v.phase}`}`)];
  }
  if (v.turn !== 'you' || !mine) return [];

  switch (v.phase) {
    case 'PLAY 1':
      return [...ancientActions(v, mem), ...landscapeAction(v), ...spellActions(v, mem),
        ...button(v, 'btn-next-phase', 'next phase')];
    case 'PLAY 2':
      return [...landscapeAction(v), ...beingActions(v), ...sacrificeActions(v, mem),
        ...button(v, 'btn-end-turn', 'end turn')];
    case 'COMBAT · NONE':
      return button(v, 'btn-next-phase', 'enter combat');
    case 'COMBAT · PRE':
      // With nobody left to attack the board offers a plain pass instead.
      return [...button(v, 'btn-next-phase', 'enter the attackers step'), ...button(v, 'btn-pass-priority', 'pass priority with nobody to attack')];
    case 'COMBAT · ATTACKERS':
      return attackActions(v);
    default:
      return [];
  }
}
