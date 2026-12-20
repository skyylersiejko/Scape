// The way of the prune, and of the sweep beside it, to the database: the REST API with owner
// rights, so the security rules don't apply. Two kinds, and nothing else:
//
//   emulatorDatabase()  the local emulator (the default). Only a loopback host and only a
//                       demo- project: it can never reach a real database.
//   liveDatabase()      the real project, for its owner. Only --live builds it (lib/live.mjs, for
//                       prune.mjs and sweep.mjs), with a database URL and an access token from
//                       the owner's own login, both given on the command line's terms. No test
//                       uses it.
//
// Both answer get(path, {shallow, query}), remove(paths) and update(values). Plain Node 24, no
// dependencies.

const LOOPBACK_HOST_RE = /^(127\.0\.0\.1|localhost|\[::1\]):[0-9]{1,5}$/;
/** An emulator project: demo- ids can't name a real project. */
export const DEMO_PROJECT_RE = /^demo-[a-z0-9-]{1,50}$/;
const ATTEMPTS = 3;

/**
 * @typedef {object} Database
 * @property {string} label Where it points, for the output.
 * @property {boolean} live Whether it is the real project.
 * @property {(path: string, opts?: { shallow?: boolean, query?: Record<string, string> }) => Promise<any>} get
 *   query: REST query parameters, values as the REST API wants them (orderBy: '"on"', equalTo: 'true').
 * @property {(paths: string[]) => Promise<void>} remove Deletes every path in one update: all or nothing.
 * @property {(values: Record<string, unknown>) => Promise<void>} update Writes every path in one update: all
 *   or nothing. A value { '.sv': 'timestamp' } becomes the server's time.
 */

/**
 * The emulator's namespace of a demo- project.
 * @param {{ host: string, project: string }} where host:port of the database emulator
 * @returns {Database}
 */
export function emulatorDatabase({ host, project }) {
  if (!LOOPBACK_HOST_RE.test(host)) throw new Error(`the emulator must be on this machine (127.0.0.1:<port>), not ${JSON.stringify(host)}`);
  if (!DEMO_PROJECT_RE.test(project)) throw new Error(`an emulator project starts with demo-, not ${JSON.stringify(project)}`);
  const namespace = `${project}-default-rtdb`;
  return restDatabase({
    base: `http://${host}`,
    params: { ns: namespace },
    auth: 'Bearer owner',
    label: `the emulator at ${host}, namespace ${namespace}`,
    live: false,
  });
}

/**
 * The real database, with the owner's access token. Only --live calls this (lib/live.mjs).
 * @param {{ url: string, token: string }} where
 * @returns {Database}
 */
export function liveDatabase({ url, token }) {
  const u = new URL(url);
  if (u.protocol !== 'https:' || u.search || u.hash || (u.pathname !== '/' && u.pathname !== '')) {
    throw new Error('--database-url is the database address alone, https://… with no path');
  }
  if (LOOPBACK_HOST_RE.test(u.host) || u.hostname === '127.0.0.1' || u.hostname === 'localhost') {
    throw new Error('--live is for the real database; the emulator needs no --live');
  }
  if (!token || /\s/.test(token)) throw new Error('the access token is missing');
  return restDatabase({ base: u.origin, params: {}, auth: `Bearer ${token}`, label: u.origin, live: true });
}

/** @returns {Database} */
function restDatabase({ base, params, auth, label, live }) {
  async function call(method, path, query, body) {
    const url = new URL(`${base}/${path}.json`);
    // The database's own parameters (the emulator's namespace) come last: no query replaces them.
    for (const [k, v] of Object.entries({ ...query, ...params })) url.searchParams.set(k, v);
    for (let attempt = 1; ; attempt += 1) {
      let res;
      try {
        res = await fetch(url, { method, headers: { Authorization: auth }, body });
      } catch (error) {
        if (attempt < ATTEMPTS) {
          await wait(500 * attempt);
          continue;
        }
        throw new Error(`${method} /${path}: no answer (${error?.cause?.code ?? error?.message ?? error})`);
      }
      if (res.ok) return res.status === 204 ? null : res.json();
      const text = (await res.text()).slice(0, 200);
      if (res.status >= 500 && attempt < ATTEMPTS) {
        await wait(500 * attempt);
        continue;
      }
      throw new Error(`${method} /${path}: HTTP ${res.status} ${text}`);
    }
  }
  return {
    label,
    live,
    get: (path, { shallow = false, query = {} } = {}) => call('GET', path, { ...query, ...(shallow ? { shallow: 'true' } : {}) }),
    remove: async (paths) => {
      const body = JSON.stringify(Object.fromEntries(paths.map((p) => [p, null])));
      await call('PATCH', '', { print: 'silent' }, body);
    },
    update: async (values) => {
      await call('PATCH', '', { print: 'silent' }, JSON.stringify(values));
    },
  };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
