import type { Offer, Policy } from '@fleet/shared';
import { DatabaseError } from 'pg';
import { transaction, type Pool } from './db.ts';
import { AppError } from './errors.ts';
import { appendEvent } from './events.ts';

export const SECONDS_TO_ACCEPT = 30;

/** Offers an order to a driver. The database guarantees that only one of several rivals wins. */
export async function assignOrder(
  pool: Pool,
  input: { orderId: number; driverId: number; source: Policy; dispatcherId?: number },
): Promise<Offer> {
  const { orderId, driverId, source, dispatcherId } = input;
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

      // A person gets 30 real seconds: at 10x speed that is 300 on the simulated clock.
      // A simulated driver gets 30 simulated seconds, so results do not depend on the speed.
      const inserted = await tx.query<{ id: number; expires_at: Date }>(
        `INSERT INTO assignments (run_id, order_id, driver_id, source, offered_by, offered_at, expires_at)
         SELECT r.id, $2, s.driver_id, $4, $5, r.sim_now,
                r.sim_now + make_interval(secs => $6 * CASE s.controlled_by WHEN 'human' THEN r.speed ELSE 1 END)
         FROM runs r JOIN driver_state s ON s.run_id = r.id
         WHERE r.id = $1 AND s.driver_id = $3
         RETURNING id, expires_at`,
        [run.run_id, orderId, driverId, source, dispatcherId ?? null, SECONDS_TO_ACCEPT],
      );
      const assignment = inserted.rows[0];
      if (!assignment) throw new AppError(404, 'DRIVER_NOT_FOUND', 'This driver is not on this shift');

      await appendEvent(tx, {
        runId: run.run_id,
        name: 'order_assigned',
        orderId,
        driverId,
        payload: { assignmentId: assignment.id, source, dispatcherId, expiresAt: assignment.expires_at },
        occurredAt: run.sim_now,
      });
      return { assignmentId: assignment.id, orderId, driverId, expiresAt: assignment.expires_at.getTime() };
    });
  } catch (error) {
    if (error instanceof DatabaseError && error.constraint === 'one_active_per_driver') {
      throw new AppError(409, 'DRIVER_BUSY', 'This driver already has an active order');
    }
    if (error instanceof DatabaseError && error.constraint === 'one_active_per_order') {
      throw new AppError(409, 'ORDER_NOT_AVAILABLE', 'This order is already assigned or closed');
    }
    throw error;
  }
}
