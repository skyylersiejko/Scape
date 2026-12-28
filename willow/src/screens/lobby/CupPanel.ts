// The Saturday Cup in the lobby: its tab with the clock, the player's points, the rules and the table,
// and on the Play tab a small box that leads there. Both say how many have signed up, and let the player
// (CupSignUp.ts). Which cup is on and what the player has comes from net/cup.ts, which also hands in their
// games. The table, the 50 best, is followed only while the tab is on screen. Its names are no links:
// another screen would end a search for the next game.

import '../../styles/cup.css';
import { watchMissing, type Missing } from '../../net/account';
import { configOf } from '../../net/config';
import { CUP_BADGES, CUP_CROWN_MIN, CUP_QUERY_MAX, cupRowsPath, type ConfigCup, type CupRow } from '../../net/contract';
import { cupOf, cupRowOf } from '../../net/cup';
import { cupToJoin } from '../../net/cupSignUp';
import { CUPS_FILE, CUP_CLOCK_TEXT, cupClock, cupDay, cupHours, cupsFile, followCupClock, hourText, leftText, type CupClock } from '../../ui/cup';
import { el } from '../../ui/dom';
import { download } from '../../ui/download';
import { emblem, type EmblemName } from '../../ui/emblem';
import { displayText } from '../../ui/sanitize';
import { cupSignUp, line } from './CupSignUp';
import { drawnFrom, type LobbyPanel, type LobbyPanelContext } from './panels';

const pointsText = (n: number) => `${n} ${n === 1 ? 'point' : 'points'}`;

/** Every sentence of the tab and the box. */
export const CUP_TEXT = {
  loading: 'One moment…',
  none: 'No Saturday Cup is planned right now.',
  hours: (hours: string) => `${hours}, your time`,
  closing: (by: string) => `Games that began before ${by} still count.`,
  winner: 'Last winner: ',
  noPoints: 'You have no points yet.',
  points: ({ p, w, l }: CupRow) => `You have ${pointsText(p)}: ${w} won, ${l} lost.`,
  nextBadge: (badge: string, at: number) => `The ${badge} badge comes at ${at}.`,
  lastTime: ({ p }: CupRow) => `You had ${pointsText(p)} last time.`,
  play: 'Play ranked',
  rules: ({ win, run, loss }: ConfigCup): ReadonlyArray<readonly [EmblemName, string]> => [
    ['sword', 'Every ranked game that begins in those hours counts. Come and go as you like.'],
    ['crown', `A win is ${pointsText(win)}, from the third in a row ${run}. A loss you played to the end is ${loss}.`],
    ['gem', `${CUP_BADGES.bronze} points give the bronze badge, ${CUP_BADGES.silver} silver, ${CUP_BADGES.gold} gold. First place, with ${CUP_CROWN_MIN} or more, wears the crown until the next cup is over.`],
  ],
  calendar: 'Add it to my calendar',
  saved: (cups: number) => `Saved as ${CUPS_FILE}. Open it, and your calendar has the next ${cups === 1 ? 'cup' : `${cups} cups`}.`,
  failed: "The file couldn't be made.",
  table: 'The table',
  lastTable: (day: string) => `Last cup: ${day}`,
  tableLoading: 'Loading the table…',
  tableFailed: "The table can't be loaded right now.",
  nobodyYet: 'Nobody has points yet.',
  nobody: 'Nobody played.',
  boxOn: 'The Saturday Cup is on',
  boxOnUntil: (hour: string) => `Every ranked game until ${hour} counts.`,
  box: 'Saturday Cup',
} as const;

/** The points that the player has, and what comes next; '' for a guest. */
function mineText(mine: CupRow | null | undefined, state: CupClock['state'] | undefined): string {
  if (mine === undefined) return '';
  if (state === 'next' || state === undefined) return mine === null ? '' : CUP_TEXT.lastTime(mine);
  if (mine === null) return CUP_TEXT.noPoints;
  const next = Object.entries(CUP_BADGES).find(([, at]) => at > mine.p);
  return next && state === 'on' ? `${CUP_TEXT.points(mine)} ${CUP_TEXT.nextBadge(...next)}` : CUP_TEXT.points(mine);
}

/** The table of one cup: the best first, and of several with as many points the one who had them first. */
interface Table {
  readonly k: string;
  readonly rows: ReadonlyArray<CupRow & { readonly uid: string }>;
}

function tableOf(k: string, raw: Readonly<Record<string, unknown>> | null): Table {
  const rows = Object.entries(raw ?? {}).flatMap(([uid, value]) => {
    const row = cupRowOf(value);
    return row ? [{ ...row, uid }] : [];
  });
  return { k, rows: rows.sort((x, y) => y.p - x.p || x.at - y.at) };
}

export const cupPanel: LobbyPanel = {
  id: 'cup',
  place: 'cup',
  order: 10,
  mount(ctx: LobbyPanelContext) {
    const cup = cupOf(ctx);
    const config = configOf(ctx.client);
    const { limitToLast, onValue, orderByChild, query, ref } = ctx.client.sdk.database;
    let missing: Missing | null = null;

    const heading = el('h2', { attrs: { id: 'cup-heading' } });
    const left = el('p', { class: 'cup-left', attrs: { id: 'cup-left', role: 'timer' } });
    const hours = el('p', { attrs: { id: 'cup-hours' } });
    const winner = el('p', { attrs: { id: 'cup-winner' } });
    const mine = el('p', { class: 'cup-mine', attrs: { id: 'cup-mine', role: 'status' } });
    const play = el('button', {
      class: 'btn-flat btn-green',
      attrs: { id: 'btn-cup-play', type: 'button' },
      on: { click: () => (missing?.route ? ctx.navigate(missing.route) : ctx.openTab('play')) },
    });
    const signUp = cupSignUp(ctx, 'cup');
    const rules = el('ul', { class: 'cup-rules' });
    const calendar = el('button', { class: 'btn-flat btn-gold', attrs: { id: 'btn-cup-calendar', type: 'button' }, on: { click: () => save() } }, CUP_TEXT.calendar);
    const saved = el('p', { attrs: { id: 'cup-saved', role: 'status' } });
    const tableHeading = el('h2', { attrs: { id: 'cup-table-heading' } });
    const tableState = el('p', { attrs: { id: 'cup-table-state' } });
    const places = el('tbody');
    const table = el('table', { attrs: { id: 'cup-table', 'aria-labelledby': 'cup-table-heading' } },
      el('thead', null, el('tr', null, ['Place', 'Player', 'Won', 'Points'].map((name) => el('th', { attrs: { scope: 'col' } }, name)))), places);
    const panel = el('div', { class: 'cup', attrs: { id: 'lobby-cup' } },
      el('div', { class: 'cup-about' }, heading, left, hours, winner, mine, play, signUp.el, rules, calendar, saved),
      el('div', { class: 'cup-places' }, tableHeading, tableState, table));

    // ── The table ───────────────────────────────────────────────────────────
    let shown: Table | 'failed' | null = null;
    /** The cup whose table is followed now. */
    let followed: string | null = null;
    let offTable = () => {};

    function followTable(k: string | null): void {
      if (k === followed) return;
      offTable();
      offTable = () => {};
      followed = k;
      if (k === null) return; // what was read last stays, for when the tab is opened again
      offTable = onValue(query(ref(ctx.client.db, cupRowsPath(k)), orderByChild('p'), limitToLast(CUP_QUERY_MAX)), (snap) => {
        shown = tableOf(k, snap.val());
        drawTable();
      }, (error) => {
        console.warn('[scape] the cup\'s table could not be read:', error);
        shown = 'failed';
        drawTable();
      });
    }

    function drawTable(): void {
      const { begun } = cup.now;
      const rows = shown !== null && shown !== 'failed' && shown.k === begun?.k ? shown.rows : null;
      const isOver = cupClock(cup.now, ctx.serverNow())?.cup !== begun;
      line(tableHeading, begun === null ? '' : isOver ? CUP_TEXT.lastTable(cupDay(begun)) : CUP_TEXT.table);
      line(tableState, begun === null ? '' : shown === 'failed' ? CUP_TEXT.tableFailed : rows === null ? CUP_TEXT.tableLoading
        : rows.length > 0 ? '' : isOver ? CUP_TEXT.nobody : CUP_TEXT.nobodyYet);
      table.hidden = rows === null || rows.length === 0;
      places.replaceChildren(...(rows ?? []).map(({ uid, n, w, p }, i) => el('tr', {
        class: [uid === ctx.uid && 'is-me'], attrs: { 'data-uid': uid, 'aria-current': uid === ctx.uid ? 'true' : null },
      }, el('td', null, i + 1), el('td', null, el('bdi', { attrs: { 'data-name-of': uid } }, displayText(n))), el('td', null, w), el('td', null, p))));
    }

    // ── What stands beside it ───────────────────────────────────────────────

    /**
     * The way to a ranked game while the cup is on, or to what this player still lacks for one: that is where
     * signing up leads, too, so with a cup to sign up for one button is enough.
     */
    function drawPlay(): void {
      const { phase } = ctx.mm.state();
      const free = phase === 'idle' || phase === 'error'; // neither searching nor on the way to a match
      const route = missing?.route ?? null;
      play.hidden = !free || (route === null ? cupClock(cup.now, ctx.serverNow())?.state !== 'on' : cupToJoin(cup.now, ctx.serverNow()) !== null);
      play.textContent = route === null ? CUP_TEXT.play : missing!.text;
    }

    function save(): void {
      const planned = config.value.cups?.calendar ?? [];
      const now = ctx.serverNow();
      saved.textContent = download(CUPS_FILE, cupsFile(planned, now), 'text/calendar')
        ? CUP_TEXT.saved(planned.filter(({ to }) => to > now).length) : CUP_TEXT.failed;
    }

    const item = drawnFrom(ctx, panel, [cup, config], () => {
      const clock = cupClock(cup.now, ctx.serverNow());
      heading.textContent = clock ? CUP_CLOCK_TEXT[clock.state] : config.settled ? CUP_TEXT.none : CUP_TEXT.loading;
      line(hours, !clock ? '' : clock.state === 'closing' ? CUP_TEXT.closing(hourText(clock.cup.to)) : CUP_TEXT.hours(cupHours(clock.cup)));
      winner.hidden = cup.winner === null;
      if (cup.winner) {
        const { u, n, p } = cup.winner;
        winner.replaceChildren(CUP_TEXT.winner, el('bdi', { attrs: { 'data-name-of': u } }, displayText(n)), `, ${pointsText(p)}`);
      }
      line(mine, mineText(cup.mine, clock?.state));
      const { points, calendar: planned } = config.value.cups ?? { points: null, calendar: [] };
      rules.replaceChildren(...(points ? CUP_TEXT.rules(points) : []).map(([picture, text]) => el('li', null, emblem(picture, 2), el('p', null, text))));
      calendar.hidden = !planned.some(({ to }) => to > ctx.serverNow());
      drawPlay();
      drawTable();
    });
    const offs = [
      followCupClock(cup, ctx.serverNow, (clock) => line(left, clock ? leftText(clock.left) : '')),
      watchMissing(ctx, 'ranked', (next) => {
        missing = next;
        drawPlay();
      }),
      cup.subscribe(() => update()), // another cup has another table
    ];
    // The lobby calls it once everything is in its place, and whenever the tab comes or goes.
    function update(): void {
      item.update?.();
      signUp.update?.();
      drawPlay();
      followTable(ctx.visible ? cup.now.begun?.k ?? null : null);
    }
    return {
      el: panel,
      update,
      dispose() {
        for (const off of offs) off();
        followTable(null);
        signUp.dispose();
        item.dispose();
      },
    };
  },
};

/** "The Saturday Cup is on", on the Play tab, before the other small boxes: the way to its tab, and signing up. */
export const cupTile: LobbyPanel = {
  id: 'cup-tile',
  place: 'play',
  order: 5,
  mount(ctx: LobbyPanelContext) {
    const cup = cupOf(ctx);
    const lead = el('button', { class: 'cup-lead', attrs: { id: 'btn-lobby-cup', type: 'button' }, on: { click: () => ctx.openTab('cup') } });
    const signUp = cupSignUp(ctx, 'cup-box');
    const box = el('section', { class: 'lobby-tile', attrs: { id: 'lobby-cup-box', 'aria-labelledby': 'btn-lobby-cup' } }, lead, signUp.el);
    const item = drawnFrom(ctx, box, [cup], () => {
      const clock = cupClock(cup.now, ctx.serverNow());
      box.hidden = clock === null;
      if (!clock) return;
      const isOn = clock.state === 'on';
      lead.replaceChildren(
        emblem('crown', 3),
        el('span', { class: 'lobby-tile-text' },
          el('span', { class: 'lobby-tile-title' }, isOn ? CUP_TEXT.boxOn : CUP_TEXT.box),
          el('span', { class: 'lobby-tile-note' }, isOn ? CUP_TEXT.boxOnUntil(hourText(clock.cup.to))
            : clock.state === 'next' ? cupHours(clock.cup) : CUP_TEXT.closing(hourText(clock.cup.to)))));
    });
    return {
      el: box,
      update() {
        item.update?.();
        signUp.update?.();
      },
      dispose() {
        signUp.dispose();
        item.dispose();
      },
    };
  },
};
