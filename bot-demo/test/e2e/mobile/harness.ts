// The game screen in set positions, for the mobile browser suite (mobile.e2e.test.ts).
//
// Served by the e2e dev server at <base>test/e2e/mobile/index.html?view=<view>[&ancient=<def>].
// No Firebase and no network: a local game against Willow on a LocalBotController, or an online
// game on the seam tests' FakeOnlineController (test/match/local/fakes.ts), from a state built
// here. The page clock is the test's (paused), so nothing moves until the test advances it.
//
//   board          local, the player's play 1 with priority: landscapes, beings, a card in the
//                  ritual zone, ten cards in the yard (Last Breath); the Ancient from &ancient=
//   rituals        local, the same board with every ritual of the Rituals window possible, and a Wasp
//                  in the hand
//   discard        local, the end step with a discard owed (the discard dialog after 400 ms)
//   win            local, the player has won (the Victory dialog)
//   online-board   online, the player's play 1 with priority (End Turn on the left)
//   online-window  online, the opponent's turn, their Ignite on the stack, the player's priority
//                  (Pass Priority alone on the right)
//   attackers      online, the player's combat: one being declared (the attack zone), one more free
//   blocks         online, the opponent attacks with its Merfolk; the player blocks (the block hint)
//   online-picker  online, the Ancient picker (Leave match)
//   nocontest      online, a match that ended as no contest
//
// window.__mobileHarness: ready, the view, and the player's WP and Ancient as the state has them.
import '../../../src/style.css';
import { createInitialGameState, getPlayerState } from '../../../src/game/engine';
import { applyAction } from '../../../src/game/reducer';
import { LocalBotController } from '../../../src/match/LocalBotController';
import { BotGameScreen } from '../../../src/screens/BotGameScreen';
import type { CardInstance, GameState } from '../../../src/types';
import { BOT, FakeOnlineController, HUMAN, SEED, user, withPlayer } from '../../match/local/fakes';

type Zone = 'hand' | 'battlefield' | 'yard' | 'ritualZone';

interface Harness {
  ready: boolean;
  view: string;
  wp(): number;
  ancient(): { id: string; def: string; exhausted: boolean } | null;
  acts(): string[];
}

const params = new URLSearchParams(location.search);
const view = params.get('view') ?? 'board';
const ancient = params.get('ancient') ?? 'nest_of_swarm';
const ANN = 'harness-ann';
const BO = 'harness-bo';

/** Move the first `defId` card of `uid`'s deck into `zone`. */
function take(s: GameState, uid: string, defId: string, zone: Zone): [GameState, CardInstance] {
  const card = getPlayerState(s, uid).deck.find(c => c.defId === defId);
  if (!card) throw new Error(`harness: no ${defId} left in the deck`);
  return [withPlayer(s, uid, p => ({ ...p, deck: p.deck.filter(c => c.id !== card.id), [zone]: [...p[zone], card] })), card];
}

function put(s: GameState, uid: string, cards: Array<[string, Zone]>): GameState {
  for (const [defId, zone] of cards) [s] = take(s, uid, defId, zone);
  return s;
}

/** Both Ancients chosen through the reducer (online or not), from a game made now. */
function picked(p1: string, p2: string, mine: string, theirs: string, online: boolean): GameState {
  let s = createInitialGameState(online ? 'harness-match' : 'local_bot_game', p1, p2, 100, 100, { seed: SEED, now: Date.now() });
  for (const [by, defId] of [[p1, mine], [p2, theirs]] as const) {
    const r = applyAction(s, by, { t: 'selectAncient', defId }, { now: Date.now(), online });
    if (!r.ok) throw new Error(`harness: ${r.reason}`);
    s = r.state;
  }
  return s;
}

/** A full board for `me`: its play 1 with priority. */
function mainPhase(s: GameState, me: string, them: string): GameState {
  s = put(s, me, [['landscape', 'battlefield'], ['landscape', 'battlefield'], ['landscape', 'battlefield'],
    ['merfolk', 'battlefield'], ['insect', 'battlefield'], ['landscape', 'ritualZone']]);
  s = put(s, me, Array.from({ length: 10 }, () => ['landscape', 'yard'] as [string, Zone]));
  s = put(s, them, [['landscape', 'battlefield'], ['landscape', 'battlefield'], ['pondus', 'battlefield']]);
  return { ...s, currentTurn: me, priorityPlayer: me, phase: 'play1', combatStep: 'none' };
}

const harness: Harness = { ready: false, view, wp: () => 0, ancient: () => null, acts: () => [] };
(window as unknown as { __mobileHarness: Harness }).__mobileHarness = harness;

function show(screen: BotGameScreen, state: () => GameState, me: string): void {
  document.getElementById('app')!.replaceChildren(screen.getElement());
  // The screen drew itself before it was in the page (in the app the board is drawn after the
  // picker, in the page): draw it again, as the next move would.
  (screen as unknown as { render(): void }).render();
  harness.wp = () => getPlayerState(state(), me).willPower;
  harness.ancient = () => {
    const a = getPlayerState(state(), me).ancient;
    return a ? { id: a.id, def: a.defId, exhausted: a.exhausted } : null;
  };
  harness.ready = true;
}

function local(state: GameState): void {
  const ctl = new LocalBotController(state, HUMAN, { now: () => Date.now() });
  show(new BotGameScreen(user(HUMAN), () => {}, { controller: ctl }), () => ctl.state, HUMAN);
}

function online(state: GameState, noContest?: string): void {
  const ctl = new FakeOnlineController(state, ANN);
  harness.acts = () => ctl.acts.map(a => a.t);
  show(new BotGameScreen(user(ANN), () => {}, { controller: ctl, opponentName: 'Bo' }), () => ctl.state, ANN);
  if (noContest) ctl.snapshot(state, { why: noContest });
}

switch (view) {
  case 'board':
    local(mainPhase(picked(HUMAN, BOT, ancient, 'misty_isle', false), HUMAN, BOT));
    break;
  case 'rituals': {
    const s = put(mainPhase(picked(HUMAN, BOT, ancient, 'misty_isle', false), HUMAN, BOT), HUMAN, [
      ['merfolk', 'yard'], ['spike', 'yard'], ['ignite', 'yard'], ['insect', 'yard'], ['insect', 'battlefield'],
      ['pondus', 'battlefield'], ['wasp', 'hand'], ['landscape', 'battlefield'],
    ]);
    const [first, ...others] = s.p1State.battlefield;
    local({ ...s, p1State: { ...s.p1State, battlefield: [{ ...first, exhausted: true }, ...others] } });
    break;
  }
  case 'discard': {
    let s = picked(HUMAN, BOT, ancient, 'misty_isle', false);
    s = put(s, HUMAN, [['landscape', 'hand'], ['insect', 'hand']]);
    local({ ...s, currentTurn: HUMAN, priorityPlayer: HUMAN, phase: 'end', combatStep: 'none', pendingDiscard: { uid: HUMAN, n: 2 } });
    break;
  }
  case 'win': {
    const s = mainPhase(picked(HUMAN, BOT, ancient, 'misty_isle', false), HUMAN, BOT);
    local({ ...s, winner: HUMAN, log: [...s.log, `${HUMAN} WINS!`] });
    break;
  }
  case 'online-board':
    online(mainPhase(picked(ANN, BO, ancient, 'misty_isle', true), ANN, BO));
    break;
  case 'online-window': {
    let s = mainPhase(picked(ANN, BO, ancient, 'misty_isle', true), BO, ANN);
    let ignite: CardInstance;
    [s, ignite] = take(s, BO, 'ignite', 'hand');
    s = { ...s, p2State: { ...s.p2State, willPower: Math.max(s.p2State.willPower, 5) } };
    const cast = applyAction(s, BO, { t: 'playCard', cardId: ignite.id, target: 'opponent' }, { now: Date.now(), online: true });
    if (!cast.ok) throw new Error(`harness: ${cast.reason}`);
    online(cast.state);
    break;
  }
  case 'attackers': {
    const s = mainPhase(picked(ANN, BO, ancient, 'misty_isle', true), ANN, BO);
    const merfolk = s.p1State.battlefield.find(c => c.defId === 'merfolk')!;
    online({ ...s, phase: 'combat', combatStep: 'attackers', p1State: { ...s.p1State, attackers: [merfolk.id] } });
    break;
  }
  case 'blocks': {
    const s = mainPhase(picked(ANN, BO, ancient, 'misty_isle', true), BO, ANN);
    const merfolk = s.p2State.battlefield.find(c => c.defId === 'merfolk')!;
    online({ ...s, phase: 'combat', combatStep: 'blocks', priorityPlayer: ANN, p2State: { ...s.p2State, attackers: [merfolk.id] } });
    break;
  }
  case 'online-picker':
    online(createInitialGameState('harness-match', ANN, BO, 100, 100, { seed: SEED, now: Date.now() }));
    break;
  case 'nocontest':
    online(mainPhase(picked(ANN, BO, ancient, 'misty_isle', true), ANN, BO), 'An Ancient was not chosen in time.');
    break;
  default:
    throw new Error(`harness: no view ${view}`);
}
