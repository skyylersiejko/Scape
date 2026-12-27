// message-actions.ts: the place where other features (reports, moderation) add what can be done
// with a chat message. A feature that breaks takes nothing with it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OnlineContext } from '../../src/main';
import { openActions, type ChatHandle, type ChatMessage, type MessageAction, type MessageActions, type OpenActions } from '../../src/ui/message-actions';

const CTX = { uid: 'ann' } as OnlineContext;
const CHAT: ChatHandle = { changed() {}, removed() {} };
const MESSAGE: ChatMessage = { chat: 'lobby', s: 7, by: 'eve', name: 'Eve', text: 'hello', at: 1 };

const action = (id: string): MessageAction => ({ id, label: id, run() {} });
/** A feature that offers these, with what it was asked. */
function feature(id: string, ...actions: string[]) {
  const open = vi.fn((_ctx: OnlineContext, _chat: ChatHandle) => ({ actionsFor, dispose }));
  const actionsFor = vi.fn((_message: ChatMessage) => actions.map(action));
  const dispose = vi.fn();
  return { feature: { id, open } satisfies MessageActions, open, actionsFor, dispose };
}
const opened = (...features: MessageActions[]): OpenActions<ChatMessage> => openActions(features, (one) => one.open(CTX, CHAT));
const ids = (open: OpenActions<ChatMessage>, message = MESSAGE) => open.actionsFor(message).map(({ id }) => id);

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('the actions of a message', () => {
  it('come from every feature, in the order of the list', () => {
    const [report, staff] = [feature('reports', 'report'), feature('staff', 'delete', 'mute')];
    const open = opened(report.feature, staff.feature);
    expect(report.open).toHaveBeenCalledExactlyOnceWith(CTX, CHAT);
    expect(ids(open)).toEqual(['report', 'delete', 'mute']);
    expect(staff.actionsFor).toHaveBeenCalledExactlyOnceWith(MESSAGE);
    open.dispose();
    expect([report.dispose.mock.calls.length, staff.dispose.mock.calls.length]).toEqual([1, 1]);
    expect(ids(open)).toEqual([]);
    expect(console.error).not.toHaveBeenCalled();
  });

  it('a feature that throws is left out, wherever it does, and the others go on', () => {
    const [broken, odd, fine] = [feature('broken', 'x'), feature('odd', 'y'), feature('fine', 'report')];
    broken.open.mockImplementation(() => { throw new Error('no'); });
    odd.actionsFor.mockImplementationOnce(() => { throw new Error('not now'); });
    odd.dispose.mockImplementation(() => { throw new Error('no end'); });
    const open = opened(broken.feature, odd.feature, fine.feature);
    expect(ids(open)).toEqual(['report']);
    expect(ids(open)).toEqual(['y', 'report']);
    open.dispose();
    expect(fine.dispose).toHaveBeenCalledTimes(1);
    expect(vi.mocked(console.error).mock.calls.map(([line]) => line)).toEqual([
      '[scape] message action broken failed:', '[scape] message action odd failed:', '[scape] message action odd failed:',
    ]);
  });
});
