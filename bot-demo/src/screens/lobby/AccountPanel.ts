// What the player's account still needs: one line about it, and the button to #/account. A complete
// account needs nothing, and its page opens from the profile (ui/ProfileCard.ts).

import { accountOf, type Account } from '../../net/account';
import { el } from '../../ui/dom';
import { tile } from './boxes';
import type { LobbyPanel, LobbyPanelContext } from './panels';

const NEEDS = 'to play ranked, chat and add friends.';

/** null while the server has not answered, and when nothing is missing. */
function wordsFor(account: Account): { readonly text: string; readonly button: string } | null {
  switch (account.step) {
    case 'loading': case 'ready': return null;
    case 'guest': return account.signedOut
      ? { text: 'You were signed out. Sign in again to play with your account.', button: 'Sign in' }
      : { text: `You're a guest. Make an account to have a name of your own, and ${NEEDS}`, button: 'Create account or sign in' };
    case 'username': return { text: `Your account has no username yet. Choose one ${NEEDS}`, button: 'Choose a username' };
    case 'verify': return { text: `Open the link in our email ${NEEDS}`, button: 'Verify your email' };
    // Claiming the inbox takes a moment after every start. Only a refusal is worth telling.
    case 'inbox': return account.inbox === 'checking' ? null
      : { text: "Your email address can't be used for ranked, the chat and friends.", button: 'See why' };
  }
}

export const accountPanel: LobbyPanel = {
  id: 'account',
  place: 'play',
  order: 50,
  mount(ctx: LobbyPanelContext) {
    const account = accountOf(ctx);
    const text = el('p', { attrs: { id: 'lobby-account-text' } });
    const open = el('button', {
      attrs: { id: 'btn-lobby-account', type: 'button' },
      on: { click: () => ctx.navigate({ name: 'account' }) },
    });
    const panel = tile({ id: 'lobby-account', emblem: 'leaf', heading: 'Account', text, button: open });

    const update = () => {
      const words = wordsFor(account.state);
      panel.hidden = words === null;
      if (words) {
        const { phase } = ctx.mm.state();
        const searching = phase === 'joining' || phase === 'searching';
        text.textContent = searching ? `${words.text} Going there ends your search.` : words.text;
        open.textContent = words.button;
      }
    };
    return { el: panel, update, dispose: account.subscribe(update) };
  },
};
