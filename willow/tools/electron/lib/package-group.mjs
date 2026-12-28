// C13: C1, C3, C5, C8 and C16 again in the package that electron-builder makes: the files are in one
// archive (app.asar), and Electron runs as the app itself. And what only a package has: the app's updater.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { watchConsole } from './console-check.mjs';
import { checkReload, checkSamePlayer } from './online-checks.mjs';
import { buildPackage, removePackage } from './package.mjs';
import { checkStudy } from './learning-check.mjs';
import { checkOrigin, checkPictures } from './page-checks.mjs';
import { Check } from './report.mjs';
import { goOnline } from './screens.mjs';
import { assertSafe } from './stage.mjs';
import { until } from './suite.mjs';

/**
 * The updater (electron/updates.cjs) looks for a new version some seconds after the start. Here it can't reach
 * anybody, so it must fail, for that reason, with nothing on the screen: then it was in the package and had its feed.
 */
async function checkUpdater(check, { app, page }, profile) {
  const { state: look } = await until('the updater\'s first look', () => page.evaluate(() => window.electronAPI.update.state()),
    ({ state }) => state !== 'none' && state !== 'looking', 30_000);
  const why = readFileSync(join(profile, 'updates.log'), 'utf8').split('\n').find((line) => line.includes('net::'))?.replace(/^\S+ /, '') ?? null;
  check.fact('updaterWithoutNetwork', { look, why, windows: await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length) });
  check.expect(look === 'failed' && why !== null, `The updater did not fail for want of a network (${look}): see updates.log in the profile.`);
}

export async function packageGroup({ checks: { C13 }, desktops, keep, shot }) {
  const made = await C13.part('electron-builder', async () => buildPackage());
  if (!made?.ok) {
    if (made) C13.skip(made.reason);
    return;
  }
  C13.measure('packageMegabytes', made.megabytes);
  C13.fact('feed', made.feed);
  C13.expect(made.wanted.length > 0 && made.wanted.every((line) => made.feed.includes(line)), `The package looks for new versions at [${made.feed}], not at [${made.wanted}].`);
  const again = { C1: new Check('C1'), C3: new Check('C3'), C5: new Check('C5'), C8: new Check('C8'), C16: new Check('C16') };
  const profile = desktops.profile('package');
  const start = (label) => desktops.start(label, profile, { executable: made.executable });
  try {
    assertSafe(made.resources);
    await C13.part('The package', async () => {
      const first = await start('package');
      C13.fact('isPackaged', await first.app.evaluate(({ app }) => app.isPackaged));
      await checkOrigin(again.C1, first);
      await checkPictures(again.C3, first);
      await checkStudy(again.C16, first, shot);
      const me = await goOnline(first.page, 'the package');
      await shot(first.page, 'package-lobby');
      await checkReload(again.C8, first.page, me);
      await checkUpdater(C13, first, profile);
      await watchConsole(again.C5, first);
      await first.quit();

      const second = await start('package again');
      checkSamePlayer(again.C8, me, await goOnline(second.page, 'the package'), 'samePlayerAfterClosing');
      await watchConsole(again.C5, second);
      await second.quit();
    });
    C13.expect(C13.facts.isPackaged !== false, 'Electron does not run as a packaged app.');
    for (const [id, check] of Object.entries(again)) C13.include(id, check);
    C13.note('The package was made with the project\'s own settings, but with another name and id, the check\'s entry file, and unsigned. Signing, notarization, '
      + 'the disk image, a real update and the packages for Windows and Linux were not tried.');
  } finally {
    await desktops.stopAll();
    if (!keep) removePackage();
  }
}
