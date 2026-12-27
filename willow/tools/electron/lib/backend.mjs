// Scape's local Firebase emulators, as the built app will find them: the addresses come from the
// settings inside the build, never from here. Owner access to this run's own namespace, and only
// to users this run made.
import { CannotRun } from './stage.mjs';
import { Namespace, resolveOnlineConfig, until } from './suite.mjs';

export class Backend {
  /** `env`: the build's VITE_FB_* settings (stage.mjs, inspect). */
  constructor(env) {
    const resolved = resolveOnlineConfig(env);
    if (!resolved.ok) throw new CannotRun(`the build cannot go online: ${resolved.reason}`);
    this.config = resolved.config;
    this.auth = `${this.config.emulatorHost}:${this.config.authPort}`;
    this.database = `${this.config.emulatorHost}:${this.config.databasePort}`;
    this.ns = new Namespace(this.config.projectId);
    /** The players this run made. Only these are ever deleted. */
    this.players = new Set();
  }

  /** What the app may reach. */
  get addresses() {
    return [this.auth, this.database];
  }

  /** Throws when an emulator does not answer, or when the suites' variables point elsewhere. */
  async assertUp() {
    const elsewhere = process.env.FIREBASE_DATABASE_EMULATOR_HOST;
    if (elsewhere && elsewhere !== this.database) {
      throw new CannotRun(`FIREBASE_DATABASE_EMULATOR_HOST is ${elsewhere}, but the app uses ${this.database}; unset it`);
    }
    for (const [what, url] of [
      ['Auth', `http://${this.auth}/emulator/v1/projects/${this.config.projectId}/config`],
      ['Database', `http://${this.database}/.json?ns=${this.config.namespace}&shallow=true`],
    ]) {
      const answer = await fetch(url, { headers: { Authorization: 'Bearer owner' } }).catch((error) => error);
      if (!(answer instanceof Response) || !answer.ok) {
        throw new CannotRun(`the ${what} emulator does not answer (${answer instanceof Response ? `HTTP ${answer.status}` : answer.cause?.code ?? answer.message})`);
      }
    }
  }

  /** An empty namespace with the production rules (database.rules.json). */
  prepare() {
    return this.ns.prepare('production');
  }

  /** Empties the namespace again, with open rules, as the two-browser suites leave theirs. */
  restore() {
    return this.ns.restore();
  }

  presence(uid) {
    return this.ns.rest(`presence/${uid}`);
  }

  /** Resolves to how long it took until the player's presence says `on`. */
  async untilPresence(uid, on, timeoutMs = 15_000) {
    const from = performance.now();
    await until(`presence on: ${on}`, () => this.presence(uid), (row) => row?.on === on, timeoutMs);
    return Math.round(performance.now() - from);
  }

  /**
   * Opens the link of the last verification mail to `email`, as the player's browser would. The
   * emulator keeps the mails per project; `project` is the one the player's token names.
   */
  async openVerificationLink(project, email) {
    const answer = await fetch(`http://${this.auth}/emulator/v1/projects/${project}/oobCodes`, { headers: { Authorization: 'Bearer owner' } });
    const { oobCodes = [] } = await answer.json();
    const mail = oobCodes.filter((code) => code.email === email && code.requestType === 'VERIFY_EMAIL').pop();
    if (!mail) throw new Error('no verification mail was sent');
    const link = new URL(mail.oobLink);
    if (link.host !== this.auth) throw new Error('the verification link leads away from the emulator');
    const opened = await fetch(link);
    if (!opened.ok) throw new Error(`the verification link answered HTTP ${opened.status}`);
  }

  /** Deletes the Auth users this run made, one by one. Resolves to how many are gone; `players` keeps the rest. */
  async deletePlayers() {
    let gone = 0;
    for (const uid of this.players) {
      const answer = await fetch(`http://${this.auth}/identitytoolkit.googleapis.com/v1/accounts:delete?key=${this.config.apiKey}`, {
        method: 'POST',
        headers: { Authorization: 'Bearer owner', 'content-type': 'application/json' },
        body: JSON.stringify({ localId: uid }),
      }).catch(() => null);
      if (answer?.ok) {
        gone += 1;
        this.players.delete(uid);
      }
    }
    return gone;
  }
}
