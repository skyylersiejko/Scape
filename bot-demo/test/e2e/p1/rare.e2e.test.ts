import { initializeTestEnvironment, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import type { Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type { CardInstance, GameState } from '../../../src/types';
import type { GameAction, Uid } from '../../../src/game/actions/types';
import { CARD_DEFS } from '../../../src/game/constants';
import { getPlayerState } from '../../../src/game/engine';
import { finalBlowPlan } from '../../../src/game/finalBlow';
import { enumerateActions } from '../../../src/game/legal';
import { finalBlowStriker, getPending } from '../../../src/game/pending';
import { applyAction } from '../../../src/game/reducer';
import { toActOf } from '../../../src/match/online/moves';
import { LIMITS, type ActionEntry } from '../../../src/net/contract.ts';
import { DB_HOST, openLobby, sleep, until, type Player } from '../mp/harness.ts';
import { decideOnline, snapshot } from '../mp/duel.ts';
import { rebuild } from '../mp/replay.ts';
import type { Action, TurnMemory } from '../sp/willow/policy.ts';
import type { GameView } from '../sp/willow/probe.ts';
import {
  ENABLED, PROJECT, World, blocksIn, comeBack, concede, note, pairCasual, person, pick, playBoth, quiet, read, replayed, scene, shot,
  visible, winTitle,
} from './lib.ts';
import { planFinalBlow, writeSteps } from './steer.ts';

/**
 * What the fuzz hardly reached (reports/fuzz.md, "Gaps"; brief item 4), each played at least once
 * in two browsers, on the production rules and limits, with auto-pass on:
 *
 * - A final-blow window. Natural play almost never opens one, so the game is steered there: the
 *   players pick Smoldering Volcano, their browsers leave, and a planner in Node (steer.ts) plays
 *   both sides with the game's own reducer until a move brings one player to 0 WP while its
 *   Ignites and landscapes can still finish the other. Those moves are written as the players,
 *   through the rules. Both come back to the match; the striker's popup offers the strike, and the
 *   rest is played in the browsers: the strike, the passes, the end.
 * - A game won by Imagination: Field of Imagination used five times, nobody attacking. Only Grow
 *   brings a fresh Field, and only while the deck holds a landscape, so a planner in Node picks
 *   from the start state the deck sizes at which a use leaves a Grow to cast (planImagination);
 *   the dreamer's browser uses the Field at those.
 * - Blocks: two Nests of Swarm, the scripted players attack and block; once a block has been
 *   fought out, a concede ends it.
 *
 * No console may show a warning or an error, and the rules refuse no write.
 */
describe.skipIf(!ENABLED)(`rare states in the browsers (${PROJECT})`, () => {
  const world = new World(inject('e2eBaseURL'));
  let rules: RulesTestEnvironment | undefined;
  const notes: Record<string, unknown> = {};

  beforeAll(async () => {
    await world.open();
    const [host, port] = DB_HOST.split(':');
    // Writes as a given uid through the rules the namespace already has (as the disputes suite does).
    rules = await initializeTestEnvironment({ projectId: world.ns.name, database: { host, port: Number(port) } });
  });
  afterAll(async () => {
    note('rare', notes);
    await rules?.cleanup();
    await world.close();
  });

  /** Two guests in the lobby, one after the other. */
  async function guests(cast: { desktop: (name: string) => Promise<Player> }, names: [string, string]): Promise<[Player, Player]> {
    const players: Player[] = [];
    for (const name of names) {
      const p = await cast.desktop(name);
      await openLobby(p, world.url);
      players.push(p);
    }
    return [players[0], players[1]];
  }

  it('a final-blow window: steered there in Node, struck in the browsers', () => scene(world, 'final-blow', async (cast) => {
    const [ann, bob] = await guests(cast, ['ann', 'bob']);
    const mid = await pairCasual(ann, bob);
    await pick(ann, bob, ['smoldering_volcano', 'smoldering_volcano']);

    // Both browsers leave; the planner plays both sides from the head the server holds.
    for (const p of [ann, bob]) await p.page.close();
    await sleep(1_500);
    const m0 = await world.ns.match(mid);
    const at0 = await rebuild(mid, m0, LIMITS);
    expect(at0.replayed.finding ?? null).toBeNull();
    const planned = Date.now();
    const plan = planFinalBlow(at0.state, { now: Date.now(), tries: 40 });
    expect(plan, 'a rollout that opens a final-blow window').not.toBeNull();
    const planMs = Date.now() - planned;
    const written = Date.now();
    const after = await writeSteps(rules!, world.ns, mid, m0.meta, at0.state, plan!.steps);
    const writeMs = Date.now() - written;
    expect(finalBlowStriker(after)).toBe(plan!.striker);

    // The server's log, played again with every check, is at the same window.
    const m1 = await world.ns.match(mid);
    const at1 = await rebuild(mid, m1, LIMITS);
    expect(at1.replayed.finding ?? null).toBeNull();
    expect(finalBlowStriker(at1.state)).toBe(plan!.striker);
    const strikePlan = finalBlowPlan(at1.state, plan!.striker)!;
    expect(strikePlan).not.toBeNull();
    const striker = plan!.striker === ann.uid ? ann : bob;
    const victim = striker === ann ? bob : ann;
    const wp = (uid: string) => (at1.state.player1 === uid ? at1.state.p1State : at1.state.p2State).willPower;

    // The striker comes back first: its popup, then the opponent's line about it.
    await comeBack(world.url, striker);
    await striker.page.waitForSelector('#final-blow-overlay', { timeout: 20_000 });
    const label = `Final blow: harvest ${strikePlan.harvest.length}, cast ${strikePlan.castDefIds.map((d) => CARD_DEFS[d]?.name ?? d).join(' + ')}`;
    expect(await read(striker.page, '#final-blow-strike')).toBe(label);
    expect(await read(striker.page, '#final-blow-decline')).toBe('Accept defeat');
    await comeBack(world.url, victim);
    await until('the opponent told', () => read(victim.page, '#final-blow-info'), (now) => now === `${striker.guest} is at 0 WP: final blow?`, 20_000);
    const shots: Record<string, string> = {
      popup: await shot(striker.page, 'rare-01-final-blow-popup'),
      opponent: await shot(victim.page, 'rare-02-final-blow-opponent'),
    };
    // Both clocks name the striker's wait.
    const timers = [await read(striker.page, '#priority-timer'), await read(victim.page, '#priority-timer')];

    // The browsers play the rest: the strike, the passes (the opponent does not race), the end.
    const strikerSide = person(striker);
    const victimSide = person(victim, { decide: passesOnly });
    await playBoth([strikerSide, victimSide], { limitMs: 120_000 });
    expect([strikerSide.result, victimSide.result]).toEqual(['victory', 'defeat']);
    expect(await winTitle(striker.page)).toBe('🏆 VICTORY!');
    expect(await winTitle(victim.page)).toBe('💀 DEFEAT!');
    const end = await replayed(world, mid);
    expect(end.state.winner).toBe(striker.uid);
    expect(end.state.endReason).toBe('finalBlow');
    expect(end.m.result?.claim).toMatchObject({ w: striker.uid, why: 'game' });
    const struck = end.moves.slice(m1.head!.seq);
    expect(struck.filter((mv) => mv.by === striker.uid && mv.action.t === 'playCard').length).toBe(strikePlan.cast.length);
    expect(struck.filter((mv) => mv.action.t === 'sacrificeLandscape').length).toBe(strikePlan.harvest.length);
    shots.end = await shot(striker.page, 'rare-03-final-blow-won');
    notes.finalBlow = {
      plan: { steps: plan!.steps.length, tries: plan!.tries, planMs, writeMs }, window: { striker: wp(striker.uid), victim: wp(victim.uid), label },
      timers, moves: end.moves.length, inBrowsers: struck.map((mv) => `${mv.by === striker.uid ? 'striker' : 'victim'} ${mv.action.t}`), shots,
    };
    quiet([...ann.captures, ...bob.captures]);
  }));

  it('a game won by Imagination, played in the browsers', () => scene(world, 'imagination', async (cast) => {
    const [ann, bob] = await guests(cast, ['ann', 'bob']);
    const mid = await pairCasual(ann, bob);
    await pick(ann, bob, ['field_of_imagination', 'misty_isle']);
    // The plan, from the start the server holds: the deck sizes at which the five uses come.
    const planned = Date.now();
    const at0 = await until('the start state', async () => {
      try {
        return await rebuild(mid, await world.ns.match(mid), LIMITS);
      } catch {
        return null; // the reveals are on their way
      }
    }, (r) => r !== null, 20_000);
    const plan = planImagination(at0!.state, ann.uid);
    const planMs = Date.now() - planned;
    const usedAt: Array<number | null> = [];
    const dreamer = person(ann, { decide: imagine(plan && new Set(plan.usedAt), usedAt) });
    const other = person(bob, { decide: calm });
    let seenFour = '';
    let lookedAt = 0;
    const began = Date.now();
    const progress: unknown[] = [];
    const brief = async (page: Page) => {
      const snap = await snapshot(page);
      const g = snap.game;
      return g ? { turn: g.turn, phase: g.phase, priority: g.priority, ancient: g.you.ancient && { def: g.you.ancient.def, exhausted: g.you.ancient.exhausted }, overlays: g.overlays.other.map((o) => o.id), log: g.log.slice(-2) } : snap.screen;
    };
    await playBoth([dreamer, other], {
      limitMs: 15 * 60_000,
      enough: async () => {
        // After the fourth use: the board one use before the win.
        if (seenFour || Date.now() - lookedAt < 2_000) return false;
        lookedAt = Date.now();
        const log = (await world.ns.rest<Record<string, ActionEntry>>(`matches/${mid}/actions`)) ?? {};
        const uses = Object.values(log).filter((e) => e.by === ann.uid && e.t === 'useAncient').length;
        progress.push({ s: Math.round((Date.now() - began) / 1000), moves: Object.keys(log).length, uses, ann: await brief(ann.page) });
        note('rare-imagination-progress', progress);
        if (uses === 4) seenFour = await shot(ann.page, 'rare-04-imagination-four-uses');
        return false;
      },
    });
    expect([dreamer.result, other.result]).toEqual(['victory', 'defeat']);
    const end = await replayed(world, mid);
    expect(end.state.winner).toBe(ann.uid);
    expect(end.state.endReason).toBe('imagination');
    const counter = end.state.player1 === ann.uid ? end.state.p1FieldOfImaginationSacCount : end.state.p2FieldOfImaginationSacCount;
    expect(counter).toBe(5);
    expect(end.m.result?.claim).toMatchObject({ w: ann.uid, why: 'game' });
    const texts = {
      winner: [await winTitle(ann.page), await read(ann.page, '#win-overlay p')],
      loser: [await winTitle(bob.page), await read(bob.page, '#win-overlay p')],
      result: [await read(ann.page, '#match-result-why'), await read(bob.page, '#match-result-why')],
    };
    expect(texts.winner).toEqual(['🏆 VICTORY!', `You defeated ${bob.guest}!`]);
    expect(texts.loser).toEqual(['💀 DEFEAT!', `${ann.guest} won this time!`]);
    notes.imagination = {
      moves: end.moves.length, turns: end.state.turnNumber, uses: counter, texts,
      plan: plan && { usedAt: plan.usedAt, turns: plan.turns, planMs }, usedAt,
      shots: { four: seenFour, won: await shot(ann.page, 'rare-05-imagination-won'), lost: await shot(bob.page, 'rare-06-imagination-lost') },
    };
    quiet([...ann.captures, ...bob.captures]);
  }), 25 * 60_000);

  it('blocks, played in the browsers', () => scene(world, 'blocks', async (cast) => {
    const [ann, bob] = await guests(cast, ['ann', 'bob']);
    const mid = await pairCasual(ann, bob);
    await pick(ann, bob, ['nest_of_swarm', 'nest_of_swarm']);
    let blockShot = '';
    let fought: { seq: number; by: string; pairs: unknown } | null = null;
    let lookedAt = 0;
    await playBoth([person(ann), person(bob)], {
      limitMs: 10 * 60_000,
      enough: async () => {
        for (const p of [ann, bob]) {
          if (!blockShot && await visible(p.page, '#my-being-zone .card.selected')
            && await visible(p.page, '#btn-done-blocks')) blockShot = await shot(p.page, 'rare-07-blocking');
        }
        if (Date.now() - lookedAt < 2_000) return false;
        lookedAt = Date.now();
        const log = Object.values((await world.ns.rest<Record<string, ActionEntry>>(`matches/${mid}/actions`)) ?? {}).sort((x, y) => x.n - y.n);
        const block = log.find((e) => e.t === 'declareBlockers');
        if (block) fought ??= { seq: block.n, by: block.by, pairs: JSON.parse(block.a).pairs };
        // Fought out: the attacker's turn has ended since.
        return !!block && log.some((e) => e.n > block.n && e.t === 'endTurn');
      },
    });
    expect(fought, 'a block').not.toBeNull();
    const before = await replayed(world, mid);
    const blocks = blocksIn(before.moves);
    expect(blocks.length).toBeGreaterThanOrEqual(1);
    // The concede ends it: through the game's own question.
    const leaver = ann;
    await concede(leaver);
    await until('both at the end', async () => [await winTitle(ann.page), await winTitle(bob.page)], ([x, y]) => x !== '' && y !== '', 30_000);
    expect([await winTitle(ann.page), await winTitle(bob.page)]).toEqual(['💀 DEFEAT!', '🏆 VICTORY!']);
    const end = await replayed(world, mid);
    expect(end.state.endReason).toBe('concede');
    expect(end.m.result?.claim).toMatchObject({ w: bob.uid, why: 'concede' });
    const [blocker, attacker] = (blocks[0].action.pairs as Array<[string, string]>)[0];
    const where = (id: string) => {
      for (const ps of [end.state.p1State, end.state.p2State]) {
        if (ps.battlefield.some((c) => c.id === id)) return 'battlefield';
        if (ps.yard.some((c) => c.id === id)) return 'yard';
      }
      return 'gone';
    };
    notes.blocks = {
      blocks: blocks.length, first: { seq: blocks[0].seq, blocker: where(blocker), attacker: where(attacker) }, moves: end.moves.length,
      shots: { blocking: blockShot, end: await shot(bob.page, 'rare-08-blocks-conceded') },
    };
    quiet([...ann.captures, ...bob.captures]);
  }));
});

// ── The scripted players' rules for these games ─────────────────────────────

const PASS_IDS = ['btn-pass-in-stack', 'btn-pass-priority'];

/** Passes whenever it holds priority, and does nothing else (the final blow's opponent: it does not race). */
function passesOnly(g: GameView, mem: TurnMemory): Action[] {
  if (g.overlays.win) return [];
  if (g.overlays.turnPopup) return decideOnline(g, mem);
  if (g.priority !== 'you') return [];
  const id = PASS_IDS.find((b) => g.buttons[b] && !g.buttons[b].disabled);
  return id ? [{ key: `click #${id}`, label: 'pass priority', selector: `#${id}`, how: 'click' }] : [];
}

/** What a calm player leaves out: landscapes (ten would win), spells, beings, attacks, sacrifices. */
const NOT_CALM = /^(play Landscape|cast |summon |attack with|sacrifice )/;

/** The scripted player without anything that hurts, builds or wins: it passes and ends its turns. */
function calm(g: GameView, mem: TurnMemory): Action[] {
  return decideOnline(g, mem).filter((a) => !NOT_CALM.test(a.label));
}

/**
 * Calm, and on its way to Imagination: in its main phases it uses its Field of Imagination when
 * the Field is fresh and its deck has a size the plan names (a double click, as on the board), and
 * otherwise casts Grow when it can, choosing the Field again as its new Ancient. An Ancient is used
 * once; only Grow brings a fresh one, so five uses take four Grows. Without a plan, or once the
 * deck is smaller than every size the plan names, it uses a fresh Field at once. `usedAt` gets the
 * deck size of each use.
 */
function imagine(plan: ReadonlySet<number> | null, usedAt: Array<number | null>): (g: GameView, mem: TurnMemory) => Action[] {
  const last = plan && plan.size > 0 ? Math.min(...plan) : null;
  return (g, mem) => {
    if (g.overlays.ancientChoice && g.overlays.ancientChoice.length > 0) {
      const sel = '#ancient-choice-overlay .btn-ancient-choice[data-defid="field_of_imagination"]';
      return [{ key: `click ${sel}`, label: 'choose Field of Imagination again', selector: sel, how: 'click' }];
    }
    const rest = calm(g, mem);
    const a = g.you.ancient;
    const main = (g.phase === 'PLAY 1' || g.phase === 'PLAY 2') && g.turn === 'you' && g.priority === 'you' && g.stack.length === 0
      && !g.overlays.turnPopup && !g.overlays.win && g.overlays.other.length === 0;
    if (!main) return rest;
    if (a && !a.exhausted && a.def === 'field_of_imagination') {
      const deck = g.you.deck;
      const now = plan === null || last === null || deck === null || plan.has(deck) || deck < last;
      if (!now) return rest; // a fresh Field waits for its deck size: no Grow meanwhile
      return [{
        key: `ancient ${a.id}`, label: 'use Field of Imagination', selector: `.player-area .ancient-col .card[data-id="${a.id}"]`,
        how: 'dblclick', remember: (m) => { m.usedAncient = true; usedAt.push(deck); },
      }, ...rest];
    }
    const grow = g.hand.find((c) => c.def === 'grow');
    if (grow && (g.you.wp ?? 0) >= 4) {
      return [{ key: `hand ${grow.id}`, label: 'cast Grow', selector: `#hand-cards .hand-card[data-id="${grow.id}"]`, how: 'click' }, ...rest];
    }
    return rest;
  };
}

/**
 * The deck sizes at which `dreamer` uses Field of Imagination on its way to winning by it, played
 * out in Node from `start` with the game's own reducer, as the browsers play: the dreamer as
 * imagine() does, the other player only passing, as calm() does; nothing else draws on the
 * shuffle. A use shuffles the hand into the deck and draws as many; Grow brings a fresh Field only
 * while the deck holds a landscape. So the first four uses are made only when the hand they leave
 * holds a Grow, the deck a landscape and the Will Power the Grow's cost; otherwise the dreamer
 * waits for its next draw. The fifth wins at once. With the test's old rule (use a fresh Field at
 * once) about one game in 25 could never end, and the rest took up to 106 turns (scratch runs of
 * 500 seeds); planned, 500 of 500 won, in at most 42. Null when no plan wins within `maxTurns`.
 */
function planImagination(start: GameState, dreamer: Uid, maxTurns = 120): { usedAt: number[]; turns: number } | null {
  const t0 = Date.now();
  const isLand = (c: CardInstance) => CARD_DEFS[c.defId]?.type === 'landscape';
  const uses = (state: GameState) => (state.player1 === dreamer ? state.p1FieldOfImaginationSacCount : state.p2FieldOfImaginationSacCount);
  const usedAt: number[] = [];
  let s = start;
  for (let i = 0; i < 40_000 && !s.winner && s.turnNumber <= maxTurns; i++) {
    const actor = toActOf(s);
    if (!actor) return null;
    const now = t0 + i * 50;
    const me = getPlayerState(s, actor);
    const all = enumerateActions(s, actor);
    let wish: GameAction[] = [];
    if (actor === dreamer && me.needsNewAncient) {
      wish = all.filter((a) => a.t === 'reselectAncient' && a.defId === 'field_of_imagination');
    } else if (actor === dreamer && getPending(s)?.kind === 'main' && s.stack.length === 0 && s.currentTurn === dreamer) {
      const grow = me.hand.find((c) => c.defId === 'grow');
      if (me.ancient && !me.ancient.exhausted && me.ancient.defId === 'field_of_imagination') {
        const use = all.filter((a) => a.t === 'useAncient');
        let go = uses(s) >= 4;
        if (!go && use.length > 0) {
          const r = applyAction(s, dreamer, use[0], { now, online: true });
          const after = r.ok ? getPlayerState(r.state, dreamer) : null;
          go = after !== null && after.hand.some((c) => c.defId === 'grow') && after.deck.some(isLand) && after.willPower >= 4;
        }
        if (go) {
          wish = use;
          usedAt.push(me.deck.length);
        }
      } else if (grow && me.willPower >= 4 && me.deck.some(isLand)) {
        wish = all.filter((a) => a.t === 'playCard' && a.cardId === grow.id);
      }
    }
    const of = (t: GameAction['t']) => all.filter((a) => a.t === t);
    let next: GameState | null = null;
    for (const action of [...wish, ...of('passPriority'), ...of('finishBlocks'), ...of('advancePhase'), ...of('endTurn')]) {
      const r = applyAction(s, actor, action, { now, online: true });
      if (r.ok) {
        next = r.state;
        break;
      }
    }
    if (next === null) return null;
    s = next;
  }
  return s.winner === dreamer && s.endReason === 'imagination' ? { usedAt, turns: s.turnNumber } : null;
}
