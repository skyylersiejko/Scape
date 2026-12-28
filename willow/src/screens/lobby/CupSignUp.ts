// Signing up for the Saturday Cup, in the cup's tab and in its box on the Play tab: how many have, which
// everybody sees, and "Sign up", or "You're in" with the way back. What stands in a player's way, an
// account for a guest, is said in the button's place (ui/gate.ts). Nobody has to sign up in order to
// play, and it says so. Read only while it is on screen (net/cupSignUp.ts).

import { LOADING, watchMissing, type Missing } from '../../net/account';
import { cupOf } from '../../net/cup';
import { CUP_SIGN_UP_GAP_MS } from '../../net/contract';
import { cupSignUpOf, type SignUpProblem } from '../../net/cupSignUp';
import { cupClock, cupDay } from '../../ui/cup';
import { el } from '../../ui/dom';
import { gateLine } from '../../ui/gate';
import type { MountedItem } from '../match/chrome';
import type { LobbyPanelContext } from './panels';

export const SIGN_UP_TEXT = {
  /** The hours of one cup are over, so it is about the one after it. */
  next: (day: string) => `Next cup: ${day}`,
  loading: '…',
  count: (n: number) => (n === 0 ? 'Nobody has signed up yet' : `${n} ${n === 1 ? 'player' : 'players'} signed up`),
  signUp: 'Sign up',
  why: "You don't have to: every ranked game in the cup's hours counts.",
  isIn: "You're in",
  takeBack: 'Take it back',
  unanswered: 'No answer yet. Keep the game open until the connection is back',
  problem: {
    offline: 'No connection. Try again when it is back',
    early: 'You can sign up again in a minute',
    refused: "That didn't work. Try again",
  } satisfies Record<SignUpProblem, string>,
} as const;

/** A line that is gone while it has nothing to say. */
export function line(node: HTMLElement, text: string): void {
  node.textContent = text;
  node.hidden = text === '';
}

/** `id` begins the ids of its parts: it is on the page twice. */
export function cupSignUp(ctx: LobbyPanelContext, id: string): MountedItem {
  const cup = cupOf(ctx);
  const signUp = cupSignUpOf(ctx);
  let missing: Missing | null = LOADING;
  let problem: SignUpProblem | null = null;
  /** What it was about: the cup, and whether the player was in. */
  let problemOf = '';
  let forget: ReturnType<typeof setTimeout> | undefined;
  let off: (() => void) | null = null;

  const day = el('p', { attrs: { id: `${id}-day` } });
  const count = el('p', { class: 'cup-count', attrs: { id: `${id}-count` } });
  const button = (name: string, to: boolean, text: string, color: string) => el('button', {
    class: ['btn-flat', color],
    attrs: { id: `btn-${id}-${name}`, type: 'button' },
    on: { click: (event) => void change(to, event.detail === 0) },
  }, text);
  const join = button('sign-up', true, SIGN_UP_TEXT.signUp, 'btn-gold');
  const back = button('take-back', false, SIGN_UP_TEXT.takeBack, 'cup-back');
  const isIn = el('p', { class: 'cup-is-in', attrs: { id: `${id}-is-in`, role: 'status' } });
  const inRow = el('div', { class: 'cup-in' }, isIn, back);
  const gate = gateLine(ctx, id);
  const note = el('p', { class: 'cup-sign-up-note', attrs: { id: `${id}-sign-up-note`, role: 'status' } });
  const row = el('div', { class: 'cup-sign-up', attrs: { id: `${id}-sign-up` } },
    day, count, join, inRow, gate.el, note);

  const about = () => `${signUp.cup?.k} ${signUp.isIn}`;

  async function change(to: boolean, byKeyboard: boolean): Promise<void> {
    say(null);
    say(await signUp.change(to));
    draw();
    // While it was on its way the button could not be pressed, and lost the focus. Once it is done the other one is in its place.
    if (byKeyboard) ((problem === null) === to ? back : join).focus();
  }

  function say(next: SignUpProblem | null): void {
    clearTimeout(forget);
    problem = next;
    problemOf = about();
    if (next === 'early') forget = setTimeout(() => { say(null); draw(); }, CUP_SIGN_UP_GAP_MS);
  }

  function draw(): void {
    if (!ctx.visible) return;
    row.toggleAttribute('data-unfinished', signUp.unanswered); // no restart for an update (ui/UpdateBar.ts)
    row.hidden = signUp.cup === null;
    if (signUp.cup === null) return;
    if ((problem === 'offline' && ctx.presence.isConnected()) || problemOf !== about()) say(null); // no longer true
    const { k } = signUp.cup;
    const hasPoints = cup.now.begun?.k === k && Boolean(cup.mine);
    line(day, cupClock(cup.now, ctx.serverNow())?.state === 'closing' ? SIGN_UP_TEXT.next(cupDay(signUp.cup)) : '');
    count.textContent = signUp.count === null ? SIGN_UP_TEXT.loading : SIGN_UP_TEXT.count(signUp.count);
    const isLoading = missing?.what === 'loading' || (missing === null && signUp.isIn === null);
    join.hidden = signUp.isIn === true || (missing !== null && !isLoading);
    join.disabled = signUp.busy || isLoading;
    line(isIn, signUp.isIn === true ? SIGN_UP_TEXT.isIn : '');
    inRow.hidden = isIn.hidden;
    back.hidden = signUp.isIn !== true || hasPoints;
    back.disabled = signUp.busy;
    gate.show(signUp.isIn === true ? null : missing);
    line(note, signUp.unanswered ? SIGN_UP_TEXT.unanswered : problem !== null ? SIGN_UP_TEXT.problem[problem] : join.hidden ? '' : SIGN_UP_TEXT.why);
  }

  function update(): void {
    if (ctx.visible) off ??= signUp.subscribe(draw);
    else {
      off?.();
      off = null;
      say(null);
    }
    draw();
  }
  const offs = [
    watchMissing(ctx, 'cup', (next) => {
      missing = next;
      draw();
    }),
    cup.subscribe(draw), // the player's points
  ];
  update();
  return {
    el: row,
    update,
    dispose() {
      for (const stop of offs) stop();
      off?.();
      clearTimeout(forget);
    },
  };
}
