// Measures how long a GPS reading takes from leaving the simulator to reaching a dispatcher.
import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Snapshot, ToDispatcher } from '@fleet/shared';
import { WebSocket } from 'ws';

const SECONDS = 30;
const backend = process.env.BACKEND_URL ?? 'http://127.0.0.1:4000';
const accounts = JSON.parse(await readFile(new URL('../../backend/seed/dispatchers.json', import.meta.url), 'utf8')) as {
  username: string;
  password: string;
}[];

const login = await fetch(`${backend}/api/auth/login`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(accounts[0]),
});
if (!login.ok) throw new Error(`Login failed: ${login.status}`);
const cookie = login.headers.getSetCookie()[0]!.split(';')[0]!;
const snapshot = (await (await fetch(`${backend}/api/snapshot`, { headers: { cookie } })).json()) as Snapshot;

const socket = new WebSocket(`${backend.replace('http', 'ws')}/api/live?after=${snapshot.lastSeq}`, { headers: { cookie } });
const delays: number[] = [];
socket.on('message', (data) => {
  const message = JSON.parse(String(data)) as ToDispatcher;
  if (message.type === 'positions') delays.push(Date.now() - message.sentAt);
});
socket.on('error', (error) => console.error(error.message));

console.log(`Measuring for ${SECONDS} seconds with ${snapshot.drivers.length} drivers at ${snapshot.run?.speed ?? 0}x...`);
await sleep(SECONDS * 1000);
socket.close();
await fetch(`${backend}/api/auth/logout`, { method: 'POST', headers: { cookie } });

if (delays.length === 0) {
  console.error('No GPS updates arrived. Is the simulator running?');
  process.exitCode = 1;
} else {
  delays.sort((a, b) => a - b);
  const at = (part: number) => delays[Math.min(delays.length - 1, Math.floor(delays.length * part))];
  console.log(`${delays.length} updates. Half arrived within ${at(0.5)} ms, 95% within ${at(0.95)} ms, slowest ${delays.at(-1)} ms`);
}
