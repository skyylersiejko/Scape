// A relay between one client and the database emulator, as a line that can be slow or deaf. It keeps
// every WebSocket text frame that goes over it, as tools/budget/frames.mjs reads them.
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import type { Frame } from '../../tools/budget/frames.mjs';

export interface Relay {
  /** Where the client connects instead of the emulator's own port. */
  readonly port: number;
  /** Both directions, in the order in which they came. */
  readonly frames: Frame[];
  /** While true, what the database answers is lost on the way, as on a line that is about to break. */
  deaf: boolean;
  close(): void;
}

/**
 * Listens on a free port and passes everything on to `host` ("127.0.0.1:9100") and back, in order,
 * each way `delayMs` later.
 */
export async function relayTo(host: string, delayMs = 0): Promise<Relay> {
  const [name, port] = host.split(':');
  const frames: Frame[] = [];
  const sockets = new Set<Socket>();
  const later = (act: () => void) => void (delayMs > 0 ? setTimeout(act, delayMs) : act());
  let lines = 0;
  const server = createServer((client) => {
    const ws = lines++;
    const database = connect(Number(port), name);
    const keep = (dir: Frame['dir']) => reader((text) => void frames.push({ ws, dir, t: Date.now(), text }));
    const [asked, answered] = [keep('out'), keep('in')];
    client.on('data', (bytes) => {
      asked(bytes);
      later(() => database.write(bytes));
    });
    database.on('data', (bytes) => {
      if (relay.deaf) return;
      answered(bytes);
      later(() => client.write(bytes));
    });
    for (const [socket, other] of [[client, database], [database, client]]) {
      sockets.add(socket);
      socket.on('error', () => {}); // a cut line
      socket.on('close', () => {
        sockets.delete(socket);
        later(() => other.destroy());
      });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const relay: Relay = {
    port: (server.address() as AddressInfo).port,
    frames,
    deaf: false,
    close() {
      server.close();
      for (const socket of sockets) socket.destroy();
    },
  };
  return relay;
}

/** Takes one direction's bytes as they come: the HTTP upgrade first, then RFC 6455 frames. */
function reader(onText: (text: string) => void): (chunk: Buffer) => void {
  let rest = Buffer.alloc(0);
  let upgraded = false;
  return (chunk) => {
    rest = Buffer.concat([rest, chunk]);
    if (!upgraded) {
      const end = rest.indexOf('\r\n\r\n');
      if (end < 0) return;
      rest = rest.subarray(end + 4);
      upgraded = true;
    }
    for (let frame = readFrame(rest); frame; frame = readFrame(rest)) {
      if (frame.text !== null) onText(frame.text);
      rest = rest.subarray(frame.size);
    }
  };
}

/** The first frame in `bytes`, or null when it isn't all there yet; `text` is null for a ping, a pong or a close. */
function readFrame(bytes: Buffer): { readonly size: number; readonly text: string | null } | null {
  if (bytes.length < 2) return null;
  const short = bytes[1] & 0x7f;
  let at = short === 126 ? 4 : short === 127 ? 10 : 2;
  if (bytes.length < at) return null;
  const length = short === 126 ? bytes.readUInt16BE(2) : short === 127 ? Number(bytes.readBigUInt64BE(2)) : short;
  const masked = (bytes[1] & 0x80) !== 0; // what a client sends is
  const mask = bytes.subarray(at, at + 4);
  if (masked) at += 4;
  if (bytes.length < at + length) return null;
  const body = Buffer.from(bytes.subarray(at, at + length));
  if (masked) for (let i = 0; i < body.length; i++) body[i] ^= mask[i % 4];
  return { size: at + length, text: (bytes[0] & 0x0f) === 1 ? body.toString('utf8') : null };
}
