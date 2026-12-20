import { describe, expect, it } from 'vitest';
import guard from '../../tools/electron/lib/guard.cjs';

/** The rules the staged app runs under (tools/electron/lib/guard.cjs): which profile, which addresses. */

const { PROFILE_MARKER, isThrowawayProfile, network } = guard as {
  PROFILE_MARKER: string;
  isThrowawayProfile: (dir: unknown, fs: { existsSync: (path: string) => boolean }) => boolean;
  network: (settings: { allow?: string[]; redirect?: Record<string, string> }) => { allows: (url: string) => boolean; hostRules: string };
};

describe('isThrowawayProfile', () => {
  const disk = { existsSync: (path: string) => path === `/tmp/made/${PROFILE_MARKER}` };

  it('accepts only a folder that holds the check\'s own mark', () => {
    expect(isThrowawayProfile('/tmp/made', disk)).toBe(true);
    expect(isThrowawayProfile('/tmp/other', disk)).toBe(false);
    expect(isThrowawayProfile('/Users/someone/Library/Application Support/Scape', disk)).toBe(false);
  });

  it('refuses anything that is not an absolute path, even when the mark would be found', () => {
    const always = { existsSync: () => true };
    for (const dir of ['', 'made', './made', undefined, null, 7]) expect(isThrowawayProfile(dir, always)).toBe(false);
  });
});

describe('network', () => {
  const emulators = ['127.0.0.1:9199', '127.0.0.1:9100'];

  it('lets a request through only when host and port are both listed', () => {
    const { allows } = network({ allow: emulators });
    expect(allows('http://127.0.0.1:9199/identitytoolkit.googleapis.com/v1/accounts:signUp?key=demo-key')).toBe(true);
    expect(allows('ws://127.0.0.1:9100/.ws?v=5&ns=demo')).toBe(true);
    // The other project's emulators on this Mac, and the real services.
    for (const url of ['http://127.0.0.1:9099/', 'ws://127.0.0.1:9000/', 'http://localhost:9199/', 'https://127.0.0.1:9199.example.com/',
      'https://identitytoolkit.googleapis.com/', 'wss://scape.firebaseio.com/', 'https://fonts.googleapis.com/css2', 'ftp://127.0.0.1:9199/', 'not a url']) {
      expect(allows(url), url).toBe(false);
    }
  });

  it('knows the usual ports', () => {
    const { allows } = network({ allow: ['localhost:80', 'localhost:443'] });
    for (const url of ['http://localhost/', 'ws://localhost/', 'https://localhost/', 'wss://localhost/']) expect(allows(url), url).toBe(true);
    expect(allows('http://localhost:8080/')).toBe(false);
  });

  it('resolves no name at all except the allowed ones', () => {
    expect(network({ allow: emulators }).hostRules).toBe('MAP * ~NOTFOUND , EXCLUDE 127.0.0.1');
    expect(network({}).hostRules).toBe('MAP * ~NOTFOUND');
    expect(network({}).allows('http://127.0.0.1:9199/')).toBe(false);
  });

  it('sends a redirected host to its stand-in on this Mac, never to itself', () => {
    const { allows, hostRules } = network({ allow: emulators, redirect: { 'fonts.googleapis.com:443': '127.0.0.1:5561' } });
    expect(hostRules).toBe('MAP fonts.googleapis.com 127.0.0.1:5561 , MAP * ~NOTFOUND , EXCLUDE 127.0.0.1');
    expect(allows('https://fonts.googleapis.com/css2?family=X')).toBe(true);
    expect(allows('http://fonts.googleapis.com/css2?family=X')).toBe(false);
    expect(allows('https://fonts.gstatic.com/')).toBe(false);
  });

  it.each([
    ['an address elsewhere', { allow: ['identitytoolkit.googleapis.com:443'] }],
    ['an address in the local network', { allow: ['192.168.1.10:9199'] }],
    ['a stand-in elsewhere', { redirect: { 'fonts.googleapis.com:443': 'fonts.googleapis.com:443' } }],
    ['no port', { allow: ['127.0.0.1'] }],
    ['a port that does not exist', { allow: ['127.0.0.1:70000'] }],
    ['a rule hidden in an address', { allow: ['127.0.0.1:9199 , EXCLUDE *'] }],
    ['a rule hidden in a redirect', { redirect: { 'a:1 , EXCLUDE *': '127.0.0.1:5561' } }],
  ])('refuses %s', (_what, settings) => {
    expect(() => network(settings)).toThrow(/not on this Mac|not a host:port/);
  });
});
