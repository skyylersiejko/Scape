// decideOnline (duel.ts), the two-browser duel's online rules on top of the Willow suite's
// scripted player, for the final-blow popup (#final-blow-overlay, the owner's 0 WP rules,
// Thu 3 Dec 2026): shown only to the player at zero, it is answered with its strike
// (#final-blow-strike), or with Accept defeat (#final-blow-decline) when it offers none,
// before anything the policy would do; and for the message of what happened, which stands
// aside online. Pure: views built by hand, as policy.unit.test.ts does. The probe lists
// the popup as a known overlay, so it is never in `other`.
import { describe, expect, it } from 'vitest';
import { newTurnMemory } from '../sp/willow/policy.ts';
import type { GameView, HandCardView, OverlayViews, SideView, StackEntryView } from '../sp/willow/probe.ts';
import { decideOnline, finalBlowShown } from './duel.ts';

function side(extra: Partial<SideView> = {}): SideView {
  return { wp: 0, hand: 3, deck: 30, landscapes: [], beings: [], yard: 4, exile: 0, ancient: null, ...extra };
}

const noOverlays: OverlayViews = {
  turnPopup: null, win: null, damageChoice: null, target: null, ancientChoice: null,
  waspPayment: null, waspDiscard: null, ritualTarget: null, stackPicks: null, told: null, other: [],
};

function view(extra: Partial<GameView> = {}): GameView {
  return {
    turn: 'you', phase: 'PLAY 1', priority: 'you', landsPlayed: 0, landsMax: 1,
    you: side(), them: side({ wp: 2 }), hand: [], stack: [], buttons: {}, overlays: noOverlays,
    timer: null, willowThinking: false, log: [], ...extra,
  };
}

const button = (text: string, disabled = false) => ({ text, disabled });
/** The popup as the screen draws it: its strike (when it offers one) and Accept defeat. */
const POPUP = {
  'final-blow-strike': button('Final blow: harvest 1, cast Ignite'),
  'final-blow-decline': button('Accept defeat'),
};
const landscape: HandCardView = {
  id: 'h1', def: 'landscape', name: 'Landscape', type: 'landscape', interactive: true, cost: null, power: null, toughness: null,
};
const ignite: HandCardView = { ...landscape, id: 'h2', def: 'ignite', name: 'Ignite', type: 'spell', cost: 1 };
const blow = (owner: StackEntryView['owner']): StackEntryView => ({ card: 'Ignite', owner, target: null, top: true });
const keys = (v: GameView) => decideOnline(v, newTurnMemory()).map((a) => a.key);

describe("the duel's answer to the final-blow popup", () => {
  it("on the striker's own turn: the strike, and none of the policy's play-1 moves", () => {
    const v = view({ hand: [landscape, ignite], buttons: { ...POPUP, 'btn-next-phase': button('Next Phase') } });
    expect(keys(v)).toEqual(['click #final-blow-strike']);
  });

  it("on the opponent's turn: the strike, not the opponent-turn pass", () => {
    const v = view({ turn: 'them', phase: 'PLAY 2', buttons: { ...POPUP, 'btn-pass-priority': button('Pass Priority') } });
    expect(keys(v)).toEqual(['click #final-blow-strike']);
  });

  it('a popup that offers no strike (none drawn, or disabled): Accept defeat', () => {
    expect(keys(view({ buttons: { 'final-blow-decline': POPUP['final-blow-decline'] } }))).toEqual(['click #final-blow-decline']);
    const disabled = { ...POPUP, 'final-blow-strike': button('Final blow', true) };
    expect(keys(view({ buttons: disabled }))).toEqual(['click #final-blow-decline']);
  });

  it('a turn popup drawn with it: the answer first, then the dismiss, in case the turn popup lies on top', () => {
    const v = view({ buttons: POPUP, overlays: { ...noOverlays, turnPopup: { title: 'YOUR TURN' } } });
    expect(keys(v)).toEqual(['click #final-blow-strike', 'click #btn-turn-popup-okay']);
  });

  it('finalBlowShown reads the popup from its buttons, and the result screen wins over it', () => {
    expect(finalBlowShown(view({ buttons: POPUP }))).toBe(true);
    expect(finalBlowShown(view({ buttons: { 'final-blow-decline': POPUP['final-blow-decline'] } }))).toBe(true);
    expect(finalBlowShown(view({ buttons: { 'btn-pass-priority': button('Pass Priority') } }))).toBe(false);
    const over = view({ buttons: POPUP, overlays: { ...noOverlays, win: { result: 'defeat', title: 'DEFEAT', text: '' } } });
    expect(keys(over)).toEqual([]);
  });

  it('guard: after the strike, the striker passes on its own blow as on any stack', () => {
    const v = view({ stack: [blow('you')], buttons: { 'btn-pass-priority': button('Pass Priority'), 'btn-pass-in-stack': button('Pass Priority') } });
    expect(keys(v)).toEqual(['click #btn-pass-in-stack']);
  });

  it("guard: the striker's opponent, with priority over the blow, passes as on any stack (no popup on its page)", () => {
    const v = view({
      turn: 'them', you: side({ wp: 2 }), them: side({ wp: 0 }), stack: [blow('them')],
      buttons: { 'btn-pass-priority': button('Pass Priority'), 'btn-pass-in-stack': button('Pass Priority') },
    });
    expect(keys(v)).toEqual(['click #btn-pass-in-stack']);
  });

  it("guard: without the popup, a priority window on the opponent's turn is passed as before", () => {
    const v = view({ turn: 'them', phase: 'PLAY 2', buttons: { 'btn-pass-priority': button('Pass Priority') } });
    expect(keys(v)).toEqual(['click #btn-pass-priority']);
  });
});

describe('the message of what happened', () => {
  const told = { id: 'stack-result-overlay', title: 'THE STACK RESOLVED' };
  const next = { 'btn-next-phase': button('Next Phase') };

  it('is read before anything on the board', () => {
    expect(keys(view({ buttons: next, overlays: { ...noOverlays, told } }))).toEqual(['click #btn-told-ok']);
  });

  it('waits while a window lies over it: the new Ancient of a Grow, the turn popup, the final blow', () => {
    const over = (overlays: Partial<OverlayViews>, buttons: GameView['buttons'] = next) => keys(view({ buttons, overlays: { ...noOverlays, told, ...overlays } }));
    expect(over({ ancientChoice: [{ def: 'misty_isle', name: 'Misty Isle' }] })).toEqual(['click #ancient-choice-overlay .btn-ancient-choice[data-defid="misty_isle"]']);
    expect(over({ turnPopup: { title: 'YOUR TURN' } })).toEqual(['click #btn-turn-popup-okay']);
    expect(over({}, POPUP)).toEqual(['click #final-blow-strike']);
  });
});
