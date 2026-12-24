import { createHash, randomBytes } from 'node:crypto';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Bus } from './bus.ts';
import type { Pool } from './db.ts';
import { AppError } from './errors.ts';
import { hashPassword, verifyPassword } from './password.ts';

export type Dispatcher = { id: number; username: string; name: string };

declare module 'fastify' {
  interface FastifyRequest {
    dispatcher: Dispatcher | null;
  }
}

export const SESSION_COOKIE = 'fleet_session';
const SESSION_HOURS = 12;
const LOGIN_ATTEMPTS_PER_MINUTE = 10;

const credentials = z.object({
  username: z.string().trim().toLowerCase().min(1).max(60),
  password: z.string().min(1).max(200),
});

const hashToken = (token: string) => createHash('sha256').update(token).digest();

export async function findDispatcher(pool: Pool, token: string | undefined): Promise<Dispatcher | null> {
  if (!token) return null;
  const { rows } = await pool.query<Dispatcher>(
    `SELECT d.id, d.username, d.name
     FROM dispatcher_sessions s JOIN dispatchers d ON d.id = s.dispatcher_id
     WHERE s.token_hash = $1 AND s.expires_at > now()`,
    [hashToken(token)],
  );
  return rows[0] ?? null;
}

/** The logged-in dispatcher. Only call this from routes behind requireDispatcher. */
export function currentDispatcher(request: FastifyRequest): Dispatcher {
  if (!request.dispatcher) throw new AppError(401, 'NOT_LOGGED_IN', 'Please log in');
  return request.dispatcher;
}

/** Protects every route registered on this Fastify scope. */
export function requireDispatcher(app: FastifyInstance, pool: Pool): void {
  app.addHook('onRequest', async (request) => {
    request.dispatcher = await findDispatcher(pool, request.cookies[SESSION_COOKIE]);
    currentDispatcher(request);
  });
}

export async function registerAuth(app: FastifyInstance, pool: Pool, bus: Bus, cookieSecure: boolean): Promise<void> {
  await app.register(cookie);
  // Counted in Redis, so more backends do not allow more attempts
  await app.register(rateLimit, { global: false, redis: bus.redis, nameSpace: bus.key('limit:') });
  app.decorateRequest('dispatcher', null);

  const cookieOptions = { path: '/', httpOnly: true, sameSite: 'lax', secure: cookieSecure } as const;
  // Checked when the username is unknown, so both failures take equally long.
  const decoyHash = await hashPassword(randomBytes(16).toString('hex'));

  const limitByUsername = app.rateLimit({
    max: LOGIN_ATTEMPTS_PER_MINUTE,
    timeWindow: '1 minute',
    // All browsers arrive through the Next.js proxy, so the IP address alone would not separate them.
    keyGenerator: (request) => {
      const parsed = credentials.safeParse(request.body);
      return parsed.success ? `user:${parsed.data.username}` : `ip:${request.ip}`;
    },
    errorResponseBuilder: () =>
      new AppError(429, 'TOO_MANY_ATTEMPTS', 'Too many login attempts. Try again in a minute.'),
  });

  app.post('/api/auth/login', { preHandler: limitByUsername }, async (request, reply) => {
    const { username, password } = credentials.parse(request.body);
    const { rows } = await pool.query<Dispatcher & { password_hash: string }>(
      'SELECT id, username, name, password_hash FROM dispatchers WHERE username = $1',
      [username],
    );
    const found = rows[0];
    const correct = await verifyPassword(password, found?.password_hash ?? decoyHash);
    if (!found || !correct) throw new AppError(401, 'WRONG_LOGIN', 'Wrong username or password');

    const token = randomBytes(32).toString('base64url');
    await pool.query('DELETE FROM dispatcher_sessions WHERE expires_at <= now()');
    await pool.query(
      `INSERT INTO dispatcher_sessions (token_hash, dispatcher_id, expires_at)
       VALUES ($1, $2, now() + make_interval(hours => $3))`,
      [hashToken(token), found.id, SESSION_HOURS],
    );
    reply.setCookie(SESSION_COOKIE, token, { ...cookieOptions, maxAge: SESSION_HOURS * 3600 });
    return { id: found.id, username: found.username, name: found.name };
  });

  app.post('/api/auth/logout', async (request, reply) => {
    const token = request.cookies[SESSION_COOKIE];
    if (token) await pool.query('DELETE FROM dispatcher_sessions WHERE token_hash = $1', [hashToken(token)]);
    reply.clearCookie(SESSION_COOKIE, cookieOptions);
    return { ok: true };
  });
}
