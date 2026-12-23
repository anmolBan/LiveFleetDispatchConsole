import { afterAll, beforeAll, expect, test } from 'vitest';
import { login, post, sessionCookie, startServer, tester, type TestServer } from './helpers.ts';

const RIVALS = 20;
let server: TestServer;
let cookies: string[];

beforeAll(async () => {
  server = await startServer('assign');
  // Two dispatchers, each logged in separately
  cookies = [
    sessionCookie(await login(server, tester.username, tester.password)),
    sessionCookie(await login(server, tester.username, tester.password)),
  ];
});
afterAll(() => server?.close());

async function createOrders(prefix: string, count: number): Promise<number[]> {
  const { rows } = await server.pool.query<{ id: number }>(
    `INSERT INTO orders (run_id, code, pickup, pickup_name, dropoff, dropoff_name, deadline, created_at)
     SELECT r.id, $1 || n, ST_Point(77.6, 12.97, 4326)::geography, 'A',
            ST_Point(77.61, 12.98, 4326)::geography, 'B', r.sim_now + interval '1 hour', r.sim_now
     FROM runs r, generate_series(1, $2::int) n WHERE r.status = 'active' RETURNING id`,
    [prefix, count],
  );
  return rows.map((row) => row.id);
}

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
  const orders = await createOrders('DRIVER-RACE-', RIVALS);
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
  const [orderId] = await createOrders('ORDER-RACE-', 1);
  const results = await race(Array.from({ length: RIVALS }, (_, i) => ({ orderId: orderId!, driverId: 10 + i })));

  expect(results.filter((r) => r.status === 201)).toHaveLength(1);
  expect(results.filter((r) => r.body.code === 'ORDER_NOT_AVAILABLE')).toHaveLength(RIVALS - 1);
  expect(await count('SELECT count(*) AS n FROM assignments WHERE order_id = $1', [orderId])).toBe(1);
});

test('events saved at the same time are numbered without gaps', async () => {
  const orders = await createOrders('EVENTS-', 15);
  const results = await race(orders.map((orderId, i) => ({ orderId, driverId: 31 + i })));
  expect(results.map((r) => r.status)).toEqual(Array(15).fill(201));

  const { rows } = await server.pool.query<{ seq: number }>('SELECT seq FROM events ORDER BY seq');
  expect(rows.map((row) => row.seq)).toEqual(rows.map((_, i) => i + 1));
});

test('unknown orders and drivers are refused', async () => {
  const [orderId] = await createOrders('UNKNOWN-', 1);
  const [noDriver, noOrder] = await race([{ orderId: orderId!, driverId: 9999 }, { orderId: 999999, driverId: 2 }]);
  expect(noDriver).toMatchObject({ status: 404, body: { code: 'DRIVER_NOT_FOUND' } });
  expect(noOrder).toMatchObject({ status: 404, body: { code: 'ORDER_NOT_FOUND' } });
});
