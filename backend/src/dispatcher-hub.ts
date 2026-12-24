import type { LivePosition, ToDispatcher } from '@fleet/shared';
import type { WebSocket } from 'ws';
import type { Bus } from './bus.ts';
import type { Pool } from './db.ts';
import { eventsAfter, lastEventNumber } from './events.ts';

const POSITIONS_EVERY_MS = 200;
const CHECK_EVERY_MS = 30_000;
const TOO_FAR_BEHIND_BYTES = 1_000_000;

type Client = { socket: WebSocket; after: number; alive: boolean; stillLoggedIn: () => Promise<boolean> };

/**
 * Sends live data to every dispatcher connected to this backend. Changes made by any backend arrive through Redis.
 * Positions may be skipped, because a newer one always follows. Events never are:
 * each client gets every event after the last number it has seen, in order.
 */
export class DispatcherHub {
  private readonly pool: Pool;
  private readonly bus: Bus;
  private readonly clients = new Set<Client>();
  private readonly changed = new Map<number, LivePosition>();
  private clock = { now: 0, sentAt: 0 };
  private positionTimer: NodeJS.Timeout | null = null;
  private lastPositionsAt = -Infinity;
  private lastSeq = 0;
  private queue: Promise<void> = Promise.resolve();
  private eventsRequested = false;
  private readonly checkTimer = setInterval(() => void this.checkClients(), CHECK_EVERY_MS);

  constructor(pool: Pool, bus: Bus) {
    this.pool = pool;
    this.bus = bus;
    bus.onGap(() => this.readEvents());
  }

  async listen(): Promise<void> {
    this.lastSeq = await lastEventNumber(this.pool);
    await this.bus.subscribe('events', () => this.readEvents());
    await this.bus.subscribe('positions', (text) => {
      for (const { socket } of this.clients) {
        if (socket.bufferedAmount < TOO_FAR_BEHIND_BYTES) socket.send(text);
      }
    });
  }

  add(socket: WebSocket, after: number, stillLoggedIn: () => Promise<boolean>): void {
    const client: Client = { socket, after, alive: true, stillLoggedIn };
    socket.on('pong', () => (client.alive = true));
    socket.on('error', () => socket.terminate());
    socket.on('close', () => this.clients.delete(client));
    this.enqueue(async () => {
      const missed = (await eventsAfter(this.pool, after)).filter((event) => event.seq <= this.lastSeq);
      for (const event of missed) this.send(client, event);
      if (socket.readyState === socket.OPEN) this.clients.add(client);
    });
  }

  /** Call after committing anything that recorded an event. */
  eventsChanged(): void {
    this.bus.publish('events', null);
  }

  private readEvents(): void {
    if (this.eventsRequested) return;
    this.eventsRequested = true;
    this.enqueue(async () => {
      this.eventsRequested = false;
      for (const event of await eventsAfter(this.pool, this.lastSeq)) {
        this.lastSeq = event.seq;
        for (const client of this.clients) if (event.seq > client.after) this.send(client, event);
      }
    });
  }

  positionsChanged(now: number, sentAt: number, positions: LivePosition[]): void {
    for (const position of positions) this.changed.set(position.id, position);
    this.clock = { now, sentAt };
    // Sent at once when things are calm, and at most a few times a second when sped up
    // performance.now() never jumps, unlike the wall clock, which Docker corrects now and then
    const wait = this.lastPositionsAt + POSITIONS_EVERY_MS - performance.now();
    if (wait <= 0) this.sendPositions();
    else this.positionTimer ??= setTimeout(() => this.sendPositions(), wait);
  }

  forgetPositions(): void {
    this.changed.clear();
  }

  close(): void {
    clearInterval(this.checkTimer);
    if (this.positionTimer) clearTimeout(this.positionTimer);
    for (const { socket } of this.clients) socket.terminate();
  }

  private sendPositions(): void {
    if (this.positionTimer) clearTimeout(this.positionTimer);
    this.positionTimer = null;
    this.lastPositionsAt = performance.now();
    this.bus.publish('positions', {
      type: 'positions',
      ...this.clock,
      ageMs: Date.now() - this.clock.sentAt,
      drivers: [...this.changed.values()],
    } satisfies ToDispatcher);
    this.changed.clear();
  }

  private send(client: Client, message: ToDispatcher): void {
    client.socket.send(JSON.stringify(message));
  }

  private enqueue(work: () => Promise<void>): void {
    this.queue = this.queue.then(work).catch((error) => console.error('Live feed failed:', error));
  }

  private async checkClients(): Promise<void> {
    for (const client of this.clients) {
      if (!client.alive) {
        client.socket.terminate();
        continue;
      }
      client.alive = false;
      client.socket.ping();
      // A login that ended must also end the live view that it opened
      const loggedIn = await client.stillLoggedIn().catch(() => true);
      if (!loggedIn) client.socket.close(4401, 'Please log in');
    }
  }
}
