import type { Incident, LiveEvent, Snapshot, ToDispatcher } from '@fleet/shared';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'vitest';
import { WebSocket } from 'ws';
import type { Connection } from '../../simulator/src/connection.ts';
import { DriverSession, type DriverView } from '../../web/lib/driver-session.ts';
import { createOrders, login, post, sendTick, sessionCookie, START, startServer, startShift, tester, type Backend, type TestServer } from './helpers.ts';

// The simulator is connected to one backend, and the dispatcher and the driver to the other
let server: TestServer;
let other: Backend;
let cookie: string;
let simulator: Connection;
let second: number;
let opened: { stop: () => void }[];

beforeAll(async () => {
  server = await startServer('backends');
  cookie = sessionCookie(await login(server, tester.username, tester.password));
});
beforeEach(async () => {
  opened = [];
  other = await server.addBackend();
  simulator = await startShift(server, 3);
  second = 0;
});
afterEach(async () => {
  for (const one of opened) one.stop();
  simulator.close();
  await other.close();
});
afterAll(() => server?.close());

const tick = (seconds = 1, content = {}) => sendTick(simulator, (second += seconds), content);
const snapshot = async (backend: Backend) => (await (await fetch(`${backend.url}/api/snapshot`, { headers: { cookie } })).json()) as Snapshot;
const assign = (backend: Backend, orderId: number, driverId: number) => post(`${backend.url}/api/orders/${orderId}/assign`, { driverId }, cookie);

async function watch(backend: Backend, after: number) {
  const socket = new WebSocket(`${backend.url.replace('http', 'ws')}/api/live?after=${after}`, { headers: { cookie } });
  const messages: ToDispatcher[] = [];
  socket.on('message', (data) => messages.push(JSON.parse(String(data)) as ToDispatcher));
  await new Promise((resolve, reject) => socket.once('open', resolve).once('error', reject));
  opened.push({ stop: () => socket.terminate() });
  return { messages, events: () => messages.filter((m): m is LiveEvent => m.type === 'event') };
}

async function drive(backend: Backend, driverId: number) {
  const app = { view: {} as DriverView } as { session: DriverSession; view: DriverView };
  app.session = new DriverSession(`${backend.url.replace('http', 'ws')}/api/driver-app/drivers/${driverId}/live`, driverId, (view) => (app.view = view));
  opened.push(app.session);
  await expect.poll(() => app.view.connection).toBe('online');
  return app;
}

test('everything works for people whose backend does not play the shift', async () => {
  const live = await watch(other, (await snapshot(other)).lastSeq);
  const app = await drive(other, 1);
  const [mine, simulated] = await createOrders(server, 'OTHER-', 2);

  expect((await assign(other, mine!, 1)).status).toBe(201);
  expect((await assign(other, simulated!, 2)).status).toBe(201);
  await expect.poll(async () => (await tick()).messages).toContainEqual(expect.objectContaining({ type: 'offer', offer: expect.objectContaining({ driverId: 2 }) }));
  await expect.poll(() => app.view.work?.order.id).toBe(mine);
  app.session.accept();
  await expect.poll(() => app.view.route.length).toBeGreaterThan(0);
  await tick();
  await expect.poll(() => live.messages.some((m) => m.type === 'positions' && m.drivers.some(({ id }) => id === 1))).toBe(true);

  const response = await post(`${other.url}/api${app.session.notesPath(crypto.randomUUID())}`, { text: 'Traffic jam, 15 minutes' });
  const incident = (await response.json()) as Incident;
  expect([response.status, incident.delayMinutes]).toEqual([201, 15]);
  const solve = () => post(`${other.url}/api/incidents/${incident.id}/resolve`, {}, cookie);
  expect((await solve()).status).toBe(200);
  expect((await solve()).status).toBe(409); // the reason comes back from the other backend

  expect((await post(`${other.url}/api/orders/${simulated}/cancel`, {}, cookie)).status).toBe(200);
  await expect.poll(async () => (await tick()).messages).toContainEqual({ type: 'order_cancelled', driverId: 2, orderId: simulated });
  await expect.poll(() => live.events().map(({ name }) => name)).toEqual([
    'order_assigned', 'order_assigned', 'offer_accepted', 'incident_reported', 'eta_changed', 'incident_resolved', 'eta_changed', 'order_cancelled',
  ]);
});

test('a tab on another backend takes over a driver, and the older tab stops', async () => {
  const older = await drive(server, 1);
  const newer = await drive(other, 1);
  await expect.poll(() => older.view.connection).toBe('elsewhere');
  await tick();
  await expect.poll(() => newer.view.now).toBe(START + 1000);
});

test('a simulator on another backend replaces the running shift', async () => {
  const app = await drive(server, 1);
  await tick(5);
  await expect.poll(() => app.view.now).toBe(START + 5000);
  const old = simulator;
  simulator = await startShift(other, 3);
  second = 0;
  await expect(old.receive()).rejects.toThrow('another simulation was started');
  await expect.poll(() => app.view).toMatchObject({ connection: 'online', now: START });
  await tick();
  await expect.poll(() => app.view.now).toBe(START + 1000);
  const { rows } = await server.pool.query(`SELECT 1 FROM runs WHERE status = 'active'`);
  expect(rows).toHaveLength(1);
});

test('when the backend that plays the shift stops, the other one carries on with a new shift', async () => {
  simulator.close();
  simulator = await startShift(other, 3);
  second = 0;
  const live = await watch(server, (await snapshot(server)).lastSeq);
  const app = await drive(server, 1);
  await other.close();
  await expect.poll(() => app.view).toMatchObject({ connection: 'waiting', reason: 'No shift is running' });

  simulator = await startShift(server, 3); // Docker starts the simulator again
  await expect.poll(() => app.view.connection).toBe('online');
  await expect.poll(() => live.events().map(({ name }) => name)).toEqual(['run_started']);
});

test('nothing is missing after the connection to Redis was lost', async () => {
  const live = await watch(other, (await snapshot(other)).lastSeq);
  const app = await drive(other, 1);
  const orders = await createOrders(server, 'GAP-', 3);
  const connections = (await server.redis.client('LIST') as string).split('\n').filter((line) => line.includes(`name=${server.redisPrefix}`));
  expect(connections.length).toBeGreaterThanOrEqual(5); // two for each backend, and one that waits for tasks
  for (const line of connections) await server.redis.client('KILL', 'ID', Number(line.match(/id=(\d+)/)![1]));

  // Meanwhile a dispatcher keeps working. The database accepts it, whoever hears about it now.
  for (const [i, id] of orders.entries()) expect((await assign(other, id, i + 1)).status).toBe(201);
  await expect.poll(() => live.events().length).toBe(3);
  await expect.poll(async () => {
    await tick();
    return app.view;
  }).toMatchObject({ connection: 'online', work: { order: { id: orders[0] } } });
});

test('more backends do not allow more login attempts', async () => {
  const statuses: number[] = [];
  for (let i = 0; i < 12; i++) statuses.push((await login(i % 2 ? server : other, 'nobody', 'wrong')).status);
  expect(statuses.filter((status) => status === 401)).toHaveLength(10);
  expect(statuses.slice(10)).toEqual([429, 429]);
});
