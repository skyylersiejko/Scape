// What a player can do with one chat message: Report, Delete, Mute, ... The lobby chat and the chat
// of a match offer it at each message, behind a "⋯" button; a message without any has no button.
//
// The chats know nothing about the actions. A feature writes a MessageActions in a file of its own
// and adds it to MESSAGE_ACTIONS, at the end of this file:
//
//   export const reportAction: MessageActions = {
//     id: 'report',
//     open: (ctx) => ({
//       actionsFor: (message) => message.by === ctx.uid ? [] : [
//         { id: 'report', label: 'Report', run: () => openReportDialog(ctx, message) },
//       ],
//       dispose() {},
//     }),
//   };

import type { Uid } from '../game/actions/types';
import type { OnlineContext } from '../main';
import type { MatchId } from '../net/contract';
import { addFriendAction, blockAction } from './friend-actions';
import { reportAction, staffActions } from './ReportDialog';

interface StoredMessage {
  /** The message's number in its chat. */
  readonly s: number;
  readonly by: Uid;
  /** The author's name as the chat shows it. Not sanitized: displayText() it. */
  readonly name: string;
  /** The text as it is stored, for a quote or a log entry. Not what displayText() makes of it. */
  readonly text: string;
  readonly at: number;
}
/** A message in the lobby, or in the chat of the match `mid`. */
export type ChatMessage =
  /** `staff`: the stored message wears the staff badge (`st`), as the chat shows it. */
  | (StoredMessage & { readonly chat: 'lobby'; readonly staff?: boolean })
  | (StoredMessage & { readonly chat: 'match'; readonly mid: MatchId });

export interface MessageAction {
  /** Unique among the actions of a message, kebab-case. */
  readonly id: string;
  /** The word on its button. */
  readonly label: string;
  /** The button was pressed. What opens then, and what it says about the result, is the action's own business. */
  run(): void;
}

/** What a chat on screen does for the features. */
export interface ChatHandle {
  /** actionsFor() would answer differently now, e.g. because this player has become staff. */
  changed(): void;
  /**
   * Staff has deleted this message of the lobby. Everybody's chat drops one of the newest by itself;
   * call this so that an older one goes from this screen too.
   */
  removed(s: number): void;
}

/** One feature's actions. */
export interface MessageActions {
  /** Unique in MESSAGE_ACTIONS, kebab-case. */
  readonly id: string;
  /** Called once for each chat that comes on screen. Disposed with it. */
  open(ctx: OnlineContext, chat: ChatHandle): {
    /** The actions for this message, in the order of their buttons. Called often, so it answers from what is at hand. */
    actionsFor(message: ChatMessage): readonly MessageAction[];
    dispose(): void;
  };
}

/**
 * All features' actions for one chat on screen. A feature that throws is logged and left out, and
 * the chat goes on.
 */
export class OpenMessageActions {
  private readonly open: Array<{ readonly id: string; readonly actions: ReturnType<MessageActions['open']> }> = [];

  constructor(ctx: OnlineContext, chat: ChatHandle, features: readonly MessageActions[] = MESSAGE_ACTIONS) {
    for (const feature of features) {
      const { id } = feature;
      this.guarded(id, () => void this.open.push({ id, actions: feature.open(ctx, chat) }));
    }
  }

  actionsFor(message: ChatMessage): MessageAction[] {
    return this.open.flatMap(({ id, actions }) => this.guarded(id, () => [...actions.actionsFor(message)]) ?? []);
  }

  dispose(): void {
    for (const { id, actions } of this.open.splice(0)) this.guarded(id, () => actions.dispose());
  }

  private guarded<T>(id: string, call: () => T): T | undefined {
    try {
      return call();
    } catch (error) {
      console.error(`[scape] message action ${id} failed:`, error);
      return undefined;
    }
  }
}

/** Every feature's actions, in the order of their buttons. One line each, under its feature's comment. */
export const MESSAGE_ACTIONS: readonly MessageActions[] = [
  // Reports
  reportAction,

  // Friends: add, block
  addFriendAction,
  blockAction,

  // Staff: delete, mute
  staffActions,
];
