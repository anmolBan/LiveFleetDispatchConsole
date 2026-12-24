import type { Incident, LiveEvent, OrderView, Snapshot, ToDispatcher } from '@fleet/shared';
import { api, ApiError } from './api';

export type Positions = Extract<ToDispatcher, { type: 'positions' }>;

export type LiveState = {
  run: Snapshot['run'];
  zones: Snapshot['zones'];
  drivers: Snapshot['drivers'];
  orders: OrderView[];
  /** Only those that are not over yet. */
  incidents: Incident[];
  connected: boolean;
};

type Handlers = { onState: (state: LiveState) => void; onLoggedOut: () => void };

const MAX_RETRY_MS = 5000;

/**
 * Keeps the dispatcher's data up to date. After a lost connection it asks for every
 * event since the last one it saw, so no order change is ever missed.
 */
export class LiveFeed {
  /** Time for one message from the backend to this browser, rounded up. */
  networkMs = 0;
  private readonly handlers: Handlers;
  private readonly positionListeners = new Set<(positions: Positions) => void>();
  private state: LiveState | null = null;
  private lastSeq = 0;
  private socket: WebSocket | null = null;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private failures = 0;
  private stopped = false;

  constructor(handlers: Handlers) {
    this.handlers = handlers;
    void this.load();
  }

  onPositions(listener: (positions: Positions) => void): () => void {
    this.positionListeners.add(listener);
    return () => this.positionListeners.delete(listener);
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.retry);
    this.socket?.close();
  }

  private async load(): Promise<void> {
    try {
      const before = performance.now();
      const { lastSeq, ...data } = await api<Snapshot>('/snapshot');
      if (this.stopped) return;
      this.networkMs = (performance.now() - before) / 2;
      this.lastSeq = lastSeq;
      this.update({ ...data, connected: false });
      this.connect();
    } catch (error) {
      this.retryLater(error, () => void this.load());
    }
  }

  private connect(): void {
    const address = new URL(`/api/live?after=${this.lastSeq}`, window.location.href);
    address.protocol = address.protocol.replace('http', 'ws');
    const socket = new WebSocket(address);
    this.socket = socket;

    socket.onopen = () => {
      this.failures = 0;
      this.update({ connected: true });
    };
    socket.onmessage = ({ data }) => {
      if (this.socket !== socket) return;
      const message = JSON.parse(data as string) as ToDispatcher;
      if (message.type === 'event') this.applyEvent(message);
      else for (const listener of this.positionListeners) listener(message);
    };
    socket.onclose = () => {
      if (this.socket !== socket || this.stopped) return;
      this.socket = null;
      this.update({ connected: false });
      this.retryLater(null, () => void this.reconnect());
    };
  }

  private async reconnect(): Promise<void> {
    try {
      await api('/auth/me'); // a refused live connection does not say why, but this does
      if (!this.stopped) this.connect();
    } catch (error) {
      this.retryLater(error, () => void this.reconnect());
    }
  }

  private applyEvent(event: LiveEvent): void {
    this.lastSeq = event.seq;
    if (event.name === 'run_started' || event.name === 'run_finished') {
      // Drivers and orders may all be different now, so start over
      const socket = this.socket;
      this.socket = null;
      socket?.close();
      void this.load();
      return;
    }
    const { order, incident } = event;
    if (!this.state || event.runId !== this.state.run?.id) return;
    if (incident) {
      const others = this.state.incidents.filter(({ id }) => id !== incident.id);
      this.update({ incidents: incident.status === 'active' ? [...others, incident].sort((a, b) => a.id - b.id) : others });
    }
    if (!order) return;
    const known = this.state.orders.some((existing) => existing.id === order.id);
    this.update({
      orders: known
        ? this.state.orders.map((existing) => (existing.id === order.id ? order : existing))
        : [...this.state.orders, order],
    });
  }

  private update(change: Partial<LiveState>): void {
    if (this.stopped) return;
    this.state = { ...(this.state as LiveState), ...change };
    this.handlers.onState(this.state);
  }

  private retryLater(error: unknown, action: () => void): void {
    if (this.stopped) return;
    if (error instanceof ApiError && error.status === 401) return this.handlers.onLoggedOut();
    this.failures += 1;
    this.retry = setTimeout(action, Math.min(MAX_RETRY_MS, 500 * 2 ** this.failures));
  }
}
