import type { Fix, LonLat, OrderRequest, Snapshot, ZoneTotals } from '@fleet/shared';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import type { Connection } from '../../simulator/src/connection.ts';
import { login, post, sendTick, sessionCookie, START, startServer, startShift, tester, type TestServer } from './helpers.ts';

const MG_ROAD: LonLat = [77.6063, 12.9756]; // Central Zone
const INDIRANAGAR: LonLat = [77.6408, 12.9784]; // East Zone
const JAYANAGAR: LonLat = [77.5838, 12.9299]; // South Zone

let server: TestServer;
let simulator: Connection;
let cookie: string;

beforeAll(async () => {
  server = await startServer('orders');
  cookie = sessionCookie(await login(server, tester.username, tester.password));
});
afterAll(async () => {
  simulator?.close();
  await server?.close();
});
beforeEach(async () => {
  simulator?.close();
  simulator = await startShift(server, 4); // parked in the Central Zone
});

const create = (order: Partial<OrderRequest> = {}, as = cookie) =>
  post(`${server.url}/api/orders`, { pickup: MG_ROAD, dropoff: INDIRANAGAR, minutes: 45, ...order }, as);
const assign = (orderId: number, driverId: number) => post(`${server.url}/api/orders/${orderId}/assign`, { driverId }, cookie);
const get = async <T>(path: string) => (await (await fetch(`${server.url}/api${path}`, { headers: { cookie } })).json()) as T;
const zone = async (name: string) => (await get<ZoneTotals[]>('/zones/totals')).find((candidate) => candidate.name === name);
const fix = (driverId: number, second: number, position: LonLat): Fix => ({
  driverId, at: START + second * 1000, position, accuracyM: 5, heading: 0, speedMps: 0, odometerM: 0,
});

test('a dispatcher creates an order', async () => {
  await sendTick(simulator, 60);
  const response = await create({ dropoff: [77.6409, 12.9785] });
  expect(response.status).toBe(201);
  const { id, code } = (await response.json()) as { id: number; code: string };
  const order = (await get<Snapshot>('/snapshot')).orders.find((candidate) => candidate.id === id);
  expect(order).toMatchObject({
    code, status: 'created', pickupName: 'MG Road', dropoffName: 'Near Indiranagar', zoneName: 'East Zone',
    deadline: expect.any(String),
  });
  expect(Date.parse(order!.deadline)).toBe(START + 60_000 + 45 * 60_000);
  const { rows } = await server.pool.query('SELECT type, payload FROM events WHERE order_id = $1', [id]);
  expect(rows).toEqual([{ type: 'order_created', payload: { dispatcherId: expect.any(Number) } }]);
});

test('orders that make no sense are refused', async () => {
  expect((await create({}, '')).status).toBe(401);
  expect(await (await create({ dropoff: [80.27, 13.08] })).json()).toMatchObject({ code: 'OUTSIDE_ZONES' }); // Chennai
  expect(await (await create({ dropoff: MG_ROAD })).json()).toMatchObject({ code: 'SAME_PLACE' });
  expect((await create({ minutes: 0 })).status).toBe(400);
  expect((await create({ pickup: [200, 12] })).status).toBe(400);

  simulator.send({ type: 'finish' });
  await simulator.receive();
  expect(await (await create()).json()).toMatchObject({ code: 'NO_SHIFT' });
});

test('orders created at the same moment get different codes', async () => {
  const responses = await Promise.all(Array.from({ length: 10 }, () => create()));
  expect(responses.map((response) => response.status)).toEqual(Array(10).fill(201));
  const codes = await Promise.all(responses.map(async (response) => ((await response.json()) as { code: string }).code));
  expect(new Set(codes).size).toBe(10);
});

test('automatic assignment leaves orders created by hand to the dispatcher', async () => {
  simulator.close();
  simulator = await startShift(server, 4, { policy: 'nearest' });
  const { id } = (await (await create()).json()) as { id: number };
  const { messages } = await sendTick(simulator, 1, {
    orders: [{ code: 'AUTO', pickup: MG_ROAD, pickupName: 'A', dropoff: INDIRANAGAR, dropoffName: 'B', deadline: START + 3_600_000 }],
  });
  const offered = messages.flatMap((message) => (message.type === 'offer' ? [message.offer.orderId] : []));
  expect(offered).toHaveLength(1);
  expect(offered).not.toContain(id);
  expect((await assign(id, 1)).status).toBe(201);
});

test('zone totals follow drivers and orders', async () => {
  const names = (await get<ZoneTotals[]>('/zones/totals')).map((item) => item.name);
  expect(names).toEqual(['North Zone', 'West Zone', 'Central Zone', 'East Zone', 'South Zone']);
  expect((await zone('Central Zone'))!.drivers.map((driver) => driver.status)).toEqual(['free', 'free', 'free', 'free']);

  // Orders count where they are delivered, not where they are picked up
  const { id } = (await (await create()).json()) as { id: number };
  await create({ dropoff: JAYANAGAR });
  expect(await zone('East Zone')).toMatchObject({ waiting: 1, active: 0 });
  expect(await zone('South Zone')).toMatchObject({ waiting: 1, active: 0 });
  expect(await zone('Central Zone')).toMatchObject({ waiting: 0, active: 0 });

  // Driver 1 gets the order, driver 2 crosses into the East Zone, and driver 4 goes silent
  await assign(id, 1);
  await sendTick(simulator, 300, { fixes: [fix(1, 300, [77.6, 12.97]), fix(2, 300, INDIRANAGAR), fix(3, 300, [77.602, 12.97])] });
  expect(await zone('East Zone')).toMatchObject({ waiting: 1, active: 0, drivers: [{ id: 2, status: 'free' }] }); // that offer expired
  await assign(id, 1);
  expect(await zone('East Zone')).toMatchObject({ waiting: 0, active: 1 });
  expect((await zone('Central Zone'))!.drivers).toEqual([
    { id: 1, status: 'busy' }, { id: 3, status: 'free' }, { id: 4, status: 'no_signal' },
  ]);
});
