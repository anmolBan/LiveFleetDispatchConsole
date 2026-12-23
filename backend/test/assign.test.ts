import { afterAll, beforeAll, expect, test } from 'vitest';
import type { Connection } from '../../simulator/src/connection.ts';
import { createOrders, login, post, sessionCookie, startServer, startShift, tester, type TestServer } from './helpers.ts';

const RIVALS = 20;
let server: TestServer;
let simulator: Connection;
let cookies: string[];

beforeAll(async () => {
  server = await startServer('assign');
  simulator = await startShift(server, 50);
  // Two dispatchers, each logged in separately
  cookies = [
    sessionCookie(await login(server, tester.username, tester.password)),
    sessionCookie(await login(server, tester.username, tester.password)),
  ];
});
afterAll(async () => {
  simulator?.close();
  await server?.close();
});

async function race(requests: { orderId: number; driverId: number }[]) {
  const responses = await Promise.all(
    requests.map(({ orderId, driverId }, i) =>
      post(`${server.url}/api/orders/${orderId}/assign`, { driverId }, cookies[i % cookies.length]),
    ),
  );
  return Promise.all(responses.map(async (r) => ({ status: r.status, body: (await r.json()) as { code?: string } })));
}

async function count(sql: string, values: unknown[]): Promise<number> {
  return (await server.pool.query<{ n: number }>(sql, values)).rows[0]!.n;
}

test('20 simultaneous requests for one driver: exactly one succeeds', async () => {
  const driverId = 1;
  // Different orders, so only the one-per-driver rule can stop them
  const orders = await createOrders(server, 'DRIVER-RACE-', RIVALS);
  const results = await race(orders.map((orderId) => ({ orderId, driverId })));

  expect(results.filter((r) => r.status === 201)).toHaveLength(1);
  const losers = results.filter((r) => r.status !== 201);
  expect(losers.map((r) => [r.status, r.body.code])).toEqual(Array(RIVALS - 1).fill([409, 'DRIVER_BUSY']));

  expect(await count('SELECT count(*) AS n FROM assignments WHERE driver_id = $1', [driverId])).toBe(1);
  expect(await count('SELECT count(*) AS n FROM events WHERE driver_id = $1', [driverId])).toBe(1);
  // The losing orders were rolled back and can still be assigned
  expect(await count(`SELECT count(*) AS n FROM orders WHERE id = ANY($1) AND status = 'created'`, [orders])).toBe(RIVALS - 1);
});

test('20 simultaneous requests for one order: exactly one succeeds', async () => {
  const [orderId] = await createOrders(server, 'ORDER-RACE-', 1);
  const results = await race(Array.from({ length: RIVALS }, (_, i) => ({ orderId: orderId!, driverId: 10 + i })));

  expect(results.filter((r) => r.status === 201)).toHaveLength(1);
  expect(results.filter((r) => r.body.code === 'ORDER_NOT_AVAILABLE')).toHaveLength(RIVALS - 1);
  expect(await count('SELECT count(*) AS n FROM assignments WHERE order_id = $1', [orderId])).toBe(1);
});

test('events saved at the same time are numbered without gaps', async () => {
  const orders = await createOrders(server, 'EVENTS-', 15);
  const results = await race(orders.map((orderId, i) => ({ orderId, driverId: 31 + i })));
  expect(results.map((r) => r.status)).toEqual(Array(15).fill(201));

  const { rows } = await server.pool.query<{ seq: number }>('SELECT seq FROM events ORDER BY seq');
  expect(rows.map((row) => row.seq)).toEqual(rows.map((_, i) => i + 1));
});

test('unknown orders and drivers are refused', async () => {
  const [orderId] = await createOrders(server, 'UNKNOWN-', 1);
  const [noDriver, noOrder] = await race([{ orderId: orderId!, driverId: 9999 }, { orderId: 999999, driverId: 2 }]);
  expect(noDriver).toMatchObject({ status: 404, body: { code: 'DRIVER_NOT_FOUND' } });
  expect(noOrder).toMatchObject({ status: 404, body: { code: 'ORDER_NOT_FOUND' } });
});
