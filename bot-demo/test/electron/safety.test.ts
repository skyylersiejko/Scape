import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { builtSettings, emulatorSettings, projectsOf, realFirebase } from '../../tools/electron/lib/safety.mjs';

/**
 * The search that stands between the packaged-app check and the live Firebase project
 * (tools/electron/lib/safety.mjs): the check refuses to start an app in which it finds anything.
 */

// Put together here, so that no file of the repository holds something that looks like a key.
const KEY = `AIza${'SyD-9tSrke72PouQMnMX-a7eZSW0jkFMBWY'}`;
const APP_ID = ['1', '123456789012', 'web', '0a1b2c3d4e5f6a7b8c9d0e'].join(':');

describe('realFirebase', () => {
  it.each([
    ['an API key', `apiKey:"${KEY}",`, 'API key'],
    ['an app id', `appId:"${APP_ID}"`, 'app id'],
    ['a database address', 'databaseURL:"https://scape-live-default-rtdb.firebaseio.com"', 'project host'],
    ['a regional database address', 'https://scape-live.europe-west1.firebasedatabase.app', 'project host'],
    ['a sign-in domain', 'authDomain:"scape-live.firebaseapp.com"', 'project host'],
    ['a storage bucket', 'storageBucket:"scape-live.appspot.com"', 'project host'],
    ['a known project id anywhere', 'const p="scape-fc6ca";', 'project id'],
  ])('finds %s', (_what, text, kind) => {
    expect(realFirebase(text, ['scape-fc6ca']).map((hit) => hit.kind)).toContain(kind);
  });

  it('finds every one of several, and never repeats a whole key', () => {
    const found = realFirebase(`a="${KEY}";b="${APP_ID}";c="scape-live.web.app"`, []);
    expect(found).toHaveLength(3);
    expect(JSON.stringify(found)).not.toContain(KEY);
  });

  it('lets the demo projects and the SDK\'s own code pass', () => {
    const code = [
      'https://demo-scape-p1-electron-default-rtdb.firebaseio.com',
      'demo-scape.firebaseapp.com',
      '`https://${e}-default-rtdb.firebaseio.com`', // how the SDK builds an address from a project id
      '"firebaseio.com"', '".firebaseio.com"', 'identitytoolkit.googleapis.com', 'securetoken.googleapis.com',
      'apiKey:"demo-key"',
    ].join(';');
    expect(realFirebase(code, ['scape-fc6ca'])).toEqual([]);
  });
});

describe('projectsOf', () => {
  it('knows the project this repository deploys to', () => {
    const file = readFileSync(fileURLToPath(new URL('../../../.firebaserc', import.meta.url)), 'utf8');
    const projects = projectsOf(file);
    expect(projects.length).toBeGreaterThan(0);
    expect(realFirebase(`x="${projects[0]}"`, projects)).toEqual([{ kind: 'project id', value: projects[0] }]);
  });

  it('takes every alias, once', () => {
    expect(projectsOf('{"projects":{"default":"a","live":"b","again":"a"}}')).toEqual(['a', 'b']);
  });
});

describe('the settings inside the build', () => {
  const built = (mode: string, project: string) => `e={BASE_URL:"./",VITE_FB_MODE:"${mode}",VITE_FB_PROJECT_ID:"${project}",VITE_FB_AUTH_PORT: "9199"}`;

  it('are read from the code', () => {
    expect(emulatorSettings(builtSettings(built('emulator', 'demo-scape-x')))).toEqual({
      VITE_FB_MODE: 'emulator', VITE_FB_PROJECT_ID: 'demo-scape-x', VITE_FB_AUTH_PORT: '9199',
    });
  });

  it.each([
    ['for another mode', built('production', 'demo-scape-x')],
    ['for a project that is not a demo', built('emulator', 'scape-fc6ca')],
    ['missing', 'console.log("no settings at all")'],
    ['two that disagree', built('emulator', 'demo-scape-x') + built('emulator', 'demo-scape-y')],
  ])('are refused when they are %s', (_why, code) => {
    expect(emulatorSettings(builtSettings(code))).toBeNull();
  });
});
