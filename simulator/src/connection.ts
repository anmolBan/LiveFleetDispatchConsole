import { once } from 'node:events';
import type { FromSimulator, ToSimulator } from '@fleet/shared';
import { WebSocket } from 'ws';

const REPLACED = 4000;

/** Another simulator took over. This is normal, not a failure. */
export class ReplacedError extends Error {
  override message = 'Stopped, because another simulation was started';
}

/** A link to the backend that hands out replies one at a time, in order. */
export class Connection {
  private readonly socket: WebSocket;
  private readonly inbox: ToSimulator[] = [];
  private failure: Error | null = null;
  private wake: (() => void) | null = null;

  private constructor(socket: WebSocket) {
    this.socket = socket;
    socket.on('message', (data) => {
      this.inbox.push(JSON.parse(String(data)) as ToSimulator);
      this.wake?.();
    });
    socket.on('close', (code, reason) => {
      this.failure = code === REPLACED ? new ReplacedError() : new Error(String(reason) || 'The backend closed the connection');
      this.wake?.();
    });
    socket.on('error', () => {}); // always followed by "close"
  }

  static async open(url: string, key: string): Promise<Connection> {
    const socket = new WebSocket(url, { headers: { authorization: `Bearer ${key}` } });
    const connection = new Connection(socket);
    await once(socket, 'open');
    return connection;
  }

  send(message: FromSimulator): void {
    this.socket.send(JSON.stringify(message));
  }

  async receive(): Promise<ToSimulator> {
    while (this.inbox.length === 0) {
      if (this.failure) throw this.failure;
      await new Promise<void>((resolve) => (this.wake = resolve));
    }
    const message = this.inbox.shift()!;
    if (message.type === 'error') throw new Error(message.message);
    return message;
  }

  close(): void {
    this.socket.close();
  }
}
