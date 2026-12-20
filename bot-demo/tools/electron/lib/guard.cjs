// The staged app's safety rules, apart from Electron so that test/electron can test them.
// CommonJS: wrapper.cjs requires it inside the staged app, which holds a copy.
'use strict';

const path = require('node:path');

/** A file the check writes into every profile it makes. The wrapper refuses a profile without it. */
const PROFILE_MARKER = '.scape-electron-check';

/**
 * Whether `dir` is a profile the check made: an absolute path with the marker file in it.
 * `fs` is node:fs (or a stand-in).
 */
function isThrowawayProfile(dir, fs) {
  if (typeof dir !== 'string' || dir === '' || !path.isAbsolute(dir)) return false;
  return fs.existsSync(path.join(dir, PROFILE_MARKER));
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost']);

function hostOf(entry) {
  const [, host, port] = /^([\w.-]+):(\d{1,5})$/.exec(entry) ?? [];
  if (!host || Number(port) < 1 || Number(port) > 65535) throw new Error(`not a host:port: ${JSON.stringify(entry)}`);
  return host;
}

/**
 * What the app may reach: `allow`, "host:port" pairs on this Mac, and `redirect`, other hosts'
 * "host:port" → a "host:port" on this Mac that answers in their place. Throws on an address that
 * is not on this Mac, so no setting can open a way out.
 */
function network({ allow = [], redirect = {} }) {
  for (const entry of [...allow, ...Object.values(redirect)]) {
    if (!LOOPBACK.has(hostOf(entry))) throw new Error(`${entry} is not on this Mac`);
  }
  const reachable = new Set([...allow, ...Object.keys(redirect)]);
  const defaults = { 'http:': '80', 'ws:': '80', 'https:': '443', 'wss:': '443' };
  return {
    /** Whether a request may leave the app: host and port must both be listed. */
    allows(url) {
      let parsed;
      try {
        parsed = new URL(url);
      } catch {
        return false;
      }
      if (!(parsed.protocol in defaults)) return false;
      return reachable.has(`${parsed.hostname}:${parsed.port || defaults[parsed.protocol]}`);
    },
    /** Chromium's host-resolver-rules: a redirected host leads to its stand-in, no other name or address leads anywhere. */
    hostRules: [
      ...Object.entries(redirect).map(([from, to]) => `MAP ${hostOf(from)} ${to}`),
      'MAP * ~NOTFOUND',
      ...[...new Set(allow.map(hostOf))].map((host) => `EXCLUDE ${host}`),
    ].join(' , '),
  };
}

module.exports = { PROFILE_MARKER, isThrowawayProfile, network };
