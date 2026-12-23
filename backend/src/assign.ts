import { DatabaseError } from 'pg';
import { transaction, type Pool } from './db.ts';
import { AppError } from './errors.ts';
import { appendEvent } from './events.ts';

const SECONDS_TO_ACCEPT = 30;

export type Assignment = { id: number; orderId: number; driverId: number; status: 'offered'; expiresAt: Date };

/** Offers an order to a driver. The database guarantees that only one of several rivals wins. */
export async function assignOrder(
  pool: Pool,
  input: { orderId: number; driverId: number; dispatcherId: number },
): Promise<Assignment> {
  const { orderId, driverId, dispatcherId } = input;
  try {
    return await transaction(pool, async (tx) => {
      const order = await tx.query<{ run_id: number; sim_now: Date }>(
        `UPDATE orders o SET status = 'assigned'
         FROM runs r
         WHERE o.id = $1 AND o.status = 'created' AND r.id = o.run_id AND r.status = 'active'
         RETURNING o.run_id, r.sim_now`,
        [orderId],
      );
      const run = order.rows[0];
      if (!run) {
        const exists = await tx.query('SELECT 1 FROM orders WHERE id = $1', [orderId]);
        if (!exists.rowCount) throw new AppError(404, 'ORDER_NOT_FOUND', 'This order does not exist');
        throw new AppError(409, 'ORDER_NOT_AVAILABLE', 'This order is already assigned or closed');
      }

      // 30 real seconds: at 10x speed that is 300 seconds on the simulated clock.
      const inserted = await tx.query<{ id: number; expires_at: Date }>(
        `INSERT INTO assignments (run_id, order_id, driver_id, source, offered_by, offered_at, expires_at)
         SELECT id, $2, $3, 'manual', $4, sim_now, sim_now + make_interval(secs => $5 * speed)
         FROM runs WHERE id = $1
         RETURNING id, expires_at`,
        [run.run_id, orderId, driverId, dispatcherId, SECONDS_TO_ACCEPT],
      );
      const { id, expires_at: expiresAt } = inserted.rows[0]!;

      await appendEvent(tx, {
        runId: run.run_id,
        type: 'order_assigned',
        orderId,
        driverId,
        payload: { assignmentId: id, dispatcherId, expiresAt },
        occurredAt: run.sim_now,
      });
      return { id, orderId, driverId, status: 'offered', expiresAt };
    });
  } catch (error) {
    if (error instanceof DatabaseError) {
      if (error.constraint === 'one_active_per_driver') {
        throw new AppError(409, 'DRIVER_BUSY', 'This driver already has an active order');
      }
      if (error.constraint === 'one_active_per_order') {
        throw new AppError(409, 'ORDER_NOT_AVAILABLE', 'This order is already assigned or closed');
      }
      if (error.constraint === 'assignments_driver_id_fkey') {
        throw new AppError(404, 'DRIVER_NOT_FOUND', 'This driver does not exist');
      }
    }
    throw error;
  }
}
