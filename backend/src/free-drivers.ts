import type { LonLat } from '@fleet/shared';
import type { Pool } from './db.ts';

/** Drivers who could take this order now, closest to the pickup in a straight line first. */
export async function freeDrivers(pool: Pool, orderId: number, limit: number): Promise<{ id: number; position: LonLat }[]> {
  const { rows } = await pool.query<{ id: number; position: LonLat }>(
    `SELECT s.driver_id AS id, json_build_array(ST_X(s.position::geometry), ST_Y(s.position::geometry)) AS position
     FROM orders o JOIN runs r ON r.id = o.run_id JOIN driver_state s ON s.run_id = r.id
     WHERE o.id = $1
       AND s.recorded_at > r.sim_now - interval '1 minute' -- skip drivers without signal
       AND NOT EXISTS (SELECT 1 FROM assignments a
                       WHERE a.run_id = r.id AND a.driver_id = s.driver_id AND a.status IN ('offered', 'accepted'))
       AND NOT EXISTS (SELECT 1 FROM assignments a -- said no to this order, or did not answer, a short while ago
                       WHERE a.order_id = o.id AND a.driver_id = s.driver_id AND a.closed_at > r.sim_now - interval '10 minutes')
     ORDER BY s.position <-> o.pickup, s.driver_id
     LIMIT $2`,
    [orderId, limit],
  );
  return rows;
}
