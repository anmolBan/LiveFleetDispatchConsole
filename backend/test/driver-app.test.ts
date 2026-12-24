import type { Fix, StartMessage } from '@fleet/shared';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'vitest';
import type { Connection } from '../../simulator/src/connection.ts';
import { DriverSession, type DriverView } from '../../web/lib/driver-session.ts';
import { assignOrder } from '../src/assign.ts';
import { cancelOrder } from '../src/orders.ts';
import { createOrders, sendTick, START, startServer, startShift, type TestServer } from './helpers.ts';

let server: TestServer;
let simulator: Connection;
let second: number;
let apps: App[];

beforeAll(async () => {
  server = await startServer('driver_app');
});
afterAll(async () => {
  simulator?.close();
  await server?.close();
});
beforeEach(async () => {
  apps = [];
  await newShift();
});
afterEach(() => apps.forEach((app) => app.session.stop()));

async function newShift(options: Partial<StartMessage> = {}) {
  simulator?.close();
  simulator = await startShift(server, 3, options);
  second = 0;
}

const tick = (seconds = 1, content = {}) => sendTick(simulator, (second += seconds), content);

type App = { session: DriverSession; view: DriverView };

/** Opens the real driver app, without its screen. */
async function open(driverId: number): Promise<App> {
  const address = `${server.url.replace('http', 'ws')}/api/driver-app/drivers/${driverId}/live`;
  const app = { view: {} as DriverView } as App;
  app.session = new DriverSession(address, driverId, (view) => (app.view = view));
  apps.push(app);
  await expect.poll(() => app.view.connection).toBe('online');
  return app;
}

const assign = (orderId: number, driverId: number) => assignOrder(server.pool, { orderId, driverId, source: 'manual' });
const one = async <T>(sql: string, values: unknown[]) => (await server.pool.query(sql, values)).rows[0] as T;
const order = (id: number) =>
  one<{ status: string; assignment: string | null; delivered_at: Date | null }>(
    `SELECT o.status, o.delivered_at, (SELECT a.status FROM assignments a WHERE a.order_id = o.id ORDER BY a.id DESC LIMIT 1) AS assignment
     FROM orders o WHERE o.id = $1`,
    [id],
  );
const driver = (id: number) =>
  one<{ lon: number; odometer_m: number; controlled_by: string }>(
    'SELECT ST_X(position::geometry) AS lon, odometer_m, controlled_by FROM driver_state WHERE driver_id = $1',
    [id],
  );
const simulatedFix = (driverId: number): Fix => ({
  driverId, at: START + (second + 1) * 1000, position: [77.6005, 12.97], accuracyM: 5, heading: 0, speedMps: 0, odometerM: 999,
});

test('a person takes an order all the way from offer to delivery', async () => {
  const app = await open(1);
  expect(app.view).toMatchObject({ name: 'Driver 1', work: null });

  const [id] = await createOrders(server, 'PERSON-', 1);
  await assign(id!, 1);
  await tick();
  await expect.poll(() => app.view.work?.offer?.expiresAt).toBe(START + 30_000);

  app.session.accept();
  await expect.poll(() => app.view.work?.offer).toBe(null);
  expect(await order(id!)).toMatchObject({ status: 'assigned', assignment: 'accepted' });

  // The order cannot be picked up from far away
  app.session.pickedUp();
  expect(app.view.work?.order.status).toBe('assigned');
  await tick(Math.ceil(app.view.secondsLeft));
  await expect.poll(() => app.view.arrived).toBe(true);
  app.session.pickedUp();
  await expect.poll(async () => (await order(id!)).status).toBe('picked_up');

  await tick(Math.ceil(app.view.secondsLeft));
  await expect.poll(() => app.view.arrived).toBe(true);
  app.session.delivered();
  await expect.poll(async () => await order(id!)).toMatchObject({ status: 'delivered', assignment: 'completed' });
  expect(app.view).toMatchObject({ work: null, notice: 'PERSON-1 delivered on time.' });

  // Every second of the drive was recorded, and the driver ended up at the drop-off
  const { readings } = await one<{ readings: number }>(
    'SELECT count(*) AS readings FROM location_history h JOIN current_run r ON r.id = h.run_id WHERE driver_id = 1 AND is_valid', [],
  );
  expect(readings).toBe(second);
  const state = await driver(1);
  expect(state.lon).toBeCloseTo(77.6408, 2);
  expect(state.odometer_m).toBeGreaterThan(3500);
});

test('a person has 30 real seconds, whatever the speed', async () => {
  await newShift({ speed: 10 });
  const [first, second_] = await createOrders(server, 'SPEED-', 2);
  // Offered to the simulated driver, who had 30 simulated seconds; the person who takes over gets the full time
  const offer = await assign(first!, 1);
  expect(offer.expiresAt).toBe(START + 30_000);
  const app = await open(1);
  expect(app.view.work?.offer?.expiresAt).toBe(START + 300_000);

  // Opening the app again does not give extra time
  await tick(100);
  const again = await open(1);
  expect(again.view.work?.offer?.expiresAt).toBe(START + 300_000);

  await tick(199);
  expect((await order(first!)).assignment).toBe('offered');
  await tick();
  expect(await order(first!)).toMatchObject({ status: 'created', assignment: 'expired' });
  await expect.poll(() => again.view.notice).toBe('The offer is no longer available.');

  await assign(second_!, 1);
  await tick();
  await expect.poll(() => again.view.work?.offer?.expiresAt).toBe(START + 600_000);
  again.session.reject();
  await expect.poll(async () => (await order(second_!)).assignment).toBe('rejected');
  await expect.poll(() => again.view.work).toBe(null);
});

test('the simulator cannot move or answer for a driver that a person controls', async () => {
  const app = await open(1);
  const [id] = await createOrders(server, 'IGNORED-', 1);
  const { assignmentId } = await assign(id!, 1);
  const accept = { type: 'accept', assignmentId, actionId: crypto.randomUUID(), driverId: 1, at: START, position: [77.6, 12.97], odometerM: 0 };
  const { messages, results } = await tick(1, { fixes: [simulatedFix(1), simulatedFix(2)], actions: [accept] });

  expect(messages[0]).toEqual({ type: 'taken_over', driverId: 1 });
  expect(messages.some((message) => message.type === 'offer')).toBe(false);
  expect(results).toEqual([]);
  expect((await driver(1)).odometer_m).toBe(0);
  expect((await driver(2)).odometer_m).toBe(999);
  await expect.poll(() => app.view.work?.offer?.assignmentId).toBe(assignmentId);
});

test('a released driver goes back to the simulator with its order', async () => {
  const app = await open(1);
  const [id] = await createOrders(server, 'BACK-', 1);
  await assign(id!, 1);
  await tick();
  await expect.poll(() => app.view.work?.order.id).toBe(id);
  app.session.accept();
  await expect.poll(() => app.view.route.length).toBeGreaterThan(0);
  await tick(20);
  await expect.poll(async () => (await driver(1)).odometer_m).toBeGreaterThan(0);

  app.session.release();
  await expect.poll(() => app.view.connection).toBe('released');
  const { odometer_m, controlled_by } = await driver(1);
  expect(controlled_by).toBe('simulator');

  // This tick was written before the simulator heard about the release, so its reading is old
  const { messages } = await tick(1, { fixes: [simulatedFix(1)] });
  expect(messages).toContainEqual(
    expect.objectContaining({ type: 'released', driverId: 1, odometerM: odometer_m, job: expect.objectContaining({ orderId: id, nextStop: 'pickup' }) }),
  );
  expect((await driver(1)).odometer_m).toBe(odometer_m);
  await tick(1, { fixes: [simulatedFix(1)] });
  expect((await driver(1)).odometer_m).toBe(999);
});

test('a driver who gives an order back stops, and someone else can take it', async () => {
  const app = await open(1);
  const [id] = await createOrders(server, 'GIVE-', 1);
  await assign(id!, 1);
  await tick();
  await expect.poll(() => app.view.work?.order.id).toBe(id);
  app.session.giveBack(); // not accepted yet, so there is nothing to give back
  expect(app.view.work?.order.id).toBe(id);
  app.session.accept();
  await expect.poll(() => app.view.route.length).toBeGreaterThan(0);

  app.session.giveBack();
  expect(app.view).toMatchObject({ work: null, route: [], notice: 'You gave GIVE-1 back. Another driver will get it.' });
  await expect.poll(() => order(id!)).toMatchObject({ status: 'created', assignment: 'cancelled' });
  await assign(id!, 2);
  await tick();
  await expect.poll(() => app.view.now).toBe(START + 2000);
  expect(app.view.work).toBe(null);
});

test('a driver app stops when a dispatcher cancels its order', async () => {
  const app = await open(1);
  const [id] = await createOrders(server, 'STOP-', 1);
  await assign(id!, 1);
  await tick();
  await expect.poll(() => app.view.work?.order.id).toBe(id);
  app.session.accept();
  await expect.poll(() => app.view.route.length).toBeGreaterThan(0);
  await cancelOrder(server.pool, id!, 1);
  await tick();
  await expect.poll(() => app.view).toMatchObject({ work: null, route: [], notice: 'STOP-1 was cancelled.' });
});

test('the newest tab wins, and the older one stops', async () => {
  const older = await open(1);
  const newer = await open(1);
  await expect.poll(() => older.view.connection).toBe('elsewhere');
  await tick();
  await expect.poll(() => newer.view.now).toBe(START + 1000);
  older.session.takeOver();
  await expect.poll(() => newer.view.connection).toBe('elsewhere');
  expect(older.view.connection).toBe('online');
});

test('taps survive a lost connection, and count once', async () => {
  const app = await open(1);
  const [id] = await createOrders(server, 'DROP-', 1);
  await assign(id!, 1);
  await tick();
  await expect.poll(() => app.view.work?.order.id).toBe(id);
  app.session.accept();
  await expect.poll(() => app.view.route.length).toBeGreaterThan(0);
  await tick(Math.ceil(app.view.secondsLeft));
  await expect.poll(() => app.view.arrived).toBe(true);

  // Cut the line right after the tap, before the answer can arrive
  const raw = app.session as unknown as { socket: WebSocket };
  const cut = () => raw.socket.dispatchEvent(Object.assign(new Event('close'), { code: 1006, reason: '' }));
  app.session.pickedUp();
  cut();
  expect(app.view).toMatchObject({ connection: 'offline', work: { order: { status: 'picked_up' } } });
  await expect.poll(() => app.view.connection).toBe('online');
  await expect.poll(async () => (await order(id!)).status).toBe('picked_up');
  const { count } = await one<{ count: number }>(`SELECT count(*) FROM events WHERE order_id = $1 AND type = 'order_picked_up'`, [id]);
  expect(count).toBe(1);
  expect(app.view.work?.order.status).toBe('picked_up');
});

test('the app follows to a new shift, and waits when its driver is missing', async () => {
  const app = await open(3);
  await tick(5);
  await expect.poll(() => app.view.now).toBe(START + 5000);
  simulator.close();
  await expect.poll(() => app.view).toMatchObject({ connection: 'waiting', reason: 'No shift is running' });

  simulator = await startShift(server, 2);
  await expect.poll(() => app.view.reason, { timeout: 5000 }).toBe('This driver is not on this shift');
  simulator.close();
  simulator = await startShift(server, 3);
  await expect.poll(() => app.view, { timeout: 5000 }).toMatchObject({ connection: 'online', now: START });
});

test('an open driver app stays out of a comparison and returns afterwards', async () => {
  const app = await open(1);
  await newShift({ allowDriverApps: false });
  await expect.poll(() => app.view).toMatchObject({ connection: 'waiting', reason: 'A measurement is running, so nobody can drive now' });
  await tick();
  expect((await driver(1)).controlled_by).toBe('simulator');
  await newShift();
  await expect.poll(() => app.view.connection).toBe('online');
});
