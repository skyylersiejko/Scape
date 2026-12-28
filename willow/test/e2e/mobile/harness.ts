// The game screen in set positions, for the mobile browser suite (mobile.e2e.test.ts).
//
// Served by the e2e dev server at <base>test/e2e/mobile/index.html?view=<view>[&ancient=<def>].
// No Firebase and no network: a local game against Willow on a LocalController, or an online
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
//   crowd          local, the player's attackers step with ten beings and nine landscapes a side, some of
//                  them tapped, three beings picked to attack and ten cards in the hand
//   stack          online, the opponent's turn, four cards on the stack, the player's priority
//   ritual-ready   local, the player's play 1, two Wasps in the ritual zone: both of its gold buttons, and Undo
//   online-picker  online, the Ancient picker (Leave match)
//   nocontest      online, a match that ended as no contest
//
// window.__mobileHarness: ready, the view, and the player's WP and Ancient as the state has them.
import '../../../src/style.css';
import { createInitialGameState, getPlayerState } from '../../../src/game/engine';
import { computeDeadline } from '../../../src/game/clock';
import { isStarted } from '../../../src/game/pending';
import { applyAction } from '../../../src/game/reducer';
import { LocalController } from '../../../src/match/LocalController';
import { LIMITS, onlineGameConfig } from '../../../src/net/contract';
import { GameScreen } from '../../../src/screens/GameScreen';
import type { CardInstance, GameState } from '../../../src/types';
import { WILLOW, FakeOnlineController, HUMAN, SEED, withPlayer } from '../../match/local/fakes';

type Zone = 'hand' | 'battlefield' | 'yard' | 'ritualZone';

interface Harness {
  ready: boolean;
  view: string;
  wp(): number;
  ancient(): string | null;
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
  let s = createInitialGameState(online ? 'harness-match' : 'local_game', p1, p2, { seed: SEED, now: Date.now(), ...(online && { cfg: onlineGameConfig(LIMITS) }) });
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

/** `n` more cards like the first `defId` of the zone, each with an id of its own; the last `tapped` of them lie. */
function more(s: GameState, uid: string, defId: string, zone: Zone, n: number, tapped = 0): GameState {
  return withPlayer(s, uid, p => {
    const like = [...p[zone], ...p.deck].find(c => c.defId === defId);
    if (!like) throw new Error(`harness: no ${defId}`);
    const copies = Array.from({ length: n }, (_, i) => ({ ...like, id: `${like.id}-${zone}-${i}`, exhausted: i >= n - tapped }));
    return { ...p, [zone]: [...p[zone], ...copies] };
  });
}

const harness: Harness = { ready: false, view, wp: () => 0, ancient: () => null, acts: () => [] };
(window as unknown as { __mobileHarness: Harness }).__mobileHarness = harness;

function show(screen: GameScreen, state: () => GameState, me: string): void {
  document.getElementById('app')!.replaceChildren(screen.getElement());
  // The screen drew itself before it was in the page (in the app the board is drawn after the
  // picker, in the page): draw it again, as the next move would.
  (screen as unknown as { render(): void }).render();
  harness.wp = () => getPlayerState(state(), me).willPower;
  harness.ancient = () => getPlayerState(state(), me).ancient?.defId ?? null;
  harness.ready = true;
}

function local(state: GameState): void {
  const ctl = new LocalController(state, HUMAN, { now: () => Date.now() });
  show(new GameScreen(() => {}, { controller: ctl }), () => ctl.state, HUMAN);
}

function online(state: GameState, noContest?: string): void {
  // The clock runs for whom the game waits for in the position as it was set.
  if (isStarted(state)) state = { ...state, deadline: computeDeadline({ ...state, deadline: null }, { now: Date.now(), online: true }) };
  const ctl = new FakeOnlineController(state, ANN);
  harness.acts = () => ctl.acts.map(a => a.t);
  show(new GameScreen(() => {}, { controller: ctl, opponentName: 'Bo' }), () => ctl.state, ANN);
  if (noContest) ctl.snapshot(state, { why: noContest });
}

switch (view) {
  case 'board':
    local(mainPhase(picked(HUMAN, WILLOW, ancient, 'misty_isle', false), HUMAN, WILLOW));
    break;
  case 'rituals': {
    const s = put(mainPhase(picked(HUMAN, WILLOW, ancient, 'misty_isle', false), HUMAN, WILLOW), HUMAN, [
      ['merfolk', 'yard'], ['spike', 'yard'], ['ignite', 'yard'], ['insect', 'yard'], ['insect', 'battlefield'],
      ['pondus', 'battlefield'], ['wasp', 'hand'], ['landscape', 'battlefield'],
    ]);
    const [first, ...others] = s.p1State.battlefield;
    local({ ...s, p1State: { ...s.p1State, battlefield: [{ ...first, exhausted: true }, ...others] } });
    break;
  }
  case 'discard': {
    let s = picked(HUMAN, WILLOW, ancient, 'misty_isle', false);
    s = put(s, HUMAN, [['landscape', 'hand'], ['insect', 'hand']]);
    local({ ...s, currentTurn: HUMAN, priorityPlayer: HUMAN, phase: 'end', combatStep: 'none', pendingDiscard: { uid: HUMAN, n: 2 } });
    break;
  }
  case 'win': {
    const s = mainPhase(picked(HUMAN, WILLOW, ancient, 'misty_isle', false), HUMAN, WILLOW);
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
    // Who casts keeps priority: it is the player's once the opponent has passed.
    const passed = applyAction(cast.state, BO, { t: 'passPriority' }, { now: Date.now(), online: true });
    if (!passed.ok) throw new Error(`harness: ${passed.reason}`);
    online(passed.state);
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
  case 'crowd': {
    let s = mainPhase(picked(HUMAN, WILLOW, ancient, 'misty_isle', false), HUMAN, WILLOW);
    for (const uid of [HUMAN, WILLOW]) {
      for (const [defId, n, tapped] of [['merfolk', 3, 1], ['wasp', 2, 0], ['insect', 2, 1], ['pondus', 1, 0]] as const) s = more(s, uid, defId, 'battlefield', n, tapped);
      s = more(s, uid, 'landscape', 'battlefield', 6, 3);
    }
    s = more(more(s, HUMAN, 'ignite', 'hand', 2), HUMAN, 'grow', 'hand', 1);
    const free = s.p1State.battlefield.filter(c => !c.exhausted && c.defId !== 'landscape');
    local({ ...s, phase: 'combat', combatStep: 'attackers', p1State: { ...s.p1State, attackers: free.slice(1, 4).map(c => c.id) } });
    break;
  }
  case 'stack': {
    let s = mainPhase(picked(ANN, BO, ancient, 'misty_isle', true), BO, ANN);
    for (const [by, defId, target] of [[BO, 'ignite', ANN], [BO, 'grow', undefined], [ANN, 'ignite', BO], [BO, 'spike', ANN]] as const) {
      let card: CardInstance;
      [s, card] = take(s, by, defId, 'hand');
      s = withPlayer(s, by, p => ({ ...p, hand: p.hand.filter(c => c.id !== card.id) }));
      s = { ...s, stack: [...s.stack, { id: `stack-${card.id}`, playerId: by, cardDefId: defId, cardInstanceId: card.id, target, paid: 1 }] };
    }
    online({ ...s, priorityPlayer: ANN });
    break;
  }
  case 'ritual-ready': {
    const s = withPlayer(mainPhase(picked(HUMAN, WILLOW, ancient, 'misty_isle', false), HUMAN, WILLOW), HUMAN, p => ({ ...p, ritualZone: [] }));
    local(put(s, HUMAN, [['wasp', 'ritualZone'], ['wasp', 'ritualZone']]));
    break;
  }
  case 'online-picker':
    online(createInitialGameState('harness-match', ANN, BO, { seed: SEED, now: Date.now() }));
    break;
  case 'nocontest':
    online(mainPhase(picked(ANN, BO, ancient, 'misty_isle', true), ANN, BO), 'An Ancient was not chosen in time.');
    break;
  default:
    throw new Error(`harness: no view ${view}`);
}
