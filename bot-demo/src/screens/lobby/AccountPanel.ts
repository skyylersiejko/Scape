// The account in the lobby: one line about who the player is and what is still missing, and the
// button to #/account, which nothing else links to.
//
// It also keeps the lobby's "You are …" true. LobbyScreen writes it once, with the name the page
// signed in with, and a guest who makes an account gets a username while the page is open.

import '../../styles/account.css';
import { accountOf, type Account } from '../../net/account';
import { el } from '../../ui/dom';
import type { LobbyPanel, LobbyPanelContext } from './panels';

const NEEDS = 'to play ranked, chat and add friends.';

/** null while the server has not answered: then there is nothing to say yet. */
function wordsFor(account: Account): { readonly text: string; readonly button: string } | null {
  // Claiming the inbox takes a moment after every start. Only a refusal is worth telling.
  const step = account.step === 'inbox' && account.inbox === 'checking' ? 'ready' : account.step;
  switch (step) {
    case 'loading': return null;
    case 'guest': return account.signedOut
      ? { text: 'You were signed out. Sign in again to play with your account.', button: 'Sign in' }
      : { text: `You're a guest. Make an account to have a name of your own, and ${NEEDS}`, button: 'Create account or sign in' };
    case 'username': return { text: `Your account has no username yet. Choose one ${NEEDS}`, button: 'Choose a username' };
    case 'verify': return { text: `Open the link in our email ${NEEDS}`, button: 'Verify your email' };
    case 'inbox': return { text: "Your email address can't be used for ranked, the chat and friends.", button: 'See why' };
    case 'ready': return { text: `You're signed in as ${account.username}.`, button: 'Account' };
  }
}

export const accountPanel: LobbyPanel = {
  id: 'account',
  tab: 'play',
  order: 50,
  mount(ctx: LobbyPanelContext) {
    const account = accountOf(ctx);
    const text = el('p', { class: 'account-panel-text', attrs: { id: 'lobby-account-text' } });
    const open = el('button', {
      attrs: { id: 'btn-lobby-account', type: 'button' },
      on: { click: () => ctx.navigate({ name: 'account' }) },
    });
    const panel = el('section', { class: 'lobby-panel account-panel', attrs: { 'aria-labelledby': 'lobby-account-heading' } },
      el('h2', { class: 'lobby-panel-header', attrs: { id: 'lobby-account-heading' } }, 'Account'),
      el('div', { class: 'lobby-panel-content' }, text, open));

    const update = () => {
      const words = wordsFor(account.state);
      panel.hidden = words === null;
      if (words) {
        const { phase } = ctx.mm.state();
        const searching = phase === 'joining' || phase === 'searching';
        text.textContent = searching ? `${words.text} Going there ends your search.` : words.text;
        open.textContent = words.button;
      }
      const you = panel.closest('#lobby-screen')?.querySelector('#lobby-you');
      if (you) you.textContent = `You are ${account.state.username ?? ctx.presence.name}`;
    };
    queueMicrotask(update); // the lobby has placed the panel by then, and its own line is in reach
    return { el: panel, update, dispose: account.subscribe(update) };
  },
};
