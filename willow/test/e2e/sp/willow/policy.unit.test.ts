import { describe, expect, it } from 'vitest';
import { decide, newTurnMemory, type TurnMemory } from './policy.ts';
import type { CardView, GameView, HandCardView, OverlayViews, SideView } from './probe.ts';

let nextId = 0;

function being(name: string, power: number, toughness: number, extra: Partial<CardView> = {}): CardView {
  return {
    id: `id${++nextId}`, def: name.toLowerCase(), name, type: 'being', exhausted: false, attacker: false, blocker: false,
    selected: false, onStack: false, power, toughness, damage: 0, ...extra,
  };
}

function land(extra: Partial<CardView> = {}): CardView {
  return { ...being('Landscape', 0, 0), type: 'landscape', power: null, toughness: null, ...extra };
}

function inHand(name: string, type: HandCardView['type'], cost: number | null, extra: Partial<HandCardView> = {}): HandCardView {
  return { id: `h${++nextId}`, def: name.toLowerCase(), name, type, interactive: true, cost, power: null, toughness: null, ...extra };
}

function side(extra: Partial<SideView> = {}): SideView {
  return { wp: 25, hand: 5, deck: 50, landscapes: [], beings: [], yard: 0, exile: 0, ancient: null, ...extra };
}

const noOverlays: OverlayViews = {
  turnPopup: null, win: null, damageChoice: null, target: null, ancientChoice: null,
  waspPayment: null, waspDiscard: null, ritualTarget: null, stackPicks: null, told: null, other: [],
};

function view(extra: Partial<GameView> = {}): GameView {
  return {
    turn: 'you', phase: 'PLAY 1', priority: 'you', landsPlayed: 0, landsMax: 1,
    you: side(), them: side(), hand: [], stack: [], buttons: {}, overlays: noOverlays,
    timer: null, willowThinking: false, log: [], ...extra,
  };
}

const btn = (...ids: string[]) => Object.fromEntries(ids.map((id) => [id, { text: id, disabled: false }]));
const labels = (v: GameView, mem: TurnMemory = newTurnMemory()) => decide(v, mem).map((a) => a.label);

describe('the scripted player', () => {
  it('dismisses the turn popup before anything else', () => {
    const v = view({ overlays: { ...noOverlays, turnPopup: { title: 'YOUR TURN' } }, buttons: btn('btn-next-phase') });
    expect(labels(v)).toEqual(['dismiss the turn popup']);
  });

  it("reads a window that waits for its OK first, over the turn popup too: what the stack did, or Willow's Ancient", () => {
    const told = { id: 'stack-result-overlay', title: 'THE STACK RESOLVED' };
    const v = view({ overlays: { ...noOverlays, told, turnPopup: { title: 'YOUR TURN' } }, buttons: btn('btn-next-phase') });
    expect(decide(v, newTurnMemory()).map((a) => [a.key, a.label])).toEqual([['click #btn-told-ok', 'read "THE STACK RESOLVED"']]);
  });

  it('waits on the game-over screen', () => {
    expect(labels(view({ overlays: { ...noOverlays, win: { result: 'victory', title: 'VICTORY', text: '' } } }))).toEqual([]);
  });

  it('plays a landscape, then moves on, in play 1', () => {
    const v = view({ hand: [inHand('Pondus', 'being', 3), inHand('Landscape', 'landscape', null)], buttons: btn('btn-next-phase', 'btn-end-turn') });
    expect(labels(v)).toEqual(['play Landscape', 'next phase']);
  });

  it('summons the most expensive being it can pay for in play 2', () => {
    const v = view({
      phase: 'PLAY 2', landsPlayed: 1,
      you: side({ landscapes: [land(), land(), land(), land({ exhausted: true })] }),
      hand: [inHand('Merfolk', 'being', 2), inHand('Cephalodon', 'being', 4), inHand('Pondus', 'being', 3)],
      buttons: btn('btn-end-turn'),
    });
    expect(labels(v)).toEqual(['summon Pondus', 'end turn']);
  });

  it('aims Spike at the strongest Willow being it kills, and remembers the target', () => {
    const big = being('Shroon', 5, 5);
    const mid = being('Cephalodon', 4, 4);
    const v = view({ them: side({ beings: [big, mid] }), hand: [inHand('Spike', 'spell', 3)], landsMax: 0, buttons: btn('btn-next-phase') });
    const mem = newTurnMemory();
    const [cast] = decide(v, mem);
    expect(cast.label).toBe("cast Spike at Willow's Cephalodon");
    cast.remember?.(mem);
    expect(mem.pendingTarget).toEqual({ target: mid.id, label: "Willow's Cephalodon" });
    const picker = view({ overlays: { ...noOverlays, target: [{ target: 'opponent', text: 'Willow' }, { target: mid.id, text: 'Cephalodon' }] } });
    expect(decide(picker, mem)[0].selector).toBe(`#target-overlay .btn-target[data-target="${mid.id}"]`);
  });

  it('asked which card its Cancel takes, it takes the top one', () => {
    const picker = view({ overlays: { ...noOverlays, target: [{ target: 's3', text: "3 · Willow's Cancel" }, { target: 's2', text: '2 · your Cancel' }, { target: 's1', text: "1 · Willow's Spike" }] } });
    expect(decide(picker, newTurnMemory())[0].selector).toBe('#target-overlay .btn-target[data-target="s3"]');
  });

  it('with the stack opened out for its Cancel on the wide board, it takes the top card there', () => {
    const pile = view({ turn: 'them', buttons: btn('btn-pass-in-stack', 'btn-pass-priority'), hand: [inHand('Cancel', 'spell', 3)], overlays: { ...noOverlays, stackPicks: ['s3', 's2', 's1'] } });
    expect(decide(pile, newTurnMemory()).map((a) => [a.selector, a.label])).toEqual([
      ['.stack-col.is-choosing .stack-pick[data-cancel-at="s3"]', 'cancel the top card of the stack'],
    ]);
  });

  it("does not answer Willow's stack before the game asks (no action-bar Pass button yet)", () => {
    const stack = [{ card: 'Spike', owner: 'them' as const, target: 'your Pondus', top: true }];
    const early = view({ turn: 'them', stack, buttons: btn('btn-pass-in-stack'), hand: [inHand('Cancel', 'spell', 3)] });
    expect(labels(early)).toEqual([]);
    const asked = view({ turn: 'them', stack, buttons: btn('btn-pass-in-stack', 'btn-pass-priority'), hand: [inHand('Cancel', 'spell', 3)] });
    expect(labels(asked)).toEqual(["cast Cancel on Willow's Spike", "pass priority on Willow's Spike"]);
  });

  it('only passes on its own being', () => {
    const v = view({ stack: [{ card: 'Pondus', owner: 'you', target: null, top: true }], buttons: btn('btn-pass-priority') });
    expect(labels(v)).toEqual(['pass priority on my Pondus']);
  });

  it('takes the larger of additive and multiplicative damage', () => {
    const v = (additive: number, multiplicative: number) => view({ overlays: { ...noOverlays, damageChoice: { additive, multiplicative } } });
    expect(labels(v(8, 15))).toEqual(['multiplicative damage (15)']);
    expect(labels(v(5, 4))).toEqual(['additive damage (5)']);
    expect(labels(v(4, 4))).toEqual(['additive damage (4)']);
  });

  describe('blocking', () => {
    const blocking = (you: CardView[], attackers: CardView[], wp = 25) =>
      view({ turn: 'them', phase: 'COMBAT · BLOCKS', you: side({ wp, beings: you }), them: side({ beings: attackers }), buttons: btn('btn-done-blocks') });

    it('blocks with a being that survives, preferring one that also kills', () => {
      const wall = being('Cephalodon', 4, 4);
      const v = blocking([being('Insect', 1, 1), wall], [being('Merfolk', 2, 2, { attacker: true })]);
      expect(labels(v)).toEqual(['select Cephalodon to block', 'done blocking']);
    });

    it('trades evenly when nothing survives', () => {
      const v = blocking([being('Pondus', 3, 3)], [being('Shroon', 5, 5, { attacker: true }), being('Pondus', 3, 3, { attacker: true })]);
      expect(labels(v)).toEqual(['select Pondus to block', 'done blocking']);
    });

    it('chump-blocks only when the attack would be lethal', () => {
      const attackers = [being('Shroon', 5, 5, { attacker: true })];
      expect(labels(blocking([being('Insect', 1, 1)], attackers, 20))).toEqual(['done blocking']);
      expect(labels(blocking([being('Insect', 1, 1)], attackers, 5))).toEqual(['select Insect to block', 'done blocking']);
    });

    it('lets only flyers block a flyer', () => {
      const wasp = { ...being('Wasp', 2, 3, { attacker: true }), def: 'wasp' };
      expect(labels(blocking([being('Shroon', 5, 5)], [wasp]))).toEqual(['done blocking']);
    });

    it('clicks the attacker once its blocker is selected', () => {
      const wall = being('Cephalodon', 4, 4, { selected: true });
      const attacker = being('Merfolk', 2, 2, { attacker: true });
      const mem = newTurnMemory();
      mem.pendingBlock = { blocker: wall.id, attacker: attacker.id, label: "block Willow's Merfolk with Cephalodon" };
      const [assign] = decide(blocking([wall], [attacker]), mem);
      expect(assign.selector).toBe(`#opp-being-zone .card[data-id="${attacker.id}"]`);
      assign.remember?.(mem);
      expect(mem.blocks).toEqual({ [wall.id]: attacker.id });
      expect(mem.pendingBlock).toBeNull();
    });
  });

  it('attacks with every eligible being', () => {
    const ready = being('Pondus', 3, 3);
    const one = view({ phase: 'COMBAT · ATTACKERS', you: side({ beings: [ready, being('Merfolk', 2, 2, { exhausted: true })] }), buttons: btn('btn-attack-all', 'btn-done-attackers') });
    expect(labels(one)).toEqual(['attack with Pondus', 'done declaring attackers']);
    const two = view({ phase: 'COMBAT · ATTACKERS', you: side({ beings: [ready, being('Merfolk', 2, 2)] }), buttons: btn('btn-attack-all', 'btn-done-attackers') });
    expect(labels(two)).toEqual(['attack with all (2)', 'done declaring attackers']);
  });

  it('before the attackers it presses what the board offers: on to them, or a pass when nobody is left to attack', () => {
    expect(labels(view({ phase: 'COMBAT · PRE', buttons: btn('btn-next-phase') }))).toEqual(['enter the attackers step']);
    expect(labels(view({ phase: 'COMBAT · PRE', buttons: btn('btn-pass-priority') }))).toEqual(['pass priority with nobody to attack']);
  });

  it('passes before the damage, in either turn, and waits while the button is disabled', () => {
    // The wide board's button says only "Pass Priority": its line says the rest.
    const pass = (disabled: boolean) => ({ 'btn-pass-priority': { text: '[bolt] Pass Priority', disabled } });
    expect(labels(view({ phase: 'COMBAT · PRE-DAMAGE', buttons: pass(false) }))).toEqual(['pass priority before damage']);
    expect(labels(view({ phase: 'COMBAT · PRE-DAMAGE', turn: 'them', buttons: pass(false) }))).toEqual(['pass priority before damage']);
    expect(labels(view({ phase: 'COMBAT · PRE-DAMAGE', buttons: pass(true) }))).toEqual([]);
    const attack = view({ phase: 'COMBAT · ATTACKERS', you: side({ beings: [being('Pondus', 3, 3), being('Merfolk', 2, 2)] }), buttons: btn('btn-attack-all', 'btn-done-attackers') });
    expect(labels({ ...attack, buttons: { ...attack.buttons, 'btn-attack-all': { text: 'btn-attack-all', disabled: true } } })).toEqual(['done declaring attackers']);
  });

  it("casts Ignite before the damage at the strongest being of the fight that it kills, on either turn, and once a turn", () => {
    const attacker = being('Merfolk', 2, 2, { attacker: true });
    const hurt = being('Pondus', 3, 3, { attacker: true, damage: 1 });
    const bystander = being('Shroon', 5, 5, { damage: 4 });
    const v = view({
      turn: 'them', phase: 'COMBAT · PRE-DAMAGE', them: side({ beings: [attacker, hurt, bystander] }), buttons: btn('btn-pass-priority'),
      hand: [inHand('Spike', 'spell', 3), inHand('Ignite', 'spell', 2), inHand('Grow', 'spell', 3)],
    });
    const mem = newTurnMemory();
    const [cast, pass] = decide(v, mem);
    expect([cast.label, pass.label]).toEqual(["cast Ignite at Willow's Pondus before the damage", 'pass priority before damage']);
    cast.remember?.(mem);
    expect(mem.pendingTarget?.target).toBe(hurt.id);
    expect(labels(v, mem)).toEqual(['pass priority before damage']);
    // Nobody of the fight dies of it: the being at home is left alone.
    expect(labels({ ...v, them: side({ beings: [being('Pondus', 3, 3, { attacker: true }), bystander] }) })).toEqual(['pass priority before damage']);
    const mine = { ...v, turn: 'you' as const, them: side({ beings: [being('Merfolk', 2, 2, { blocker: true })] }) };
    expect(labels(mine)).toEqual(["cast Ignite at Willow's Merfolk before the damage", 'pass priority before damage']);
  });

  it("passes in every step of Willow's turn that stops for it, and casts nothing there", () => {
    const hand = [inHand('Ignite', 'spell', 2)];
    const them = side({ beings: [being('Merfolk', 2, 2)] });
    const at = (phase: string, extra: Partial<GameView> = {}) => labels(view({ turn: 'them', phase, hand, them, buttons: btn('btn-pass-priority'), ...extra }));
    expect(at('COMBAT · PRE')).toEqual(["pass priority before Willow's attackers"]);
    expect(at('COMBAT · ATTACKED')).toEqual(['pass priority after the attack is declared']);
    expect(at('END')).toEqual(["pass priority at the end of Willow's turn"]);
    expect(at('PLAY 1')).toEqual(['pass priority in play 1']);
    expect(at('COMBAT · AFTER')).toEqual(['pass priority after damage']);
    expect(at('END', { priority: 'them' })).toEqual([]);
    expect(at('END', { buttons: {} })).toEqual([]);
  });

  it('in its own turn it passes where auto-pass stopped in a step that only answers, and waits where the board offers no pass', () => {
    for (const [phase, when] of [['DRAW', 'in the draw step'], ['COMBAT · ATTACKED', 'after the attack is declared'], ['COMBAT · AFTER', 'after damage']]) {
      expect(labels(view({ phase, buttons: btn('btn-pass-priority') }))).toEqual([`pass priority ${when}`]);
      expect(labels(view({ phase, priority: 'them' }))).toEqual([]);
    }
  });

  it('waits through replenish', () => {
    expect(labels(view({ phase: 'REPLENISH', buttons: btn('btn-next-phase', 'btn-end-turn', 'btn-pass-priority') }))).toEqual([]);
  });
});
