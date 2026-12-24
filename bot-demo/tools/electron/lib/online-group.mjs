// The visits that need the emulators: C6, C8, C9, C10, C17 and the online part of C4. One player on
// one profile: first time online, a crash, back again for a match, closed in the middle of it,
// back for the rest.
import { join } from 'node:path';
import { watchConsole } from './console-check.mjs';
import { checkMatch } from './match-check.mjs';
import {
  MISSING_MATCH, checkCrash, checkGoodbye, checkOriginHeaders, checkPresence, checkReload, checkSamePlayer, checkSignIn, refusedOrigin, tourOnlineScreens, untilOnDisk,
} from './online-checks.mjs';
import { goOnline } from './screens.mjs';
import { checkSignInWindow } from './signin-check.mjs';
import { APP, sdkChunks } from './stage.mjs';

export async function onlineGroup(run) {
  const { backend, checks, desktops, ports, shot } = run;
  const { C4, C5, C6, C8, C9, C10, C17 } = checks;
  const chunks = sdkChunks(join(APP, 'dist'));
  const profile = desktops.profile('player');

  const allow = [...desktops.allow, `127.0.0.1:${ports.anyServer}`];
  const first = await C6.part('Starting the app', () => desktops.start('first time online', profile, { allow }));
  if (!first) return;
  const me = await C6.part('Play Online', () => checkSignIn(C6, first, backend, chunks), () => shot(first.page, 'sign-in-failed'));
  if (!me) {
    await C5.part('Console', () => watchConsole(C5, first));
    await first.kill();
    return;
  }
  await shot(first.page, 'lobby');
  await C17.part("Play Online's window", () => checkSignInWindow(C17, first, shot), () => shot(first.page, 'signin-window-failed'));
  await C6.part('What a server sees', () => checkOriginHeaders(C6, first, ports.anyServer));
  await C9.part('Presence', () => checkPresence(C9, first, backend, me, chunks));
  await C4.part('The online screens', () => tourOnlineScreens(C4, first.page), () => shot(first.page, 'online-screens-failed'));
  await C8.part('location.reload()', () => checkReload(C8, first.page, me));
  await C5.part('Console', () => watchConsole(C5, first, [MISSING_MATCH, ...refusedOrigin(ports.anyServer)]));
  await C8.part('The player on the disk', () => untilOnDisk(C8, first, me));
  await C9.part('A crash', () => checkCrash(C9, first, backend, me));

  const second = await C8.part('Starting the app after a crash', () => desktops.start('after a crash', profile));
  if (!second) return;
  const again = await C8.part('Play Online after a crash', () => goOnline(second.page, 'the app'));
  if (again) checkSamePlayer(C8, me, again, 'samePlayerAfterACrash');
  let last = second;
  if (again && run.wants('C10')) {
    last = await C10.part('The match', () => checkMatch(run, second, profile, me), () => shot(desktops.open?.page, 'match-failed')) ?? desktops.open;
  }
  if (!last || last.ended) return;
  await C5.part('Console', () => watchConsole(C5, last));
  await C9.part('Closing the app', () => checkGoodbye(C9, last, backend, me));

  const third = await C8.part('Starting the app once more', () => desktops.start('after closing', profile));
  if (!third) return;
  const once = await C8.part('Play Online once more', () => goOnline(third.page, 'the app'));
  if (once) checkSamePlayer(C8, me, once, 'samePlayerAfterClosing');
  await C5.part('Console', () => watchConsole(C5, third));
  await C9.part('Closing the app again', () => checkGoodbye(C9, third, backend, me));
}
