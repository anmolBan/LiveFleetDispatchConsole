import type { DriverTrack, LonLat, OrderView, Snapshot } from '@fleet/shared';
import { transaction, type Pool } from './db.ts';
import { lastEventNumber } from './events.ts';

/** Everything a dispatcher needs to start, and the event number to continue from. */
export async function readSnapshot(pool: Pool): Promise<Snapshot> {
  return transaction(pool, async (tx) => {
    // One frozen view of the database, so the event number matches the data exactly
    await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    const lastSeq = await lastEventNumber(tx);
    const run = await tx.query<NonNullable<Snapshot['run']>>(
      'SELECT id, scenario, policy, speed, sim_now AS now, status FROM current_run',
    );
    const zones = await tx.query<Snapshot['zones'][number]>('SELECT id, name, ST_AsGeoJSON(area)::json AS area FROM zones ORDER BY id');
    const drivers = await tx.query<Snapshot['drivers'][number]>(
      `SELECT d.id, d.name, d.vehicle, coalesce(s.heading, 0) AS heading,
              (extract(epoch FROM s.recorded_at) * 1000)::float8 AS at,
              json_build_array(ST_X(s.position::geometry), ST_Y(s.position::geometry)) AS position
       FROM driver_state s JOIN drivers d ON d.id = s.driver_id JOIN current_run r ON r.id = s.run_id
       ORDER BY d.id`,
    );
    const orders = await tx.query<{ view: OrderView }>(
      'SELECT v.view FROM order_view v JOIN current_run r ON r.id = v.run_id ORDER BY v.created_at, v.id',
    );
    return {
      run: run.rows[0] ?? null,
      lastSeq,
      zones: zones.rows,
      drivers: drivers.rows,
      orders: orders.rows.map((order) => order.view),
    };
  });
}

/** A driver's planned route and the last 30 minutes of movement. */
export async function readTrack(pool: Pool, driverId: number): Promise<DriverTrack | null> {
  const { rows } = await pool.query<{ route: { coordinates: LonLat[] } | null; trail: LonLat[] | null }>(
    `SELECT ST_AsGeoJSON(s.route)::json AS route,
            (SELECT json_agg(json_build_array(round(ST_X(h.position::geometry)::numeric, 6), round(ST_Y(h.position::geometry)::numeric, 6))
                             ORDER BY h.recorded_at)
             FROM location_history h
             WHERE h.run_id = r.id AND h.driver_id = s.driver_id AND h.is_valid
               AND h.recorded_at > r.sim_now - interval '30 minutes') AS trail
     FROM driver_state s JOIN current_run r ON r.id = s.run_id
     WHERE s.driver_id = $1`,
    [driverId],
  );
  const row = rows[0];
  return row ? { route: row.route?.coordinates ?? [], trail: row.trail ?? [] } : null;
}
