// @vitest-environment happy-dom
// The Willow probe (sp/willow/probe.ts) reads the owner of each card on the stack from the stack
// popup's "<card> (<owner>)": YOU or the opponent's name, Willow's or another player's. A name the
// probe misses (reports/autopass.md) makes the scripted players of the online suites never cast a
// Cancel on the opponent's spell.
import { afterEach, describe, expect, it } from 'vitest';
import { probePage } from '../sp/willow/probe.ts';

/** The smallest game screen the probe reads as one, with a stack popup of `lines` (top first). */
function board(lines: string[]): void {
  const entries = lines.map((line, i) => `
    <div class="stack-entry ${i === 0 ? 'stack-top' : ''}">
      <div class="stack-entry-info"><span class="stack-badge">${lines.length - i}</span><span>${line}</span></div>
    </div>`).join('');
  document.body.innerHTML = `<div class="game-screen"><div class="game-info-bar"></div><div class="stack-popup">${entries}</div></div>`;
}
const stack = () => probePage().game?.stack.map(({ card, owner, top }) => ({ card, owner, top }));

afterEach(() => {
  document.body.innerHTML = '';
});

describe('the probe reads whose card is on the stack', () => {
  it('against Willow: YOU and her name', () => {
    board(['Cancel (YOU)', 'Ignite (Willow)']);
    expect(stack()).toEqual([
      { card: 'Cancel', owner: 'you', top: true },
      { card: 'Ignite', owner: 'them', top: false },
    ]);
  });

  it("online: the opponent's name, a guest's or a username, is the other player", () => {
    board(['Spike (Guest-4821)', 'Ignite (Wren_77)', 'Merfolk (YOU)']);
    expect(stack()).toEqual([
      { card: 'Spike', owner: 'them', top: true },
      { card: 'Ignite', owner: 'them', top: false },
      { card: 'Merfolk', owner: 'you', top: false },
    ]);
  });

  it('a card whose own name has parentheses keeps them', () => {
    board(['Evolved (5/3) (Juno)', 'Evolved (4/2) (YOU)']);
    expect(stack()).toEqual([
      { card: 'Evolved (5/3)', owner: 'them', top: true },
      { card: 'Evolved (4/2)', owner: 'you', top: false },
    ]);
  });

  it('a line without an owner has none', () => {
    board(['Ignite']);
    expect(stack()).toEqual([{ card: 'Ignite', owner: null, top: true }]);
  });
});
