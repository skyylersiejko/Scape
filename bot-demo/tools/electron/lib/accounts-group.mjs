// C7: email and password. Two halves:
//
// - What the Auth SDK does in the packaged page, without any screen: turn a guest into an account,
//   verify the address, sign out and in, refuse a wrong password, and stay signed in after a
//   relaunch. It uses its own Firebase app ("check") beside the game's, so this works already.
// - The accounts screen, played as a player would. Until p1-accounts has built it, C7 is pending.
//   On a Mac, pasting into its fields needs the app to have an Edit menu.
import { join } from 'node:path';
import { watchConsole } from './console-check.mjs';
import { firstLine } from './report.mjs';
import { goOnline, goTo, lobbyName, opened } from './screens.mjs';
import { APP, sdkChunks } from './stage.mjs';
import { AUTH_USER_KEY, sleep, text, until } from './suite.mjs';

/** How the accounts screen is recognised and operated. If p1-accounts names things differently, change this. */
const SCREEN = {
  route: '#/account',
  notBuiltYet: "Accounts aren't available yet.",
  create: /\b(create|sign up|register)\b/i,
  signIn: /\b(sign in|log in)\b/i,
  signOut: /\b(sign out|log out)\b/i,
};

/** What the browser prints when the server refuses the wrong password. */
const WRONG_PASSWORD = {
  id: 'wrong-password',
  why: 'one sign-in uses a wrong password on purpose',
  text: /\b400\b/,
  url: /accounts:signInWithPassword/,
};

/** The screen is there, but this script does not know how to use it. */
class CannotOperate extends Error {}

export async function accountsGroup(run) {
  const { backend, checks: { C5, C7 }, desktops, shot } = run;
  const chunks = sdkChunks(join(APP, 'dist'));
  const profile = desktops.profile('account');
  const stamp = Date.now();
  const account = (n) => ({
    email: `electron-${stamp + n}@test.invalid`,
    password: `Check-${crypto.randomUUID()}`,
    username: `Check_${(stamp + n).toString(36)}`,
  });

  const first = await C7.part('Starting the app', () => desktops.start('account', profile));
  if (!first) return;
  const sdk = await C7.part('Email and password through the SDK', () => checkSdk(C7, first.page, backend, chunks, account(1)));
  const played = await C7.part('The accounts screen', () => playScreen(C7, first, account(2)), () => shot(first.page, 'account-failed'));
  await C7.part('The Edit menu', () => checkEditMenu(C7, first, { needed: Boolean(played) }));
  await C5.part('Console', () => watchConsole(C5, first, [WRONG_PASSWORD]));
  await first.quit();
  if (!sdk && !played) return;

  await C7.part('After a relaunch', async () => {
    const second = await desktops.start('account again', profile);
    if (sdk) {
      const now = await withCheckApp(second.page, backend, chunks, '({ uid: auth.currentUser?.uid ?? null, email: auth.currentUser?.email ?? null })');
      C7.fact('sdkAfterARelaunch', { stillSignedIn: now.uid === sdk.uid && now.email === sdk.email });
      C7.expect(now.uid === sdk.uid && now.email === sdk.email, 'The account is signed out after a relaunch.');
    }
    if (played) {
      const me = await goOnline(second.page, 'the account');
      C7.fact('screenAfterARelaunch', { stillSignedIn: me.uid === played.uid, sameName: me.name === played.name });
      C7.expect(me.uid === played.uid, 'Another player after a relaunch with an account.');
      C7.expect(me.name === played.name, 'Another name after a relaunch with an account.');
    }
    await watchConsole(C5, second);
    await second.quit();
  });
}

/**
 * On a Mac, Cmd+C, V, X and A in a text field are entries of the app's Edit menu, and without one
 * they do nothing. A problem as soon as there are fields to paste a password into, a note until then.
 */
async function checkEditMenu(check, desktop, { needed }) {
  if (process.platform !== 'darwin') return;
  const canPaste = await desktop.app.evaluate(({ Menu }) =>
    Menu.getApplicationMenu()?.items.some((menu) => menu.submenu?.items.some((entry) => entry.role === 'paste')) ?? false);
  check.fact('macEditMenu', canPaste);
  if (canPaste) return;
  const what = 'On a Mac, Cmd+V, Cmd+C and Cmd+A do nothing in the app\'s text fields, so nobody can paste an email or a password.';
  const cause = 'electron/main.cjs removes the menu, and with it these keys.';
  const fix = 'On the Mac, set a menu with the roles appMenu and editMenu instead of none.';
  if (needed) check.problem(what, { cause, fix, when: 'now' });
  else check.note(`${what} ${cause} ${fix} Hardly anybody notices yet: the only field to type in is the number in the Evolve dialog.`);
}

// ── The SDK ───────────────────────────────────────────────────────────────────

/**
 * An expression over the SDK's auth module (U) and a signed-in state of our own (auth): the
 * Firebase app "check", kept in localStorage as the game keeps its own.
 */
function withCheckApp(page, backend, chunks, expression) {
  const { apiKey, projectId } = backend.config;
  return page.evaluate(`(async () => {
    const [A, U] = await Promise.all([import(${JSON.stringify(chunks.app)}), import(${JSON.stringify(chunks.auth)})]);
    let app = A.getApps().find((a) => a.name === 'check');
    if (!app) {
      app = A.initializeApp(${JSON.stringify({ apiKey, projectId })}, 'check');
      const fresh = U.initializeAuth(app, { persistence: U.browserLocalPersistence });
      U.connectAuthEmulator(fresh, ${JSON.stringify(`http://${backend.auth}`)}, { disableWarnings: true });
    }
    const auth = U.getAuth(app);
    await auth.authStateReady();
    return (${expression});
  })()`);
}

async function checkSdk(check, page, backend, chunks, { email, password }) {
  const run = (expression) => withCheckApp(page, backend, chunks, expression);
  const credential = `${JSON.stringify(email)}, ${JSON.stringify(password)}`;

  const guest = await run('U.signInAnonymously(auth).then(({ user }) => user.uid)');
  const linked = await run(`U.linkWithCredential(auth.currentUser, U.EmailAuthProvider.credential(${credential})).then(async ({ user }) => {
    const token = await user.getIdTokenResult(true);
    return { uid: user.uid, guest: user.isAnonymous, provider: token.signInProvider, project: token.claims.aud };
  })`);
  await run('U.sendEmailVerification(auth.currentUser).then(() => true)');
  await backend.openVerificationLink(linked.project, email);
  const verified = await run(`auth.currentUser.reload()
    .then(() => auth.currentUser.getIdTokenResult(true)).then((token) => token.claims.email_verified)`);
  const signedOut = await run('U.signOut(auth).then(() => auth.currentUser === null)');
  const refused = await run(`U.signInWithEmailAndPassword(auth, ${JSON.stringify(email)}, "not the password").then(() => "accepted", (error) => error.code)`);
  const back = await run(`U.signInWithEmailAndPassword(auth, ${credential}).then(({ user }) => user.uid)`);

  check.fact('sdk', {
    linkKeepsThePlayer: linked.uid === guest, isStillAGuest: linked.guest, provider: linked.provider, verified, signedOut, wrongPassword: refused, signInFindsThePlayer: back === guest,
  });
  check.expect(linked.uid === guest && !linked.guest, 'Adding an email to the guest made another player.');
  check.expect(verified === true, 'The address is not verified after its link was opened.');
  check.expect(signedOut, 'Signing out did not work.');
  check.expect(/^auth\/(wrong-password|invalid-credential|invalid-login-credentials)$/.test(refused), `A wrong password ended in ${refused}.`);
  check.expect(back === guest, 'Signing in again found another player.');
  return { uid: guest, email };
}

// ── The accounts screen ───────────────────────────────────────────────────────

/** Creates an account from the app's guest, signs out, signs in again. Null while the screen can't be played. */
async function playScreen(check, desktop, { email, password, username }) {
  const { page } = desktop;
  const me = await goOnline(page, 'the app');
  await openAccount(page);
  if ((await page.evaluate(() => document.querySelector('#app').textContent)).includes(SCREEN.notBuiltYet)) {
    check.pending('The accounts screen does not exist yet (p1-accounts builds it). What the Auth SDK does underneath works in the packaged app; '
      + 'run this script again once the screen is in.');
    return null;
  }
  const isAccount = (user) => user?.email === email;
  try {
    await send(page, SCREEN.create, { email, password, username }, isAccount);
    const kept = (await storedUser(page)).uid === me.uid;
    await openAccount(page);
    await pressText(page, SCREEN.signOut);
    await until('signed out', () => storedUser(page), (user) => user !== undefined && user?.uid !== me.uid, 20_000);
    await openAccount(page);
    await desktop.look(); // the app may have made a new guest by now: it has to be deleted too
    await send(page, SCREEN.signIn, { email, password }, isAccount);
    const again = (await storedUser(page)).uid === me.uid;
    await openLobby(page);
    await until('the lobby', () => text(page, '#lobby-connection'), (state) => state === 'Connected', 20_000);
    const name = await lobbyName(page);
    check.fact('screen', {
      createKeepsThePlayer: kept, signsOut: true, signInFindsThePlayer: again, theLobbyShows: name === username ? 'the username' : 'a guest name',
    });
    check.expect(kept, 'Creating an account made another player.');
    check.expect(again, 'Signing in again found another player.');
    return { uid: me.uid, name };
  } catch (error) {
    if (!(error instanceof CannotOperate)) throw error;
    check.pending(`The accounts screen is there, but this script cannot operate it: ${error.message} Adapt SCREEN in tools/electron/lib/accounts-group.mjs.`);
    return null;
  }
}

/** Who the game says is signed in: null for nobody, undefined while the page reloads. Never the tokens. */
const storedUser = (page) => page.evaluate((key) => {
  const user = JSON.parse(localStorage.getItem(key) ?? 'null');
  return user && { uid: user.uid, email: user.email ?? null };
}, AUTH_USER_KEY).catch(() => undefined);

/** Opens the lobby; signing in and out reload the page, so the app may have to come up first. */
async function openLobby(page) {
  await sleep(500);
  await page.waitForFunction(() => document.querySelector('#app')?.childElementCount > 0);
  await goTo(page, '#/lobby');
  await page.waitForSelector('#lobby-connection');
}

async function openAccount(page) {
  await openLobby(page);
  await goTo(page, SCREEN.route);
  await opened(page);
}

/**
 * Fills in the form on the screen and presses the last button that says `what`, until `done`. A
 * form behind a tab or a link of the same words takes two rounds: the first opens it. An empty
 * text field can only be the username: the email and the password have fields of their own kind.
 */
async function send(page, what, { email, password, username = null }, done) {
  for (let round = 1; round <= 3; round += 1) {
    try {
      const emails = page.locator('input[type="email"]:visible');
      if (await emails.count()) await emails.first().fill(email);
      for (const field of await page.locator('input[type="password"]:visible').all()) await field.fill(password);
      if (username !== null) {
        for (const field of await page.locator('input[type="text"]:visible, input:not([type]):visible').all()) {
          if ((await field.inputValue()) === '') await field.fill(username);
        }
      }
      for (const box of await page.locator('input[type="checkbox"]:visible').all()) await box.check();
      await pressText(page, what);
    } catch (error) {
      throw error instanceof CannotOperate ? error : new CannotOperate(`${firstLine(error)}.`);
    }
    const user = await until(String(what), () => storedUser(page), (now) => Boolean(now && done(now)), 5_000).catch(() => null);
    if (user) return;
  }
  const says = await page.evaluate(() => document.querySelector('#app').innerText.replace(/\s+/g, ' ').slice(0, 300)).catch(() => '');
  throw new CannotOperate(`The form behind ${what} does not finish; the screen says: "${says}".`);
}

async function pressText(page, what) {
  await page.evaluate(() => { window.__check.yes = true; });
  const all = await page.locator('button:visible, a:visible, [role="tab"]:visible').all();
  for (const button of all.reverse()) {
    if (what.test((await button.textContent()) ?? '') && await button.isEnabled()) {
      await button.click();
      return;
    }
  }
  throw new CannotOperate(`No button says ${what}.`);
}
