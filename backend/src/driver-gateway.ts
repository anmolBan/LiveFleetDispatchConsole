import { randomUUID } from 'node:crypto';
import { DRIVER_CLOSED, type Control, type ToDriver } from '@fleet/shared';
import type { WebSocket } from 'ws';
import type { Bus } from './bus.ts';
import { fromDriver } from './messages.ts';
import type { DriverLink, ShiftQueue } from './shift-queue.ts';

const CHECK_EVERY_MS = 5000;

/** From the backend that plays the shift to the one that holds the driver app's connection. */
type ToLink = { connection: string } & ({ message: ToDriver } | { close: { code: number; reason: string } });

export function sendToDriver(bus: Bus, link: DriverLink, message: ToDriver): void {
  bus.publish(`drivers:${link.backend}`, { connection: link.connection, message } satisfies ToLink);
}

export function closeDriver(bus: Bus, link: DriverLink, code: number, reason: string): void {
  bus.publish(`drivers:${link.backend}`, { connection: link.connection, close: { code, reason } } satisfies ToLink);
}

/** Holds the connections of driver apps and passes everything on to the backend that plays the shift, and back. */
export class DriverGateway {
  private readonly bus: Bus;
  private readonly queue: ShiftQueue;
  private readonly links = new Map<string, { socket: WebSocket; runId: number }>();
  private readonly checkTimer = setInterval(() => void this.checkShift(), CHECK_EVERY_MS);

  constructor(bus: Bus, queue: ShiftQueue) {
    this.bus = bus;
    this.queue = queue;
    // A message may have got lost, and with it the answer an app is waiting for. A new connection sends everything again.
    bus.onGap(() => {
      for (const { socket } of this.links.values()) socket.close(1012, 'Please connect again');
    });
  }

  async listen(): Promise<void> {
    await this.bus.subscribe(`drivers:${this.bus.backend}`, (text) => {
      const command = JSON.parse(text) as ToLink;
      const socket = this.links.get(command.connection)?.socket;
      if (!socket) return;
      if ('message' in command) socket.send(JSON.stringify(command.message));
      else socket.close(command.close.code, command.close.reason);
    });
  }

  /**
   * A person opens the driver app. Without "previous" they take over the driver.
   * With it, an app that lost its connection carries on, unless someone else took over meanwhile.
   */
  connect(socket: WebSocket, driverId: number, previous: Control | null): void {
    const link: DriverLink = { backend: this.bus.backend, connection: randomUUID() };
    // One at a time, so messages enter the queue in the order in which the app sent them
    let earlier = this.open(socket, link, driverId, previous);
    const inOrder = (work: () => Promise<unknown>) => {
      earlier = earlier
        .then(async () => {
          if (this.links.has(link.connection)) await work();
        })
        .catch((error: Error) => {
          console.error(`Driver app ${driverId} failed:`, error.message);
          socket.close(1011, 'Something went wrong');
        });
    };
    inOrder(async () => {});

    socket.on('error', () => socket.terminate());
    socket.on('message', (data) => {
      inOrder(() => this.queue.add({ type: 'driver_message', link, driverId, message: fromDriver.parse(JSON.parse(String(data))) }));
    });
    socket.on('close', () => {
      if (this.links.delete(link.connection)) this.queue.tell({ type: 'driver_closed', link, driverId });
    });
  }

  close(): void {
    clearInterval(this.checkTimer);
    for (const { socket } of this.links.values()) socket.terminate();
  }

  private async open(socket: WebSocket, link: DriverLink, driverId: number, previous: Control | null): Promise<void> {
    const shift = await this.queue.current();
    if (!shift) return socket.close(DRIVER_CLOSED.unavailable, 'No shift is running');
    if (!shift.allowDriverApps) return socket.close(DRIVER_CLOSED.unavailable, 'A measurement is running, so nobody can drive now');
    if (socket.readyState !== socket.OPEN) return;
    this.links.set(link.connection, { socket, runId: shift.runId });
    await this.queue.add({ type: 'driver_opened', link, driverId, previous });
  }

  /** Normally the backend that plays the shift says when it is over. If that backend died, nobody does. */
  private async checkShift(): Promise<void> {
    if (this.links.size === 0) return;
    const shift = await this.queue.current().catch(() => undefined);
    if (shift === undefined) return; // no connection to Redis, so nobody knows
    for (const { socket, runId } of this.links.values()) {
      if (shift?.runId !== runId) socket.close(DRIVER_CLOSED.unavailable, 'That shift is over');
    }
  }
}
