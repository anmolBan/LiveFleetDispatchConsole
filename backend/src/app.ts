import Fastify, { type FastifyInstance } from 'fastify';
import { z } from 'zod';
import { assignOrder } from './assign.ts';
import { currentDispatcher, registerAuth, requireDispatcher } from './auth.ts';
import type { Pool } from './db.ts';
import { AppError } from './errors.ts';

const id = z.number().int().positive().max(2_147_483_647);
const idInUrl = z.object({ id: z.coerce.number().pipe(id) });

export async function buildApp(options: { pool: Pool; cookieSecure: boolean; logger?: boolean }): Promise<FastifyInstance> {
  const { pool } = options;
  const app = Fastify({ logger: options.logger ?? false });

  app.setErrorHandler((error: Error & { statusCode?: number }, request, reply) => {
    if (error instanceof AppError) {
      return reply.status(error.status).send({ code: error.code, message: error.message });
    }
    if (error instanceof z.ZodError) {
      return reply.status(400).send({ code: 'BAD_REQUEST', message: z.prettifyError(error) });
    }
    if (error.statusCode && error.statusCode < 500) {
      return reply.status(error.statusCode).send({ code: 'BAD_REQUEST', message: error.message });
    }
    request.log.error(error);
    return reply.status(500).send({ code: 'SERVER_ERROR', message: 'Something went wrong' });
  });

  app.get('/health', async () => {
    await pool.query('SELECT 1');
    return { ok: true };
  });

  await registerAuth(app, pool, options.cookieSecure);

  await app.register(async (dispatch) => {
    requireDispatcher(dispatch, pool);

    dispatch.get('/api/auth/me', async (request) => currentDispatcher(request));

    dispatch.get('/api/orders', async () => {
      const { rows } = await pool.query(
        `SELECT o.id, o.code, o.pickup_name AS "pickupName", o.dropoff_name AS "dropoffName",
                z.name AS "zoneName", o.deadline, o.status,
                a.status AS "assignmentStatus", d.name AS "driverName"
         FROM orders o
         JOIN runs r ON r.id = o.run_id AND r.status = 'active'
         LEFT JOIN zones z ON z.id = o.zone_id
         LEFT JOIN assignments a ON a.order_id = o.id AND a.status IN ('offered', 'accepted', 'completed')
         LEFT JOIN drivers d ON d.id = a.driver_id
         ORDER BY o.deadline, o.id`,
      );
      return rows;
    });

    dispatch.get('/api/drivers', async () => {
      const { rows } = await pool.query(
        `SELECT d.id, d.name, d.vehicle, a.id IS NOT NULL AS busy
         FROM drivers d
         JOIN driver_state s ON s.driver_id = d.id
         JOIN runs r ON r.id = s.run_id AND r.status = 'active'
         LEFT JOIN assignments a ON a.driver_id = d.id AND a.run_id = r.id AND a.status IN ('offered', 'accepted')
         ORDER BY d.id`,
      );
      return rows;
    });

    dispatch.post('/api/orders/:id/assign', async (request, reply) => {
      const { id: orderId } = idInUrl.parse(request.params);
      const { driverId } = z.object({ driverId: id }).parse(request.body);
      const dispatcherId = currentDispatcher(request).id;
      return reply.status(201).send(await assignOrder(pool, { orderId, driverId, dispatcherId }));
    });
  });

  return app;
}
