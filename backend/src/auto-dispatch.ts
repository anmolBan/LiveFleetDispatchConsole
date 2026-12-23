import type { Offer } from '@fleet/shared';
import { assignOrder } from './assign.ts';
import type { Pool } from './db.ts';
import { AppError } from './errors.ts';

/**
 * The simple rule: each waiting order, oldest first, goes to the closest free driver.
 * Orders created by hand are left for the dispatcher to assign.
 */
export async function assignNearest(pool: Pool, runId: number): Promise<Offer[]> {
  const waiting = await pool.query<{ id: number }>(
    `SELECT id FROM orders WHERE run_id = $1 AND status = 'created' AND created_by IS NULL ORDER BY created_at, id`,
    [runId],
  );
  const offers: Offer[] = [];
  for (const { id: orderId } of waiting.rows) {
    const nearest = await pool.query<{ driver_id: number }>(
      `SELECT s.driver_id
       FROM driver_state s JOIN runs r ON r.id = s.run_id JOIN orders o ON o.id = $2
       WHERE s.run_id = $1
         AND s.recorded_at > r.sim_now - interval '1 minute' -- skip drivers without signal
         AND NOT EXISTS (SELECT 1 FROM assignments a
                         WHERE a.run_id = $1 AND a.driver_id = s.driver_id AND a.status IN ('offered', 'accepted'))
         AND NOT EXISTS (SELECT 1 FROM assignments a -- already said no to this order
                         WHERE a.order_id = $2 AND a.driver_id = s.driver_id)
       ORDER BY s.position <-> o.pickup, s.driver_id
       LIMIT 1`,
      [runId, orderId],
    );
    const driverId = nearest.rows[0]?.driver_id;
    if (driverId === undefined) continue;
    try {
      offers.push(await assignOrder(pool, { orderId, driverId, source: 'nearest' }));
    } catch (error) {
      // A dispatcher took this order or driver a moment earlier
      if (!(error instanceof AppError && error.status === 409)) throw error;
    }
  }
  return offers;
}
