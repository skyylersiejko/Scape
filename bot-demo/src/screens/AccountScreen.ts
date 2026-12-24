// #/account: a guest makes an account or signs in to one; an account chooses its username, verifies
// its email and signs out. Everything it does is net/account.ts; this file is only what the player
// sees. It is fetched when its route opens (parts/online.ts).
//
// One view at a time, after the account's next step (AccountStep). A view is built once and stays
// while it applies, so what the player has typed survives everything that happens meanwhile. Signing
// in and out load the page again.
//
// The same screen is Play Online's window over the home page (#/signin, N20.11; ui/signInWindow.ts):
// it opens on Sign in, has neither Back to Lobby nor Sign out, and at its foot Continue as guest, or
// Continue once the account is made, leads to the lobby.

import '../styles/account.css';
import '../styles/page.css';
import type { AppScreen, ShellContext } from '../main';
import {
  AccountError,
  PASSWORD_MIN,
  accountErrorOf,
  accountOf,
  type Account,
  type AccountProblem,
  type MailKind,
  type PageAccount,
} from '../net/account';
import { isPlainEmail, isUsername } from '../net/contract';
import { el, type Child } from '../ui/dom';
import { SignInWindow } from '../ui/signInWindow';

type View = 'loading' | 'create' | 'sign-in' | 'forgot' | 'username' | 'verify' | 'inbox' | 'ready';
type Tone = 'error' | 'good' | 'note';

/** How long after the last key the username is looked up. */
const LOOK_UP_MS = 400;
/** An action that takes longer says that it is still at it. */
const PATIENCE_MS = 800;
/** Without an answer from the server for this long, the player is told to look at the connection. */
const NO_ANSWER_MS = 6000;
const WAIT = 'One moment…';
const NAME_RULE = '3 to 16 letters, digits or _. Everybody sees it, and it can\'t be changed later.';
const PLAIN_ADDRESS = 'an address with only letters, digits, dots, - and _';
const NEEDS_EMAIL = 'You can play casual games right away. Ranked, the chat and friends need a verified email.';
const TITLES: Readonly<Partial<Record<View, string>>> = {
  username: 'Choose a username', verify: 'Verify your email', forgot: 'New password',
};

interface Field {
  readonly group: HTMLElement;
  readonly input: HTMLInputElement;
  readonly hint: HTMLElement;
}

/** Play Online's window (N20.11): what its foot does, and Esc. */
export interface AccountWindow {
  /** Continue as guest, or Continue once there is an account: on to the lobby. */
  readonly onContinue: () => void;
  /** Esc: the window closes, and the home page stays. */
  readonly onClose: () => void;
}

export interface AccountScreenOptions {
  /** In Play Online's window over the home page instead of a page of its own. */
  readonly window?: AccountWindow;
}

/** The keyboard goes to the email field where there is one: not on a touch screen, where it would bring up the keys. */
const finePointer = (): boolean => typeof matchMedia === 'function' && matchMedia('(pointer: fine)').matches;

export class AccountScreen implements AppScreen {
  /** What says which view is shown and whether an action is under way (#account-screen). */
  private readonly root: HTMLElement;
  /** What the router mounts: the page, or the window's layer. */
  private readonly element: HTMLElement;
  /** Play Online's window, or null on the account page. */
  private readonly frame: SignInWindow | null;
  private readonly title = el('h1', { class: 'account-title', attrs: { id: 'account-title', tabindex: -1 } });
  private readonly body = el('div', { class: 'account-body' });
  /** One line that says what happened. Each view puts it where the player is looking. */
  private readonly message = el('p', { class: 'account-message', attrs: { id: 'account-message', role: 'alert', hidden: true } });
  private readonly account: PageAccount;
  private readonly cleanups: Array<() => void> = [];
  private state: Account;
  private view: View | null = null;
  /** What a guest wants to do. */
  private wanted: 'create' | 'sign-in' | 'forgot';
  /** What the player typed as email, carried from one form to the next. Never a password. */
  private address = '';
  /** An action is under way: the view stays, and nothing can be pressed. */
  private busy = false;
  private destroyed = false;
  /** Of the current view: ends what it started, and redraws what can change in it. */
  private leaving: Array<() => void> = [];
  private refreshing: Array<() => void> = [];

  constructor(private readonly ctx: ShellContext, account?: PageAccount, options: AccountScreenOptions = {}) {
    this.account = account ?? accountOf(ctx);
    this.state = this.account.state;
    this.wanted = this.state.signedOut || options.window ? 'sign-in' : 'create';
    if (options.window) {
      this.root = el('div', { class: 'account-screen signin-body', attrs: { id: 'account-screen' } }, this.body);
      this.frame = new SignInWindow({ title: this.title, content: this.root, ...options.window });
      this.element = this.frame.element;
    } else {
      this.root = el('div', { class: 'page account-screen', attrs: { id: 'account-screen' } },
        el('main', { class: 'page-card account-card', attrs: { 'aria-labelledby': 'account-title' } },
          this.title,
          this.body,
          el('button', {
            class: 'account-back',
            attrs: { id: 'btn-account-back', type: 'button' },
            on: { click: () => ctx.navigate({ name: 'lobby' }, { replace: true }) },
          }, 'Back to Lobby'),
        ),
      );
      this.frame = null;
      this.element = this.root;
    }
    this.cleanups.push(this.account.subscribe((state) => {
      this.state = state;
      this.render();
    }));
    if (this.frame) {
      // Once the router has put the window on the page.
      const timer = setTimeout(() => this.frame?.focus(finePointer() ? this.body.querySelector<HTMLElement>('#account-email') : null), 0);
      this.cleanups.push(() => clearTimeout(timer));
    }
  }

  getElement(): HTMLElement {
    return this.element;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const cleanup of [...this.cleanups.splice(0), ...this.leaving.splice(0)]) cleanup();
    this.frame?.destroy();
  }

  // ── Views ──

  /** `afterAction`: what the message says is about this view, so it stays. */
  private render(afterAction = false): void {
    if (this.destroyed || this.busy) return; // an action shows its own end
    const view = this.currentView();
    if (view !== this.view) {
      for (const leave of this.leaving.splice(0)) leave();
      this.refreshing = [];
      if (!afterAction) {
        // The link was opened on another device, or in another tab.
        if (this.view === 'verify' && this.state.verified) this.say('good', 'Your email is verified.');
        else if (this.view !== 'ready') this.say('note', '');
      }
      const focused = this.body.contains(document.activeElement) ? document.activeElement!.id : null;
      this.view = view;
      this.root.dataset.view = view;
      this.title.textContent = TITLES[view] ?? (this.frame ? 'Play Online' : 'Account');
      this.body.replaceChildren(...this.build(view));
      // The keyboard goes on from the same button, or from the top of what is new.
      if (focused !== null) (this.body.querySelector<HTMLElement>(`[id="${focused}"]`) ?? this.title).focus();
    }
    for (const refresh of this.refreshing) refresh();
    this.frame?.setGuest(this.state.step === 'guest');
  }

  private currentView(): View {
    const { step, inbox } = this.state;
    if (step === 'guest') return this.wanted;
    // Claiming the inbox takes a moment after every start. Only a refusal is worth a view of its own.
    return step === 'inbox' && inbox === 'checking' ? 'ready' : step;
  }

  private build(view: View): HTMLElement[] {
    // The window leads on to the lobby, where the account tile has the rest.
    const leave = this.frame ? [] : [this.signOutPart()];
    switch (view) {
      case 'loading': return [this.loadingPart()];
      case 'create': return [this.tabs(), this.createForm()];
      case 'sign-in': return [this.tabs(), this.signInForm()];
      case 'forgot': return [this.forgotForm()];
      case 'username': return [this.usernameForm(), ...leave];
      case 'verify': return [this.verifyPart(), this.profilePart(), ...leave];
      case 'inbox': return [this.inboxPart(), this.profilePart(), ...leave];
      case 'ready': return [this.readyPart(), this.profilePart(), ...leave];
    }
  }

  private show(wanted: 'create' | 'sign-in' | 'forgot'): void {
    if (this.busy) return;
    this.wanted = wanted;
    this.render();
  }

  private loadingPart(): HTMLElement {
    const text = el('p', { class: 'account-text' }, WAIT);
    const timer = setTimeout(() => {
      text.textContent = 'The server has not answered yet. Check your internet connection. This page goes on by itself.';
    }, NO_ANSWER_MS);
    this.leaving.push(() => clearTimeout(timer));
    return text;
  }

  private tabs(): HTMLElement {
    const tab = (wanted: 'create' | 'sign-in', label: string) => el('button', {
      class: 'account-tab',
      attrs: { id: `btn-account-${wanted}`, type: 'button', 'aria-pressed': String(this.wanted === wanted) },
      on: { click: () => this.show(wanted) },
    }, label);
    return el('div', { class: 'account-tabs' }, tab('create', 'Create account'), tab('sign-in', 'Sign in'));
  }

  private createForm(): HTMLElement {
    const username = this.field('username', 'Username', { type: 'text', autocomplete: 'nickname', maxlength: 16 }, NAME_RULE);
    const email = this.emailField('For signing in and for a new password. Nobody else sees it.');
    const password = this.passwordField('new-password', `${PASSWORD_MIN} characters or more.`);
    this.lookUpWhileTyping(username);
    let warnedAbout = '';
    return this.form('create', [
      el('p', { class: 'account-text' },
        `You are playing as ${this.ctx.presence.name}. With an account you have your own name on every device, and you can play ranked, chat and add friends. You keep everything you have as a guest.`),
      username.group, email.group, password.group,
    ], 'Create account', async () => {
      const address = email.input.value.trim();
      // Told before there is an account, because the address can't be changed afterwards.
      if (address.includes('@') && !isPlainEmail(address) && warnedAbout !== address) {
        warnedAbout = address;
        this.say('note', `Ranked, the chat and friends need ${PLAIN_ADDRESS}, and this one has something else in it. Use another address, or press Create account again to go on without them.`);
        return;
      }
      const made = await this.account.create({
        username: username.input.value, email: address, password: password.input.value,
      });
      const failed = [
        made.mail && `The email with the link could not be sent. ${made.mail.message}`,
        made.username && `The username is not yours yet. ${made.username.message}`,
      ].filter(Boolean);
      if (failed.length > 0) this.say('error', `Your account is made. ${failed.join(' ')}`);
      else this.say('good', 'Your account is made.');
    }, { email, username, password });
  }

  private signInForm(): HTMLElement {
    const email = this.emailField();
    const password = this.passwordField('current-password');
    return this.form('sign-in', [
      el('p', { class: 'account-text' }, this.state.signedOut
        ? `You were signed out. Sign in again to play with your account. What you did as ${this.ctx.presence.name} since then is not added to it.`
        : `You then play with your account instead of ${this.ctx.presence.name}. What you did as that guest is not added to the account, and you can't go back to that guest.`),
      this.state.signedOut && this.link('Play on as a guest', 'btn-account-guest', () => {
        this.account.stayGuest();
        this.show('create');
      }),
      email.group, password.group,
    ], 'Sign in', async () => {
      await this.account.signIn(email.input.value, password.input.value, this.ctx.mm);
      return 'leaving';
    }, { email, password }, this.link('Forgot your password?', 'btn-account-forgot', () => this.show('forgot')));
  }

  private forgotForm(): HTMLElement {
    const email = this.emailField();
    return this.form('forgot', [
      el('p', { class: 'account-text' }, 'We send you an email with a link. Behind it you choose a new password, then you sign in here.'),
      email.group,
    ], 'Send the link', async () => {
      await this.account.forgotPassword(email.input.value);
      this.say('good', 'If there is an account with this address, the email is on its way. It can take a few minutes; look in your spam folder too.');
    }, { email }, this.link('Back', 'btn-account-sign-in', () => this.show('sign-in')), 'reset');
  }

  private usernameForm(): HTMLElement {
    const username = this.field('username', 'Username', { type: 'text', autocomplete: 'nickname', maxlength: 16 }, NAME_RULE);
    this.lookUpWhileTyping(username);
    return this.form('username', [
      el('p', { class: 'account-text' }, 'Your account has no username yet. Until it has one, the others see you as a guest.'),
      username.group,
    ], 'Take this name', async () => {
      await this.account.claimUsername(username.input.value);
      this.say('good', 'The name is yours.');
    }, { username });
  }

  private verifyPart(): HTMLElement {
    let stopLooking = this.account.followVerification();
    this.leaving.push(() => stopLooking());
    const again = this.button('Send the email again', 'btn-account-mail', () => this.act(async () => {
      await this.account.sendVerification();
      if (this.destroyed) return;
      stopLooking();
      stopLooking = this.account.followVerification();
      this.say('good', 'The email is on its way.');
    }));
    this.countDown(again, 'verify');
    return el('section', { class: 'account-part' },
      el('p', { class: 'account-text' }, 'Open the link in the email to ', el('strong', null, this.state.email ?? ''),
        ', on any device, then come back: this page notices by itself. If nothing arrives, look in your spam folder.'),
      el('p', { class: 'account-text' }, NEEDS_EMAIL),
      this.message,
      el('div', { class: 'account-actions' },
        this.button('I have opened the link', 'btn-account-verified', () => this.act(async () => {
          if (await this.account.checkVerified()) this.say('good', 'Your email is verified.');
          else this.say('note', 'Not yet. Open the link in the newest email, then try again.');
        }), 'btn-green'),
        again),
    );
  }

  /** Verified, and still not good enough for ranked, the chat and friends. */
  private inboxPart(): HTMLElement {
    const email = el('strong', null, this.state.email ?? '');
    return el('section', { class: 'account-part' }, this.message, el('p', { class: 'account-text' }, this.state.inbox === 'character'
      ? ['Your address ', email, ` has a character that Scape can't use: ranked, the chat and friends need ${PLAIN_ADDRESS}. `
        + 'You can play casual games with this account. For the rest, sign out and make an account with another address. It needs a username of its own.']
      : ['Another Scape account already uses the inbox of ', email, ', and only one account per inbox can play ranked, chat and add friends '
        + '(dots in a Gmail address make no difference). Sign out and sign in to that account, or play casual games with this one.']));
  }

  private readyPart(): HTMLElement {
    const text = el('p', { class: 'account-text' });
    this.refreshing.push(() => {
      text.textContent = this.state.step === 'ready'
        ? 'Your account is complete: you can play ranked, chat and add friends.'
        : WAIT;
    });
    return el('section', { class: 'account-part' }, this.message, text);
  }

  /** The name and the address. */
  private profilePart(): HTMLElement {
    const name = el('strong', { class: 'account-name', attrs: { id: 'account-name' } });
    const address = el('span', { class: 'account-address' });
    this.refreshing.push(() => {
      name.textContent = this.state.username;
      address.textContent = `${this.state.email} (${this.state.verified ? 'verified' : 'not verified yet'})`;
    });
    return el('section', { class: 'account-part account-profile' },
      el('div', { class: 'account-row' }, el('span', { class: 'account-label' }, 'Username'), name),
      el('div', { class: 'account-row' }, el('span', { class: 'account-label' }, 'Email'), address));
  }

  private signOutPart(): HTMLElement {
    return el('section', { class: 'account-part account-leave' },
      this.button('Sign out', 'btn-account-sign-out', () => this.act(async () => {
        await this.account.signOut(this.ctx.mm);
        return 'leaving';
      })),
      el('p', { class: 'account-hint' }, 'You then play as a guest. Your account stays as it is.'));
  }

  // ── Parts ──

  private field(id: string, label: string, attrs: Readonly<Record<string, string | number>>, hint = ''): Field {
    const input = el('input', {
      class: 'account-input',
      attrs: {
        id: `account-${id}`, name: id, required: true, 'aria-describedby': `account-${id}-hint`,
        autocapitalize: 'none', autocorrect: 'off', spellcheck: 'false', ...attrs,
      },
      on: { input: () => input.removeAttribute('aria-invalid') },
    });
    const hintEl = el('p', { class: 'account-hint', attrs: { id: `account-${id}-hint` } }, hint);
    return {
      input,
      hint: hintEl,
      group: el('div', { class: 'account-field' },
        el('label', { class: 'account-label', attrs: { for: `account-${id}` } }, label), input, hintEl),
    };
  }

  /** The address is what a player signs in with, so a password manager must take it for the user name. */
  private emailField(hint?: string): Field {
    const field = this.field('email', 'Email', { type: 'email', autocomplete: 'username', inputmode: 'email', maxlength: 254 }, hint);
    field.input.value = this.address;
    field.input.addEventListener('input', () => { this.address = field.input.value; });
    return field;
  }

  private passwordField(autocomplete: 'new-password' | 'current-password', hint?: string): Field {
    const field = this.field('password', 'Password', { type: 'password', autocomplete }, hint);
    const toggle = this.button('Show', 'btn-account-show', () => {
      const hidden = field.input.type === 'text';
      field.input.type = hidden ? 'password' : 'text';
      toggle.textContent = hidden ? 'Show' : 'Hide';
      toggle.setAttribute('aria-label', hidden ? 'Show the password' : 'Hide the password');
    });
    toggle.setAttribute('aria-label', 'Show the password');
    const row = el('div', { class: 'account-password' });
    field.input.replaceWith(row);
    row.append(field.input, toggle);
    return field;
  }

  /** A form: `fields`, the message, the button that sends it, and a link below. */
  private form(
    name: string,
    fields: Child[],
    submit: string,
    action: () => Promise<'leaving' | void>,
    named: Partial<Record<'email' | 'username' | 'password', Field>>,
    below: Child = null,
    mail?: MailKind,
  ): HTMLElement {
    const button = el('button', { class: 'btn-green account-submit', attrs: { id: `btn-account-${name}-go`, type: 'submit' } }, submit);
    if (mail) this.countDown(button, mail);
    return el('form', {
      class: 'account-form',
      attrs: { id: 'account-form', novalidate: true },
      on: {
        submit: (event) => {
          event.preventDefault();
          const empty = Object.values(named).find((field) => field.input.value.trim() === '');
          if (empty) {
            this.point(empty);
            this.say('error', 'Fill in every field.');
          } else {
            void this.act(action, named);
          }
        },
      },
    }, fields, this.message, button, below);
  }

  private button(label: string, id: string, onClick: () => unknown, className = ''): HTMLButtonElement {
    return el('button', { class: className, attrs: { id, type: 'button' }, on: { click: () => void onClick() } }, label);
  }

  private link(label: string, id: string, onClick: () => void): HTMLButtonElement {
    return this.button(label, id, onClick, 'account-link');
  }

  /** The button waits out the minute between two emails, and says how long. */
  private countDown(button: HTMLButtonElement, mail: MailKind): void {
    const label = button.textContent;
    const show = () => {
      const seconds = Math.ceil(this.account.mailWait(mail) / 1000);
      button.disabled = this.busy || seconds > 0;
      button.textContent = seconds > 0 ? `${label} (${seconds})` : label;
    };
    const timer = setInterval(show, 500);
    this.leaving.push(() => clearInterval(timer));
    this.refreshing.push(show);
  }

  /** Says under the field whether the name is free, once the player stops typing. */
  private lookUpWhileTyping({ input, hint }: Field): void {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let asked = 0;
    input.addEventListener('input', () => {
      clearTimeout(timer);
      asked += 1;
      const mine = asked;
      const name = input.value.trim();
      hint.textContent = NAME_RULE;
      if (!isUsername(name)) return;
      timer = setTimeout(() => {
        this.account.checkUsername(name).then((problem) => {
          if (mine !== asked || this.destroyed) return;
          hint.textContent = problem === null ? `${name} is free.` : new AccountError(problem).message;
        }, () => {}); // the button tells what is wrong
      }, LOOK_UP_MS);
    });
    this.leaving.push(() => clearTimeout(timer));
  }

  // ── Doing things ──

  /** Runs one action at a time. 'leaving': the page is about to load again, so nothing may be pressed any more. */
  private async act(action: () => Promise<'leaving' | void>, named: Partial<Record<string, Field>> = {}): Promise<void> {
    if (this.busy) return;
    this.setBusy(true);
    this.say('note', '');
    const patience = setTimeout(() => this.say('note', WAIT), PATIENCE_MS);
    this.leaving.push(() => clearTimeout(patience));
    let pageLeaves = false;
    try {
      pageLeaves = (await action()) === 'leaving';
      if (!pageLeaves) clearTimeout(patience);
    } catch (error) {
      clearTimeout(patience);
      const { problem, message } = accountErrorOf(error);
      const field = named[FIELD_OF[problem] ?? ''];
      if (field) this.point(field);
      this.say('error', message, problem === 'email-in-use'
        ? this.link('Sign in with this email', 'btn-account-use-email', () => this.show('sign-in'))
        : null);
      pageLeaves = problem === 'changed';
    }
    if (pageLeaves || this.destroyed) return;
    if (this.message.textContent === WAIT) this.say('note', '');
    this.setBusy(false);
    this.render(true);
  }

  private setBusy(busy: boolean): void {
    this.busy = busy;
    this.root.classList.toggle('is-busy', busy);
    for (const control of this.body.querySelectorAll<HTMLButtonElement | HTMLInputElement>('button, input')) control.disabled = busy;
  }

  /** `more`: something to press, after the sentence. */
  private say(tone: Tone, text: string, more: Child = null): void {
    this.message.replaceChildren(text);
    if (more) this.message.append(' ', more as Node);
    this.message.hidden = text === '';
    this.message.dataset.tone = tone;
    if (text !== '') this.message.scrollIntoView?.({ block: 'nearest' });
  }

  /** Marks the field that is wrong, and puts the player there once it can be typed in again. */
  private point(field: Field): void {
    field.input.setAttribute('aria-invalid', 'true');
    setTimeout(() => { if (!this.destroyed) field.input.focus(); }, 0);
  }
}

const FIELD_OF: Readonly<Partial<Record<AccountProblem, string>>> = {
  email: 'email',
  'email-in-use': 'email',
  'password-short': 'password',
  'password-weak': 'password',
  'wrong-login': 'password',
  'username-format': 'username',
  'username-taken': 'username',
  'username-reserved': 'username',
};
