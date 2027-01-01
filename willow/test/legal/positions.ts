// Hand-built positions for the legal.ts tests (not a test file), as one player sees them:
// 'me' and 'opp'. So every test can run in both seats.
//
// Cards are named by their definition: 'landscape', 'wasp'. A '*' marks a tapped one
// ('wasp*'), and '#2' is the second card of that name ('wasp#2', tapped or not).
import type { CardInstance, CombatStep, GamePhase, GameState, PlayerGameState, StackEntry } from '../../src/types';
import type { Uid } from '../../src/game/actions/types';
import { CARD_DEFS } from '../../src/game/constants';
import { getPlayerState } from '../../src/game/engine';
import type { LegalCtx } from '../../src/game/legal';
import { playsOf } from '../lib/stack';
import { P1, P2, T0, card, deepFreeze, other, patchPlayer, turnState } from '../reducer/fixtures';

/** Both seats, for describe.each: every test is about `me`, who is player 1 and then player 2. */
export const SEATS = [['player 1', P1], ['player 2', P2]] as const;
export const ONLINE: LegalCtx = { now: T0, online: true };
export const LOCAL: LegalCtx = { now: T0, online: false };

export type Who = 'me' | 'opp';

type Phase = Exclude<GamePhase, 'combat'>;
type Step = Exclude<CombatStep, 'none'>;
const PHASES: readonly string[] = ['replenish', 'draw', 'play1', 'play2', 'end'] satisfies Phase[];
const isPhase = (at: Phase | Step): at is Phase => PHASES.includes(at);

/** One player's cards. Everything left out is empty, so a test names all that matters in it. */
export interface Side {
  /** Default 10. */
  wp?: number;
  field?: string[];
  /** They have had a landscape. Default: whether one lies in play. */
  had?: boolean;
  /** So many landscapes played from the hand so far. Default: 3, from when on a Flame Wave can take one. */
  played?: number;
  hand?: string[];
  yard?: string[];
  /** The ritual zone. */
  zone?: string[];
  ancient?: string;
  /** Default five Merfolk. */
  deck?: string[];
  needsNewAncient?: boolean;
}

export interface Spec {
  me?: Side;
  opp?: Side;
  /** Default 'opp': most windows open on the opponent's turn. */
  turn?: Who;
  /** A phase, or a combat step. Default 'play1'. */
  at?: Phase | Step;
  /** Who holds priority. Default 'me'. */
  holder?: Who;
  /**
   * The cards on the stack, bottom first: who cast what, and the being it is aimed at. An
   * Ignite or Spike without one is aimed at its caster's opponent, a Cancel at the card under it.
   */
  stack?: ReadonlyArray<readonly [Who, string, string?]>;
  /** The turn player's attacking beings. */
  attackers?: string[];
  /** The other player's blocks: [blocker, attacker]. */
  blocks?: Array<[string, string]>;
  /** Whose ritual waits for its target: Flock Control, unless another is named. */
  ritualOf?: Who | readonly [Who, string];
  /** Who owes a discard. */
  discard?: Who;
  /** Who has a card of the other one's hand to choose (Cavern of the See). */
  recycle?: Who;
  over?: Partial<GameState>;
}

/** `spec` with the details in `change` put in its place. */
export const changed = (spec: Spec, change: Spec): Spec =>
  ({ ...spec, ...change, me: { ...spec.me, ...change.me }, opp: { ...spec.opp, ...change.opp }, over: { ...spec.over, ...change.over } });

/** The position from `me`'s seat, deep-frozen. */
export function position(spec: Spec, me: Uid): GameState {
  const uidOf = (who: Who): Uid => (who === 'me' ? me : other(me));
  const turn = uidOf(spec.turn ?? 'opp');
  const at = spec.at ?? 'play1';
  let s = turnState(turn, uidOf(spec.holder ?? 'me'), isPhase(at) ? { phase: at } : { phase: 'combat', combatStep: at });

  for (const who of ['me', 'opp'] as const) {
    const uid = uidOf(who);
    const side = spec[who] ?? {};
    let n = uid === P1 ? 1000 : 2000;
    const make = (name: string): CardInstance => card(`c${n++}`, name.replace('*', ''), name.endsWith('*') ? { exhausted: true } : {});
    const limbo = (spec.stack ?? []).filter(([caster]) => caster === who).map(([, name]) => make(name));
    s = patchPlayer(s, uid, {
      willPower: side.wp ?? 10,
      battlefield: (side.field ?? []).map(make),
      hand: (side.hand ?? []).map(make),
      yard: (side.yard ?? []).map(make),
      ritualZone: (side.zone ?? []).map(make),
      ancient: side.ancient === undefined ? null : make(side.ancient),
      deck: (side.deck ?? Array<string>(5).fill('merfolk')).map(make),
      limbo,
      hadLandscape: side.had ?? [...(side.field ?? []), ...(side.zone ?? [])].some(name => name.startsWith('landscape')),
      landscapesPlayed: side.played ?? 3,
      ...(side.needsNewAncient ? { needsNewAncient: true } : {}),
    });
  }

  s = patchPlayer(s, turn, { attackers: (spec.attackers ?? []).map(name => idOf(s, turn, name)) });
  s = patchPlayer(s, other(turn), {
    blockers: Object.fromEntries((spec.blocks ?? []).map(([blocker, attacker]) => [idOf(s, other(turn), blocker), idOf(s, turn, attacker)])),
  });

  const [ritualUser, ritualName = 'Flock Control'] = [spec.ritualOf ?? []].flat() as [Who?, string?];
  const casts: Record<Who, number> = { me: 0, opp: 0 };
  const stack = (spec.stack ?? []).map(([who, defId, target], i): StackEntry => {
    const caster = uidOf(who);
    return {
      id: `c${900 + i}`,
      cardInstanceId: getPlayerState(s, caster).limbo[casts[who]++].id,
      cardDefId: defId,
      playerId: caster,
      paid: 0,
      ...(target !== undefined ? { target: idOf(s, other(caster), target) } : {}),
      ...(target === undefined && ['ignite', 'spike'].includes(defId) ? { target: 'opponent' } : {}),
      ...(target === undefined && defId === 'cancel' && i > 0 ? { target: `c${899 + i}` } : {}),
    };
  });
  return deepFreeze({
    ...s,
    stack,
    stackHistoryPlays: playsOf(stack),
    ...(stack.length > 4 ? { stackWarPlayer: stack[stack.length - 1].playerId } : {}),
    ...(ritualUser ? { pendingRitualTarget: { ritualName, uid: uidOf(ritualUser) } } : {}),
    ...(spec.discard ? { pendingDiscard: { uid: uidOf(spec.discard), n: 1 } } : {}),
    ...(spec.recycle ? { pendingRecycle: { uid: uidOf(spec.recycle) } } : {}),
    ...spec.over,
  });
}

/** The id of `uid`'s card `name`, looked up on the battlefield, then in the ritual zone, the hand and the yard, and the Ancient. */
export function idOf(s: GameState, uid: Uid, name: string): string {
  const [defId, nth = '1'] = name.replace('*', '').split('#');
  const found = cardsOf(getPlayerState(s, uid)).filter(c => c.defId === defId)[Number(nth) - 1];
  if (!found) throw new Error(`no ${name} of ${uid}`);
  return found.id;
}

/** A player's cards that are somewhere an action can name: everything but the deck, limbo and the exile. */
export const cardsOf = (p: PlayerGameState): CardInstance[] =>
  [...p.battlefield, ...p.ritualZone, ...p.hand, ...p.yard, ...(p.ancient ? [p.ancient] : [])];

/** `n` cards of one name. */
export const times = (n: number, name: string): string[] => Array<string>(n).fill(name);

export const isLandscape = (c: CardInstance): boolean => CARD_DEFS[c.defId].type === 'landscape';
export const isBeing = (c: CardInstance): boolean => CARD_DEFS[c.defId].type === 'being';
export const isSpell = (c: CardInstance): boolean => CARD_DEFS[c.defId].type === 'spell';
