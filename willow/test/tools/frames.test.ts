// The byte probe's reader of the database's WebSocket frames (tools/budget/frames.mjs): on frames a
// browser recorded (fixtures/frames-reader.json, a guest entering the lobby with 21 players online
// and 20 chat messages, then four status changes of others) and on hand-made ones for the corners.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { areaOf, areaOfPaths, messagesOf, tally, wireBytes, wsHeaderBytes, WIRE, type Frame } from '../../tools/budget/frames.mjs';

const recorded: Frame[] = JSON.parse(readFileSync(new URL('./fixtures/frames-reader.json', import.meta.url), 'utf8'));
const bytes = (frames: Frame[]) => frames.reduce((sum, f) => sum + Buffer.byteLength(f.text), 0);
const f = (dir: 'in' | 'out', text: string, t = 0, ws = 0): Frame => ({ ws, dir, t, text });
const json = (x: unknown) => JSON.stringify(x);

describe('recorded frames: a guest enters the lobby', () => {
  const messages = messagesOf(recorded);

  it('every byte of every frame is in exactly one message', () => {
    expect(messages.reduce((sum, m) => sum + m.bytes, 0)).toBe(bytes(recorded));
    expect(messages.reduce((sum, m) => sum + m.frames, 0)).toBe(recorded.length);
    const t = tally(messages);
    expect(t.total.in + t.total.out).toBe(bytes(recorded));
    expect(t.total.in).toBe(bytes(recorded.filter((x) => x.dir === 'in')));
  });

  it('knows the connection\'s hello, the sign-in and every listen the lobby makes', () => {
    expect(messages[0]).toMatchObject({ dir: 'in', kind: 'control', action: 'h', area: 'connection' });
    expect(messages.find((m) => m.action === 'auth' && m.kind === 'data')).toMatchObject({ area: 'connection' });
    const listened = messages.filter((m) => m.kind === 'data' && m.action === 'q').map((m) => m.area);
    expect(listened).toEqual(expect.arrayContaining(['config', 'presence', 'lobby list', 'lobby chat']));
    expect(messages.filter((m) => m.kind === 'unparsed')).toEqual([]);
  });

  it('gives each answer the path of its question', () => {
    const replies = messages.filter((m) => m.kind === 'reply');
    expect(replies.length).toBeGreaterThan(3);
    for (const r of replies) {
      const q = messages.find((m) => m.kind === 'data' && m.ws === r.ws && m.r === r.r)!;
      expect(q, `the question of answer ${r.r}`).toBeDefined();
      expect(r.path).toBe(q.path);
      expect(r.area).toBe(q.area);
    }
  });

  it('the list of who is online is a query on presence: its rows and the changes of others', () => {
    const list = messages.filter((m) => m.area === 'lobby list' && m.dir === 'in');
    expect(list.every((m) => m.query)).toBe(true);
    const pushes = list.filter((m) => m.kind === 'push');
    // The rows, the page's own row once it is written, then the four changes of others.
    expect(pushes.map((m) => m.action)).toEqual(['d', 'd', 'm', 'm', 'm', 'm']);
    expect(pushes[0]).toMatchObject({ path: 'presence' });
    expect(pushes[0].bytes).toBeGreaterThan(21 * 60);
    // A status change of somebody else reaches the viewer as one small push.
    for (const m of pushes.slice(-4)) {
      expect(m.path).toMatch(/^presence\/[A-Za-z0-9]{28}$/);
      expect(m.bytes).toBeLessThan(250);
    }
    // The page's own row is a single listen, not part of the list.
    expect(messages.some((m) => m.area === 'presence' && m.kind === 'data' && m.action === 'q' && !m.query)).toBe(true);
  });

  it('the chat window is one push of the newest messages, and the head read once', () => {
    const chat = messages.filter((m) => m.area === 'lobby chat');
    const window = chat.filter((m) => m.kind === 'push');
    expect(window).toHaveLength(1);
    expect(window[0]).toMatchObject({ path: 'chat/g/m', query: true, action: 'd' });
    expect(window[0].bytes).toBeGreaterThan(20 * 60); // twenty messages of 60 characters, with their fields
    const head = chat.filter((m) => m.path === 'chat/g/h');
    expect(head.map((m) => [m.kind, m.action])).toEqual([['data', 'g'], ['reply', 'g']]);
    expect(tally(messages)['lobby chat'].in).toBe(chat.filter((m) => m.dir === 'in').reduce((x, m) => x + m.bytes, 0));
  });

  it('/config comes once, as one push', () => {
    const config = messages.filter((m) => m.area === 'config' && m.kind === 'push');
    expect(config).toHaveLength(1);
    expect(config[0].bytes).toBeGreaterThan(1_500); // the Elo table is most of it
  });

  it('counts only the time asked for', () => {
    const mid = recorded[Math.floor(recorded.length / 2)].t;
    const before = tally(messages, { to: mid });
    const after = tally(messages, { from: mid });
    expect(before.total.in + after.total.in).toBe(tally(messages).total.in);
  });
});

describe('hand-made frames', () => {
  it('joins a message sent in parts, with its count frame', () => {
    const body = json({ t: 'd', d: { a: 'd', b: { p: 'chat/g/m', d: { k1: { t: 'x'.repeat(30) } }, t: 3 } } });
    const parts = [body.slice(0, 20), body.slice(20, 40), body.slice(40)];
    const ms = messagesOf([f('in', '3'), ...parts.map((p) => f('in', p, 5))]);
    expect(ms).toHaveLength(1);
    expect(ms[0]).toMatchObject({ kind: 'push', action: 'd', path: 'chat/g/m', query: true, area: 'lobby chat', frames: 4, t: 5 });
    expect(ms[0].bytes).toBe(1 + Buffer.byteLength(body));
  });

  it('keeps the parts of two sockets and two directions apart', () => {
    const a = json({ t: 'd', d: { a: 'd', b: { p: 'matches/m1/head', d: { seq: 1 } } } });
    const b = json({ t: 'd', d: { r: 7, a: 'm', b: { p: '/', d: { 'matches/m1/head': {}, 'matches/m1/actions/s000001': {} } } } });
    const ms = messagesOf([
      f('in', '2', 0, 0), f('in', a.slice(0, 10), 1, 0),
      f('in', '2', 2, 1), f('out', b, 3, 0), f('in', a.slice(0, 15), 4, 1),
      f('in', a.slice(10), 5, 0), f('in', a.slice(15), 6, 1),
    ]);
    expect(ms.map((m) => [m.ws, m.dir, m.kind, m.area])).toEqual([
      [0, 'out', 'data', 'match'], [0, 'in', 'push', 'match'], [1, 'in', 'push', 'match'],
    ]);
  });

  it('a keepalive is the connection\'s, and so are hellos and pings', () => {
    const ms = messagesOf([f('out', '0'), f('in', json({ t: 'c', d: { t: 'p', d: {} } })), f('in', 'not json')]);
    expect(ms.map((m) => [m.kind, m.area])).toEqual([['keepalive', 'connection'], ['control', 'connection'], ['unparsed', 'other']]);
  });

  it('an answer takes its question\'s path, on its own socket only', () => {
    const q = json({ t: 'd', d: { r: 4, a: 'g', b: { p: '/lb/S1', q: { l: 100, vf: 'r', i: 'r' } } } });
    const ans = json({ t: 'd', d: { r: 4, b: { s: 'ok', d: { u1: { r: 1500, n: 'x' } } } } });
    const ms = messagesOf([f('out', q, 0, 0), f('in', ans, 1, 1), f('in', ans, 2, 0)]);
    expect(ms.map((m) => [m.kind, m.path, m.area])).toEqual([['data', 'lb/S1', 'ranked'], ['reply', undefined, 'other'], ['reply', 'lb/S1', 'ranked']]);
  });

  it('a multi-path update is about what its paths are about', () => {
    expect(areaOfPaths(['matches/m/head', 'matches/m/actions/s000002'])).toBe('match');
    expect(areaOfPaths(['chat/g/h', 'chat/g/m/k3', 'rate/u/chat'])).toBe('lobby chat+rate');
    expect(areaOfPaths([])).toBe('other');
  });

  it('areas by path', () => {
    const area = (path: string, query = false, action = 'q') => areaOf({ path, query, action });
    expect(area('presence', true)).toBe('lobby list');
    expect(area('presence/u1')).toBe('presence');
    expect(area('mchat/m1')).toBe('match chat');
    expect(area('mm/q', true)).toBe('queue');
    expect(area('rk/pend/u1')).toBe('locks');
    expect(area('rk/pz/u1/u2')).toBe('ranked');
    expect(area('history/u1', true)).toBe('ranked');
    expect(area('shop/u1')).toBe('ranked');
    expect(area('cup/2026-12-26/s', true)).toBe('cup');
    expect(area('dm/a/b/h')).toBe('friends');
    expect(area('chal', true)).toBe('challenges');
    expect(area('profiles/u1/n')).toBe('accounts');
    expect(area('mod/s/u1')).toBe('staff');
    expect(area('config')).toBe('config');
    expect(area('somewhere')).toBe('other');
    expect(area('presence/u1', false, 'auth')).toBe('connection');
  });

  it('adds what each frame costs on the real service', () => {
    expect([wsHeaderBytes(125), wsHeaderBytes(126), wsHeaderBytes(65_535), wsHeaderBytes(65_536)]).toEqual([2, 4, 4, 10]);
    expect(wireBytes({ bytes: 100, frames: 1 } as never)).toBe(100 + 2 + WIRE.tlsRecordBytes);
    expect(wireBytes({ bytes: 400, frames: 2 } as never)).toBe(400 + 2 * (4 + WIRE.tlsRecordBytes));
    const t = tally(messagesOf([f('in', json({ t: 'c', d: { t: 'p' } }))]), { wire: true });
    expect(t.connection.in).toBe(Buffer.byteLength(json({ t: 'c', d: { t: 'p' } })) + 2 + WIRE.tlsRecordBytes);
  });
});
