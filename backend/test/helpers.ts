import type { AddressInfo } from 'node:net';
import type { NewDriver, StartMessage, TickMessage, ToSimulator } from '@fleet/shared';
import { Redis } from 'ioredis';
import { Connection } from '../../simulator/src/connection.ts';
import { buildApp } from '../src/app.ts';
import { config } from '../src/config.ts';
import { createPool, type Pool } from '../src/db.ts';
import { addDispatcher } from '../src/dispatchers.ts';
import { migrate } from '../src/migrate.ts';
import { seed } from '../src/seed.ts';

export const tester = { username: 'tester', name: 'Tester', password: 'only-used-in-tests' };

export const SIMULATOR_KEY = 'key-for-tests';

export type Backend = { url: string; simulatorUrl: string; close: () => Promise<void> };
export type TestServer = Backend & {
  pool: Pool;
  redis: Redis;
  redisPrefix: string;
  /** Another backend for the same data, as behind a load balancer. Close it before the server. */
  addBackend: () => Promise<Backend>;
};

/**
 * Starts a real server on its own throwaway database, with its own names in Redis, so tests never touch the demo data.
 * The AI is off unless a stand-in for it is given; tests never call the real one.
 */
export async function startServer(name: string, groqUrl?: string): Promise<TestServer> {
  const database = `fleet_test_${name}`;
  const admin = createPool(config.databaseUrl, 1);
  await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
  // Copying the image's own PostGIS template is far less work than installing PostGIS for every suite
  await admin.query(`CREATE DATABASE ${database} TEMPLATE template_postgis`);

  const url = new URL(config.databaseUrl);
  url.pathname = `/${database}`;
  // One connection per rival request, so all 20 really do compete inside Postgres.
  const pool = createPool(url.href, 25);
  await migrate(pool);
  await seed(pool);
  await addDispatcher(pool, tester);

  const redis = new Redis(config.redisUrl);
  const redisPrefix = `${database}:`;
  const forget = async () => {
    const keys = await redis.keys(`${redisPrefix}*`);
    if (keys.length) await redis.del(...keys);
  };
  await forget();

  const addBackend = async (): Promise<Backend> => {
    const app = await buildApp({
      pool, redisUrl: config.redisUrl, redisPrefix, osrmUrl: config.osrmUrl, simulatorKey: SIMULATOR_KEY, cookieSecure: false,
      groqKey: groqUrl ? 'key-for-tests' : null, groqUrl: groqUrl ?? '',
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const { port } = app.server.address() as AddressInfo;
    return { url: `http://127.0.0.1:${port}`, simulatorUrl: `ws://127.0.0.1:${port}/simulator`, close: () => app.close() };
  };
  const first = await addBackend();

  return {
    ...first,
    pool,
    redis,
    redisPrefix,
    addBackend,
    close: async () => {
      await first.close();
      await pool.end();
      await forget();
      redis.disconnect();
      await admin.query(`DROP DATABASE ${database} WITH (FORCE)`);
      await admin.end();
    },
  };
}

export function post(url: string, body: unknown, cookie = ''): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify(body),
  });
}

export function login(server: Pick<Backend, 'url'>, username: string, password: string): Promise<Response> {
  return post(`${server.url}/api/auth/login`, { username, password });
}

/** The "name=value" part of the session cookie set by a login response. */
export function sessionCookie(response: Response): string {
  return response.headers.getSetCookie()[0]?.split(';')[0] ?? '';
}

export const START = Date.parse('2026-01-05T09:00:00+05:30');

/** Connects as a simulator and starts a shift with parked drivers, numbered from 1. */
export async function startShift(server: Pick<Backend, 'simulatorUrl'>, driverCount: number, options: Partial<StartMessage> = {}): Promise<Connection> {
  const drivers: NewDriver[] = Array.from({ length: driverCount }, (_, i) => ({
    id: i + 1,
    name: `Driver ${i + 1}`,
    vehicle: 'bike',
    position: [77.6 + i * 0.001, 12.97],
  }));
  const simulator = await Connection.open(server.simulatorUrl, SIMULATOR_KEY);
  simulator.send({ type: 'start', scenario: 'test', policy: 'manual', seed: 1, speed: 1, now: START, drivers, allowDriverApps: true, ...options });
  await simulator.receive();
  return simulator;
}

/** Plays the simulated clock up to the given second and returns everything the backend answered. */
export async function sendTick(simulator: Connection, second: number, content: Partial<TickMessage> = {}) {
  simulator.send({
    type: 'tick', tick: second, now: START + second * 1000, sentAt: Date.now(), fixes: [], actions: [], routes: [], orders: [], ...content,
  });
  const messages: ToSimulator[] = [];
  for (;;) {
    const message = await simulator.receive();
    messages.push(message);
    if (message.type === 'ack') return { messages, results: message.results };
  }
}

export async function createOrders(server: TestServer, prefix: string, count: number): Promise<number[]> {
  const { rows } = await server.pool.query<{ id: number }>(
    `INSERT INTO orders (run_id, code, pickup, pickup_name, dropoff, dropoff_name, deadline, created_at)
     SELECT r.id, $1 || n, ST_Point(77.6063, 12.9756, 4326)::geography, 'A',
            ST_Point(77.6408, 12.9784, 4326)::geography, 'B', r.sim_now + interval '1 hour', r.sim_now
     FROM current_run r, generate_series(1, $2::int) n RETURNING id`,
    [prefix, count],
  );
  return rows.map((row) => row.id);
}
