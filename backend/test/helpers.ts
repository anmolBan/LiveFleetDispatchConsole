import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.ts';
import { config } from '../src/config.ts';
import { createPool, type Pool } from '../src/db.ts';
import { addDispatcher } from '../src/dispatchers.ts';
import { migrate } from '../src/migrate.ts';
import { seed } from '../src/seed.ts';

export const tester = { username: 'tester', name: 'Tester', password: 'only-used-in-tests' };

export type TestServer = { url: string; pool: Pool; close: () => Promise<void> };

/** Starts a real server on its own throwaway database, so tests never touch the demo data. */
export async function startServer(name: string): Promise<TestServer> {
  const database = `fleet_test_${name}`;
  const admin = createPool(config.databaseUrl, 1);
  await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${database}`);

  const url = new URL(config.databaseUrl);
  url.pathname = `/${database}`;
  // One connection per rival request, so all 20 really do compete inside Postgres.
  const pool = createPool(url.href, 25);
  await migrate(pool);
  await seed(pool);
  await addDispatcher(pool, tester);

  const app: FastifyInstance = await buildApp({ pool, cookieSecure: false });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const { port } = app.server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    pool,
    close: async () => {
      await app.close();
      await pool.end();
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

export function login(server: TestServer, username: string, password: string): Promise<Response> {
  return post(`${server.url}/api/auth/login`, { username, password });
}

/** The "name=value" part of the session cookie set by a login response. */
export function sessionCookie(response: Response): string {
  return response.headers.getSetCookie()[0]?.split(';')[0] ?? '';
}
