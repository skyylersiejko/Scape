/**
 * ╔═══════════════════════════════════════════════════════════════════════════╗
 * ║  WILLOW — Adaptive AI for Scape Bot Demo                                ║
 * ║                                                                          ║
 * ║  Markov-chain learning with Q-value estimation, player pattern           ║
 * ║  recognition, and game-theory heuristics.                                ║
 * ║                                                                          ║
 * ║  Persists learned data in localStorage; exportable / importable.         ║
 * ╚═══════════════════════════════════════════════════════════════════════════╝
 */

import type {
  GameState, PlayerGameState, CardInstance, CardType, StackEntry,
} from '../types';
import type { WaspPay } from './actions/types';
import { CARD_DEFS } from './constants';
import { getOpponentState, getPlayerState } from './engine';
import { cheapestBlows, finalBlowPlan, stackDamageTo, type FinalBlowPlan } from './finalBlow';
import { finalBlowStriker, opponentOf } from './pending';
import { canBlock, damageOf, powerOf, priceOf, standingBeings, standingLandscapes, toughnessLeft } from './rules';

// ─── Constants ───────────────────────────────────────────────────────────────

const STORAGE_KEY = 'willow_ai_model_v1';
const LEARNING_RATE_KEY = 'willow_learning_rate';
const MODEL_VERSION = 1;
const MAX_MODEL_BYTES = 2 * 1024 * 1024; // 2 MB
const DEFAULT_LEARNED_THRESHOLD = 5;     // Minimum visits before pattern extraction
const DEFAULT_LEARNED_REWARD_MIN = 0.15; // Minimum avg reward to become a "learned key"
const DISCOUNT_FACTOR = 0.9;             // γ for backward reward propagation
const MAX_LEARNED_PATTERNS = 500;
const PRUNE_MIN_COUNT = 3;               // Transitions below this are pruned first
const PRUNE_AGGRESSIVE_COUNT = 8;        // Second-pass prune threshold

// ─── Bot Action Vocabulary ───────────────────────────────────────────────────

export type BotAction =
  | 'play_landscape'
  | 'play_being_1' | 'play_being_2' | 'play_being_3' | 'play_being_4' | 'play_being_5'
  | 'play_flyer'
  | 'cast_ignite_being' | 'cast_ignite_opponent'
  | 'cast_spike_being' | 'cast_spike_opponent'
  | 'cast_cancel'
  | 'cast_grow'
  | 'attack_all' | 'attack_selective' | 'no_attack'
  | 'block_all' | 'block_selective' | 'no_block'
  | 'damage_additive' | 'damage_multiplicative'
  | 'respond_cancel' | 'respond_pass'
  | 'use_ancient'
  | 'pass_priority'
  | 'skip';

// ─── Internal Types ──────────────────────────────────────────────────────────

type WPBracket = 'critical' | 'low' | 'mid' | 'high';
type HandBracket = 'empty' | 'few' | 'normal' | 'many';
type TempoBracket = 'opening' | 'early' | 'mid' | 'late';
type BoardAdv = 'losing' | 'even' | 'winning';

interface CompressedState {
  phase: string;
  combatStep: string;
  tempo: TempoBracket;
  botWP: WPBracket;
  playerWP: WPBracket;
  botPower: number;     // total being power on battlefield (bucketed)
  playerPower: number;
  botLands: number;     // capped at 6
  playerLands: number;
  mana: number;         // available (unexhausted) landscapes, capped
  botHand: HandBracket;
  playerHand: HandBracket;
  stackDepth: number;   // 0, 1, or 2+
  topStackType: string; // '' | 'being' | 'spell_ignite' | 'spell_cancel' etc.
  hasCancel: boolean;
  hasGrow: boolean;
  boardAdv: BoardAdv;
}

interface TransitionRecord {
  n: number;       // visit count
  r: number;       // total reward accumulated
  next: Record<string, number>; // next-state hash → count
}

interface LearnedPattern {
  sh: string;       // state hash trigger
  a: BotAction;     // recommended action
  c: number;        // confidence (0-1)
  n: number;        // times extracted / validated
  r: number;        // average reward
}

interface PlayerNGram {
  seq: string;        // joined action sequence
  botResp: BotAction; // what the bot did in response
  n: number;          // count
  r: number;          // total reward
}

interface WillowModel {
  v: number;                    // version
  gp: number;                   // games played
  w: number;                    // wins
  l: number;                    // losses
  // Q-table: stateHash → action → TransitionRecord
  qt: Record<string, Record<string, TransitionRecord>>;
  // Learned high-confidence patterns (the "learned keys")
  lp: LearnedPattern[];
  // Player action n-grams for pattern prediction
  pg: Record<string, PlayerNGram>;
  ts: number;                   // last updated timestamp
  tn: number;                   // total transitions count (for quick size estimate)
}

interface ActionRecord {
  sh: string;       // state hash at decision time
  a: string;        // action taken
  who: 'bot' | 'player';
  imm: number;      // immediate reward signal
}

interface GameRecording {
  actions: ActionRecord[];
  botUid: string;
  playerUid: string;
}

// ─── Helper Utilities ────────────────────────────────────────────────────────


function discretizeWP(wp: number): WPBracket {
  if (wp <= 5) return 'critical';
  if (wp <= 12) return 'low';
  if (wp <= 20) return 'mid';
  return 'high';
}

function discretizeHand(size: number): HandBracket {
  if (size === 0) return 'empty';
  if (size <= 2) return 'few';
  if (size <= 5) return 'normal';
  return 'many';
}

function getTempo(turnNumber: number): TempoBracket {
  if (turnNumber <= 2) return 'opening';
  if (turnNumber <= 5) return 'early';
  if (turnNumber <= 10) return 'mid';
  return 'late';
}

function totalPower(bf: CardInstance[]): number {
  return bf.reduce((sum, c) => sum + powerOf(c), 0);
}

function bucketPower(p: number): number {
  if (p <= 0) return 0;
  if (p <= 3) return 1;
  if (p <= 7) return 2;
  if (p <= 12) return 3;
  return 4;
}


function countLandscapes(ps: PlayerGameState): number {
  let n = 0;
  for (const c of ps.battlefield) {
    if (CARD_DEFS[c.defId]?.type === 'landscape') n++;
  }
  return Math.min(n, 6);
}

function boardAdvantage(botPower: number, playerPower: number): BoardAdv {
  const diff = botPower - playerPower;
  if (diff >= 3) return 'winning';
  if (diff <= -3) return 'losing';
  return 'even';
}

function topStackType(gs: GameState): string {
  if (gs.stack.length === 0) return '';
  const top = gs.stack[gs.stack.length - 1];
  const def = CARD_DEFS[top.cardDefId];
  if (!def) return '';
  if (def.type === 'being') return 'being';
  if (def.type === 'spell') return `spell_${def.spellType ?? 'unknown'}`;
  return def.type;
}

function hasCardType(hand: CardInstance[], spellType: string): boolean {
  return hand.some(c => CARD_DEFS[c.defId]?.spellType === spellType);
}

// ─── State Compression & Hashing ─────────────────────────────────────────────

function compressState(gs: GameState, botUid: string): CompressedState {
  const bps = getPlayerState(gs, botUid);
  const pps = getOpponentState(gs, botUid);

  const bp = totalPower(bps.battlefield);
  const pp = totalPower(pps.battlefield);

  return {
    phase: gs.phase,
    combatStep: gs.combatStep,
    tempo: getTempo(gs.turnNumber),
    botWP: discretizeWP(bps.willPower),
    playerWP: discretizeWP(pps.willPower),
    botPower: bucketPower(bp),
    playerPower: bucketPower(pp),
    botLands: countLandscapes(bps),
    playerLands: countLandscapes(pps),
    mana: Math.min(standingLandscapes(bps).length, 6),
    botHand: discretizeHand(bps.hand.length),
    playerHand: discretizeHand(pps.hand.length),
    stackDepth: Math.min(gs.stack.length, 2),
    topStackType: topStackType(gs),
    hasCancel: hasCardType(bps.hand, 'cancel'),
    hasGrow: hasCardType(bps.hand, 'grow'),
    boardAdv: boardAdvantage(bp, pp),
  };
}

function hashState(cs: CompressedState): string {
  return [
    cs.phase, cs.combatStep, cs.tempo,
    cs.botWP, cs.playerWP,
    cs.botPower, cs.playerPower,
    cs.botLands, cs.playerLands, cs.mana,
    cs.botHand, cs.playerHand,
    cs.stackDepth, cs.topStackType,
    cs.hasCancel ? 1 : 0, cs.hasGrow ? 1 : 0,
    cs.boardAdv,
  ].join('|');
}

// ─── Heuristic Priors (fallback Q-values when no data) ──────────────────────

const HEURISTIC_PRIORS: Partial<Record<BotAction, number>> = {
  play_landscape: 0.35,
  play_being_1: 0.15,
  play_being_2: 0.25,
  play_being_3: 0.30,
  play_being_4: 0.35,
  play_being_5: 0.40,
  play_flyer: 0.38,
  cast_ignite_being: 0.35,
  cast_ignite_opponent: 0.20,
  cast_spike_being: 0.32,
  cast_spike_opponent: 0.18,
  cast_cancel: 0.10,   // proactive cancel is bad; save for response
  cast_grow: 0.25,
  attack_all: 0.25,
  attack_selective: 0.20,
  no_attack: 0.05,
  block_all: 0.30,
  block_selective: 0.25,
  no_block: 0.05,
  damage_additive: 0.20,
  damage_multiplicative: 0.20,
  respond_cancel: 0.45,
  respond_pass: 0.10,
  use_ancient: 0.30,
  pass_priority: 0.05,
  skip: 0.0,
};

// ─── Default Model ───────────────────────────────────────────────────────────

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

/**
 * Whether `x` is a whole model of this version. A file can be damaged, and so can what the browser
 * kept: a part that is missing would stop a game, or the page that shows Willow's numbers.
 */
function isModel(x: unknown): x is WillowModel {
  if (!isRecord(x) || x.v !== MODEL_VERSION) return false;
  const { qt, lp, pg } = x;
  return [x.gp, x.w, x.l, x.ts, x.tn].every(Number.isFinite)
    && Array.isArray(lp) && lp.every(isRecord)
    && isRecord(pg) && Object.values(pg).every(isRecord)
    && isRecord(qt) && Object.values(qt).every(actions => isRecord(actions)
      && Object.values(actions).every(seen => isRecord(seen) && isRecord(seen.next)));
}

/**
 * Whether Willow pays for `card`: she keeps 1 WP, since a player at 0 loses, unless the card is aimed
 * at the opponent and takes them below 1 as well.
 */
export function willPay(gs: GameState, uid: string, card: CardInstance, target?: string): boolean {
  const { have, cost } = priceOf(getPlayerState(gs, uid), card);
  const left = have - cost;
  return left >= 1 || (left === 0 && target === 'opponent' && getOpponentState(gs, uid).willPower <= damageOf(card.defId));
}

/**
 * How Willow pays a Wasp's second price: with a third landscape while one stands, which stands again in
 * her next turn. Else with the card she can best do without. Null when she has neither.
 */
export function waspPay(ps: PlayerGameState, wasp: CardInstance): WaspPay | null {
  const { cost, have } = priceOf(ps, wasp);
  if (have > cost) return { k: 'extraLandscape' };
  const card = leastNeeded(ps, ps.hand.filter(c => c !== wasp));
  return card ? { k: 'discard', cardId: card.id } : null;
}

/**
 * Which of `cards`, all in her hand, Willow can best do without: the dearest of the beings that all her
 * landscapes together don't pay for yet, else her cheapest card, but a landscape only when there is
 * nothing else.
 */
function leastNeeded(ps: PlayerGameState, cards: readonly CardInstance[]): CardInstance | undefined {
  const costOf = (c: CardInstance) => CARD_DEFS[c.defId]?.cost ?? 0;
  const isA = (type: CardType) => (c: CardInstance) => CARD_DEFS[c.defId]?.type === type;
  const landscapes = ps.battlefield.filter(isA('landscape')).length;
  const [tooDear] = cards.filter(c => isA('being')(c) && costOf(c) > landscapes).sort((a, b) => costOf(b) - costOf(a));
  const [cheapest] = cards.filter(c => !isA('landscape')(c)).sort((a, b) => costOf(a) - costOf(b));
  return tooDear ?? cheapest ?? cards[0];
}

function createDefaultModel(): WillowModel {
  return {
    v: MODEL_VERSION,
    gp: 0,
    w: 0,
    l: 0,
    qt: {},
    lp: [],
    pg: {},
    ts: Date.now(),
    tn: 0,
  };
}

// ═══════════════════════════════════════════════════════════════════════════════
//  WillowAI — Main Class
// ═══════════════════════════════════════════════════════════════════════════════

export class WillowAI {
  private model: WillowModel;
  private recording: GameRecording | null = null;


  constructor() {
    this.model = this.loadFromStorage() ?? createDefaultModel();
  }

  // ── Learning Rate (static, stored in localStorage) ─────────────────────────

  /** Get learning rate 0..1 (0 = cautious / slow, 1 = aggressive / fast) */
  static getLearningRate(): number {
    try {
      const v = parseFloat(localStorage.getItem(LEARNING_RATE_KEY) ?? '');
      if (Number.isFinite(v) && v >= 0 && v <= 1) return v;
    } catch { /* ignore */ }
    return 0.5; // default mid
  }

  static setLearningRate(rate: number): void {
    const clamped = Math.max(0, Math.min(1, rate));
    try { localStorage.setItem(LEARNING_RATE_KEY, clamped.toFixed(2)); } catch { /* ignore */ }
  }

  // ── Game Lifecycle ─────────────────────────────────────────────────────────

  /** Call at the start of each new game. */
  startGame(botUid: string, playerUid: string): void {
    this.recording = {
      actions: [],
      botUid,
      playerUid,
    };
  }

  /** Call at the end of each game. Triggers backward-pass learning. */
  onGameEnd(winnerUid: string | undefined, botUid: string): void {
    if (!this.recording) return;
    const botWon = winnerUid === botUid;
    const terminalReward = botWon ? 1.0 : -1.0;

    this.learnFromGame(terminalReward);

    this.model.gp++;
    if (botWon) this.model.w++; else this.model.l++;
    this.model.ts = Date.now();

    this.extractLearnedPatterns();
    this.pruneIfNeeded();
    this.saveToStorage();
    this.recording = null;
  }

  // ── Recording ──────────────────────────────────────────────────────────────

  /** Record a bot action at the current state. */
  recordBotAction(gs: GameState, botUid: string, action: BotAction, immediateReward = 0): void {
    if (!this.recording) return;
    const cs = compressState(gs, botUid);
    const sh = hashState(cs);
    this.recording.actions.push({
      sh, a: action, who: 'bot', imm: immediateReward,
    });
  }

  /** Record a player action observed from state change. */
  recordPlayerAction(gs: GameState, botUid: string, action: string, immediateReward = 0): void {
    if (!this.recording) return;
    const cs = compressState(gs, botUid);
    const sh = hashState(cs);
    this.recording.actions.push({
      sh, a: action, who: 'player', imm: immediateReward,
    });
    // Track player action sequences for pattern recognition
    this.trackPlayerNGram(action, gs, botUid);
  }

  // ── Decision Methods ───────────────────────────────────────────────────────

  /**
   * Given a compressed game state and available actions, return the best
   * action according to Willow's learned Q-values + heuristics.
   * Uses ε-greedy exploration.
   */
  selectAction(gs: GameState, botUid: string, available: BotAction[]): BotAction {
    if (available.length === 0) return 'skip';
    if (available.length === 1) return available[0];

    const cs = compressState(gs, botUid);
    const sh = hashState(cs);

    // 1) Check learned patterns (fast path)
    const learned = this.checkLearnedPattern(sh, available);
    if (learned) return learned;

    // 2) ε-greedy: explore or exploit
    const eps = this.explorationRate();
    if (Math.random() < eps) {
      return available[Math.floor(Math.random() * available.length)];
    }

    // 3) Exploit: pick action with highest Q-value
    let bestAction = available[0];
    let bestQ = -Infinity;

    for (const a of available) {
      const q = this.getQValue(sh, a);
      if (q > bestQ) {
        bestQ = q;
        bestAction = a;
      }
    }
    return bestAction;
  }

  /**
   * Recommend whether the bot should counter the top stack entry.
   * Returns the action and a confidence score.
   */
  shouldCounter(gs: GameState, botUid: string): { action: BotAction; confidence: number } {
    const cs = compressState(gs, botUid);
    const sh = hashState(cs);
    const bps = getPlayerState(gs, botUid);

    // Check if bot even has cancel + mana
    const cancelCard = bps.hand.find(c => CARD_DEFS[c.defId]?.spellType === 'cancel');
    if (!cancelCard) return { action: 'respond_pass', confidence: 1.0 };

    if (!willPay(gs, botUid, cancelCard)) return { action: 'respond_pass', confidence: 1.0 };

    // Evaluate both options via Q-values
    const qCancel = this.getQValue(sh, 'respond_cancel');
    const qPass = this.getQValue(sh, 'respond_pass');

    // Check learned patterns
    const learned = this.checkLearnedPattern(sh, ['respond_cancel', 'respond_pass']);
    if (learned) {
      return {
        action: learned,
        confidence: 0.9,
      };
    }

    // Game-theory heuristic: always counter high-impact spells
    const top = gs.stack.length > 0 ? gs.stack[gs.stack.length - 1] : null;
    if (top) {
      const topDef = CARD_DEFS[top.cardDefId];
      // High-priority counters: grow (card advantage), spike/ignite targeting us
      if (topDef?.spellType === 'grow') {
        return { action: 'respond_cancel', confidence: Math.max(0.7, qCancel) };
      }
      if ((topDef?.spellType === 'ignite' || topDef?.spellType === 'spike') &&
          (top.target === 'opponent' || top.target === botUid)) {
        return { action: 'respond_cancel', confidence: Math.max(0.8, qCancel) };
      }
    }

    if (qCancel > qPass + 0.1) {
      return { action: 'respond_cancel', confidence: Math.min(0.95, qCancel) };
    }
    return { action: 'respond_pass', confidence: Math.min(0.95, qPass || 0.5) };
  }

  /**
   * Recommend play order for the bot's hand during a play phase.
   * Returns cards sorted by Willow's evaluation (best first).
   */
  recommendPlayOrder(gs: GameState, botUid: string, hand: CardInstance[]): CardInstance[] {
    const cs = compressState(gs, botUid);
    const sh = hashState(cs);

    return [...hand].sort((a, b) => {
      const actionA = this.cardToAction(a);
      const actionB = this.cardToAction(b);
      const qA = this.getQValue(sh, actionA);
      const qB = this.getQValue(sh, actionB);
      return qB - qA; // Higher Q-value first
    });
  }

  /**
   * Recommend spell target selection.
   * Returns 'best_being' to target the highest-value being, or 'opponent' for direct damage.
   */
  recommendSpellTarget(
    gs: GameState, botUid: string, spellType: 'ignite' | 'spike',
  ): 'best_being' | 'opponent' {
    const cs = compressState(gs, botUid);
    const sh = hashState(cs);

    const actionBeing = spellType === 'ignite' ? 'cast_ignite_being' : 'cast_spike_being';
    const actionOpp = spellType === 'ignite' ? 'cast_ignite_opponent' : 'cast_spike_opponent';

    const qBeing = this.getQValue(sh, actionBeing);
    const qOpp = this.getQValue(sh, actionOpp);

    // Heuristic override: if opponent has dangerous beings, prefer targeting them
    const pps = getOpponentState(gs, botUid);
    const threatPower = totalPower(pps.battlefield);
    if (threatPower >= 5 && qBeing >= qOpp - 0.15) return 'best_being';

    return qBeing >= qOpp ? 'best_being' : 'opponent';
  }

  /**
   * Recommend attack strategy. Considers board state and learned patterns.
   */
  recommendAttackStrategy(gs: GameState, botUid: string): 'all' | 'selective' | 'none' {
    const cs = compressState(gs, botUid);
    const sh = hashState(cs);

    const available: BotAction[] = ['attack_all', 'attack_selective', 'no_attack'];
    const learned = this.checkLearnedPattern(sh, available);
    if (learned) {
      if (learned === 'attack_all') return 'all';
      if (learned === 'attack_selective') return 'selective';
      return 'none';
    }

    // Game-theory: evaluate risk vs reward
    const bps = getPlayerState(gs, botUid);
    const pps = getOpponentState(gs, botUid);

    // If player has no blockers, always attack all
    if (standingBeings(pps).length === 0) return 'all';

    // Evaluate via Q-values
    const qAll = this.getQValue(sh, 'attack_all');
    const qSel = this.getQValue(sh, 'attack_selective');
    const qNone = this.getQValue(sh, 'no_attack');

    // Heuristic: if we have significant board advantage, go aggressive
    if (totalPower(bps.battlefield) > totalPower(pps.battlefield) + 4) {
      return qAll >= qSel - 0.1 ? 'all' : 'selective';
    }

    if (qAll >= qSel && qAll >= qNone) return 'all';
    if (qSel >= qNone) return 'selective';
    return 'none';
  }

  /**
   * For selective attacks, evaluate which beings should attack.
   * Returns IDs of beings that should attack.
   */
  evaluateAttackers(
    gs: GameState, botUid: string, eligible: CardInstance[],
  ): string[] {
    if (eligible.length === 0) return [];
    const playerBlockers = standingBeings(getOpponentState(gs, botUid));

    // If no blockers, attack with everything
    if (playerBlockers.length === 0) return eligible.map(c => c.id);

    const maxBlockerToughness = Math.max(
      ...playerBlockers.map(toughnessLeft), 0,
    );

    // Attack with beings that either:
    // 1) Are flyers (harder to block)
    // 2) Have power > max blocker toughness (will survive trades)
    // 3) Have low value (expendable)
    const attackers: string[] = [];
    for (const c of eligible) {
      const def = CARD_DEFS[c.defId];
      if (!def) continue;
      if (def.isFlyer) { attackers.push(c.id); continue; }
      if (powerOf(c) > maxBlockerToughness) { attackers.push(c.id); continue; }
      if ((def.cost ?? 0) <= 2 && toughnessLeft(c) <= 2) { attackers.push(c.id); continue; }
    }

    // If we'd attack none, at least send expendable units
    if (attackers.length === 0 && eligible.length > 0) {
      const cheapest = [...eligible].sort((a, b) =>
        (CARD_DEFS[a.defId]?.cost ?? 0) - (CARD_DEFS[b.defId]?.cost ?? 0),
      );
      attackers.push(cheapest[0].id);
    }

    return attackers;
  }

  /**
   * Recommend blocking assignments. Returns a map of attackerId → blockerId.
   */
  recommendBlockers(
    gs: GameState, botUid: string,
    attackerIds: string[], availableBlockers: CardInstance[],
  ): Record<string, string> {
    const assignments: Record<string, string> = {};
    const usedBlockers = new Set<string>();
    const pps = getOpponentState(gs, botUid);

    // Sort attackers by threat level (highest power first)
    const sortedAttackers = attackerIds
      .flatMap(id => pps.battlefield.filter(c => c.id === id))
      .sort((a, b) => powerOf(b) - powerOf(a));

    for (const attacker of sortedAttackers) {
      const atkPower = powerOf(attacker);

      // Find best blocker: prefers one that can kill the attacker and survive
      let bestBlocker: CardInstance | null = null;
      let bestScore = -Infinity;

      for (const blocker of availableBlockers) {
        if (usedBlockers.has(blocker.id) || !canBlock(blocker, attacker)) continue;

        // Scoring:
        // +3 if blocker kills attacker
        // +2 if blocker survives
        // -1 per cost of blocker lost (trade penalty)
        let score = 0;
        if (powerOf(blocker) >= toughnessLeft(attacker)) score += 3;    // kills attacker
        if (toughnessLeft(blocker) > atkPower) score += 2;              // survives
        else score -= (CARD_DEFS[blocker.defId]?.cost ?? 1);            // blocker dies: penalty proportional to cost
        // Prefer blocking high-power attackers
        score += atkPower * 0.5;

        if (score > bestScore) {
          bestScore = score;
          bestBlocker = blocker;
        }
      }

      // Only assign blocker if the trade is favorable (score > 0) or attacker is very threatening
      if (bestBlocker && (bestScore > 0 || atkPower >= 3)) {
        assignments[attacker.id] = bestBlocker.id;
        usedBlockers.add(bestBlocker.id);
      }
    }

    return assignments;
  }

  /**
   * Recommend damage mode when the bot has unblocked attackers.
   * Uses Q-values but with a mathematical verification.
   */
  recommendDamageMode(
    gs: GameState, botUid: string, unblockedPowers: number[],
  ): 'additive' | 'multiplicative' {
    if (unblockedPowers.length <= 1) return 'additive';

    const additive = unblockedPowers.reduce((a, b) => a + b, 0);
    const multiplicative = unblockedPowers.reduce((a, b) => a * b, 1);

    // Mathematical: always pick the higher damage
    const mathBest = multiplicative >= additive ? 'multiplicative' : 'additive';

    // Check if Q-values suggest otherwise (player might have healing etc.)
    const cs = compressState(gs, botUid);
    const sh = hashState(cs);
    const qAdd = this.getQValue(sh, 'damage_additive');
    const qMul = this.getQValue(sh, 'damage_multiplicative');

    // Only override math-best if Q-value strongly disagrees
    if (mathBest === 'multiplicative' && qAdd > qMul + 0.3) return 'additive';
    if (mathBest === 'additive' && qMul > qAdd + 0.3) return 'multiplicative';

    return mathBest;
  }

  /**
   * Predict what the player is likely to do next based on n-gram patterns.
   * Returns the most likely player action description, or null if no pattern.
   */
  predictPlayerAction(recentPlayerActions: string[]): string | null {
    if (recentPlayerActions.length < 2) return null;

    // Check 3-grams then 2-grams
    for (let n = Math.min(3, recentPlayerActions.length); n >= 2; n--) {
      const seq = recentPlayerActions.slice(-n).join('→');
      const entry = this.model.pg[seq];
      if (entry && entry.n >= 3) {
        return `predicted: likely to follow pattern "${seq}"`;
      }
    }
    return null;
  }

  // ── Model Management ───────────────────────────────────────────────────────

  exportModel(): string {
    return JSON.stringify(this.model);
  }

  importModel(json: string): boolean {
    try {
      const parsed: unknown = JSON.parse(json);
      if (!isModel(parsed)) return false;
      this.model = parsed;
      this.saveToStorage();
      return true;
    } catch {
      return false;
    }
  }

  getStats(): {
    gamesPlayed: number;
    wins: number;
    losses: number;
    winRate: string;
    patternsLearned: number;
    totalTransitions: number;
    modelSizeKB: number;
    explorationRate: string;
  } {
    const size = new Blob([JSON.stringify(this.model)]).size;
    return {
      gamesPlayed: this.model.gp,
      wins: this.model.w,
      losses: this.model.l,
      winRate: this.model.gp > 0
        ? (this.model.w / this.model.gp * 100).toFixed(1) + '%'
        : 'N/A',
      patternsLearned: this.model.lp.length,
      totalTransitions: this.model.tn,
      modelSizeKB: Math.round(size / 1024),
      explorationRate: (this.explorationRate() * 100).toFixed(1) + '%',
    };
  }

  resetModel(): void {
    this.model = createDefaultModel();
    this.saveToStorage();
  }

  // ── Q-Value Access ─────────────────────────────────────────────────────────

  private getQValue(stateHash: string, action: BotAction | string): number {
    const stateEntry = this.model.qt[stateHash];
    if (stateEntry) {
      const tr = stateEntry[action];
      if (tr && tr.n > 0) {
        return tr.r / tr.n;
      }
    }
    // Fall back to heuristic prior
    return HEURISTIC_PRIORS[action as BotAction] ?? 0.0;
  }

  private explorationRate(): number {
    const lr = WillowAI.getLearningRate();
    // Higher learning rate → faster decay of exploration (more exploitation)
    const decayBase = 0.90 + (1 - lr) * 0.09; // lr=1→0.90, lr=0→0.99
    return Math.max(0.05, 0.5 * Math.pow(decayBase, this.model.gp));
  }

  // ── Learned Pattern Check ──────────────────────────────────────────────────

  private checkLearnedPattern(stateHash: string, available: BotAction[]): BotAction | null {
    const avSet = new Set<string>(available);
    let best: LearnedPattern | null = null;

    for (const lp of this.model.lp) {
      if (lp.sh === stateHash && avSet.has(lp.a) && lp.c >= 0.7) {
        if (!best || lp.c > best.c || (lp.c === best.c && lp.r > best.r)) {
          best = lp;
        }
      }
    }
    return best?.a ?? null;
  }

  // ── Learning Engine ────────────────────────────────────────────────────────

  /**
   * Backward-pass learning: propagate terminal reward back through the game,
   * discounting by γ per action (Markov chain temporal difference update).
   */
  private learnFromGame(terminalReward: number): void {
    if (!this.recording) return;
    const botActions = this.recording.actions.filter(a => a.who === 'bot');
    if (botActions.length === 0) return;

    // Backward pass: assign discounted rewards
    let reward = terminalReward;
    for (let i = botActions.length - 1; i >= 0; i--) {
      const rec = botActions[i];
      const discounted = reward + rec.imm;

      // Update Q-table
      if (!this.model.qt[rec.sh]) this.model.qt[rec.sh] = {};
      const stateEntry = this.model.qt[rec.sh];

      if (!stateEntry[rec.a]) {
        stateEntry[rec.a] = { n: 0, r: 0, next: {} };
      }
      const tr = stateEntry[rec.a];
      tr.n++;
      tr.r += discounted;
      this.model.tn++;

      // Record transition to next state
      if (i < botActions.length - 1) {
        const nextSh = botActions[i + 1].sh;
        tr.next[nextSh] = (tr.next[nextSh] || 0) + 1;
      }

      // Discount for the next (earlier) action
      reward *= DISCOUNT_FACTOR;
    }
  }

  /**
   * Extract high-confidence state-action pairs into the "learned keys"
   * (fast-path patterns that bypass Q-value computation).
   */
  private extractLearnedPatterns(): void {
    const existing = new Map<string, LearnedPattern>();
    for (const lp of this.model.lp) {
      existing.set(`${lp.sh}|${lp.a}`, lp);
    }

    const lr = WillowAI.getLearningRate();
    // Higher learning rate → lower thresholds (learn faster)
    const threshold = Math.max(2, Math.round(DEFAULT_LEARNED_THRESHOLD * (1.5 - lr)));
    const rewardMin = DEFAULT_LEARNED_REWARD_MIN * (1.3 - lr * 0.6);

    for (const [sh, actions] of Object.entries(this.model.qt)) {
      for (const [a, tr] of Object.entries(actions)) {
        if (tr.n < threshold) continue;
        const avgReward = tr.r / tr.n;
        if (avgReward < rewardMin) continue;

        const confidence = tr.n / (tr.n + threshold); // Bayesian-ish
        const key = `${sh}|${a}`;

        if (existing.has(key)) {
          const lp = existing.get(key)!;
          lp.c = confidence;
          lp.n = tr.n;
          lp.r = avgReward;
        } else if (this.model.lp.length < MAX_LEARNED_PATTERNS) {
          const newLP: LearnedPattern = {
            sh, a: a as BotAction, c: confidence, n: tr.n, r: avgReward,
          };
          this.model.lp.push(newLP);
          existing.set(key, newLP);
        }
      }
    }

    // Sort by confidence descending, keep only top N
    this.model.lp.sort((a, b) => b.c - a.c || b.r - a.r);
    if (this.model.lp.length > MAX_LEARNED_PATTERNS) {
      this.model.lp.length = MAX_LEARNED_PATTERNS;
    }
  }

  // ── Player Pattern Tracking ────────────────────────────────────────────────

  private recentPlayerActions: string[] = [];

  private trackPlayerNGram(action: string, _gs: GameState, _botUid: string): void {
    this.recentPlayerActions.push(action);
    if (this.recentPlayerActions.length > 10) {
      this.recentPlayerActions.shift();
    }

    // Build 2-grams and 3-grams
    for (let n = 2; n <= Math.min(3, this.recentPlayerActions.length); n++) {
      const seq = this.recentPlayerActions.slice(-n).join('→');

      if (!this.model.pg[seq]) {
        this.model.pg[seq] = {
          seq,
          botResp: 'pass_priority',
          n: 0,
          r: 0,
        };
      }
      this.model.pg[seq].n++;
    }

    // Prune n-grams if too many (keep top 200 by count)
    const keys = Object.keys(this.model.pg);
    if (keys.length > 300) {
      const sorted = keys
        .map(k => ({ k, n: this.model.pg[k].n }))
        .sort((a, b) => b.n - a.n);
      const keep = new Set(sorted.slice(0, 200).map(e => e.k));
      for (const k of keys) {
        if (!keep.has(k)) delete this.model.pg[k];
      }
    }
  }

  // ── Pruning & Size Management ──────────────────────────────────────────────

  private pruneIfNeeded(): void {
    const json = JSON.stringify(this.model);
    if (json.length <= MAX_MODEL_BYTES) return;

    // Pass 1: remove low-count transitions
    for (const sh of Object.keys(this.model.qt)) {
      for (const a of Object.keys(this.model.qt[sh])) {
        if (this.model.qt[sh][a].n < PRUNE_MIN_COUNT) {
          delete this.model.qt[sh][a];
          this.model.tn = Math.max(0, this.model.tn - 1);
        }
      }
      if (Object.keys(this.model.qt[sh]).length === 0) delete this.model.qt[sh];
    }

    if (JSON.stringify(this.model).length <= MAX_MODEL_BYTES) return;

    // Pass 2: more aggressive prune
    for (const sh of Object.keys(this.model.qt)) {
      for (const a of Object.keys(this.model.qt[sh])) {
        if (this.model.qt[sh][a].n < PRUNE_AGGRESSIVE_COUNT) {
          delete this.model.qt[sh][a];
        }
      }
      if (Object.keys(this.model.qt[sh]).length === 0) delete this.model.qt[sh];
    }

    if (JSON.stringify(this.model).length <= MAX_MODEL_BYTES) return;

    // Pass 3: flush all transitions, keep only learned patterns
    this.model.qt = {};
    this.model.tn = 0;
    this.model.pg = {};
  }

  // ── Card → Action Mapping ──────────────────────────────────────────────────

  private cardToAction(card: CardInstance): BotAction {
    const def = CARD_DEFS[card.defId];
    if (!def) return 'skip';

    if (def.type === 'landscape') return 'play_landscape';
    if (def.type === 'ancient') return 'use_ancient';

    if (def.type === 'being') {
      if (def.isFlyer) return 'play_flyer';
      const cost = def.cost ?? 1;
      const clamped = Math.min(5, Math.max(1, cost)) as 1 | 2 | 3 | 4 | 5;
      return `play_being_${clamped}` as BotAction;
    }

    if (def.type === 'spell') {
      switch (def.spellType) {
        case 'ignite': return 'cast_ignite_being';
        case 'cancel': return 'cast_cancel';
        case 'spike': return 'cast_spike_being';
        case 'grow': return 'cast_grow';
        default: return 'skip';
      }
    }
    return 'skip';
  }

  // ── Persistence ────────────────────────────────────────────────────────────

  private saveToStorage(): void {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.model));
    } catch {
      // Storage full — try pruning harder
      this.model.qt = {};
      this.model.tn = 0;
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(this.model));
      } catch {
        // Give up silently
      }
    }
  }

  private loadFromStorage(): WillowModel | null {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      const parsed: unknown = JSON.parse(raw);
      return isModel(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  Final blow
// ═══════════════════════════════════════════════════════════════════════════════
//
// Fixed rules, not learned: neither decision is a BotAction and neither is recorded.
// Both return a plan from game/finalBlow.ts whose `actions` the screen dispatches as
// Willow, in order, or null to pass. Both are pure functions of the state, and both
// are null unless Willow holds priority in an open window of a game still on.
//
// Both follow the window's decision (engine.ts, decideFinalBlow), applied to the stack as it stands:
// if every player passed from here, the striker's opponent would win by `life` when
// it ends at 1 WP or more and was not below 1 when the window opened; otherwise the
// player whose card is on top, the last card on the stack, would win (`finalBlow`).
// The striker's own WP never counts. Willow acts only when passing would lose.

/** The open final-blow window, when `uid` holds priority in it and the game is on; null otherwise. */
function windowAtPriority(state: GameState, uid: string): { striker: string; both: boolean } | null {
  const striker = finalBlowStriker(state);
  if (striker === null || state.winner || state.aborted) return null;
  if (uid !== state.player1 && uid !== state.player2) return null;
  if (state.priorityPlayer !== uid) return null;
  return { striker, both: state.finalBlow?.both === true };
}

/**
 * Who wins the window if every player passes from here, so that `stack` (not empty)
 * resolves as it stands. The opponent's WP at the end comes from stackDamageTo, the
 * engine's own resolution.
 */
function winnerIfAllPass(state: GameState, stack: readonly StackEntry[], striker: string, both: boolean): string {
  const opponent = opponentOf(state, striker);
  const opponentEndsAt = getPlayerState(state, opponent).willPower - stackDamageTo(state, opponent);
  if (!both && opponentEndsAt >= 1) return opponent;
  return stack[stack.length - 1].playerId;
}

/**
 * Willow as the striker, holding priority in its own open final-blow window
 * (`state.finalBlow.uid === uid`): the blow(s) to play now, or null to pass.
 *
 * - On the window's empty stack: finalBlowPlan(state, uid), Willow's cheapest lethal
 *   blow, which the screen's driver plays whole (harvests and casts, quiet moves, one
 *   commit) before the stack loop passes for it. Null passes, and on the empty stack
 *   that declines: the game ends. Willow strikes only when it has a lethal blow; in
 *   a window that opened with both players below 1, any castable blow is lethal,
 *   because the last card decides there.
 * - With blows on the stack, the human's answer on top: finalBlowPlan again, which
 *   counts Willow's blows already there. That is the cheapest blow Willow can pay for
 *   that puts its card last again (more, if the stack would no longer bring the human
 *   below 1). Null when Willow cannot pay for one: then the human's card is last.
 * - Willow's own blow on top (priority came back after its cast): null while the stack
 *   as it stands wins for Willow, which it always does once the driver has played a
 *   whole lethal plan. Another card would only be spent. If the stack would leave the
 *   human at 1 WP or more (a plan played in part), finalBlowPlan: the rest of a lethal
 *   blow, or null.
 */
export function chooseFinalBlow(state: GameState, uid: string): FinalBlowPlan | null {
  const open = windowAtPriority(state, uid);
  if (!open || open.striker !== uid) return null;
  const stack = state.stack ?? [];
  if (stack.length > 0 && winnerIfAllPass(state, stack, uid, open.both) === uid) return null;
  return finalBlowPlan(state, uid);
}

/**
 * Willow as the striker's opponent, holding priority over the striker's blows in an open
 * final-blow window (`state.finalBlow.uid !== uid`): the answer, or null to pass.
 * botTryRespond asks this before its Cancel logic: a Cancel is no answer to a blow.
 *
 * - Answers only when the blows on the stack aimed at Willow, all of them, would bring
 *   it below 1 (stackDamageTo). Otherwise null: Willow passes and wins by `life`, since
 *   an answer would spend its WP and give the striker priority to add another blow.
 *   In a window that opened with Willow below 1 too (`both`), WP does not save it: the
 *   last card decides, so Willow answers whenever the striker's card is on top. That
 *   is the same rule, because Willow harvests to 1 WP at most and every blow deals at
 *   least 2.
 * - The answer is one card aimed at the striker: an Ignite if Willow can pay for it,
 *   else a Spike. Like any player who answers, Willow harvests only while below 1 WP
 *   (cheapestBlows with `harvestOnlyBelow1` and `maxCasts: 1`; the cost breaks the tie
 *   for the Ignite). Null when Willow cannot pay for either.
 * - Each time the striker adds another blow and passes, Willow holds priority again and
 *   is asked again: it answers again under the same rules.
 * - Willow's own answer on top (the striker passed without adding a blow): null.
 *   Its card is the last, so passing wins.
 * - Null on an empty stack: there is no blow to answer.
 */
export function answerFinalBlow(state: GameState, uid: string): FinalBlowPlan | null {
  const open = windowAtPriority(state, uid);
  if (!open || open.striker === uid) return null;
  const stack = state.stack ?? [];
  if (stack.length === 0 || winnerIfAllPass(state, stack, open.striker, open.both) === uid) return null;
  return cheapestBlows(state, uid, { needed: 0, harvestOnlyBelow1: true, maxCasts: 1 });
}
