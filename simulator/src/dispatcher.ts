import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import type { Snapshot, ToDispatcher } from '@fleet/shared';
import { WebSocket } from 'ws';

const REFRESH_ZONES_EVERY_MS = 2000;

/** A dispatcher's page without a screen. It asks the backend for the same things and measures how long they take. */
export class DispatcherView {
  /** Milliseconds from a GPS reading leaving the simulator to its arrival here, one per message. */
  delays: number[] = [];
  /** Milliseconds that the page waited for its other data. */
  answers: number[] = [];
  snapshot!: Snapshot;
  private readonly backendUrl: string;
  private readonly cookie: string;
  private socket: WebSocket | null = null;
  private zonesTimer: NodeJS.Timeout | undefined;

  private constructor(backendUrl: string, cookie: string) {
    this.backendUrl = backendUrl;
    this.cookie = cookie;
  }

  static async open(backendUrl: string): Promise<DispatcherView> {
    const file = new URL('../../backend/seed/dispatchers.json', import.meta.url);
    const accounts = JSON.parse(await readFile(file, 'utf8')) as { username: string; password: string }[];
    const login = await fetch(`${backendUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(accounts[0]),
    });
    if (!login.ok) throw new Error(`Login failed: ${login.status}`);
    const view = new DispatcherView(backendUrl, login.headers.getSetCookie()[0]!.split(';')[0]!);
    await view.load();
    return view;
  }

  /** Forgets what was measured so far. */
  reset(): void {
    this.delays = [];
    this.answers = [];
  }

  async close(): Promise<void> {
    this.disconnect();
    await fetch(`${this.backendUrl}/api/auth/logout`, { method: 'POST', headers: { cookie: this.cookie } });
  }

  private disconnect(): void {
    clearTimeout(this.zonesTimer);
    const { socket } = this;
    this.socket = null;
    socket?.close();
  }

  private async load(): Promise<void> {
    this.disconnect();
    this.snapshot = await this.get<Snapshot>('/api/snapshot');
    const address = `${this.backendUrl.replace('http', 'ws')}/api/live?after=${this.snapshot.lastSeq}`;
    const socket = new WebSocket(address, { headers: { cookie: this.cookie } });
    this.socket = socket;
    socket.on('error', (error) => console.error('Dispatcher connection:', error.message));
    socket.on('message', (data) => {
      if (this.socket !== socket) return;
      const message = JSON.parse(String(data)) as ToDispatcher;
      if (message.type === 'positions') this.delays.push(Date.now() - message.sentAt);
      else if (message.name === 'run_started') this.load().catch((error: Error) => console.error('Dispatcher page:', error.message));
      else if (message.order) this.refreshZones(100);
    });
    await once(socket, 'open');
    this.refreshZones(0);
  }

  private refreshZones(waitMs: number): void {
    clearTimeout(this.zonesTimer);
    this.zonesTimer = setTimeout(async () => {
      const { socket } = this;
      await this.get('/api/zones/totals').catch((error: Error) => console.error('Zone totals:', error.message));
      if (socket && this.socket === socket) this.refreshZones(REFRESH_ZONES_EVERY_MS);
    }, waitMs);
  }

  private async get<T>(path: string): Promise<T> {
    const before = performance.now();
    const response = await fetch(this.backendUrl + path, { headers: { cookie: this.cookie } });
    if (!response.ok) throw new Error(`${path} answered ${response.status}`);
    const body = (await response.json()) as T;
    this.answers.push(performance.now() - before);
    return body;
  }
}

/** The value that the given part of all numbers stays within, such as 0.95. */
export function within(numbers: number[], part: number): number {
  const sorted = [...numbers].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * part))] ?? NaN;
}
