// @vitest-environment happy-dom
// The account page in every state. Most tests drive it with a stand-in for the page's account, so
// that each answer and each error comes when the test says; the last ones use the real account.ts
// on its stand-in servers. A real browser against the emulator: test/e2e/accounts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ShellContext } from '../../src/main';
import {
  AccountError,
  createAccount,
  type Account,
  type AccountProblem,
  type Created,
  type MailKind,
  type PageAccount,
} from '../../src/net/account';
import { AccountScreen } from '../../src/screens/AccountScreen';
import { FakeWorld } from '../net/account-fakes';
import { FakeMatchmaker, fakeContext } from './lobby-fakes';

const EMAIL = 'fox@test.invalid';
const PASSWORD = 'the right one';

const GUEST: Account = { step: 'guest', username: null, picture: null, skin: null, shownSkin: null, email: null, verified: false, inbox: 'checking', signedOut: false };
const SIGNED_OUT: Account = { ...GUEST, signedOut: true };
const NO_NAME: Account = { ...GUEST, step: 'username', email: EMAIL };
const UNVERIFIED: Account = { ...GUEST, step: 'verify', email: EMAIL, username: 'Fox' };
const CHECKING: Account = { ...UNVERIFIED, step: 'inbox', verified: true };
const TAKEN: Account = { ...CHECKING, inbox: 'taken' };
const CHARACTER: Account = { ...CHECKING, inbox: 'character', email: 'fox+1@test.invalid' };
const READY: Account = { ...CHECKING, step: 'ready', inbox: 'mine' };
const LOADING: Account = { ...GUEST, step: 'loading' };

const DONE: Created = { mail: null, username: null };

/** The page's account as the screen sees it. Everything works at once unless the test says otherwise. */
class FakeAccount implements PageAccount {
  readonly listeners = new Set<(account: Account) => void>();
  readonly waits: Record<MailKind, number> = { verify: 0, reset: 0 };
  /** How many of the looks at the verification are running. */
  looking = 0;
  constructor(public state: Account) {}

  set(state: Account): void {
    this.state = state;
    for (const listener of [...this.listeners]) listener(state);
  }
  subscribe(listener: (account: Account) => void): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => void this.listeners.delete(listener);
  }
  mailWait = (kind: MailKind) => this.waits[kind];
  followVerification = () => {
    let on = true;
    this.looking += 1;
    return () => {
      if (on) this.looking -= 1;
      on = false; // stopping twice is stopping once
    };
  };
  checkUsername = vi.fn<PageAccount['checkUsername']>(async () => null);
  create = vi.fn<PageAccount['create']>(async () => DONE);
  claimUsername = vi.fn<PageAccount['claimUsername']>(async () => {});
  sendVerification = vi.fn<PageAccount['sendVerification']>(async () => {});
  checkVerified = vi.fn<PageAccount['checkVerified']>(async () => false);
  setPicture = vi.fn<PageAccount['setPicture']>(async () => {});
  setSkin = vi.fn<PageAccount['setSkin']>(async () => {});
  handInSkin = vi.fn<PageAccount['handInSkin']>(async () => {});
  signIn = vi.fn<PageAccount['signIn']>(async () => {});
  signOut = vi.fn<PageAccount['signOut']>(async () => {});
  forgotPassword = vi.fn<PageAccount['forgotPassword']>(async () => {});
  stayGuest = vi.fn<PageAccount['stayGuest']>(() => this.set(GUEST));
  stop = vi.fn<PageAccount['stop']>();
}

function open(state: Account) {
  const log: string[] = [];
  const { ctx, navigate } = fakeContext(log);
  const mm = new FakeMatchmaker({ phase: 'idle' }, log);
  const account = new FakeAccount(state);
  const screen = new AccountScreen({ ...ctx, mm } as ShellContext, account);
  document.body.replaceChildren(screen.getElement());
  return { account, screen, navigate, mm };
}

const $ = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const need = <T extends HTMLElement>(selector: string): T => {
  const node = $<T>(selector);
  if (!node) throw new Error(`nothing matches ${selector}`);
  return node;
};
const view = () => need('#account-screen').dataset.view;
const button = (id: string) => need<HTMLButtonElement>(`#btn-account-${id}`);
const field = (id: string) => need<HTMLInputElement>(`#account-${id}`);
const all = () => need('#account-screen').textContent ?? '';
const message = () => {
  const node = $('#account-message');
  return !node || node.hidden ? null : { tone: node.dataset.tone, text: node.textContent };
};
function type(id: string, value: string): void {
  field(id).value = value;
  field(id).dispatchEvent(new Event('input', { bubbles: true }));
}
/** Lets what waits only for promises happen. */
const settle = () => vi.advanceTimersByTimeAsync(0);
async function press(id: string): Promise<void> {
  button(id).click();
  await settle();
}
function hold<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const sentence = (problem: AccountProblem) => new AccountError(problem).message;

const consoleSpies = () => (['log', 'info', 'warn', 'error', 'debug'] as const).map((name) => vi.spyOn(console, name));
let spies: ReturnType<typeof consoleSpies>;
beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  spies = consoleSpies();
});
afterEach(() => {
  for (const spy of spies) expect(spy).not.toHaveBeenCalled(); // nothing about an account belongs there
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('a guest', () => {
  it('gets the form for a new account, filled in by a password manager as it should be', () => {
    open(GUEST);
    expect(view()).toBe('create');
    expect(all()).toContain('You are playing as Guest-1314.');
    expect(all()).toContain('You keep everything you have as a guest.');
    expect([field('email').type, field('email').autocomplete]).toEqual(['email', 'username']);
    expect([field('password').type, field('password').autocomplete]).toEqual(['password', 'new-password']);
    expect([field('username').type, field('username').autocomplete]).toEqual(['text', 'nickname']);
    for (const id of ['email', 'password', 'username']) {
      expect(need(`label[for="account-${id}"]`).textContent).not.toBe('');
    }
    expect(message()).toBeNull();
  });

  it('switches to signing in, where the password is the one the player has', async () => {
    open(GUEST);
    await press('sign-in');
    expect(view()).toBe('sign-in');
    expect(button('sign-in').getAttribute('aria-pressed')).toBe('true');
    expect(field('password').autocomplete).toBe('current-password');
    expect(all()).toContain('instead of Guest-1314');
    expect(all()).toContain("you can't go back to that guest");
    await press('create');
    expect(view()).toBe('create');
  });

  it('keeps the address when it changes between the forms, and never the password', async () => {
    open(GUEST);
    type('email', EMAIL);
    type('password', PASSWORD);
    await press('sign-in');
    expect([field('email').value, field('password').value]).toEqual([EMAIL, '']);
    await press('forgot');
    expect(field('email').value).toBe(EMAIL);
  });

  it('is told which field is empty, and nothing is sent', async () => {
    const { account } = open(GUEST);
    type('email', EMAIL);
    await press('create-go');
    expect(message()).toEqual({ tone: 'error', text: 'Fill in every field.' });
    expect(document.activeElement).toBe(field('username'));
    expect(field('username').getAttribute('aria-invalid')).toBe('true');
    expect(account.create).not.toHaveBeenCalled();
    type('username', 'F');
    expect(field('username').hasAttribute('aria-invalid')).toBe(false);
  });

  it('can look at the password it types', async () => {
    open(GUEST);
    type('password', PASSWORD);
    await press('show');
    expect([field('password').type, button('show').textContent, field('password').value]).toEqual(['text', 'Hide', PASSWORD]);
    await press('show');
    expect([field('password').type, button('show').textContent]).toEqual(['password', 'Show']);
  });

  it('goes back to the lobby', async () => {
    const { navigate } = open(GUEST);
    await press('back');
    expect(navigate).toHaveBeenCalledExactlyOnceWith({ name: 'lobby' }, { replace: true });
  });
});

describe('making an account', () => {
  function filled(state = GUEST) {
    const opened = open(state);
    type('username', 'Fox');
    type('email', ` ${EMAIL} `);
    type('password', ` ${PASSWORD} `);
    return opened;
  }

  it('sends what was typed, shows that it is at it, and goes on to the email', async () => {
    const { account } = filled();
    const made = hold<Created>();
    account.create.mockReturnValue(made.promise);
    await press('create-go');
    // A password may begin or end with a space: it is sent as typed.
    expect(account.create).toHaveBeenCalledExactlyOnceWith({ username: 'Fox', email: EMAIL, password: ` ${PASSWORD} ` });
    for (const node of document.querySelectorAll<HTMLButtonElement>('.account-body button, .account-body input')) expect(node.disabled).toBe(true);
    expect(message()).toBeNull();
    await vi.advanceTimersByTimeAsync(800);
    expect(message()).toEqual({ tone: 'note', text: 'One moment…' });
    // A press that still gets through, or the Enter key, does not send it twice.
    need<HTMLFormElement>('#account-form').dispatchEvent(new Event('submit', { cancelable: true }));
    expect(account.create).toHaveBeenCalledTimes(1);

    account.set(NO_NAME); // on the way: the account is there, its name not yet
    expect(view()).toBe('create');
    account.set(UNVERIFIED);
    made.resolve(DONE);
    await settle();
    expect(view()).toBe('verify');
    expect(message()).toEqual({ tone: 'good', text: 'Your account is made.' });
  });

  it.each<[AccountProblem, string]>([
    ['username-format', 'username'],
    ['username-taken', 'username'],
    ['username-reserved', 'username'],
    ['email', 'email'],
    ['password-short', 'password'],
    ['password-weak', 'password'],
  ])('says what is wrong (%s) at the field %s, and keeps what was typed', async (problem, id) => {
    const { account } = filled();
    account.create.mockRejectedValue(new AccountError(problem));
    await press('create-go');
    expect(view()).toBe('create');
    expect(message()).toEqual({ tone: 'error', text: sentence(problem) });
    expect(field(id).getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(field(id));
    expect([field('username').value, field('email').value.trim(), field('password').value]).toEqual(['Fox', EMAIL, ` ${PASSWORD} `]);
    expect(button('create-go').disabled).toBe(false);
  });

  it.each<AccountProblem>(['too-many', 'offline', 'unknown'])('says it when it is nobody\'s fault (%s)', async (problem) => {
    const { account } = filled();
    account.create.mockRejectedValue(new AccountError(problem));
    await press('create-go');
    expect(message()).toEqual({ tone: 'error', text: sentence(problem) });
    expect($('[aria-invalid]')).toBeNull();
    await press('create-go'); // and again
    expect(account.create).toHaveBeenCalledTimes(2);
  });

  it('leads to signing in when the address has an account', async () => {
    const { account } = filled();
    account.create.mockRejectedValue(new AccountError('email-in-use'));
    await press('create-go');
    expect(message()?.text).toContain(sentence('email-in-use'));
    await press('use-email');
    expect(view()).toBe('sign-in');
    expect(field('email').value.trim()).toBe(EMAIL);
    expect(message()).toBeNull();
  });

  it('warns about an address that can\'t be used for ranked before there is an account', async () => {
    const { account } = filled();
    type('email', 'fox+1@test.invalid');
    await press('create-go');
    expect(account.create).not.toHaveBeenCalled();
    expect(message()?.tone).toBe('note');
    expect(message()?.text).toContain('Ranked, the chat and friends need an address with only letters, digits, dots, - and _');
    await press('create-go'); // the player wants it all the same
    expect(account.create).toHaveBeenCalledTimes(1);
  });

  it('says what is left to do when only the account itself worked', async () => {
    const { account } = filled();
    account.create.mockImplementation(async () => {
      account.set(NO_NAME);
      return { mail: new AccountError('too-many'), username: new AccountError('username-taken') };
    });
    await press('create-go');
    expect(view()).toBe('username');
    expect(message()?.tone).toBe('error');
    expect(message()?.text).toBe(`Your account is made. The email with the link could not be sent. ${sentence('too-many')} The username is not yours yet. ${sentence('username-taken')}`);
  });
});

describe('the username', () => {
  it.each([['create', GUEST], ['username', NO_NAME]] as const)('is looked up while it is typed (%s)', async (_view, state) => {
    const { account } = open(state);
    const hint = () => need('#account-username-hint').textContent;
    const rule = hint();
    type('username', 'Fo');
    await vi.advanceTimersByTimeAsync(1000);
    expect(account.checkUsername).not.toHaveBeenCalled(); // too short to ask
    type('username', 'Fox');
    await vi.advanceTimersByTimeAsync(399);
    expect(account.checkUsername).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(hint()).toBe('Fox is free.');
    account.checkUsername.mockResolvedValueOnce('username-taken');
    type('username', 'Foxy');
    expect(hint()).toBe(rule);
    await vi.advanceTimersByTimeAsync(400);
    expect(hint()).toBe(sentence('username-taken'));
  });

  it('shows no answer about a name that is not in the field any more', async () => {
    const { account } = open(NO_NAME);
    const slow = hold<AccountProblem | null>();
    account.checkUsername.mockReturnValueOnce(slow.promise);
    type('username', 'Fox');
    await vi.advanceTimersByTimeAsync(400);
    type('username', 'Foxy');
    slow.resolve('username-taken');
    await settle();
    expect(need('#account-username-hint').textContent).not.toContain('taken');
  });

  it('is claimed for an account that has none', async () => {
    const { account } = open(NO_NAME);
    expect(need('#account-title').textContent).toBe('Choose a username');
    expect(all()).toContain('the others see you as a guest');
    type('username', 'Fox');
    account.claimUsername.mockImplementation(async () => account.set(UNVERIFIED));
    await press('username-go');
    expect(account.claimUsername).toHaveBeenCalledExactlyOnceWith('Fox');
    expect(view()).toBe('verify');
    expect(message()).toEqual({ tone: 'good', text: 'The name is yours.' });
  });

  it('can be tried again with another one', async () => {
    const { account } = open(NO_NAME);
    type('username', 'Fox');
    account.claimUsername.mockRejectedValueOnce(new AccountError('username-taken'));
    await press('username-go');
    expect(message()?.text).toBe(sentence('username-taken'));
    expect(document.activeElement).toBe(field('username'));
    expect(field('username').value).toBe('Fox');
  });
});

describe('the email', () => {
  it('is waited for: the page asks by itself for as long as it shows this', () => {
    const { account, screen } = open(UNVERIFIED);
    expect(need('#account-title').textContent).toBe('Verify your email');
    expect(all()).toContain(EMAIL);
    expect(all()).toContain('spam folder');
    expect(account.looking).toBe(1);
    account.set(READY);
    expect(account.looking).toBe(0);
    account.set(UNVERIFIED);
    screen.destroy();
    expect(account.looking).toBe(0);
  });

  it('is found verified without a press', () => {
    const { account } = open(UNVERIFIED);
    account.set(CHECKING);
    expect(view()).toBe('ready');
    expect(message()).toEqual({ tone: 'good', text: 'Your email is verified.' });
    expect(all()).toContain('One moment…');
    account.set(READY);
    expect(message()?.text).toBe('Your email is verified.');
    expect(all()).toContain('Your account is complete');
  });

  it('is asked about with the button', async () => {
    const { account } = open(UNVERIFIED);
    await press('verified');
    expect(message()).toEqual({ tone: 'note', text: 'Not yet. Open the link in the newest email, then try again.' });
    account.checkVerified.mockRejectedValueOnce(new AccountError('offline'));
    await press('verified');
    expect(message()).toEqual({ tone: 'error', text: sentence('offline') });
    account.checkVerified.mockImplementation(async () => {
      account.set(CHECKING);
      return true;
    });
    await press('verified');
    expect(view()).toBe('ready');
    expect(message()).toEqual({ tone: 'good', text: 'Your email is verified.' });
  });

  it('is sent again at most once a minute, and the button says when', async () => {
    const { account } = open(UNVERIFIED);
    account.sendVerification.mockImplementation(async () => { account.waits.verify = 60_000; });
    await press('mail');
    expect(message()).toEqual({ tone: 'good', text: 'The email is on its way.' });
    expect([button('mail').disabled, button('mail').textContent]).toEqual([true, 'Send the email again (60)']);
    expect(account.looking).toBe(1); // a new ten minutes, not a second look beside the first
    account.waits.verify = 41_200;
    await vi.advanceTimersByTimeAsync(500);
    expect(button('mail').textContent).toBe('Send the email again (42)');
    account.waits.verify = 0;
    await vi.advanceTimersByTimeAsync(500);
    expect([button('mail').disabled, button('mail').textContent]).toEqual([false, 'Send the email again']);
    account.sendVerification.mockRejectedValueOnce(new AccountError('too-many'));
    await press('mail');
    expect(message()).toEqual({ tone: 'error', text: sentence('too-many') });
    expect(button('mail').disabled).toBe(false);
  });

  it('does not go on counting on another view', async () => {
    const { account } = open(UNVERIFIED);
    account.set(READY);
    const asked = vi.spyOn(account, 'mailWait');
    await vi.advanceTimersByTimeAsync(5000);
    expect(asked).not.toHaveBeenCalled();
  });
});

describe('the inbox', () => {
  it.each([
    ['another account holds it', TAKEN, ['Another Scape account already uses the inbox', EMAIL, 'sign in to that account', 'casual games']],
    ['the address has a character Scape can\'t use', CHARACTER, ["a character that Scape can't use", 'fox+1@test.invalid', 'make an account with another address', 'casual games']],
  ] as const)('is refused: %s', (_why, state, parts) => {
    open(state);
    expect(view()).toBe('inbox');
    for (const part of parts) expect(all()).toContain(part);
    expect(button('sign-out').disabled).toBe(false); // the way out is there
  });

  it('is refused right after the email was verified', () => {
    const { account } = open(UNVERIFIED);
    account.set(CHECKING);
    account.set(TAKEN);
    expect(view()).toBe('inbox');
    expect(message()?.text).toBe('Your email is verified.');
  });
});

describe('a complete account', () => {
  it('shows the name and the address', () => {
    open(READY);
    expect(need('#account-name').textContent).toBe('Fox');
    expect(all()).toContain(`${EMAIL} (verified)`);
    expect(view()).toBe('ready');
  });
});

describe('signing in', () => {
  function filled(state: Account = SIGNED_OUT) {
    const opened = open(state);
    type('email', EMAIL);
    type('password', PASSWORD);
    return opened;
  }

  it('is what a player gets whose sign-in was lost, and playing on as a guest too', async () => {
    const { account } = open(SIGNED_OUT);
    expect(view()).toBe('sign-in');
    expect(all()).toContain('You were signed out. Sign in again to play with your account. What you did as Guest-1314 since then is not added to it.');
    await press('guest');
    expect(account.stayGuest).toHaveBeenCalledTimes(1);
    expect(view()).toBe('create');
    await press('sign-in');
    expect($('#btn-account-guest')).toBeNull();
  });

  it('hands over the search, and nothing can be pressed until the page loads again', async () => {
    const { account, mm } = filled();
    await press('sign-in-go');
    expect(account.signIn).toHaveBeenCalledExactlyOnceWith(EMAIL, PASSWORD, mm);
    account.set(GUEST); // whatever comes in meanwhile
    await vi.advanceTimersByTimeAsync(60_000);
    expect(view()).toBe('sign-in');
    expect(message()).toEqual({ tone: 'note', text: 'One moment…' });
    for (const node of document.querySelectorAll<HTMLButtonElement>('.account-body button, .account-body input')) expect(node.disabled).toBe(true);
  });

  it.each<AccountProblem>(['wrong-login', 'disabled', 'too-many', 'offline', 'match-running', 'result-open', 'email', 'unknown'])(
    'that does not work says why (%s) and can be tried again', async (problem) => {
      const { account } = filled();
      account.signIn.mockRejectedValueOnce(new AccountError(problem));
      await press('sign-in-go');
      expect(message()).toEqual({ tone: 'error', text: sentence(problem) });
      expect(field('email').value).toBe(EMAIL);
      expect(button('sign-in-go').disabled).toBe(false);
      await press('sign-in-go');
      expect(account.signIn).toHaveBeenCalledTimes(2);
    });

  it('that meets another player on the page waits for the page to load again', async () => {
    const { account } = filled();
    account.signIn.mockRejectedValueOnce(new AccountError('changed'));
    await press('sign-in-go');
    await vi.advanceTimersByTimeAsync(2000);
    expect(message()).toEqual({ tone: 'error', text: sentence('changed') });
    expect(button('sign-in-go').disabled).toBe(true);
  });
});

describe('a forgotten password', () => {
  it('sends the link and never says whether the address is known', async () => {
    const { account } = open(GUEST);
    await press('sign-in');
    type('email', EMAIL);
    await press('forgot');
    expect(need('#account-title').textContent).toBe('New password');
    account.forgotPassword.mockImplementation(async () => { account.waits.reset = 60_000; });
    await press('forgot-go');
    expect(account.forgotPassword).toHaveBeenCalledExactlyOnceWith(EMAIL);
    expect(message()?.tone).toBe('good');
    expect(message()?.text).toMatch(/^If there is an account with this address/);
    expect([button('forgot-go').disabled, button('forgot-go').textContent]).toEqual([true, 'Send the link (60)']);
    await press('sign-in'); // Back
    expect(view()).toBe('sign-in');
    expect(field('email').value).toBe(EMAIL);
    expect(message()).toBeNull();
  });

  it('says what is wrong', async () => {
    const { account } = open(GUEST);
    await press('sign-in');
    await press('forgot');
    type('email', 'fox');
    account.forgotPassword.mockRejectedValueOnce(new AccountError('email'));
    await press('forgot-go');
    expect(message()).toEqual({ tone: 'error', text: sentence('email') });
    expect(document.activeElement).toBe(field('email'));
  });
});

describe('signing out', () => {
  it.each([['username', NO_NAME], ['verify', UNVERIFIED], ['inbox', TAKEN], ['ready', READY]] as const)('works from every step (%s)', async (_step, state) => {
    const { account, mm } = open(state);
    expect(all()).toContain('You then play as a guest. Your account stays as it is.');
    await press('sign-out');
    expect(account.signOut).toHaveBeenCalledExactlyOnceWith(mm);
    expect(button('sign-out').disabled).toBe(true); // until the page loads again
  });

  it.each<AccountProblem>(['match-running', 'result-open', 'offline'])('is refused with a reason (%s)', async (problem) => {
    const { account } = open(READY);
    account.signOut.mockRejectedValueOnce(new AccountError(problem));
    await press('sign-out');
    expect(message()).toEqual({ tone: 'error', text: sentence(problem) });
    expect(button('sign-out').disabled).toBe(false);
    expect(view()).toBe('ready');
  });
});

describe('the page', () => {
  it('waits for the server, and after a while says what to look at', async () => {
    const { account } = open(LOADING);
    expect(view()).toBe('loading');
    expect(all()).toContain('One moment…');
    await vi.advanceTimersByTimeAsync(6000);
    expect(all()).toContain('Check your internet connection. This page goes on by itself.');
    account.set(READY);
    expect(view()).toBe('ready');
    expect(message()).toBeNull();
  });

  it('keeps what is typed when the account says something new', () => {
    const { account } = open(GUEST);
    const typed = field('username');
    type('username', 'Fox');
    account.set({ ...GUEST });
    expect(field('username')).toBe(typed);
    expect(typed.value).toBe('Fox');
  });

  it('becomes an account when another tab makes one, without an old message', async () => {
    const { account } = open(GUEST);
    await press('create-go');
    expect(message()?.text).toBe('Fill in every field.');
    account.set(UNVERIFIED);
    expect(view()).toBe('verify');
    expect(message()).toBeNull();
  });

  it('keeps the keyboard on the button that changed the view, or at the top of the new one', async () => {
    open(GUEST);
    button('sign-in').focus();
    await press('sign-in');
    expect(document.activeElement).toBe(button('sign-in'));
    button('forgot').focus();
    await press('forgot');
    expect(document.activeElement).toBe(need('#account-title'));
  });

  it('shows names and addresses as text, never as markup', () => {
    open({ ...READY, username: '<img src=x>', email: '<b>x</b>@test.invalid' });
    expect($('#account-screen img, #account-screen b')).toBeNull();
    expect(all()).toContain('<img src=x>');
  });

  it('stops everything when the player leaves, also in the middle of something', async () => {
    const { account, screen } = open(UNVERIFIED);
    const asked = hold<boolean>();
    account.checkVerified.mockReturnValue(asked.promise);
    await press('verified');
    screen.destroy();
    screen.destroy();
    expect(account.listeners.size).toBe(0);
    asked.resolve(true);
    await settle();
    expect(view()).toBe('verify');
    expect(vi.getTimerCount()).toBe(0);
    expect(account.stop).not.toHaveBeenCalled(); // it belongs to the page, not to the screen
  });
});

it('does not go on looking for a verified email when the player left while one was being sent', async () => {
  const { account, screen } = open(UNVERIFIED);
  const sent = hold<void>();
  account.sendVerification.mockReturnValue(sent.promise);
  await press('mail');
  screen.destroy();
  sent.resolve();
  await settle();
  expect(account.looking).toBe(0);
});

describe('with the real account', () => {
  it('goes from a guest to a complete account, and out again', async () => {
    const world = new FakeWorld({ uid: 'me1' });
    const reload = vi.fn();
    const { ctx } = fakeContext();
    const mm = new FakeMatchmaker();
    const account = createAccount({ client: world.client, uid: 'me1' }, { reload });
    const screen = new AccountScreen({ ...ctx, client: world.client, mm } as ShellContext, account);
    document.body.replaceChildren(screen.getElement());
    await settle();
    type('username', 'Fox');
    type('email', EMAIL);
    type('password', 'seven77');
    await press('create-go');
    expect(message()?.text).toBe('A password needs 8 characters or more.');
    type('password', PASSWORD);
    await press('create-go');
    expect(view()).toBe('verify');
    expect(world.value('profiles/me1/n')).toBe('Fox');
    expect(button('mail').textContent).toBe('Send the email again (60)');

    world.records.get(EMAIL)!.verified = true; // the link was opened on a phone
    await vi.advanceTimersByTimeAsync(15_000);
    expect(view()).toBe('ready');
    expect(all()).toContain('Your account is complete');
    expect(world.value('em/fox@test,invalid')).toBe('me1');

    await press('sign-out');
    expect(world.user).toBeNull();
    expect(reload).toHaveBeenCalledTimes(1);
    screen.destroy();
    account.stop();
  });

  it('does not sign in with a wrong password, and takes nothing away', async () => {
    const world = new FakeWorld({ uid: 'me1' });
    world.records.set(EMAIL, { uid: 'u2', password: PASSWORD, verified: true });
    const { ctx } = fakeContext();
    const mm = new FakeMatchmaker();
    const account = createAccount({ client: world.client, uid: 'me1' }, { reload: vi.fn() });
    const screen = new AccountScreen({ ...ctx, client: world.client, mm } as ShellContext, account);
    document.body.replaceChildren(screen.getElement());
    await settle();
    await press('sign-in');
    type('email', EMAIL);
    type('password', 'the wrong one');
    await press('sign-in-go');
    expect(message()).toEqual({ tone: 'error', text: sentence('wrong-login') });
    expect(mm.calls).toEqual([]);
    expect(world.log).not.toContain('offline');
    expect(world.user?.uid).toBe('me1');
    screen.destroy();
    account.stop();
  });
});

describe("in Play Online's window over the start screen (N20.11)", () => {
  let shown: AccountScreen | null = null;
  afterEach(() => {
    shown?.destroy();
    shown = null;
    vi.unstubAllGlobals();
  });

  function openWindow(state: Account) {
    const { ctx, navigate } = fakeContext();
    const mm = new FakeMatchmaker({ phase: 'idle' });
    const account = new FakeAccount(state);
    const onContinue = vi.fn();
    const onClose = vi.fn();
    shown = new AccountScreen({ ...ctx, mm } as ShellContext, account, { window: { onContinue, onClose } });
    document.body.replaceChildren(shown.getElement());
    return { account, screen: shown, navigate, mm, onContinue, onClose };
  }
  const foot = () => ({
    text: need('#signin-foot-text').hidden ? null : need('#signin-foot-text').textContent,
    button: need('#btn-signin-continue').textContent,
  });
  /** A key as the player presses it, where the keyboard is. */
  function key(name: string, shiftKey = false): void {
    (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', { key: name, shiftKey, bubbles: true, cancelable: true }));
  }

  it('opens on Sign in, as a window named Play Online, with the way on as a guest at its foot and no Back to Lobby', () => {
    const { onContinue, navigate } = openWindow(GUEST);
    expect(view()).toBe('sign-in');
    expect(need('#account-title').textContent).toBe('Play Online');
    const box = need('#signin-window');
    expect([box.getAttribute('role'), box.getAttribute('aria-modal'), box.getAttribute('aria-labelledby')]).toEqual(['dialog', 'true', 'account-title']);
    expect(box.contains(need('#account-screen'))).toBe(true);
    expect([button('create').textContent, button('sign-in').getAttribute('aria-pressed')]).toEqual(['Create account', 'true']);
    expect([field('email').autocomplete, field('password').autocomplete]).toEqual(['username', 'current-password']);
    expect(button('forgot').textContent).toBe('Forgot your password?');
    expect($('#btn-account-back')).toBeNull();
    expect(foot()).toEqual({ text: 'Casual games need no account.', button: 'Continue as guest' });
    need('#btn-signin-continue').click();
    expect(onContinue).toHaveBeenCalledTimes(1);
    expect(navigate).not.toHaveBeenCalled();
  });

  it('signs in as the page does', async () => {
    const { account, mm } = openWindow(GUEST);
    type('email', EMAIL);
    type('password', PASSWORD);
    await press('sign-in-go');
    expect(account.signIn).toHaveBeenCalledExactlyOnceWith(EMAIL, PASSWORD, mm);
  });

  it('makes an account as the page does, then asks for the email to be verified, and Continue leads on', async () => {
    const { account, onContinue } = openWindow(GUEST);
    await press('create');
    expect(view()).toBe('create');
    type('username', 'Fox');
    type('email', EMAIL);
    type('password', PASSWORD);
    const made = hold<Created>();
    account.create.mockReturnValue(made.promise);
    await press('create-go');
    expect(account.create).toHaveBeenCalledExactlyOnceWith({ username: 'Fox', email: EMAIL, password: PASSWORD });
    account.set(UNVERIFIED); // the account is there before the answer
    made.resolve(DONE);
    await settle();
    expect(view()).toBe('verify');
    expect(need('#account-title').textContent).toBe('Verify your email');
    expect(all()).toContain(EMAIL);
    expect(message()).toEqual({ tone: 'good', text: 'Your account is made.' });
    expect(foot()).toEqual({ text: null, button: 'Continue' });
    need('#btn-signin-continue').click();
    expect(onContinue).toHaveBeenCalledTimes(1);
  });

  it.each([['username', NO_NAME], ['verify', UNVERIFIED], ['inbox', TAKEN], ['ready', READY]] as const)(
    'has no Sign out (%s): the lobby is where the window leads', (step, state) => {
      openWindow(state);
      expect(view()).toBe(step);
      expect($('#btn-account-sign-out')).toBeNull();
      expect(foot()).toEqual({ text: null, button: 'Continue' });
    });

  it('a player whose sign-in was lost gets Sign in again, and can play on as a guest', async () => {
    const { account } = openWindow(SIGNED_OUT);
    expect(all()).toContain('You were signed out.');
    await press('guest');
    expect(account.stayGuest).toHaveBeenCalledTimes(1);
    expect(view()).toBe('create');
    expect(foot().button).toBe('Continue as guest');
  });

  it('Esc closes it, and Tab goes round inside it', () => {
    const { onClose } = openWindow(GUEST);
    const last = need('#btn-signin-continue');
    last.focus();
    key('Tab');
    expect(document.activeElement).toBe(button('create'));
    key('Tab', true);
    expect(document.activeElement).toBe(last);
    field('email').focus();
    key('Tab'); // inside the window, the browser's own Tab
    expect(document.activeElement).toBe(field('email'));
    key('Escape');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it.each([['a mouse', true, '#account-email'], ['a touch screen', false, '#signin-window']] as const)(
    'gives the keyboard to the window as it opens: with %s, to %s', async (_, fine, target) => {
      vi.stubGlobal('matchMedia', (query: string) => ({ matches: fine && query === '(pointer: fine)' }));
      openWindow(GUEST);
      expect(document.activeElement).not.toBe(need(target));
      await settle();
      expect(document.activeElement).toBe(need(target));
    });

  it('leaves the keyboard where the player has put it before the window gave it a place', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(pointer: fine)' }));
    openWindow(GUEST);
    field('password').focus(); // a quick player, or a password manager
    await settle();
    expect(document.activeElement).toBe(field('password'));
  });

  it('once it is gone, takes no keys any more', () => {
    const { screen, onClose } = openWindow(GUEST);
    screen.destroy();
    document.body.append(screen.getElement()); // even where it is still on the page
    key('Escape');
    expect(onClose).not.toHaveBeenCalled();
  });
});
