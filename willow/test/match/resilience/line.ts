// A relay between one player's client and the database emulator (not a test file). Their line can
// be slow, hold back what one side says, lose it, and break. The SDK connects again by itself.
import net from 'node:net';
import type { EmulatorConfig } from '../../../src/net/firebase';

/** From the player's page to the server, or back. */
export type Way = 'up' | 'down';

export class Line {
  /** How long each message takes, one way. */
  delayMs = 0;
  /** How often the page has connected. */
  connections = 0;
  private readonly how: Record<Way, 'pass' | 'hold' | 'lose'> = { up: 'pass', down: 'pass' };
  private readonly held: Record<Way, Array<() => void>> = { up: [], down: [] };
  private readonly sockets = new Set<net.Socket>();
  private readonly server: net.Server;

  private constructor(private readonly host: string, private readonly port: number) {
    this.server = net.createServer((page) => this.connect(page));
  }

  /** A line to the database of `config`, and the config of a client that uses it. */
  static async to(config: EmulatorConfig): Promise<{ line: Line; config: EmulatorConfig }> {
    const line = new Line(config.emulatorHost, config.databasePort);
    await new Promise<void>((done) => line.server.listen(0, config.emulatorHost, done));
    const { port } = line.server.address() as net.AddressInfo;
    return { line, config: { ...config, databasePort: port, databaseURL: config.databaseURL.replace(`:${config.databasePort}`, `:${port}`) } };
  }

  /** What becomes of everything that goes this way. What was held back goes on when it may pass again. */
  set(way: Way, how: 'pass' | 'hold' | 'lose'): void {
    this.how[way] = how;
    if (how === 'pass') for (const go of this.held[way].splice(0)) go();
  }

  /** Breaks the connection, with all that is still on its way. The next one passes everything. */
  cut(): void {
    this.held.up.length = 0;
    this.held.down.length = 0;
    this.how.up = 'pass';
    this.how.down = 'pass';
    for (const s of this.sockets) s.destroy();
  }

  close(): void {
    this.cut();
    this.server.close();
  }

  private connect(page: net.Socket): void {
    this.connections += 1;
    const server = net.connect(this.port, this.host);
    for (const s of [page, server]) {
      s.setNoDelay(true);
      this.sockets.add(s);
      s.on('error', () => {});
      s.on('close', () => this.sockets.delete(s));
    }
    this.relay('up', page, server);
    this.relay('down', server, page);
  }

  private relay(way: Way, from: net.Socket, to: net.Socket): void {
    /** Everything keeps its order, whatever the timers do. */
    let last = 0;
    const go = (chunk: Buffer) => {
      if (this.how[way] === 'hold') this.held[way].push(() => go(chunk));
      else if (this.how[way] === 'pass' && !to.destroyed) to.write(chunk);
    };
    from.on('data', (chunk: Buffer) => {
      if (this.delayMs === 0) return go(chunk);
      last = Math.max(last, performance.now() + this.delayMs);
      setTimeout(() => go(chunk), last - performance.now());
    });
    from.on('close', () => setTimeout(() => to.destroy(), this.delayMs));
  }
}
