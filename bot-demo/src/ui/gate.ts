// What a player still needs before they can write or add a friend: one line where that would be, and
// the button to the page where they can do something about it.

import '../styles/gate.css';
import type { ShellContext } from '../main';
import type { Missing } from '../net/account';
import { ENDS_SEARCH, isSearching } from '../net/matchmaking';
import { el, setText } from './dom';

/** Ids: `#btn-<name>-gate` and `#<name>-gate`. */
export function gateLine(ctx: ShellContext, name: string): { readonly el: HTMLElement; show(missing: Missing | null): void } {
  let missing: Missing | null = null;
  const button = el('button', {
    attrs: { id: `btn-${name}-gate`, type: 'button' },
    on: { click: () => { if (missing?.route) ctx.navigate(missing.route); } },
  });
  const text = el('p', { class: 'gate-text', attrs: { id: `${name}-gate` } });
  const gate = el('div', { class: 'gate' }, button, text);
  return {
    el: gate,
    show(now) {
      missing = now?.what === 'loading' ? null : now; // known in a moment
      gate.hidden = missing === null;
      if (!missing) return;
      setText(button, missing.route ? missing.text : null);
      setText(text, !missing.route ? missing.text : isSearching(ctx.mm.state()) ? ENDS_SEARCH : null);
    },
  };
}
