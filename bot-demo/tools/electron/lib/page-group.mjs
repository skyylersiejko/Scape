// The visits to the app that need no server: C1, C2, C3, C11, C12 and the offline part of C4.
import { watchConsole } from './console-check.mjs';
import {
  checkBadNetwork, checkDownload, checkFeatures, checkKept, checkOrigin, checkPictures, checkSecondCopy, checkSha256, checkUnknownRoute, playWillow, willowMemory,
} from './page-checks.mjs';

/** What the visit without a network prints: the app's own warning, and the sign-in it could not send. */
const NO_NETWORK = [
  { id: 'no-network', why: 'one visit has no network on purpose, and Play Online says so', kind: 'console', type: 'warning', text: /^\[scape\] online play failed to start/ },
  { id: 'no-network', why: 'one visit has no network on purpose, and Play Online says so', text: /ERR_/, url: /identitytoolkit\.googleapis\.com/ },
];

export async function pageGroup({ checks, desktops, ports, shot }) {
  const { C1, C2, C3, C4, C5, C11, C12 } = checks;
  const profile = desktops.profile('page');

  const first = await C1.part('Starting the app', () => desktops.start('first start', profile));
  if (!first) return;
  await shot(first.page, 'start');
  await C1.part('The page', () => checkOrigin(C1, first));
  await C2.part('SHA-256', () => checkSha256(C2, first.page));
  await C3.part('Pictures', () => checkPictures(C3, first));
  await C11.part('Browser features', () => checkFeatures(C11, first));
  await C4.part('An unknown route', () => checkUnknownRoute(C4, first.page));
  const played = await C12.part('A game against Willow', () => playWillow(checks, first, shot).then(() => true));
  const memory = played && await C12.part('Willow\'s model', () => willowMemory(first.page));
  if (memory?.hash) await C11.part('Saving Willow\'s model', () => checkDownload(C11, first));
  await C5.part('Console', () => watchConsole(C5, first));
  await C1.part('Closing the app', async () => {
    const end = await first.quit();
    C1.fact('quitsWhenTheWindowCloses', end.code === 0);
    C1.expect(end.code === 0, `The app ended with ${JSON.stringify(end)} when its window closed.`);
  });

  if (memory) {
    await C12.part('The second start', async () => {
      const second = await desktops.start('second start', profile);
      await checkKept(checks, second, memory);
      await C11.part('A second copy of the app', () => checkSecondCopy(C11, desktops, second, (copy) => watchConsole(C5, copy)));
      await watchConsole(C5, second);
      await second.quit();
    });
  }
  await C3.part('A bad network', () => checkBadNetwork(checks, desktops, ports.silentFonts, (desktop) => watchConsole(C5, desktop, NO_NETWORK)));
}
