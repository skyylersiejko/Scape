// C16: Willow learns after a game, never during one (N20.9; the owner, 24 Dec 2026: "just make sure teaching doesnt
// intterupt gameplay flow" and "teaching should be done after the game"). Learning is turned on for a stand-in
// account, in the device's records only: no server is asked. The check plays a game against Willow until she has had
// a turn, then concedes. Her study must begin only after the game, in a worker made from the app's own files
// (app://scape), and the notice at the foot of the page must say what she learned. While she studies, a timer on the
// page shows that the page never waits long. During the game the strong Willow (N29), whom a new game starts with, thinks
// in a worker of her own: that one is no study, and has to come from the app's files and answer as well.
import { openSettings, playUntilWillowMoved } from './page-checks.mjs';
import { settled } from './screens.mjs';
import { press, until } from './suite.mjs';

/** The stand-in account. Only the records on the device say who plays here. */
const OF = 'c16-check';
/** The records the check changes, and puts back afterwards: the achievements' (it names the account) and the lineage's. */
const RECORDS = ['scape_achievements_v1', 'scape_lineage_v1'];
/** Her two workers, by their files: the study (match/local/study.worker.ts) and her thinking during a game (think.worker.ts). */
const isStudy = ({ url }) => /\/study\.worker[^/]*$/.test(url);
const isThinking = ({ url }) => /\/think\.worker[^/]*$/.test(url);
/** What the notice says once the study is over (ui/WillowNotice.ts). */
const TOLD = /^(?:Willow learned \d+ moves? from you \(\d+ in all\)|Nothing new to learn this time\.)$/;
/** The most a 16 ms timer of the page may be late while she studies. */
const LATE_MS = 150;

export async function checkStudy(check, desktop, shot) {
  const { page } = desktop;
  const before = await page.evaluate((keys) => keys.map((key) => localStorage.getItem(key)), RECORDS);
  try {
    await page.evaluate(({ of, keys: [achievements, lineage] }) => {
      const record = JSON.parse(localStorage.getItem(achievements) ?? 'null') ?? {};
      localStorage.setItem(achievements, JSON.stringify({ ...record, of }));
      localStorage.setItem(lineage, JSON.stringify({ of, on: true, v: 0, e: {}, dirty: [] }));
      // Every worker the page makes from now on: whether it answered, or broke off and left the study to the page.
      const Original = window.Worker;
      const seen = [];
      window.__c16 = { Original, seen, late: 0, timer: 0 };
      window.Worker = class extends Original {
        constructor(url, options) {
          super(url, options);
          const one = { url: String(url), type: options?.type ?? 'classic', answered: false, broke: false };
          seen.push(one);
          this.addEventListener('message', () => { one.answered = true; });
          this.addEventListener('error', () => { one.broke = true; });
        }
      };
    }, { of: OF, keys: RECORDS });

    await press(page, '#btn-play');
    await press(page, '.ancient-select-card[data-id="nest_of_swarm"]');
    await page.waitForSelector('#btn-settings');
    await playUntilWillowMoved(page);
    const inTheGame = await page.evaluate(() => window.__c16.seen);
    const duringTheGame = inTheGame.filter((one) => !isThinking(one)).length;
    const thinking = inTheGame.filter(isThinking);
    await openSettings(page);
    await press(page, '#btn-settings-concede');
    await press(page, '#btn-question-confirm'); // the game's own question
    await settled(page, '#win-overlay');
    const over = Date.now();
    await page.evaluate(() => {
      const watch = window.__c16;
      let last = performance.now();
      watch.timer = setInterval(() => {
        const now = performance.now();
        watch.late = Math.max(watch.late, now - last - 16);
        last = now;
      }, 16);
    });
    const told = await until('what Willow learned', () => page.evaluate(() => document.querySelector('#willow-notice')?.textContent?.trim() ?? ''),
      (said) => TOLD.test(said), 30_000).catch(() => null);
    const tookMs = Date.now() - over;
    const after = await page.evaluate((key) => {
      const watch = window.__c16;
      clearInterval(watch.timer);
      return { seen: watch.seen, late: Math.round(watch.late), record: JSON.parse(localStorage.getItem(key) ?? 'null') };
    }, RECORDS[1]);
    if (told) await shot(page, 'willow-learned');

    const others = after.seen.filter((one) => !isThinking(one));
    const worker = others.find(isStudy) ?? null;
    const lessons = Object.values(after.record?.e ?? {}).filter(Boolean).length;
    const inAll = Number(/\((\d+) in all\)/.exec(told ?? '')?.[1] ?? 0);
    check.fact('study', {
      workersDuringTheGame: duringTheGame,
      workersAfterIt: others.length,
      fromTheApp: worker?.url.startsWith('app://scape/') ?? false,
      moduleWorker: worker?.type === 'module',
      answered: worker?.answered ?? false,
      brokeOff: worker?.broke ?? false,
      noticeTold: told !== null,
      recordKept: after.record?.of === OF && after.record?.on === true && lessons === inAll,
    });
    // How many of them there are says nothing: one that is still busy when the game moves on is ended, and another begins.
    check.fact('thinking', {
      inAWorker: thinking.length > 0,
      fromTheApp: thinking.every(({ url }) => url.startsWith('app://scape/')),
      moduleWorker: thinking.every(({ type }) => type === 'module'),
      answered: thinking.some(({ answered }) => answered),
      brokeOff: thinking.some(({ broke }) => broke),
    });
    check.expect(thinking.length > 0 && thinking.every(({ url }) => url.startsWith('app://scape/')), `The strong Willow's thinking has no worker from the app's files: ${thinking.map(({ url }) => url).join(', ') || 'none was made'}.`);
    check.expect(thinking.some(({ answered }) => answered) && !thinking.some(({ broke }) => broke), "The strong Willow's thinking broke off, or never answered.");
    check.measure('study', { tookMs, lateMs: after.late, told, lessons, worker: worker?.url ?? null });
    check.expect(duringTheGame === 0, `Willow's study began during the game: ${duringTheGame} worker(s) before it ended.`);
    check.expect(others.length === 1, `The study made ${others.length} workers after the game, not 1.`);
    check.expect(worker?.url.startsWith('app://scape/') ?? false, `The study's worker is not one of the app's files: ${worker?.url ?? 'none was made'}.`);
    check.expect(worker !== null && worker.answered && !worker.broke,
      `The study's worker ${worker?.broke ? 'broke off, and the page did the study' : 'never answered'}.`);
    check.expect(told !== null, 'The notice never said what Willow learned, 30 s after the game.');
    check.expect(after.record?.of === OF && after.record?.on === true, 'The device record of what Willow learned lost its account, or learning went off.');
    check.expect(lessons === inAll, `The notice counts ${inAll} lessons in all, the device record ${lessons}.`);
    check.expect(after.late <= LATE_MS, `A timer of the page waited ${after.late} ms longer than asked while Willow studied.`);

    await press(page, '#btn-back-lobby'); // "Back to the start page"
    await page.waitForSelector('#btn-play');
  } finally {
    await page.evaluate(({ keys, values }) => {
      keys.forEach((key, i) => (values[i] === null ? localStorage.removeItem(key) : localStorage.setItem(key, values[i])));
      const watch = window.__c16;
      if (watch) {
        clearInterval(watch.timer);
        window.Worker = watch.Original;
        delete window.__c16;
      }
    }, { keys: RECORDS, values: before }).catch(() => {});
  }
}
