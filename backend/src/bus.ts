import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';

/**
 * Connects all running backends through Redis. A published message reaches every backend that is connected at that moment,
 * and nobody else, so anything that must not get lost is kept in PostgreSQL and read again after a gap.
 */
export class Bus {
  /** This backend, for messages that only one backend should get. */
  readonly backend = randomUUID();
  readonly redis: Redis;
  private readonly subscriber: Redis;
  private readonly prefix: string;
  private readonly handlers = new Map<string, (text: string) => void>();
  private readonly afterGap: (() => void)[] = [];
  private wasReady = false;

  private constructor(url: string, prefix: string) {
    this.prefix = prefix;
    // Without a connection, fail at once instead of piling up messages that are old by the time it is back
    const connectionName = `${prefix}${this.backend}`; // shown by "redis-cli client list"
    this.redis = new Redis(url, { connectionName, lazyConnect: true, enableOfflineQueue: false, maxRetriesPerRequest: 1 });
    this.subscriber = new Redis(url, { connectionName, lazyConnect: true, maxRetriesPerRequest: null });
    for (const client of [this.redis, this.subscriber]) client.on('error', (error) => console.error('Redis:', error.message));
    this.subscriber.on('message', (channel, text) => this.handlers.get(channel)?.(text));
    this.subscriber.on('ready', () => {
      if (this.wasReady) void this.caughtUp();
      this.wasReady = true;
    });
  }

  static async open(url: string, prefix = 'fleet:'): Promise<Bus> {
    const bus = new Bus(url, prefix);
    await Promise.all([bus.redis.connect(), bus.subscriber.connect()]);
    return bus;
  }

  key(name: string): string {
    return this.prefix + name;
  }

  publish(channel: string, message: unknown): void {
    this.publishText(channel, JSON.stringify(message));
  }

  publishText(channel: string, text: string): void {
    this.redis.publish(this.key(channel), text).catch((error: Error) => console.error(`Could not publish to ${channel}:`, error.message));
  }

  async subscribe(channel: string, handler: (text: string) => void): Promise<void> {
    this.handlers.set(this.key(channel), handler);
    await this.subscriber.subscribe(this.key(channel));
  }

  /** Runs after the connection was lost and is back. Messages may have been missed in between. */
  onGap(handler: () => void): void {
    this.afterGap.push(handler);
  }

  /** A connection of its own for commands that wait. */
  waitingConnection(): Redis {
    const client = this.redis.duplicate({ lazyConnect: false, enableOfflineQueue: true, maxRetriesPerRequest: null });
    client.on('error', () => {}); // the main connection already reports it
    return client;
  }

  close(): void {
    this.redis.disconnect();
    this.subscriber.disconnect();
  }

  private async caughtUp(): Promise<void> {
    // Subscribing again is idempotent, and once it is answered nothing more can be missed
    await this.subscriber.subscribe(...this.handlers.keys());
    for (const handler of this.afterGap) handler();
  }
}
