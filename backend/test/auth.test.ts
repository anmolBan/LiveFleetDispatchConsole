import { afterAll, beforeAll, expect, test } from 'vitest';
import { login, post, sessionCookie, startServer, tester, type TestServer } from './helpers.ts';

let server: TestServer;

beforeAll(async () => {
  server = await startServer('auth');
});
afterAll(() => server?.close());

const me = (cookie = '') => fetch(`${server.url}/api/auth/me`, { headers: { cookie } });

test('a dispatcher can log in, is recognised, and can log out', async () => {
  const response = await login(server, ' Tester ', tester.password);
  expect(response.status).toBe(200);
  expect(response.headers.getSetCookie()[0]).toMatch(/HttpOnly; SameSite=Lax/);

  const cookie = sessionCookie(response);
  expect(await (await me(cookie)).json()).toMatchObject({ username: 'tester', name: 'Tester' });

  expect((await post(`${server.url}/api/auth/logout`, {}, cookie)).status).toBe(200);
  // The old cookie must stop working on the server too, not just in the browser
  expect((await me(cookie)).status).toBe(401);
});

test('a wrong password and an unknown username give the same answer', async () => {
  const wrongPassword = await login(server, tester.username, 'not-the-password');
  const unknownUser = await login(server, 'nobody', 'not-the-password');
  expect([wrongPassword.status, unknownUser.status]).toEqual([401, 401]);
  expect(await wrongPassword.json()).toEqual(await unknownUser.json());
});

test('dispatcher routes are closed without a valid login', async () => {
  for (const cookie of ['', 'fleet_session=made-up']) {
    expect((await me(cookie)).status).toBe(401);
    expect((await fetch(`${server.url}/api/snapshot`, { headers: { cookie } })).status).toBe(401);
    expect((await fetch(`${server.url}/api/drivers/1/track`, { headers: { cookie } })).status).toBe(401);
    expect((await post(`${server.url}/api/orders/1/assign`, { driverId: 1 }, cookie)).status).toBe(401);
  }
});

test('an expired session is refused', async () => {
  const cookie = sessionCookie(await login(server, tester.username, tester.password));
  expect((await me(cookie)).status).toBe(200);
  await server.pool.query(`UPDATE dispatcher_sessions SET expires_at = now() - interval '1 second'`);
  expect((await me(cookie)).status).toBe(401);
});

test('passwords and session tokens are never stored readable', async () => {
  const token = sessionCookie(await login(server, tester.username, tester.password)).split('=')[1]!;
  const { rows } = await server.pool.query<{ row: string }>(
    'SELECT d::text AS row FROM dispatchers d UNION ALL SELECT s::text FROM dispatcher_sessions s',
  );
  const stored = rows.map((r) => r.row).join('\n');
  expect(stored).toContain('scrypt$');
  expect(stored).not.toContain(tester.password);
  expect(stored).not.toContain(token);
});

test('repeated guesses for one username are slowed down, others are not affected', async () => {
  const statuses: number[] = [];
  for (let i = 0; i < 11; i++) statuses.push((await login(server, 'guessed', 'wrong-password')).status);
  expect(statuses).toEqual([...Array(10).fill(401), 429]);
  expect((await login(server, tester.username, tester.password)).status).toBe(200);
});
