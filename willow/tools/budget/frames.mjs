// The byte probe's reader of the database's WebSocket traffic, as a browser recorded it (CDP's
// webSocketFrameSent / webSocketFrameReceived, through playwright-core). Pure: frames in,
// messages and sums out. test/tools/frames.test.ts runs it on recorded frames.
//
// The protocol (firebase 13, PersistentConnection and WebSocketConnection):
//   - A message is one JSON text. One longer than 16,384 characters goes as a frame with the
//     number of frames ("3"), then that many parts.
//   - The client sends "0" every 45 s to keep the socket open.
//   - {"t":"c", …} is the connection's own talk: the server's hello, pings, resets.
//   - {"t":"d","d":{"r":n,"a":<action>,"b":{"p":<path>,…}}} is a request: q listen, n unlisten,
//     p set, m update, g get, o/om/oc onDisconnect, auth, unauth, s statistics.
//   - {"t":"d","d":{"r":n,"b":{"s":"ok",…}}} answers request n.
//   - {"t":"d","d":{"a":"d"|"m","b":{"p":<path>,"d":<data>,"t":<tag>}}} pushes data to a listener;
//     a tag means a query (the lobby's list is one). "c" cancels a listener, "ac" the auth.
// Every byte counted here is the frame's payload. On the real service each frame also costs
// its WebSocket header and its TLS record: wireBytes() adds those (WIRE).

/** @typedef {{ ws: number, dir: 'in' | 'out', t: number, text: string }} Frame */

/**
 * @typedef {object} Message
 * @property {number} ws which socket of the page (a reconnect opens a new one)
 * @property {'in' | 'out'} dir
 * @property {number} t when its last frame came (ms)
 * @property {number} bytes payload bytes of all its frames, the count frame included
 * @property {number} frames
 * @property {'data' | 'reply' | 'push' | 'control' | 'keepalive' | 'unparsed'} kind
 *   data: a request of the client; reply: the server's answer to one; push: data for a listener.
 * @property {string} [action] the request's action, or the push's (d, m, c, ac …)
 * @property {string} [path] without the leading slash; a reply gets its request's
 * @property {number} [r] the request number
 * @property {boolean} [query] a request or push of a query (it has a tag)
 * @property {string} area what it is about (areaOf)
 */

/** Overheads of the real service per frame (not in the payload): RFC 6455 header, TLS 1.2/1.3 AES-GCM record. */
export const WIRE = Object.freeze({
  /** A TLS record around a frame: 5 header + 16 tag (+ 8 explicit nonce in TLS 1.2). TLS 1.2 is the larger. */
  tlsRecordBytes: 29,
});

/** The WebSocket header of a frame from the server (unmasked) with this payload. */
export function wsHeaderBytes(payload) {
  return payload < 126 ? 2 : payload < 65_536 ? 4 : 10;
}

/** Payload plus what each frame costs on the real service. */
export function wireBytes(message) {
  const perFrame = message.frames > 0 ? message.bytes / message.frames : 0;
  return message.bytes + message.frames * (wsHeaderBytes(perFrame) + WIRE.tlsRecordBytes);
}

const COUNT_RE = /^[0-9]{1,6}$/;

/**
 * Frames to messages: parts joined, keepalives and control messages told apart, each reply
 * given the path of its request. Frames of each socket and direction are taken in order.
 * @param {Frame[]} frames
 * @returns {Message[]}
 */
export function messagesOf(frames) {
  /** @type {Message[]} */
  const out = [];
  const pending = new Map(); // `${ws} ${dir}` → { left, text, bytes, frames }
  const asked = new Map(); // `${ws} ${r}` → { path, query }
  for (const f of frames) {
    const key = `${f.ws} ${f.dir}`;
    const size = Buffer.byteLength(f.text);
    const part = pending.get(key);
    if (part) {
      part.text += f.text;
      part.bytes += size;
      part.frames += 1;
      part.left -= 1;
      if (part.left === 0) {
        pending.delete(key);
        out.push(read(f.ws, f.dir, f.t, part.text, part.bytes, part.frames, asked));
      }
      continue;
    }
    if (COUNT_RE.test(f.text)) {
      const n = Number(f.text);
      if (n === 0 || f.dir === 'out' && f.text === '0') {
        out.push({ ws: f.ws, dir: f.dir, t: f.t, bytes: size, frames: 1, kind: 'keepalive', area: 'connection' });
      } else {
        pending.set(key, { left: n, text: '', bytes: size, frames: 1 });
      }
      continue;
    }
    out.push(read(f.ws, f.dir, f.t, f.text, size, 1, asked));
  }
  return out;
}

function read(ws, dir, t, text, bytes, frames, asked) {
  /** @type {Message} */
  const m = { ws, dir, t, bytes, frames, kind: 'unparsed', area: 'other' };
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    return m;
  }
  if (msg?.t === 'c') {
    m.kind = 'control';
    m.action = typeof msg.d?.t === 'string' ? msg.d.t : undefined;
    m.area = 'connection';
    return m;
  }
  const d = msg?.t === 'd' ? msg.d : null;
  if (!d || typeof d !== 'object') return m;
  const b = d.b && typeof d.b === 'object' ? d.b : {};
  const path = typeof b.p === 'string' ? b.p.replace(/^\/+/, '') : undefined;
  if (dir === 'out') {
    m.kind = 'data';
    m.action = d.a;
    m.r = d.r;
    m.path = path;
    m.query = b.t !== undefined;
    // An update from the root (one multi-path write) is about whatever its paths are about.
    m.area = path === '' && d.a === 'm' && b.d && typeof b.d === 'object' ? areaOfPaths(Object.keys(b.d)) : areaOf(m);
    if (typeof d.r === 'number') asked.set(`${ws} ${d.r}`, { path, query: m.query, action: d.a, area: m.area });
    return m;
  }
  if (typeof d.r === 'number') {
    m.kind = 'reply';
    m.r = d.r;
    const req = asked.get(`${ws} ${d.r}`);
    m.action = req?.action;
    m.path = req?.path;
    m.query = req?.query ?? false;
    m.area = req?.area ?? 'other';
    return m;
  }
  m.kind = 'push';
  m.action = d.a;
  m.path = path;
  m.query = b.t !== undefined;
  m.area = areaOf(m);
  return m;
}

/** The area of a multi-path update: the one its paths share, else the areas joined with +. */
export function areaOfPaths(paths) {
  const areas = [...new Set(paths.map((p) => areaOf({ path: p.replace(/^\/+/, ''), action: 'p', query: false })))].sort();
  return areas.length === 0 ? 'other' : areas.join('+');
}

/**
 * What a message is about, from its path (first match wins). auth, unauth and statistics belong
 * to the connection; a query on presence is the lobby's list of who is online.
 * @param {Pick<Message, 'path' | 'action' | 'query'>} m
 */
export function areaOf(m) {
  if (m.action === 'auth' || m.action === 'gauth' || m.action === 'unauth' || m.action === 's' || m.action === 'ac') return 'connection';
  const p = m.path ?? '';
  for (const [area, re] of AREAS) if (re.test(p)) return area === 'presence' && m.query ? 'lobby list' : area;
  return 'other';
}

/** Areas by path, in order. */
export const AREAS = Object.freeze([
  ['match', /^matches(\/|$)/],
  ['match chat', /^mchat(\/|$)/],
  ['lobby chat', /^chat\/g(\/|$)/],
  ['presence', /^presence(\/|$)/],
  ['queue', /^mm(\/|$)/],
  ['locks', /^(active|rk\/pend)(\/|$)/],
  ['config', /^config(\/|$)/],
  ['accounts', /^(profiles|usernames|em)(\/|$)/],
  ['ranked', /^(ratings|history|lb|wallet|rk|ach|shop)(\/|$)/],
  ['cup', /^cup(\/|$)/],
  ['friends', /^(friends|freq|dm|blocks|prefs)(\/|$)/],
  ['challenges', /^chal(\/|$)/],
  ['rate', /^rate(\/|$)/],
  ['staff', /^(mod|admins|mods)(\/|$)/],
]);

/**
 * Bytes by area and direction of the messages from `from` (inclusive) to `to` (exclusive), by
 * time; `wire` adds the per-frame overheads of the real service.
 * @param {Message[]} messages
 * @param {{ from?: number, to?: number, wire?: boolean, filter?: (m: Message) => boolean }} [o]
 * @returns {Record<string, { in: number, out: number, frames: number }> & { total: { in: number, out: number, frames: number } }}
 */
export function tally(messages, o = {}) {
  const from = o.from ?? -Infinity;
  const to = o.to ?? Infinity;
  /** @type {any} */
  const sums = { total: { in: 0, out: 0, frames: 0 } };
  for (const m of messages) {
    if (m.t < from || m.t >= to || (o.filter && !o.filter(m))) continue;
    const bytes = o.wire ? wireBytes(m) : m.bytes;
    sums[m.area] ??= { in: 0, out: 0, frames: 0 };
    sums[m.area][m.dir] += bytes;
    sums[m.area].frames += m.frames;
    sums.total[m.dir] += bytes;
    sums.total.frames += m.frames;
  }
  return sums;
}
